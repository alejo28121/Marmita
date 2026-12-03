#pragma once
// Copiar como telemetry_config.h y completar en local.
// No subir a GitHub este archivo con credenciales reales.
#define WIFI_SSID "NOMBRE_WIFI"
#define WIFI_PASSWORD "CLAVE_WIFI"

// Para backend local en la misma red: IP LAN del computador,
// por ejemplo "192.168.1.100"; nunca "localhost" desde ESP32.
#define WS_HOST "192.168.1.100"
#define WS_PORT 3001
#define WS_PATH "/ws/esp32"

// 0 = ws local sin TLS (solo LAN aislada). 1 = WSS con CA.
#define TELEMETRY_TLS 0

// Debe coincidir con ESP32_TOKEN en backend/.env.
// Generar al menos 32 caracteres aleatorios.
#define ESP32_TOKEN "REEMPLAZAR_TOKEN_ALEATORIO_DE_32_CARACTERES"

// Obligatorio cuando TELEMETRY_TLS = 1:
// PEGAR CERTIFICADO RAIZ PEM DEL SERVIDOR PUBLICO.
static const char WS_CA_CERT[] = R"PEM(
)PEM";
