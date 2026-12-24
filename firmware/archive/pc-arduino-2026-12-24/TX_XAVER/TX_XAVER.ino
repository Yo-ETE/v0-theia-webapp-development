#include <Arduino.h>
#include "LoRaWan_APP.h"
#include "HT_SSD1306Wire.h"

#define BUFFER_SIZE 128
char txpacket[BUFFER_SIZE];

SSD1306Wire screen(0x3c, 500000, SDA_OLED, SCL_OLED, GEOMETRY_128_64, RST_OLED);

void setup() {
  Serial.begin(115200);

  // OLED — message de démarrage
  screen.init();
  screen.setFont(ArialMT_Plain_16);
  screen.clear();
  screen.drawString(20, 10, "THEIA");
  screen.setFont(ArialMT_Plain_10);
  screen.drawString(10, 35, "XAVER BRIDGE");
  screen.drawString(25, 50, "TX OK - PRET");
  screen.display();

  Mcu.begin(HELTEC_BOARD, SLOW_CLK_TPYE);

  Radio.Init(nullptr);
  Radio.SetChannel(868000000);
  Radio.SetTxConfig(MODEM_LORA, 10, 0, 0, 7, 1, 8, false, true, 0, 0, false, 3000);

  Serial.println("[XAVER-BRIDGE] Pret");

  // Affichage pendant 4 secondes puis extinction
  delay(4000);
  screen.clear();
  screen.display();
  screen.sleep();
}

void loop() {
  if (Serial.available()) {
    int len = Serial.readBytesUntil('\n', txpacket, BUFFER_SIZE - 1);
    if (len > 0) {
      txpacket[len] = '\0';
      if (strncmp(txpacket, "LD45;", 5) == 0) {
        Radio.Send((uint8_t*)txpacket, len);
      }
    }
  }
}