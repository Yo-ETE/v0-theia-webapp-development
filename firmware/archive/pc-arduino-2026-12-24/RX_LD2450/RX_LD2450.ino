// THEIA /— RX LoRa Multi-TX (LD45) + OLED
// ✅ Version EXACTE de ton “bon RX” (sans modifications fonctionnelles)
// - Supporte :
//   LD45;x;y;d;v
//   LD45;x;y;d;v;batt
//   LD45;TX01;x;y;d;v
//   LD45;TX01;x;y;d;v;batt
// - Multi-TX avec bouton (PRG) pour cycler l’affichage
// - RSSI lissé + % batterie RX + % batterie TX
// - Direction (G/C/D) ±30°
// - Presence ON/OFF + timeout par TX

#include <Arduino.h>
#include "LoRaWan_APP.h"
#include <Wire.h>
#include "HT_SSD1306Wire.h"
#include <math.h>

// =================== CONFIG ===================
#define ADC_BATT_PIN        4
#define VOLT_SAMPLES        8
#define VOLT_READ_PERIOD    1000UL
#define VOLT_DIV_RATIO      5.0f

#define BUFFER_SIZE         128
#define PRESENCE_TIMEOUT    2000UL
#define RSSI_TIMEOUT        5000UL

#define RSSI_SMOOTHING      6

#define PRES_ON_DIST        20
#define PRES_OFF_DIST       12

#define BUTTON_PRG          0
#define DEBOUNCE_DELAY      200UL

// Direction
#define ANG_DEAD_DEG        30.0f
#define MIRROR_X            false

// Multi-TX
#define MAX_TX              8
#define TX_ID_LEN           8   // "TX01" etc.
// =============================================

static char rxpacket[BUFFER_SIZE];
static int16_t Rssi = -120;
static bool receiveFlag = false;
static bool everReceived = false;

static unsigned long lastPacketMillis = 0;
static unsigned long lastRssiUpdateMillis = 0;

SSD1306Wire screen(0x3c, 500000, SDA_OLED, SCL_OLED, GEOMETRY_128_64, RST_OLED);
static RadioEvents_t RadioEvents;

// ----- Batterie RX -----
static float         g_battVoltage = 0.0f;
static unsigned long g_lastBattMs  = 0;

// ---- RSSI smoothing global (car RSSI dépend du paquet reçu) ----
static int16_t rssiBuffer[RSSI_SMOOTHING];
static uint8_t rssiIndex = 0;
static bool rssiUpdated = false;

// ---- Bouton cycle TX ----
static bool lastBtn = HIGH;
static unsigned long lastBtnMs = 0;

// ========= Utils =========
static int batteryPercentFromVoltage(float v) {
  const float V[] = {3.30f, 3.50f, 3.60f, 3.70f, 3.80f, 3.85f, 3.95f, 4.10f, 4.20f};
  const int   P[] = {   0  ,   10 ,   20 ,   30 ,   50 ,   60 ,   75 ,   92 ,  100 };
  if (v <= V[0]) return 0;
  if (v >= V[8]) return 100;
  for (int i = 0; i < 8; ++i) {
    if (v >= V[i] && v <= V[i+1]) {
      float t = (v - V[i]) / (V[i+1] - V[i]);
      int pct = (int)round(P[i] + t * (P[i+1] - P[i]));
      return constrain(pct, 0, 100);
    }
  }
  return 0;
}

static float readBatteryVoltage() {
  analogSetPinAttenuation(ADC_BATT_PIN, ADC_11db);
  uint32_t acc_mV = 0;
  for (int i = 0; i < VOLT_SAMPLES; ++i) {
    delayMicroseconds(150);
    acc_mV += analogReadMilliVolts(ADC_BATT_PIN);
  }
  float v_pin = (acc_mV / (float)VOLT_SAMPLES) / 1000.0f;
  return v_pin * VOLT_DIV_RATIO;
}

void VextON()  { pinMode(Vext, OUTPUT); digitalWrite(Vext, LOW);  }

static void updateRSSI(int16_t newRSSI) {
  rssiBuffer[rssiIndex] = newRSSI;
  rssiIndex = (rssiIndex + 1) % RSSI_SMOOTHING;
  rssiUpdated = true;
  lastRssiUpdateMillis = millis();
}
static int16_t getAverageRSSI() {
  int32_t sum = 0;
  for (int i = 0; i < RSSI_SMOOTHING; i++) sum += rssiBuffer[i];
  return (int16_t)(sum / RSSI_SMOOTHING);
}

static void drawRightAligned(int y, const String& text) {
  int16_t x = 128 - screen.getStringWidth(text);
  if (x < 0) x = 0;
  screen.drawString(x, y, text);
}

static void drawSignalBars(int rssi, int x_offset = 84, int y_base = 9) {
  int bars = (rssi > -50) ? 4 : (rssi > -65) ? 3 : (rssi > -80) ? 2 : (rssi > -95) ? 1 : 0;
  for (int i = 0; i < bars; i++) {
    int barHeight = (i + 1) * 2;
    int barY = y_base - barHeight + 4;
    screen.fillRect(x_offset + (i * 4), barY, 3, barHeight);
  }
}

static char classifyDir(float angleDeg) {
  float a = angleDeg;
  if (MIRROR_X) a = -a;
  if (a >=  ANG_DEAD_DEG)  return 'D';
  if (a <= -ANG_DEAD_DEG)  return 'G';
  return 'C';
}

// ========= Multi-TX state =========
struct TxState {
  bool used = false;
  char id[TX_ID_LEN] = {0};

  // last values
  int x=0, y=0, d=0, v=0;
  float batt = NAN;
  char dir = '-';

  // presence + timeouts
  bool presence = false;
  unsigned long lastSeenMs = 0;

  // distance filter
  bool dInit = false;
  float dFilt = 0.0f;

  // tx batt smoothing
  float txVoltFilt = NAN;
  int txPctShown = -1;
};

static TxState txs[MAX_TX];
static int selectedTx = 0;

static int findOrAllocTx(const char* txid) {
  // déjà présent ?
  for (int i = 0; i < MAX_TX; i++) {
    if (txs[i].used && strncmp(txs[i].id, txid, TX_ID_LEN) == 0) return i;
  }
  // slot libre
  for (int i = 0; i < MAX_TX; i++) {
    if (!txs[i].used) {
      txs[i].used = true;
      strncpy(txs[i].id, txid, TX_ID_LEN - 1);
      txs[i].id[TX_ID_LEN - 1] = '\0';
      txs[i].lastSeenMs = millis();
      return i;
    }
  }
  // full -> overwrite le plus vieux
  int oldest = 0;
  unsigned long best = txs[0].lastSeenMs;
  for (int i = 1; i < MAX_TX; i++) {
    if (txs[i].lastSeenMs < best) { best = txs[i].lastSeenMs; oldest = i; }
  }
  txs[oldest] = TxState(); // reset
  txs[oldest].used = true;
  strncpy(txs[oldest].id, txid, TX_ID_LEN - 1);
  txs[oldest].id[TX_ID_LEN - 1] = '\0';
  txs[oldest].lastSeenMs = millis();
  return oldest;
}

static int countTxUsed() {
  int c=0;
  for (int i=0;i<MAX_TX;i++) if (txs[i].used) c++;
  return c;
}

static int nextUsedIndex(int from) {
  if (countTxUsed() == 0) return 0;
  for (int k=1;k<=MAX_TX;k++) {
    int i = (from + k) % MAX_TX;
    if (txs[i].used) return i;
  }
  return from;
}

// ========= Parser LD45 (ancien + nouveau) =========
static bool parseLD45(const char* s, char* outTxId, int& x, int& y, int& d, int& v, float& batt) {
  // Copie locale (tokenisation)
  char buf[BUFFER_SIZE];
  strncpy(buf, s, BUFFER_SIZE-1);
  buf[BUFFER_SIZE-1] = '\0';

  // split ';'
  const int MAXP = 8;
  char* parts[MAXP];
  int n = 0;
  char* tok = strtok(buf, ";");
  while (tok && n < MAXP) {
    parts[n++] = tok;
    tok = strtok(nullptr, ";");
  }
  if (n < 5) return false;
  if (strcmp(parts[0], "LD45") != 0) return false;

  batt = NAN;
  outTxId[0] = '\0';

  auto isInt = [](const char* p)->bool {
    if (!p || !*p) return false;
    const char* q = p;
    if (*q=='-') q++;
    if (!*q) return false;
    while (*q) { if (*q<'0' || *q>'9') return false; q++; }
    return true;
  };

  // Cas 1: LD45;x;y;d;v (n=5)
  if (n == 5) {
    if (!isInt(parts[1])) return false;
    x = atoi(parts[1]); y = atoi(parts[2]); d = atoi(parts[3]); v = atoi(parts[4]);
    return true;
  }

  // Cas 2/3: n=6
  if (n == 6) {
    // ambigu: ancien+batt OU nouveau+4champs
    if (isInt(parts[1])) {
      x = atoi(parts[1]); y = atoi(parts[2]); d = atoi(parts[3]); v = atoi(parts[4]);
      batt = atof(parts[5]);
      return true;
    } else {
      strncpy(outTxId, parts[1], TX_ID_LEN-1);
      outTxId[TX_ID_LEN-1] = '\0';
      x = atoi(parts[2]); y = atoi(parts[3]); d = atoi(parts[4]); v = atoi(parts[5]);
      return true;
    }
  }

  // Cas 4: n>=7
  if (n >= 7) {
    strncpy(outTxId, parts[1], TX_ID_LEN-1);
    outTxId[TX_ID_LEN-1] = '\0';
    x = atoi(parts[2]); y = atoi(parts[3]); d = atoi(parts[4]); v = atoi(parts[5]);
    batt = atof(parts[6]);
    return true;
  }

  return false;
}

// ----- Radio callback -----
void OnRxDone(uint8_t *payload, uint16_t size, int16_t rssi, int8_t /*snr*/) {
  uint16_t n = min<uint16_t>(size, BUFFER_SIZE - 1);
  memcpy(rxpacket, payload, n);
  rxpacket[n] = '\0';

  Rssi = rssi;
  updateRSSI(rssi);
  receiveFlag = true;
  lastPacketMillis = millis();
  Radio.Sleep();
}

void setup() {
  Serial.begin(115200);
  analogReadResolution(12);

  pinMode(BUTTON_PRG, INPUT_PULLUP);

  VextON();
  delay(100);
  screen.init();
  screen.setFont(ArialMT_Plain_10);
  screen.clear();
  screen.drawString(0, 0, "LD2450 RX Multi-TX");
  screen.drawString(0, 12, "Init...");
  screen.display();

  Mcu.begin(HELTEC_BOARD, SLOW_CLK_TPYE);
  RadioEvents.RxDone = OnRxDone;
  Radio.Init(&RadioEvents);
  Radio.SetChannel(868000000);
  Radio.SetRxConfig(MODEM_LORA, 0, 7, 1, 0, 8, 0, false, 0, true, 0, 0, false, true);
  Radio.Rx(0);

  pinMode(LED, OUTPUT);
  digitalWrite(LED, LOW);

  for (int i = 0; i < RSSI_SMOOTHING; i++) rssiBuffer[i] = -100;

  g_battVoltage = readBatteryVoltage();
  g_lastBattMs  = millis();

  delay(300);
  screen.clear();
  screen.display();
}

void loop() {
  Radio.IrqProcess();
  const unsigned long now = millis();

  // ----- bouton: cycle TX affiché -----
  bool b = digitalRead(BUTTON_PRG);
  if (b == LOW && lastBtn == HIGH && (now - lastBtnMs) > DEBOUNCE_DELAY) {
    selectedTx = nextUsedIndex(selectedTx);
    lastBtnMs = now;
    rssiUpdated = true; // force refresh écran
  }
  lastBtn = b;

  // ----- batterie RX -----
  if (now - g_lastBattMs >= VOLT_READ_PERIOD) {
    g_lastBattMs  = now;
    g_battVoltage = readBatteryVoltage();
    rssiUpdated = true;
  }

  // ----- RX packet -----
  if (receiveFlag) {
    receiveFlag = false;
    everReceived = true;

    char txid[TX_ID_LEN] = {0};
    int x=0,y=0,d=0,v=0;
    float vbattTX = NAN;

    if (parseLD45(rxpacket, txid, x, y, d, v, vbattTX)) {
      // Si pas de txid (ancien format) -> on l’affecte à "LEGACY"
      if (txid[0] == '\0') strncpy(txid, "LEG", TX_ID_LEN-1);

      int idx = findOrAllocTx(txid);
      TxState &T = txs[idx];
      T.lastSeenMs = now;

      bool validPacket = !(x==0 && y==0 && d==0 && v==0);

      // angle
      float angle = atan2f((float)x, (float)y) * 180.0f / PI;

      // distance lissée (EMA) si paquet valide
      if (validPacket) {
        if (!T.dInit) { T.dFilt = (float)d; T.dInit = true; }
        else {
          const float alpha_on = 0.40f;
          const float alpha_keep = 0.60f;
          T.dFilt = alpha_keep*T.dFilt + alpha_on*(float)d;
        }
      }
      int dShow = (int)roundf(T.dFilt);

      // présence ON sur brut, OFF sur lissé
      bool presence = T.presence ? (dShow >= PRES_OFF_DIST) : (d >= PRES_ON_DIST);

      if (presence && validPacket) T.dir = classifyDir(angle);

      if (presence) {
        T.presence = true;
        T.x = x; T.y = y; T.d = dShow; T.v = v;
      } else {
        T.presence = false;
      }

      // batt TX lissée -> % stable
      if (!isnan(vbattTX)) {
        if (isnan(T.txVoltFilt)) T.txVoltFilt = vbattTX;
        else {
          const float a = 0.25f;
          T.txVoltFilt = (1.0f - a)*T.txVoltFilt + a*vbattTX;
        }
        int pct = batteryPercentFromVoltage(T.txVoltFilt);
        int step = 2;
        int quant = ((pct + (step/2)) / step) * step;
        if (T.txPctShown < 0 || abs(quant - T.txPctShown) >= 2) T.txPctShown = quant;
        T.batt = vbattTX;
      }

      // logs
      Serial.printf("[RX] %s | x=%d y=%d d=%d v=%d rssi=%d battTX=%s\n",
                    T.id, x, y, dShow, v, getAverageRSSI(), isnan(vbattTX) ? "--" : String(vbattTX,2).c_str());
    }

    Radio.Rx(0);
  }

  // ----- timeouts par TX -----
  for (int i=0;i<MAX_TX;i++) {
    if (!txs[i].used) continue;
    if (txs[i].presence && (now - txs[i].lastSeenMs > PRESENCE_TIMEOUT)) {
      txs[i].presence = false;
    }
  }

  // LED RX = présence TX affiché
  if (txs[selectedTx].used && txs[selectedTx].presence) digitalWrite(LED, HIGH);
  else digitalWrite(LED, LOW);

  // ----- affichage -----
  static unsigned long lastUiMs = 0;
  if (rssiUpdated || everReceived || (now - lastUiMs > 300)) {
    rssiUpdated = false;
    lastUiMs = now;

    screen.clear();

    // header RSSI
    if (millis() - lastRssiUpdateMillis > RSSI_TIMEOUT) {
      screen.drawString(0, 0, "RSSI: -- dBm");
      drawSignalBars(-120, 84, 9);
    } else {
      int16_t avgRssi = getAverageRSSI();
      screen.drawString(0, 0, "RSSI: " + String(avgRssi) + " dBm");
      drawSignalBars(avgRssi, 84, 9);
    }

    // batt RX
    drawRightAligned(0, String(batteryPercentFromVoltage(g_battVoltage)) + "%");

    // TX sélectionné
    TxState &T = txs[selectedTx];
    String txName = T.used ? String(T.id) : String("--");
    screen.drawString(0, 12, "TX: " + txName + " (" + String(countTxUsed()) + ")");

    if (T.used) {
      screen.drawString(0, 24, "Presence: " + String(T.presence ? "OUI" : "non"));
      screen.drawString(0, 34, "D:" + String(T.d) + "  V:" + String(T.v));
      screen.drawString(0, 44, "Dir:" + String(T.presence ? String(T.dir) : "--"));

      String right = "TX:" + String((T.txPctShown >= 0) ? String(T.txPctShown)+"%" : "--%");
      drawRightAligned(44, right);

      // (option) ligne 56: age
      unsigned long ageS = (now - T.lastSeenMs) / 1000UL;
      screen.drawString(0, 56, "Vu: " + String(ageS) + "s");
    } else {
      screen.drawString(0, 28, "Aucun TX detecte");
      screen.drawString(0, 42, "Attente trames...");
    }

    screen.display();
  }

  delay(10);
}