const STATES = [
  { state: "CALENTAMIENTO", duration: 35, from: 24, to: 38, progress: [0, 34], message: "Calentando leche" },
  { state: "ESPERA_OBJETIVO", duration: 8, from: 38, to: 37.2, progress: [34, 38], message: "Objetivo alcanzado · apagar calentador y confirmar" },
  { state: "MANTENIMIENTO", duration: 24, from: 37.2, to: 34, progress: [38, 67], message: "Mantenimiento · cuenta regresiva" },
  { state: "ESPERA_ENCENDIDO", duration: 8, from: 29.5, to: 29.5, progress: [67, 68], message: "Temperatura baja · confirmar encendido" },
  { state: "RECUPERANDO", duration: 16, from: 30, to: 38, progress: [68, 71], message: "Recuperando temperatura" },
  { state: "ESPERA_APAGADO", duration: 8, from: 38, to: 38, progress: [71, 73], message: "Objetivo recuperado · apagar y confirmar" },
  { state: "MANTENIMIENTO", duration: 25, from: 38, to: 37.2, progress: [73, 93], message: "Mantenimiento reanudado" },
  { state: "FINALIZADO", duration: 12, from: 37.2, to: 36, progress: [100, 100], message: "Proceso finalizado" },
  { state: "DESCARGA", duration: 13, from: 36, to: 35, progress: [100, 100], message: "Descarga de leche" },
  { state: "ESPERA_INICIO", duration: 8, from: 35, to: 34, progress: [0, 0], message: "Esperando nuevo lote" }
];

const TOTAL = STATES.reduce((sum, item) => sum + item.duration, 0);
const INITIAL_REMAINING = 120;
export function createSimulator() {
  let elapsed = 0;
  let batch = 1;
  let lastState = "";
  let remaining = INITIAL_REMAINING;
  let events = [];
  const start = Date.now();
  const add = (level, message) => {
    events.unshift({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, timestamp: new Date().toISOString(), level, message });
    events = events.slice(0, 30);
  };
  add("info", "Simulador de telemetría iniciado");
  function next() {
    let second = elapsed % TOTAL;
    const cycle = Math.floor(elapsed / TOTAL);
    if (cycle + 1 !== batch) { batch = cycle + 1; remaining = INITIAL_REMAINING; add("info", "Nuevo lote de leche"); }
    let stage = STATES[0];
    let local = second;
    for (const item of STATES) {
      if (local < item.duration) { stage = item; break; }
      local -= item.duration;
    }
    const t = local / Math.max(stage.duration - 1, 1);
    const state = stage.state;
    if (state !== lastState) {
      add(["ESPERA_ENCENDIDO", "ESPERA_APAGADO", "FINALIZADO"].includes(state) ? "warning" : "info", stage.message);
      lastState = state;
    }
    if (state === "MANTENIMIENTO" && remaining > 0) remaining = Math.max(0, remaining - 3);
    if (state === "ESPERA_INICIO") remaining = INITIAL_REMAINING;
    const temperature = +(stage.from + (stage.to - stage.from) * t + Math.sin(elapsed / 4) * 0.13).toFixed(2);
    const positionOK = state !== "DESCARGA";
    const alarm = ["ESPERA_OBJETIVO", "ESPERA_ENCENDIDO", "ESPERA_APAGADO", "FINALIZADO"].includes(state);
    const requested = state === "CALENTAMIENTO" && local > 3;
    const permit = requested && positionOK && temperature < 38;
    const out = {
      schemaVersion: 1, deviceId: "SCP-100", source: "demo", timestamp: new Date().toISOString(),
      batchId: `LOTE-${String(batch).padStart(3, "0")}`, state, previousState: lastState,
      stageMessage: stage.message,
      temperature, lastGoodTemperature: temperature,
      objective: 38, tolerance: 8, minTemperature: 30,
      durationMs: INITIAL_REMAINING * 1000, remainingMs: remaining * 1000,
      counting: state === "MANTENIMIENTO", awaitingConfirmation: ["ESPERA_OBJETIVO", "ESPERA_ENCENDIDO", "ESPERA_APAGADO"].includes(state),
      progress: +(stage.progress[0] + (stage.progress[1] - stage.progress[0]) * t).toFixed(1),
      positionOK, gpio27: positionOK ? 0 : 1, pt100Valid: true, raw: Math.round(12800 + (temperature - 28) * 43),
      maxFault: "0x00", consecutiveFaults: 0, faultLimit: 50, faultReason: "NINGUNO",
      authorized: requested, startRequested: requested, motorPermit: permit, alarm,
      uptimeSec: Math.floor((Date.now() - start) / 1000),
      events
    };
    elapsed += 1;
    return out;
  }
  return { next };
}
