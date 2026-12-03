import "dotenv/config";
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { WebSocket, WebSocketServer } from "ws";

const app = express();
app.disable("x-powered-by");
app.use(helmet());
app.use(express.json({ limit: "8kb" }));
const allowedOrigins = (process.env.CORS_ORIGIN || "http://localhost:5173")
  .split(",").map(s => s.trim()).filter(Boolean);
app.use(cors({ origin(origin, cb) { cb(null, !origin || allowedOrigins.includes(origin)); } }));
app.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });

const port = Number(process.env.PORT || 3001);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
const token = String(process.env.ESP32_TOKEN || "").trim();
const deviceEnabled = token.length >= 32 && !/change.me|replace|example/i.test(token);
const SAMPLE_STALE_MS = 7000;
const MAX_HISTORY = 180;
const MAX_EVENTS = 60;
const MAX_DASHBOARDS = 30;
const MESSAGE_INTERVAL_MS = 250; // max 4 muestras por segundo
const STATES = new Set([
  "ESPERA_INICIO", "CALENTAMIENTO", "ESPERA_OBJETIVO",
  "MANTENIMIENTO", "ESPERA_ENCENDIDO", "RECUPERANDO",
  "ESPERA_APAGADO", "FINALIZADO", "DESCARGA", "FALLO"
]);

const server = http.createServer(app);
server.headersTimeout = 10000;
server.requestTimeout = 15000;
server.maxHeadersCount = 48;

const dashboardWss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
const deviceWss = new WebSocketServer({ noServer: true, maxPayload: 8192, perMessageDeflate: false });

const viewers = new Set();
let device = null;
let current = null;
let history = [];
let events = [];
let lastTelemetryAt = 0;
let lastHttpTelemetryAt = 0;
let httpSamplesReceived = 0;
let eventSeq = 0;
const ipHits = new Map();

const safeText = (v, max = 100) =>
  String(v ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").slice(0, max);
const finiteOrNull = v => typeof v === "number" && Number.isFinite(v) ? v : null;
const bool = v => v === true;
const bounded = (n, min, max, def = 0) =>
  typeof n === "number" && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;

function takeIpSlot(req, limit, windowMs = 60000) {
  const ip = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  if (ipHits.size > 500) {
    for (const [key, v] of ipHits) if (v.until <= now) ipHits.delete(key);
  }
  const v = ipHits.get(ip) || { until: now + windowMs, count: 0 };
  if (v.until <= now) { v.until = now + windowMs; v.count = 0; }
  v.count++;
  ipHits.set(ip, v);
  return v.count <= limit;
}
function addEvent(level, message) {
  events.unshift({
    id: String(++eventSeq),
    timestamp: new Date().toISOString(),
    level,
    message: safeText(message, 160)
  });
  events = events.slice(0, MAX_EVENTS);
}
function isDeviceConnected() {
  return (device !== null && device.readyState === WebSocket.OPEN)
    || (lastHttpTelemetryAt !== 0 && Date.now() - lastHttpTelemetryAt <= SAMPLE_STALE_MS);
}
function isStale() {
  return !lastTelemetryAt || !isDeviceConnected() || (Date.now() - lastTelemetryAt > SAMPLE_STALE_MS);
}
function view() {
  return {
    type: "snapshot",
    deviceConnected: isDeviceConnected(),
    stale: isStale(),
    telemetry: current,
    history,
    events
  };
}
function send(ws, payload) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > 256 * 1024) { ws.terminate(); return; }
  ws.send(JSON.stringify(payload));
}
function broadcast() {
  const payload = view();
  for (const ws of viewers) send(ws, payload);
}
function validateTelemetry(t) {
  return !!t && typeof t === "object" && !Array.isArray(t)
    && t.schemaVersion === 1
    && typeof t.deviceId === "string" && /^[a-zA-Z0-9_-]{1,32}$/.test(t.deviceId)
    && typeof t.batchId === "string" && t.batchId.length <= 36
    && typeof t.state === "string" && STATES.has(t.state)
    && (t.temperature === null || (typeof t.temperature === "number" && Number.isFinite(t.temperature) && t.temperature >= -50 && t.temperature <= 150))
    && typeof t.objective === "number" && Number.isFinite(t.objective) && t.objective > 0 && t.objective <= 150
    && typeof t.tolerance === "number" && Number.isFinite(t.tolerance) && t.tolerance >= 0 && t.tolerance <= 40
    && typeof t.durationMs === "number" && Number.isFinite(t.durationMs) && t.durationMs > 0 && t.durationMs <= 86400000
    && typeof t.remainingMs === "number" && Number.isFinite(t.remainingMs) && t.remainingMs >= 0 && t.remainingMs <= t.durationMs
    && typeof t.positionOK === "boolean"
    && typeof t.pt100Valid === "boolean"
    && typeof t.motorPermit === "boolean"
    && typeof t.alarm === "boolean";
}
function normalize(t) {
  return {
    schemaVersion: 1, deviceId: t.deviceId, bootId: safeText(t.bootId || "", 32),
    batchId: safeText(t.batchId, 36),
    timestamp: new Date().toISOString(), source: "esp32",
    state: t.state, previousState: safeText(t.previousState || "", 48),
    stageMessage: safeText(t.stageMessage || "", 160),
    temperature: finiteOrNull(t.temperature),
    lastGoodTemperature: finiteOrNull(t.lastGoodTemperature),
    objective: t.objective, tolerance: t.tolerance,
    minTemperature: t.objective - t.tolerance,
    durationMs: t.durationMs, remainingMs: t.remainingMs,
    counting: bool(t.counting), awaitingConfirmation: bool(t.awaitingConfirmation),
    progress: bounded(t.progress, 0, 100),
    positionOK: t.positionOK, gpio27: t.gpio27 === 0 || t.gpio27 === 1 ? t.gpio27 : null,
    pt100Valid: t.pt100Valid, raw: bounded(t.raw, 0, 32767), maxFault: safeText(t.maxFault || "0x00", 8),
    consecutiveFaults: bounded(t.consecutiveFaults, 0, 255), faultLimit: bounded(t.faultLimit, 1, 255, 50),
    faultReason: safeText(t.faultReason || "NINGUNO", 110),
    authorized: bool(t.authorized), startRequested: bool(t.startRequested),
    motorPermit: t.motorPermit, alarm: t.alarm,
    uptimeSec: bounded(t.uptimeSec, 0, 4294967295)
  };
}
function ingest(input) {
  const sample = normalize(input);
  if (current && (current.batchId !== sample.batchId || current.bootId !== sample.bootId)) {
    history = [];
    events = [];
    addEvent("info", "Nuevo ciclo detectado: " + sample.batchId);
  }
  if (!current || current.state !== sample.state) {
    addEvent(sample.state === "FALLO" ? "error" : "info", "Estado: " + sample.state.replace(/_/g, " "));
  }
  if (current && current.alarm !== sample.alarm) addEvent(sample.alarm ? "warning" : "info", sample.alarm ? "Alarma activada" : "Alarma desactivada");
  if (current && current.positionOK !== sample.positionOK) addEvent(!sample.positionOK ? "warning" : "info", sample.positionOK ? "Posición restablecida" : "Posición insegura");
  if (current && current.pt100Valid !== sample.pt100Valid) addEvent(!sample.pt100Valid ? "error" : "info", sample.pt100Valid ? "PT100 recuperada" : "PT100 inválida");
  current = sample;
  lastTelemetryAt = Date.now();
  if (sample.temperature !== null && sample.pt100Valid) {
    history.push({ time: sample.timestamp, temperature: sample.temperature,
      objective: sample.objective, minimum: sample.minTemperature });
    history = history.slice(-MAX_HISTORY);
  }
  broadcast();
}
app.use("/api", (req, res, next) => {
  if (!takeIpSlot(req, 180)) return res.status(429).json({ error: "Too many requests" });
  next();
});
app.post("/api/device/telemetry", (req, res) => {
  if (!deviceEnabled) return res.status(503).json({ error: "Device telemetry disabled" });
  if (!constantTimeMatch(req.headers["x-device-token"])) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (!validateTelemetry(req.body)) {
    console.warn("[HTTP/ESP32] Muestra rechazada: esquema invalido");
    return res.status(422).json({ error: "Invalid telemetry" });
  }
  // Los datos solo pueden provenir del dispositivo autenticado.
  lastHttpTelemetryAt = Date.now();
  ingest(req.body);
  httpSamplesReceived++;
  if (httpSamplesReceived === 1 || httpSamplesReceived % 30 === 0) {
    console.info("[HTTP/ESP32] Telemetria OK: " + httpSamplesReceived + " muestras");
  }
  res.status(204).end();
});
app.get("/api/health", (_req, res) => res.json({
  ok: true, service: "scp100-backend", deviceConnected: isDeviceConnected(),
  stale: isStale(), lastTelemetryAt: lastTelemetryAt ? new Date(lastTelemetryAt).toISOString() : null
}));
app.get("/api/telemetry", (_req, res) => res.json(view()));
app.use((_req, res) => res.status(404).json({ error: "Not found" }));

function rejectUpgrade(socket, code = 403, reason = "Forbidden") {
  if (!socket.destroyed) socket.end("HTTP/1.1 " + code + " " + reason + "\r\nConnection: close\r\n\r\n");
}
function constantTimeMatch(supplied) {
  if (!deviceEnabled || typeof supplied !== "string") return false;
  const a = Buffer.from(supplied); const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

const handshakeLogTimes = new Map();
function logEsp32Handshake(message) {
  const now = Date.now();
  if (now - (handshakeLogTimes.get(message) || 0) > 5000) {
    console.warn("[WS/ESP32] " + message);
    handshakeLogTimes.set(message, now);
  }
}

server.on("upgrade", (req, socket, head) => {
  if (!takeIpSlot(req, 60)) return rejectUpgrade(socket, 429, "Too Many Requests");
  let pathname;
  try { pathname = new URL(req.url, "http://localhost").pathname; }
  catch { return rejectUpgrade(socket, 400, "Bad Request"); }
  if (pathname === "/ws/dashboard") {
    if (!allowedOrigins.includes(req.headers.origin || "")) return rejectUpgrade(socket);
    if (viewers.size >= MAX_DASHBOARDS) return rejectUpgrade(socket, 503, "Service Unavailable");
    dashboardWss.handleUpgrade(req, socket, head, ws => dashboardWss.emit("connection", ws));
    return;
  }
  if (pathname === "/ws/esp32") {
    if (!deviceEnabled) {
      logEsp32Handshake("503: ESP32_TOKEN sin configurar o demasiado corto");
      return rejectUpgrade(socket, 503, "Service Unavailable");
    }
    if (!constantTimeMatch(req.headers["x-device-token"])) {
      logEsp32Handshake("401: token incorrecto o ausente");
      return rejectUpgrade(socket, 401, "Unauthorized");
    }
    // Solo una fuente activa: una nueva conexion autenticada reemplaza
    // inmediatamente una sesion anterior que pudo quedar semiabierta.
    // Ambas deben tener el mismo token secreto; no se admiten visitantes.
    if (device && device.readyState !== WebSocket.CLOSED) {
      logEsp32Handshake("Reconexion autenticada: reemplazando sesion anterior");
      const oldDevice = device;
      device = null;
      oldDevice.terminate();
    }
    console.info("[WS/ESP32] 101: handshake autorizado");
    deviceWss.handleUpgrade(req, socket, head, ws => deviceWss.emit("connection", ws));
    return;
  }
  rejectUpgrade(socket, 404, "Not Found");
});
dashboardWss.on("connection", ws => {
  ws.isAlive = true;
  viewers.add(ws);
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("close", () => viewers.delete(ws));
  ws.on("message", () => ws.close(1008, "Read only"));
  send(ws, view());
});
deviceWss.on("connection", ws => {
  ws.isAlive = true;
  device = ws;
  ws.connectedOrLastDataAt = Date.now();
  let lastSampleAt = 0;
  let errors = 0;
  let samplesReceived = 0;
  let rawBytesReceived = 0;
  const connectedAt = Date.now();
  // Diagnostico temporal: los WebSocket frames llegan aqui ya descifrados
  // por el proxy HTTPS de Render. No registrar payloads ni credenciales.
  ws._socket.on("data", chunk => {
    rawBytesReceived += chunk.length;
    if (rawBytesReceived === chunk.length) {
      console.info("[WS/ESP32] Primeros bytes recibidos del socket: " + chunk.length);
    }
  });
  ws._socket.on("error", err => {
    console.warn("[WS/ESP32] Error de socket: " + safeText(err.code || err.message, 80));
  });
  ws.on("error", err => {
    console.warn("[WS/ESP32] Error de trama: " + safeText(err.code || err.message, 80));
  });
  let loggedClientPing = false;
  ws.on("ping", () => {
    if (!loggedClientPing) {
      loggedClientPing = true;
      console.info("[WS/ESP32] Ping de cliente recibido");
    }
  });
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("message", (data, isBinary) => {
    if (isBinary || data.length > 8192) {
      console.warn("[WS/ESP32] Mensaje binario o demasiado grande");
      return ws.close(1009, "Payload too large");
    }
    const now = Date.now();
    if (now - lastSampleAt < MESSAGE_INTERVAL_MS) {
      console.warn("[WS/ESP32] Muestras enviadas demasiado rapido");
      return ws.close(1008, "Rate limit");
    }
    lastSampleAt = now;
    try {
      const parsed = JSON.parse(data.toString());
      if (!validateTelemetry(parsed)) {
        const keys = ["schemaVersion","deviceId","batchId","state","temperature","objective","tolerance","durationMs","remainingMs","positionOK","pt100Valid","motorPermit","alarm"];
        const badFields = keys.filter(key => !(key in parsed) || parsed[key] === undefined);
        const safeState = typeof parsed.state === "string" ? safeText(parsed.state, 40) : "?";
        console.warn("[WS/ESP32] Telemetria rechazada. Campos ausentes: " + badFields.join(",") + "; state=" + safeState);
        throw new Error("Invalid shape");
      }
      errors = 0;
      ws.connectedOrLastDataAt = Date.now();
      samplesReceived++;
      if (samplesReceived === 1 || samplesReceived % 30 === 0) {
        console.info("[WS/ESP32] Telemetria OK: " + samplesReceived + " muestras");
      }
      ingest(parsed);
    } catch (error) {
      errors++;
      console.warn("[WS/ESP32] Muestra invalida " + errors + "/3: " + error.message);
      if (errors >= 3) {
        console.warn("[WS/ESP32] Cerrando conexion por mensajes invalidos");
        ws.close(1008, "Invalid telemetry");
      }
    }
  });
  ws.on("close", (code, reason) => {
    console.warn("[WS/ESP32] Conexion cerrada codigo=" + code +
      " motivo=" + safeText(reason.toString(), 80) +
      " duracion=" + Math.round((Date.now() - connectedAt) / 1000) +
      "s muestras=" + samplesReceived +
      " bytesSocket=" + rawBytesReceived);
    if (device === ws) {
      device = null;
      addEvent("warning", "ESP32 desconectada");
      broadcast();
    }
  });
  addEvent("info", "ESP32 conectada");
  broadcast();
});

let priorStale = true;
const DEVICE_IDLE_TIMEOUT_MS = 20000;
const heartbeat = setInterval(() => {
  // Los navegadores siguen usando ping/pong, pero la ESP32 se supervisa
  // mediante sus muestras (1 por segundo). Esto evita desconexiones falsas
  // por respuestas pong retrasadas durante TLS/Wi-Fi.
  for (const ws of viewers) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
  if (device && device.readyState === WebSocket.OPEN) {
    if (Date.now() - device.connectedOrLastDataAt > DEVICE_IDLE_TIMEOUT_MS) {
      console.warn("[WS/ESP32] Sin telemetria durante 20 s; terminando sesion inactiva");
      device.terminate();
    }
  }
  const nowStale = isStale();
  if (priorStale !== nowStale) { priorStale = nowStale; broadcast(); }
}, 5000);
server.listen(port, process.env.HOST || "0.0.0.0", () => {
  console.log("SCP-100 real telemetry listening at " + port);
  if (!deviceEnabled) console.warn("ESP32_TOKEN not configured; /ws/esp32 is disabled until a strong token is set.");
});
function shutdown() {
  clearInterval(heartbeat);
  for (const ws of viewers) ws.close(1001, "Server shutdown");
  device?.close(1001, "Server shutdown");
  server.close(() => process.exit(0));
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
