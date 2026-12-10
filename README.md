# ESP32 RFID Attendance Management System

An RFID-based attendance management system using **ESP32, MFRC522, Google Apps Script, Google Sheets, Telegram Bot API, and Cloudflare Workers**.

A registered teacher starts or concludes an attendance session by scanning their RFID card. Students record attendance by scanning their own cards. Records are stored in Google Sheets, while teachers can check live attendance and receive session reports through Telegram.

## Features

- Multi-teacher and student identification resolved server-side from Google Sheets (`Teachers` and `Students` tabs).
- Teacher-controlled attendance session start and closure with session-ownership validation.
- Attendance records stored in Google Sheets with Plain Text (`@`) ID formatting to preserve leading zeros.
- Duplicate attendance prevention within a session.
- Telegram `/start` and `/currentpresent` commands for live attendance (scoped to the requesting teacher's active session).
- Present/absent name lists and attendance percentage with automatic >4,000-character message chunking.
- Automatic session expiry and atomic lock-claimed final Telegram reports (preventing duplicate sends).
- Authenticated Cloudflare Worker webhook bridge for Telegram updates.
- Verified TLS (`GTS Root R4` + `GTS Root R1`) on the ESP32 `WiFiClientSecure` client.

## Hardware

| Component | Purpose |
|---|---|
| ESP32 DevKit V1 | Main controller |
| MFRC522 | RFID reader |
| RFID cards/tags | Teacher and student identification |
| Buzzer | Scan feedback |
| Wi-Fi hotspot/router | Internet connection |

## Wiring

### MFRC522 to ESP32

| MFRC522 | ESP32 |
|---|---|
| SDA / SS | GPIO 5 |
| SCK | GPIO 18 |
| MOSI | GPIO 23 |
| MISO | GPIO 19 |
| RST | GPIO 22 |
| GND | GND |
| 3.3V | 3.3V |

### Buzzer

| Buzzer | ESP32 |
|---|---|
| Positive | GPIO 2 |
| Negative | GND |

## Repository Structure

```text
RFID-Attendance-System/
├── ESP32/
│   ├── RFID_Attendance.ino
│   ├── secrets.example.h
│   └── SETUP.txt
├── Google_Apps_Script/
│   └── Code.gs
├── Cloudflare_Worker/
│   └── cloudflare_worker.js
├── docs/
│   └── TELEGRAM_BRIDGE_SETUP.md
├── tests/
│   └── system.test.mjs
├── .gitignore
└── README.md
```

## Software and Libraries

- Arduino IDE (or PlatformIO)
- ESP32 Arduino core
- MFRC522 library
- ArduinoJson library (v6 or v7 supported)
- Google Apps Script
- Google Sheets
- Telegram Bot API
- Cloudflare Workers
- Node.js 20+ (optional, for running the local automated test suite)

## Setup

### 1. ESP32

1. Open `ESP32/RFID_Attendance.ino` in Arduino IDE.
2. Install the `MFRC522` and `ArduinoJson` libraries.
3. Copy `ESP32/secrets.example.h` to `ESP32/secrets.h`.
4. Enter your Wi-Fi name/password, Apps Script `/exec` URL, and `SCRIPT_SECRET` in `secrets.h`.
5. Select your ESP32 board and port, then upload.

`secrets.h` is excluded by `.gitignore`. Do not commit it. No teacher UID is hardcoded in firmware; register teacher UIDs in the `Teachers` Google Sheet tab.

### 2. Google Apps Script and Google Sheets

1. Create or open the Google Sheet for attendance.
2. Open its Apps Script project.
3. Copy `Google_Apps_Script/Code.gs` into the Apps Script editor.
4. Add Script Properties:
   - `SCRIPT_SECRET`
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_WEBHOOK_URL`
   - `TELEGRAM_WEBHOOK_SECRET`
5. Run `setup()` once to create/validate the sheets, format ID columns as Plain Text, and install the expiry trigger.
6. Deploy as a Web App (`Execute as: Me`, `Who has access: Anyone`).
7. Copy the production `/exec` URL into `ESP32/secrets.h` and your Cloudflare Worker `APPS_SCRIPT_URL` variable.

The Apps Script creates these sheets: `Students`, `Teachers`, `Attendance`, and `Sessions`. Keep their header rows as defined in the script.

### 3. Cloudflare Worker and Telegram

Follow [docs/TELEGRAM_BRIDGE_SETUP.md](docs/TELEGRAM_BRIDGE_SETUP.md).

The Worker requires two environment variables:

- `APPS_SCRIPT_URL` — your Apps Script production `/exec` URL.
- `TELEGRAM_WEBHOOK_SECRET` — a private secret matching the Apps Script property of the same name.

After deploying both the Worker and the updated Apps Script, run `setTelegramWebhook()` and verify with `checkTelegramWebhook()`.

## Attendance Workflow

1. A registered teacher scans their card.
2. The ESP32 sends `{ secret, action: "tap", uid }` to Apps Script over verified TLS.
3. Apps Script looks up the UID in `Teachers` and opens a session (or closes the teacher's active session on a second tap).
4. Students scan their cards; valid unique scans are recorded in `Attendance`.
5. When the teacher scans again (or the 60-minute timer expires), Apps Script computes present/absent lists and sends the report to the teacher via Telegram.

## Telegram Commands

| Command | Purpose |
|---|---|
| `/start` | Connect/initialize the teacher's bot interaction |
| `/currentpresent` | View live attendance for your active session |

The teacher's Telegram chat ID must be registered and active in the `Teachers` sheet.

## Security

- Never commit `ESP32/secrets.h` or `.dev.vars` / `.env` files.
- Never publish Wi-Fi passwords, Apps Script secrets, Telegram bot tokens, webhook secrets, student records, or teacher chat IDs.
- Store Apps Script credentials in Script Properties and Worker secrets in Cloudflare Worker Secrets.
- `ESP32/RFID_Attendance.ino` verifies HTTPS connections using Google Trust Services Root CAs (`GTS Root R4` and `GTS Root R1`) and validates redirect targets before following Apps Script 302 redirects.
- The Cloudflare Worker attaches `bridgeSecret` when forwarding Telegram updates so `Code.gs` rejects direct unauthenticated payloads hitting `/exec`.
- Note on physical RFID hardware: standard MIFARE UID reads remain vulnerable to physical UID cloning; upgrade to cryptographic tags (e.g., MIFARE DESFire) if high-security access control is required.

## Running Automated Tests

The repository includes an offline unit/integration test suite (using Node.js's built-in test runner with zero external npm dependencies) covering the Cloudflare Worker and Google Apps Script backend logic:

```bash
node --test tests/system.test.mjs
```

## Technologies

**ESP32 · C++ · MFRC522 · RFID · Google Apps Script · Google Sheets · Telegram Bot API · Cloudflare Workers**
