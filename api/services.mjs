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
// - down: the service answered with an error, or did not answer in time.
// - unknown: no check could run. A name that does not resolve, a refused
//   connection or a broken secure connection is unknown, not down, because
//   that says nothing about the service itself.
// - The answer is kept for 30 seconds, so a refresh does not hammer anything.
// - The body of an answer is only read where a JSON answer is expected. No
//   check carries a secret.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const DATA_FILE = fileURLToPath(new URL("./apis.json", import.meta.url));
const CACHE_MS = 30 * 1000;
const TIMEOUT_MS = 3000;
// An answer slower than this is degraded, even when it is correct.
const SLOW_MS = 2000;
const MAX_BYTES = 64 * 1024;
const MAX_EXTRA = 20;
const USER_AGENT = "api.marko.win/2.5 (+https://api.marko.win)";

// The tunnel check asks two public names that both go through the tunnel. The
// first is the HAC app, the second is this API. Two names, so one broken host
// name does not hide a working tunnel.
const TUNNEL_URLS = [
  "https://hac.marko.win/consent",
  "https://api.marko.win/v1/health",
];

// The app and the API are two URLs with two lives, so each has its own row and
// its own badge. The app row checks the page service's health route. The API
// row checks its health route and the public school status below it.
const HAC_APP_URL = "https://hac.marko.win/healthz";
const HAC_API_HEALTH_URL = "https://api.marko.win/v1/health";
const HAC_API_SCHOOL_URL = "https://api.marko.win/v1/hac/status";

// The routes of the HAC API. They are shown when its row is opened.
const HAC_ROUTES = [
  { method: "GET", path: "/v1/hac/status", access: "public", note: "School reachability, last fetch and cache age. No account data." },
  { method: "GET", path: "/v1/hac/session", access: "public", note: "Signed in or not, and when the session ends. No personal data." },
  { method: "POST", path: "/v1/hac/login", access: "public", note: "Signs in on the school's own page and sets an 8 hour cookie." },
  { method: "POST", path: "/v1/hac/logout", access: "session", note: "Ends the session and clears the cookie." },
  { method: "GET", path: "/v1/hac/grades", access: "session", note: "Letter and percent per course. Optional quarter value reads a past marking period." },
  { method: "GET", path: "/v1/hac/assignments?course=", access: "session", note: "Assignments per course. The course id is optional." },
  { method: "GET", path: "/v1/hac/attendance", access: "session", note: "Attendance events as the school lists them." },
  { method: "GET", path: "/v1/hac/schedule", access: "session", note: "Classes, periods, rooms and teacher contact details." },
  { method: "GET", path: "/v1/hac/gpa", access: "session", note: "Cumulative, weighted and college GPA, each labelled and null when absent." },
  { method: "GET", path: "/v1/hac/reportcard", access: "session", note: "Report card marks per course and term, or offered: false." },
  { method: "GET", path: "/v1/hac/ipr", access: "session", note: "Interim progress reports, or offered: false." },
  { method: "GET", path: "/v1/hac/transcript", access: "session", note: "Course history by year, or offered: false." },
  { method: "GET", path: "/v1/hac/rank", access: "session", note: "Class rank and quartile when the school lists them, or offered: false." },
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
    key: "hacapp",
    name: "HAC Viewer app",
    check: "hacapp",
    url: HAC_APP_URL,
    link: "https://hac.marko.win",
    note: "The sign-in pages and dashboard for Home Access Center.",
  },
  {
    key: "hacapi",
    name: "HAC Viewer API",
    check: "hacapi",
    url: HAC_API_HEALTH_URL,
    link: "https://api.marko.win/v1/health",
    note: "The read only Home Access Center API. Open it for the routes.",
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
    check: "tunnel",
    url: TUNNEL_URLS[0],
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

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

// A promise rejection becomes a plain reason and a kind. "timeout" means the
// service did not answer. "network" means the call could not be made at all:
// no name, no route, no secure connection. That is unknown, not down.
function describeError(error, timeoutMs = TIMEOUT_MS) {
  if (error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return { kind: "timeout", reason: `No answer in ${Math.round(timeoutMs / 1000)} s` };
  }

  const code = String((error && error.cause && error.cause.code) || (error && error.code) || "");
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return { kind: "network", reason: "The name did not resolve" };
  }
  if (code === "ECONNREFUSED") {
    return { kind: "network", reason: "The connection was refused" };
  }
  if (code === "ECONNRESET") {
    return { kind: "network", reason: "The connection was reset" };
  }
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "EACCES") {
    return { kind: "network", reason: "This machine has no route to it" };
  }
  if (/CERT|SSL|TLS|UNABLE_TO_VERIFY/.test(String((error && error.cause && error.cause.message) || (error && error.message) || ""))) {
    return { kind: "network", reason: "The secure connection failed" };
  }
  return { kind: "network", reason: "Could not make the call" };
}

// One live call. Returns the answer, or a reason why there is none.
async function call(url, { timeoutMs = TIMEOUT_MS, http = fetch } = {}) {
  const started = Date.now();
  try {
    const response = await http(url, {
      method: "GET",
      redirect: "follow",
      headers: { "User-Agent": USER_AGENT, Accept: "application/json, text/html;q=0.5" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { response, ms: Date.now() - started };
  } catch (error) {
    return { ...describeError(error, timeoutMs), ms: Date.now() - started };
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

function failed(error, timeoutMs, url) {
  if (error.kind === "timeout") return { state: "down", detail: error.reason };
  return { state: "unknown", detail: `${hostOf(url)}: ${error.reason}` };
}

// A 2xx or 3xx answer proves the tunnel carried the request to this machine.
function goodStatus(status) {
  return status > 0 && status < 400;
}

export async function checkTunnel({ urls = TUNNEL_URLS, timeoutMs = TIMEOUT_MS, http = fetch } = {}) {
  const started = Date.now();
  let lastError = null;
  let lastStatus = null;
  let lastHost = hostOf(urls[0] || "");

  for (const url of urls) {
    const host = hostOf(url);
    lastHost = host;
    const result = await call(url, { timeoutMs, http });

    if (result.response) {
      const { status } = result.response;
      drop(result.response);
      if (goodStatus(status)) {
        return { state: "up", detail: `Tunnel answered on ${host}`, ms: Date.now() - started };
      }
      lastStatus = status;
      lastError = null;
      continue;
    }

    if (result.kind === "timeout") {
      return {
        state: "down",
        detail: `No answer in ${Math.round(timeoutMs / 1000)} s`,
        ms: Date.now() - started,
      };
    }
    lastError = result;
  }

  if (lastStatus !== null) {
    return {
      state: "down",
      detail: `Tunnel answered with HTTP ${lastStatus}`,
      ms: Date.now() - started,
    };
  }

  return {
    state: "unknown",
    detail: `${lastHost}: ${(lastError && lastError.reason) || "Could not make the call"}`,
    ms: Date.now() - started,
  };
}

// GitHub route: 200 with ok true is up. A stale copy is degraded.
async function checkGithub(service, options) {
  const result = await call(service.url, options);
  if (!result.response) return failed(result, options.timeoutMs || TIMEOUT_MS, service.url);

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

// The app row: its own health route, its own badge. A slow but correct answer
// is degraded. An error or no answer in time is down. A name that does not
// resolve or a refused connection stays unknown.
async function checkHacApp(service, options = {}) {
  const timeoutMs = options.timeoutMs || TIMEOUT_MS;
  const slowMs = options.slowMs === undefined ? SLOW_MS : options.slowMs;
  const started = Date.now();
  const result = await call(service.url, { timeoutMs, http: options.http || fetch });
  if (!result.response) return failed(result, timeoutMs, service.url);

  const { response } = result;
  const ms = Date.now() - started;
  if (!response.ok) {
    drop(response);
    return { state: "down", detail: `HTTP ${response.status}`, ms };
  }

  const data = await readJson(response);
  if (!data) return { state: "degraded", detail: "The answer was not readable", ms };
  if (data.ok === false) return { state: "degraded", detail: "The app reported a problem", ms };
  if (ms >= slowMs) return { state: "degraded", detail: `Slow answer: ${ms} ms`, ms };
  return { state: "up", detail: `Answered in ${ms} ms`, ms };
}

// The API row: its health route, then the public school status. A health
// answer that says the sign-in browser is missing (503) or that the school
// cannot be reached is degraded, because the API works but cannot do its job.
async function checkHacApi(service, options = {}) {
  const timeoutMs = options.timeoutMs || TIMEOUT_MS;
  const slowMs = options.slowMs === undefined ? SLOW_MS : options.slowMs;
  const http = options.http || fetch;
  const started = Date.now();
  const [health, school] = await Promise.all([
    call(HAC_API_HEALTH_URL, { timeoutMs, http }),
    call(HAC_API_SCHOOL_URL, { timeoutMs, http }),
  ]);
  const ms = Date.now() - started;

  if (!health.response) {
    if (school.response) drop(school.response);
    return failed(health, timeoutMs, HAC_API_HEALTH_URL);
  }
  if (!health.response.ok) {
    drop(health.response);
    if (school.response) drop(school.response);
    return { state: "down", detail: `HTTP ${health.response.status}`, ms };
  }

  const healthData = await readJson(health.response);
  if (!healthData) {
    if (school.response) drop(school.response);
    return { state: "degraded", detail: "The answer was not readable", ms };
  }

  if (!school.response) {
    return { state: "degraded", detail: "The school status did not answer", ms };
  }
  if (school.response.status === 503) {
    drop(school.response);
    return { state: "degraded", detail: "The sign-in browser is missing", ms };
  }
  if (!school.response.ok) {
    drop(school.response);
    return { state: "degraded", detail: `School status answered HTTP ${school.response.status}`, ms };
  }

  const schoolData = await readJson(school.response);
  if (!schoolData || !schoolData.data) {
    return { state: "degraded", detail: "The school status was not readable", ms };
  }
  if (schoolData.data.schoolReachable === false) {
    return { state: "degraded", detail: "The school could not be reached", ms };
  }
  if (ms >= slowMs) return { state: "degraded", detail: `Slow answer: ${ms} ms`, ms };
  return { state: "up", detail: `Answered in ${ms} ms`, ms };
}

async function checkSimple(service, options) {
  const result = await call(service.url, options);
  if (!result.response) return failed(result, options.timeoutMs || TIMEOUT_MS, service.url);

  const { response, ms } = result;
  drop(response);
  if (goodStatus(response.status)) return { state: "up", detail: `HTTP ${response.status}`, ms };
  return { state: "down", detail: `HTTP ${response.status}`, ms };
}

async function runCheck(service, options) {
  if (service.check === "github") return checkGithub(service, options);
  if (service.check === "hacapp") return checkHacApp(service, options);
  if (service.check === "hacapi") return checkHacApi(service, options);
  if (service.check === "tunnel") return checkTunnel(options);
  return checkSimple(service, options);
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

export async function buildSnapshot(options = {}) {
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
        const result = await runCheck(service, options);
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

export { checkHacApp, checkHacApi, HAC_APP_URL, HAC_API_HEALTH_URL, HAC_API_SCHOOL_URL };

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
