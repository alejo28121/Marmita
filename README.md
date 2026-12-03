# SCP-100 · Telemetría real de marmita

Panel industrial **de solo lectura** para supervisar la secuencia de calentamiento y pasteurización de leche con ESP32. **Sin simulador, sin login y sin comandos remotos.** Si la ESP32 no está conectada, el dashboard muestra "sin datos" y no inventa temperaturas.

## Arquitectura

```text
ESP32 (PT100, GPIO27, pulsadores, estados)
       └── WiFi / HTTPS POST (/api/device/telemetry) ──> Express + ws
                                                      ├── /api/health
                                                      ├── /api/telemetry
                                                      └── /ws/dashboard ──> React, Motion, Recharts
```

- `frontend/`: React + Vite + Motion (`motion/react`) + Lucide React + Recharts.
- `backend/`: Node.js + Express + Helmet + CORS, HTTPS POST con token para la ESP32, rate limits, validación estricta y WebSocket para el dashboard.
- `firmware/SCP100/`: sketch ESP32, telemetría JSON periódica en cola FreeRTOS y envío HTTPS desde otra tarea.

No se agregó Supabase todavía: el backend guarda solo **las últimas 180 temperaturas en memoria** y eventos recientes. No es persistente ni auditable tras reiniciar el servidor. Si deseas históricos permanentes, instalaremos Supabase posteriormente.

## Instalación

Requisitos: Node 20.19+ o Node 22.12+ y Arduino IDE con ESP32 Arduino Core.

```bash
git pull origin main
npm install
```

Generar secreto aleatorio local (no publicarlo):

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Crear `backend/.env` a partir de `backend/.env.example`:

```dotenv
PORT=3001
HOST=0.0.0.0
CORS_ORIGIN=http://localhost:5173
ESP32_TOKEN=PEGAR_AQUI_TOKEN_ALEATORIO_GENERADO
```

Para redes domésticas, abre solamente el puerto 3001 en el firewall local a las IP de la LAN que deban acceder (no abrir acceso público). El servidor escucha en `0.0.0.0` para que la ESP32 pueda enviar datos. `ESP32_TOKEN` es obligatorio: si no está configurado o es débil, la conexión del equipo se deshabilita.

```bash
npm run dev
```

- Panel: **http://localhost:5173**
- API: **http://localhost:3001/api/health**
- WebSocket dashboard: **ws://localhost:3001/ws/dashboard**
- Telemetría ESP32: **POST http://IP-LAN-DEL-PC:3001/api/device/telemetry** en LAN aislada o **HTTPS** con CA válida hacia Render, autenticación por cabecera `x-device-token`.

## Firmware

Ver instrucciones específicas en [firmware/README.md](firmware/README.md). Hay que copiar `firmware/SCP100/telemetry_config.example.h` a `firmware/SCP100/telemetry_config.h` y completar SSID, clave WiFi, IP local del PC y mismo token.

`telemetry_config.h` está excluido de git para evitar que subas secretos. El firmware envía JSON a intervalos aproximados de un segundo por HTTPS POST. La cola de telemetría se limita a la última muestra para no interferir con la lógica del proceso si la red falla.

Para producción remota, usar **HTTPS** con certificado CA configurado. El firmware comprueba el certificado y la hora NTP antes de publicar. **Nunca enviar telemetría ni token sin TLS a través de Internet**.

## API

- `GET /api/health`: salud del backend, presencia de dispositivo, antigüedad de la última telemetría.
- `GET /api/telemetry`: snapshot actual, histórico en memoria y eventos.
- `WS /ws/dashboard`: servidor transmite snapshots de solo lectura; rechaza comandos.
- `POST /api/device/telemetry`: recibe JSON de una ESP32 autenticada mediante `x-device-token` (la ruta WebSocket `/ws/esp32` queda por compatibilidad).

Los snapshots incluyen `deviceConnected` y `stale`. Una muestra se considera obsoleta si el equipo se desconectó o lleva más de 7 segundos sin transmitir. Una desconexión **no** transforma la última lectura en una lectura válida actual.

## Seguridad sin autenticación de usuarios

El backend incluye:
- Token aleatorio por dispositivo en cabecera y comparación en tiempo constante.
- Sin endpoints para encender motor, modificar parámetros o confirmar procesos.
- Validación de formato JSON y límites de tamaño y frecuencia.
- Máximo de conexiones de dashboard y heartbeat para expulsar clientes muertos.
- Encabezados HTTP de Helmet, política CORS, comprobación de `Origin` en el WebSocket web y límites de peticiones.
- Credenciales en archivos `.env` y `telemetry_config.h` ignorados por git.

**Importante:** no agregar login significa que la API y el panel **no tienen control de acceso para lectores**. CORS y `Origin` **no son autenticación**; cualquier cliente que tenga acceso de red a `/api/telemetry` puede leer datos. Usa una red privada/VPN o una política de firewall/reverse proxy si los datos son sensibles. No exponer el dashboard públicamente sin aislamiento de red.

## Advertencia industrial

La interfaz y red son exclusivamente de supervisión. El control del motor, parada de emergencia, enclavamiento de posición y el calentador requieren un circuito de seguridad independiente del ESP32 y el servidor. La duración y temperatura de pasteurización deben validarse con el proceso sanitario específico. El permiso original del firmware depende de `autorizado`, no de `marchaSolicitada`; revisar el circuito antes de energizar potencia.

## Despliegue posterior

Frontend estático en Vercel y backend WebSocket persistente en Render. Antes de hacerlo público, restringir la lectura mediante acceso de red privado, firewall o VPN; no exponer un dashboard sin login a Internet.
