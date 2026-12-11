// Service checks for the status page (port 9022 only).
//
// The four services are fixed in this file because each one needs its own
// check. Extra entries may still be added in apis.json; they are checked with a
// plain GET and shown after the fixed four.
//
// Rules:
// - Every check is a live call with a 3 second timeout. Nothing is guessed.
// - up: the call answered and the service said it is healthy.
// - degraded: the call answered, but the service reported a problem.
// - down: the call failed, was slow, or answered with an error status.
// - unknown: no check could run (no URL, or the reader is not installed).
// - The answer is kept for 30 seconds, so a refresh does not hammer anything.
// - The body of a failed answer is never read. No check carries a secret.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const DATA_FILE = fileURLToPath(new URL("./apis.json", import.meta.url));
const CACHE_MS = 30 * 1000;
const TIMEOUT_MS = 3000;
const MAX_BYTES = 64 * 1024;
const MAX_EXTRA = 20;
const USER_AGENT = "api.marko.win/2.4 (+https://api.marko.win)";

// The routes of the HAC service. They are shown when its entry is opened.
const HAC_ROUTES = [
  { method: "GET", path: "/v1/hac/status", access: "public", note: "School reachability, last fetch and cache age. No account data." },
  { method: "GET", path: "/v1/hac/session", access: "public", note: "Signed in or not, and when the session ends. No personal data." },
  { method: "POST", path: "/v1/hac/login", access: "public", note: "Signs in on the school's own page and sets an 8 hour cookie." },
  { method: "POST", path: "/v1/hac/logout", access: "session", note: "Ends the session and clears the cookie." },
  { method: "GET", path: "/v1/hac/grades", access: "session", note: "Letter and percent per course, with points and the missing count." },
  { method: "GET", path: "/v1/hac/assignments?course=", access: "session", note: "Assignments per course. The course id is optional." },
  { method: "GET", path: "/v1/hac/attendance", access: "session", note: "Attendance events as the school lists them." },
  { method: "GET", path: "/v1/hac/schedule", access: "session", note: "Classes, periods, rooms and teacher contact details." },
  { method: "GET", path: "/v1/hac/gpa", access: "session", note: "Cumulative GPA when the school publishes it." },
  { method: "GET", path: "/v1/hac/export.csv", access: "session", note: "CSV of the cached view. Optional view and course values." },
  { method: "GET", path: "/v1/hac/export.pdf", access: "session", note: "PDF of the cached view. Optional view and course values." },
];

const FIXED = [
  {
    key: "github",
    name: "GitHub API",
    check: "github",
    url: "http://127.0.0.1:9022/v1/github/repos",
    link: "https://api.marko.win/v1/github/repos",
    note: "Repository data for marko.win, through the existing route.",
  },
  {
    key: "hac",
    name: "HAC Viewer",
    check: "hac",
    url: "http://127.0.0.1:9022/v1/hac/status",
    link: "https://hac.marko.win",
    note: "Home Access Center viewer and its API. Open it for the routes.",
    routes: HAC_ROUTES,
  },
  {
    key: "markowin",
    name: "marko.win",
    check: "http",
    url: "https://marko.win/",
    link: "https://marko.win/",
    note: "The public site on this machine.",
  },
  {
    key: "tunnel",
    name: "Cloudflare tunnel",
    check: "http",
    url: "https://hac.marko.win/healthz",
    link: "https://hac.marko.win/",
    note: "The tunnel that carries hac.marko.win to this machine.",
  },
];

let snapshot = null;

function emptySummary() {
  return { total: 0, up: 0, down: 0, degraded: 0, unknown: 0 };
}

function summarise(list) {
  const summary = emptySummary();
  for (const item of list) {
    summary.total += 1;
    if (summary[item.state] !== undefined) summary[item.state] += 1;
  }
  return summary;
}

function failure(message) {
  return {
    ok: false,
    summary: emptySummary(),
    services: [],
    error: { message },
    checkedAt: new Date().toISOString(),
  };
}

// One live call. Returns the answer, or null on a timeout or a network error.
// The caller never reads a response body that it does not expect.
async function call(url) {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      headers: { "User-Agent": USER_AGENT, Accept: "application/json, text/html;q=0.5" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return { response, ms: Date.now() - started };
  } catch (error) {
    const timedOut = error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { error: timedOut ? "No answer in 3 seconds" : "Could not connect", ms: Date.now() - started };
  }
}

async function readJson(response) {
  const type = response.headers.get("content-type") || "";
  if (!type.includes("application/json")) return null;
  const text = await response.text();
  if (text.length > MAX_BYTES) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function drop(response) {
  if (response && response.body) response.body.cancel().catch(() => {});
}

// GitHub route: 200 with ok true is up. A stale copy is degraded.
async function checkGithub(service) {
  const result = await call(service.url);
  if (!result.response) return { state: "down", detail: result.error, ms: result.ms };

  const { response, ms } = result;
  if (!response.ok) {
    drop(response);
    return { state: "down", detail: `HTTP ${response.status}`, ms };
  }

  const data = await readJson(response);
  if (!data) return { state: "degraded", detail: "The answer was not readable", ms };
  if (data.ok === false) {
    return { state: "down", detail: (data.error && data.error.message) || "GitHub refused the request", ms };
  }
  if (data.meta && data.meta.stale) {
    return { state: "degraded", detail: "Showing the last good copy", ms };
  }
  return { state: "up", detail: "GitHub answered", ms };
}

// HAC route: both halves must answer. The API holds the school session; the
// app is the page the owner opens. A school that cannot be reached, or an app
// that does not answer while the API does, lowers it to degraded. A missing
// reader module is unknown, not down.
const HAC_APP_HEALTH = "http://127.0.0.1:8140/healthz";

async function checkHac(service) {
  const [result, appResult] = await Promise.all([call(service.url), call(HAC_APP_HEALTH)]);
  if (!result.response) return { state: "down", detail: result.error, ms: result.ms };

  const { response, ms } = result;
  if (response.status === 503) {
    drop(response);
    if (appResult.response) drop(appResult.response);
    return { state: "unknown", detail: "The school reader is not installed", ms };
  }
  if (!response.ok) {
    drop(response);
    if (appResult.response) drop(appResult.response);
    return { state: "down", detail: `HTTP ${response.status}`, ms };
  }

  const data = await readJson(response);
  if (!data || !data.data) return { state: "degraded", detail: "The answer was not readable", ms };

  const appUp = Boolean(appResult.response && appResult.response.ok);
  if (appResult.response) drop(appResult.response);
  if (!appUp) return { state: "degraded", detail: "API answered, the app did not", ms };

  const info = data.data;
  if (info.hasData === false) {
    return { state: "up", detail: "API and app answered. No account signed in yet", ms };
  }
  if (info.schoolReachable === false) {
    return { state: "degraded", detail: "The school could not be reached", ms };
  }
  const age = Number.isFinite(info.cacheAgeSeconds) ? `Cache ${Math.round(info.cacheAgeSeconds / 60)} min old` : "Cache is current";
  return { state: "up", detail: `API and app answered. ${age}`, ms };
}

async function checkSimple(service) {
  const result = await call(service.url);
  if (!result.response) return { state: "down", detail: result.error, ms: result.ms };

  const { response, ms } = result;
  drop(response);
  if (response.status > 0 && response.status < 400) return { state: "up", detail: `HTTP ${response.status}`, ms };
  return { state: "down", detail: `HTTP ${response.status}`, ms };
}

async function runCheck(service) {
  if (service.check === "github") return checkGithub(service);
  if (service.check === "hac") return checkHac(service);
  return checkSimple(service);
}

async function readExtra() {
  let text;
  try {
    text = await readFile(DATA_FILE, "utf8");
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, MAX_EXTRA).filter((entry) => entry && typeof entry.name === "string");
  } catch {
    return [];
  }
}

function extraEntry(entry) {
  return {
    key: `extra-${String(entry.name).slice(0, 40)}`,
    name: String(entry.name).slice(0, 80),
    check: "http",
    url: typeof entry.url === "string" ? entry.url : "",
    link: typeof entry.link === "string" ? entry.link : typeof entry.url === "string" ? entry.url : "",
    note: typeof entry.note === "string" ? entry.note.slice(0, 160) : "Added in api/apis.json.",
  };
}

async function buildSnapshot() {
  const checkedAt = new Date().toISOString();
  const extras = (await readExtra()).map(extraEntry);

  const list = await Promise.all(
    [...FIXED, ...extras].map(async (service) => {
      const base = {
        key: service.key,
        name: service.name,
        link: service.link,
        note: service.note,
        routes: service.routes || null,
        checkedAt,
      };

      if (!service.url) {
        return { ...base, state: "unknown", detail: "No URL to check" };
      }

      try {
        const result = await runCheck(service);
        return { ...base, state: result.state, detail: result.detail, ms: result.ms };
      } catch {
        return { ...base, state: "unknown", detail: "The check could not run" };
      }
    }),
  );

  return {
    ok: true,
    count: list.length,
    summary: summarise(list),
    services: list,
    error: null,
    cacheSeconds: CACHE_MS / 1000,
    checkedAt,
  };
}

export async function getServices() {
  if (snapshot && Date.now() - Date.parse(snapshot.checkedAt) < CACHE_MS) {
    return { ...snapshot, cached: true };
  }
  try {
    const fresh = await buildSnapshot();
    snapshot = fresh;
    return { ...fresh, cached: false };
  } catch {
    if (snapshot) return { ...snapshot, cached: true };
    return failure("The service checks could not run.");
  }
}
