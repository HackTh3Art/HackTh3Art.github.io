// Newsletter signup with double opt-in.
//
// 1. POST /api/newsletter            validates the form, then emails a signed confirmation link.
// 2. GET  /api/newsletter/confirm    shows a "Confirm" button (link scanners only GET, so they
//                                    can't subscribe anyone by prefetching the link).
// 3. POST /api/newsletter/confirm    verifies the signature and subscribes the address in Posta.
//
// The confirmation token is stateless: HMAC-SHA256 over the email, name and expiry, keyed by
// the CONFIRM_SIGNING_KEY secret. Subscribing is idempotent in Posta, so a replayed link is harmless.

const POSTA_URL = "https://posta.th3mujd11.dev";
// The one place the list name lives. Posta creates the list on first use, so a typo here would
// silently start a new list in the HackTheArt workspace.
const POSTA_LIST_NAME = "HackTheArt Newsletter";

const MAX_BODY_BYTES = 2_048;
const MAX_NAME_LENGTH = 100;
const MAX_EMAIL_LENGTH = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const CONFIRM_TTL_MS = 48 * 3600 * 1000;
const POSTA_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 750;

const MESSAGES = {
  checkInbox: "Almost there: check your inbox and click the link to confirm your subscription.",
  invalidEmail: "Please check your email address.",
  consent: "Consent is required to subscribe.",
  tooMany: "Too many attempts. Please wait a minute and try again.",
  later: "Newsletter signup is temporarily unavailable. Please try again later.",
  subscribed: "You are subscribed to the HackTheArt newsletter."
} as const;

type SubscriptionInput = { email: string; name: string; consent: boolean; website: string };
type PostaOutcome = "ok" | "bad_request" | "auth" | "unavailable";

// ---------- helpers ----------

function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}

function alertOwner(event: string, fields: Record<string, unknown> = {}): void {
  // Level "error" with alert=true: filter Workers Logs on `alert = true` to find these.
  console.error(JSON.stringify({ event, alert: true, ...fields }));
}

function jsonResponse(body: Record<string, unknown>, status: number, origin?: string): Response {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff"
  });
  if (origin !== undefined) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
  }
  return Response.json(body, { status, headers });
}

function wantsHtml(request: Request): boolean {
  return request.headers.get("Accept")?.includes("text/html") ?? false;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(text: string): Uint8Array {
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- input ----------

export function normalizeInput(value: unknown): SubscriptionInput | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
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

async function readBody(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return null;
  }
  const reader = request.body?.getReader();
  if (reader === undefined) {
    return "";
  }
  const chunks: Uint8Array[] = [];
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

async function readInput(request: Request): Promise<SubscriptionInput | null> {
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

// ---------- confirmation token ----------

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify"
  ]);
}

export async function signToken(secret: string, email: string, name: string, now = Date.now()): Promise<string> {
  const payload = b64url(new TextEncoder().encode(JSON.stringify({ e: email, n: name, x: now + CONFIRM_TTL_MS })));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), new TextEncoder().encode(payload));
  return `${payload}.${b64url(new Uint8Array(sig))}`;
}

export async function verifyToken(
  secret: string,
  token: string,
  now = Date.now()
): Promise<{ email: string; name: string } | "expired" | null> {
  const [payload, sig, extra] = token.split(".");
  if (!payload || !sig || extra !== undefined || token.length > 2_000) {
    return null;
  }
  try {
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), fromB64url(sig), new TextEncoder().encode(payload));
    if (!ok) return null;
    const data = JSON.parse(new TextDecoder().decode(fromB64url(payload))) as { e?: unknown; n?: unknown; x?: unknown };
    if (typeof data.e !== "string" || typeof data.n !== "string" || typeof data.x !== "number") return null;
    if (data.x < now) return "expired";
    const input = normalizeInput({ email: data.e, name: data.n, consent: true });
    return input === null ? null : { email: input.email, name: input.name };
  } catch {
    return null;
  }
}

// ---------- Posta ----------

// POSTA_API_KEY: HackTheArt workspace key. It EXPIRES ON 2027-03-05: rotate it before then
// (create a new key in Posta, `wrangler secret put POSTA_API_KEY`, revoke the old one).
async function callPosta(env: Env, path: string, body: unknown, requestId: string): Promise<PostaOutcome> {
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
        redirect: "manual", // never forward the key to a redirect target
        signal: AbortSignal.timeout(POSTA_TIMEOUT_MS)
      });
      // Bodies are never logged: Posta's error text can echo the visitor's address.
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

function confirmationEmail(link: string, name: string): { subject: string; html: string; text: string } {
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
    "HackTheArt · https://hacktheart.ro"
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

// ---------- pages for the confirmation link ----------

// formTarget: an extra origin the page's form may end up at. Browsers apply CSP form-action to
// the redirect after a form POST too, so the confirm page must allow ALLOWED_ORIGIN.
function page(title: string, bodyHtml: string, status = 200, formTarget = ""): Response {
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
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${formTarget ? ` ${formTarget}` : ""}; base-uri 'none'`,
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff"
      }
    }
  );
}

function linkProblem(expired: boolean, origin: string): Response {
  return page(
    expired ? "This link has expired" : "This link isn't valid",
    `<p>${expired ? "Confirmation links work for 48 hours." : "The link may be incomplete or changed."} Sign up again and we'll send a fresh one.</p>
<p><a href="${escapeHtml(origin)}/newsletter/">Back to the newsletter page</a></p>`,
    400
  );
}

// ---------- handlers ----------

async function handleSignup(request: Request, env: Env, requestId: string): Promise<Response> {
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

  const accepted = () =>
    wantsHtml(request)
      ? Response.redirect(`${origin}/newsletter/?subscribed=pending`, 303)
      : jsonResponse({ success: true, message: MESSAGES.checkInbox }, 200, origin);

  // Honeypot: bots get the normal answer and nothing is sent.
  if (input.website !== "") {
    log("newsletter.honeypot", { requestId });
    return accepted();
  }
  if (!input.consent) {
    return jsonResponse({ success: false, message: MESSAGES.consent }, 400, origin);
  }

  // One confirmation email per address per minute, so the form can't be used to flood someone's inbox.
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

async function handleConfirm(request: Request, env: Env, requestId: string): Promise<Response> {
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
<form method="post" action="?t=${escapeHtml(encodeURIComponent(token))}"><button type="submit">Confirm subscription</button></form>`,
      200,
      origin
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

export async function handleNewsletter(request: Request, env: Env, path: string): Promise<Response> {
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
