var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/events.ts
var CACHE_SECONDS = 300;
var MAX_ICS_BYTES = 2e6;
var RECURRENCE_LIMIT = 200;
function corsHeaders() {
  return new Headers({
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": `public, max-age=${CACHE_SECONDS}`,
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff"
  });
}
__name(corsHeaders, "corsHeaders");
function googleIcsUrl(calendarId) {
  return `https://calendar.google.com/calendar/ical/${encodeURIComponent(calendarId)}/public/basic.ics`;
}
__name(googleIcsUrl, "googleIcsUrl");
function unfold(text) {
  return text.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "").split("\n");
}
__name(unfold, "unfold");
function unescapeText(value) {
  return value.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
}
__name(unescapeText, "unescapeText");
function parseLine(line) {
  const colon = line.indexOf(":");
  if (colon < 0) {
    return null;
  }
  const [name, ...rawParams] = line.slice(0, colon).split(";");
  const params = {};
  for (const p of rawParams) {
    const eq = p.indexOf("=");
    if (eq > 0) {
      params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
    }
  }
  return { name: name.toUpperCase(), prop: { params, value: line.slice(colon + 1) } };
}
__name(parseLine, "parseLine");
function parseIcs(text) {
  const events = [];
  let current = null;
  let depth = 0;
  for (const line of unfold(text)) {
    if (line === "BEGIN:VEVENT") {
      current = {};
      depth = 0;
      continue;
    }
    if (current === null) {
      continue;
    }
    if (line.startsWith("BEGIN:")) {
      depth++;
      continue;
    }
    if (line.startsWith("END:") && depth > 0) {
      depth--;
      continue;
    }
    if (line === "END:VEVENT") {
      events.push(current);
      current = null;
      continue;
    }
    if (depth > 0) {
      continue;
    }
    const parsed = parseLine(line);
    if (parsed !== null) {
      (current[parsed.name] ??= []).push(parsed.prop);
    }
  }
  return events;
}
__name(parseIcs, "parseIcs");
function zoneOffset(utcMs, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).formatToParts(new Date(utcMs));
  const get = /* @__PURE__ */ __name((t) => Number(parts.find((p) => p.type === t)?.value), "get");
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - utcMs;
}
__name(zoneOffset, "zoneOffset");
function parseTime(prop, defaultZone) {
  if (prop === void 0) {
    return null;
  }
  const v = prop.value.trim();
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (date !== null || prop.params.VALUE === "DATE") {
    const m2 = date ?? /^(\d{4})(\d{2})(\d{2})/.exec(v);
    if (m2 === null) {
      return null;
    }
    return { ms: Date.UTC(+m2[1], +m2[2] - 1, +m2[3]), allDay: true };
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  if (m === null) {
    return null;
  }
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  if (m[7] === "Z") {
    return { ms: wall, allDay: false };
  }
  const zone = prop.params.TZID ?? defaultZone;
  try {
    let utc = wall - zoneOffset(wall, zone);
    utc = wall - zoneOffset(utc, zone);
    return { ms: utc, allDay: false };
  } catch {
    return { ms: wall, allDay: false };
  }
}
__name(parseTime, "parseTime");
function icsUtc(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}
__name(icsUtc, "icsUtc");
function isoDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}
__name(isoDate, "isoDate");
function occurrences(startMs, rrule, windowEnd) {
  if (rrule === void 0) {
    return [startMs];
  }
  const rule = {};
  for (const part of rrule.split(";")) {
    const [k, v] = part.split("=");
    rule[k.toUpperCase()] = v;
  }
  const interval = Math.max(1, Number(rule.INTERVAL ?? "1"));
  const count = rule.COUNT !== void 0 ? Number(rule.COUNT) : Infinity;
  const untilProp = rule.UNTIL !== void 0 ? parseTime({ params: {}, value: rule.UNTIL }, "UTC") : null;
  const until = untilProp?.ms ?? windowEnd;
  const out = [];
  const base = new Date(startMs);
  for (let i = 0; out.length < Math.min(count, RECURRENCE_LIMIT); i++) {
    const d = new Date(base);
    switch (rule.FREQ) {
      case "DAILY":
        d.setUTCDate(base.getUTCDate() + i * interval);
        break;
      case "WEEKLY":
        d.setUTCDate(base.getUTCDate() + i * 7 * interval);
        break;
      case "MONTHLY":
        d.setUTCMonth(base.getUTCMonth() + i * interval);
        break;
      case "YEARLY":
        d.setUTCFullYear(base.getUTCFullYear() + i * interval);
        break;
      default:
        return [startMs];
    }
    if (d.getTime() > until || d.getTime() > windowEnd) {
      break;
    }
    out.push(d.getTime());
  }
  return out;
}
__name(occurrences, "occurrences");
function toEvents(ics, now = Date.now()) {
  const zone = /X-WR-TIMEZONE:(.+)/.exec(ics)?.[1]?.trim() ?? "Europe/Bucharest";
  const windowEnd = now + 2 * 365 * 24 * 3600 * 1e3;
  const raw = parseIcs(ics);
  const overridden = /* @__PURE__ */ new Set();
  for (const e of raw) {
    const rid = e["RECURRENCE-ID"]?.[0];
    const uid = e.UID?.[0]?.value;
    const t = parseTime(rid, zone);
    if (uid !== void 0 && t !== null) {
      overridden.add(`${uid}|${t.ms}`);
    }
  }
  const result = [];
  for (const e of raw) {
    if (e.STATUS?.[0]?.value === "CANCELLED") {
      continue;
    }
    const start = parseTime(e.DTSTART?.[0], zone);
    if (start === null) {
      continue;
    }
    const endParsed = parseTime(e.DTEND?.[0], zone);
    const duration = endParsed !== null ? endParsed.ms - start.ms : start.allDay ? 864e5 : 36e5;
    const uid = e.UID?.[0]?.value ?? crypto.randomUUID();
    const isOverride = e["RECURRENCE-ID"] !== void 0;
    const exdates = new Set(
      (e.EXDATE ?? []).flatMap(
        (p) => p.value.split(",").map((v) => parseTime({ params: p.params, value: v }, zone)?.ms)
      )
    );
    const starts = isOverride ? [start.ms] : occurrences(start.ms, e.RRULE?.[0]?.value, windowEnd);
    for (const s of starts) {
      if (!isOverride && (exdates.has(s) || e.RRULE !== void 0 && overridden.has(`${uid}|${s}`))) {
        continue;
      }
      const end = s + duration;
      result.push({
        id: starts.length > 1 ? `${uid}-${s}` : uid,
        title: unescapeText(e.SUMMARY?.[0]?.value ?? "Untitled event"),
        start: start.allDay ? isoDate(s) : new Date(s).toISOString(),
        end: start.allDay ? isoDate(end) : new Date(end).toISOString(),
        allDay: start.allDay,
        location: unescapeText(e.LOCATION?.[0]?.value ?? ""),
        description: unescapeText(e.DESCRIPTION?.[0]?.value ?? ""),
        start_utc: start.allDay ? isoDate(s).replace(/-/g, "") : icsUtc(s),
        end_utc: start.allDay ? isoDate(end).replace(/-/g, "") : icsUtc(end)
      });
    }
  }
  return result.sort((a, b) => a.start.localeCompare(b.start));
}
__name(toEvents, "toEvents");
async function fetchIcs(calendarId) {
  const response = await fetch(googleIcsUrl(calendarId), {
    cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
    signal: AbortSignal.timeout(1e4)
  });
  if (!response.ok) {
    throw new Error(`Google Calendar returned ${response.status}`);
  }
  const text = await response.text();
  if (text.length > MAX_ICS_BYTES || !text.startsWith("BEGIN:VCALENDAR")) {
    throw new Error("Unexpected calendar response");
  }
  return text;
}
__name(fetchIcs, "fetchIcs");
async function handleEvents(request, env, path) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET", "Access-Control-Max-Age": "86400" }
    });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  try {
    const ics = await fetchIcs(env.GOOGLE_CALENDAR_ID);
    if (path === "/calendar.ics") {
      const headers = corsHeaders();
      headers.set("Content-Type", "text/calendar; charset=utf-8");
      return new Response(ics, { headers });
    }
    return new Response(JSON.stringify(toEvents(ics)), { headers: corsHeaders() });
  } catch (error) {
    console.error(
      JSON.stringify({ event: "events.fetch_failed", error: error instanceof Error ? error.message : "Unknown error" })
    );
    const headers = corsHeaders();
    headers.set("Cache-Control", "no-store");
    return new Response(JSON.stringify({ error: "Events are temporarily unavailable." }), { status: 502, headers });
  }
}
__name(handleEvents, "handleEvents");

// src/newsletter.ts
var POSTA_URL = "https://posta.th3mujd11.dev";
var POSTA_LIST_NAME = "HackTheArt Newsletter";
var MAX_BODY_BYTES = 2048;
var MAX_NAME_LENGTH = 100;
var MAX_EMAIL_LENGTH = 254;
var EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
var CONFIRM_TTL_MS = 48 * 3600 * 1e3;
var POSTA_TIMEOUT_MS = 1e4;
var RETRY_DELAY_MS = 750;
var MESSAGES = {
  checkInbox: "Almost there: check your inbox and click the link to confirm your subscription.",
  invalidEmail: "Please check your email address.",
  consent: "Consent is required to subscribe.",
  tooMany: "Too many attempts. Please wait a minute and try again.",
  later: "Newsletter signup is temporarily unavailable. Please try again later.",
  subscribed: "You are subscribed to the HackTheArt newsletter."
};
function log(event, fields = {}) {
  console.log(JSON.stringify({ event, ...fields }));
}
__name(log, "log");
function alertOwner(event, fields = {}) {
  console.error(JSON.stringify({ event, alert: true, ...fields }));
}
__name(alertOwner, "alertOwner");
function jsonResponse(body, status, origin) {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff"
  });
  if (origin !== void 0) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
  }
  return Response.json(body, { status, headers });
}
__name(jsonResponse, "jsonResponse");
function wantsHtml(request) {
  return request.headers.get("Accept")?.includes("text/html") ?? false;
}
__name(wantsHtml, "wantsHtml");
function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
__name(escapeHtml, "escapeHtml");
function b64url(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
__name(b64url, "b64url");
function fromB64url(text) {
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}
__name(fromB64url, "fromB64url");
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
__name(sleep, "sleep");
function normalizeInput(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value;
  const email = typeof record.email === "string" ? record.email.trim().toLowerCase() : "";
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const website = typeof record.website === "string" ? record.website.trim() : "";
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email) || name.length > MAX_NAME_LENGTH) {
    return null;
  }
  const consent = record.consent;
  return {
    email,
    name,
    website,
    consent: consent === true || consent === "true" || consent === "on" || consent === "yes"
  };
}
__name(normalizeInput, "normalizeInput");
async function readBody(request) {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return null;
  }
  const reader = request.body?.getReader();
  if (reader === void 0) {
    return "";
  }
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel("Request body is too large");
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
__name(readBody, "readBody");
async function readInput(request) {
  const type = request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
  if (type !== "application/json" && type !== "application/x-www-form-urlencoded") {
    return null;
  }
  const text = await readBody(request);
  if (text === null) {
    return null;
  }
  if (type === "application/json") {
    try {
      return normalizeInput(JSON.parse(text));
    } catch {
      return null;
    }
  }
  return normalizeInput(Object.fromEntries(new URLSearchParams(text)));
}
__name(readInput, "readInput");
async function hmacKey(secret) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify"
  ]);
}
__name(hmacKey, "hmacKey");
async function signToken(secret, email, name, now = Date.now()) {
  const payload = b64url(new TextEncoder().encode(JSON.stringify({ e: email, n: name, x: now + CONFIRM_TTL_MS })));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), new TextEncoder().encode(payload));
  return `${payload}.${b64url(new Uint8Array(sig))}`;
}
__name(signToken, "signToken");
async function verifyToken(secret, token, now = Date.now()) {
  const [payload, sig, extra] = token.split(".");
  if (!payload || !sig || extra !== void 0 || token.length > 2e3) {
    return null;
  }
  try {
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), fromB64url(sig), new TextEncoder().encode(payload));
    if (!ok) return null;
    const data = JSON.parse(new TextDecoder().decode(fromB64url(payload)));
    if (typeof data.e !== "string" || typeof data.n !== "string" || typeof data.x !== "number") return null;
    if (data.x < now) return "expired";
    const input = normalizeInput({ email: data.e, name: data.n, consent: true });
    return input === null ? null : { email: input.email, name: input.name };
  } catch {
    return null;
  }
}
__name(verifyToken, "verifyToken");
async function callPosta(env, path, body, requestId) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(`${POSTA_URL}${path}`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${env.POSTA_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body),
        redirect: "manual",
        // never forward the key to a redirect target
        signal: AbortSignal.timeout(POSTA_TIMEOUT_MS)
      });
      if (response.ok) return "ok";
      if (response.status === 400 || response.status === 422) {
        log("newsletter.posta_bad_request", { requestId, path, status: response.status });
        return "bad_request";
      }
      if (response.status === 401 || response.status === 403) {
        alertOwner("newsletter.posta_auth_failed", {
          requestId,
          path,
          status: response.status,
          hint: "POSTA_API_KEY is wrong, revoked or expired (expires 2027-03-05) or lacks permission for this call"
        });
        return "auth";
      }
      log("newsletter.posta_error", { requestId, path, status: response.status, attempt });
      if (response.status < 500 && response.status !== 429) return "unavailable";
    } catch (error) {
      log("newsletter.posta_network_error", {
        requestId,
        path,
        attempt,
        error: error instanceof Error ? error.name : "Unknown"
      });
    }
    if (attempt === 1) await sleep(RETRY_DELAY_MS);
  }
  return "unavailable";
}
__name(callPosta, "callPosta");
function confirmationEmail(link, name) {
  const hello = name ? `Hi ${name},` : "Hi,";
  const text = [
    hello,
    "",
    "Someone (hopefully you) asked to subscribe this address to the HackTheArt newsletter.",
    "Confirm your subscription here:",
    link,
    "",
    "The link works for 48 hours. If you didn't ask for this, ignore this email and you won't hear from us.",
    "",
    "HackTheArt \xB7 https://hacktheart.ro"
  ].join("\n");
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#0b0f0c;font-family:'Courier New',monospace;color:#d7ffe0">
<div style="max-width:520px;margin:0 auto;padding:28px;border:1px solid #1f5f2e;border-radius:8px;background:#0f1711">
<p style="margin:0 0 8px;color:#00cc33;font-size:12px;letter-spacing:2px;text-transform:uppercase">&gt; HackTheArt newsletter</p>
<h1 style="margin:0 0 16px;font-size:22px;color:#ffffff">Confirm your subscription</h1>
<p style="margin:0 0 16px;line-height:1.5">${escapeHtml(hello)}</p>
<p style="margin:0 0 24px;line-height:1.5">Someone (hopefully you) asked to subscribe this address to the HackTheArt newsletter. Click below to confirm.</p>
<p style="margin:0 0 24px"><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 20px;background:#00cc33;color:#071409;font-weight:bold;text-decoration:none;border-radius:6px">Confirm subscription</a></p>
<p style="margin:0 0 8px;font-size:12px;color:#8fb59a;line-height:1.5">The link works for 48 hours. If you didn't ask for this, ignore this email and you won't hear from us.</p>
<p style="margin:0;font-size:12px;color:#8fb59a;word-break:break-all">${escapeHtml(link)}</p>
</div></body></html>`;
  return { subject: "Confirm your HackTheArt newsletter subscription", html, text };
}
__name(confirmationEmail, "confirmationEmail");
function page(title, bodyHtml, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f0c;color:#d7ffe0;font-family:'Courier New',monospace;padding:16px}
main{max-width:460px;padding:28px;border:1px solid #1f5f2e;border-radius:8px;background:#0f1711}
h1{font-size:22px;color:#fff;margin:0 0 12px}p{line-height:1.5}a{color:#00cc33}
button{padding:12px 20px;border:0;border-radius:6px;background:#00cc33;color:#071409;font:inherit;font-weight:bold;cursor:pointer}</style>
</head><body><main><h1>${escapeHtml(title)}</h1>${bodyHtml}</main></body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff"
      }
    }
  );
}
__name(page, "page");
function linkProblem(expired, origin) {
  return page(
    expired ? "This link has expired" : "This link isn't valid",
    `<p>${expired ? "Confirmation links work for 48 hours." : "The link may be incomplete or changed."} Sign up again and we'll send a fresh one.</p>
<p><a href="${escapeHtml(origin)}/newsletter/">Back to the newsletter page</a></p>`,
    400
  );
}
__name(linkProblem, "linkProblem");
async function handleSignup(request, env, requestId) {
  const origin = env.ALLOWED_ORIGIN;
  if (request.headers.get("Origin") !== origin) {
    return jsonResponse({ success: false, message: "Request origin is not allowed." }, 403);
  }
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!(await env.SIGNUP_IP_LIMITER.limit({ key: ip })).success) {
    log("newsletter.rate_limited", { requestId, by: "ip" });
    return jsonResponse({ success: false, message: MESSAGES.tooMany }, 429, origin);
  }
  const input = await readInput(request);
  if (input === null) {
    return jsonResponse({ success: false, message: MESSAGES.invalidEmail }, 400, origin);
  }
  const accepted = /* @__PURE__ */ __name(() => wantsHtml(request) ? Response.redirect(`${origin}/newsletter/?subscribed=pending`, 303) : jsonResponse({ success: true, message: MESSAGES.checkInbox }, 200, origin), "accepted");
  if (input.website !== "") {
    log("newsletter.honeypot", { requestId });
    return accepted();
  }
  if (!input.consent) {
    return jsonResponse({ success: false, message: MESSAGES.consent }, 400, origin);
  }
  if (!(await env.SIGNUP_EMAIL_LIMITER.limit({ key: input.email })).success) {
    log("newsletter.rate_limited", { requestId, by: "email" });
    return accepted();
  }
  const token = await signToken(env.CONFIRM_SIGNING_KEY, input.email, input.name);
  const link = `${new URL(request.url).origin}/api/newsletter/confirm?t=${encodeURIComponent(token)}`;
  const mail = confirmationEmail(link, input.name);
  const outcome = await callPosta(
    env,
    "/api/v1/emails/send",
    { from: env.POSTA_FROM, to: [input.email], subject: mail.subject, html: mail.html, text: mail.text },
    requestId
  );
  if (outcome === "ok") {
    log("newsletter.confirmation_sent", { requestId });
    return accepted();
  }
  if (outcome === "bad_request") {
    return jsonResponse({ success: false, message: MESSAGES.invalidEmail }, 400, origin);
  }
  return jsonResponse({ success: false, message: MESSAGES.later }, 503, origin);
}
__name(handleSignup, "handleSignup");
async function handleConfirm(request, env, requestId) {
  const origin = env.ALLOWED_ORIGIN;
  const token = new URL(request.url).searchParams.get("t") ?? "";
  const verified = await verifyToken(env.CONFIRM_SIGNING_KEY, token);
  if (verified === null || verified === "expired") {
    return linkProblem(verified === "expired", origin);
  }
  if (request.method === "GET" || request.method === "HEAD") {
    return page(
      "Confirm your subscription",
      `<p>Subscribe <strong>${escapeHtml(verified.email)}</strong> to the HackTheArt newsletter?</p>
<form method="post" action="?t=${escapeHtml(encodeURIComponent(token))}"><button type="submit">Confirm subscription</button></form>`
    );
  }
  const outcome = await callPosta(
    env,
    "/api/v1/subscriber-lists/subscribe",
    { email: verified.email, name: verified.name, list: POSTA_LIST_NAME },
    requestId
  );
  if (outcome === "ok") {
    log("newsletter.subscribed", { requestId });
    return Response.redirect(`${origin}/newsletter/?subscribed=1`, 303);
  }
  if (outcome === "bad_request") {
    return page("We couldn't subscribe you", `<p>Please check your email address and sign up again.</p>
<p><a href="${escapeHtml(origin)}/newsletter/">Back to the newsletter page</a></p>`, 400);
  }
  return page("Please try again later", `<p>${escapeHtml(MESSAGES.later)} Your link stays valid for 48 hours.</p>`, 503);
}
__name(handleConfirm, "handleConfirm");
async function handleNewsletter(request, env, path) {
  const requestId = crypto.randomUUID();
  try {
    if (path === "/api/newsletter/confirm") {
      if (!["GET", "HEAD", "POST"].includes(request.method)) {
        return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
      }
      return await handleConfirm(request, env, requestId);
    }
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } });
    }
    return await handleSignup(request, env, requestId);
  } catch (error) {
    console.error(
      JSON.stringify({ event: "newsletter.unhandled_error", requestId, error: error instanceof Error ? error.message : "Unknown" })
    );
    return jsonResponse({ success: false, message: MESSAGES.later }, 500, env.ALLOWED_ORIGIN);
  }
}
__name(handleNewsletter, "handleNewsletter");

// src/index.ts
var index_default = {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/api/events" || path === "/calendar.ics") {
      return handleEvents(request, env, path);
    }
    if (path === "/api/newsletter" || path === "/api/newsletter/confirm") {
      return handleNewsletter(request, env, path);
    }
    return Response.json({ success: false, message: "Not found." }, { status: 404, headers: { "Cache-Control": "no-store" } });
  }
};
export {
  index_default as default
};
//# sourceMappingURL=index.js.map
