# Telegram Webhook Bridge Setup

## Files
- `Google_Apps_Script/Code.gs`: complete Google Apps Script backend source.
- `Cloudflare_Worker/cloudflare_worker.js`: Cloudflare Worker that verifies incoming Telegram updates and forwards them with a shared bridge secret to Apps Script.

## 1. Update Apps Script
1. Open the Apps Script project attached to the attendance spreadsheet.
2. Replace the contents of `Code.gs` with `Google_Apps_Script/Code.gs`.
3. Save.
4. Deploy > Manage deployments > Edit the Web App deployment > Version: New version > Deploy.
5. Keep Execute as: Me and Who has access: Anyone.
6. Keep the same production `/exec` URL. Do not change the ESP32 URL.

## 2. Create or Update the Cloudflare Worker
1. Sign in to Cloudflare.
2. Open Workers & Pages and create (or open) a Worker such as `rfid-attendance-telegram`.
3. Replace the Worker code with `Cloudflare_Worker/cloudflare_worker.js` and Deploy.

## 3. Add Worker variables
In the Worker settings, open Variables and Secrets and add:

- `APPS_SCRIPT_URL` (Text): the existing Apps Script production URL ending in `/exec`.
- `TELEGRAM_WEBHOOK_SECRET` (Secret): create a private random string containing only A-Z, a-z, 0-9, underscore or hyphen. Use at least 32 characters. Do not share it in chat.

Save and deploy after adding the variables.

## 4. Add Apps Script properties
In Apps Script > Project Settings > Script Properties, add:

- `TELEGRAM_WEBHOOK_URL` = the Cloudflare Worker URL ending in `.workers.dev`
- `TELEGRAM_WEBHOOK_SECRET` = exactly the same secret value added to the Worker
- Keep the existing `TELEGRAM_BOT_TOKEN` property.
- Keep the existing `SCRIPT_SECRET` property unchanged.

## 5. Set Telegram webhook
1. In Apps Script, select `setTelegramWebhook` from the function dropdown.
2. Click Run and authorize if asked.
3. Open the execution log. Both `setWebhook` and `setMyCommands` should report `ok: true`.
4. Run `checkTelegramWebhook`. Its `url` must be the Cloudflare Worker URL, not the Apps Script `/exec` URL. `pending_update_count` should be zero after old queued updates are discarded.

Important: `setTelegramWebhook()` uses `drop_pending_updates: true` to clear old queued retries that were creating delayed/repeated messages.

## 6. Test
1. Open the Worker URL in a browser. It should say `Telegram webhook is ready.`
2. Send `/start` to the bot.
3. Send `/currentpresent` once while a session is active.
4. Send `/currentpresent` once when no session is active. You should get one reply for each command.
5. Start a session with a registered teacher RFID card, scan one student, then send `/currentpresent`.
6. Tap the teacher card again to close the session and check the final report.

## ESP32
- `ESP32/RFID_Attendance.ino` sends `{ secret, action: "tap", uid }` to the Apps Script `/exec` URL, and Apps Script automatically resolves registered teachers vs. students from Google Sheets. Legacy `"start"` and `"scan"` actions remain supported on the backend.

## Notes
- Apps Script `ContentService` returns a 302 redirect after executing `doPost`. The Worker replies HTTP 200 to Telegram immediately, follows the `script.googleusercontent.com` redirect in `ctx.waitUntil`, and logs any `{ ok: false }` application errors returned by Apps Script.
- The Worker wraps forwarded Telegram updates with `bridgeSecret` (`TELEGRAM_WEBHOOK_SECRET`), and `Code.gs` rejects direct unauthenticated Telegram payloads sent straight to `/exec`.
- The Apps Script source caches handled Telegram `update_id` values under `LockService` for six hours to prevent duplicate command handling.
- The `/currentpresent` command acquires `LockService` to close expired sessions safely and returns only the requesting teacher's active session. The one-minute `processExpiredSessions` trigger closes expired sessions and sends final reports using an atomic `"SENDING"` lock claim.
