import React, { useEffect, useMemo, useState } from "react";
import { motion, AnimatePresence } from "motion/react";
import {
  Activity, AlertTriangle, ArrowDownRight, ArrowUpRight, Bell, CheckCircle2, ChevronDown,
  CircleDot, Clock3, Cpu, Droplets, Gauge, HardDrive, History, Layers3, LayoutDashboard,
  LockKeyhole, Monitor, Radio, RefreshCw, ShieldCheck, Signal, Thermometer, Timer,
  Waves, Wifi, WifiOff, Zap, PlayCircle, RotateCcw
} from "lucide-react";
import { Area, AreaChart, CartesianGrid, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useTelemetry } from "./useTelemetry";

const STAGES = [
  { key: "CALENTAMIENTO", label: "Calentamiento" },
  { key: "ESPERA_OBJETIVO", label: "Objetivo alcanzado" },
  { key: "MANTENIMIENTO", label: "Mantenimiento" },
  { key: "FINALIZADO", label: "Finalizado" },
  { key: "DESCARGA", label: "Descarga" }
];
const fallback = {
  state: "SIN_DATOS", previousState: "-", stageMessage: "Esperando telemetría",
  temperature: null, lastGoodTemperature: null, objective: null, tolerance: null, minTemperature: null,
  durationMs: 0, remainingMs: 0, counting: false, awaitingConfirmation: false,
  progress: 0, positionOK: false, gpio27: "-", pt100Valid: false,
  raw: 0, maxFault: "0x00", consecutiveFaults: 0, faultLimit: 50, faultReason: "NINGUNO",
  authorized: false, startRequested: false, motorPermit: false, alarm: false, batchId: "—", deviceId: "SCP-100", uptimeSec: 0, source: "demo"
};
const recoveryStates = ["ESPERA_ENCENDIDO", "RECUPERANDO", "ESPERA_APAGADO"];
const labels = {
  ESPERA_INICIO: "Esperando inicio", CALENTAMIENTO: "Calentamiento", ESPERA_OBJETIVO: "Objetivo alcanzado",
  MANTENIMIENTO: "Mantenimiento", ESPERA_ENCENDIDO: "Confirmar calentador",
  RECUPERANDO: "Recuperando temperatura", ESPERA_APAGADO: "Confirmar apagado",
  FINALIZADO: "Proceso finalizado", DESCARGA: "Descarga", FALLO: "Fallo de proceso", SIN_DATOS: "Sin telemetría"
};
const clamp = (v, a, b) => Math.max(a, Math.min(b, Number(v) || 0));
const timeText = ms => {
  const s = Math.max(0, Math.ceil((ms || 0) / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};
function formatClock(v) {
  if (!v) return "—";
  const d = new Date(v);
  return Number.isNaN(+d) ? "—" : d.toLocaleTimeString("es-CO", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
function StatusPill({ ok, label }) {
  return <span className={`status-pill ${ok ? "ok" : "bad"}`}><span className="dot" />{label}</span>;
}
function Card({ children, className = "", delay = 0 }) {
  return <motion.section initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: .45, delay }} className={`card ${className}`}>{children}</motion.section>;
}
function CardHeading({ icon: Icon, title, extra }) {
  return <div className="card-heading"><div className="card-heading-left"><span className="card-icon"><Icon size={17} strokeWidth={1.9} /></span><span>{title}</span></div>{extra}</div>;
}
function Ring({ value = 0, main, sub, size = 188, color = "#6cb5fc", marker = null, caption }) {
  const pct = clamp(value, 0, 100);
  const r = 72, circ = 2 * Math.PI * r;
  return <div className="ring-block" style={{ "--ring-color": color }}>
    <div className="ring-shell" style={{ width: size, height: size }}>
      <svg viewBox="0 0 180 180" role="img" aria-label={caption || `Avance ${Math.round(pct)} %`}>
        <circle cx="90" cy="90" r={r} fill="none" stroke="var(--ring-track)" strokeWidth="10" />
        <motion.circle cx="90" cy="90" r={r} fill="none" stroke={color} strokeWidth="10" strokeLinecap="round"
          transform="rotate(-90 90 90)" strokeDasharray={circ}
          animate={{ strokeDashoffset: circ * (1 - pct / 100) }}
          transition={{ duration: .9, ease: "easeOut" }} />
        {marker !== null && <circle cx="90" cy="90" r="3" fill={color} />}
      </svg>
      <div className="ring-content"><strong>{main}</strong><span>{sub}</span></div>
    </div>
    {caption && <div className="ring-caption">{caption}</div>}
  </div>;
}
function Metric({ label, value, icon: Icon, description, tone = "" }) {
  return <div className="metric"><div className="metric-copy"><span>{label}</span><strong className={tone}>{value}</strong><small>{description}</small></div><span className="metric-icon"><Icon size={19} /></span></div>;
}
function TelemetryChart({ history, objective, minimum }) {
  const data = useMemo(() => (history || []).map((x, i) => ({
    id: i, time: formatClock(x.time), temperature: x.temperature,
    objective: x.objective ?? objective, minimum: x.minimum ?? minimum
  })), [history, objective, minimum]);
  return <div className="chart-space">
    {data.length < 2 ? <div className="empty-state">Esperando muestras de temperatura…</div> :
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 12, right: 14, left: -22, bottom: 1 }}>
          <defs>
            <linearGradient id="tempFill" x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor="#65b7ff" stopOpacity=".25" />
              <stop offset="95%" stopColor="#65b7ff" stopOpacity="0" />
            </linearGradient>
          </defs>
          <CartesianGrid stroke="var(--chart-grid)" vertical={false} strokeDasharray="4 6" />
          <XAxis dataKey="time" tick={{ fill: "#8290a7", fontSize: 11 }} interval="preserveStartEnd" minTickGap={42} tickLine={false} axisLine={false} />
          <YAxis domain={([min, max]) => [Math.floor(Math.min(min, minimum) - 3), Math.ceil(Math.max(max, objective) + 3)]}
            tick={{ fill: "#8290a7", fontSize: 11 }} tickLine={false} axisLine={false} tickFormatter={v => `${v}°`} />
          <Tooltip contentStyle={{ borderRadius: 13, border: "1px solid var(--border)", background: "var(--tooltip-bg)", color: "var(--text)", boxShadow: "0 10px 30px #0003" }}
            labelStyle={{ color: "var(--muted)", fontSize: 12 }} formatter={(v, name) => [`${Number(v).toFixed(2)} °C`, name]} />
          <Area name="Temperatura" dataKey="temperature" type="monotone" stroke="#5eaefa" strokeWidth={3} fill="url(#tempFill)" dot={false} isAnimationActive={false} />
          <Line name="Objetivo" dataKey="objective" stroke="#4ac5a8" strokeWidth={1.7} strokeDasharray="7 5" dot={false} isAnimationActive={false} />
          <Line name="Mínimo" dataKey="minimum" stroke="#f4b86b" strokeWidth={1.7} strokeDasharray="4 5" dot={false} isAnimationActive={false} />
        </AreaChart>
      </ResponsiveContainer>}
  </div>;
}
function EventList({ events }) {
  return <div className="events-list">{(events || []).length ? events.slice(0, 7).map((ev, i) => <div className="event-row" key={ev.id || i}>
    <span className={`event-dot ${ev.level || "info"}`} />
    <div><strong>{ev.message}</strong><small>{formatClock(ev.timestamp)}</small></div>
  </div>) : <div className="empty-state">Aún no se registran eventos.</div>}</div>;
}
function StageProgress({ current, progress }) {
  const idx = STAGES.findIndex(s => s.key === current);
  const inferred = recoveryStates.includes(current) ? 2 : current === "ESPERA_INICIO" ? -1 : current === "FALLO" ? -1 : idx;
  return <div className="stage-list">{STAGES.map((stage, i) => {
    const complete = inferred > i;
    const selected = inferred === i;
    return <div className={`stage-row ${complete ? "complete" : ""} ${selected ? "selected" : ""}`} key={stage.key}>
      <span className="stage-step">{complete ? <CheckCircle2 size={16} /> : String(i + 1).padStart(2, "0")}</span>
      <div className="stage-details"><strong>{stage.label}</strong><span>{complete ? "Completado" : selected ? "En curso" : "Pendiente"}</span></div>
      {selected && <span className="stage-indicator"><span className="dot" /> Activo</span>}
    </div>;
  })}</div>;
}
function Field({ label, children, code = false }) {
  return <div className="detail-row"><span>{label}</span><strong className={code ? "mono" : ""}>{children}</strong></div>;
}
function App() {
  const { snapshot, connection, lastSeen } = useTelemetry();
  const [tick, setTick] = useState(0);
  const [dark, setDark] = useState(true);
  useEffect(() => { const id = setInterval(() => setTick(x => x + 1), 1000); return () => clearInterval(id); }, []);
  useEffect(() => { document.documentElement.dataset.theme = dark ? "dark" : "light"; }, [dark]);
  const t = snapshot?.telemetry || fallback;
  const hasReading = !!snapshot?.telemetry;
  const temperatureText = Number.isFinite(t.temperature) ? Number(t.temperature).toFixed(1) + "°" : "—";
  const objectiveText = Number.isFinite(t.objective) ? Number(t.objective).toFixed(1) + " °C" : "—";
  const minimumText = Number.isFinite(t.minTemperature) ? Number(t.minTemperature).toFixed(1) + " °C" : "—";
  const online = connection === "online";
  const deviceOnline = !!snapshot?.deviceConnected && !snapshot?.stale;
  const elapsedSec = Math.max(0, ((t.durationMs || 1) - (t.remainingMs || 0)) / 1000);
  const timeProgress = t.durationMs > 0 ? 100 * elapsedSec / (t.durationMs / 1000) : 0;
  const tempProgress = clamp(100 * t.temperature / Math.max(1, t.objective), 0, 100);
  const realProgress = clamp(t.progress ?? (t.state === "FINALIZADO" ? 100 : 0), 0, 100);
  const stateIsAlarm = t.alarm || t.state === "FALLO";
  const freshness = lastSeen ? Math.round((Date.now() - lastSeen) / 1000) : null;
  void tick;

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><div className="brand-symbol"><Waves size={23} strokeWidth={2.2} /></div><div><strong>SCP<span>—</span>100</strong><small>THERMAL CONTROL</small></div></div>
      <div className="sidebar-caption">NAVEGACIÓN</div>
      <nav className="side-nav"><a className="active" href="#overview"><LayoutDashboard size={18} /> Panel general</a><a href="#analysis"><Activity size={18} /> Analítica</a><a href="#process"><Layers3 size={18} /> Proceso</a><a href="#system"><Cpu size={18} /> Diagnóstico</a></nav>
      <div className="sidebar-spacer" />
      <div className="device-mini"><div className="device-mini-top"><span className="device-icon"><Cpu size={18}/></span><StatusPill ok={deviceOnline} label={deviceOnline ? "En línea" : "Sin dispositivo"} /></div><strong>Marmita de 100 L</strong><small>Unidad de pasteurización</small><span className="device-mini-id">{t.deviceId || "SCP-100"}</span></div>
      <div className="sidebar-footer"><ShieldCheck size={16} /> Monitoreo de solo lectura</div>
    </aside>

    <main className="main" id="overview">
      <header className="topbar">
        <div className="breadcrumb"><span>Operaciones</span><span className="slash">/</span><strong>Centro de monitoreo</strong></div>
        <div className="top-actions">
          <span className={`live-indicator ${online ? "online" : "offline"}`}><span className="live-dot" /> {online ? "EN VIVO" : "DESCONECTADO"}</span>
          <button className="icon-button theme-toggle" onClick={() => setDark(v => !v)} title="Alternar tema" aria-label="Alternar tema"><Monitor size={18} /></button>
          <span className="avatar">SC</span>
        </div>
      </header>

      <div className="content">
        <motion.div className="hero" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
          <div className="hero-topline"><span className="eyebrow">SISTEMA DE PASTEURIZACIÓN <span className="sep">/</span> MONITOREO</span><span className="hero-date">{new Date().toLocaleDateString("es-CO", { day: "numeric", month: "long", year: "numeric" })}</span></div>
          <div className="hero-title-row">
            <div><h1>Panel de control <span>industrial.</span></h1><p>Supervisión del proceso térmico de leche en tiempo real.</p></div>
            <div className="batch-id"><small>LOTE ACTUAL</small><strong>{t.batchId || "—"}</strong></div>
          </div>
          <div className="hero-bottom">
            <span><CircleDot size={15} /> ESTADO DEL PROCESO</span>
            <div className={`current-status ${stateIsAlarm ? "warning" : ""}`}><span className="dot" />{labels[t.state] || t.state}</div>
            <span className="hero-message">{t.stageMessage || "Esperando actualización…"}</span>
          </div>
        </motion.div>

        
        {!online && <div className="disconnect-banner"><WifiOff size={16}/> No hay conexión con el backend. Los valores visibles pueden estar desactualizados.</div>}
        {!deviceOnline && <div className="disconnect-banner"><WifiOff size={16}/> {hasReading ? "ESP32 desconectada o datos desactualizados. Última muestra histórica, no en vivo." : "Esperando datos reales de la ESP32. No hay telemetría disponible."} El panel solo monitorea: no controla el equipo.</div>}

        <div className="section-label"><span>INDICADORES PRINCIPALES</span><span className="section-rule" /></div>
        <div className="gauge-grid">
          <Card className="gauge-card" delay={.06}>
            <CardHeading icon={Thermometer} title="Temperatura actual" extra={<span className="small-link">PT100 / MAX31865</span>} />
            <Ring value={tempProgress} main={temperatureText} sub="CELSIUS" color="#65b7ff" caption={hasReading ? "Temperatura del producto" : "Esperando PT100"}/>
            <div className="gauge-meta"><div><small>OBJETIVO</small><strong>{objectiveText}</strong></div><div><small>MÍNIMO</small><strong>{minimumText}</strong></div></div>
          </Card>
          <Card className="gauge-card" delay={.11}>
            <CardHeading icon={Timer} title="Tiempo de mantenimiento" extra={<span className="small-link">{t.counting ? "En curso" : "En pausa"}</span>} />
            <Ring value={timeProgress} main={hasReading ? timeText(t.remainingMs) : "—"} sub="RESTANTE" color="#58cbb4" caption={hasReading ? "Temporizador acumulativo" : "Sin temporizador recibido"}/>
            <div className="gauge-meta"><div><small>DURACIÓN TOTAL</small><strong>{hasReading ? timeText(t.durationMs) : "—"}</strong></div><div><small>AVANCE</small><strong>{Math.round(timeProgress)} %</strong></div></div>
          </Card>
          <Card className="gauge-card" delay={.16}>
            <CardHeading icon={Layers3} title="Avance del proceso" extra={<span className="small-link">Ciclo actual</span>} />
            <Ring value={realProgress} main={hasReading ? `${Math.round(realProgress)}%` : "—"} sub="COMPLETADO" color="#b39aff" caption={labels[t.state] || t.state}/>
            <div className="gauge-meta"><div><small>ETAPA</small><strong className="truncate">{labels[t.state] || t.state}</strong></div><div><small>LOTE</small><strong>{t.batchId || "—"}</strong></div></div>
          </Card>
        </div>

        <div className="metric-grid">
          <Card delay={.19}><Metric label="Sensor de posición" value={!hasReading ? "Sin datos" : t.positionOK ? "Posición correcta" : "Posición insegura"} icon={ShieldCheck} description={`Entrada GPIO27 · ${t.gpio27}`} tone={t.positionOK ? "green" : "orange"} /></Card>
          <Card delay={.22}><Metric label="Permiso del motor" value={!hasReading ? "Sin datos" : t.motorPermit ? "Habilitado" : "Deshabilitado"} icon={Zap} description={`Marcha solicitada: ${t.startRequested ? "Sí" : "No"}`} tone={t.motorPermit ? "green" : ""} /></Card>
          <Card delay={.25}><Metric label="Estado de alarma" value={!hasReading ? "Sin datos" : t.alarm ? "Alarma activa" : "Sin alarmas"} icon={Bell} description={t.alarm ? "Requiere atención" : "Sin alerta en curso"} tone={t.alarm ? "orange" : "green"} /></Card>
          <Card delay={.28}><Metric label="Estado de PT100" value={!hasReading ? "Sin datos" : t.pt100Valid ? "Lectura válida" : "Sin lectura válida"} icon={Gauge} description={`${t.consecutiveFaults ?? 0} / ${t.faultLimit ?? 50} fallos`} tone={t.pt100Valid ? "green" : "orange"} /></Card>
        </div>

        <div className="dashboard-columns" id="analysis">
          <Card className="chart-card" delay={.31}>
            <CardHeading icon={Activity} title="Histórico de temperatura" extra={<span className="small-link">Últimas 180 muestras</span>} />
            <div className="chart-summary"><div><span>LECTURA ACTUAL</span><strong>{Number.isFinite(t.temperature) ? Number(t.temperature).toFixed(2) : "—"} <small>°C</small></strong></div><div className="chart-legends"><span><i className="legend-blue"/>Medición</span><span><i className="legend-green"/>Objetivo</span><span><i className="legend-orange"/>Límite inferior</span></div></div>
            <TelemetryChart history={snapshot?.history} objective={t.objective} minimum={t.minTemperature} />
          </Card>
          <Card className="events-card" delay={.34}>
            <CardHeading icon={History} title="Registro de eventos" extra={<span className="small-link">Últimos eventos</span>} />
            <EventList events={snapshot?.events || t.events} />
          </Card>
        </div>

        <div className="bottom-columns" id="process">
          <Card className="process-card" delay={.36}>
            <CardHeading icon={Layers3} title="Etapas de pasteurización" extra={<span className="small-link">Secuencia SCP-100</span>} />
            <StageProgress current={t.state} progress={t.progress} />
          </Card>
          <Card className="diagnostics-card" delay={.4}>
            <div id="system"><CardHeading icon={Cpu} title="Diagnóstico del controlador" extra={<StatusPill ok={t.pt100Valid} label={t.pt100Valid ? "Normal" : "Atención"} />} /></div>
            <div className="diagnostics-grid">
              <Field label="Modelo / controlador">{t.deviceId || "SCP-100"}</Field>
              <Field label="Origen de los datos">{hasReading ? "ESP32 real" : "Sin conexión"}</Field>
              <Field label="Última muestra">{formatClock(t.timestamp)}</Field>
              <Field label="Tiempo encendido">{Math.floor((t.uptimeSec || 0) / 60)} min</Field>
              <Field label="Valor RAW" code>{t.raw ?? "—"}</Field>
              <Field label="Fallo MAX31865" code>{t.maxFault || "0x00"}</Field>
              <Field label="Errores consecutivos" code>{`${t.consecutiveFaults ?? 0} / ${t.faultLimit ?? 50}`}</Field>
              <Field label="Autorización">{t.authorized ? "Autorizado" : "No autorizado"}</Field>
              <Field label="Confirmación pendiente">{t.awaitingConfirmation ? "Sí" : "No"}</Field>
              <Field label="Motivo de fallo">{t.faultReason || "NINGUNO"}</Field>
            </div>
            <div className="diagnostics-footer"><ShieldCheck size={16}/><span>Panel de monitoreo. No envía órdenes de control a la ESP32.</span></div>
          </Card>
        </div>
        <footer className="site-footer"><span>SCP—100 <span className="muted">/</span> Sistema de monitoreo térmico</span><span>WebSocket: {online ? "conectado" : "sin conexión"} · {freshness === null ? "Sin datos" : `Última recepción hace ${freshness}s`}</span></footer>
      </div>
    </main>
  </div>;
}
export default App;
