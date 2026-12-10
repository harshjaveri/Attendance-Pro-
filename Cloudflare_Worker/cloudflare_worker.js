const MAX_BODY_BYTES = 1024 * 1024; // 1 MB guard for Telegram webhook updates
const EXPECTED_REDIRECT_PREFIXES = [
  "https://script.googleusercontent.com/",
  "https://script.google.com/"
];

async function timingSafeEqualStrings(a, b) {
  if (typeof a !== "string" || typeof b !== "string") {
    return false;
  }

  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b))
  ]);

  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(hashA, hashB);
  }

  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < viewA.length; i++) {
    diff |= viewA[i] ^ viewB[i];
  }
  return diff === 0;
}

async function inspectAppsScriptJson(response) {
  const text = await response.text();
  try {
    const parsed = JSON.parse(text);
    if (parsed && parsed.ok === false) {
      console.error(
        "Apps Script returned application error:",
        parsed.message || text.slice(0, 500)
      );
      return false;
    }
    return true;
  } catch {
    if (response.status !== 200) {
      console.error(
        "Apps Script returned non-JSON error:",
        response.status,
        text.slice(0, 500)
      );
      return false;
    }
    return true;
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method !== "POST") {
      return new Response("Telegram webhook is ready.", {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" }
      });
    }

    const suppliedSecret = request.headers.get(
      "X-Telegram-Bot-Api-Secret-Token"
    );

    if (
      !env.TELEGRAM_WEBHOOK_SECRET ||
      !suppliedSecret ||
      !(await timingSafeEqualStrings(suppliedSecret, env.TELEGRAM_WEBHOOK_SECRET))
    ) {
      return new Response("Unauthorized", { status: 401 });
    }

    if (!env.APPS_SCRIPT_URL) {
      console.error("Missing APPS_SCRIPT_URL Worker variable.");
      return new Response("Worker is not configured.", { status: 500 });
    }

    const contentLengthHeader = request.headers.get("Content-Length");
    if (contentLengthHeader && Number(contentLengthHeader) > MAX_BODY_BYTES) {
      return new Response("Payload too large.", { status: 413 });
    }

    const body = await request.text();
    if (!body) {
      return new Response("Empty request body.", { status: 400 });
    }

    const bodyBytes = new TextEncoder().encode(body).byteLength;
    if (bodyBytes > MAX_BODY_BYTES) {
      return new Response("Payload too large.", { status: 413 });
    }

    let telegramUpdate;
    try {
      telegramUpdate = JSON.parse(body);
    } catch {
      return new Response("Invalid JSON payload.", { status: 400 });
    }

    if (
      !telegramUpdate ||
      typeof telegramUpdate !== "object" ||
      Array.isArray(telegramUpdate)
    ) {
      return new Response("Invalid Telegram update object.", { status: 400 });
    }

    // Wrap the verified Telegram update with a shared bridge secret so
    // Google Apps Script rejects direct unauthenticated requests to /exec.
    const bridgePayload = JSON.stringify({
      bridgeSecret: env.APPS_SCRIPT_BRIDGE_SECRET || env.TELEGRAM_WEBHOOK_SECRET,
      telegramUpdate
    });

    // Telegram receives HTTP 200 immediately. The Apps Script call continues
    // in the background so Google's ContentService 302 does not trigger
    // Telegram retries and duplicate messages.
    ctx.waitUntil((async () => {
      try {
        const upstream = await fetch(env.APPS_SCRIPT_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          body: bridgePayload,
          redirect: "manual"
        });

        if (upstream.status === 302) {
          const location = upstream.headers.get("Location") || "";
          if (EXPECTED_REDIRECT_PREFIXES.some(prefix => location.startsWith(prefix))) {
            const redirected = await fetch(location, { method: "GET" });
            const ok = await inspectAppsScriptJson(redirected);
            if (!ok) {
              return;
            }
          }
          console.log(
            "Apps Script accepted webhook request; response status:",
            upstream.status
          );
          return;
        }

        if (upstream.status === 200) {
          await inspectAppsScriptJson(upstream);
          console.log("Apps Script accepted webhook request; response status: 200");
          return;
        }

        const responseText = await upstream.text();
        console.error(
          "Apps Script unexpected response:",
          upstream.status,
          responseText.slice(0, 1000)
        );
      } catch (error) {
        console.error("Forwarding to Apps Script failed:", String(error));
      }
    })());

    return new Response("OK", {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" }
    });
  }
};
