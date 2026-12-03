# SCP-100 — Dashboard de marmita

Panel de monitoreo en tiempo real para el secuenciador de calentamiento y pasteurización de leche.

## Stack
- Frontend: React + Vite + Motion (`motion/react`) + Lucide React + Recharts.
- Backend: Express + WebSocket (`ws`), modo simulador y modo dispositivo.
- Base de datos: todavía no se necesita. La gráfica mantiene 180 muestras en memoria. Supabase PostgreSQL queda previsto para históricos persistentes de lotes.

## Iniciar en local
Necesitas Node.js 20.19+ o 22.12+ y npm.

```bash
npm install
npm run dev
```

- Dashboard: http://localhost:5173
- API: http://localhost:3001/api/health
- WebSocket dashboard: ws://localhost:3001/ws/dashboard
- WebSocket futuro ESP32: ws://localhost:3001/ws/esp32

El modo predeterminado es **demo**; produce mediciones sintéticas cada segundo y recorre los estados de calentamiento, objetivo, mantenimiento, recuperación, finalizado y descarga. No representa tiempos reales de producción.

## Backend
Copiar `backend/.env.example` a `backend/.env`. Variables:
- `PORT=3001`
- `CORS_ORIGIN=http://localhost:5173` (múltiples orígenes separados por coma)
- `TELEMETRY_MODE=demo` o `device`
- `ESP32_TOKEN=<token-seguro>` para conectar el futuro equipo

Con `TELEMETRY_MODE=device`, se desactiva el simulador y se esperan mensajes JSON del dispositivo vía `/ws/esp32`. Se autentica con cabecera `x-device-token` o, para dispositivos que no permiten cabeceras, `?token=<token>`; para producción **usar WSS**, no registrar el token ni compartirlo.

## Frontend
`frontend/.env.example` contiene `VITE_API_URL=http://localhost:3001`. Para alojar frontend y backend en dominios distintos, establece `VITE_API_URL` con la URL HTTPS pública del backend **antes del build**. En local Vite redirige `/api` y `/ws` al servidor de backend.

```bash
npm run build
```

## API
- `GET /api/health`: estado del servidor y conexión de dispositivo.
- `GET /api/telemetry`: última muestra, eventos e histórico en memoria.
- `WS /ws/dashboard`: recibe snapshots en tiempo real; solo lectura.
- `WS /ws/esp32`: recibe mensajes autenticados de telemetría en modo dispositivo. No acepta órdenes de control.

## Formato JSON futuro del ESP32

```json
{
  "schemaVersion": 1,
  "deviceId": "SCP-100",
  "batchId": "LOTE-001",
  "state": "MANTENIMIENTO",
  "stageMessage": "Mantenimiento en curso",
  "temperature": 37.5,
  "lastGoodTemperature": 37.5,
  "objective": 38,
  "tolerance": 8,
  "minTemperature": 30,
  "durationMs": 900000,
  "remainingMs": 540000,
  "counting": true,
  "awaitingConfirmation": false,
  "progress": 65,
  "positionOK": true,
  "gpio27": 0,
  "pt100Valid": true,
  "raw": 13264,
  "maxFault": "0x00",
  "consecutiveFaults": 0,
  "faultLimit": 50,
  "faultReason": "NINGUNO",
  "authorized": false,
  "startRequested": false,
  "motorPermit": false,
  "alarm": false,
  "uptimeSec": 1140
}
```

Este formato será implementado en el ESP32 en una etapa posterior. El firmware actual imprime texto por Serial; **no** envía aún este JSON.

## Seguridad operativa
Esta aplicación es una interfaz **de supervisión**, no un dispositivo de seguridad. El motor, interbloqueo por posición, STOP, protección térmica y calentador necesitan controles independientes del navegador, Wi-Fi y backend. La pasteurización requiere parámetros de temperatura/tiempo validados. Antes de publicar el dashboard en Internet, incorporar autenticación de usuarios.

## Despliegue previsto
Frontend Vercel, backend Render con soporte WebSocket. Posteriormente Supabase para lotes, muestras y eventos persistentes.
