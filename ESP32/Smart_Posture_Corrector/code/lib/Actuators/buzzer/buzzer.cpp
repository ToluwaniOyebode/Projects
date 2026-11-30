#include <Arduino.h>
#include "buzzer.h"
#include "Pins.h"

namespace buzzer
{
  static const uint8_t channel = 1;

  static bool alertState = false;
  static bool outputState = false;
  static bool singleBeep = false;

  static unsigned long beepStart = 0;
  static unsigned long lastToggle = 0;
  static uint16_t beepDuration = 0;

  static void writeOutput(bool state)
  {
    outputState = state;
    ledcWrite(channel, state ? 180 : 0);
  }

  void begin()
  {
    ledcSetup(channel, 2000, 8);
    ledcAttachPin(Pins::BUZZER, channel);
    writeOutput(false);
  }

  void update()
  {
    unsigned long now = millis();

    if (singleBeep)
    {
      if (now - beepStart >= beepDuration)
      {
        singleBeep = false;
        writeOutput(false);
      }
      return;
    }

    if (!alertState)
    {
      writeOutput(false);
      return;
    }

    if (now - lastToggle >= 300)
    {
      lastToggle = now;
      writeOutput(!outputState);
    }
  }

  void setAlert(bool state)
  {
    alertState = state;

    if (!alertState)
    {
      singleBeep = false;
      writeOutput(false);
    }
  }

  void beep(uint16_t durationMs)
  {
    singleBeep = true;
    beepStart = millis();
    beepDuration = durationMs;
    writeOutput(true);
  }

  bool isActive()
  {
    return outputState;
  }
}
