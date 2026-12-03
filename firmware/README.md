# Firmware ESP32 — SCP-100

Este sketch parte de `secuenciador_marmita_responsivo.ino` (la versión más reciente suministrada por el chat) y **agrega telemetría saliente**. Conserva control de PT100, GPIO27, LCD, botones, estados, confirmaciones, alarmas, y reinicio de lote.

## Preparación

1. Instalar en Arduino IDE: **Adafruit MAX31865**, **hd44780**, **WebSockets by Markus Sattler / Links2004**.
2. Copiar `telemetry_config.example.h` como `telemetry_config.h` dentro de la carpeta de este sketch.
3. Configurar Wi-Fi, host del servidor y `ESP32_TOKEN` (exactamente igual a `backend/.env`).
4. Para pruebas locales usar IP LAN del PC, puerto 3001 y `TELEMETRY_TLS=0`. **No usar ws sin TLS fuera de una red privada confiable.**
5. Para Render/Internet, configurar `TELEMETRY_TLS=1`, `WS_PORT=443`, `WS_HOST` como dominio del servidor y **certificado CA PEM válido** en `WS_CA_CERT`. Sin CA, el firmware no iniciará una conexión insegura.
6. Subir el sketch. El frontend es de solo lectura y el servidor solo admite telemetría, no órdenes al equipo.

La telemetría se envía una vez por segundo. Al iniciar otro lote, se genera un nuevo ID de lote. Los datos de temperatura inválida se envían como JSON `null`, no cero.

**Nota de seguridad industrial:** El bucle WebSocket puede bloquear temporalmente por problemas de red o negociación TLS. La parada de emergencia y los interbloqueos del motor deben estar implementados por hardware independiente del ESP32; no utilizar Wi-Fi o el dashboard como sistema de protección. El comando del relé de permiso del sketch original se basa en autorización, no en la bandera `marchaSolicitada`; verificar físicamente la integración del contactor antes de conectar potencia.

La conexión de red no se ha verificado todavía en hardware real.
