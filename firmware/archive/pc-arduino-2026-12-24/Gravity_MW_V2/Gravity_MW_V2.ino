#include "LoRaWan_APP.h"
#include "Arduino.h"

#define TX_ID "__TX_ID__"

// =========================
// LoRa
// =========================
#define RF_FREQUENCY              868000000
#define TX_OUTPUT_POWER           14
#define LORA_BANDWIDTH            0      // 125 kHz
#define LORA_SPREADING_FACTOR     7
#define LORA_CODINGRATE           1      // 4/5
#define LORA_PREAMBLE_LENGTH      8
#define LORA_SYMBOL_TIMEOUT       0
#define LORA_FIX_LENGTH_PAYLOAD_ON false
#define LORA_IQ_INVERSION_ON      false

#define SEND_PERIOD_MS            1000UL

// =========================
// Pins
// =========================
#define MICROWAVE_PIN             26     // SEN0192 OUT
// #define BATT_PIN               1      // à remettre plus tard si batterie

// =========================
// Logique détection
// =========================
// SEN0192 : sortie active LOW
#define DETECT_ACTIVE_LOW         1

// Pour coller au backend : on simule une "présence" type LD45
#define PRESENCE_Y_CM             120    // profondeur fictive cohérente
#define PRESENCE_DIST_CM          120    // distance fictive cohérente
#define PRESENCE_X_CM             0
#define PRESENCE_SPEED_CM_S       0

// Petit hold pour éviter ON/OFF trop nerveux
#define PRESENCE_HOLD_MS          1500UL

// Valeur batterie fixe temporaire tant qu'aucune batterie n'est branchée
#define FIXED_BATTERY_V           4.10f

static RadioEvents_t RadioEvents;
char txpacket[64];
bool txDone = true;
unsigned long lastSend = 0;
unsigned long lastDetectMs = 0;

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

bool motionWithHold() {
  if (rawMotionDetected()) {
    lastDetectMs = millis();
    return true;
  }
  return (millis() - lastDetectMs) < PRESENCE_HOLD_MS;
}

float readBatteryVoltage() {
  // Tant qu'aucune batterie n'est branchée, on renvoie une valeur fixe
  // pour rester compatible backend.
  return FIXED_BATTERY_V;
}

void buildPacket(bool present, float batt) {
  // d=1 → marqueur gravity_mw présence
  // d=0 → absence
  snprintf(txpacket, sizeof(txpacket),
           "LD45;%s;0;0;%d;0;%.2f",
           TX_ID, present ? 1 : 0, batt);
}

// =========================
// Setup
// =========================
void setup() {
  Serial.begin(115200);
  delay(500);

  pinMode(MICROWAVE_PIN, INPUT_PULLUP); // actif LOW => pull-up logique

  Mcu.begin(HELTEC_BOARD, SLOW_CLK_TPYE);

  RadioEvents.TxDone = onTxDone;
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

  Serial.println("[BOOT] TX Microwave SEN0192 ready");
}

// =========================
// Loop
// =========================
void loop() {
  Radio.IrqProcess();

  if ((millis() - lastSend >= SEND_PERIOD_MS) && txDone) {
    lastSend = millis();
    txDone = false;

    bool present = motionWithHold();
    bool raw = rawMotionDetected();
    float batt = readBatteryVoltage();

    buildPacket(present, batt);

    Serial.printf("[RAW=%d HOLD=%d] ", raw ? 1 : 0, present ? 1 : 0);
    Serial.println(txpacket);

    Radio.Send((uint8_t*)txpacket, strlen(txpacket));
  }
}