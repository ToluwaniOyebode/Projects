#pragma once
#include <Arduino.h>

namespace buzzer
{
  void begin();
  void update();

  void setAlert(bool state);
  void beep(uint16_t durationMs);

  bool isActive();
}
