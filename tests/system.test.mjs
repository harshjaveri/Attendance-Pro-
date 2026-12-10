import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

import worker from "../Cloudflare_Worker/cloudflare_worker.js";

function createGasHarness({
  initialProperties = {},
  initialSheets = {},
  fetchHandler = null
} = {}) {
  const properties = { ...initialProperties };
  const cacheMap = new Map();
  const sheets = new Map();
  const triggers = [];
  const logs = [];
  const sentTelegrams = [];

  function makeSheet(name, rows = []) {
    const data = rows.map(r => [...r]);
    let frozenRows = 0;
    const formats = {};

    return {
      _name: name,
      _data: data,
      _formats: formats,
      getFrozenRows: () => frozenRows,
      setFrozenRows: n => {
        frozenRows = n;
      },
      getLastRow: () => data.length,
      getMaxRows: () => Math.max(data.length, 100),
      insertRowsAfter: () => {},
      appendRow: row => {
        data.push([...row]);
      },
      getDataRange: () => ({
        getValues: () => data.map(r => [...r])
      }),
      getRange: (row, col, numRows = 1, numCols = 1) => ({
        getValues: () => {
          const out = [];
          for (let r = 0; r < numRows; r++) {
            const rowArr = [];
            const srcRow = data[row - 1 + r] || [];
            for (let c = 0; c < numCols; c++) {
              rowArr.push(srcRow[col - 1 + c] ?? "");
            }
            out.push(rowArr);
          }
          return out;
        },
        setValue: val => {
          while (data.length < row) data.push([]);
          while (data[row - 1].length < col) data[row - 1].push("");
          data[row - 1][col - 1] = val;
        },
        setValues: values => {
          for (let r = 0; r < values.length; r++) {
            while (data.length < row + r) data.push([]);
            for (let c = 0; c < values[r].length; c++) {
              while (data[row - 1 + r].length < col + c) {
                data[row - 1 + r].push("");
              }
              data[row - 1 + r][col - 1 + c] = values[r][c];
            }
          }
        },
        setNumberFormat: fmt => {
          formats[`${row}:${col}:${numRows}:${numCols}`] = fmt;
        }
      })
    };
  }

  for (const [name, rows] of Object.entries(initialSheets)) {
    sheets.set(name, makeSheet(name, rows));
  }

  const spreadsheet = {
    _timezone: "UTC",
    getSheetByName: name => sheets.get(name) || null,
    insertSheet: name => {
      const s = makeSheet(name, []);
      sheets.set(name, s);
      return s;
    },
    setSpreadsheetTimeZone: tz => {
      spreadsheet._timezone = tz;
    }
  };

  let lockHeld = false;
  let uuidSeq = 1;

  const sandbox = {
    console: {
      log: (...a) => logs.push(a.join(" ")),
      error: (...a) => logs.push("ERROR: " + a.join(" "))
    },
    Logger: {
      log: msg => logs.push(String(msg))
    },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => spreadsheet,
      flush: () => {}
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: k => (k in properties ? properties[k] : null)
      })
    },
    CacheService: {
      getScriptCache: () => ({
        get: k => {
          const entry = cacheMap.get(k);
          if (!entry) return null;
          if (Date.now() > entry.expiresAt) {
            cacheMap.delete(k);
            return null;
          }
          return entry.value;
        },
        put: (k, v, ttl = 600) => {
          cacheMap.set(k, {
            value: String(v),
            expiresAt: Date.now() + ttl * 1000
          });
        },
        remove: k => {
          cacheMap.delete(k);
        }
      })
    },
    LockService: {
      getScriptLock: () => ({
        waitLock: () => {
          if (lockHeld) {
            throw new Error("Simulated lock contention");
          }
          lockHeld = true;
        },
        releaseLock: () => {
          lockHeld = false;
        }
      })
    },
    ScriptApp: {
      getProjectTriggers: () => [...triggers],
      newTrigger: fnName => ({
        timeBased: () => ({
          everyMinutes: mins => ({
            create: () => {
              triggers.push({
                getHandlerFunction: () => fnName,
                everyMinutes: mins
              });
            }
          })
        })
      })
    },
    Utilities: {
      getUuid: () => {
        const hex = (uuidSeq++).toString(16).padStart(8, "0");
        return `${hex}-0000-4000-8000-000000000000`;
      },
      formatDate: (date, _tz, _fmt) => {
        const iso = date.toISOString();
        return iso.slice(0, 10) + " " + iso.slice(11, 19);
      },
      sleep: () => {}
    },
    ContentService: {
      MimeType: { JSON: "application/json" },
      createTextOutput: text => {
        const output = {
          _text: text,
          _mime: "text/plain",
          setMimeType(mime) {
            output._mime = mime;
            return output;
          },
          getContent: () => output._text
        };
        return output;
      }
    },
    UrlFetchApp: {
      fetch: (url, opts = {}) => {
        if (fetchHandler) {
          return fetchHandler(url, opts, sentTelegrams);
        }
        const payload = opts.payload ? JSON.parse(opts.payload) : {};
        sentTelegrams.push({ url, payload });
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({ ok: true, result: { message_id: sentTelegrams.length } })
        };
      }
    }
  };

  const codePath = path.join(rootDir, "Google_Apps_Script", "Code.gs");
  const source = fs.readFileSync(codePath, "utf8");
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "Code.gs" });

  function postJson(obj) {
    const out = sandbox.doPost({
      postData: { contents: JSON.stringify(obj) }
    });
    return JSON.parse(out.getContent());
  }

  return {
    sandbox,
    spreadsheet,
    sheets,
    cacheMap,
    triggers,
    logs,
    sentTelegrams,
    postJson
  };
}

// ---------------- CLOUDFLARE WORKER TESTS ----------------

test("Worker GET health check returns 200 ready message", async () => {
  const req = new Request("https://example.workers.dev/", { method: "GET" });
  const res = await worker.fetch(req, {}, { waitUntil: () => {} });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "Telegram webhook is ready.");
});

test("Worker rejects missing or mismatched Telegram secret token with 401", async () => {
  const env = {
    TELEGRAM_WEBHOOK_SECRET: "super-secret-token-value-12345",
    APPS_SCRIPT_URL: "https://script.google.com/macros/s/abc/exec"
  };

  const noHeaderReq = new Request("https://example.workers.dev/", {
    method: "POST",
    body: JSON.stringify({ update_id: 1, message: { chat: { id: 1 }, text: "/start" } })
  });
  const res1 = await worker.fetch(noHeaderReq, env, { waitUntil: () => {} });
  assert.equal(res1.status, 401);

  const wrongHeaderReq = new Request("https://example.workers.dev/", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": "wrong-secret" },
    body: JSON.stringify({ update_id: 1 })
  });
  const res2 = await worker.fetch(wrongHeaderReq, env, { waitUntil: () => {} });
  assert.equal(res2.status, 401);
});

test("Worker rejects malformed JSON with 400 and wraps valid updates with bridgeSecret", async () => {
  const env = {
    TELEGRAM_WEBHOOK_SECRET: "super-secret-token-value-12345",
    APPS_SCRIPT_URL: "https://script.google.com/macros/s/abc/exec"
  };

  const badReq = new Request("https://example.workers.dev/", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": env.TELEGRAM_WEBHOOK_SECRET },
    body: "{not-json"
  });
  const badRes = await worker.fetch(badReq, env, { waitUntil: () => {} });
  assert.equal(badRes.status, 400);

  const bgPromises = [];
  const fetchedCalls = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url, init) => {
    fetchedCalls.push({ url, init });
    if (url === env.APPS_SCRIPT_URL) {
      return new Response("", {
        status: 302,
        headers: { Location: "https://script.googleusercontent.com/macros/echo?user=1" }
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  try {
    const update = {
      update_id: 42,
      message: { chat: { id: 999 }, text: "/currentpresent" }
    };
    const goodReq = new Request("https://example.workers.dev/", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": env.TELEGRAM_WEBHOOK_SECRET },
      body: JSON.stringify(update)
    });

    const goodRes = await worker.fetch(goodReq, env, {
      waitUntil: p => bgPromises.push(p)
    });

    assert.equal(goodRes.status, 200);
    assert.equal(await goodRes.text(), "OK");

    await Promise.all(bgPromises);

    assert.equal(fetchedCalls.length, 2);
    assert.equal(fetchedCalls[0].url, env.APPS_SCRIPT_URL);
    const forwarded = JSON.parse(fetchedCalls[0].init.body);
    assert.equal(forwarded.bridgeSecret, env.TELEGRAM_WEBHOOK_SECRET);
    assert.deepEqual(forwarded.telegramUpdate, update);
    assert.equal(
      fetchedCalls[1].url,
      "https://script.googleusercontent.com/macros/echo?user=1"
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------- GOOGLE APPS SCRIPT TESTS ----------------

test("GAS setup() creates sheets, Plain Text formats, and avoids duplicate triggers", () => {
  const gas = createGasHarness({
    initialProperties: { SCRIPT_SECRET: "rfid-secret" }
  });

  const msg = gas.sandbox.setup();
  assert.equal(msg, "Setup completed successfully.");
  assert.equal(gas.triggers.length, 1);

  // Calling setup() a second time must not duplicate triggers
  gas.sandbox.setup();
  assert.equal(gas.triggers.length, 1);

  const studentsSheet = gas.sheets.get("Students");
  assert.equal(studentsSheet._formats["2:1:99:1"], "@");
  assert.equal(studentsSheet._formats["2:3:99:1"], "@");
});

test("GAS rejects direct unauthenticated Telegram payloads and invalid secrets", () => {
  const gas = createGasHarness({
    initialProperties: {
      SCRIPT_SECRET: "rfid-secret",
      TELEGRAM_WEBHOOK_SECRET: "tg-secret",
      TELEGRAM_BOT_TOKEN: "123:bot"
    }
  });
  gas.sandbox.setup();

  // Direct bypass attempt without bridgeSecret wrapper
  const bypassRes = gas.postJson({
    update_id: 777,
    message: { chat: { id: "111" }, text: "/currentpresent" }
  });
  assert.equal(bypassRes.ok, false);
  assert.match(bypassRes.message, /Unauthorized Telegram webhook/i);
  assert.equal(gas.sentTelegrams.length, 0);

  // Wrong bridgeSecret
  const badBridgeRes = gas.postJson({
    bridgeSecret: "wrong-secret",
    telegramUpdate: {
      update_id: 778,
      message: { chat: { id: "111" }, text: "/start" }
    }
  });
  assert.equal(badBridgeRes.ok, false);
  assert.match(badBridgeRes.message, /Unauthorized Telegram webhook/i);

  // Wrong hardware SCRIPT_SECRET
  const badRfidRes = gas.postJson({
    secret: "wrong",
    action: "tap",
    uid: "11223344"
  });
  assert.equal(badRfidRes.ok, false);
  assert.match(badRfidRes.message, /Unauthorized request/i);
});

test("GAS supports multi-teacher tap resolution, ownership protection, leading-zero UIDs, and duplicate rejection", () => {
  const gas = createGasHarness({
    initialProperties: {
      SCRIPT_SECRET: "rfid-secret",
      TELEGRAM_WEBHOOK_SECRET: "tg-secret",
      TELEGRAM_BOT_TOKEN: "123:bot"
    }
  });
  gas.sandbox.setup();

  // Register 2 teachers and 2 students (including a leading-zero UID)
  const teachers = gas.sheets.get("Teachers");
  teachers.appendRow(["aa11bb22", "Prof. Alice", "1001", true]);
  teachers.appendRow(["cc33dd44", "Prof. Bob", "2002", true]);

  const students = gas.sheets.get("Students");
  students.appendRow(["001234ab", "Student Zero", "PRN001", true]);
  students.appendRow(["deadbeef", "Student Two", "PRN002", "TRUE"]);

  // Teacher A starts session via unified "tap" action
  const startRes = gas.postJson({
    secret: "rfid-secret",
    action: "tap",
    uid: "AA 11 BB 22"
  });
  assert.equal(startRes.ok, true);
  assert.equal(startRes.role, "teacher");
  assert.equal(startRes.sessionEnded, false);

  // Teacher B cannot hijack or close Teacher A's active session
  const hijackRes = gas.postJson({
    secret: "rfid-secret",
    action: "tap",
    uid: "cc33dd44"
  });
  assert.equal(hijackRes.ok, false);
  assert.match(hijackRes.message, /Prof\. Alice/);

  // Student with leading-zero UID scans in
  const scanRes1 = gas.postJson({
    secret: "rfid-secret",
    action: "tap",
    uid: "001234ab"
  });
  assert.equal(scanRes1.ok, true);
  assert.equal(scanRes1.role, "student");
  assert.equal(scanRes1.student, "Student Zero");
  assert.equal(scanRes1.present, 1);

  // Duplicate scan is rejected
  const dupRes = gas.postJson({
    secret: "rfid-secret",
    action: "tap",
    uid: "001234ab"
  });
  assert.equal(dupRes.ok, false);
  assert.match(dupRes.message, /already recorded/i);

  // Teacher B querying /currentpresent sees no active session of their own
  const bobCmd = gas.postJson({
    bridgeSecret: "tg-secret",
    telegramUpdate: {
      update_id: 101,
      message: { chat: { id: "2002" }, text: "/currentpresent" }
    }
  });
  assert.equal(bobCmd.ok, true);
  assert.match(gas.sentTelegrams.at(-1).payload.text, /no active attendance session/i);

  // Teacher A querying /currentpresent receives live report
  const aliceCmd = gas.postJson({
    bridgeSecret: "tg-secret",
    telegramUpdate: {
      update_id: 102,
      message: { chat: { id: "1001" }, text: "/currentpresent" }
    }
  });
  assert.equal(aliceCmd.ok, true);
  const liveText = gas.sentTelegrams.at(-1).payload.text;
  assert.match(liveText, /Student Zero/);
  assert.match(liveText, /Student Two/);

  // Duplicate Telegram update_id is deduplicated
  const dupCmd = gas.postJson({
    bridgeSecret: "tg-secret",
    telegramUpdate: {
      update_id: 102,
      message: { chat: { id: "1001" }, text: "/currentpresent" }
    }
  });
  assert.equal(dupCmd.duplicate, true);

  // Teacher A concludes session -> triggers report once -> Telegram Status becomes SENT
  const endRes = gas.postJson({
    secret: "rfid-secret",
    action: "tap",
    uid: "aa11bb22"
  });
  assert.equal(endRes.ok, true);
  assert.equal(endRes.sessionEnded, true);

  const sessions = gas.sheets.get("Sessions").getDataRange().getValues();
  assert.equal(sessions[1][9], "CLOSED");
  assert.equal(sessions[1][10], "SENT");
  assert.equal(sessions[1][5], 1);
  assert.equal(sessions[1][6], 1);
  assert.equal(sessions[1][7], 2);

  // Running processExpiredSessions again must NOT send a duplicate final report
  const countBefore = gas.sentTelegrams.length;
  gas.sandbox.processExpiredSessions();
  assert.equal(gas.sentTelegrams.length, countBefore);
});

test("GAS chunks Telegram reports exceeding 4000 characters and handles permanent failures cleanly", () => {
  const gas = createGasHarness({
    initialProperties: {
      SCRIPT_SECRET: "rfid-secret",
      TELEGRAM_WEBHOOK_SECRET: "tg-secret",
      TELEGRAM_BOT_TOKEN: "123:bot"
    }
  });
  gas.sandbox.setup();

  gas.sheets.get("Teachers").appendRow(["aa11bb22", "Prof. Scale", "3003", true]);
  const students = gas.sheets.get("Students");
  for (let i = 1; i <= 250; i++) {
    const uid = i.toString(16).padStart(8, "0");
    students.appendRow([uid, `Student Long Full Name Number ${i}`, `PRN${i}`, true]);
  }

  gas.postJson({ secret: "rfid-secret", action: "tap", uid: "aa11bb22" });
  const endRes = gas.postJson({ secret: "rfid-secret", action: "tap", uid: "aa11bb22" });
  assert.equal(endRes.ok, true);

  // Report for 250 students (>8000 chars) should have been split into >= 2 chunks, each <= 4000 chars
  assert.ok(gas.sentTelegrams.length >= 2, `Expected >=2 chunks, got ${gas.sentTelegrams.length}`);
  for (const msg of gas.sentTelegrams) {
    assert.ok(msg.payload.text.length <= 4000, `Chunk exceeded 4000 chars: ${msg.payload.text.length}`);
  }
  assert.equal(gas.sheets.get("Sessions").getDataRange().getValues()[1][10], "SENT");
});

test("GAS transitions permanent Telegram 4xx rejections to FAILED and avoids infinite retry loop", () => {
  const gas = createGasHarness({
    initialProperties: {
      SCRIPT_SECRET: "rfid-secret",
      TELEGRAM_WEBHOOK_SECRET: "tg-secret",
      TELEGRAM_BOT_TOKEN: "123:bot"
    },
    fetchHandler: () => ({
      getResponseCode: () => 403,
      getContentText: () => JSON.stringify({ ok: false, description: "Forbidden: bot was blocked by the user" })
    })
  });
  gas.sandbox.setup();
  gas.sheets.get("Teachers").appendRow(["aa11bb22", "Prof. Blocked", "4004", true]);
  gas.sheets.get("Students").appendRow(["01020304", "Student One", "PRN1", true]);

  gas.postJson({ secret: "rfid-secret", action: "tap", uid: "aa11bb22" });
  gas.postJson({ secret: "rfid-secret", action: "tap", uid: "aa11bb22" });

  assert.equal(gas.sheets.get("Sessions").getDataRange().getValues()[1][10], "FAILED");
});

test("GAS processTelegramReports_ skips rows already claimed as SENDING", () => {
  const gas = createGasHarness({
    initialProperties: {
      SCRIPT_SECRET: "rfid-secret",
      TELEGRAM_WEBHOOK_SECRET: "tg-secret",
      TELEGRAM_BOT_TOKEN: "123:bot"
    }
  });
  gas.sandbox.setup();
  gas.sheets.get("Teachers").appendRow(["aa11bb22", "Prof. Race", "5005", true]);

  // Simulate another execution currently holding SENDING claim on SES-CLAIM01
  gas.sheets.get("Sessions").appendRow([
    "SES-CLAIM01", "aa11bb22", "Prof. Race",
    new Date(), new Date(), 0, 0, 0, 0, "CLOSED", "SENDING"
  ]);
  gas.cacheMap.set("sending_session_SES-CLAIM01", {
    value: "1",
    expiresAt: Date.now() + 60000
  });

  gas.sandbox.processTelegramReports_();
  assert.equal(gas.sentTelegrams.length, 0);

  // Once claim expires (crash recovery), processTelegramReports_ recovers & sends it
  gas.cacheMap.delete("sending_session_SES-CLAIM01");
  gas.sandbox.processTelegramReports_();
  assert.equal(gas.sentTelegrams.length, 1);
  assert.equal(gas.sheets.get("Sessions").getDataRange().getValues()[1][10], "SENT");
});

test("GAS preserves backward compatibility with legacy start and scan actions", () => {
  const gas = createGasHarness({
    initialProperties: {
      SCRIPT_SECRET: "rfid-secret",
      TELEGRAM_WEBHOOK_SECRET: "tg-secret",
      TELEGRAM_BOT_TOKEN: "123:bot"
    }
  });
  gas.sandbox.setup();
  gas.sheets.get("Teachers").appendRow(["aa11bb22", "Prof. Legacy", "6006", true]);
  gas.sheets.get("Students").appendRow(["11223344", "Legacy Student", "PRN99", true]);

  const startRes = gas.postJson({ secret: "rfid-secret", action: "start", uid: "aa11bb22" });
  assert.equal(startRes.ok, true);
  assert.equal(startRes.sessionEnded, false);

  const scanRes = gas.postJson({ secret: "rfid-secret", action: "scan", uid: "11223344" });
  assert.equal(scanRes.ok, true);
  assert.equal(scanRes.student, "Legacy Student");

  const endRes = gas.postJson({ secret: "rfid-secret", action: "start", uid: "aa11bb22" });
  assert.equal(endRes.ok, true);
  assert.equal(endRes.sessionEnded, true);
});

