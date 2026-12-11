// alerts.marko.win: one independent service on port 9035. It reads service
// checks, Windows power and service events, and server health. It sends push,
// Discord and generic webhooks. Secrets stay in the data folder.

import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  appendFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { stat } from "node:fs/promises";
import { timingSafeEqual, randomBytes, scryptSync } from "node:crypto";
import { cpus, totalmem, freemem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_URL_LENGTH,
  clientKey,
  createLimiter,
  hasRequestBody,
  hostAllowed,
  hostName,
  originAllowed,
  securityHeaders,
} from "../security.mjs";
import { getServices } from "../shared/watch.mjs";
import {
  COOLDOWN_MS,
  EVENT_KINDS,
  EVENT_LABELS,
  SERVICE_NAMES,
  SERVICE_PORTS,
  defaultConfig,
  discordBody,
  formatTime,
  historyEntry,
  isHttpUrl,
  maskUrl,
  normaliseConfig,
  publicChannelConfig,
  shouldEmit,
  stateChanges,
  webhookBody,
  eventKey,
} from "./core.mjs";
import { loadVapid, sendPushAll } from "./push.mjs";

const execFileAsync = promisify(execFile);
const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)));
const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BIND = "127.0.0.1";
const PORT = Number(process.env.MARKO_PORT) || 9035;
const DATA = process.env.MARKO_ALERTS_DATA || join(ROOT, "data");
const LOG_FILE = process.env.MARKO_LOG || join(ROOT, "alerts.log");
const VERSION = "1.0.0";
const SESSION_MS = 30 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const MAX_LOGIN_TRIES = 6;
const MAX_BODY = 64 * 1024;
const LOG_MAX_BYTES = 256 * 1024;
const POWERSHELL = process.env.SystemRoot
  ? join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  : "powershell.exe";

const CONFIG_FILE = join(DATA, "config.json");
const HISTORY_FILE = join(DATA, "history.json");
const STATE_FILE = join(DATA, "state.json");
const SUBSCRIPTIONS_FILE = join(DATA, "subscriptions.json");
const VAPID_FILE = join(DATA, "vapid.json");
const HASH_FILE = join(DATA, "login.json");
const INTERNAL_FILE = join(DATA, "internal.json");

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

mkdirSync(DATA, { recursive: true });

function rotateLog() {
  try {
    if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > LOG_MAX_BYTES) {
      const old = `${LOG_FILE}.1`;
      if (existsSync(old)) unlinkSync(old);
      renameSync(LOG_FILE, old);
    }
  } catch {
    // A log we cannot rotate is not worth stopping for.
  }
}

function log(message) {
  try {
    appendFileSync(LOG_FILE, `${new Date().toISOString()} alerts ${message}\n`);
  } catch {
    // Nothing to do if the log cannot be written.
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, file);
}

function loadState() {
  const data = readJson(STATE_FILE, {});
  return {
    serviceStates: data.serviceStates && typeof data.serviceStates === "object" ? data.serviceStates : {},
    pids: data.pids && typeof data.pids === "object" ? data.pids : {},
    pidCrashed: data.pidCrashed && typeof data.pidCrashed === "object" ? data.pidCrashed : {},
    powerRecordId: Number(data.powerRecordId) || 0,
    lastSent: data.lastSent && typeof data.lastSent === "object" ? data.lastSent : {},
    downSeen: data.downSeen && typeof data.downSeen === "object" ? data.downSeen : {},
    offline: Boolean(data.offline),
    failedChecks: Number(data.failedChecks) || 0,
    diskLow: Array.isArray(data.diskLow) ? data.diskLow : [],
  };
}

let config = normaliseConfig(readJson(CONFIG_FILE, null) || defaultConfig());
let history = Array.isArray(readJson(HISTORY_FILE, [])) ? readJson(HISTORY_FILE, []) : [];
let subscriptions = Array.isArray(readJson(SUBSCRIPTIONS_FILE, [])) ? readJson(SUBSCRIPTIONS_FILE, []) : [];
let state = loadState();
const vapid = loadVapid(VAPID_FILE);

if (!existsSync(CONFIG_FILE)) writeJson(CONFIG_FILE, config);
if (!existsSync(HISTORY_FILE)) writeJson(HISTORY_FILE, []);
if (!existsSync(STATE_FILE)) writeJson(STATE_FILE, state);

function saveConfig() {
  writeJson(CONFIG_FILE, config);
}

function saveHistory() {
  history = history.slice(0, 200);
  writeJson(HISTORY_FILE, history);
}

function saveState() {
  writeJson(STATE_FILE, state);
}

function saveSubscriptions() {
  writeJson(SUBSCRIPTIONS_FILE, subscriptions);
}

function loadInternalToken() {
  const saved = readJson(INTERNAL_FILE, null);
  if (saved && typeof saved.token === "string" && saved.token.length >= 32) return saved.token;
  const token = randomBytes(32).toString("base64url");
  writeJson(INTERNAL_FILE, { token });
  return token;
}

const INTERNAL_TOKEN = loadInternalToken();

/* ---------- login attempts ---------- */

const attempts = new Map();

function attemptState(key, now = Date.now()) {
  const item = attempts.get(key);
  if (!item) return { blocked: false };
  if (item.lockUntil && item.lockUntil > now) {
    return { blocked: true, retryAfter: Math.ceil((item.lockUntil - now) / 1000) };
  }
  if (now - item.first > LOGIN_WINDOW_MS) {
    attempts.delete(key);
    return { blocked: false };
  }
  return { blocked: false, count: item.count };
}

function failedAttempt(key, now = Date.now()) {
  const item = attempts.get(key);
  if (!item || now - item.first > LOGIN_WINDOW_MS) {
    attempts.set(key, { first: now, count: 1, lockUntil: 0 });
    return { locked: false, count: 1 };
  }
  item.count += 1;
  if (item.count >= MAX_LOGIN_TRIES) {
    item.lockUntil = now + LOGIN_LOCK_MS;
    item.count = MAX_LOGIN_TRIES;
    return { locked: true, retryAfter: Math.ceil(LOGIN_LOCK_MS / 1000) };
  }
  return { locked: false, count: item.count };
}

/* ---------- sessions ---------- */

const sessions = new Map();

function cookieValue(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function sessionFor(req) {
  const id = cookieValue(req, "alerts_session");
  if (!id) return null;
  const item = sessions.get(id);
  if (!item) return null;
  const now = Date.now();
  if (now - item.lastSeen > SESSION_MS) {
    sessions.delete(id);
    return null;
  }
  item.lastSeen = now;
  return { id, csrf: item.csrf };
}

function sessionCookie(id) {
  return `alerts_session=${id}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.floor(SESSION_MS / 1000)}`;
}

function newSession() {
  const id = randomBytes(32).toString("base64url");
  const csrf = randomBytes(32).toString("base64url");
  sessions.set(id, { lastSeen: Date.now(), csrf });
  return { id, csrf };
}

function sameToken(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function readHashFile() {
  try {
    const data = JSON.parse(readFileSync(HASH_FILE, "utf8"));
    if (!data || data.algo !== "scrypt" || typeof data.salt !== "string" || typeof data.hash !== "string") return null;
    if (!Number.isInteger(data.N) || data.N < 1024 || data.N > 1 << 20) return null;
    if (!Number.isInteger(data.r) || data.r < 1 || data.r > 32) return null;
    if (!Number.isInteger(data.p) || data.p < 1 || data.p > 16) return null;
    if (!Number.isInteger(data.keylen) || data.keylen < 16 || data.keylen > 128) return null;
    return data;
  } catch {
    return null;
  }
}

function checkPin(pin, data) {
  try {
    const salt = Buffer.from(data.salt, "base64");
    const expected = Buffer.from(data.hash, "base64");
    const actual = scryptSync(Buffer.from(pin, "utf8"), salt, data.keylen, { N: data.N, r: data.r, p: data.p });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/* ---------- request plumbing ---------- */

function pathOf(url) {
  const cut = String(url || "/").split("?")[0].split("#")[0];
  try {
    const decoded = decodeURIComponent(cut);
    return decoded.startsWith("/") ? decoded : null;
  } catch {
    return null;
  }
}

function queryValue(req, name) {
  try {
    return new URL(req.url, "http://localhost").searchParams.get(name);
  } catch {
    return null;
  }
}

function headers(extra = {}) {
  return {
    ...securityHeaders(),
    "Content-Security-Policy": CSP,
    "Cache-Control": "no-store, no-cache, must-revalidate",
    ...extra,
  };
}

function sendJson(res, status, body, extra = {}) {
  res.writeHead(status, headers({ "Content-Type": "application/json; charset=utf-8", ...extra }));
  res.end(JSON.stringify(body));
}

function sendHtml(res, status, body, extra = {}) {
  res.writeHead(status, headers({ "Content-Type": "text/html; charset=utf-8", ...extra }));
  res.end(body);
}

function sendText(res, status, body, extra = {}) {
  res.writeHead(status, headers({ "Content-Type": "text/plain; charset=utf-8", ...extra }));
  res.end(body);
}

function sendRedirect(res, location, extra = {}) {
  res.writeHead(303, headers({ Location: location, ...extra }));
  res.end();
}

function sendNotFound(res) {
  sendText(res, 404, "Not found.");
}

async function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > MAX_BODY) {
        reject(new Error("too_large"));
        req.destroy();
      }
    });
    req.on("end", () => resolveBody(body));
    req.on("error", reject);
  });
}

function parseForm(body) {
  const out = {};
  for (const pair of String(body).split("&")) {
    if (!pair) continue;
    const index = pair.indexOf("=");
    const key = index < 0 ? pair : pair.slice(0, index);
    const value = index < 0 ? "" : pair.slice(index + 1);
    try {
      out[decodeURIComponent(key.replace(/\+/g, " "))] = decodeURIComponent(value.replace(/\+/g, " "));
    } catch {
      // Ignore a malformed field.
    }
  }
  return out;
}

async function sendFile(res, file, type, req, extra = {}) {
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a file");
    res.writeHead(200, headers({
      "Content-Type": type,
      "Cache-Control": "no-cache",
      ...(String(req.url || "").split("?")[0] === "/sw.js" ? { "Service-Worker-Allowed": "/" } : {}),
      ...extra,
    }));
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(file).pipe(res);
  } catch {
    sendNotFound(res);
  }
}

function expectedHost(req) {
  const host = hostName(req);
  return host === "alerts.marko.win" || host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

const limiter = createLimiter({
  burstLimit: 40,
  burstWindowMs: 10 * 1000,
  sustainedLimit: 240,
  sustainedWindowMs: 60 * 1000,
});

function authFor(req) {
  return sessionFor(req);
}

function refreshCookie(session, extra = {}) {
  return { "Set-Cookie": sessionCookie(session.id), ...extra };
}

/* ---------- channel sends ---------- */

async function sendDiscord(event) {
  const url = config.channels.discord.url;
  if (!url) return false;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(discordBody(event)),
      signal: AbortSignal.timeout(10000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function sendWebhook(event) {
  const channel = config.channels.webhook;
  if (!channel.url) return false;
  const headersOut = { "Content-Type": "application/json" };
  if (channel.headerName && channel.headerValue) headersOut[channel.headerName] = channel.headerValue;
  try {
    const response = await fetch(channel.url, {
      method: channel.method,
      headers: headersOut,
      body: JSON.stringify(webhookBody(event)),
      signal: AbortSignal.timeout(10000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function pushPayload(event) {
  return {
    kind: event.kind,
    service: event.service,
    state: event.state,
    time: event.time,
    title: "alerts.marko.win",
    body: `${EVENT_LABELS[event.kind] || event.kind}: ${event.service} — ${event.message}`,
    url: "https://alerts.marko.win/",
  };
}

function wants(channel, kind, options) {
  if (options.only) return options.only === channel;
  if (options.force) return Boolean(config.channels[channel].enabled);
  return Boolean(config.channels[channel].enabled) && config.channels[channel].kinds.includes(kind);
}

async function emitEvent(input, options = {}) {
  const event = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    time: formatTime(),
    kind: input.kind,
    service: input.service || "alerts.marko.win",
    state: input.state || null,
    message: String(input.message || "").slice(0, 280),
  };

  if (!options.force) {
    // A recovery is never held back by the five minute window: if a down
    // message went out, its up message must follow it.
    if (event.kind === "service_up") {
      if (!state.downSeen[event.service]) return null;
    } else if (!shouldEmit(event, state.lastSent, Date.now(), COOLDOWN_MS)) {
      return null;
    }
    if (event.kind === "service_down") state.downSeen[event.service] = true;
    if (event.kind === "service_up") delete state.downSeen[event.service];
    state.lastSent[eventKey(event)] = Date.now();
    saveState();
  }

  const jobs = [];
  if (wants("push", event.kind, options)) {
    jobs.push(sendPushAll(subscriptions, pushPayload(event), vapid)
      .then((result) => ({ channel: "push", ok: result.delivered > 0, removed: result.removed }))
      .catch(() => ({ channel: "push", ok: false })));
  }
  if (wants("discord", event.kind, options)) {
    jobs.push(sendDiscord(event).then((ok) => ({ channel: "discord", ok })));
  }
  if (wants("webhook", event.kind, options)) {
    jobs.push(sendWebhook(event).then((ok) => ({ channel: "webhook", ok })));
  }

  const results = await Promise.allSettled(jobs);
  const delivered = [];
  for (const result of results) {
    if (result.status === "fulfilled" && result.value.ok) delivered.push(result.value.channel);
  }

  const entry = historyEntry(event, delivered);
  history.unshift(entry);
  saveHistory();
  log(`event ${event.kind} ${event.service} channels=${delivered.join(",") || "none"}`);
  return entry;
}

/* ---------- service checks ---------- */

const PUBLIC_CHECKS = [
  { key: "api", name: SERVICE_NAMES.api, url: "https://api.marko.win/v1/health" },
  { key: "status", name: SERVICE_NAMES.status, url: "https://status.marko.win/health" },
  { key: "tester", name: SERVICE_NAMES.tester, url: "https://tester.marko.win/health" },
  { key: "alerts", name: SERVICE_NAMES.alerts, url: "https://alerts.marko.win/health" },
];

async function checkPublic(service) {
  const started = Date.now();
  try {
    const response = await fetch(service.url, {
      redirect: "follow",
      headers: { Accept: "application/json", "User-Agent": "alerts.marko.win/1.0" },
      signal: AbortSignal.timeout(3000),
    });
    const ms = Date.now() - started;
    if (!response.ok) {
      response.body?.cancel().catch(() => {});
      return { ...service, state: "down", code: response.status, ms, detail: `HTTP ${response.status}` };
    }
    response.body?.cancel().catch(() => {});
    return { ...service, state: ms > 2000 ? "degraded" : "up", code: response.status, ms, detail: `HTTP ${response.status}` };
  } catch (error) {
    const timeout = error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      ...service,
      state: timeout ? "down" : "unknown",
      code: null,
      ms: Date.now() - started,
      detail: timeout ? "no answer in 3 s" : "check could not run",
    };
  }
}

let servicesPolling = false;

async function pollServices(initial = false) {
  if (servicesPolling) return;
  servicesPolling = true;
  try {
    let base = null;
    try {
      base = await getServices();
    } catch {
      base = null;
    }
    const known = new Map((base && Array.isArray(base.services) ? base.services : []).map((row) => [row.key, row]));
    const github = known.get("github") || { key: "github", name: "github api", state: "unknown", code: null, detail: "check could not run" };
    const marko = known.get("markowin") || { key: "markowin", name: "marko.win", state: "unknown", code: null, detail: "check could not run" };
    const others = await Promise.all(PUBLIC_CHECKS.map(checkPublic));
    const list = [github, marko, ...others];

    const previous = state.serviceStates || {};
    if (initial || !Object.keys(previous).length) {
      state.serviceStates = Object.fromEntries(list.map((service) => [service.key, service.state]));
    } else {
      for (const change of stateChanges(previous, list)) {
        await emitEvent(change);
      }
      state.serviceStates = Object.fromEntries(list.map((service) => [service.key, service.state]));
    }

    const reachable = list.some((service) => service.state === "up" || service.state === "degraded");
    if (!reachable) {
      state.failedChecks += 1;
      if (state.failedChecks >= 3 && !state.offline) {
        state.offline = true;
        await emitEvent({
          kind: "server_offline",
          service: "server",
          state: "offline",
          message: "all public service checks failed for three checks",
        });
      }
    } else {
      state.failedChecks = 0;
      if (state.offline) {
        state.offline = false;
        await emitEvent({
          kind: "server_online",
          service: "server",
          state: "online",
          message: "a public service check answered again",
        });
      }
    }
    saveState();
  } catch {
    log("service check failed");
  } finally {
    servicesPolling = false;
  }
}

/* ---------- process crash checks ---------- */

let pidPolling = false;
let pidWarned = false;

function portScript() {
  return "Get-NetTCPConnection -State Listen -LocalPort 8080,9022,9025,9030,9035 -ErrorAction SilentlyContinue | Select-Object LocalPort,OwningProcess | ConvertTo-Json -Compress";
}

async function readPorts() {
  try {
    const { stdout } = await execFileAsync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", portScript()], {
      timeout: 15000,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    });
    const text = String(stdout || "").replace(/^\uFEFF/, "").trim();
    if (!text) return {};
    const parsed = JSON.parse(text);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const out = {};
    for (const row of rows) {
      if (!row || !row.LocalPort) continue;
      out[String(row.LocalPort)] = Number(row.OwningProcess) || null;
    }
    return out;
  } catch {
    if (!pidWarned) {
      pidWarned = true;
      log("process check is not available");
    }
    return null;
  }
}

async function pollPids(initial = false) {
  if (pidPolling) return;
  pidPolling = true;
  try {
    const ports = await readPorts();
    if (!ports) return;
    const previous = state.pids || {};
    const first = initial || !Object.keys(previous).length;
    const next = {};
    for (const [key, port] of Object.entries(SERVICE_PORTS)) {
      const name = SERVICE_NAMES[key];
      const oldPid = previous[key] || null;
      const nowPid = ports[String(port)] || null;
      next[key] = nowPid;
      if (first) continue;
      if (oldPid && !nowPid) {
        state.pidCrashed[key] = true;
        await emitEvent({ kind: "service_crashed", service: name, state: "down", message: `process on port ${port} exited` });
      } else if (oldPid && nowPid && oldPid !== nowPid) {
        state.pidCrashed[key] = false;
        await emitEvent({ kind: "service_crashed", service: name, state: "down", message: `process on port ${port} exited` });
        await emitEvent({ kind: "service_restarted", service: name, state: "up", message: `process on port ${port} restarted` });
      } else if (!oldPid && nowPid && state.pidCrashed[key]) {
        state.pidCrashed[key] = false;
        await emitEvent({ kind: "service_restarted", service: name, state: "up", message: `process on port ${port} restarted` });
      }
    }
    state.pids = next;
    saveState();
  } catch {
    log("process poll failed");
  } finally {
    pidPolling = false;
  }
}

/* ---------- power event log ---------- */

const POWER_IDS = [41, 42, 107, 109, 1074, 6005, 6006, 6008];

function powerScript() {
  return [
    "$events = Get-WinEvent -FilterHashtable @{LogName='System'; Id=41,42,107,109,1074,6005,6006,6008} -MaxEvents 30 -ErrorAction SilentlyContinue |",
    "Select-Object RecordId,Id,@{Name='time';Expression={$_.TimeCreated.ToUniversalTime().ToString('o')}},ProviderName,Message;",
    "if ($events) { $events | ConvertTo-Json -Compress } else { '[]' }",
  ].join(" ");
}

function powerKind(id, message) {
  const text = String(message || "").toLowerCase();
  if (id === 41) {
    return /dirty|without cleanly shutting down/.test(text)
      ? { kind: "power_dirty_shutdown", label: "dirty shutdown, possible kernel power loss" }
      : { kind: "power_kernel_power_loss", label: "kernel power loss" };
  }
  if (id === 6008) return { kind: "power_unexpected_shutdown", label: "unexpected shutdown" };
  if (id === 1074) {
    return /restart|reboot|restarting|restarted/.test(text)
      ? { kind: "power_planned_restart", label: "planned restart" }
      : { kind: "power_planned_shutdown", label: "planned shutdown" };
  }
  if (id === 109 || id === 6006) return { kind: "power_planned_shutdown", label: "planned shutdown" };
  if (id === 42) return { kind: "power_sleep", label: "sleep" };
  if (id === 107) return { kind: "power_resume", label: "resume" };
  if (id === 6005) return { kind: "power_resume", label: "event log started" };
  return null;
}

let powerPolling = false;

async function pollPower() {
  if (powerPolling) return;
  powerPolling = true;
  try {
    let stdout;
    try {
      ({ stdout } = await execFileAsync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", powerScript()], {
        timeout: 10000,
        windowsHide: true,
        maxBuffer: 512 * 1024,
      }));
    } catch {
      log("power log read failed");
      return;
    }
    const text = String(stdout || "").replace(/^\uFEFF/, "").trim();
    if (!text) return;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const events = (Array.isArray(parsed) ? parsed : [parsed]).filter((item) => item && item.RecordId);
    if (!events.length) return;
    const maxId = Math.max(...events.map((item) => Number(item.RecordId) || 0));
    if (!state.powerRecordId) {
      state.powerRecordId = maxId;
      saveState();
      return;
    }
    const fresh = events
      .filter((item) => Number(item.RecordId) > state.powerRecordId)
      .sort((a, b) => Number(a.RecordId) - Number(b.RecordId));
    for (const item of fresh) {
      const mapped = powerKind(Number(item.Id), item.Message);
      if (!mapped) continue;
      await emitEvent({
        kind: mapped.kind,
        service: "server",
        state: mapped.kind,
        message: `${mapped.label} (event ${item.Id})`,
      });
    }
    state.powerRecordId = Math.max(state.powerRecordId, maxId);
    saveState();
  } finally {
    powerPolling = false;
  }
}

/* ---------- health checks ---------- */

let lastCpu = cpus();
let cpuHighSince = 0;
let cpuAlerted = false;
let diskBaseline = false;
let memoryBaseline = false;
let diskPolling = false;

async function pollDisk() {
  if (diskPolling) return;
  diskPolling = true;
  try {
    const script = "Get-CimInstance Win32_LogicalDisk -Filter \"DriveType=3\" -ErrorAction SilentlyContinue | Select-Object DeviceID,FreeSpace,Size | ConvertTo-Json -Compress";
    const { stdout } = await execFileAsync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", script], {
      timeout: 8000,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    });
    const text = String(stdout || "").replace(/^\uFEFF/, "").trim();
    if (!text) return;
    const parsed = JSON.parse(text);
    const drives = Array.isArray(parsed) ? parsed : [parsed];
    const low = [];
    for (const drive of drives) {
      const size = Number(drive.Size);
      const free = Number(drive.FreeSpace);
      if (!size || !free && free !== 0) continue;
      const percent = (free / size) * 100;
      if (percent < config.thresholds.diskFreePercent) low.push(`${drive.DeviceID} ${Math.round(percent)}% free`);
    }
    const previous = new Set(state.diskLow || []);
    if (!diskBaseline) {
      state.diskLow = low;
    } else {
      for (const item of low) {
        if (!previous.has(item)) {
          await emitEvent({
            kind: "disk_low",
            service: `disk ${item.split(" ")[0]}`,
            state: "low",
            message: `${item} is below ${config.thresholds.diskFreePercent}%`,
          });
        }
      }
      state.diskLow = low;
    }
    diskBaseline = true;
    saveState();
  } catch {
    // A drive check that cannot run is reported by the normal service checks.
  } finally {
    diskPolling = false;
  }
}

async function pollHealth() {
  const used = 100 * (1 - freemem() / totalmem());
  if (!memoryBaseline) {
    state.memoryHigh = used >= config.thresholds.memoryPercent;
  } else if (used >= config.thresholds.memoryPercent && !state.memoryHigh) {
    state.memoryHigh = true;
    await emitEvent({
      kind: "memory_high",
      service: "server",
      state: "high",
      message: `memory use is ${Math.round(used)}%, above ${config.thresholds.memoryPercent}%`,
    });
  } else if (used < config.thresholds.memoryPercent && state.memoryHigh) {
    state.memoryHigh = false;
  }
  memoryBaseline = true;
  saveState();
}

function sampleCpu() {
  const next = cpus();
  let idle = 0;
  let total = 0;
  for (let index = 0; index < Math.min(next.length, lastCpu.length); index += 1) {
    const a = lastCpu[index].times;
    const b = next[index].times;
    idle += b.idle - a.idle;
    total += b.user - a.user + b.nice - a.nice + b.sys - a.sys + b.irq - a.irq + b.idle - a.idle;
  }
  lastCpu = next;
  const percent = total > 0 ? 100 * (1 - idle / total) : 0;
  if (percent >= config.thresholds.cpuPercent) {
    if (!cpuHighSince) cpuHighSince = Date.now();
    const sustained = (Date.now() - cpuHighSince) / 1000 >= config.thresholds.cpuSustainedSeconds;
    if (sustained && !cpuAlerted) {
      cpuAlerted = true;
      void emitEvent({
        kind: "cpu_high",
        service: "server",
        state: "high",
        message: `cpu use is ${Math.round(percent)}%, above ${config.thresholds.cpuPercent}% for ${config.thresholds.cpuSustainedSeconds} s`,
      });
    }
  } else {
    cpuHighSince = 0;
    cpuAlerted = false;
  }
}

/* ---------- API ---------- */

function overview(session) {
  return {
    ok: true,
    csrf: session.csrf,
    config: publicChannelConfig(config),
    thresholds: config.thresholds,
    eventKinds: EVENT_KINDS.map((kind) => ({ key: kind, label: EVENT_LABELS[kind] })),
    history: history.slice(0, 200),
    pushCount: subscriptions.length,
    vapidPublicKey: vapid.publicKey,
    now: formatTime(),
  };
}

async function saveChannelConfig(payload) {
  const input = payload && typeof payload === "object" ? payload : {};
  const channels = input.channels && typeof input.channels === "object" ? input.channels : {};
  const next = JSON.parse(JSON.stringify(config));

  if (channels.push && typeof channels.push === "object") {
    next.channels.push.enabled = Boolean(channels.push.enabled);
    if (Array.isArray(channels.push.kinds)) next.channels.push.kinds = channels.push.kinds;
  }
  if (channels.discord && typeof channels.discord === "object") {
    next.channels.discord.enabled = Boolean(channels.discord.enabled);
    if (Array.isArray(channels.discord.kinds)) next.channels.discord.kinds = channels.discord.kinds;
    if (typeof channels.discord.url === "string" && channels.discord.url.trim()) {
      if (!isHttpUrl(channels.discord.url)) throw new Error("The Discord webhook URL is not valid.");
      next.channels.discord.url = channels.discord.url.trim();
    }
    if (channels.discord.clear === true) next.channels.discord.url = "";
  }
  if (channels.webhook && typeof channels.webhook === "object") {
    next.channels.webhook.enabled = Boolean(channels.webhook.enabled);
    if (Array.isArray(channels.webhook.kinds)) next.channels.webhook.kinds = channels.webhook.kinds;
    if (["POST", "PUT", "PATCH"].includes(channels.webhook.method)) next.channels.webhook.method = channels.webhook.method;
    if (typeof channels.webhook.headerName === "string") next.channels.webhook.headerName = channels.webhook.headerName;
    if (typeof channels.webhook.headerValue === "string" && channels.webhook.headerValue) {
      next.channels.webhook.headerValue = channels.webhook.headerValue;
    }
    if (typeof channels.webhook.url === "string" && channels.webhook.url.trim()) {
      if (!isHttpUrl(channels.webhook.url)) throw new Error("The webhook URL is not valid.");
      next.channels.webhook.url = channels.webhook.url.trim();
    }
    if (channels.webhook.clear === true) next.channels.webhook.url = "";
  }
  if (input.thresholds && typeof input.thresholds === "object") {
    next.thresholds = { ...next.thresholds, ...input.thresholds };
  }

  config = normaliseConfig(next);
  saveConfig();
  diskBaseline = false;
  memoryBaseline = false;
  state.diskLow = [];
  cpuHighSince = 0;
  cpuAlerted = false;
  saveState();
  return config;
}

function validSubscription(value) {
  if (!value || typeof value !== "object") return false;
  if (!/^https:\/\//i.test(String(value.endpoint || ""))) return false;
  if (!value.keys || typeof value.keys.p256dh !== "string" || typeof value.keys.auth !== "string") return false;
  try {
    return Buffer.from(value.keys.p256dh, "base64url").length === 65 && Buffer.from(value.keys.auth, "base64url").length === 16;
  } catch {
    return false;
  }
}

/* ---------- pages ---------- */

async function loginPage(error) {
  let html = readFileSync(join(ROOT, "login.html"), "utf8");
  const message = error ? `<p class="notice notice-error" role="alert">${error}</p>` : "";
  return html.replace("<!--ERROR-->", message);
}

function dashboardPage() {
  return readFileSync(join(ROOT, "index.html"), "utf8");
}

/* ---------- handler ---------- */

async function handler(req, res) {
  const method = req.method || "GET";
  const path = pathOf(req.url);

  if (!hostAllowed(req) || !expectedHost(req)) {
    sendText(res, 421, "This host is not served here.");
    return;
  }
  if (!originAllowed(req)) {
    sendText(res, 403, "This origin is not allowed.");
    return;
  }
  if (String(req.url || "").length > MAX_URL_LENGTH) {
    sendText(res, 414, "The address is too long.");
    return;
  }

  const key = clientKey(req);
  const verdict = limiter.check(key);
  if (!verdict.ok) {
    res.writeHead(429, headers({ "Retry-After": String(verdict.retryAfter), "Content-Type": "text/plain; charset=utf-8" }));
    res.end("Too many requests. Try again later.");
    return;
  }

  if (method === "GET" || method === "HEAD") {
    if (path === "/health") {
      sendJson(res, 200, { ok: true, service: "alerts.marko.win", status: "up", version: VERSION, uptime: Math.round(process.uptime()) });
      return;
    }
    if (path === "/api/public/summary") {
      sendJson(res, 200, {
        ok: true,
        service: {
          name: "alerts.marko.win",
          state: "up",
          version: VERSION,
          uptime: Math.round(process.uptime()),
          port: PORT,
          latestEvent: history[0] || null,
          pushCount: subscriptions.length,
        },
      });
      return;
    }
    if (path === "/api/public/channels") {
      sendJson(res, 200, { ok: true, channels: publicChannelConfig(config) });
      return;
    }
    if (path === "/api/public/events") {
      const raw = queryValue(req, "limit");
      const limit = raw === null ? 20 : Math.min(200, Math.max(1, Number.parseInt(raw, 10) || 20));
      const events = history.slice(0, limit);
      sendJson(res, 200, { ok: true, count: events.length, events });
      return;
    }
    if (path === "/") {
      const session = authFor(req);
      if (session) sendHtml(res, 200, dashboardPage(), refreshCookie(session));
      else sendHtml(res, 200, await loginPage(""));
      return;
    }
    if (path === "/login") {
      if (authFor(req)) sendRedirect(res, "/");
      else sendHtml(res, 200, await loginPage(""));
      return;
    }
    if (path === "/api/overview") {
      const session = authFor(req);
      if (!session) {
        sendJson(res, 401, { ok: false, error: { code: "unauthorized", message: "Sign in first." } });
        return;
      }
      sendJson(res, 200, overview(session), refreshCookie(session));
      return;
    }

    const files = new Map([
      ["/site.css", [join(REPO, "shared/site.css"), "text/css; charset=utf-8"]],
      ["/overlay.js", [join(REPO, "shared/overlay.js"), "text/javascript; charset=utf-8"]],
      ["/favicon.svg", [join(REPO, "shared/favicon.svg"), "image/svg+xml"]],
      ["/favicon-32.png", [join(REPO, "shared/favicon-32.png"), "image/png"]],
      ["/assets/figtree-latin.woff2", [join(REPO, "shared/assets/figtree-latin.woff2"), "font/woff2"]],
      ["/alerts.js", [join(ROOT, "alerts.js"), "text/javascript; charset=utf-8"]],
      ["/login.js", [join(ROOT, "login.js"), "text/javascript; charset=utf-8"]],
      ["/sw.js", [join(ROOT, "sw.js"), "text/javascript; charset=utf-8"]],
    ]);
    const entry = files.get(path);
    if (!entry) {
      sendNotFound(res);
      return;
    }
    await sendFile(res, entry[0], entry[1], req);
    return;
  }

  if (method !== "POST") {
    res.writeHead(405, headers({ Allow: "GET, HEAD, POST", "Content-Type": "text/plain; charset=utf-8" }));
    res.end("Only GET, HEAD and POST are allowed.");
    return;
  }
  if (!hasRequestBody(req)) {
    sendText(res, 413, "A request body is required.");
    return;
  }

  let body;
  try {
    body = await readBody(req);
  } catch {
    sendText(res, 413, "The request is too large.");
    return;
  }

  if (path === "/internal/test") {
    if (!sameToken(String(req.headers["x-alerts-internal"] || ""), INTERNAL_TOKEN)) {
      sendJson(res, 401, { ok: false, error: { code: "unauthorized", message: "The request was refused." } });
      return;
    }
    let payload = {};
    try {
      payload = body.trim() ? JSON.parse(body) : {};
    } catch {
      sendJson(res, 400, { ok: false, error: { code: "bad_request", message: "The request was not understood." } });
      return;
    }
    const channel = payload && typeof payload.channel === "string" ? payload.channel : "";
    if (channel && !["push", "discord", "webhook"].includes(channel)) {
      sendJson(res, 400, { ok: false, error: { code: "bad_channel", message: "That channel does not exist." } });
      return;
    }
    const entry = await emitEvent({
      kind: "test",
      service: "alerts.marko.win",
      state: "test",
      message: "api test event",
    }, { force: true, only: channel || undefined });
    sendJson(res, 200, {
      ok: true,
      channels: entry ? entry.channels : [],
      message: entry && entry.channels.length ? `sent to ${entry.channels.join(", ")}` : "no channel received the test",
    });
    return;
  }

  if (path === "/login") {
    const attempt = attemptState(key);
    if (attempt.blocked) {
      log(`blocked pin attempt from ${key}`);
      sendHtml(res, 429, await loginPage("too many wrong tries, try again in 15 minutes."), { "Retry-After": String(attempt.retryAfter || 1) });
      return;
    }
    const pin = parseForm(body).pin || "";
    const hash = readHashFile();
    if (!hash) {
      sendHtml(res, 503, await loginPage("sign in is not available."));
      return;
    }
    if (!/^\d{6}$/.test(pin) || !checkPin(pin, hash)) {
      const state = failedAttempt(key);
      log(`failed pin from ${key}`);
      if (state.locked) {
        sendHtml(res, 429, await loginPage("too many wrong tries, try again in 15 minutes."), { "Retry-After": String(state.retryAfter || 900) });
        return;
      }
      sendHtml(res, 401, await loginPage("the pin is not correct."));
      return;
    }
    attempts.delete(key);
    const session = newSession();
    sendRedirect(res, "/", { "Set-Cookie": sessionCookie(session.id) });
    return;
  }

  const session = authFor(req);
  if (!session) {
    sendJson(res, 401, { ok: false, error: { code: "unauthorized", message: "Sign in first." } });
    return;
  }
  if (!sameToken(String(req.headers["x-csrf"] || ""), session.csrf)) {
    sendJson(res, 403, { ok: false, error: { code: "bad_csrf", message: "The request was refused." } });
    return;
  }

  if (path === "/api/logout") {
    sessions.delete(session.id);
    sendRedirect(res, "/login", { "Set-Cookie": "alerts_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0" });
    return;
  }

  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    sendJson(res, 400, { ok: false, error: { code: "bad_request", message: "The request was not understood." } });
    return;
  }

  if (path === "/api/config") {
    try {
      await saveChannelConfig(payload);
      sendJson(res, 200, { ok: true, config: publicChannelConfig(config), thresholds: config.thresholds }, refreshCookie(session));
    } catch (error) {
      sendJson(res, 400, { ok: false, error: { code: "bad_config", message: error.message } }, refreshCookie(session));
    }
    return;
  }

  if (path === "/api/subscribe") {
    const subscription = payload && payload.subscription;
    if (!validSubscription(subscription)) {
      sendJson(res, 400, { ok: false, error: { code: "bad_subscription", message: "This browser subscription is not valid." } }, refreshCookie(session));
      return;
    }
    const endpoint = subscription.endpoint;
    subscriptions = subscriptions.filter((item) => item.endpoint !== endpoint);
    subscriptions.push(subscription);
    subscriptions = subscriptions.slice(-50);
    saveSubscriptions();
    sendJson(res, 200, { ok: true, count: subscriptions.length }, refreshCookie(session));
    return;
  }

  if (path === "/api/test" || path === "/api/test-all") {
    const channel = path === "/api/test" ? String(payload.channel || "") : "";
    if (channel && !["push", "discord", "webhook"].includes(channel)) {
      sendJson(res, 400, { ok: false, error: { code: "bad_channel", message: "That channel does not exist." } }, refreshCookie(session));
      return;
    }
    const entry = await emitEvent({
      kind: "test",
      service: "alerts.marko.win",
      state: "test",
      message: "manual test from the alerts page",
    }, { force: true, only: channel || undefined });
    sendJson(res, 200, {
      ok: true,
      channels: entry ? entry.channels : [],
      message: entry && entry.channels.length ? `sent to ${entry.channels.join(", ")}` : "no channel received the test",
    }, refreshCookie(session));
    return;
  }

  sendNotFound(res);
}

const server = createServer((req, res) => {
  handler(req, res).catch(() => {
    if (!res.headersSent) sendText(res, 500, "The request failed.");
    else res.destroy();
  });
});

server.headersTimeout = 8000;
server.requestTimeout = 20000;
server.timeout = 25000;
server.keepAliveTimeout = 5000;
server.maxHeadersCount = 64;
server.maxConnections = 120;
server.on("clientError", (_error, socket) => {
  try {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  } catch {
    socket.destroy();
  }
});
server.on("error", (error) => {
  log(`port ${PORT}: ${error.code === "EADDRINUSE" ? "already in use" : error.message}`);
});

rotateLog();

server.listen(PORT, BIND, () => {
  log(`listening on ${BIND}:${PORT}`);
  console.log(`alerts: http://${BIND}:${PORT} (loopback only)`);
  setTimeout(() => pollServices(true), 3000);
  setTimeout(() => pollPids(true), 2500);
  setTimeout(() => pollPower(), 4000);
  setTimeout(() => pollDisk(), 5000);
  setTimeout(() => pollHealth(), 6000);
  setInterval(() => pollServices(), 15000);
  setInterval(() => pollPids(), 10000);
  setInterval(() => pollPower(), 20000);
  setInterval(() => pollDisk(), 60000);
  setInterval(() => pollHealth(), 15000);
  setInterval(sampleCpu, 5000);
});
