/**
 * THEIA TX — Heltec ESP32-S3 LoRa (LoRaWan_APP) + HLK-LD2450 (UART)
 * -------------------------------------------------------------------
 * Radar LD2450 sur Serial2
 * - RX ESP  = GPIO19 (recoit TX du LD2450)
 * - TX ESP  = GPIO21 (envoie vers RX du LD2450)
 *
 * Batterie:
 * - Module "Voltage Sensor 0-25V" (pont diviseur ~5:1)
 *   Bornier: VCC<25V = Batt+, GND = Batt-
 *   Pins:    S -> ADC (GPIO4),  - -> GND Heltec,  + (inutile)
 *
 * LoRa payload (format LD45):
 * - Absent : LD45;__TX_ID__;0;0;0;0;4.02
 * - Present: LD45;__TX_ID__;X;Y;D;V;4.02   (X,Y,D en cm, V en cm/s)
 *
 * NOTE: __TX_ID__ est remplace automatiquement par la webapp au flash.
 * (c) 2026 Yoann ETE - THEIA Project
 *
 * Basé sur Doc13 (TX04 - version originale fonctionnelle)
 * Seules modifications :
 * [FIX 1] static const char* TX_ID pour injection webapp
 * [FIX 2] Radio.Send() 1x/s avec timer (conserve delay(200) du Doc13)
 * [FIX 3] checkInactivity() reset apres longue absence
 * Tout le reste IDENTIQUE au Doc13
 *
 * Revue 2026-12 (format LD45 et radio inchanges, toujours >= 1 trame/s) :
 * [OPT 1] CPU a 80 MHz (economie ~11 mA estimee, non mesuree)
 * [OPT 2] Entree en presence : la position precedente n'est plus effacee a
 *         chaque boucle au repos, une cible lente est de nouveau confirmee
 *         (3 boucles consecutives exigees si la vitesse est sous le seuil)
 * [OPT 3] Trame immediate a chaque changement d'etat presence/absence,
 *         en plus de l'envoi periodique
 * [OPT 4] Echeance periodique tiree au hasard (800 a 899 ms, soit un envoi
 *         toutes les 0,85 ou 1,06 s avec la boucle de 200 ms) pour que deux
 *         capteurs ne restent pas en collision plusieurs secondes de suite
 * [OPT 5] Ecran eteint 5 s apres le demarrage (il restait allume en permanence
 *         sur les cartes ou l'OLED est alimente)
 */

#include <Arduino.h>
#include <LD2450.h>
#include "LoRaWan_APP.h"
#include "HT_SSD1306Wire.h"
#include <math.h>

// ================= CONFIG =================
static const char* TX_ID = "__TX_ID__";  // [FIX 1]
// Version du firmware, affichee au demarrage sur le port serie (115200).
// A incrementer a chaque modification, pour savoir ce qui tourne sur un capteur.
#define FW_VERSION "TX_LD2450 2026.12.24-2"

// --- Radar UART ---
#define RADAR_UART_RX 19
#define RADAR_UART_TX 21
#define RADAR_BAUD    115200

#define BUTTON_PRG 0

// --- Batterie ---
#define ADC_BATT_PIN        4
#define VOLT_SAMPLES        8
#define VOLT_READ_PERIOD_MS 1000UL
#define VOLT_DIV_RATIO      5.00f

#define BUFFER_SIZE 96
char txpacket[BUFFER_SIZE];

// ===== OPTION B (mouvement humain) — INCHANGE =====
#define V_MIN_CM_S      8
#define HOLD_MS         2500UL
#define CONFIRM_FRAMES  2

// --- LoRa timer [FIX 2] ---
// [OPT 4] echeance = dernier envoi + 800 a 899 ms, vue a la boucle suivante
#define SEND_PERIOD_MIN_MS  800UL
#define SEND_JITTER_MS      100UL
// [OPT 3] ecart minimal entre deux trames (une trame dure ~72 ms a SF7)
#define MIN_SEND_GAP_MS     300UL
// [OPT 2] boucles consecutives exigees quand seule la position a bouge
#define CONFIRM_FRAMES_SLOW 3

// --- Position precedente perimee [OPT 2, remplace FIX 3] ---
// Sans cible depuis plus longtemps que ca, on ne compare plus a l'ancienne position
#define PREV_STALE_MS       1000UL

// --- Ecran [OPT 5] ---
// L'ecran affiche l'identifiant et la version au demarrage, puis s'eteint
#define SCREEN_ON_MS        5000UL

LD2450 radar;
SSD1306Wire screen(0x3c, 500000, SDA_OLED, SCL_OLED, GEOMETRY_128_64, RST_OLED);

// Batterie cache
static float    g_battV      = 0.0f;
static float    g_battPct    = 0.0f;
static uint32_t g_lastBattMs = 0;

// Mouvement / presence
static bool          presenceState   = false;
static unsigned long lastMoveMs      = 0;
static int           consecutiveMove = 0;

static bool havePrev = false;
static int  prevX = 0, prevY = 0;

static int lastX = 0, lastY = 0, lastD = 0, lastV = 0;

// Timers [FIX 2, OPT 2 & 3]
static uint32_t lastSendMs       = 0;
static uint32_t nextSendMs       = 0;      // echeance du prochain envoi periodique
static uint32_t lastCandMs       = 0;      // derniere boucle avec une cible valide
static bool     lastSentPresence = false;  // etat contenu dans la derniere trame
static bool     screenOn         = true;   // [OPT 5]

// ------------------ Batterie (INCHANGE) ------------------
static float batteryPercentCurve(float v) {
  if (v >= 4.20f) return 100;
  if (v >= 4.10f) return 90;
  if (v >= 4.00f) return 80;
  if (v >= 3.92f) return 70;
  if (v >= 3.85f) return 60;
  if (v >= 3.80f) return 50;
  if (v >= 3.75f) return 40;
  if (v >= 3.70f) return 30;
  if (v >= 3.60f) return 20;
  if (v >= 3.50f) return 10;
  return 0;
}

static float readBatteryVoltage(float* out_vpin = nullptr, uint32_t* out_mv = nullptr) {
  analogReadResolution(12);
  analogSetPinAttenuation(ADC_BATT_PIN, ADC_11db);
  uint32_t acc = 0;
  for (int i = 0; i < VOLT_SAMPLES; ++i) {
    delayMicroseconds(150);
    acc += analogReadMilliVolts(ADC_BATT_PIN);
  }
  uint32_t mv = (uint32_t)lround(acc / (float)VOLT_SAMPLES);
  float v_pin = mv / 1000.0f;
  float v_batt = v_pin * VOLT_DIV_RATIO;
  if (out_vpin) *out_vpin = v_pin;
  if (out_mv)   *out_mv   = mv;
  return v_batt;
}

static void updateBatteryIfNeeded(uint32_t now) {
  if (g_lastBattMs == 0 || (now - g_lastBattMs) >= VOLT_READ_PERIOD_MS) {
    g_lastBattMs = now;
    float vpin = 0.0f;
    uint32_t mv = 0;
    g_battV   = readBatteryVoltage(&vpin, &mv);
    g_battPct = batteryPercentCurve(g_battV);
    Serial.printf("[BATT] mv=%lumV vpin=%.3fV vbatt=%.3fV pct=%.0f%% ratio=%.2f\n",
                  (unsigned long)mv, vpin, g_battV, g_battPct, (float)VOLT_DIV_RATIO);
  }
}

// ------------------ LD2450 helpers (INCHANGE) ------------------
static int16_t ld2450_decode_signed15(uint16_t raw) {
  if (raw & 0x8000) return (int16_t)(raw - 0x8000);
  return -(int16_t)raw;
}

static inline int iabs(int v) { return v < 0 ? -v : v; }

// ------------------ Envoi LoRa [OPT 3] ------------------
static void sendFrame(uint32_t now) {
  if (presenceState) {
    snprintf(txpacket, BUFFER_SIZE,
             "LD45;%s;%d;%d;%d;%d;%.2f",
             TX_ID, lastX, lastY, lastD, lastV, g_battV);
  } else {
    snprintf(txpacket, BUFFER_SIZE,
             "LD45;%s;0;0;0;0;%.2f",
             TX_ID, g_battV);
  }
  Radio.Send((uint8_t*)txpacket, strlen(txpacket));
  lastSendMs       = now;
  lastSentPresence = presenceState;
  Serial.printf("[TX %s] %s\n", TX_ID, txpacket);
}

// ===================== SETUP =====================
void setup() {
  setCpuFrequencyMhz(80);  // [OPT 1]
  Serial.begin(115200);

  // Radar (INCHANGE)
  Serial2.begin(RADAR_BAUD, SERIAL_8N1, RADAR_UART_RX, RADAR_UART_TX);
  radar.begin(Serial2, false);

  // LoRa — IDENTIQUE Doc13
  Mcu.begin(HELTEC_BOARD, SLOW_CLK_TPYE);
  Radio.Init(nullptr);
  Radio.SetChannel(868000000);
  Radio.SetTxConfig(MODEM_LORA, 10, 0, 0, 7, 1, 8, false, true, 0, 0, false, 3000);

  // OLED (INCHANGE)
  screen.init();
  screen.setFont(ArialMT_Plain_10);
  screen.clear();
  screen.drawString(0, 0, "LD2450 TX READY");
  screen.drawString(0, 14, TX_ID);        // [OPT 5]
  screen.drawString(0, 28, FW_VERSION);   // [OPT 5]
  screen.display();

  uint32_t now = millis();
  updateBatteryIfNeeded(now);
  lastSendMs = now;
  nextSendMs = now + SEND_PERIOD_MIN_MS;

  Serial.printf("[BOOT] %s id=%s\n", FW_VERSION, TX_ID);
  Serial.println("[BOOT] setup done");
}

// ===================== LOOP =====================
void loop() {
  unsigned long now = millis();

  updateBatteryIfNeeded(now);

  // [OPT 5] extinction de l'ecran apres l'affichage de demarrage
  if (screenOn && now >= SCREEN_ON_MS) {
    screen.displayOff();
    screenOn = false;
  }

  int targets = radar.read();

  bool haveCandidate = false;
  int x_cm = 0, y_cm = 0, d_cm = 0, v_cms = 0;

  // INCHANGE
  if (targets > 0) {
    for (int i = 0; i < targets; i++) {
      LD2450::RadarTarget t = radar.getTarget(i);
      if (!t.valid) continue;

      uint16_t rawX = (uint16_t)(int16_t)t.x;
      uint16_t rawY = (uint16_t)(int16_t)t.y;
      uint16_t rawS = (uint16_t)(int16_t)t.speed;

      int16_t x_mm = ld2450_decode_signed15(rawX);
      int16_t y_mm = ld2450_decode_signed15(rawY);
      int16_t v    = ld2450_decode_signed15(rawS);

      x_cm  = x_mm / 10;
      y_cm  = y_mm / 10;
      d_cm  = (int)lroundf(sqrtf((float)x_mm * x_mm + (float)y_mm * y_mm) / 10.0f);
      v_cms = v;

      if (d_cm < 15) continue;

      haveCandidate = true;
      break;
    }
  }

  bool moved = false;
  bool movedBySpeed = false;

  if (haveCandidate) {
    // [OPT 2] position precedente trop ancienne : on ne compare pas avec
    // (seulement au repos : en presence, une cible retrouvee prolonge la presence)
    if (!presenceState && havePrev && (uint32_t)(now - lastCandMs) > PREV_STALE_MS) havePrev = false;
    lastCandMs = now;

    if (iabs(v_cms) >= V_MIN_CM_S) { moved = true; movedBySpeed = true; }
    if (havePrev) {
      if (iabs(x_cm - prevX) >= 3) moved = true;
      if (iabs(y_cm - prevY) >= 3) moved = true;
    }
    prevX = x_cm;
    prevY = y_cm;
    havePrev = true;
  }

  if (moved) {
    consecutiveMove++;
    lastMoveMs = now;
    lastX = x_cm;
    lastY = y_cm;
    lastD = d_cm;
    lastV = v_cms;
    // [OPT 2] vitesse mesuree : 2 boucles ; position seule (bruit possible) : 3
    if (!presenceState && consecutiveMove >= (movedBySpeed ? CONFIRM_FRAMES : CONFIRM_FRAMES_SLOW))
      presenceState = true;
  } else {
    consecutiveMove = 0;
    if (presenceState && (now - lastMoveMs > HOLD_MS)) {
      presenceState = false;
      havePrev = false;
    }
  }

  // [OPT 3] Envoi : au moins 1 trame/s, plus une trame immediate si l'etat change
  bool due          = (int32_t)(now - nextSendMs) >= 0;
  bool stateChanged = (presenceState != lastSentPresence);
  bool gapOk        = (uint32_t)(now - lastSendMs) >= MIN_SEND_GAP_MS;

  if ((due || stateChanged) && gapOk) {
    sendFrame(now);
    // [OPT 4] echeance suivante tiree au hasard, sans attente bloquante
    nextSendMs = now + SEND_PERIOD_MIN_MS + (esp_random() % SEND_JITTER_MS);
  }

  delay(200);  // INCHANGE — identique Doc13
}
