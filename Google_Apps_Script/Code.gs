/**************** RFID ATTENDANCE SYSTEM ****************
 * ESP32 + MFRC522 + Google Sheets + Telegram
 * Timezone: Asia/Kolkata
 **********************************************************/

const SESSION_DURATION_MINUTES = 60;
const TELEGRAM_MAX_MESSAGE_CHARS = 4000;
const SENDING_CLAIM_TTL_SECONDS = 120;
const UPDATE_DEDUP_TTL_SECONDS = 21600;

const SHEET_STUDENTS = "Students";
const SHEET_TEACHERS = "Teachers";
const SHEET_ATTENDANCE = "Attendance";
const SHEET_SESSIONS = "Sessions";

const STUDENT_HEADERS = ["UID", "NAME", "PRN", "ACTIVE"];
const TEACHER_HEADERS = ["UID", "Name", "Telegram Chat ID", "Active"];

const ATTENDANCE_HEADERS = [
  "Date", "Session ID", "Teacher", "Roll No",
  "Name", "UID", "Scan Time", "Status"
];

const SESSION_HEADERS = [
  "Session ID", "Teacher UID", "Teacher",
  "Start Time", "End Time", "Present",
  "Absent", "Total", "Percentage",
  "Status", "Telegram Status"
];

const COL_STUDENT = { UID: 0, NAME: 1, PRN: 2, ACTIVE: 3 };
const COL_TEACHER = { UID: 0, NAME: 1, CHAT_ID: 2, ACTIVE: 3 };
const COL_ATTENDANCE = {
  DATE: 0, SESSION_ID: 1, TEACHER: 2, ROLL_NO: 3,
  NAME: 4, UID: 5, SCAN_TIME: 6, STATUS: 7
};
const COL_SESSION = {
  SESSION_ID: 0, TEACHER_UID: 1, TEACHER_NAME: 2,
  START_TIME: 3, END_TIME: 4, PRESENT: 5,
  ABSENT: 6, TOTAL: 7, PERCENTAGE: 8,
  STATUS: 9, TELEGRAM_STATUS: 10
};

/*
 * Run setup() manually once after adding Script Properties.
 * It creates missing tabs, configures Plain Text columns, and installs
 * the automatic closing trigger.
 */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  if (!ss) {
    throw new Error("Open this script from your attendance spreadsheet.");
  }

  ensureSheet_(ss, SHEET_STUDENTS, STUDENT_HEADERS, [1, 3]);
  ensureSheet_(ss, SHEET_TEACHERS, TEACHER_HEADERS, [1, 3]);
  ensureSheet_(ss, SHEET_ATTENDANCE, ATTENDANCE_HEADERS, [4, 6]);
  ensureSheet_(ss, SHEET_SESSIONS, SESSION_HEADERS, [2]);

  ss.setSpreadsheetTimeZone("Asia/Kolkata");

  const props = PropertiesService.getScriptProperties();

  if (!props.getProperty("SCRIPT_SECRET")) {
    throw new Error(
      "Add SCRIPT_SECRET in Project Settings > Script Properties first."
    );
  }

  // Avoid creating duplicate time-driven triggers.
  const triggers = ScriptApp.getProjectTriggers();

  const exists = triggers.some(
    t => t.getHandlerFunction() === "processExpiredSessions"
  );

  if (!exists) {
    ScriptApp.newTrigger("processExpiredSessions")
      .timeBased()
      .everyMinutes(1)
      .create();
  }

  return "Setup completed successfully.";
}

function ensureSheet_(ss, name, headers, textColumns) {
  let sheet = ss.getSheetByName(name);

  if (!sheet) {
    sheet = ss.insertSheet(name);
  }

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
  } else {
    const existing = sheet.getRange(1, 1, 1, headers.length)
      .getValues()[0];

    if (existing.join("|") !== headers.join("|")) {
      throw new Error("Incorrect headers in sheet: " + name);
    }
  }

  // Preserve leading zeros in UID, PRN/Roll No, and Telegram Chat ID columns.
  if (Array.isArray(textColumns) && sheet.getMaxRows() > 1) {
    const numRows = sheet.getMaxRows() - 1;
    textColumns.forEach(col => {
      sheet.getRange(2, col, numRows, 1).setNumberFormat("@");
    });
  }

  return sheet;
}

function doGet() {
  return jsonResponse_({
    ok: true,
    message: "RFID Attendance Backend is online."
  });
}

function doPost(e) {
  let result;

  try {
    if (!e || !e.postData || !e.postData.contents) {
      throw new Error("Empty request.");
    }

    const data = JSON.parse(e.postData.contents);

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("Invalid JSON payload.");
    }

    const props = PropertiesService.getScriptProperties();

    // Authenticated Cloudflare Worker bridge envelope for Telegram updates.
    if (data.telegramUpdate !== undefined) {
      const expectedBridgeSecret =
        props.getProperty("APPS_SCRIPT_BRIDGE_SECRET") ||
        props.getProperty("TELEGRAM_WEBHOOK_SECRET");

      if (
        !expectedBridgeSecret ||
        !safeEqual_(String(data.bridgeSecret || ""), expectedBridgeSecret)
      ) {
        throw new Error("Unauthorized Telegram webhook request.");
      }

      const dedupResult = processTelegramWebhookUpdate_(data.telegramUpdate);
      return jsonResponse_(dedupResult);
    }

    // Reject direct unauthenticated Telegram payloads hitting /exec directly.
    if (data.message || data.edited_message) {
      throw new Error("Unauthorized Telegram webhook request.");
    }

    const expectedSecret = props.getProperty("SCRIPT_SECRET");

    if (!expectedSecret || !safeEqual_(String(data.secret || ""), expectedSecret)) {
      throw new Error("Unauthorized request.");
    }

    const uid = normalizeUID_(data.uid);
    const action = String(data.action || "").toLowerCase();

    if (!uid) {
      throw new Error("Missing RFID UID.");
    }

    if (action !== "tap" && action !== "start" && action !== "scan") {
      throw new Error("Invalid action.");
    }

    const lock = LockService.getScriptLock();
    lock.waitLock(15000);

    try {
      closeExpiredSessionsNoReport_();

      if (action === "tap") {
        result = handleCardTap_(uid);
      } else if (action === "start") {
        result = startSession_(uid);
      } else {
        result = markAttendance_(uid);
      }

      SpreadsheetApp.flush();
    } finally {
      lock.releaseLock();
    }

    // Send reports safely using a lock-protected SENDING claim.
    processTelegramReports_();
  } catch (err) {
    result = {
      ok: false,
      message: err.message || "Server error."
    };
  }

  return jsonResponse_(result);
}

function processTelegramWebhookUpdate_(update) {
  if (!update || typeof update !== "object") {
    throw new Error("Invalid Telegram update object.");
  }

  if (!update.message && !update.edited_message) {
    return { ok: true };
  }

  const updateId = update.update_id;
  const cache = CacheService.getScriptCache();
  let doneKey = null;
  let inflightKey = null;

  if (updateId !== undefined && updateId !== null) {
    doneKey = "telegram_update_" + String(updateId);
    inflightKey = "telegram_inflight_" + String(updateId);

    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      if (cache.get(doneKey) || cache.get(inflightKey)) {
        return { ok: true, duplicate: true };
      }
      cache.put(inflightKey, "1", 60);
    } finally {
      lock.releaseLock();
    }
  }

  try {
    handleTelegramUpdate_(update);
    if (doneKey) {
      cache.put(doneKey, "1", UPDATE_DEDUP_TTL_SECONDS);
    }
    return { ok: true };
  } finally {
    if (inflightKey) {
      cache.remove(inflightKey);
    }
  }
}

function handleCardTap_(uid) {
  const teacher = findTeacher_(uid);
  if (teacher) {
    return startSession_(uid, teacher);
  }

  const student = findStudent_(uid);
  if (student) {
    return markAttendance_(uid, student);
  }

  return {
    ok: false,
    message: "Unknown or inactive RFID card."
  };
}

function startSession_(teacherUID, resolvedTeacher) {
  const teacher = resolvedTeacher || findTeacher_(teacherUID);

  if (!teacher) {
    return {
      ok: false,
      role: "teacher",
      message: "Teacher card is not registered or inactive."
    };
  }

  const sessions = getSheet_(SHEET_SESSIONS);
  const rows = sessions.getDataRange().getValues();
  const now = new Date();

  closeExpiredSessionsInSheet_(sessions, rows, now);

  // If an active session exists, allow only its owner to conclude it.
  for (let i = 1; i < rows.length; i++) {
    const status = String(rows[i][COL_SESSION.STATUS] || "");

    if (status === "ACTIVE") {
      const ownerUID = normalizeUID_(rows[i][COL_SESSION.TEACHER_UID]);

      if (ownerUID !== teacherUID) {
        return {
          ok: false,
          role: "teacher",
          message:
            "Another teacher (" +
            String(rows[i][COL_SESSION.TEACHER_NAME] || "Unknown") +
            ") currently has an active session."
        };
      }

      sessions.getRange(i + 1, COL_SESSION.END_TIME + 1).setValue(now);
      sessions
        .getRange(i + 1, COL_SESSION.STATUS + 1, 1, 2)
        .setValues([["CLOSED", "PENDING"]]);

      return {
        ok: true,
        role: "teacher",
        message: "Attendance session concluded by teacher.",
        sessionId: String(rows[i][COL_SESSION.SESSION_ID]),
        sessionEnded: true
      };
    }
  }

  const sessionID =
    "SES-" + Utilities.getUuid().substring(0, 8).toUpperCase();

  const endTime = new Date(
    now.getTime() + SESSION_DURATION_MINUTES * 60 * 1000
  );

  const total = getActiveStudents_().length;

  sessions.appendRow([
    sessionID,
    teacherUID,
    teacher.name,
    now,
    endTime,
    0,
    0,
    total,
    0,
    "ACTIVE",
    "WAITING"
  ]);

  return {
    ok: true,
    role: "teacher",
    message: "Attendance session started.",
    sessionId: sessionID,
    durationMinutes: SESSION_DURATION_MINUTES,
    endTime: endTime.toISOString(),
    sessionEnded: false
  };
}

function markAttendance_(uid, resolvedStudent) {
  const student = resolvedStudent || findStudent_(uid);

  if (!student) {
    return {
      ok: false,
      role: "student",
      message: "Unknown or inactive student card."
    };
  }

  const sessions = getSheet_(SHEET_SESSIONS);
  const sessionRows = sessions.getDataRange().getValues();
  const now = new Date();

  closeExpiredSessionsInSheet_(sessions, sessionRows, now);

  const active = findActiveSessionRow_(sessionRows);

  if (!active) {
    return {
      ok: false,
      role: "student",
      message: "No active attendance session. Ask the teacher to start one."
    };
  }

  const activeSession = active.row;
  const activeRow = active.rowNumber;
  const sessionID = activeSession[COL_SESSION.SESSION_ID];

  const attendance = getSheet_(SHEET_ATTENDANCE);
  const attendanceRows = attendance.getDataRange().getValues();
  const presentUIDs = new Set();

  // Check duplicate scan and compute current unique count in a single pass.
  for (let i = 1; i < attendanceRows.length; i++) {
    if (String(attendanceRows[i][COL_ATTENDANCE.SESSION_ID]) !== String(sessionID)) {
      continue;
    }

    const rowUID = normalizeUID_(attendanceRows[i][COL_ATTENDANCE.UID]);
    if (rowUID === uid) {
      return {
        ok: false,
        role: "student",
        message: "Attendance already recorded for this student."
      };
    }

    if (String(attendanceRows[i][COL_ATTENDANCE.STATUS]).toUpperCase() === "PRESENT") {
      presentUIDs.add(rowUID);
    }
  }

  // Recheck deadline immediately before writing.
  const deadline = activeSession[COL_SESSION.END_TIME];

  if (!(deadline instanceof Date) || new Date() >= deadline) {
    sessions
      .getRange(activeRow, COL_SESSION.STATUS + 1, 1, 2)
      .setValues([["CLOSED", "PENDING"]]);

    return {
      ok: false,
      role: "student",
      message: "Attendance session has expired."
    };
  }

  const teacherName = activeSession[COL_SESSION.TEACHER_NAME];
  const scanTime = new Date();

  attendance.appendRow([
    scanTime,
    sessionID,
    teacherName,
    student.rollNo,
    student.name,
    uid,
    scanTime,
    "PRESENT"
  ]);

  presentUIDs.add(uid);
  const present = presentUIDs.size;
  sessions.getRange(activeRow, COL_SESSION.PRESENT + 1).setValue(present);

  return {
    ok: true,
    role: "student",
    message: "Attendance recorded successfully.",
    student: student.name,
    present: present
  };
}

function findActiveSessionRow_(sessionRows, teacherUID) {
  for (let i = sessionRows.length - 1; i >= 1; i--) {
    if (String(sessionRows[i][COL_SESSION.STATUS] || "") !== "ACTIVE") {
      continue;
    }
    if (teacherUID) {
      if (normalizeUID_(sessionRows[i][COL_SESSION.TEACHER_UID]) !== teacherUID) {
        continue;
      }
    }
    return { row: sessionRows[i], rowNumber: i + 1 };
  }
  return null;
}

function closeExpiredSessionsInSheet_(sheet, rows, now) {
  const checkTime = now || new Date();

  for (let i = 1; i < rows.length; i++) {
    const status = String(rows[i][COL_SESSION.STATUS] || "");
    const endTime = rows[i][COL_SESSION.END_TIME];

    if (
      status === "ACTIVE" &&
      endTime instanceof Date &&
      checkTime >= endTime
    ) {
      rows[i][COL_SESSION.STATUS] = "CLOSED";
      rows[i][COL_SESSION.TELEGRAM_STATUS] = "PENDING";
      sheet
        .getRange(i + 1, COL_SESSION.STATUS + 1, 1, 2)
        .setValues([["CLOSED", "PENDING"]]);
    }
  }
}

function closeExpiredSessionsNoReport_() {
  const sheet = getSheet_(SHEET_SESSIONS);
  const rows = sheet.getDataRange().getValues();
  closeExpiredSessionsInSheet_(sheet, rows, new Date());
}

/*
 * Time trigger runs approximately once per minute.
 * A scan request also invokes this after checking the deadline.
 */
function processExpiredSessions() {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);

  try {
    closeExpiredSessionsNoReport_();
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }

  processTelegramReports_();
}

function processTelegramReports_() {
  const sheet = getSheet_(SHEET_SESSIONS);
  const cache = CacheService.getScriptCache();
  const pendingDeliveries = [];

  // Phase 1: Atomically claim PENDING rows inside LockService.
  const claimLock = LockService.getScriptLock();
  claimLock.waitLock(15000);

  try {
    const rows = sheet.getDataRange().getValues();

    for (let i = 1; i < rows.length; i++) {
      const sessionID = String(rows[i][COL_SESSION.SESSION_ID] || "");
      const status = String(rows[i][COL_SESSION.STATUS] || "");
      let telegramStatus = String(rows[i][COL_SESSION.TELEGRAM_STATUS] || "");

      // Recover stale SENDING rows whose claim marker expired after a crash.
      if (
        status === "CLOSED" &&
        telegramStatus === "SENDING" &&
        sessionID &&
        !cache.get("sending_session_" + sessionID)
      ) {
        telegramStatus = "PENDING";
        sheet.getRange(i + 1, COL_SESSION.TELEGRAM_STATUS + 1).setValue("PENDING");
      }

      if (status !== "CLOSED" || telegramStatus !== "PENDING") {
        continue;
      }

      const teacherUID = normalizeUID_(rows[i][COL_SESSION.TEACHER_UID]);
      const teacher = findTeacher_(teacherUID, true);

      if (!teacher || !teacher.chatId) {
        sheet.getRange(i + 1, COL_SESSION.TELEGRAM_STATUS + 1).setValue("NO_CHAT_ID");
        continue;
      }

      const lists = getSessionNameLists_(sessionID);
      const total = lists.total;
      const present = lists.presentNames.length;
      const absent = lists.absentNames.length;
      const percentage = total > 0 ? (present / total) * 100 : 0;

      sheet
        .getRange(i + 1, COL_SESSION.PRESENT + 1, 1, 6)
        .setValues([[present, absent, total, percentage, "CLOSED", "SENDING"]]);

      cache.put("sending_session_" + sessionID, "1", SENDING_CLAIM_TTL_SECONDS);

      const startText = formatDate_(rows[i][COL_SESSION.START_TIME]);
      const endText = formatDate_(rows[i][COL_SESSION.END_TIME]);

      const message = formatAttendanceReportMessage_({
        title: "📋 ATTENDANCE SESSION COMPLETED",
        teacherName: teacher.name,
        dateText: startText.split(" ")[0],
        startText: startText,
        endText: endText,
        total: total,
        present: present,
        absent: absent,
        percentage: percentage,
        presentNames: lists.presentNames,
        absentNames: lists.absentNames,
        absentLabel: "❌ ABSENT STUDENTS"
      });

      pendingDeliveries.push({
        sessionID: sessionID,
        chatId: teacher.chatId,
        message: message
      });
    }

    SpreadsheetApp.flush();
  } finally {
    claimLock.releaseLock();
  }

  if (pendingDeliveries.length === 0) {
    return;
  }

  // Phase 2: Deliver Telegram messages outside LockService.
  const outcomes = pendingDeliveries.map(item => {
    try {
      const sendResult = sendTelegram_(item.chatId, item.message);
      let nextStatus = "PENDING";
      if (sendResult.ok) {
        nextStatus = "SENT";
      } else if (sendResult.permanent) {
        nextStatus = "FAILED";
        console.error("Permanent Telegram failure for " + item.sessionID + ": " + sendResult.error);
      } else {
        console.error("Transient Telegram failure for " + item.sessionID + ": " + sendResult.error);
      }
      return { sessionID: item.sessionID, nextStatus: nextStatus };
    } catch (err) {
      console.error("Telegram error for " + item.sessionID + ": " + err.message);
      return { sessionID: item.sessionID, nextStatus: "PENDING" };
    }
  });

  // Phase 3: Persist delivery status by Session ID under LockService.
  const updateLock = LockService.getScriptLock();
  updateLock.waitLock(15000);

  try {
    const latestRows = sheet.getDataRange().getValues();
    const rowBySession = {};

    for (let i = 1; i < latestRows.length; i++) {
      rowBySession[String(latestRows[i][COL_SESSION.SESSION_ID] || "")] = i + 1;
    }

    outcomes.forEach(outcome => {
      const rowNum = rowBySession[outcome.sessionID];
      if (rowNum) {
        sheet.getRange(rowNum, COL_SESSION.TELEGRAM_STATUS + 1).setValue(outcome.nextStatus);
      }
      cache.remove("sending_session_" + outcome.sessionID);
    });

    SpreadsheetApp.flush();
  } finally {
    updateLock.releaseLock();
  }
}

function formatAttendanceReportMessage_(opts) {
  const lines = [opts.title, ""];
  lines.push("Teacher: " + opts.teacherName);

  if (opts.sessionId) {
    lines.push("Session: " + opts.sessionId);
  }
  if (opts.dateText) {
    lines.push("Date: " + opts.dateText);
  }
  if (opts.startText) {
    lines.push("Start: " + opts.startText);
  }
  if (opts.endText) {
    lines.push("End: " + opts.endText);
  }

  lines.push("");
  lines.push("Total Students: " + opts.total);
  lines.push("Present: " + opts.present);
  lines.push("Absent: " + opts.absent);
  lines.push("Attendance: " + opts.percentage.toFixed(2) + "%");
  lines.push("");
  lines.push("✅ PRESENT STUDENTS");
  lines.push(formatNameList_(opts.presentNames));
  lines.push("");
  lines.push(opts.absentLabel);
  lines.push(formatNameList_(opts.absentNames));

  return lines.join("\n");
}

// Builds present and absent name lists from the active student roster.
function getSessionNameLists_(sessionID) {
  const activeStudents = getActiveStudents_();
  const attendanceRows = getSheet_(SHEET_ATTENDANCE).getDataRange().getValues();
  const presentUIDs = new Set();

  for (let i = 1; i < attendanceRows.length; i++) {
    if (
      String(attendanceRows[i][COL_ATTENDANCE.SESSION_ID]) === String(sessionID) &&
      String(attendanceRows[i][COL_ATTENDANCE.STATUS]).toUpperCase() === "PRESENT"
    ) {
      presentUIDs.add(normalizeUID_(attendanceRows[i][COL_ATTENDANCE.UID]));
    }
  }

  const presentNames = [];
  const absentNames = [];

  activeStudents.forEach(row => {
    const uid = normalizeUID_(row[COL_STUDENT.UID]);
    const name = String(row[COL_STUDENT.NAME] || "Unnamed student");
    if (presentUIDs.has(uid)) presentNames.push(name);
    else absentNames.push(name);
  });

  return {
    total: activeStudents.length,
    presentNames: presentNames,
    absentNames: absentNames
  };
}

function formatNameList_(names) {
  return names.length
    ? names.map((name, index) => (index + 1) + ". " + name).join("\n")
    : "None";
}

// Telegram webhook handler: supports /start and /currentpresent.
function handleTelegramUpdate_(update) {
  const message = update.message || update.edited_message;
  if (!message || !message.chat) return;

  const chatId = String(message.chat.id);
  const text = String(message.text || "").trim();
  const command = (text.split(/\s+/)[0] || "")
    .split("@")[0].toLowerCase();

  const teacher = findTeacherByChatId_(chatId);
  if (!teacher) {
    sendTelegram_(chatId, "This Telegram chat is not registered as an active teacher.");
    return;
  }

  if (command === "/start") {
    sendTelegram_(chatId, "RFID Attendance Bot connected. Use /currentpresent to view live attendance.");
    return;
  }

  if (command === "/currentpresent") {
    let activeSession = null;
    let lists = null;

    // Close expired sessions under LockService so sheet writes never race.
    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      closeExpiredSessionsNoReport_();
      const sessions = getSheet_(SHEET_SESSIONS).getDataRange().getValues();
      const active = findActiveSessionRow_(sessions, teacher.uid);
      if (active) {
        activeSession = active.row;
        lists = getSessionNameLists_(String(activeSession[COL_SESSION.SESSION_ID]));
      }
      SpreadsheetApp.flush();
    } finally {
      lock.releaseLock();
    }

    if (!activeSession || !lists) {
      sendTelegram_(chatId, "You have no active attendance session right now.");
      return;
    }

    const present = lists.presentNames.length;
    const absent = lists.absentNames.length;
    const percentage = lists.total > 0 ? (present / lists.total) * 100 : 0;

    const reply = formatAttendanceReportMessage_({
      title: "📊 CURRENT ATTENDANCE",
      teacherName: String(activeSession[COL_SESSION.TEACHER_NAME]),
      sessionId: String(activeSession[COL_SESSION.SESSION_ID]),
      total: lists.total,
      present: present,
      absent: absent,
      percentage: percentage,
      presentNames: lists.presentNames,
      absentNames: lists.absentNames,
      absentLabel: "❌ NOT YET PRESENT"
    });

    sendTelegram_(chatId, reply);
    return;
  }

  sendTelegram_(chatId, "Unknown command. Use /currentpresent.");
}

function findTeacherByChatId_(chatId) {
  const rows = getSheet_(SHEET_TEACHERS).getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (
      String(rows[i][COL_TEACHER.CHAT_ID] || "").trim() === String(chatId).trim() &&
      isActive_(rows[i][COL_TEACHER.ACTIVE])
    ) {
      return {
        name: String(rows[i][COL_TEACHER.NAME] || "Teacher"),
        uid: normalizeUID_(rows[i][COL_TEACHER.UID]),
        chatId: String(rows[i][COL_TEACHER.CHAT_ID])
      };
    }
  }
  return null;
}

// Run once after deploying the updated web app to connect Telegram commands.
function setTelegramWebhook() {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty("TELEGRAM_BOT_TOKEN");
  const webhookUrl = props.getProperty("TELEGRAM_WEBHOOK_URL");
  const webhookSecret = props.getProperty("TELEGRAM_WEBHOOK_SECRET");

  if (!token) {
    throw new Error("TELEGRAM_BOT_TOKEN is missing in Script Properties.");
  }
  if (!webhookUrl || !/^https:\/\//i.test(webhookUrl)) {
    throw new Error("Set TELEGRAM_WEBHOOK_URL to your deployed Cloudflare Worker URL.");
  }
  if (!webhookSecret || !/^[A-Za-z0-9_-]{1,256}$/.test(webhookSecret)) {
    throw new Error("Set TELEGRAM_WEBHOOK_SECRET using 1-256 letters, numbers, _ or -.");
  }

  // Remove old queued updates from the Apps Script 302 webhook attempts.
  const webhookResponse = UrlFetchApp.fetch(
    "https://api.telegram.org/bot" + token + "/setWebhook",
    {
      method: "post",
      payload: {
        url: webhookUrl,
        secret_token: webhookSecret,
        drop_pending_updates: "true"
      },
      muteHttpExceptions: true
    }
  );
  Logger.log("setWebhook: " + webhookResponse.getContentText());

  const commandsResponse = UrlFetchApp.fetch(
    "https://api.telegram.org/bot" + token + "/setMyCommands",
    {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify({
        commands: [
          { command: "start", description: "Connect the attendance bot" },
          { command: "currentpresent", description: "Show live attendance and student names" }
        ]
      }),
      muteHttpExceptions: true
    }
  );
  Logger.log("setMyCommands: " + commandsResponse.getContentText());
}

function splitTelegramMessage_(text, maxChars) {
  const limit = maxChars || TELEGRAM_MAX_MESSAGE_CHARS;
  const source = String(text || "");

  if (source.length <= limit) {
    return [source];
  }

  const chunks = [];
  let remaining = source;

  while (remaining.length > limit) {
    let splitIndex = remaining.lastIndexOf("\n", limit);
    if (splitIndex <= 0) {
      splitIndex = limit;
    }
    chunks.push(remaining.slice(0, splitIndex));
    remaining = remaining.slice(splitIndex).replace(/^\n+/, "");
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}

function sendTelegram_(chatId, message) {
  const token =
    PropertiesService.getScriptProperties()
      .getProperty("TELEGRAM_BOT_TOKEN");

  if (!token) {
    throw new Error("Telegram bot token is missing.");
  }

  const url = "https://api.telegram.org/bot" +
    token + "/sendMessage";

  const chunks = splitTelegramMessage_(message, TELEGRAM_MAX_MESSAGE_CHARS);

  for (let i = 0; i < chunks.length; i++) {
    const response = UrlFetchApp.fetch(url, {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify({
        chat_id: String(chatId),
        text: chunks[i]
      }),
      muteHttpExceptions: true
    });

    const code = response.getResponseCode();
    const raw = response.getContentText();
    let result = null;

    try {
      result = JSON.parse(raw);
    } catch {
      return {
        ok: false,
        permanent: false,
        error: "Non-JSON Telegram response (HTTP " + code + ")"
      };
    }

    if (code !== 200 || !result || result.ok !== true) {
      const permanent = code >= 400 && code < 500 && code !== 429;
      return {
        ok: false,
        permanent: permanent,
        error: (result && result.description) || ("HTTP " + code)
      };
    }

    if (i < chunks.length - 1) {
      Utilities.sleep(150);
    }
  }

  return { ok: true, permanent: false, error: null };
}

function findStudent_(uid) {
  const rows = getSheet_(SHEET_STUDENTS)
    .getDataRange().getValues();

  for (let i = 1; i < rows.length; i++) {
    if (
      normalizeUID_(rows[i][COL_STUDENT.UID]) === uid &&
      isActive_(rows[i][COL_STUDENT.ACTIVE])
    ) {
      return {
        name: String(rows[i][COL_STUDENT.NAME]),
        rollNo: String(rows[i][COL_STUDENT.PRN])
      };
    }
  }

  return null;
}

function findTeacher_(uid, includeInactive) {
  const rows = getSheet_(SHEET_TEACHERS)
    .getDataRange().getValues();

  for (let i = 1; i < rows.length; i++) {
    if (
      normalizeUID_(rows[i][COL_TEACHER.UID]) === uid &&
      (includeInactive || isActive_(rows[i][COL_TEACHER.ACTIVE]))
    ) {
      return {
        name: String(rows[i][COL_TEACHER.NAME]),
        chatId: String(rows[i][COL_TEACHER.CHAT_ID] || "")
      };
    }
  }

  return null;
}

function getActiveStudents_() {
  const rows = getSheet_(SHEET_STUDENTS)
    .getDataRange().getValues();

  return rows.slice(1).filter(row => isActive_(row[COL_STUDENT.ACTIVE]));
}

function countPresent_(sessionID) {
  const rows = getSheet_(SHEET_ATTENDANCE)
    .getDataRange().getValues();

  const unique = new Set();

  for (let i = 1; i < rows.length; i++) {
    if (
      String(rows[i][COL_ATTENDANCE.SESSION_ID]) === String(sessionID) &&
      String(rows[i][COL_ATTENDANCE.STATUS]).toUpperCase() === "PRESENT"
    ) {
      unique.add(normalizeUID_(rows[i][COL_ATTENDANCE.UID]));
    }
  }

  return unique.size;
}

function safeEqual_(a, b) {
  if (typeof a !== "string" || typeof b !== "string") {
    return false;
  }

  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;

  for (let i = 0; i < maxLen; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }

  return diff === 0;
}

function isActive_(value) {
  return value === true ||
    String(value).trim().toUpperCase() === "TRUE" ||
    String(value).trim() === "1";
}

function normalizeUID_(uid) {
  return String(uid || "")
    .replace(/[^0-9a-fA-F]/g, "")
    .toLowerCase();
}

function formatDate_(date) {
  if (!(date instanceof Date)) {
    return "";
  }

  return Utilities.formatDate(
    date,
    "Asia/Kolkata",
    "dd-MM-yyyy HH:mm:ss"
  );
}

function getSheet_(name) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet()
    .getSheetByName(name);

  if (!sheet) {
    throw new Error("Missing sheet: " + name);
  }

  return sheet;
}

function jsonResponse_(data) {
  return ContentService
    .createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}

function checkTelegramWebhook() {
  const token = PropertiesService.getScriptProperties()
    .getProperty("TELEGRAM_BOT_TOKEN");

  const response = UrlFetchApp.fetch(
    "https://api.telegram.org/bot" + token + "/getWebhookInfo"
  );

  Logger.log(response.getContentText());
}
