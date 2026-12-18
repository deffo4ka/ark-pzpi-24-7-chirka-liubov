#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WiFiClient.h>
#include <WiFiClientSecure.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

namespace {
constexpr char SERVER_URL[] = "https://YOUR-NGROK-DOMAIN.ngrok-free.app/api/iot/telemetry";
constexpr uint8_t NTC_PIN = 34;
constexpr uint8_t LED_PIN = 2;
constexpr float MIN_TEMP_C = 2.0f;
constexpr float NTC_BETA = 3950.0f;
constexpr size_t AVERAGE_WINDOW = 5;
constexpr size_t BUFFER_CAPACITY = 20;
constexpr uint32_t MIN_INTERVAL_SECONDS = 2;
constexpr uint32_t MAX_INTERVAL_SECONDS = 3600;
constexpr uint32_t FLUSH_RETRY_MS = 5000;
constexpr char DEVICE_ID[] = "warehouse-esp32-01";

struct Settings {
  float maxTemp = 8.0f;
  uint32_t intervalSeconds = 10;
  char unit = 'C';
  char language[3] = "UA";
  String serverUrl = SERVER_URL;
  bool wifiEnabled = true;
};

struct TelemetryRecord {
  float temperatureC;
  float averageTemperatureC;
  uint32_t uptimeMs;
  bool isStale;
};

Preferences preferences;
Settings settings;
float temperatureSamples[AVERAGE_WINDOW] = {};
size_t sampleCount = 0;
size_t nextSample = 0;
TelemetryRecord buffer[BUFFER_CAPACITY];
size_t bufferHead = 0;
size_t bufferCount = 0;
uint32_t lastMeasurementMs = 0;
uint32_t lastFlushAttemptMs = 0;

bool isUkrainian() {
  return strcmp(settings.language, "UA") == 0;
}

void logMessage(const char *ukrainian, const char *english) {
  Serial.println(isUkrainian() ? ukrainian : english);
}

void saveSettings() {
  preferences.putFloat("maxTemp", settings.maxTemp);
  preferences.putUInt("interval", settings.intervalSeconds);
  preferences.putChar("unit", settings.unit);
  preferences.putString("language", settings.language);
  preferences.putString("server", settings.serverUrl);
  preferences.putBool("wifi", settings.wifiEnabled);
}

void loadSettings() {
  settings.maxTemp = preferences.getFloat("maxTemp", settings.maxTemp);
  settings.intervalSeconds = preferences.getUInt("interval", settings.intervalSeconds);
  settings.unit = preferences.getChar("unit", settings.unit);
  String language = preferences.getString("language", settings.language);
  language.toCharArray(settings.language, sizeof(settings.language));
  settings.serverUrl = preferences.getString("server", SERVER_URL);
  settings.wifiEnabled = preferences.getBool("wifi", settings.wifiEnabled);

  if (!isfinite(settings.maxTemp) || settings.maxTemp < -40.0f || settings.maxTemp > 80.0f) {
    settings.maxTemp = 8.0f;
  }
  if (settings.intervalSeconds < MIN_INTERVAL_SECONDS || settings.intervalSeconds > MAX_INTERVAL_SECONDS) {
    settings.intervalSeconds = 10;
  }
  if (settings.unit != 'C' && settings.unit != 'F') {
    settings.unit = 'C';
  }
  if (strcmp(settings.language, "UA") != 0 && strcmp(settings.language, "EN") != 0) {
    strcpy(settings.language, "UA");
  }
}

float toSelectedUnit(float celsius) {
  return settings.unit == 'F' ? celsius * 9.0f / 5.0f + 32.0f : celsius;
}

void printSettings() {
  if (isUkrainian()) {
    Serial.printf("Налаштування: поріг MAX=%.1f °C, інтервал=%lu с, одиниці=%c, мова=%s, сервер=%s, Wi-Fi=%s\n",
                  settings.maxTemp,
                  static_cast<unsigned long>(settings.intervalSeconds),
                  settings.unit,
                  settings.language,
                  settings.serverUrl.c_str(),
                  settings.wifiEnabled ? "УВІМК" : "ВИМК");
    return;
  }

  Serial.printf("Settings: MAX threshold=%.1f C, interval=%lu sec, unit=%c, language=%s, server=%s, Wi-Fi=%s\n",
                settings.maxTemp,
                static_cast<unsigned long>(settings.intervalSeconds),
                settings.unit,
                settings.language,
                settings.serverUrl.c_str(),
                settings.wifiEnabled ? "ON" : "OFF");
}

void startWifi() {
  if (!settings.wifiEnabled) {
    WiFi.disconnect(true);
    logMessage("Wi-Fi вимкнено для тестування.", "Wi-Fi disabled for testing.");
    return;
  }

  WiFi.mode(WIFI_STA);
  WiFi.begin("Wokwi-GUEST", "");
  logMessage("Підключення до Wi-Fi...", "Connecting to Wi-Fi...");
}

void enqueueRecord(TelemetryRecord record) {
  record.isStale = true;
  if (bufferCount == BUFFER_CAPACITY) {
    bufferHead = (bufferHead + 1) % BUFFER_CAPACITY;
    --bufferCount;
    logMessage("Буфер переповнений: найстаріший запис видалено.",
               "Buffer full: the oldest record was discarded.");
  }

  const size_t tail = (bufferHead + bufferCount) % BUFFER_CAPACITY;
  buffer[tail] = record;
  ++bufferCount;
  logMessage("Запис збережено в буфері.", "Record saved to the buffer.");
}

void addRecordToJson(JsonObject object, const TelemetryRecord &record) {
  object["device_id"] = DEVICE_ID;
  object["temperature_c"] = record.temperatureC;
  object["average_temperature_c"] = record.averageTemperatureC;
  object["isStale"] = record.isStale;
  object["uptime_ms"] = record.uptimeMs;
}

template <typename ClientType>
int sendPost(ClientType &client, const String &payload) {
  HTTPClient http;
  if (!http.begin(client, settings.serverUrl)) {
    logMessage("Помилка ініціалізації HTTP.", "HTTP initialization failed.");
    return -1;
  }

  http.addHeader("Content-Type", "application/json");
  const int statusCode = http.POST(payload);
  if (statusCode < 0) {
    Serial.printf("%s: %s\n",
                  isUkrainian() ? "Помилка HTTP" : "HTTP error",
                  http.errorToString(statusCode).c_str());
  }
  http.end();
  return statusCode;
}

int postJson(const String &payload) {
  if (settings.serverUrl.startsWith("https://")) {
    WiFiClientSecure client;
    client.setInsecure();  // Wokwi demo; configure certificate validation for production.
    return sendPost(client, payload);
  }

  WiFiClient client;
  return sendPost(client, payload);
}

bool isSuccessfulStatus(int statusCode) {
  return statusCode >= 200 && statusCode < 300;
}

bool flushBuffer() {
  if (bufferCount == 0 || !settings.wifiEnabled || WiFi.status() != WL_CONNECTED ||
      settings.serverUrl.length() == 0) {
    return false;
  }

  StaticJsonDocument<4096> document;
  JsonArray records = document.to<JsonArray>();
  for (size_t i = 0; i < bufferCount; ++i) {
    const size_t index = (bufferHead + i) % BUFFER_CAPACITY;
    addRecordToJson(records.add<JsonObject>(), buffer[index]);
  }

  String payload;
  serializeJson(document, payload);
  Serial.println(payload);
  lastFlushAttemptMs = millis();
  const int statusCode = postJson(payload);
  if (!isSuccessfulStatus(statusCode)) {
    if (statusCode >= 0) {
      Serial.printf("%s: %d\n",
                    isUkrainian() ? "Помилка сервера" : "Server error",
                    statusCode);
    }
    return false;
  }

  bufferHead = 0;
  bufferCount = 0;
  logMessage("Буфер успішно надіслано.", "Buffered records sent successfully.");
  return true;
}

void sendOrQueue(const TelemetryRecord &record) {
  if (!settings.wifiEnabled || WiFi.status() != WL_CONNECTED ||
      settings.serverUrl.length() == 0 || bufferCount > 0) {
    enqueueRecord(record);
    flushBuffer();
    return;
  }

  StaticJsonDocument<512> document;
  addRecordToJson(document.to<JsonObject>(), record);
  String payload;
  serializeJson(document, payload);
  Serial.println(payload);

  const int statusCode = postJson(payload);
  if (!isSuccessfulStatus(statusCode)) {
    if (statusCode >= 0) {
      Serial.printf("%s: %d\n",
                    isUkrainian() ? "Помилка сервера" : "Server error",
                    statusCode);
    }
    enqueueRecord(record);
    lastFlushAttemptMs = millis();
  }
}

void measureAndReport() {
  const int raw = analogRead(NTC_PIN);
  if (raw <= 0 || raw >= 4095) {
    logMessage("Некоректні дані датчика NTC; вимірювання пропущено.",
               "Invalid NTC sensor reading; measurement skipped.");
    return;
  }

  const float temperature =
      1.0f / (logf(1.0f / (4095.0f / static_cast<float>(raw) - 1.0f)) / NTC_BETA +
              1.0f / 298.15f) -
      273.15f;
  if (!isfinite(temperature) || temperature < -40.0f || temperature > 80.0f) {
    logMessage("Некоректні дані датчика NTC; вимірювання пропущено.",
               "Invalid NTC sensor reading; measurement skipped.");
    return;
  }

  temperatureSamples[nextSample] = temperature;
  nextSample = (nextSample + 1) % AVERAGE_WINDOW;
  if (sampleCount < AVERAGE_WINDOW) {
    ++sampleCount;
  }

  float temperatureTotal = 0.0f;
  for (size_t i = 0; i < sampleCount; ++i) {
    temperatureTotal += temperatureSamples[i];
  }
  const float averageTemperature = temperatureTotal / sampleCount;
  const float displayedTemperature = toSelectedUnit(temperature);
  const float displayedAverage = toSelectedUnit(averageTemperature);

  Serial.printf("%s: %.1f %c, %s: %.1f %c\n",
                isUkrainian() ? "Температура" : "Temperature",
                displayedTemperature,
                settings.unit,
                isUkrainian() ? "середнє" : "average",
                displayedAverage,
                settings.unit);

  const bool alarm = averageTemperature < MIN_TEMP_C || averageTemperature > settings.maxTemp;
  digitalWrite(LED_PIN, alarm ? HIGH : LOW);
  if (alarm) {
    logMessage("ТРИВОГА: перевищено максимальну температуру!",
               "ALARM: maximum temperature exceeded!");
  }

  TelemetryRecord record = {
      temperature,
      averageTemperature,
      millis(),
      false};
  sendOrQueue(record);
}

bool parseFloatValue(const String &text, float &value) {
  char *end = nullptr;
  value = strtof(text.c_str(), &end);
  return end != text.c_str() && *end == '\0' && isfinite(value);
}

void showHelp() {
  logMessage("Команди: MAX=<число>, INTERVAL=<сек>, UNIT=<C|F>, LANG=<UA|EN>,",
             "Commands: MAX=<number>, INTERVAL=<sec>, UNIT=<C|F>, LANG=<UA|EN>,");
  logMessage("SERVER=<url>, WIFI=<ON|OFF>, SHOW, RESET",
             "SERVER=<url>, WIFI=<ON|OFF>, SHOW, RESET");
}

void processCommand(String command) {
  command.trim();
  String upper = command;
  upper.toUpperCase();

  if (upper == "SHOW") {
    printSettings();
    return;
  }
  if (upper == "RESET") {
    preferences.clear();
    settings = Settings();
    saveSettings();
    startWifi();
    logMessage("Налаштування скинуто.", "Settings reset.");
    printSettings();
    return;
  }

  const int separator = command.indexOf('=');
  if (separator < 0) {
    showHelp();
    return;
  }

  String key = command.substring(0, separator);
  String value = command.substring(separator + 1);
  key.trim();
  value.trim();
  key.toUpperCase();
  String upperValue = value;
  upperValue.toUpperCase();

  if (key == "MAX") {
    float parsed = 0.0f;
    if (!parseFloatValue(value, parsed) || parsed < -40.0f || parsed > 80.0f) {
      logMessage("MAX має бути числом від -40 до 80 °C.",
                 "MAX must be a number from -40 to 80 C.");
      return;
    }
    settings.maxTemp = parsed;
  } else if (key == "INTERVAL") {
    char *end = nullptr;
    const unsigned long parsed = strtoul(value.c_str(), &end, 10);
    if (end == value.c_str() || *end != '\0' ||
        parsed < MIN_INTERVAL_SECONDS || parsed > MAX_INTERVAL_SECONDS) {
      logMessage("INTERVAL має бути від 2 до 3600 секунд.",
                 "INTERVAL must be from 2 to 3600 seconds.");
      return;
    }
    settings.intervalSeconds = static_cast<uint32_t>(parsed);
  } else if (key == "UNIT" && (upperValue == "C" || upperValue == "F")) {
    settings.unit = upperValue[0];
  } else if (key == "LANG" && (upperValue == "UA" || upperValue == "EN")) {
    upperValue.toCharArray(settings.language, sizeof(settings.language));
  } else if (key == "SERVER") {
    if (value.length() > 255 ||
        (value.length() > 0 && !value.startsWith("http://") && !value.startsWith("https://"))) {
      logMessage("SERVER має починатися з http:// або https:// (або бути порожнім).",
                 "SERVER must start with http:// or https:// (or be empty).");
      return;
    }
    settings.serverUrl = value;
  } else if (key == "WIFI" && (upperValue == "ON" || upperValue == "OFF")) {
    settings.wifiEnabled = upperValue == "ON";
    startWifi();
  } else {
    showHelp();
    return;
  }

  saveSettings();
  logMessage("Налаштування збережено.", "Settings saved.");
  printSettings();
}

void readSerialCommands() {
  while (Serial.available() > 0) {
    String command = Serial.readStringUntil('\n');
    processCommand(command);
  }
}
}  // namespace

void setup() {
  Serial.begin(115200);
  Serial.setTimeout(50);
  analogReadResolution(12);
  pinMode(LED_PIN, OUTPUT);
  digitalWrite(LED_PIN, LOW);
  preferences.begin("warehouse", false);
  loadSettings();
  startWifi();
  logMessage("Моніторинг температури запущено.",
             "Temperature monitoring started.");
  showHelp();
  printSettings();
  lastMeasurementMs = millis();
}

void loop() {
  readSerialCommands();

  const uint32_t now = millis();
  if (static_cast<uint32_t>(now - lastMeasurementMs) >= settings.intervalSeconds * 1000UL) {
    lastMeasurementMs = now;
    measureAndReport();
  }

  if (bufferCount > 0 &&
      static_cast<uint32_t>(now - lastFlushAttemptMs) >= FLUSH_RETRY_MS) {
    flushBuffer();
  }
}