import { useEffect, useRef, useState } from "react";

const configured = (import.meta.env.VITE_API_URL || "").replace(/\/$/, "");
const API = configured || window.location.origin;
const WS = API.replace(/^http/, "ws");

export function useTelemetry() {
  const [snapshot, setSnapshot] = useState(null);
  const [connection, setConnection] = useState("connecting");
  const [lastSeen, setLastSeen] = useState(null);
  const retry = useRef(0);
  useEffect(() => {
    let active = true;
    let socket;
    let timer;
    const connect = () => {
      if (!active) return;
      setConnection("connecting");
      socket = new WebSocket(`${WS}/ws/dashboard`);
      socket.onopen = () => { retry.current = 0; setConnection("online"); };
      socket.onmessage = e => {
        try {
          const msg = JSON.parse(e.data);
          if (msg.type === "snapshot") {
            setSnapshot(msg); setLastSeen(Date.now());
          }
        } catch { /* ignore malformed packets */ }
      };
      socket.onerror = () => { if (active) setConnection("offline"); };
      socket.onclose = () => {
        if (!active) return;
        setConnection("offline");
        const delay = Math.min(1000 * 2 ** retry.current++, 10000);
        timer = setTimeout(connect, delay);
      };
    };
    fetch(`${API}/api/telemetry`).then(r => r.ok ? r.json() : null).then(d => { if (active && d?.type === "snapshot") setSnapshot(d); }).catch(() => {});
    connect();
    return () => { active = false; clearTimeout(timer); socket?.close(); };
  }, []);
  return { snapshot, connection, lastSeen };
}
