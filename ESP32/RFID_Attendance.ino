#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <SPI.h>
#include <MFRC522.h>
#include <ArduinoJson.h>
#include "secrets.h"

// ---------------- PIN CONFIGURATION ----------------

#define SS_PIN       5
#define RST_PIN      22
#define BUZZER_PIN   2

#define SCK_PIN      18
#define MISO_PIN     19
#define MOSI_PIN     23

MFRC522 rfid(SS_PIN, RST_PIN);

// ---------------- TLS ROOT CERTIFICATES ----------------
// Google Trust Services GTS Root R4 (ECDSA) and GTS Root R1 (RSA),
// valid through 2036-06-22, covering script.google.com and
// script.googleusercontent.com.
static const char GOOGLE_ROOT_CA[] PROGMEM =
"-----BEGIN CERTIFICATE-----\n"
"MIICCTCCAY6gAwIBAgINAgPlwGjvYxqccpBQUjAKBggqhkjOPQQDAzBHMQswCQYD\n"
"VQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZpY2VzIExMQzEUMBIG\n"
"A1UEAxMLR1RTIFJvb3QgUjQwHhcNMTYwNjIyMDAwMDAwWhcNMzYwNjIyMDAwMDAw\n"
"WjBHMQswCQYDVQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZpY2Vz\n"
"IExMQzEUMBIGA1UEAxMLR1RTIFJvb3QgUjQwdjAQBgcqhkjOPQIBBgUrgQQAIgNi\n"
"AATzdHOnaItgrkO4NcWBMHtLSZ37wWHO5t5GvWvVYRg1rkDdc/eJkTBa6zzuhXyi\n"
"QHY7qca4R9gq55KRanPpsXI5nymfopjTX15YhmUPoYRlBtHci8nHc8iMai/lxKvR\n"
"HYqjQjBAMA4GA1UdDwEB/wQEAwIBhjAPBgNVHRMBAf8EBTADAQH/MB0GA1UdDgQW\n"
"BBSATNbrdP9JNqPV2Py1PsVq8JQdjDAKBggqhkjOPQQDAwNpADBmAjEA6ED/g94D\n"
"9J+uHXqnLrmvT/aDHQ4thQEd0dlq7A/Cr8deVl5c1RxYIigL9zC2L7F8AjEA8GE8\n"
"p/SgguMh1YQdc4acLa/KNJvxn7kjNuK8YAOdgLOaVsjh4rsUecrNIdSUtUlD\n"
"-----END CERTIFICATE-----\n"
"-----BEGIN CERTIFICATE-----\n"
"MIIFVzCCAz+gAwIBAgINAgPlk28xsBNJiGuiFzANBgkqhkiG9w0BAQwFADBHMQsw\n"
"CQYDVQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZpY2VzIExMQzEU\n"
"MBIGA1UEAxMLR1RTIFJvb3QgUjEwHhcNMTYwNjIyMDAwMDAwWhcNMzYwNjIyMDAw\n"
"MDAwWjBHMQswCQYDVQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZp\n"
"Y2VzIExMQzEUMBIGA1UEAxMLR1RTIFJvb3QgUjEwggIiMA0GCSqGSIb3DQEBAQUA\n"
"A4ICDwAwggIKAoICAQC2EQKLHuOhd5s73L+UPreVp0A8of2C+X0yBoJx9vaMf/vo\n"
"27xqLpeXo4xL+Sv2sfnOhB2x+cWX3u+58qPpvBKJXqeqUqv4IyfLpLGcY9vXmX7w\n"
"Cl7raKb0xlpHDU0QM+NOsROjyBhsS+z8CZDfnWQpJSMHobTSPS5g4M/SCYe7zUjw\n"
"TcLCeoiKu7rPWRnWr4+wB7CeMfGCwcDfLqZtbBkOtdh+JhpFAz2weaSUKK0Pfybl\n"
"qAj+lug8aJRT7oM6iCsVlgmy4HqMLnXWnOunVmSPlk9orj2XwoSPwLxAwAtcvfaH\n"
"szVsrBhQf4TgTM2S0yDpM7xSma8ytSmzJSq0SPly4cpk9+aCEI3oncKKiPo4Zor8\n"
"Y/kB+Xj9e1x3+naH+uzfsQ55lVe0vSbv1gHR6xYKu44LtcXFilWr06zqkUspzBmk\n"
"MiVOKvFlRNACzqrOSbTqn3yDsEB750Orp2yjj32JgfpMpf/VjsPOS+C12LOORc92\n"
"wO1AK/1TD7Cn1TsNsYqiA94xrcx36m97PtbfkSIS5r762DL8EGMUUXLeXdYWk70p\n"
"aDPvOmbsB4om3xPXV2V4J95eSRQAogB/mqghtqmxlbCluQ0WEdrHbEg8QOB+DVrN\n"
"VjzRlwW5y0vtOUucxD/SVRNuJLDWcfr0wbrM7Rv1/oFB2ACYPTrIrnqYNxgFlQID\n"
"AQABo0IwQDAOBgNVHQ8BAf8EBAMCAYYwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4E\n"
"FgQU5K8rJnEaK0gnhS9SZizv8IkTcT4wDQYJKoZIhvcNAQEMBQADggIBAJ+qQibb\n"
"C5u+/x6Wki4+omVKapi6Ist9wTrYggoGxval3sBOh2Z5ofmmWJyq+bXmYOfg6LEe\n"
"QkEzCzc9zolwFcq1JKjPa7XSQCGYzyI0zzvFIoTgxQ6KfF2I5DUkzps+GlQebtuy\n"
"h6f88/qBVRRiClmpIgUxPoLW7ttXNLwzldMXG+gnoot7TiYaelpkttGsN/H9oPM4\n"
"7HLwEXWdyzRSjeZ2axfG34arJ45JK3VmgRAhpuo+9K4l/3wV3s6MJT/KYnAK9y8J\n"
"ZgfIPxz88NtFMN9iiMG1D53Dn0reWVlHxYciNuaCp+0KueIHoI17eko8cdLiA6Ef\n"
"MgfdG+RCzgwARWGAtQsgWSl4vflVy2PFPEz0tv/bal8xa5meLMFrUKTX5hgUvYU/\n"
"Z6tGn6D/Qqc6f1zLXbBwHSs09dR2CQzreExZBfMzQsNhFRAbd03OIozUhfJFfbdT\n"
"6u9AWpQKXCBfTkBdYiJ23//OYb2MI3jSNwLgjt7RETeJ9r/tSQdirpLsQBqvFAnZ\n"
"0E6yove+7u7Y/9waLd64NnHi/Hm3lCXRSHNboTXns5lndcEZOitHTtNCjv0xyBZm\n"
"2tIMPNuzjsmhDYAPexZ3FL//2wmUspO8IFgV6dtxQ/PeEMMA3KgqlbbC1j+Qa3bb\n"
"bP6MvPJwNQzcmRk13NfIRmPVNnGuV/u3gm3c\n"
"-----END CERTIFICATE-----\n";

static const unsigned long CARD_REMOVAL_DEBOUNCE_MS = 200;
static const unsigned long CARD_STUCK_WARN_MS = 10000;

// ---------------- BUZZER FUNCTIONS ----------------

void beepSuccess() {
  digitalWrite(BUZZER_PIN, HIGH);
  delay(150);
  digitalWrite(BUZZER_PIN, LOW);
}

void beepError() {
  for (int i = 0; i < 3; i++) {
    digitalWrite(BUZZER_PIN, HIGH);
    delay(100);
    digitalWrite(BUZZER_PIN, LOW);
    delay(100);
  }
}

// ---------------- WIFI ----------------

bool connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) {
    return true;
  }

  Serial.println("Connecting to Wi-Fi...");
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  unsigned long start = millis();

  while (WiFi.status() != WL_CONNECTED &&
         millis() - start < 15000) {
    delay(500);
    Serial.print(".");
  }

  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("\nWiFi connected.");
    Serial.print("IP address: ");
    Serial.println(WiFi.localIP());
    return true;
  }

  Serial.println("\nWiFi connection failed.");
  return false;
}

// ---------------- READ RFID UID ----------------

String readUID() {
  if (rfid.uid.size == 0 || rfid.uid.size > 10) {
    return "";
  }

  char uidBuf[21];
  for (byte i = 0; i < rfid.uid.size; i++) {
    snprintf(&uidBuf[i * 2], 3, "%02x", rfid.uid.uidByte[i]);
  }
  uidBuf[rfid.uid.size * 2] = '\0';

  return String(uidBuf);
}

// Wait until the physical card is removed before allowing the next scan.
void waitForCardRemoval() {
  Serial.println("Remove card from reader...");

  unsigned long startedAt = millis();
  unsigned long absentSince = 0;
  bool warnedStuck = false;

  while (true) {
    byte atqa[2];
    byte atqaSize = sizeof(atqa);

    MFRC522::StatusCode status =
      rfid.PICC_WakeupA(atqa, &atqaSize);

    if (status == MFRC522::STATUS_OK) {
      absentSince = 0;
      rfid.PICC_HaltA();

      if (!warnedStuck && (millis() - startedAt >= CARD_STUCK_WARN_MS)) {
        warnedStuck = true;
        Serial.println("Card still on reader. Please lift card to continue.");
        beepError();
      }
    } else {
      if (absentSince == 0) {
        absentSince = millis();
      }

      if (millis() - absentSince >= CARD_REMOVAL_DEBOUNCE_MS) {
        break;
      }
    }

    delay(50);
  }

  rfid.PCD_StopCrypto1();
  Serial.println("Card removed. Ready for next scan.");
}

// ---------------- SEND REQUEST ----------------

bool sendToGoogle(const String& uid) {
  if (!connectWiFi()) {
    Serial.println("WiFi connection failed.");
    beepError();
    return false;
  }

  WiFiClientSecure client;
  client.setCACert(GOOGLE_ROOT_CA);

  HTTPClient http;
  http.setTimeout(20000);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);

  if (!http.begin(client, SCRIPT_URL)) {
    Serial.println("HTTP initialization failed.");
    beepError();
    return false;
  }

  http.addHeader("Content-Type", "application/json");

#if ARDUINOJSON_VERSION_MAJOR >= 7
  JsonDocument request;
#else
  StaticJsonDocument<512> request;
#endif
  request["secret"] = SCRIPT_SECRET;
  request["action"] = "tap";
  request["uid"] = uid;

  String payload;
  serializeJson(request, payload);

  Serial.println("Sending POST to Apps Script...");
  int httpCode = http.POST(payload);

  Serial.print("Initial HTTP Status: ");
  Serial.println(httpCode);

  String response = http.getString();
  String redirectURL = http.getLocation();
  http.end();

  // Google Apps Script commonly redirects POST requests to script.googleusercontent.com.
  if (httpCode == HTTP_CODE_FOUND ||
      httpCode == HTTP_CODE_MOVED_PERMANENTLY ||
      httpCode == HTTP_CODE_SEE_OTHER ||
      httpCode == HTTP_CODE_TEMPORARY_REDIRECT ||
      httpCode == HTTP_CODE_PERMANENT_REDIRECT) {

    Serial.println("Google redirect detected.");

    if (!redirectURL.startsWith("https://script.googleusercontent.com/") &&
        !redirectURL.startsWith("https://script.google.com/")) {
      Serial.println("Unexpected or missing redirect host.");
      beepError();
      return false;
    }

    HTTPClient redirectHttp;
    redirectHttp.setTimeout(20000);

    if (!redirectHttp.begin(client, redirectURL)) {
      Serial.println("Redirect connection failed.");
      beepError();
      return false;
    }

    int redirectCode = redirectHttp.GET();

    Serial.print("Redirect HTTP Status: ");
    Serial.println(redirectCode);

    response = redirectHttp.getString();
    redirectHttp.end();

    if (redirectCode != HTTP_CODE_OK) {
      Serial.println("Redirect response failed:");
      Serial.println(response);
      beepError();
      return false;
    }

  } else if (httpCode != HTTP_CODE_OK) {
    Serial.println("Unexpected HTTP response:");
    Serial.println(response);
    beepError();
    return false;
  }

  Serial.println("Final server response:");
  Serial.println(response);

#if ARDUINOJSON_VERSION_MAJOR >= 7
  JsonDocument result;
#else
  StaticJsonDocument<1024> result;
#endif
  DeserializationError error = deserializeJson(result, response);

  if (error) {
    Serial.print("JSON parsing failed: ");
    Serial.println(error.c_str());
    beepError();
    return false;
  }

  bool success = result["ok"] | false;
  const char* message = result["message"] | "No response message";
  const char* role = result["role"] | "";

  Serial.println(message);

  if (success) {
    beepSuccess();

    if (strcmp(role, "teacher") == 0) {
      bool sessionEnded = result["sessionEnded"] | false;

      if (sessionEnded) {
        Serial.println("ATTENDANCE SESSION CONCLUDED");
      } else {
        Serial.println("ATTENDANCE SESSION STARTED");
        int duration = result["durationMinutes"] | 60;
        Serial.print("Duration: ");
        Serial.println(duration);
      }
    } else if (strcmp(role, "student") == 0) {
      const char* student = result["student"] | "";
      Serial.print("Attendance recorded: ");
      Serial.println(student);
    }
  } else {
    beepError();
  }

  return success;
}

// ---------------- SETUP ----------------

void setup() {
  Serial.begin(115200);

  pinMode(BUZZER_PIN, OUTPUT);
  digitalWrite(BUZZER_PIN, LOW);

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);

  SPI.begin(SCK_PIN, MISO_PIN, MOSI_PIN, SS_PIN);
  rfid.PCD_Init();

  Serial.println();
  Serial.println("================================");
  Serial.println(" RFID ATTENDANCE SYSTEM");
  Serial.println("================================");
  Serial.println("RFID reader initialized.");

  connectWiFi();

  Serial.println("System ready. Scan a card.");
}

// ---------------- MAIN LOOP ----------------

void loop() {
  if (!rfid.PICC_IsNewCardPresent()) {
    return;
  }

  if (!rfid.PICC_ReadCardSerial()) {
    return;
  }

  String uid = readUID();
  if (uid.length() == 0) {
    rfid.PICC_HaltA();
    rfid.PCD_StopCrypto1();
    return;
  }

  Serial.println();
  Serial.print("Card detected: ");
  Serial.println(uid);

  // Server resolves whether the card belongs to a registered teacher or student.
  sendToGoogle(uid);

  rfid.PICC_HaltA();
  rfid.PCD_StopCrypto1();

  waitForCardRemoval();

  delay(100);
}
