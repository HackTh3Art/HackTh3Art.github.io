// Live events feed: reads the public Google Calendar ICS and serves it as JSON
// for the site's calendar page, so new events show up without a site rebuild.

const CACHE_SECONDS = 300;
const MAX_ICS_BYTES = 2_000_000;
const RECURRENCE_LIMIT = 200;

export type CalendarEvent = {
  id: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location: string;
  description: string;
  start_utc: string;
  end_utc: string;
};

type IcsProperty = { params: Record<string, string>; value: string };
type IcsEvent = Record<string, IcsProperty[]>;

function corsHeaders(): Headers {
  return new Headers({
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": `public, max-age=${CACHE_SECONDS}`,
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff"
  });
}

export function googleIcsUrl(calendarId: string): string {
  return `https://calendar.google.com/calendar/ical/${encodeURIComponent(calendarId)}/public/basic.ics`;
}

function unfold(text: string): string[] {
  return text.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "").split("\n");
}

function unescapeText(value: string): string {
  return value.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
}

function parseLine(line: string): { name: string; prop: IcsProperty } | null {
  const colon = line.indexOf(":");
  if (colon < 0) {
    return null;
  }
  const [name, ...rawParams] = line.slice(0, colon).split(";");
  const params: Record<string, string> = {};
  for (const p of rawParams) {
    const eq = p.indexOf("=");
    if (eq > 0) {
      params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
    }
  }
  return { name: name.toUpperCase(), prop: { params, value: line.slice(colon + 1) } };
}

function parseIcs(text: string): IcsEvent[] {
  const events: IcsEvent[] = [];
  let current: IcsEvent | null = null;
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
      continue; // skip VALARM and other nested blocks
    }
    const parsed = parseLine(line);
    if (parsed !== null) {
      (current[parsed.name] ??= []).push(parsed.prop);
    }
  }
  return events;
}

// Offset in ms of a time zone at a given UTC instant.
function zoneOffset(utcMs: number, timeZone: string): number {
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
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - utcMs;
}

type ParsedTime = { ms: number; allDay: boolean };

function parseTime(prop: IcsProperty | undefined, defaultZone: string): ParsedTime | null {
  if (prop === undefined) {
    return null;
  }
  const v = prop.value.trim();
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (date !== null || prop.params.VALUE === "DATE") {
    const m = date ?? /^(\d{4})(\d{2})(\d{2})/.exec(v);
    if (m === null) {
      return null;
    }
    return { ms: Date.UTC(+m[1], +m[2] - 1, +m[3]), allDay: true };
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
    utc = wall - zoneOffset(utc, zone); // second pass settles DST edges
    return { ms: utc, allDay: false };
  } catch {
    return { ms: wall, allDay: false };
  }
}

function icsUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

// Expands simple RRULEs (DAILY/WEEKLY/MONTHLY/YEARLY with INTERVAL, COUNT, UNTIL).
// BYDAY and other BY* rules beyond the start weekday are not expanded.
function occurrences(startMs: number, rrule: string | undefined, windowEnd: number): number[] {
  if (rrule === undefined) {
    return [startMs];
  }
  const rule: Record<string, string> = {};
  for (const part of rrule.split(";")) {
    const [k, v] = part.split("=");
    rule[k.toUpperCase()] = v;
  }
  const interval = Math.max(1, Number(rule.INTERVAL ?? "1"));
  const count = rule.COUNT !== undefined ? Number(rule.COUNT) : Infinity;
  const untilProp = rule.UNTIL !== undefined ? parseTime({ params: {}, value: rule.UNTIL }, "UTC") : null;
  const until = untilProp?.ms ?? windowEnd;
  const out: number[] = [];
  const base = new Date(startMs);
  for (let i = 0; out.length < Math.min(count, RECURRENCE_LIMIT); i++) {
    const d = new Date(base);
    switch (rule.FREQ) {
      case "DAILY": d.setUTCDate(base.getUTCDate() + i * interval); break;
      case "WEEKLY": d.setUTCDate(base.getUTCDate() + i * 7 * interval); break;
      case "MONTHLY": d.setUTCMonth(base.getUTCMonth() + i * interval); break;
      case "YEARLY": d.setUTCFullYear(base.getUTCFullYear() + i * interval); break;
      default: return [startMs];
    }
    if (d.getTime() > until || d.getTime() > windowEnd) {
      break;
    }
    out.push(d.getTime());
  }
  return out;
}

export function toEvents(ics: string, now = Date.now()): CalendarEvent[] {
  const zone = /X-WR-TIMEZONE:(.+)/.exec(ics)?.[1]?.trim() ?? "Europe/Bucharest";
  const windowEnd = now + 2 * 365 * 24 * 3600 * 1000;
  const raw = parseIcs(ics);

  // Exceptions: modified instances (RECURRENCE-ID) and cancelled dates (EXDATE).
  const overridden = new Set<string>();
  for (const e of raw) {
    const rid = e["RECURRENCE-ID"]?.[0];
    const uid = e.UID?.[0]?.value;
    const t = parseTime(rid, zone);
    if (uid !== undefined && t !== null) {
      overridden.add(`${uid}|${t.ms}`);
    }
  }

  const result: CalendarEvent[] = [];
  for (const e of raw) {
    if (e.STATUS?.[0]?.value === "CANCELLED") {
      continue;
    }
    const start = parseTime(e.DTSTART?.[0], zone);
    if (start === null) {
      continue;
    }
    const endParsed = parseTime(e.DTEND?.[0], zone);
    const duration = endParsed !== null ? endParsed.ms - start.ms : start.allDay ? 86_400_000 : 3_600_000;
    const uid = e.UID?.[0]?.value ?? crypto.randomUUID();
    const isOverride = e["RECURRENCE-ID"] !== undefined;
    const exdates = new Set(
      (e.EXDATE ?? []).flatMap((p) =>
        p.value.split(",").map((v) => parseTime({ params: p.params, value: v }, zone)?.ms)
      )
    );
    const starts = isOverride ? [start.ms] : occurrences(start.ms, e.RRULE?.[0]?.value, windowEnd);

    for (const s of starts) {
      if (!isOverride && (exdates.has(s) || (e.RRULE !== undefined && overridden.has(`${uid}|${s}`)))) {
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

async function fetchIcs(calendarId: string): Promise<string> {
  const response = await fetch(googleIcsUrl(calendarId), {
    cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
    signal: AbortSignal.timeout(10_000)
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

export async function handleEvents(request: Request, env: Env, path: string): Promise<Response> {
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
