import "dotenv/config";
import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import express from "express";
import cors from "cors";
import { WebSocket, WebSocketServer } from "ws";
import { createSimulator } from "./simulator.js";

const app = express();
app.disable("x-powered-by");
const port = Number(process.env.PORT || 3001);
const mode = process.env.TELEMETRY_MODE === "device" ? "device" : "demo";
const allowedOrigins = (process.env.CORS_ORIGIN || "http://localhost:5173").split(",").map(v => v.trim());
app.use(cors({ origin: allowedOrigins }));
app.use(express.json({ limit: "32kb" }));
const server = http.createServer(app);
const dashboardWss = new WebSocketServer({ noServer: true });
const deviceWss = new WebSocketServer({ noServer: true });
const clients = new Set();
const simulator = createSimulator();
let deviceSocket = null;
let latest = null;
let history = [];
let events = [];
let lastTelemetryAt = 0;

const send = (ws, data) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); };
const equal = (a, b) => {
  if (!a || !b) return false;
  const aa = Buffer.from(a); const bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
};
const connected = () => mode === "demo" || !!deviceSocket;
function view() {
  return { type: "snapshot", mode, deviceConnected: connected(), stale: mode === "device" && Date.now() - lastTelemetryAt > 5000, telemetry: latest, history, events };
}
function broadcast() { const payload = view(); clients.forEach(client => send(client, payload)); }
function ingest(payload) {
  latest = payload;
  lastTelemetryAt = Date.now();
  history.push({ time: latest.timestamp, temperature: latest.temperature, objective: latest.objective, minimum: latest.minTemperature });
  history = history.slice(-180);
  if (Array.isArray(latest.events)) events = latest.events.slice(0, 40);
  broadcast();
}
function validTelemetry(t) {
  return t && typeof t === "object" && !Array.isArray(t)
    && typeof t.deviceId === "string" && t.deviceId.length <= 64
    && typeof t.state === "string" && t.state.length <= 64
    && Number.isFinite(t.temperature) && t.temperature >= -50 && t.temperature <= 200
    && Number.isFinite(t.objective) && t.objective >= 0 && t.objective <= 150
    && Number.isFinite(t.remainingMs) && t.remainingMs >= 0
    && Number.isFinite(t.durationMs) && t.durationMs > 0
    && typeof t.positionOK === "boolean";
}
function normalizeDevice(t) {
  const fields = ["schemaVersion","deviceId","batchId","state","previousState","stageMessage","temperature","lastGoodTemperature","objective","tolerance","minTemperature","remainingMs","durationMs","counting","awaitingConfirmation","progress","positionOK","gpio27","pt100Valid","raw","maxFault","consecutiveFaults","faultLimit","faultReason","authorized","startRequested","motorPermit","alarm","uptimeSec"];
  const safe = {};
  for (const key of fields) if (t[key] !== undefined) safe[key] = t[key];
  return { ...safe, timestamp: new Date().toISOString(), source: "esp32", events: Array.isArray(t.events) ? t.events.slice(0, 15).map(e => ({ id: String(e.id || randomUUID()).slice(0, 64), timestamp: new Date().toISOString(), level: ["info","warning","error"].includes(e.level) ? e.level : "info", message: String(e.message || "").slice(0, 180) })) : [] };
}
app.get("/api/health", (_req, res) => res.json({ ok: true, service: "scp100-backend", mode, deviceConnected: connected(), lastTelemetryAt: lastTelemetryAt ? new Date(lastTelemetryAt).toISOString() : null }));
app.get("/api/telemetry", (_req, res) => res.json(view()));
server.on("upgrade", (req, socket, head) => {
  let url;
  try { url = new URL(req.url, "http://localhost"); } catch { socket.destroy(); return; }
  if (url.pathname === "/ws/dashboard") {
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.includes(origin)) { socket.write("HTTP/1.1 403 Forbidden\r\n\r\n"); socket.destroy(); return; }
    dashboardWss.handleUpgrade(req, socket, head, ws => dashboardWss.emit("connection", ws));
    return;
  }
  if (url.pathname === "/ws/esp32" && mode === "device") {
    const token = process.env.ESP32_TOKEN;
    const supplied = req.headers["x-device-token"] || url.searchParams.get("token");
    if (!token || token === "replace-with-a-long-random-secret" || !equal(token, supplied)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); socket.destroy(); return;
    }
    deviceWss.handleUpgrade(req, socket, head, ws => deviceWss.emit("connection", ws));
    return;
  }
  socket.write("HTTP/1.1 404 Not Found\r\n\r\n"); socket.destroy();
});
dashboardWss.on("connection", ws => {
  clients.add(ws); send(ws, view());
  ws.on("close", () => clients.delete(ws));
  ws.on("message", () => send(ws, { type: "error", message: "Solo lectura" }));
});
deviceWss.on("connection", ws => {
  if (deviceSocket && deviceSocket.readyState === WebSocket.OPEN) deviceSocket.close(1000, "Replaced");
  deviceSocket = ws; broadcast();
  ws.on("message", data => {
    if (data.length > 16384) { ws.close(1009, "Payload too large"); return; }
    try {
      const parsed = JSON.parse(data.toString());
      if (!validTelemetry(parsed)) { send(ws, { type: "error", message: "Invalid telemetry payload" }); return; }
      ingest(normalizeDevice(parsed));
      send(ws, { type: "ack", timestamp: new Date().toISOString() });
    } catch { send(ws, { type: "error", message: "Malformed JSON" }); }
  });
  ws.on("close", () => { if (deviceSocket === ws) { deviceSocket = null; broadcast(); } });
});
const heartbeat = setInterval(() => {
  for (const ws of [...clients, deviceSocket].filter(Boolean)) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false; ws.ping();
  }
  broadcast();
}, 5000);
for (const wss of [dashboardWss, deviceWss]) wss.on("connection", ws => { ws.isAlive = true; ws.on("pong", () => { ws.isAlive = true; }); });
let simInterval;
if (mode === "demo") {
  ingest(simulator.next());
  simInterval = setInterval(() => ingest(simulator.next()), 1000);
}
server.listen(port, process.env.HOST || "0.0.0.0", () => console.log(`SCP-100 backend http://localhost:${port} | mode=${mode}`));
function shutdown() { clearInterval(heartbeat); clearInterval(simInterval); server.close(() => process.exit(0)); }
process.on("SIGTERM", shutdown); process.on("SIGINT", shutdown);
