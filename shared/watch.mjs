// Public checks for the status page. This module has no GitHub token and no
// service memory: it calls the public names, so a dead process is a dead row,
// not a broken page. A small override file lets the test panel force what the
// page shows for a short time; the real check still runs underneath.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const WATCHED = [
  {
    key: "github",
    name: "github api",
    check: "github",
    url: "https://api.marko.win/v1/github/repos",
    link: "https://api.marko.win/",
    note: "repository data for marko.win, through the public github api.",
  },
  {
    key: "markowin",
    name: "marko.win",
    check: "http",
    url: "https://marko.win/",
    link: "https://marko.win/",
    note: "the public repositories site on this machine.",
  },
  {
    key: "notes",
    name: "notes",
    check: "http",
    url: "https://notes.marko.win/health",
    link: "https://notes.marko.win/",
    note: "slate: boards, lists and cards for one person, on this machine.",
  },
  {
    key: "alerts",
    name: "alerts",
    check: "http",
    url: "https://alerts.marko.win/",
    link: "https://alerts.marko.win/",
    note: "server and service alerts, with push, discord and webhook channels.",
  },
];

export const DATA_DIR = process.env.MARKO_DATA_DIR || join(process.cwd(), "data");
export const OVERRIDES_FILE = join(DATA_DIR, "overrides.json");
export const STATES = ["up", "degraded", "down", "unknown"];

const CACHE_MS = 30 * 1000;
const TIMEOUT_MS = 3000;
const MAX_BYTES = 64 * 1024;
const USER_AGENT = "marko.win-status/2.6 (+https://status.marko.win)";

let snapshot = null;

function emptySummary() {
  return { total: 0, up: 0, down: 0, degraded: 0, unknown: 0 };
}

export function summarise(list) {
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
    count: 0,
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

function describeError(error, timeoutMs = TIMEOUT_MS) {
  if (error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return { kind: "timeout", reason: `No answer in ${Math.round(timeoutMs / 1000)} s` };
  }
  const code = String((error && error.cause && error.cause.code) || (error && error.code) || "");
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return { kind: "network", reason: "The name did not resolve" };
  if (code === "ECONNREFUSED") return { kind: "network", reason: "The connection was refused" };
  if (code === "ECONNRESET") return { kind: "network", reason: "The connection was reset" };
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "EACCES") {
    return { kind: "network", reason: "This machine has no route to it" };
  }
  if (/CERT|SSL|TLS|UNABLE_TO_VERIFY/.test(String((error && error.cause && error.cause.message) || (error && error.message) || ""))) {
    return { kind: "network", reason: "The secure connection failed" };
  }
  return { kind: "network", reason: "Could not make the call" };
}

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
  if (error.kind === "timeout") return { state: "down", detail: error.reason, code: null };
  return { state: "unknown", detail: `${hostOf(url)}: ${error.reason}`, code: null };
}

function goodStatus(status) {
  return status > 0 && status < 400;
}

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
  const result = await call(service.url, options);
  if (!result.response) return failed(result, options.timeoutMs || TIMEOUT_MS, service.url);

  const { response, ms } = result;
  drop(response);
  if (goodStatus(response.status)) return { state: "up", detail: `HTTP ${response.status}`, ms, code: response.status };
  return { state: "down", detail: `HTTP ${response.status}`, ms, code: response.status };
}

async function runCheck(service, options) {
  if (service.check === "github") return checkGithub(service, options);
  return checkSimple(service, options);
}

export async function buildSnapshot(options = {}) {
  const checkedAt = new Date().toISOString();
  const list = await Promise.all(
    WATCHED.map(async (service) => {
      const base = {
        key: service.key,
        name: service.name,
        link: service.link,
        note: service.note,
        checkedAt,
      };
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

export async function readOverrideFile(file = OVERRIDES_FILE, now = Date.now()) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return {};
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

  const live = {};
  for (const service of WATCHED) {
    const item = parsed[service.key];
    if (!item || !STATES.includes(item.state)) continue;
    const until = Number(item.until);
    if (!Number.isFinite(until) || until <= now) continue;
    live[service.key] = { state: item.state, until };
  }
  return live;
}

export function applyOverrides(services, overrides, now = Date.now()) {
  return services.map((service) => {
    const item = overrides[service.key];
    if (!item || item.until <= now) return service;
    return {
      ...service,
      realState: service.state,
      realCode: service.code,
      realDetail: service.detail,
      state: item.state,
      forced: true,
      forcedUntil: item.until,
      forcedRemaining: Math.max(0, Math.ceil((item.until - now) / 1000)),
    };
  });
}

async function realServices() {
  if (snapshot && Date.now() - Date.parse(snapshot.checkedAt) < CACHE_MS) {
    return snapshot;
  }
  try {
    const fresh = await buildSnapshot();
    snapshot = fresh;
    return fresh;
  } catch {
    if (snapshot) return snapshot;
    return failure("The service checks could not run.");
  }
}

export async function getServices() {
  const base = await realServices();
  const overrides = await readOverrideFile();
  const services = applyOverrides(base.services, overrides);
  return {
    ...base,
    count: services.length,
    summary: summarise(services),
    services,
    cached: Date.now() - Date.parse(base.checkedAt) < CACHE_MS,
    overrides: Object.keys(overrides),
  };
}

function clockOf(iso) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return "–";
  return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function latestEventText(event) {
  if (!event || typeof event !== "object") return "–";
  const kind = String(event.kind || "event").replace(/_/g, " ");
  const service = event.service ? ` · ${event.service}` : "";
  const time = typeof event.time === "string" ? ` · ${event.time.replace("T", " ").slice(0, 16)}` : "";
  return `${kind}${service}${time}`;
}

// The detail panel is filled by the page process. The status process reads
// public health from each service; it never imports their memory.
export function serviceDetailFrom(snapshotData, key, info = {}) {
  const service = snapshotData && Array.isArray(snapshotData.services)
    ? snapshotData.services.find((row) => row.key === key)
    : null;
  if (!service) return null;

  const fields = [];
  const code = typeof service.code === "number" ? service.code : null;
  const ms = typeof service.ms === "number" ? service.ms : null;
  fields.push({ label: "answer", value: code === null ? (ms === null ? "–" : `no code in ${ms} ms`) : `${code} in ${ms === null ? "–" : ms + " ms"}` });
  fields.push({ label: "last checked", value: clockOf(service.checkedAt) });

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
    fields.push({ label: "public url", value: "https://marko.win/", href: "https://marko.win/" });
    fields.push({ label: "port", value: "8080" });
    fields.push({ label: "process", value: "node, markoWin service" });
    fields.push({ label: "uptime", value: typeof info.uptime === "string" ? info.uptime : "–" });
    fields.push({ label: "route", value: "/" });
    fields.push({ label: "route", value: "/health" });
    fields.push({ label: "route", value: "/api/repos" });
  }

  if (key === "notes") {
    fields.push({ label: "public url", value: "https://notes.marko.win/", href: "https://notes.marko.win/" });
    fields.push({ label: "port", value: "9040" });
    fields.push({ label: "process", value: "node, markoNotes service" });
    fields.push({ label: "product", value: "slate" });
    fields.push({ label: "route", value: "/health" });
    fields.push({ label: "route", value: "/api/state" });
    fields.push({ label: "route", value: "/api/export?board=<id>" });
  }

  if (key === "alerts") {
    fields.push({ label: "public url", value: "https://alerts.marko.win/", href: "https://alerts.marko.win/" });
    fields.push({ label: "port", value: "9035" });
    fields.push({ label: "process", value: "node, markoAlerts service" });
    fields.push({ label: "uptime", value: typeof info.uptime === "string" ? info.uptime : "–" });
    fields.push({ label: "latest event", value: latestEventText(info.latestEvent) });
    fields.push({ label: "route", value: "/v1/alerts" });
    fields.push({ label: "route", value: "/v1/alerts/channels" });
    fields.push({ label: "route", value: "/v1/alerts/events" });
    fields.push({ label: "route", value: "/v1/alerts/test", method: "POST" });
  }

  return {
    key: service.key,
    name: service.name,
    state: service.state,
    forced: Boolean(service.forced),
    code,
    ms,
    checkedAt: service.checkedAt || null,
    fields,
  };
}

export async function getServiceDetail(key, info = {}) {
  const data = await getServices();
  if (!Array.isArray(data.services) || !data.services.some((row) => row.key === key)) return null;
  return serviceDetailFrom(data, key, info);
}
