import express from "express";
import QRCode from "qrcode";
import { Webhook } from "standardwebhooks";

const PORT = process.env.PORT || 3000;
const PEY_API_KEY = process.env.PEY_API_KEY;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";
const DEMO = process.env.DEMO === "1"; // si es 1, todo cobro es de $0.01

if (!PEY_API_KEY) console.error("Falta PEY_API_KEY");

// Red de seguridad: que un error suelto no tire el proceso (se perderían los pedidos en memoria)
process.on("unhandledRejection", (e) => console.error("unhandledRejection", e));
process.on("uncaughtException", (e) => console.error("uncaughtException", e));

// Catálogo: el precio se calcula aquí, nunca se acepta del cliente
const PRODUCTOS = {
  gomitas: { nombre: "Gomitas enchiladas", precio: 25 },
  chicharrines: { nombre: "Chicharrines con salsa", precio: 20 },
  combo: { nombre: "Combo gomitas + chicharrines", precio: 40 },
};

// Almacén en memoria (suficiente para la demo; una sola instancia)
const pedidos = new Map(); // id de pedido -> pedido
const porCobro = new Map(); // id de cobro de Pey -> id de pedido

const app = express();

// ---------- Webhook (necesita el cuerpo crudo para verificar la firma) ----------
app.post("/webhook", express.raw({ type: "*/*" }), (req, res) => {
  const raw = req.body.toString("utf8");
  console.log("WEBHOOK body:", raw);

  if (WEBHOOK_SECRET) {
    try {
      new Webhook(WEBHOOK_SECRET).verify(raw, req.headers);
    } catch (e) {
      console.log("Firma inválida:", e.message);
      return res.status(401).send("firma inválida");
    }
  }

  let evt;
  try {
    evt = JSON.parse(raw);
  } catch {
    return res.status(400).send("json inválido");
  }

  const d = evt.data || evt.payload || evt;
  const cobroId = d.id || d.chargeId || d.IDC || d.codiId;
  const ref = d.numRef || d.reference || d.referencia;
  const estadoTxt = String(d.status || d.estado || evt.type || "").toLowerCase();

  const pedidoId = (ref && pedidos.has(String(ref)) && String(ref)) || porCobro.get(cobroId);
  const pedido = pedidoId && pedidos.get(pedidoId);

  if (!pedido) {
    console.log("Pedido no encontrado para", { cobroId, ref });
    return res.status(200).send("ok"); // responder 200 para que no reintente sin fin
  }

  // Orden importa: expiración/rechazo primero, luego descartar textos negados, y al final "pagado"
  const ES_EXP = /expir/;
  const ES_RECH = /reject|rechaz|fail|declin|cancel/;
  const NO_PAGO = /unpaid|not.?paid|no.?pagad|incomplet|unsuccess|disapprov|unsettl|pending|pendiente/;
  const ES_PAGO = /paid|pagad|complet|success|succeed|approved|liquidad|settled/;

  if (ES_EXP.test(estadoTxt)) {
    if (pedido.estado === "pendiente_pago") pedido.estado = "expirado";
  } else if (ES_RECH.test(estadoTxt)) {
    if (pedido.estado === "pendiente_pago") pedido.estado = "rechazado";
  } else if (!NO_PAGO.test(estadoTxt) && ES_PAGO.test(estadoTxt)) {
    if (!pedido.pagadoEn) { // idempotente: un reintento no retrocede en_camino/entregado
      pedido.estado = "pagado";
      pedido.pagadoEn = new Date().toISOString();
    }
  }

  console.log("Pedido", pedido.id, "->", pedido.estado);
  res.status(200).send("ok");
});

app.use(express.json());

// ---------- Crear pedido y cobro CoDi ----------
app.post("/api/pedidos", async (req, res) => {
  try {
    const { items = {}, nombre = "", entrega = "" } = req.body || {};
    let total = 0;
    const lineas = [];
    for (const [clave, cant] of Object.entries(items)) {
      const p = Object.hasOwn(PRODUCTOS, clave) ? PRODUCTOS[clave] : null;
      const n = Math.max(0, Math.min(20, parseInt(cant, 10) || 0));
      if (p && n > 0) {
        total += p.precio * n;
        lineas.push({ clave, nombre: p.nombre, cantidad: n, precio: p.precio });
      }
    }
    if (!lineas.length) return res.status(400).json({ error: "Elige al menos un producto." });

    const nom = typeof nombre === "string" ? nombre.trim().slice(0, 60) : "";
    const ent = typeof entrega === "string" ? entrega.trim().slice(0, 120) : "";
    if (!nom || !ent) return res.status(400).json({ error: "Escribe tu nombre y el punto de entrega." });

    const id = String(Date.now()); // también se usa como numRef
    const monto = DEMO ? 0.01 : total;

    const r = await fetch("https://api.pey.mx/codi/qr", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PEY_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: monto,
        concept: `Pedido ${id.slice(-6)}`,
        numRef: id.slice(-7),
        expiration: 600,
      }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await r.json();
    if (!r.ok || !data.qrString) {
      console.log("Error Pey:", r.status, JSON.stringify(data));
      return res.status(502).json({ error: "No se pudo generar el cobro CoDi." });
    }

    const qrImagen = await QRCode.toDataURL(data.qrString, { width: 320, margin: 1 });
    const pedido = {
      id,
      numRef: id.slice(-7),
      cobroId: data.id,
      nombre: nom,
      entrega: ent,
      lineas,
      total,
      monto,
      estado: "pendiente_pago",
      creadoEn: new Date().toISOString(),
      pagadoEn: null,
      qrImagen,
    };
    pedidos.set(id, pedido);
    pedidos.set(pedido.numRef, pedido); // permite buscar por numRef
    porCobro.set(data.id, id);

    res.json({ id, estado: pedido.estado, total, monto, qrImagen });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Error interno." });
  }
});

// ---------- Consultar estado (la página lo consulta cada 2 s) ----------
app.get("/api/pedidos/:id", (req, res) => {
  const p = pedidos.get(req.params.id);
  if (!p) return res.status(404).json({ error: "No existe" });
  res.json({ id: p.id, estado: p.estado, pagadoEn: p.pagadoEn, total: p.total });
});

// ---------- Panel de la vendedora ----------
app.get("/api/panel", (_req, res) => {
  const unicos = [...new Set(pedidos.values())]
    .map(({ qrImagen, ...resto }) => resto)
    .sort((a, b) => b.id.localeCompare(a.id));
  res.json(unicos);
});

app.post("/api/pedidos/:id/estado", (req, res) => {
  const p = pedidos.get(req.params.id);
  const nuevo = req.body?.estado;
  if (!p) return res.status(404).json({ error: "No existe" });
  if (!p.pagadoEn || !["en_camino", "entregado"].includes(nuevo)) {
    return res.status(400).json({ error: "Cambio no permitido" });
  }
  p.estado = nuevo;
  res.json({ ok: true });
});

app.use(express.static("public"));

// Errores de Express (p. ej. JSON inválido): respuesta limpia, sin stack trace
app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: "Solicitud inválida." }));

app.listen(PORT, () => console.log(`Servidor en puerto ${PORT}${DEMO ? " (modo demo $0.01)" : ""}`));
