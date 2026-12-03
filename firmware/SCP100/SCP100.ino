
#include <Arduino.h>
#include <time.h>
#include <WiFi.h>
#include <WebSocketsClient.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/task.h>
#include "telemetry_config.h"
#include <SPI.h>
#include <Wire.h>
#include <math.h>
#include <Adafruit_MAX31865.h>
#include <hd44780.h>
#include <hd44780ioClass/hd44780_I2Cexp.h>

// =========================================
// PINES
// =========================================
constexpr uint8_t PIN_START = 12;
constexpr uint8_t PIN_STOP = 14;
constexpr uint8_t PIN_CONFIRMAR = 33;
constexpr uint8_t PIN_SENSOR = 27;

constexpr uint8_t PIN_PERMISO = 25;
constexpr uint8_t PIN_ALARMA = 26;

constexpr uint8_t PIN_SDA = 21;
constexpr uint8_t PIN_SCL = 22;

constexpr uint8_t MAX_CS = 5;
constexpr uint8_t MAX_SCK = 18;
constexpr uint8_t MAX_MISO = 19;
constexpr uint8_t MAX_MOSI = 23;

// =========================================
// POLARIDADES
// =========================================
constexpr bool RELES_ACTIVOS_LOW = true;
constexpr uint8_t SENSOR_OK = LOW;

constexpr uint8_t START_PULSADO = HIGH;
constexpr uint8_t STOP_PULSADO = LOW;
constexpr uint8_t CONFIRMAR_PULSADO = LOW;

// =========================================
// PARAMETROS
// =========================================
constexpr float OBJETIVO_C = 38.0f;
constexpr float TOLERANCIA_C = 8.0f;
constexpr float MIN_MANTENIMIENTO_C = OBJETIVO_C - TOLERANCIA_C;
constexpr uint32_t DURACION_MS = 2UL * 60UL * 1000UL;

constexpr uint32_t PERIODO_PT100_MS = 500;
constexpr uint32_t PERIODO_LCD_MS = 350;
constexpr uint32_t PERIODO_SERIAL_MS = 2000;
constexpr uint32_t REBOTE_MS = 50;

constexpr uint32_t FILTRO_POSICION_MS = 50;

// Mantener configuracion PT100 original
constexpr uint8_t LIMITE_FALLOS_PT100 = 50;

// =========================================
// CALIBRACION PT100 ORIGINAL
// =========================================
constexpr float RNOMINAL = 100.0f;
constexpr float RREF = 419.0f;
constexpr float FACTOR = 109.0f / 163.89f;
constexpr float OFFSET_C = 5.4f;

// =========================================
// MODULOS
// =========================================
// Telemetria: WebSocket de salida, solo lectura.
WebSocketsClient telemetryWs;
bool telemetryWsConfigured = false;
bool telemetryWsConnected = false;
bool telemetryConfigFailed = false;
bool telemetryNtpStarted = false;
bool telemetryWiFiWasUp = false;
uint32_t telemetryNtpLastLog = 0;
uint32_t telemetryLastSend = 0;
uint32_t telemetryLastWifiAttempt = 0;
uint32_t telemetryLastWsTick = 0;
// Cola de 1 elemento: el bucle de control nunca espera a la red.
QueueHandle_t telemetryQueue = nullptr;
uint32_t telemetryBatch = 1;
char telemetryBootId[20] = {0};
float telemetryStartTemperature = NAN;

Adafruit_MAX31865 pt100(MAX_CS);
hd44780_I2Cexp lcd;

bool lcdOK = false;
bool maxOK = false;

// =========================================
// ESTADOS
// =========================================
enum class Estado {
  CALENTAMIENTO,
  ESPERA_70,
  MANTENIMIENTO,
  FINALIZADO,
  DESCARGA,
  FALLO
};

Estado estado = Estado::CALENTAMIENTO;
Estado estadoAnterior = Estado::CALENTAMIENTO;

const char* motivoFallo = "NINGUNO";

// =========================================
// VARIABLES GENERALES
// =========================================
bool posicionOK = false;
bool temperaturaValida = false;

bool autorizado = false;
bool marchaSolicitada = false;

bool alarma = false;
bool permiso = false;

uint8_t fallosConsecutivos = 0;

uint16_t rtdRaw = 0;
uint8_t maxFault = 0;

float temperatura = NAN;
float ultimaTemperaturaBuena = NAN;

uint32_t ultimoPT100 = 0;
uint32_t ultimoLCD = 0;
uint32_t ultimoSerial = 0;

// =========================================
// POSICION
// =========================================
bool errorPosicionPendiente = false;
uint32_t inicioErrorPosicion = 0;

// =========================================
// TEMPORIZADOR ACUMULATIVO
// =========================================
// restante conserva el tiempo al pausar.
// contando indica si el reloj avanza.
// esperaConfirmacion exige pulsacion manual
// para reanudar tras una bajada de 70 C.

bool contando = false;
enum class RecuperacionCalor {
  NINGUNA,
  CONFIRMAR_ENCENDIDO,
  CALENTANDO,
  CONFIRMAR_APAGADO
};

RecuperacionCalor recuperacionCalor = RecuperacionCalor::NINGUNA;
bool esperaConfirmacion = false;

uint32_t inicioConteo = 0;
uint32_t restante = DURACION_MS;

// =========================================
// PULSADORES
// =========================================
struct Boton {
  uint8_t pin;
  uint8_t activo;
  uint8_t anterior;
  uint8_t estable;
  uint32_t cambio;
  bool armado;
};

Boton btnStart{
  PIN_START, START_PULSADO,
  LOW, LOW, 0, false
};

Boton btnStop{
  PIN_STOP, STOP_PULSADO,
  HIGH, HIGH, 0, false
};

Boton btnConfirmar{
  PIN_CONFIRMAR, CONFIRMAR_PULSADO,
  HIGH, HIGH, 0, false
};

// =========================================
// RELES
// =========================================
void rele(uint8_t pin, bool activo) {
  digitalWrite(
    pin,
    RELES_ACTIVOS_LOW
      ? (activo ? LOW : HIGH)
      : (activo ? HIGH : LOW)
  );
}

void quitarPermiso() {
  permiso = false;
  marchaSolicitada = false;
  rele(PIN_PERMISO, false);
}

// =========================================
// NOMBRES DE ESTADOS
// =========================================
const char* nombreEstado(Estado e) {
  switch (e) {
    case Estado::CALENTAMIENTO:
      return "CALENTAMIENTO";
    case Estado::ESPERA_70:
      return "ESPERA OBJETIVO";
    case Estado::MANTENIMIENTO:
      return "MANTENIMIENTO";
    case Estado::FINALIZADO:
      return "FINALIZADO";
    case Estado::DESCARGA:
      return "DESCARGA";
    case Estado::FALLO:
      return "FALLO";
  }
  return "DESCONOCIDO";
}

void pasarA(Estado nuevo, const char* razon) {
  if (estado == nuevo) return;

  estado = nuevo;

  Serial.printf(
    "[ESTADO] %s | %s\n",
    nombreEstado(estado),
    razon
  );
}

// =========================================
// ANTIRREBOTE PULSADORES
// =========================================
void iniciarBoton(Boton &b) {
  pinMode(b.pin, INPUT_PULLUP);

  b.anterior = b.estable = digitalRead(b.pin);
  b.cambio = millis();
  b.armado = b.estable != b.activo;
}

bool pulsacion(Boton &b) {
  uint8_t actual = digitalRead(b.pin);

  if (actual != b.anterior) {
    b.anterior = actual;
    b.cambio = millis();
  }

  if (
    millis() - b.cambio < REBOTE_MS ||
    actual == b.estable
  ) {
    return false;
  }

  b.estable = actual;

  if (actual != b.activo) {
    b.armado = true;
    return false;
  }

  if (!b.armado) return false;

  b.armado = false;
  return true;
}

// =========================================
// CONVERSION PT100
// =========================================
float temperaturaDesdeOhm(float resistencia) {
  constexpr float A = 3.9083e-3f;
  constexpr float B = -5.775e-7f;

  float d =
    A * A -
    4.0f * B * (1.0f - resistencia / RNOMINAL);

  if (d < 0.0f) return NAN;

  return (-A + sqrtf(d)) / (2.0f * B);
}

// =========================================
// TEMPORIZADOR: CONGELAR TIEMPO
// =========================================
void congelarTemporizador() {
  if (!contando) return;

  uint32_t transcurrido = millis() - inicioConteo;

  if (transcurrido >= restante) {
    restante = 0;
  } else {
    restante -= transcurrido;
  }

  contando = false;
}

// =========================================
// FALLO GENERAL
// =========================================
void registrarFallo(const char* motivo) {
  if (estado == Estado::FALLO) return;
  estadoAnterior = estado;
  motivoFallo = motivo;

  if (estado == Estado::MANTENIMIENTO) {
    congelarTemporizador();
    esperaConfirmacion = true;
    recuperacionCalor = RecuperacionCalor::CONFIRMAR_ENCENDIDO;
  } else {
    contando = false;
    esperaConfirmacion = false;
    recuperacionCalor = RecuperacionCalor::NINGUNA;
    restante = DURACION_MS;
  }

  quitarPermiso();
  autorizado = false;
  alarma = true;
  rele(PIN_ALARMA, true);
  pasarA(Estado::FALLO, motivo);
  Serial.printf("[GUARDADO] %s\n", nombreEstado(estadoAnterior));
}

// =========================================
// PT100: MUESTREO PERIODICO SIN DELAY
// =========================================
// El MAX31865 convierte de forma continua.
// La lectura SPI tarda muy poco y no espera
// los 75 ms del modo readRTD() de Adafruit.
// Mantener el acceso SPI solo desde loop().
// Registro RTD MSB=0x01, fault status=0x07.
uint16_t leerRTDAutomatico() {
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE1));
  digitalWrite(MAX_CS, LOW);
  SPI.transfer(0x01);
  uint8_t msb = SPI.transfer(0xFF);
  uint8_t lsb = SPI.transfer(0xFF);
  digitalWrite(MAX_CS, HIGH);
  SPI.endTransaction();

  // D0 corresponde al indicador de fallo.
  uint16_t registro = ((uint16_t)msb << 8) | lsb;
  return registro >> 1;
}

uint8_t leerEstadoFault() {
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE1));
  digitalWrite(MAX_CS, LOW);
  SPI.transfer(0x07);
  uint8_t fault = SPI.transfer(0xFF);
  digitalWrite(MAX_CS, HIGH);
  SPI.endTransaction();
  return fault;
}

void registrarLecturaInvalida() {
  if (fallosConsecutivos < LIMITE_FALLOS_PT100) {
    ++fallosConsecutivos;
  }

  // Evitar inundar el monitor serie, sobre todo
  // si falla continuamente. El contador sigue
  // avanzando en cada muestreo de 500 ms.
  if (fallosConsecutivos == 1 ||
      fallosConsecutivos % 10 == 0 ||
      fallosConsecutivos == LIMITE_FALLOS_PT100) {
    Serial.printf(
      "[PT100] INVALIDA %u/%u | RAW=%u | FAULT=0x%02X\n",
      fallosConsecutivos, LIMITE_FALLOS_PT100, rtdRaw, maxFault
    );
  }

  if (fallosConsecutivos < LIMITE_FALLOS_PT100) {
    // Mantener el comportamiento previo del proyecto.
    // ADVERTENCIA: dato retenido, no medicion actual.
    return;
  }

  temperaturaValida = false;
  temperatura = NAN;

  if (estado != Estado::FALLO && estado != Estado::DESCARGA) {
    registrarFallo("PT100: limite de lecturas invalidas");
  }
}

void leerPT100() {
  uint32_t ahora = millis();
  if (ahora - ultimoPT100 < PERIODO_PT100_MS) return;
  ultimoPT100 = ahora;

  if (!maxOK) {
    rtdRaw = 0;
    maxFault = 0xFF;
    registrarLecturaInvalida();
    return;
  }

  rtdRaw = leerRTDAutomatico();
  maxFault = leerEstadoFault();

  // No modificar configuracion de conversion automatica.
  // Limpiar el estado de fallo despues de registrarlo.
  if (rtdRaw == 0 || maxFault != 0) {
    if (maxFault != 0) pt100.clearFault();
    registrarLecturaInvalida();
    return;
  }

  float rOriginal = (rtdRaw / 32768.0f) * RREF;
  float rCorregida = rOriginal * FACTOR;
  float t = temperaturaDesdeOhm(rCorregida) + OFFSET_C;

  if (!isfinite(t) || t < 0.0f || t > 120.0f) {
    registrarLecturaInvalida();
    return;
  }

  if (fallosConsecutivos > 0) {
    Serial.printf("[PT100] RECUPERADA tras %u fallos\n",
                  fallosConsecutivos);
  }

  fallosConsecutivos = 0;
  temperaturaValida = true;
  temperatura = t;
  ultimaTemperaturaBuena = t;
}

// =========================================
// SENSOR DE POSICION
// =========================================
void revisarPosicion() {
  bool ahora =
    digitalRead(PIN_SENSOR) == SENSOR_OK;

  if (ahora != posicionOK) {
    posicionOK = ahora;

    Serial.printf(
      "[POSICION] %s | GPIO27=%d\n",
      ahora ? "OK" : "ERROR",
      digitalRead(PIN_SENSOR)
    );
  }

  // En descarga se permite inclinar
  // la marmita, con motor bloqueado.
  if (estado == Estado::DESCARGA) {
    errorPosicionPendiente = false;
    return;
  }

  if (posicionOK) {
    errorPosicionPendiente = false;
    return;
  }

  if (!errorPosicionPendiente) {
    errorPosicionPendiente = true;
    inicioErrorPosicion = millis();
    return;
  }

  if (
    millis() - inicioErrorPosicion >=
    FILTRO_POSICION_MS
  ) {
    registrarFallo("Posicion incorrecta");
  }
}

// =========================================
// LLEGADA A 70 C
// =========================================
void alcanzar70() {
  quitarPermiso();
  autorizado = false;

  alarma = true;
  rele(PIN_ALARMA, true);

  pasarA(
    Estado::ESPERA_70,
    "Temperatura objetivo alcanzada"
  );

  Serial.println(
    "[OPERADOR] Apagar calentador manual"
  );

  Serial.println(
    "[OPERADOR] Pulsar CONFIRMAR"
  );
}

// =========================================
// INICIO DE MANTENIMIENTO
// =========================================
void iniciarMantenimiento() {
  quitarPermiso();
  autorizado = false;
  alarma = false;
  restante = DURACION_MS;
  contando = true;
  esperaConfirmacion = false;
  recuperacionCalor = RecuperacionCalor::NINGUNA;
  inicioConteo = millis();
  pasarA(Estado::MANTENIMIENTO, "Inicio mantenimiento");
  Serial.printf("[TIEMPO] Iniciado: %lu segundos\n",
                (unsigned long)(DURACION_MS / 1000UL));
}

// =========================================
// PAUSAR MANTENIMIENTO
// =========================================
void pausarMantenimiento() {
  if (estado != Estado::MANTENIMIENTO) return;
  if (!contando) return;

  congelarTemporizador();
  esperaConfirmacion = true;
  recuperacionCalor = RecuperacionCalor::CONFIRMAR_ENCENDIDO;
  alarma = true;
  rele(PIN_ALARMA, true);

  Serial.printf("[TEMP BAJA] %.2f C, umbral %.2f C\n",
                temperatura, MIN_MANTENIMIENTO_C);
  Serial.printf("[TIEMPO] Pausado en %02lu:%02lu\n",
                (unsigned long)(restante / 60000UL),
                (unsigned long)((restante / 1000UL) % 60));
  Serial.println("[ALARMA] Encender calentador y CONFIRMAR");
}

// =========================================
// REANUDAR MANTENIMIENTO
// =========================================
void reanudarMantenimiento() {
  if (estado != Estado::MANTENIMIENTO) return;
  if (recuperacionCalor != RecuperacionCalor::CONFIRMAR_APAGADO) {
    Serial.println("[DENEGADO] Falta alcanzar el objetivo");
    return;
  }
  if (!temperaturaValida || temperatura < MIN_MANTENIMIENTO_C) {
    Serial.println("[DENEGADO] Temperatura por debajo del minimo");
    return;
  }

  inicioConteo = millis();
  contando = true;
  esperaConfirmacion = false;
  recuperacionCalor = RecuperacionCalor::NINGUNA;
  alarma = false;
  Serial.printf("[TIEMPO] Reanudado desde %02lu:%02lu\n",
                (unsigned long)(restante / 60000UL),
                (unsigned long)((restante / 1000UL) % 60));
}

// =========================================
// CONTROL DE MANTENIMIENTO
// =========================================
void controlarMantenimiento() {
  if (estado != Estado::MANTENIMIENTO) return;
  quitarPermiso();

  if (!temperaturaValida) {
    pausarMantenimiento();
    return;
  }

  if (contando && temperatura < MIN_MANTENIMIENTO_C) {
    pausarMantenimiento();
    return;
  }

  // Tras confirmar que se encendio el calentador,
  // esperar que vuelva a alcanzar OBJETIVO_C.
  if (recuperacionCalor == RecuperacionCalor::CALENTANDO &&
      temperatura >= OBJETIVO_C) {
    recuperacionCalor = RecuperacionCalor::CONFIRMAR_APAGADO;
    alarma = true;
    rele(PIN_ALARMA, true);
    Serial.printf("[OBJETIVO] %.2f C recuperados\n", OBJETIVO_C);
    Serial.println("[ALARMA] Apagar calentador y CONFIRMAR");
  }

  // Si cayo demasiado durante la confirmacion final,
  // exigir de nuevo confirmar encendido del calentador.
  if (recuperacionCalor == RecuperacionCalor::CONFIRMAR_APAGADO &&
      temperatura < MIN_MANTENIMIENTO_C) {
    recuperacionCalor = RecuperacionCalor::CONFIRMAR_ENCENDIDO;
    alarma = true;
    Serial.println("[TEMP BAJA] Encender calentador y CONFIRMAR");
  }

  if (!contando) return;

  if (tiempoRestanteActual() == 0) {
    restante = 0;
    contando = false;
    esperaConfirmacion = false;
    recuperacionCalor = RecuperacionCalor::NINGUNA;
    alarma = true;
    quitarPermiso();
    pasarA(Estado::FINALIZADO, "Mantenimiento completado");
    Serial.println("[PROCESO] Mantenimiento finalizado");
  }
}

// =========================================
// OBTENER TIEMPO RESTANTE REAL
// =========================================
uint32_t tiempoRestanteActual() {
  if (!contando) return restante;

  uint32_t transcurrido =
    millis() - inicioConteo;

  if (transcurrido >= restante) return 0;

  return restante - transcurrido;
}

// =========================================
// CONFIRMAR
// =========================================
// =========================================
// NUEVO CICLO DE LECHE
// =========================================
void reiniciarProceso() {
  ++telemetryBatch;
  telemetryStartTemperature = NAN;
  quitarPermiso();
  autorizado = false;
  marchaSolicitada = false;
  permiso = false;
  alarma = false;
  rele(PIN_ALARMA, false);
  contando = false;
  esperaConfirmacion = false;
  recuperacionCalor = RecuperacionCalor::NINGUNA;
  inicioConteo = 0;
  restante = DURACION_MS;
  motivoFallo = "NINGUNO";
  estadoAnterior = Estado::CALENTAMIENTO;
  errorPosicionPendiente = false;
  inicioErrorPosicion = 0;
  fallosConsecutivos = 0;
  // No se altera la ultima medicion de sensores; el siguiente
  // loop continuara leyendo la PT100 y la posicion normalmente.
  btnStart.armado = false;
  estado = Estado::CALENTAMIENTO;
  Serial.println("[NUEVO CICLO] Estado, contador y alarmas reiniciados");
  Serial.println("[NUEVO CICLO] Requiere CONFIRMAR y START manuales");
}

void confirmar() {
  Serial.println("[CONFIRMAR] Pulsado");
  if (digitalRead(PIN_STOP) == STOP_PULSADO) {
    Serial.println("[DENEGADO] STOP presionado");
    return;
  }

  if (estado == Estado::FALLO) {
    if (!posicionOK || !temperaturaValida ||
        digitalRead(PIN_SENSOR) != SENSOR_OK) {
      Serial.println("[DENEGADO] Revisar sensores");
      return;
    }

    Estado destino = estadoAnterior;
    if (destino == Estado::FALLO) destino = Estado::CALENTAMIENTO;
    if (destino == Estado::ESPERA_70 &&
        temperatura < MIN_MANTENIMIENTO_C) {
      destino = Estado::CALENTAMIENTO;
    }
    autorizado = false;
    alarma = false;
    marchaSolicitada = false;
    btnStart.armado = false;
    contando = false;
    if (destino == Estado::MANTENIMIENTO) {
      esperaConfirmacion = true;
      recuperacionCalor = RecuperacionCalor::CONFIRMAR_ENCENDIDO;
      alarma = true;
    } else {
      esperaConfirmacion = false;
      recuperacionCalor = RecuperacionCalor::NINGUNA;
      restante = DURACION_MS;
    }
    motivoFallo = "NINGUNO";
    pasarA(destino, "Fallo reconocido; marcha no autorizada");
    return;
  }

  if (estado == Estado::CALENTAMIENTO) {
    if (!posicionOK || !temperaturaValida ||
        digitalRead(PIN_SENSOR) != SENSOR_OK) {
      Serial.println("[DENEGADO] Sensores invalidos");
      return;
    }
    autorizado = true;
    btnStart.armado = false;
    Serial.println("[OK] Autorizado. Pulsar START");
    return;
  }

  if (estado == Estado::ESPERA_70) {
    if (!temperaturaValida || temperatura < MIN_MANTENIMIENTO_C) {
      Serial.printf("[DENEGADO] Temperatura inferior a %.2f C\n",
                    MIN_MANTENIMIENTO_C);
      return;
    }
    iniciarMantenimiento();
    return;
  }

  if (estado == Estado::MANTENIMIENTO) {
    if (recuperacionCalor == RecuperacionCalor::CONFIRMAR_ENCENDIDO) {
      recuperacionCalor = RecuperacionCalor::CALENTANDO;
      alarma = false;
      Serial.println("[OPERADOR] Calentador encendido confirmado");
      Serial.printf("[ESPERA] Recuperar %.2f C (tiempo congelado)\n",
                    OBJETIVO_C);
    } else if (recuperacionCalor == RecuperacionCalor::CONFIRMAR_APAGADO) {
      reanudarMantenimiento();
    }
    return;
  }

  if (estado == Estado::FINALIZADO) {
    quitarPermiso();
    autorizado = false;
    alarma = false;
    pasarA(Estado::DESCARGA, "Descarga habilitada");
    return;
  }

  if (estado == Estado::DESCARGA) {
    if (!posicionOK || !temperaturaValida ||
        digitalRead(PIN_SENSOR) != SENSOR_OK) {
      Serial.println("[DENEGADO] Restaurar posicion y PT100");
      return;
    }
    reiniciarProceso();
    return;
  }
}

// =========================================
// START MANUAL
// =========================================
void startManual() {
  if (
    estado != Estado::CALENTAMIENTO ||
    !autorizado ||
    !posicionOK ||
    !temperaturaValida ||
    digitalRead(PIN_SENSOR) != SENSOR_OK ||
    digitalRead(PIN_STOP) == STOP_PULSADO ||
    temperatura >= OBJETIVO_C
  ) {
    Serial.println("[START] Denegado");
    return;
  }

  marchaSolicitada = true;

  Serial.println(
    "[START] Solicitud de batido registrada"
  );
}

// =========================================
// PULSADORES
// =========================================
void revisarBotones() {
  if (
    digitalRead(PIN_STOP) == STOP_PULSADO &&
    marchaSolicitada
  ) {
    quitarPermiso();
    autorizado = false;

    Serial.println(
      "[STOP] Marcha cancelada"
    );
  }

  (void)pulsacion(btnStop);

  if (pulsacion(btnStart)) {
    startManual();
  }

  if (pulsacion(btnConfirmar)) {
    confirmar();
  }
}

// =========================================
// SALIDAS
// =========================================
void actualizarSalidas() {
  // Se conserva la semantica original
  // de permiso por autorizacion.
  // NO equivale a orden de marcha.
  permiso =
    estado == Estado::CALENTAMIENTO &&
    autorizado &&
    posicionOK &&
    temperaturaValida &&
    digitalRead(PIN_SENSOR) == SENSOR_OK &&
    digitalRead(PIN_STOP) != STOP_PULSADO &&
    temperatura < OBJETIVO_C;

  rele(PIN_PERMISO, permiso);
  rele(PIN_ALARMA, alarma);
}

// =========================================
// SECUENCIADOR
// =========================================
void secuenciador() {
  if (!temperaturaValida) {
    if (estado == Estado::MANTENIMIENTO) {
      pausarMantenimiento();
    }
    return;
  }

  if (
    estado == Estado::CALENTAMIENTO &&
    temperatura >= OBJETIVO_C
  ) {
    alcanzar70();
  }

  if (estado == Estado::MANTENIMIENTO) {
    controlarMantenimiento();
  }
}

// =========================================
// LCD
// =========================================
void lineaLCD(
  uint8_t fila,
  const char* texto
) {
  if (!lcdOK) return;

  lcd.setCursor(0, fila);

  uint8_t n = 0;

  while (n < 16 && texto[n]) {
    lcd.print(texto[n]);
    ++n;
  }

  while (n++ < 16) {
    lcd.print(' ');
  }
}

void actualizarLCD() {
  if (
    !lcdOK ||
    millis() - ultimoLCD < PERIODO_LCD_MS
  ) {
    return;
  }

  ultimoLCD = millis();

  char l0[17];
  char l1[17];

  if (temperaturaValida) {
    snprintf(
      l0,
      sizeof(l0),
      "TEMP: %5.1f C",
      temperatura
    );
  } else {
    strcpy(l0, "PT100 SIN LECT.");
  }

  switch (estado) {
    case Estado::CALENTAMIENTO:
      snprintf(
        l1, sizeof(l1),
        "%s",
        autorizado ? "CALENTANDO" : "CONFIRMAR INICIO"
      );
      break;

    case Estado::ESPERA_70:
      snprintf(
        l1, sizeof(l1),
        "OBJETIVO CONFIRM"
      );
      break;

    case Estado::MANTENIMIENTO: {
      uint32_t ms = tiempoRestanteActual();
      uint32_t s = (ms + 999UL) / 1000UL;

      if (recuperacionCalor == RecuperacionCalor::CONFIRMAR_ENCENDIDO) {
        snprintf(l1, sizeof(l1), "ENCENDER CONFIRM");
      } else if (recuperacionCalor == RecuperacionCalor::CALENTANDO) {
        snprintf(l1, sizeof(l1), "CALENTANDO %02lu:%02lu",
                 (unsigned long)(s / 60), (unsigned long)(s % 60));
      } else if (recuperacionCalor == RecuperacionCalor::CONFIRMAR_APAGADO) {
        snprintf(l1, sizeof(l1), "APAGAR CONFIRM");
      } else {
        snprintf(l1, sizeof(l1), "TIEMPO %02lu:%02lu",
                 (unsigned long)(s / 60), (unsigned long)(s % 60));
      }
      break;
    }

    case Estado::FINALIZADO:
      snprintf(
        l1, sizeof(l1),
        "FIN CONFIRMAR"
      );
      break;

    case Estado::DESCARGA:
      snprintf(
        l1, sizeof(l1),
        "MODO DESCARGA"
      );
      break;

    case Estado::FALLO:
      snprintf(
        l1, sizeof(l1),
        "FALLO CONFIRMAR"
      );
      break;
  }

  lineaLCD(0, l0);
  lineaLCD(1, l1);
}

// =========================================
// MONITOR SERIE
// =========================================
void estadoSerial() {
  Serial.println();
  Serial.println("==============================");
  Serial.println("SECUENCIADOR MARMITA - PRUEBA");

  Serial.printf(
    "Estado: %s | Anterior: %s\n",
    nombreEstado(estado),
    nombreEstado(estadoAnterior)
  );

  Serial.printf(
    "Motivo fallo: %s\n",
    motivoFallo
  );

  Serial.printf(
    "GPIO27: %d | Posicion: %s\n",
    digitalRead(PIN_SENSOR),
    posicionOK ? "OK" : "ERROR"
  );

  Serial.printf(
    "Temperatura: %.2f C | PT100: %s\n",
    temperatura,
    temperaturaValida ? "OK" : "INVALIDA"
  );

  Serial.printf(
    "Ultima temperatura buena: %.2f C\n",
    ultimaTemperaturaBuena
  );

  Serial.printf(
    "RAW: %u | MAX FAULT: 0x%02X\n",
    rtdRaw,
    maxFault
  );

  Serial.printf(
    "Fallos consecutivos: %u/%u\n",
    fallosConsecutivos,
    LIMITE_FALLOS_PT100
  );

  Serial.printf(
    "Autorizado: %s\n",
    autorizado ? "SI" : "NO"
  );

  Serial.printf(
    "Marcha solicitada: %s\n",
    marchaSolicitada ? "SI" : "NO"  );

  Serial.printf(
    "Permiso motor: %s | Alarma: %s\n",
    permiso ? "ON" : "OFF",
    alarma ? "ON" : "OFF"
  );

  if (
    estado == Estado::MANTENIMIENTO ||
    (estado == Estado::FALLO &&
     estadoAnterior == Estado::MANTENIMIENTO)
  ) {
    uint32_t ms = tiempoRestanteActual();

    Serial.printf(
      "Contando: %s\n",
      contando ? "SI" : "NO"
    );

    Serial.printf(
      "Espera confirmar: %s\n",
      esperaConfirmacion ? "SI" : "NO"
    );
    const char* fase = "NORMAL";
    switch (recuperacionCalor) {
      case RecuperacionCalor::CONFIRMAR_ENCENDIDO: fase = "CONFIRMAR ENCENDIDO"; break;
      case RecuperacionCalor::CALENTANDO: fase = "RECUPERANDO OBJETIVO"; break;
      case RecuperacionCalor::CONFIRMAR_APAGADO: fase = "CONFIRMAR APAGADO"; break;
      default: break;
    }
    Serial.printf("Recuperacion: %s\n", fase);

    Serial.printf(
      "Tiempo restante: %02lu:%02lu\n",
      (unsigned long)(ms / 60000UL),
      (unsigned long)((ms / 1000UL) % 60)
    );
  }

  Serial.println("==============================");
}


// =========================================
// TELEMETRIA WEB SOCKET (SOLO ENVIO)
// Sin comandos remotos ni cambio de logica.
// =========================================
const char* telemetryState() {
  if (estado == Estado::ESPERA_70) return "ESPERA_OBJETIVO";
  if (estado == Estado::MANTENIMIENTO) {
    switch (recuperacionCalor) {
      case RecuperacionCalor::CONFIRMAR_ENCENDIDO: return "ESPERA_ENCENDIDO";
      case RecuperacionCalor::CALENTANDO: return "RECUPERANDO";
      case RecuperacionCalor::CONFIRMAR_APAGADO: return "ESPERA_APAGADO";
      default: return "MANTENIMIENTO";
    }
  }
  return nombreEstado(estado);
}

const char* telemetryStageMessage() {
  if (estado == Estado::ESPERA_70) return "Apagar calentador y confirmar";
  if (estado == Estado::MANTENIMIENTO) {
    switch (recuperacionCalor) {
      case RecuperacionCalor::CONFIRMAR_ENCENDIDO: return "Encender calentador y confirmar";
      case RecuperacionCalor::CALENTANDO: return "Recuperando temperatura";
      case RecuperacionCalor::CONFIRMAR_APAGADO: return "Apagar calentador y confirmar";
      default: return contando ? "Mantenimiento en curso" : "Mantenimiento detenido";
    }
  }
  switch (estado) {
    case Estado::CALENTAMIENTO: return "Calentamiento activo";
    case Estado::FINALIZADO: return "Proceso completado";
    case Estado::DESCARGA: return "Descarga de leche";
    case Estado::FALLO: return "Fallo de seguridad";
    default: return "Estado del proceso";
  }
}

float telemetryProgress() {
  switch (estado) {
    case Estado::CALENTAMIENTO: {
      if (!isfinite(temperatura)) return 0.0f;
      if (!isfinite(telemetryStartTemperature)) telemetryStartTemperature = temperatura;
      float span = OBJETIVO_C - telemetryStartTemperature;
      if (span <= 0.2f) return 0.0f;
      return constrain((temperatura - telemetryStartTemperature) / span * 35.0f, 0.0f, 35.0f);
    }
    case Estado::ESPERA_70: return 35.0f;
    case Estado::MANTENIMIENTO: {
      const float done = 1.0f - (float)tiempoRestanteActual() / (float)DURACION_MS;
      return 40.0f + constrain(done, 0.0f, 1.0f) * 50.0f;
    }
    case Estado::FINALIZADO: return 100.0f;
    case Estado::DESCARGA: return 100.0f;
    default: return 0.0f;
  }
}

void telemetryEvent(WStype_t type, uint8_t* payload, size_t length) {
  if (type == WStype_CONNECTED) {
    telemetryWsConnected = true;
    Serial.println("[WS] CONECTADO con Render");
    // Diagnostico: trama minima para separar transporte de JSON.
    const bool pingSent = telemetryWs.sendPing();
    Serial.printf("[WS] Ping de prueba enviado=%s\n", pingSent ? "SI" : "NO");
  } else if (type == WStype_PONG) {
    Serial.println("[WS] Pong recibido de Render");
  } else if (type == WStype_DISCONNECTED) {
    telemetryWsConnected = false;
    Serial.printf("[WS] Desconectado; WiFi=%s, heap=%lu\n",
      WiFi.status() == WL_CONNECTED ? "OK" : "SIN RED",
      (unsigned long)ESP.getFreeHeap());
  } else if (type == WStype_ERROR) {
    Serial.print("[WS] Error WebSocket");
    if (payload && length) {
      Serial.print(": ");
      const size_t limit = length < 140 ? length : 140;
      for (size_t i = 0; i < limit; ++i) {
        const uint8_t c = payload[i];
        Serial.write((c >= 32 && c <= 126) ? c : '.');
      }
    }
    Serial.println();
  }
  // El dispositivo nunca ejecuta comandos de la red.
}

void iniciarTelemetria() {
  if (strlen(WIFI_SSID) == 0 || strlen(ESP32_TOKEN) < 32 ||
      strlen(ESP32_TOKEN) > 160 || strlen(WS_HOST) == 0) {
    Serial.println("[WS] Configuracion invalida: WiFi, host o token");
    telemetryConfigFailed = true;
    return;
  }
#if TELEMETRY_TLS
  if (strlen(WS_CA_CERT) < 100 ||
      strstr(WS_CA_CERT, "BEGIN CERTIFICATE") == nullptr) {
    Serial.println("[WS] Certificado CA ausente o incompleto");
    telemetryConfigFailed = true;
    return;
  }
#endif
  telemetryWs.onEvent(telemetryEvent);
  telemetryWs.setReconnectInterval(5000);
  static char headers[220];
  snprintf(headers, sizeof(headers), "x-device-token: %s\r\n", ESP32_TOKEN);
  telemetryWs.setExtraHeaders(headers);
  Serial.printf("[WS] Conectando a %s:%u%s (TLS=%d)\n",
    WS_HOST, (unsigned)WS_PORT, WS_PATH, (int)TELEMETRY_TLS);
#if TELEMETRY_TLS
  telemetryWs.beginSslWithCA(WS_HOST, WS_PORT, WS_PATH, WS_CA_CERT);
#else
  telemetryWs.begin(WS_HOST, WS_PORT, WS_PATH);
  Serial.println("[WS] ADVERTENCIA: Sin TLS, solo LAN protegida");
#endif
  telemetryWsConfigured = true;
}

void telemetryWiFiLoop() {
  if (WiFi.status() == WL_CONNECTED) {
    if (!telemetryWiFiWasUp) {
      telemetryWiFiWasUp = true;
      Serial.print("[NET] WiFi conectado. IP: ");
      Serial.println(WiFi.localIP());
    }
#if TELEMETRY_TLS
    if (!telemetryNtpStarted) {
      configTime(0, 0, "pool.ntp.org", "time.google.com");
      telemetryNtpStarted = true;
      Serial.println("[NET] Sincronizando UTC por NTP para TLS");
    }
    const time_t utc = time(nullptr);
    if (utc < 1735689600) {
      if (millis() - telemetryNtpLastLog >= 10000UL) {
        telemetryNtpLastLog = millis();
        Serial.println("[NET] Aun sin hora valida; WSS en espera");
      }
      return;
    }
#endif
    if (!telemetryWsConfigured && !telemetryConfigFailed) iniciarTelemetria();
    return;
  }
  if (telemetryWiFiWasUp) {
    Serial.println("[NET] WiFi perdido; reconectando");
    telemetryWiFiWasUp = false;
  }
  telemetryWsConnected = false;
  const uint32_t now = millis();
  if (now - telemetryLastWifiAttempt < 15000UL) return;
  telemetryLastWifiAttempt = now;
  if (WiFi.getMode() == WIFI_OFF) WiFi.mode(WIFI_STA);
  Serial.println("[NET] Intentando WiFi...");
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}


void publicarTelemetria() {
  if (telemetryQueue == nullptr) return;
  if (millis() - telemetryLastSend < 1000UL) return;
  telemetryLastSend = millis();
  char tempStr[24];
  char goodStr[24];
  if (isfinite(temperatura)) snprintf(tempStr, sizeof(tempStr), "%.2f", temperatura);
  else strcpy(tempStr, "null");
  if (isfinite(ultimaTemperaturaBuena))
    snprintf(goodStr, sizeof(goodStr), "%.2f", ultimaTemperaturaBuena);
  else strcpy(goodStr, "null");

  const unsigned long remainingMs = (unsigned long)tiempoRestanteActual();
  static char json[1600];
  const int length = snprintf(json, sizeof(json),
    "{"
    "\"schemaVersion\":1,"
    "\"deviceId\":\"SCP-100\","
    "\"bootId\":\"%s\","
    "\"batchId\":\"LOTE-%s-%lu\","
    "\"state\":\"%s\","
    "\"previousState\":\"%s\","
    "\"stageMessage\":\"%s\","
    "\"temperature\":%s,"
    "\"lastGoodTemperature\":%s,"
    "\"objective\":%.2f,"
    "\"tolerance\":%.2f,"
    "\"durationMs\":%lu,"
    "\"remainingMs\":%lu,"
    "\"counting\":%s,"
    "\"awaitingConfirmation\":%s,"
    "\"progress\":%.2f,"
    "\"positionOK\":%s,"
    "\"gpio27\":%d,"
    "\"pt100Valid\":%s,"
    "\"raw\":%u,"
    "\"maxFault\":\"0x%02X\","
    "\"consecutiveFaults\":%u,"
    "\"faultLimit\":%u,"
    "\"faultReason\":\"%s\","
    "\"authorized\":%s,"
    "\"startRequested\":%s,"
    "\"motorPermit\":%s,"
    "\"alarm\":%s,"
    "\"uptimeSec\":%lu"
    "}",
    telemetryBootId, telemetryBootId, (unsigned long)telemetryBatch,
    telemetryState(), nombreEstado(estadoAnterior),
    telemetryStageMessage(), tempStr, goodStr,
    OBJETIVO_C, TOLERANCIA_C,
    (unsigned long)DURACION_MS, remainingMs,
    contando ? "true" : "false",
    esperaConfirmacion ? "true" : "false",
    telemetryProgress(),
    posicionOK ? "true" : "false", digitalRead(PIN_SENSOR),
    temperaturaValida ? "true" : "false", rtdRaw, maxFault,
    fallosConsecutivos, LIMITE_FALLOS_PT100,
    motivoFallo, autorizado ? "true" : "false",
    marchaSolicitada ? "true" : "false",
    permiso ? "true" : "false", alarma ? "true" : "false",
    (unsigned long)(millis() / 1000UL)
  );
  if (length <= 0 || length >= (int)sizeof(json)) {
    Serial.println("[WS] Mensaje demasiado grande");
    return;
  }
  // La cola copia el JSON. Nunca esperar por Wi-Fi ni por WebSocket.
  if (xQueueOverwrite(telemetryQueue, json) != pdPASS) {
    static uint32_t lastQueueLog = 0;
    if (millis() - lastQueueLog >= 3000UL) {
      lastQueueLog = millis();
      Serial.println("[WS] ERROR: no se pudo encolar telemetria");
    }
  }
}

// Tarea de red separada: las conexiones/reintentos no bloquean loop().
void telemetryNetworkTask(void* unused) {
  (void)unused;
  char packet[1600];
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  telemetryLastWifiAttempt = millis() - 15000UL;
  for (;;) {
    telemetryWiFiLoop();
    if (telemetryWsConfigured && WiFi.status() == WL_CONNECTED) {
      telemetryWs.loop();
      // No vaciar la cola hasta que el WebSocket este conectado.
      if (telemetryWsConnected && telemetryQueue != nullptr &&
          xQueueReceive(telemetryQueue, packet, 0) == pdTRUE) {
        const bool sent = telemetryWs.sendTXT(packet);
        static uint32_t sentCount = 0;
        static uint32_t lastFailureLog = 0;
        if (sent) {
          ++sentCount;
          if (sentCount == 1 || sentCount % 30 == 0) {
            Serial.printf("[WS] Envio OK: %lu muestras, bytes=%u\n",
              (unsigned long)sentCount, (unsigned)strlen(packet));
          }
        } else if (millis() - lastFailureLog >= 3000UL) {
          lastFailureLog = millis();
          Serial.printf("[WS] ERROR sendTXT, WiFi=%d, bytes=%u\n",
            (int)WiFi.status(), (unsigned)strlen(packet));
        }
      }
    } else {
      // Descartar muestra antigua; el siguiente ciclo genera la actual.
      if (telemetryQueue != nullptr) xQueueReset(telemetryQueue);
    }
    vTaskDelay(pdMS_TO_TICKS(25));
  }
}

// =========================================
// SETUP
// =========================================
void setup() {
  digitalWrite(
    PIN_PERMISO,
    RELES_ACTIVOS_LOW ? HIGH : LOW
  );

  digitalWrite(
    PIN_ALARMA,
    RELES_ACTIVOS_LOW ? HIGH : LOW
  );

  pinMode(PIN_PERMISO, OUTPUT);
  pinMode(PIN_ALARMA, OUTPUT);

  quitarPermiso();
  rele(PIN_ALARMA, false);

  Serial.begin(115200);
  delay(250);

  pinMode(PIN_SENSOR, INPUT_PULLUP);

  posicionOK =
    digitalRead(PIN_SENSOR) == SENSOR_OK;

  estadoAnterior = Estado::CALENTAMIENTO;
  estado = Estado::CALENTAMIENTO;

  iniciarBoton(btnStart);
  iniciarBoton(btnStop);
  iniciarBoton(btnConfirmar);

  SPI.begin(
    MAX_SCK,
    MAX_MISO,
    MAX_MOSI,
    MAX_CS
  );

  maxOK = pt100.begin(MAX31865_3WIRE);
  pinMode(MAX_CS, OUTPUT);
  digitalWrite(MAX_CS, HIGH);
  if (maxOK) {
    pt100.enableBias(true);
    pt100.autoConvert(true);
    // Primera lectura se realiza despues de que
    // haya transcurrido un periodo completo.
  }

  Wire.begin(PIN_SDA, PIN_SCL);

  lcdOK = lcd.begin(16, 2) == 0;

  if (lcdOK) {
    lcd.backlight();
    lcd.clear();
  }

  ultimoPT100 = millis(); // No bloquear el arranque

  if (!posicionOK) {
    registrarFallo(
      "Posicion incorrecta al encender"
    );
  }

  Serial.printf(
    "[INICIO] Sensor=%s MAX31865=%s LCD=%s\n",
    posicionOK ? "OK" : "ERROR",
    maxOK ? "OK" : "ERROR",
    lcdOK ? "OK" : "ERROR"
  );

  Serial.println(
    "[INICIO] CALENTAMIENTO por defecto"
  );

  Serial.printf(
    "[PT100] Limite: %u fallos consecutivos\n",
    LIMITE_FALLOS_PT100
  );

  Serial.printf("[CONFIG] Objetivo: %.1f C | Tolerancia: %.1f C | Minimo: %.1f C\n",
                OBJETIVO_C, TOLERANCIA_C, MIN_MANTENIMIENTO_C);

  Serial.println(
    "[MANTENIMIENTO] Temporizador acumulativo"
  );

  Serial.println(
    "[MANTENIMIENTO] Pausa bajo limite tolerado"
  );

  Serial.println(
    "[MANTENIMIENTO] Reanudar tras confirmar apagado"
  );

  actualizarSalidas();
  snprintf(telemetryBootId, sizeof(telemetryBootId), "%08lx", (unsigned long)esp_random());
  telemetryQueue = xQueueCreate(1, 1600);
  if (!telemetryQueue) {
    Serial.println("[WS] No se pudo reservar memoria de telemetria");
  } else {
    BaseType_t created = xTaskCreatePinnedToCore(
      telemetryNetworkTask, "TelemetryNetwork", 8192, nullptr, 1, nullptr, 0
    );
    if (created != pdPASS) {
      Serial.println("[WS] No se pudo iniciar tarea de red");
      vQueueDelete(telemetryQueue);
      telemetryQueue = nullptr;
    }
  }
}

// =========================================
// LOOP
// =========================================
void loop() {
  // Prioridad a los mandos manuales.
  revisarPosicion();
  revisarBotones();

  // Conversion en hardware, muestreo SPI breve.
  leerPT100();

  secuenciador();

  actualizarSalidas();

  actualizarLCD();

  if (
    millis() - ultimoSerial >=
    PERIODO_SERIAL_MS
  ) {
    ultimoSerial = millis();
    estadoSerial();
  }

  // Solo copiar el snapshot a una cola. La red corre en otra tarea.
  publicarTelemetria();
}