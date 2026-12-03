# Firmware ESP32 – SCP-100

`SCP100.ino` es el firmware con control original conservado y telemetría saliente de solo lectura. La versión base procede de `secuenciador_marmita_responsivo.ino`.

## Bibliotecas
Instalar desde Arduino IDE: **Adafruit MAX31865**, **hd44780** y **HTTPClient y WiFiClientSecure** (incluidas en ESP32 Arduino Core). FreeRTOS y WiFi vienen con ESP32 Arduino Core.

## Preparación
1. Copiar `telemetry_config.example.h` como `telemetry_config.h` en la carpeta `firmware/SCP100`.
2. Escribir las credenciales Wi-Fi y el dominio del backend en `WS_HOST` (sin `https://`); para Render usar puerto `443`, `TELEMETRY_TLS=1` y token generado con Node:
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
3. Colocar el mismo token en `backend/.env` como `ESP32_TOKEN`.
4. Para LAN privada: `TELEMETRY_TLS=0`; backend y ESP32 deben estar en la misma red, el firewall debe permitir TCP 3001. La IP no es `localhost`.
5. Para Internet: `TELEMETRY_TLS=1`, puerto 443 y certificado CA raíz PEM apropiado en `WS_CA_CERT`. La ESP32 envía `POST /api/device/telemetry` sobre HTTPS con `x-device-token`; el dashboard sigue usando WebSocket. No se deshabilita validación TLS. **No usar WS sin TLS en redes públicas.**

El firmware calcula JSON en `loop()` y lo copia a una cola de un elemento cada segundo. Una tarea FreeRTOS separada maneja Wi-Fi/HTTPS POST y descarta muestras obsoletas. Así los intentos de conexión no bloquean directamente el bucle de botones y control. Aun así, el ESP32 no sustituye un circuito independiente de parada segura o enclavamiento del motor.

Se conserva: objetivo, tolerancia, PT100, límite 50 lecturas, GPIO27, confirmaciones, alarmas, pausa/reanudación, temporizador y reinicio de lote. No se agregan órdenes remotas.

**Nota:** el relé de permiso del firmware original depende de `autorizado`, no de `marchaSolicitada`. Verifica el circuito eléctrico antes de conectar potencia. Código pendiente de validación en hardware; no constituye protección industrial certificada.
