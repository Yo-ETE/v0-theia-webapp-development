// THEIA - TX Gravity MW V2 (SEN0192)
// Capteur micro-ondes presence-only
//
// Revue 2026-12 (format LD45 et radio inchanges, toujours >= 1 trame/s) :
// [FIX A] L'envoi ne peut plus se bloquer : si le signal "emission terminee"
//         n'arrive pas, on reprend apres TX_DONE_FALLBACK_MS
// [FIX B] Toute detection survenue depuis la derniere trame est envoyee
//         (avant : une impulsion finie plus de 500 ms avant l'envoi etait perdue)
// [OPT 1] CPU a 80 MHz et courte pause dans la boucle
// [OPT 3] Trame immediate a chaque changement d'etat presence/absence, et
//         toute detection donne au moins 2 trames "present" a 300 ms d'ecart
//         (une trame perdue ne cache plus la detection, et le hub en exige 2)
// [OPT 4] Echeance periodique tiree au hasard entre 900 et 999 ms

#include "LoRaWan_APP.h"
#include "Arduino.h"

static const char* TX_ID = "__TX_ID__";
// Version du firmware, affichee au demarrage sur le port serie (115200).
// A incrementer a chaque modification, pour savoir ce qui tourne sur un capteur.
#define FW_VERSION "TX_Gravity_MW_V2 2026.12.24-1"

// =========================
// LoRa
// =========================
#define RF_FREQUENCY              868000000
#define TX_OUTPUT_POWER           8
#define LORA_BANDWIDTH            0
#define LORA_SPREADING_FACTOR     7
#define LORA_CODINGRATE           1
#define LORA_PREAMBLE_LENGTH      8
#define LORA_SYMBOL_TIMEOUT       0
#define LORA_FIX_LENGTH_PAYLOAD_ON false
#define LORA_IQ_INVERSION_ON      false

#define SEND_PERIOD_MS            1000UL
#define SEND_PERIOD_MIN_MS        900UL   // [OPT 4] echeance = 900 a 999 ms
#define MIN_SEND_GAP_MS           300UL   // [OPT 3] une trame dure ~57 ms a SF7
#define SEND_JITTER_MS            100UL   // [OPT 4]
#define TX_DONE_FALLBACK_MS       500UL   // [FIX A]
#define LOOP_DELAY_MS             2UL     // [OPT 1] le SEN0192 tient sa sortie ~0,5 s

// =========================
// Pins
// =========================
#define MICROWAVE_PIN             26
#define ADC_BATT_PIN              4

// =========================
// Detection
// =========================
#define DETECT_ACTIVE_LOW         1
#define PRESENCE_LATCH_MS         500UL

// =========================
// Batterie
// =========================
#define VOLT_SAMPLES              8
#define VOLT_DIV_RATIO            5.0f

static RadioEvents_t RadioEvents;
char txpacket[64];
bool txDone = true;
unsigned long lastSend = 0;
unsigned long nextSend = 0;            // echeance du prochain envoi periodique
unsigned long lastDetectMs = 0;
bool detectedSinceSend = false;        // [FIX B]
bool lastSentPresent = false;          // etat contenu dans la derniere trame
bool repeatOwed = false;               // [OPT 3] une 2e trame "present" reste a envoyer

// =========================
// Radio callbacks
// =========================
void onTxDone(void) {
  txDone = true;
  Serial.println("[LORA] TX done");
}

void onTxTimeout(void) {
  txDone = true;
  Serial.println("[LORA] TX timeout");
}

// =========================
// Helpers
// =========================
bool rawMotionDetected() {
  int raw = digitalRead(MICROWAVE_PIN);
#if DETECT_ACTIVE_LOW
  return (raw == LOW);
#else
  return (raw == HIGH);
#endif
}

void updateDetection() {
  if (rawMotionDetected()) {
    lastDetectMs = millis();
    detectedSinceSend = true;  // [FIX B]
  }
}

bool presentNow() {
  updateDetection();                   // toute lecture a l'etat actif est memorisee
  if (detectedSinceSend) return true;  // [FIX B]
  if (repeatOwed) return true;         // [OPT 3]
  return (lastDetectMs != 0) && ((millis() - lastDetectMs) < PRESENCE_LATCH_MS);
}

float readBatteryVoltage() {
  analogReadResolution(12);
  analogSetPinAttenuation(ADC_BATT_PIN, ADC_11db);

  uint32_t acc = 0;
  for (int i = 0; i < VOLT_SAMPLES; ++i) {
    delayMicroseconds(150);
    acc += analogReadMilliVolts(ADC_BATT_PIN);
  }

  float v_pin = (acc / (float)VOLT_SAMPLES) / 1000.0f;
  float v_batt = v_pin * VOLT_DIV_RATIO;

  Serial.printf("[BATT] vpin=%.3fV vbatt=%.3fV\n", v_pin, v_batt);
  return v_batt;
}

void buildPacket(bool present, float batt) {
  snprintf(txpacket, sizeof(txpacket),
           "LD45;%s;0;0;%d;0;%.2f",
           TX_ID, present ? 1 : 0, batt);
}

// =========================
// Setup
// =========================
void setup() {
  setCpuFrequencyMhz(80);  // [OPT 1]
  Serial.begin(115200);
  delay(500);

  pinMode(MICROWAVE_PIN, INPUT_PULLUP);

  analogReadResolution(12);
  analogSetPinAttenuation(ADC_BATT_PIN, ADC_11db);

  Mcu.begin(HELTEC_BOARD, SLOW_CLK_TPYE);

  RadioEvents.TxDone    = onTxDone;
  RadioEvents.TxTimeout = onTxTimeout;

  Radio.Init(&RadioEvents);
  Radio.SetChannel(RF_FREQUENCY);

  Radio.SetTxConfig(MODEM_LORA,
                    TX_OUTPUT_POWER,
                    0,
                    LORA_BANDWIDTH,
                    LORA_SPREADING_FACTOR,
                    LORA_CODINGRATE,
                    LORA_PREAMBLE_LENGTH,
                    LORA_FIX_LENGTH_PAYLOAD_ON,
                    true,
                    0,
                    0,
                    LORA_IQ_INVERSION_ON,
                    3000);

  lastSend = millis();
  nextSend = lastSend + SEND_PERIOD_MS;

  Serial.printf("[BOOT] %s id=%s\n", FW_VERSION, TX_ID);
  Serial.println("[BOOT] TX Microwave SEN0192 ready");
}

// =========================
// Envoi
// =========================
void sendFrame(bool present) {
  bool raw   = rawMotionDetected();
  float batt = readBatteryVoltage();

  buildPacket(present, batt);

  Serial.printf("[RAW=%d PRESENT=%d AGE=%lu] ",
                raw ? 1 : 0,
                present ? 1 : 0,
                (lastDetectMs == 0) ? 999999UL : (millis() - lastDetectMs));
  Serial.println(txpacket);

  txDone = false;
  lastSend = millis();
  repeatOwed = present && !lastSentPresent;  // 1re trame d'une detection : une 2e suivra
  lastSentPresent = present;
  detectedSinceSend = false;
  Radio.Send((uint8_t*)txpacket, strlen(txpacket));
}

// =========================
// Loop
// =========================
void loop() {
  Radio.IrqProcess();

  updateDetection();

  unsigned long now = millis();

  // [FIX A] si "emission terminee" n'est jamais signale, on ne reste pas bloque
  if (!txDone && (now - lastSend) >= TX_DONE_FALLBACK_MS) {
    txDone = true;
    Serial.println("[LORA] TX done non signale, reprise");
  }

  bool present      = presentNow();
  bool due          = (long)(now - nextSend) >= 0;
  bool stateChanged = (present != lastSentPresent);
  bool gapOk        = (now - lastSend) >= MIN_SEND_GAP_MS;

  // [OPT 3] au moins 1 trame/s, plus une trame immediate si l'etat change
  if ((due || stateChanged) && gapOk && txDone) {
    sendFrame(present);
    // 2e trame "present" due : dans 300 ms. Sinon [OPT 4] echeance au hasard,
    // sans attente bloquante (le capteur reste lu toutes les 2 ms).
    nextSend = millis() + (repeatOwed ? MIN_SEND_GAP_MS
                                      : SEND_PERIOD_MIN_MS + (esp_random() % SEND_JITTER_MS));
  }

  delay(LOOP_DELAY_MS);  // [OPT 1]
}
