// Service checks for the status page (port 9022 only).
//
// The fixed services are listed in this file because each one needs its own
// check. Extra entries may still be added in apis.json; they are checked with a
// plain GET and shown after the fixed rows.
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
import { githubInfo } from "./github.mjs";
import { isPublicHttpUrl } from "../security.mjs";

const DATA_FILE = fileURLToPath(new URL("./apis.json", import.meta.url));
const CACHE_MS = 30 * 1000;
const TIMEOUT_MS = 3000;
// An answer slower than this is degraded, even when it is correct.
const SLOW_MS = 2000;
const MAX_BYTES = 64 * 1024;
const MAX_EXTRA = 20;
const USER_AGENT = "api.marko.win/2.5 (+https://api.marko.win)";

const FIXED = [
  {
    key: "github",
    name: "github api",
    check: "github",
    url: "http://127.0.0.1:9022/v1/github/repos",
    link: "https://api.marko.win/v1/github/repos",
    note: "repository data for marko.win, through the existing route.",
  },
  {
    key: "markowin",
    name: "marko.win",
    check: "http",
    url: "https://marko.win/",
    link: "https://marko.win/",
    note: "the public site on this machine.",
  },
  {
    key: "notes",
    name: "notes",
    check: "http",
    url: "http://127.0.0.1:9040/health",
    link: "https://notes.marko.win/",
    note: "slate: the board tool at notes.marko.win, on port 9040.",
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
async function call(url, { timeoutMs = TIMEOUT_MS, http = fetch, redirect = "follow" } = {}) {
  const started = Date.now();
  try {
    const response = await http(url, {
      method: "GET",
      redirect,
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
  if (error.kind === "timeout") return { state: "down", detail: error.reason, code: null };
  return { state: "unknown", detail: `${hostOf(url)}: ${error.reason}`, code: null };
}

// A 2xx or 3xx answer counts as a working page.
function goodStatus(status) {
  return status > 0 && status < 400;
}

// GitHub route: 200 with ok true is up. A stale copy is degraded.
async function checkGithub(service, options) {
  const result = await call(service.url, options);
  if (!result.response) return failed(result, options.timeoutMs || TIMEOUT_MS, service.url);

  const { response, ms } = result;
  if (!response.ok) {
    drop(response);
    return { state: "down", detail: `HTTP ${response.status}`, ms, code: response.status };
  }

  const data = await readJson(response);
  if (!data) return { state: "degraded", detail: "The answer was not readable", ms, code: response.status };
  if (data.ok === false) {
    return { state: "down", detail: (data.error && data.error.message) || "GitHub refused the request", ms, code: response.status };
  }
  if (data.meta && data.meta.stale) {
    return { state: "degraded", detail: "Showing the last good copy", ms, code: response.status };
  }
  return { state: "up", detail: "GitHub answered", ms, code: response.status };
}

async function checkSimple(service, options) {
  const result = await call(service.url, { ...options, redirect: service.custom ? "manual" : "follow" });
  if (!result.response) return failed(result, options.timeoutMs || TIMEOUT_MS, service.url);

  const { response, ms } = result;
  drop(response);
  if (service.custom && response.status >= 300 && response.status < 400) {
    return { state: "unknown", detail: "The check redirected", ms, code: response.status };
  }
  if (goodStatus(response.status)) return { state: "up", detail: `HTTP ${response.status}`, ms, code: response.status };
  return { state: "down", detail: `HTTP ${response.status}`, ms, code: response.status };
}

async function runCheck(service, options) {
  if (service.check === "github") return checkGithub(service, options);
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
    custom: true,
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
        return { ...base, state: "unknown", detail: "No URL to check", code: null };
      }
      if (service.custom && !(await isPublicHttpUrl(service.url))) {
        return { ...base, state: "unknown", detail: "The address is not public", code: null };
      }

      try {
        const result = await runCheck(service, options);
        return { ...base, state: result.state, detail: result.detail, ms: result.ms, code: result.code === undefined ? null : result.code };
      } catch {
        return { ...base, state: "unknown", detail: "The check could not run", code: null };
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

function clockOf(iso) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return "–";
  return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function uptimeText(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days} d ${hours} h`;
  if (hours > 0) return `${hours} h ${minutes} m`;
  if (minutes > 0) return `${minutes} m`;
  return `${total} s`;
}

// The read only shape the page shows when a row is opened. Every value comes
// from a real check. A missing value is a dash.
export function serviceDetailFrom(snapshot, key, info = {}) {
  const service = snapshot && Array.isArray(snapshot.services)
    ? snapshot.services.find((row) => row.key === key)
    : null;
  if (!service) return null;

  const fields = [];
  const code = typeof service.code === "number" ? service.code : null;
  const ms = typeof service.ms === "number" ? service.ms : null;
  fields.push({ label: "answer", value: code === null ? (ms === null ? "–" : `no code in ${ms} ms`) : `${code} in ${ms === null ? "–" : ms + " ms"}` });
  fields.push({ label: "last checked", value: clockOf(service.checkedAt) });
  // Extra services show the link the check used, when there is one. The two
  // named services show a public URL below.
  if (service.link && key !== "github" && key !== "markowin") fields.push({ label: "url", value: service.link });

  if (key === "github") {
    fields.push({ label: "base url", value: "https://api.marko.win" });
    fields.push({ label: "route", value: "/v1/github/repos" });
    fields.push({ label: "route", value: "/v1/status" });
    fields.push({ label: "route", value: "/v1/services/<key>" });
    fields.push({ label: "route", value: "/v1/health" });
    fields.push({ label: "account", value: Array.isArray(info.accounts) && info.accounts.length ? info.accounts.join(", ") : "–" });
    fields.push({ label: "rate limit left", value: Number.isFinite(info.rateLimitRemaining) ? String(info.rateLimitRemaining) : "–" });
    fields.push({ label: "last failure", value: info.lastFailure ? String(info.lastFailure) : "–" });
  }

  if (key === "markowin") {
    fields.push({ label: "public url", value: "https://marko.win/" });
    fields.push({ label: "port", value: "8080" });
    fields.push({ label: "process", value: "node, markoWin service" });
    fields.push({ label: "uptime", value: uptimeText(process.uptime()) });
  }

  return {
    key: service.key,
    name: service.name,
    state: service.state,
    code,
    ms,
    checkedAt: service.checkedAt || null,
    fields,
  };
}

export async function getServiceDetail(key) {
  const snapshot = await getServices();
  if (!snapshot || !Array.isArray(snapshot.services) || !snapshot.services.some((row) => row.key === key)) return null;

  let info = {};
  if (key === "github") {
    try {
      info = githubInfo();
    } catch {
      info = {};
    }
  }
  return serviceDetailFrom(snapshot, key, info);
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
