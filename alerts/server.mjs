// alerts.marko.win: one independent service on port 9035. It reads service
// checks, Windows power and service events, and server health. It sends push,
// Discord and generic webhooks. Secrets stay in the data folder.

import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { stat } from "node:fs/promises";
import { timingSafeEqual, randomBytes, scryptSync } from "node:crypto";
import { cpus, totalmem, freemem, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_URL_LENGTH,
  clientKey,
  createLogger,
  createLimiter,
  hasRequestBody,
  hostAllowed,
  hostName,
  isFormRequest,
  isJsonRequest,
  isPublicHttpUrl,
  maskAddress,
  originAllowed,
  readTextBody,
  redact,
  securityHeaders,
} from "../security.mjs";
import { getServices } from "../shared/watch.mjs";
import {
  EVENT_KINDS,
  EVENT_LABELS,
  EVENT_LEVELS,
  LEVELS,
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
  stateChanges,
  webhookBody,
} from "./core.mjs";
import {
  CHANNELS,
  CHANNEL_LABELS,
  DEFAULT_RULES,
  describeRule,
  filterHistory,
  foldedFields,
  foldedMessage,
  frequencyKey,
  frequencyVerdict,
  highestLevel,
  newRuleId,
  normaliseDigests,
  normaliseQuietHours,
  normaliseRule,
  normaliseRules,
  nextDigestAt,
  quietWindow,
  ruleMatches,
  shouldSuppress,
  sinceFrom,
  summaryKey,
  suppressionCount,
} from "./rules.mjs";
import { loadVapid, sendPushAll } from "./push.mjs";

const execFileAsync = promisify(execFile);
const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)));
const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BIND = "127.0.0.1";
const PORT = Number(process.env.MARKO_PORT) || 9035;
const DATA = process.env.MARKO_ALERTS_DATA || join(ROOT, "data");
const LOG_FILE = process.env.MARKO_LOG || join(ROOT, "alerts.log");
const VERSION = "1.1.0";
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
const INBOUND_FILE = join(DATA, "inbound.json");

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

const log = createLogger(LOG_FILE, "alerts", LOG_MAX_BYTES);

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
    lastMs: data.lastMs && typeof data.lastMs === "object" ? data.lastMs : {},
    lastCode: data.lastCode && typeof data.lastCode === "object" ? data.lastCode : {},
    slowSeen: data.slowSeen && typeof data.slowSeen === "object" ? data.slowSeen : {},
    versions: data.versions && typeof data.versions === "object" ? data.versions : {},
    flaps: data.flaps && typeof data.flaps === "object" ? data.flaps : {},
    flapping: data.flapping && typeof data.flapping === "object" ? data.flapping : {},
    uptimeMilestones: data.uptimeMilestones && typeof data.uptimeMilestones === "object" ? data.uptimeMilestones : {},
    knownClients: Array.isArray(data.knownClients) ? data.knownClients : [],
    frequency: data.frequency && typeof data.frequency === "object" ? data.frequency : {},
    summaries: data.summaries && typeof data.summaries === "object" ? data.summaries : {},
    pending: {
      push: Array.isArray(data.pending && data.pending.push) ? data.pending.push : [],
      discord: Array.isArray(data.pending && data.pending.discord) ? data.pending.discord : [],
      webhook: Array.isArray(data.pending && data.pending.webhook) ? data.pending.webhook : [],
    },
    nextDigest: data.nextDigest && typeof data.nextDigest === "object" ? data.nextDigest : {},
    ruleStats: data.ruleStats && typeof data.ruleStats === "object" ? data.ruleStats : {},
    delivery: data.delivery && typeof data.delivery === "object" ? data.delivery : {},
  };
}

function loadConfig(raw) {
  const base = normaliseConfig(raw || defaultConfig());
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    ...base,
    rules: normaliseRules(source.rules === undefined ? DEFAULT_RULES : source.rules),
    digests: normaliseDigests(source.digests),
    quietHours: normaliseQuietHours(source.quietHours),
    groupSeconds: Math.min(60, Math.max(0, Math.round(Number(source.groupSeconds ?? 10)) || 0)),
  };
}

let config = loadConfig(readJson(CONFIG_FILE, null));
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
  history = history.slice(0, 500);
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

function loadInboundToken() {
  const saved = readJson(INBOUND_FILE, null);
  if (saved && typeof saved.token === "string" && saved.token.length >= 32) return saved.token;
  const token = randomBytes(32).toString("base64url");
  writeJson(INBOUND_FILE, { token });
  return token;
}

const INTERNAL_TOKEN = loadInternalToken();
const INBOUND_TOKEN = loadInboundToken();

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
  sendText(res, 404, "not found.");
}

function sendTooMany(res, retryAfter) {
  const seconds = String(Math.max(1, Math.min(3600, retryAfter || 1)));
  res.writeHead(429, headers({
    "Retry-After": seconds,
    "Content-Type": "text/plain; charset=utf-8",
  }));
  res.end("too many requests, try again later.");
}

function publicEvent(entry) {
  if (!entry) return null;
  const fields = { ...(entry.fields || {}) };
  for (const key of Object.keys(fields)) {
    if (/client|address/i.test(key)) fields[key] = maskAddress(fields[key]);
  }
  return { ...entry, fields };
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

const loginLimiter = createLimiter({ burstLimit: 10, burstWindowMs: 60 * 1000, sustainedLimit: 20, sustainedWindowMs: 15 * 60 * 1000 });
const testLimiter = createLimiter({ burstLimit: 5, burstWindowMs: 60 * 1000, sustainedLimit: 10, sustainedWindowMs: 15 * 60 * 1000 });
const inboundLimiter = createLimiter({ burstLimit: 10, burstWindowMs: 60 * 1000, sustainedLimit: 30, sustainedWindowMs: 15 * 60 * 1000 });
const changeLimiter = createLimiter({ burstLimit: 10, burstWindowMs: 60 * 1000, sustainedLimit: 30, sustainedWindowMs: 15 * 60 * 1000 });

function authFor(req) {
  return sessionFor(req);
}

function refreshCookie(session, extra = {}) {
  if (!session || !session.id) return { ...extra };
  return { "Set-Cookie": sessionCookie(session.id), ...extra };
}

/* ---------- channel sends ---------- */

function localTimeText(value = new Date()) {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
      timeZoneName: "short",
    }).format(value instanceof Date ? value : new Date(value));
  } catch {
    return formatTime(value);
  }
}

async function sendDiscord(event) {
  const url = config.channels.discord.url;
  if (!url) return { channel: "discord", ok: false, skipped: true, status: 0, error: "no url" };
  try {
    const body = discordBody(event, { host: hostname() });
    log(`discord request ${JSON.stringify(body)}`);
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const detail = response.ok ? "" : (await response.text().catch(() => "")).slice(0, 200);
    log(`discord response ${response.status}${detail ? ` ${detail}` : ""}`);
    return { channel: "discord", ok: response.ok, status: response.status, error: detail };
  } catch (error) {
    log(`discord request failed ${error && error.message ? error.message : "unknown"}`);
    return { channel: "discord", ok: false, status: 0, error: error && error.message ? error.message : "request failed" };
  }
}

async function sendWebhook(event) {
  const channel = config.channels.webhook;
  if (!channel.url) return { channel: "webhook", ok: false, skipped: true, status: 0, error: "no url" };
  const headersOut = { "Content-Type": "application/json" };
  if (channel.headerName && channel.headerValue) headersOut[channel.headerName] = channel.headerValue;
  try {
    const body = webhookBody(event, { host: hostname() });
    log(`webhook request ${JSON.stringify(body)}`);
    const response = await fetch(channel.url, {
      method: channel.method,
      headers: headersOut,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const detail = response.ok ? "" : (await response.text().catch(() => "")).slice(0, 200);
    log(`webhook response ${response.status}${detail ? ` ${detail}` : ""}`);
    return { channel: "webhook", ok: response.ok, status: response.status, error: detail };
  } catch (error) {
    log(`webhook request failed ${error && error.message ? error.message : "unknown"}`);
    return { channel: "webhook", ok: false, status: 0, error: error && error.message ? error.message : "request failed" };
  }
}

function pushPayload(event) {
  return {
    id: event.id,
    kind: event.kind,
    service: event.service,
    state: event.state,
    level: event.level,
    time: event.time,
    title: "alerts.marko.win",
    body: `${EVENT_LABELS[event.kind] || event.kind}: ${event.service} - ${event.message}`,
    fields: event.fields || {},
    url: "https://alerts.marko.win/",
  };
}

function isMuted(channel, kind, now = Date.now()) {
  return Number(config.mutes && config.mutes[kind] && config.mutes[kind][channel]) > now;
}

function maintenanceActive(now = Date.now()) {
  return Number(config.maintenance && config.maintenance.until) > now;
}

function channelState(channel, event, options = {}) {
  if (options.noChannels) return { send: false, reason: "internal" };
  if (options.only) return options.only === channel ? { send: true, reason: "" } : { send: false, reason: "another channel" };
  const selected = config.channels[channel];
  if (!selected || !selected.enabled) return { send: false, reason: "channel off" };
  if (isMuted(channel, event.kind)) return { send: false, reason: "muted" };
  if (maintenanceActive() && event.level !== "critical") return { send: false, reason: "maintenance" };
  if (options.force) return { send: true, reason: "" };
  if (!selected.kinds.includes(event.kind)) return { send: false, reason: "kind off" };
  return { send: true, reason: "" };
}

function makeEvent(input) {
  const level = LEVELS.includes(input.level) ? input.level : EVENT_LEVELS[input.kind] || "info";
  const fields = input.fields && typeof input.fields === "object" ? { ...input.fields } : {};
  const event = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    time: formatTime(),
    kind: input.kind,
    service: input.service || "alerts.marko.win",
    state: input.state || null,
    level,
    message: String(input.message || "").slice(0, 1000),
    url: input.url || "",
    port: input.port || null,
    httpCode: input.httpCode || null,
    responseMs: input.responseMs || null,
    uptime: input.uptime || null,
    fields,
  };
  if (!fields.service) fields.service = event.service;
  if (!fields.state && event.state) fields.state = event.state;
  fields.level = event.level;
  fields["event id"] = event.id;
  fields["local time"] = localTimeText();
  return event;
}

/* ---------- frequency rules ---------- */

function examineRules(event, channel, now) {
  if (event.kind === "test") return [];
  const out = [];
  for (const rule of config.rules) {
    if (!ruleMatches(rule, event, channel)) continue;
    const key = frequencyKey(rule, event, channel);
    const bucket = state.frequency[key] && typeof state.frequency[key] === "object" ? state.frequency[key] : {};
    const verdict = frequencyVerdict({
      stamps: Array.isArray(bucket.stamps) ? bucket.stamps : [],
      lastDeliveredAt: Number(bucket.lastDeliveredAt) || 0,
      maxCount: rule.maxCount,
      windowMinutes: rule.windowMinutes,
      cooldownMinutes: rule.cooldownMinutes,
      now,
    });
    out.push({ rule, key, verdict });
  }
  return out;
}

function noteOccurrence(check, now) {
  const bucket = state.frequency[check.key] || {};
  const windowMs = check.rule.windowMinutes * 60 * 1000;
  const stamps = (Array.isArray(bucket.stamps) ? bucket.stamps : [])
    .filter((stamp) => now - Number(stamp) < windowMs);
  stamps.push(now);
  bucket.stamps = stamps.slice(-200);
  state.frequency[check.key] = bucket;
}

function noteAccepted(check, now) {
  const bucket = state.frequency[check.key];
  if (bucket) bucket.lastDeliveredAt = now;
}

function recordSuppression(check, event, channel, now) {
  const rule = check.rule;
  const stats = state.ruleStats[rule.id] || { suppressed: 0, summaries: 0, lastAt: 0 };
  stats.suppressed = (Number(stats.suppressed) || 0) + 1;
  stats.lastAt = now;
  state.ruleStats[rule.id] = stats;

  const bucketKey = summaryKey(rule, event, channel);
  const bucket = state.summaries[bucketKey] || {
    id: newRuleId(),
    channel,
    ruleId: rule.id,
    ruleLabel: rule.label,
    ruleText: describeRule(rule),
    kind: event.kind,
    level: event.level,
    count: 0,
    firstAt: now,
    lastAt: now,
    dueAt: now + rule.windowMinutes * 60 * 1000,
    services: [],
    summary: rule.summary,
    critical: rule.critical,
    criticalMuted: false,
    maxCount: rule.maxCount,
    windowMinutes: rule.windowMinutes,
  };
  bucket.count = (Number(bucket.count) || 0) + 1;
  bucket.lastAt = now;
  bucket.level = highestLevel([bucket.level, event.level]);
  if (event.level === "critical" && rule.critical) bucket.criticalMuted = true;
  if (!bucket.services.includes(event.service)) bucket.services = [...bucket.services, event.service].slice(-20);
  state.summaries[bucketKey] = bucket;

  return {
    channel,
    ruleId: rule.id,
    rule: rule.label,
    ruleText: describeRule(rule),
    reason: check.verdict.reason,
    count: check.verdict.count,
    folded: bucket.count,
    firstAt: bucket.firstAt,
    lastAt: now,
    summaryDueAt: bucket.dueAt,
    criticalMuted: Boolean(rule.critical && event.level === "critical"),
    windowMinutes: rule.windowMinutes,
    maxCount: rule.maxCount,
  };
}

function quietFor(channel, event, now) {
  if (event.level === "critical") return { active: false, until: 0 };
  return quietWindow(config.quietHours[channel], now);
}

function digestDue(channel, event, now) {
  const digest = config.digests[channel];
  if (!digest || !digest.enabled) return 0;
  if (event.level === "critical") return 0;
  const next = nextDigestAt(state.nextDigest[channel], digest.minutes, now);
  state.nextDigest[channel] = next;
  return next;
}

function enqueue(channel, event, dueAt, reason) {
  const list = Array.isArray(state.pending[channel]) ? state.pending[channel] : [];
  list.push({ id: event.id, dueAt, reason, event });
  state.pending[channel] = list.slice(-200);
}

function noteDelivery(result) {
  if (!result) return;
  if (!state.delivery || typeof state.delivery !== "object") state.delivery = {};
  if (result.ok) state.delivery[result.channel] = (Number(state.delivery[result.channel]) || 0) + 1;
  else if (!result.skipped) state.delivery.failed = (Number(state.delivery.failed) || 0) + 1;
}

async function deliverEvent(event, channel) {
  if (channel === "push") {
    if (!subscriptions.length) return { channel, ok: false, skipped: true, status: 0, error: "no subscription" };
    try {
      const result = await sendPushAll(subscriptions, pushPayload(event), vapid);
      return {
        channel,
        ok: result.delivered > 0,
        removed: result.removed,
        failures: result.failures,
        skipped: false,
        status: 0,
        error: result.failures ? `${result.failures} endpoint failures` : "",
      };
    } catch {
      return { channel, ok: false, skipped: false, status: 0, error: "request failed" };
    }
  }
  if (channel === "discord") return sendDiscord(event);
  return sendWebhook(event);
}

// One message for a burst: a group, a digest or the end of quiet hours.
function foldedEvent(events, reason) {
  const kind = reason === "digest" || reason === "held" ? "alert_digest" : "alert_group";
  const level = highestLevel(events.map((event) => event.level));
  const first = events[0] || {};
  const times = events.map((event) => String(event.time || "")).sort();
  const verb = reason === "digest" ? "digested" : reason === "held" ? "held" : "grouped";
  return makeEvent({
    kind,
    service: first.service || "alerts.marko.win",
    state: reason,
    level,
    message: foldedMessage(events.length, reason === "digest" || reason === "held" ? reason : "grouped", events),
    fields: foldedFields(events, {
      count: String(events.length),
      reason: verb,
      first: times[0] || "",
      last: times[times.length - 1] || "",
    }),
  });
}

let flushingQueues = false;

async function flushQueues() {
  if (flushingQueues) return;
  flushingQueues = true;
  try {
    const now = Date.now();
    for (const channel of CHANNELS) {
      const list = Array.isArray(state.pending[channel]) ? state.pending[channel] : [];
      if (!list.length) continue;
      const due = list.filter((item) => Number(item.dueAt) <= now);
      if (!due.length) continue;
      state.pending[channel] = list.filter((item) => Number(item.dueAt) > now);
      const reason = due[0].reason || "group";
      const events = due.map((item) => item.event).filter(Boolean);
      if (!events.length) {
        saveState();
        continue;
      }
      const sentEvent = events.length === 1 ? events[0] : foldedEvent(events, reason);
      const result = await deliverEvent(sentEvent, channel);
      noteDelivery(result);
      const stamp = formatTime();
      for (const item of due) {
        const entry = history.find((row) => row.id === item.id);
        if (!entry) continue;
        const kept = Array.isArray(entry.channels) ? entry.channels : [];
        if (result.ok && !kept.includes(channel)) entry.channels = [...kept, channel];
        entry.deliveredAt = stamp;
        if (events.length > 1) entry.groupedInto = sentEvent.id;
        // A suppression on another channel stays visible after this one sends.
        if (Array.isArray(entry.suppressed) && entry.suppressed.length) {
          entry.status = "suppressed";
        } else {
          entry.status = result.ok ? (reason === "group" ? "grouped" : reason) : result.skipped ? "queued" : "failed";
        }
      }
      if (events.length > 1) {
        history.unshift(historyEntry(sentEvent, result.ok ? [channel] : [], {
          status: reason === "group" ? "group" : reason,
          folded: events.length,
          foldOf: events.map((item) => item.id),
          error: result.error || "",
        }));
      }
      if (reason === "digest") state.nextDigest[channel] = 0;
      saveHistory();
      saveState();
      log(`queue ${channel} ${reason} ${events.length} ${result.ok ? "sent" : "failed"}`);
      if (!result.ok && !result.skipped) {
        await emitEvent({
          kind: "alert_delivery_failure",
          service: result.channel,
          state: "warn",
          level: "warn",
          message: `${result.channel} delivery failed${result.status ? ` with http ${result.status}` : ""}`,
          fields: { channel: result.channel, "http code": result.status || "none", "event id": sentEvent.id },
        }, { noChannels: true });
      }
    }
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const [key, bucket] of Object.entries(state.frequency)) {
      const stamps = Array.isArray(bucket && bucket.stamps) ? bucket.stamps : [];
      const newest = stamps.length ? Number(stamps[stamps.length - 1]) : 0;
      if (!newest || newest < cutoff) delete state.frequency[key];
    }
  } catch {
    log("queue flush failed");
  } finally {
    flushingQueues = false;
  }
}

let flushingSummaries = false;

async function flushSummaries() {
  if (flushingSummaries) return;
  flushingSummaries = true;
  try {
    const now = Date.now();
    for (const [key, bucket] of Object.entries(state.summaries)) {
      if (!bucket || Number(bucket.dueAt) > now) continue;
      delete state.summaries[key];
      saveState();
      if (!bucket.summary) continue;
      // One suppressed event is not a burst. Its history row is enough.
      if (Number(bucket.count) < 2) continue;
      const channel = bucket.channel;
      if (!config.channels[channel] || !config.channels[channel].enabled) continue;
      if (isMuted(channel, bucket.kind)) continue;
      if (maintenanceActive() && bucket.level !== "critical") continue;
      const services = Array.isArray(bucket.services) ? bucket.services : [];
      const event = makeEvent({
        kind: "alert_suppressed",
        service: services.length === 1 ? services[0] : `${services.length || bucket.count} services`,
        state: "suppressed",
        level: bucket.level,
        message: `${bucket.count} ${EVENT_LABELS[bucket.kind] || bucket.kind} alerts ignored for frequency`,
        fields: {
          rule: bucket.ruleLabel || bucket.ruleId,
          count: String(bucket.count),
          kind: EVENT_LABELS[bucket.kind] || bucket.kind,
          channel,
          first: formatTime(new Date(Number(bucket.firstAt) || now)),
          last: formatTime(new Date(Number(bucket.lastAt) || now)),
          window: `${bucket.windowMinutes} minutes`,
          allowed: `${bucket.maxCount}`,
          services: (bucket.services || []).slice(0, 6).join(", "),
          ...(bucket.criticalMuted ? { critical: "muted on purpose" } : {}),
        },
      });
      const result = await deliverEvent(event, channel);
      noteDelivery(result);
      history.unshift(historyEntry(event, result.ok ? [channel] : [], {
        status: "summary",
        suppressed: [{
          channel,
          ruleId: bucket.ruleId,
          rule: bucket.ruleLabel,
          ruleText: bucket.ruleText,
          reason: "count",
          count: bucket.count,
          firstAt: bucket.firstAt,
          lastAt: bucket.lastAt,
          criticalMuted: Boolean(bucket.criticalMuted),
        }],
        error: result.error || "",
      }));
      const stats = state.ruleStats[bucket.ruleId] || { suppressed: 0, summaries: 0, lastAt: 0 };
      stats.summaries = (Number(stats.summaries) || 0) + 1;
      state.ruleStats[bucket.ruleId] = stats;
      saveHistory();
      saveState();
      log(`summary ${channel} ${bucket.count} suppressed ${bucket.kind}`);
    }
  } catch {
    log("summary flush failed");
  } finally {
    flushingSummaries = false;
  }
}

async function emitEvent(input, options = {}) {
  const event = makeEvent(input);
  const now = Date.now();
  const suppressed = [];
  const queued = [];
  const blocked = [];
  const sent = [];
  const jobs = [];

  if (event.kind === "service_down" && !options.force) state.downSeen[event.service] = true;
  if (event.kind === "service_up" && !options.force && !state.downSeen[event.service]) return null;

  for (const channel of CHANNELS) {
    const gate = channelState(channel, event, options);
    if (!gate.send) {
      blocked.push({ channel, reason: gate.reason });
      continue;
    }
    const checks = examineRules(event, channel, now);
    const suppressors = checks.filter((check) => shouldSuppress(check.rule, event, check.verdict));
    for (const check of checks) noteOccurrence(check, now);
    if (suppressors.length) {
      for (const check of suppressors) suppressed.push(recordSuppression(check, event, channel, now));
      continue;
    }
    for (const check of checks) noteAccepted(check, now);
    if (options.instant) {
      jobs.push({ channel, event });
      continue;
    }
    const quiet = quietFor(channel, event, now);
    if (quiet.active) {
      enqueue(channel, event, quiet.until, "held");
      queued.push({ channel, reason: "quiet hours", at: formatTime(new Date(quiet.until)) });
      continue;
    }
    const digestAt = digestDue(channel, event, now);
    if (digestAt) {
      enqueue(channel, event, digestAt, "digest");
      queued.push({ channel, reason: "digest", at: formatTime(new Date(digestAt)) });
      continue;
    }
    const groupAt = now + config.groupSeconds * 1000;
    enqueue(channel, event, groupAt, "group");
    queued.push({ channel, reason: "group", at: formatTime(new Date(groupAt)) });
  }

  const failed = [];
  let removed = 0;
  if (jobs.length) {
    const results = await Promise.allSettled(jobs.map((job) => deliverEvent(job.event, job.channel)));
    for (const result of results) {
      if (result.status !== "fulfilled") {
        failed.push({ channel: "unknown", status: 0, error: "request failed" });
        continue;
      }
      const value = result.value;
      noteDelivery(value);
      if (value.ok) sent.push(value.channel);
      else if (!value.skipped) failed.push({ channel: value.channel, status: value.status || 0, error: value.error || "" });
      removed += Number(value.removed) || 0;
    }
  }

  if (event.kind === "service_up" && !options.force) delete state.downSeen[event.service];

  const status = sent.length ? "sent" : suppressed.length ? "suppressed" : queued.length ? "queued" : "blocked";
  const entry = historyEntry(event, sent, { status, suppressed, queued, blocked });
  history.unshift(entry);
  saveHistory();
  saveState();
  log(`event ${event.kind} level=${event.level} ${event.service} status=${status} sent=${sent.join(",") || "none"} suppressed=${suppressed.length}`);

  for (const failure of failed) {
    const kind = failure.channel === "webhook" && failure.status >= 500
      ? "webhook_5xx"
      : failure.channel === "webhook" && failure.status >= 400
        ? "webhook_4xx"
        : "alert_delivery_failure";
    await emitEvent({
      kind,
      service: failure.channel,
      state: "warn",
      level: failure.status >= 500 ? "critical" : "warn",
      message: `${failure.channel} delivery failed${failure.status ? ` with http ${failure.status}` : ""}`,
      fields: { channel: failure.channel, "http code": failure.status || "none", "event id": event.id },
    }, { noChannels: true });
  }
  if (removed > 0) {
    await emitEvent({
      kind: "push_endpoint_gone",
      service: "push",
      state: "warn",
      level: "warn",
      message: `${removed} push endpoint${removed === 1 ? " is" : "s are"} gone`,
      fields: { channel: "push", "event id": event.id },
    }, { noChannels: true });
  }
  return entry;
}

/* ---------- service checks ---------- */

const PUBLIC_CHECKS = [
  { key: "api", name: SERVICE_NAMES.api, url: "https://api.marko.win/v1/health" },
  { key: "status", name: SERVICE_NAMES.status, url: "https://status.marko.win/health" },
  { key: "tester", name: SERVICE_NAMES.tester, url: "https://tester.marko.win/health" },
  { key: "alerts", name: SERVICE_NAMES.alerts, url: "https://alerts.marko.win/health" },
  { key: "notes", name: SERVICE_NAMES.notes, url: "https://notes.marko.win/health" },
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
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      return { ...service, state: "down", code: response.status, ms, detail: `HTTP ${response.status}`, version: null, errorCode: "HTTP" };
    }
    return {
      ...service,
      state: ms > config.thresholds.slowResponseMs ? "degraded" : "up",
      code: response.status,
      ms,
      detail: `HTTP ${response.status}`,
      version: payload && payload.version ? String(payload.version) : null,
      errorCode: null,
    };
  } catch (error) {
    const timeout = error && (error.name === "TimeoutError" || error.name === "AbortError");
    const code = String((error && error.cause && error.cause.code) || (error && error.code) || "");
    const cert = /CERT|SSL|TLS|UNABLE_TO_VERIFY/.test(String((error && error.cause && error.cause.message) || (error && error.message) || ""));
    return {
      ...service,
      state: timeout ? "down" : "unknown",
      code: null,
      ms: Date.now() - started,
      detail: timeout ? "no answer in 3 s" : cert ? "the secure connection failed" : "check could not run",
      version: null,
      errorCode: cert ? "CERT" : code || "NETWORK",
    };
  }
}

let servicesPolling = false;
let lastServicePoll = 0;

async function pollServices(initial = false) {
  if (servicesPolling) return;
  const intervalMs = Math.max(5, Number(config.thresholds.checkIntervalSeconds) || 15) * 1000;
  if (!initial && lastServicePoll && Date.now() - lastServicePoll < intervalMs) return;
  servicesPolling = true;
  lastServicePoll = Date.now();
  try {
    let base = null;
    try {
      base = await getServices();
    } catch {
      base = null;
    }
    const known = new Map((base && Array.isArray(base.services) ? base.services : []).map((row) => [row.key, row]));
    const githubRow = known.get("github") || {};
    const markoRow = known.get("markowin") || {};
    const github = {
      ...githubRow,
      key: "github",
      name: "github api",
      state: githubRow.state || "unknown",
      code: githubRow.code || null,
      detail: githubRow.detail || "check could not run",
      url: githubRow.link || "https://api.marko.win/",
      port: 9022,
      version: null,
      errorCode: null,
    };
    const marko = {
      ...markoRow,
      key: "markowin",
      name: "marko.win",
      state: markoRow.state || "unknown",
      code: markoRow.code || null,
      detail: markoRow.detail || "check could not run",
      url: markoRow.link || "https://marko.win/",
      port: 8080,
      version: null,
      errorCode: null,
    };
    const others = await Promise.all(PUBLIC_CHECKS.map(checkPublic));
    const list = [github, marko, ...others];

    const previous = state.serviceStates || {};
    const previousMs = state.lastMs || {};
    const previousCode = state.lastCode || {};
    if (initial || !Object.keys(previous).length) {
      state.serviceStates = Object.fromEntries(list.map((service) => [service.key, service.state]));
    } else {
      for (const change of stateChanges(previous, list)) {
        const service = list.find((item) => item.name === change.service);
        await emitEvent({
          ...change,
          fields: {
            service: change.service,
            state: change.state,
            "public url": service ? service.url : "",
            port: service ? String(service.port || "") : "",
            "http code": service && service.code ? String(service.code) : "",
            "response time": service && service.ms !== undefined ? `${service.ms} ms` : "",
          },
        });
      }
      state.serviceStates = Object.fromEntries(list.map((service) => [service.key, service.state]));
    }

    const now = Date.now();
    for (const service of list) {
      const key = service.key;
      const oldState = previous[key];
      const oldMs = Number(previousMs[key]) || 0;
      const oldCode = previousCode[key];
      if (service.state === "up" && oldState === "up" && Number(service.ms) >= config.thresholds.slowResponseMs && !state.slowSeen[key]) {
        state.slowSeen[key] = true;
        await emitEvent({
          kind: "service_slow", service: service.name, state: "slow", level: "warn",
          message: `${service.name} answered in ${service.ms} ms, above ${config.thresholds.slowResponseMs} ms`,
          fields: { "public url": service.url, port: String(service.port || ""), "http code": String(service.code || ""), "response time": `${service.ms} ms` },
        });
      }
      if (service.state !== "up") state.slowSeen[key] = false;
      if (oldMs && service.ms - oldMs >= config.thresholds.latencyRiseMs && service.state !== "down") {
        await emitEvent({
          kind: "latency_rising", service: service.name, state: "warn", level: "warn",
          message: `${service.name} latency rose by ${service.ms - oldMs} ms`,
          fields: { "response time": `${service.ms} ms`, "last check": `${oldMs} ms` },
        });
      }
      if (oldCode !== undefined && oldCode !== null && service.code !== null && oldCode !== service.code) {
        await emitEvent({
          kind: "http_code_changed", service: service.name, state: "warn", level: "warn",
          message: `${service.name} http code changed from ${oldCode} to ${service.code}`,
          fields: { "http code": String(service.code), "last check": String(oldCode) },
        });
      }
      if (service.version && state.versions[key] && service.version !== state.versions[key]) {
        await emitEvent({
          kind: "version_changed", service: service.name, state: "info", level: "info",
          message: `${service.name} version changed from ${state.versions[key]} to ${service.version}`,
          fields: { version: service.version, "last check": state.versions[key] },
        });
        await emitEvent({
          kind: "deploy_finished", service: service.name, state: "info", level: "info",
          message: `${service.name} now reports version ${service.version}`,
          fields: { version: service.version },
        });
      }
      if (oldState && oldState !== service.state) {
        const flaps = (state.flaps[key] || []).filter((stamp) => now - stamp < config.thresholds.flapWindowSeconds * 1000);
        flaps.push(now);
        state.flaps[key] = flaps;
        if (flaps.length >= config.thresholds.flapCount && !state.flapping[key]) {
          state.flapping[key] = true;
          await emitEvent({
            kind: "service_flapping", service: service.name, state: "critical", level: "critical",
            message: `${service.name} changed state ${flaps.length} times in ${config.thresholds.flapWindowSeconds} seconds`,
            fields: { state: service.state, "last check": `${flaps.length} changes` },
          });
        }
      } else if (state.flaps[key] && state.flaps[key].every((stamp) => now - stamp >= config.thresholds.flapWindowSeconds * 1000)) {
        state.flaps[key] = [];
        state.flapping[key] = false;
      }
      if (service.state === "unknown" && service.errorCode === "ENOTFOUND") {
        await emitEvent({ kind: "dns_failure", service: service.name, state: "down", level: "critical", message: `${service.name} dns name did not resolve`, fields: { "public url": service.url } });
      }
      if (service.state === "down" && service.errorCode === "CERT") {
        await emitEvent({ kind: "cert_invalid", service: service.name, state: "down", level: "critical", message: `${service.name} certificate is invalid`, fields: { "public url": service.url } });
      }
      state.lastMs[key] = service.ms;
      state.lastCode[key] = service.code;
      if (service.version) state.versions[key] = service.version;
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
          level: "critical",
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
          level: "info",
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
  return "Get-NetTCPConnection -State Listen -LocalPort 8080,9022,9025,9030,9035,9040 -ErrorAction SilentlyContinue | Select-Object LocalPort,OwningProcess | ConvertTo-Json -Compress";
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
        await emitEvent({ kind: "service_crashed", service: name, state: "down", level: "critical", message: `process on port ${port} exited`, fields: { port: String(port), "top process": `pid ${oldPid}` } });
        await emitEvent({ kind: "port_not_listening", service: name, state: "down", level: "critical", message: `port ${port} is not listening`, fields: { port: String(port) } });
      } else if (oldPid && nowPid && oldPid !== nowPid) {
        state.pidCrashed[key] = false;
        await emitEvent({ kind: "service_crashed", service: name, state: "down", level: "critical", message: `process on port ${port} exited`, fields: { port: String(port), "top process": `pid ${oldPid}` } });
        await emitEvent({ kind: "service_restarted", service: name, state: "up", level: "info", message: `process on port ${port} restarted`, fields: { port: String(port), "top process": `pid ${nowPid}` } });
      } else if (!oldPid && nowPid && state.pidCrashed[key]) {
        state.pidCrashed[key] = false;
        await emitEvent({ kind: "service_restarted", service: name, state: "up", level: "info", message: `process on port ${port} restarted`, fields: { port: String(port), "top process": `pid ${nowPid}` } });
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
        fields: { level: "info", "event id": String(item.Id) },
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
      if (percent < config.thresholds.diskFreePercent) {
        low.push({ drive: String(drive.DeviceID || "disk"), text: `${drive.DeviceID} ${Math.round(percent)}% free`, percent });
      }
    }
    const previous = new Set((state.diskLow || []).map((item) => (typeof item === "string" ? item : item.text)));
    for (const item of low) {
      if (!previous.has(item.text)) {
        await emitEvent({
          kind: "disk_low",
          service: `disk ${item.drive}`,
          state: "low",
          message: `${item.text} is below ${config.thresholds.diskFreePercent}%`,
          fields: { "disk free": item.text, drive: item.drive },
        });
      }
    }
    state.diskLow = low.map((item) => item.text);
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
    memoryBaseline = true;
    state.memoryHigh = false;
  }
  if (used >= config.thresholds.memoryPercent && !state.memoryHigh) {
    state.memoryHigh = true;
    await emitEvent({
      kind: "memory_high",
      service: "server",
      state: "high",
      message: `memory use is ${Math.round(used)}%, above ${config.thresholds.memoryPercent}%`,
      fields: { memory: `${Math.round(used)}% of ${Math.round(totalmem() / 1024 / 1024)} mb` },
    });
  } else if (used < config.thresholds.memoryPercent && state.memoryHigh) {
    state.memoryHigh = false;
  }
  const days = process.uptime() / 86400;
  for (const milestone of [1, 7, 30]) {
    if (days < milestone || state.uptimeMilestones[String(milestone)]) continue;
    state.uptimeMilestones[String(milestone)] = true;
    await emitEvent({
      kind: "uptime_milestone",
      service: "server",
      state: "info",
      level: "info",
      message: `server uptime reached ${milestone} day${milestone === 1 ? "" : "s"}`,
      fields: { uptime: `${milestone} day${milestone === 1 ? "" : "s"}` },
    });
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
        fields: { cpu: `${Math.round(percent)}%` },
      });
    }
  } else {
    cpuHighSince = 0;
    cpuAlerted = false;
  }
}

/* ---------- API ---------- */

const SERVICE_LABELS = {
  github: "github api",
  markowin: "marko.win",
  api: "api.marko.win",
  status: "status.marko.win",
  tester: "tester.marko.win",
  alerts: "alerts.marko.win",
  notes: "notes.marko.win",
};

function serviceRows() {
  return Object.entries(state.serviceStates || {}).map(([key, value]) => ({
    key,
    name: SERVICE_LABELS[key] || key,
    state: String(value || "unknown"),
  }));
}

function ruleRows() {
  return config.rules.map((rule) => {
    const stats = state.ruleStats[rule.id] || {};
    return {
      ...rule,
      text: describeRule(rule),
      suppressed: Number(stats.suppressed) || 0,
      summaries: Number(stats.summaries) || 0,
      lastSuppressedAt: Number(stats.lastAt) || 0,
    };
  });
}

function recentSuppressions(limit = 8) {
  const out = [];
  for (const entry of history) {
    if (!Array.isArray(entry.suppressed) || !entry.suppressed.length) continue;
    if (entry.status === "summary") continue;
    for (const item of entry.suppressed) {
      out.push({
        id: entry.id,
        time: entry.time,
        kind: entry.kind,
        level: entry.level,
        service: entry.service,
        message: entry.message,
        channel: item.channel,
        ruleId: item.ruleId,
        rule: item.rule,
        ruleText: item.ruleText,
        reason: item.reason,
        count: item.count,
        folded: item.folded,
        criticalMuted: Boolean(item.criticalMuted),
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function queueCounts() {
  return Object.fromEntries(CHANNELS.map((channel) => [channel, (state.pending[channel] || []).length]));
}

function openAlerts() {
  return serviceRows().filter((row) => row.state !== "up").length;
}

function digestRows() {
  return CHANNELS.map((channel) => ({
    channel,
    label: CHANNEL_LABELS[channel],
    ...config.digests[channel],
    nextAt: Number(state.nextDigest[channel]) || 0,
  }));
}

function overview(session) {
  const now = Date.now();
  return {
    ok: true,
    csrf: session.csrf,
    config: publicChannelConfig(config),
    thresholds: config.thresholds,
    levels: LEVELS,
    mutes: config.mutes,
    maintenance: config.maintenance,
    eventKinds: EVENT_KINDS.map((kind) => ({ key: kind, label: EVENT_LABELS[kind], level: EVENT_LEVELS[kind] })),
    history: history.slice(0, 500).map(publicEvent),
    pushCount: subscriptions.length,
    vapidPublicKey: vapid.publicKey,
    rules: ruleRows(),
    digests: digestRows(),
    quietHours: config.quietHours,
    groupSeconds: config.groupSeconds,
    services: serviceRows(),
    openAlerts: openAlerts(),
    delivery: { ...state.delivery },
    queued: queueCounts(),
    pendingSummary: Object.keys(state.summaries).length,
    recentSuppressions: recentSuppressions(),
    suppressed24h: suppressionCount(history, now - 24 * 60 * 60 * 1000),
    channels: CHANNEL_LABELS,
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
  if (input.mutes && typeof input.mutes === "object") next.mutes = input.mutes;
  if (input.maintenance && typeof input.maintenance === "object") {
    next.maintenance = { ...next.maintenance, ...input.maintenance };
  }
  if (input.digests && typeof input.digests === "object") {
    const wanted = input.digests;
    for (const channel of CHANNELS) {
      if (!wanted[channel] || typeof wanted[channel] !== "object") continue;
      next.digests[channel] = { ...next.digests[channel], ...wanted[channel] };
    }
    state.nextDigest = {};
  }
  if (input.quietHours && typeof input.quietHours === "object") {
    const wanted = input.quietHours;
    for (const channel of CHANNELS) {
      if (!wanted[channel] || typeof wanted[channel] !== "object") continue;
      next.quietHours[channel] = { ...next.quietHours[channel], ...wanted[channel] };
    }
  }
  if (input.groupSeconds !== undefined) next.groupSeconds = input.groupSeconds;

  config = loadConfig(next);
  saveConfig();
  diskBaseline = false;
  memoryBaseline = false;
  state.diskLow = [];
  cpuHighSince = 0;
  cpuAlerted = false;
  saveState();
  return config;
}

function saveRule(payload) {
  const input = payload && typeof payload === "object" ? payload : {};
  const incoming = normaliseRule(input);
  const rules = config.rules.map((rule) => ({ ...rule }));
  const index = rules.findIndex((rule) => rule.id === incoming.id);
  if (index >= 0) rules[index] = incoming;
  else {
    if (rules.length >= 40) throw new Error("there are too many rules. remove one first.");
    rules.push(incoming);
  }
  config = loadConfig({ ...config, rules });
  saveConfig();
  return incoming;
}

function deleteRule(id) {
  const text = String(id || "").trim();
  if (!text) throw new Error("the rule id is missing.");
  const rules = config.rules.filter((rule) => rule.id !== text);
  if (rules.length === config.rules.length) throw new Error("no rule has that id.");
  config = loadConfig({ ...config, rules });
  saveConfig();
  if (state.ruleStats[text]) {
    delete state.ruleStats[text];
    saveState();
  }
  return true;
}

function publicRules() {
  return {
    ok: true,
    channels: CHANNELS,
    rules: ruleRows(),
    digests: digestRows(),
    quietHours: config.quietHours,
    groupSeconds: config.groupSeconds,
  };
}

function publicOverview() {
  const now = Date.now();
  return {
    ok: true,
    services: serviceRows(),
    openAlerts: openAlerts(),
    delivery: { ...state.delivery },
    queued: queueCounts(),
    pendingSummaries: Object.keys(state.summaries).length,
    suppressed24h: suppressionCount(history, now - 24 * 60 * 60 * 1000),
    recentSuppressions: recentSuppressions(8),
    rules: ruleRows().filter((rule) => rule.enabled).map((rule) => ({
      id: rule.id,
      label: rule.label,
      text: rule.text,
      suppressed: rule.suppressed,
      summaries: rule.summaries,
      critical: rule.critical,
    })),
    digests: digestRows(),
    quietHours: config.quietHours,
    groupSeconds: config.groupSeconds,
    channels: CHANNEL_LABELS,
    checkedAt: formatTime(),
  };
}

function historyFilters(req) {
  return {
    kind: queryValue(req, "kind") || "",
    level: queryValue(req, "level") || "",
    channel: queryValue(req, "channel") || "",
    status: queryValue(req, "status") || "",
    service: queryValue(req, "service") || "",
    search: (queryValue(req, "q") || "").slice(0, 80),
    since: sinceFrom(queryValue(req, "since"), Date.now()),
  };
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
    sendText(res, 421, "this host is not served here.");
    return;
  }
  if (!originAllowed(req)) {
    sendText(res, 403, "this origin is not allowed.");
    return;
  }
  if (String(req.url || "").length > MAX_URL_LENGTH) {
    sendText(res, 414, "the address is too long.");
    return;
  }

  const key = clientKey(req);
  const verdict = limiter.check(key);
  if (!verdict.ok) {
    sendTooMany(res, verdict.retryAfter);
    return;
  }

  if (method === "GET" || method === "HEAD") {
    if (path === "/health") {
      sendJson(res, 200, { ok: true });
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
          latestEvent: publicEvent(history[0]),
          pushCount: subscriptions.length,
          openAlerts: openAlerts(),
          suppressed24h: suppressionCount(history, Date.now() - 24 * 60 * 60 * 1000),
          rules: config.rules.filter((rule) => rule.enabled).length,
          queued: queueCounts(),
        },
      });
      return;
    }
    if (path === "/api/public/channels") {
      sendJson(res, 200, { ok: true, channels: publicChannelConfig(config), digests: digestRows(), quietHours: config.quietHours });
      return;
    }
    if (path === "/api/public/rules") {
      sendJson(res, 200, publicRules());
      return;
    }
    if (path === "/api/public/overview") {
      sendJson(res, 200, publicOverview());
      return;
    }
    if (path === "/api/public/history") {
      const raw = queryValue(req, "limit");
      const limit = raw === null ? 200 : Math.min(500, Math.max(1, Number.parseInt(raw, 10) || 200));
      const filters = historyFilters(req);
      const events = filterHistory(history, filters, limit).map(publicEvent);
      sendJson(res, 200, { ok: true, count: events.length, filters, events });
      return;
    }
    if (path === "/api/public/events") {
      const raw = queryValue(req, "limit");
      const limit = raw === null ? 20 : Math.min(500, Math.max(1, Number.parseInt(raw, 10) || 20));
      const filters = historyFilters(req);
      const events = filterHistory(history, filters, limit).map(publicEvent);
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
        sendJson(res, 401, { ok: false, error: { code: "unauthorized", message: "sign in first." } });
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
    res.end("only get, head and post are allowed.");
    return;
  }
  if (!hasRequestBody(req)) {
    sendText(res, 413, "a request body is required.");
    return;
  }

  const routeLimiter = path === "/login"
    ? loginLimiter
    : path === "/api/inbound"
      ? inboundLimiter
      : path.startsWith("/api/test") || path === "/internal/test"
        ? testLimiter
        : changeLimiter;
  const routeVerdict = routeLimiter.check(key);
  if (!routeVerdict.ok) {
    sendTooMany(res, routeVerdict.retryAfter);
    return;
  }

  if (path === "/login" ? !isFormRequest(req) : !isJsonRequest(req)) {
    req.resume();
    sendText(res, 415, path === "/login" ? "send a form body." : "send json.");
    return;
  }

  let body;
  try {
    body = await readTextBody(req, MAX_BODY);
  } catch {
    sendText(res, 413, "the request is too large.");
    return;
  }

  if (path === "/internal/test") {
    if (!sameToken(String(req.headers["x-alerts-internal"] || ""), INTERNAL_TOKEN)) {
      sendJson(res, 401, { ok: false, error: { code: "unauthorized", message: "the request was refused." } });
      return;
    }
    let payload = {};
    try {
      payload = body.trim() ? JSON.parse(body) : {};
    } catch {
      sendJson(res, 400, { ok: false, error: { code: "bad_request", message: "the request was not understood." } });
      return;
    }
    const channel = payload && typeof payload.channel === "string" ? payload.channel : "";
    if (channel && !["push", "discord", "webhook"].includes(channel)) {
      sendJson(res, 400, { ok: false, error: { code: "bad_channel", message: "that channel does not exist." } });
      return;
    }
    const entry = await emitEvent({
      kind: "test",
      service: "alerts.marko.win",
      state: "test",
      message: "api test event",
    }, { force: true, instant: true, only: channel || undefined });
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
      log(`blocked pin attempt from ${maskAddress(key)}`);
      void emitEvent({
        kind: "pin_lockout", service: "alerts.marko.win", state: "critical", level: "critical",
        message: "pin lockout is still active for a client",
        fields: { client: maskAddress(key), "last check": formatTime() },
      });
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
      log(`failed pin from ${maskAddress(key)}`);
      void emitEvent({
        kind: "wrong_pin", service: "alerts.marko.win", state: "warn", level: "warn",
        message: "a client entered a wrong pin",
        fields: { client: maskAddress(key), "last check": formatTime() },
      });
      if (state.locked) {
        void emitEvent({
          kind: "pin_lockout", service: "alerts.marko.win", state: "critical", level: "critical",
          message: "a client is locked out after repeated wrong pins",
          fields: { client: maskAddress(key), "last check": formatTime() },
        });
        sendHtml(res, 429, await loginPage("too many wrong tries, try again in 15 minutes."), { "Retry-After": String(state.retryAfter || 900) });
        return;
      }
      sendHtml(res, 401, await loginPage("the pin is not correct."));
      return;
    }
    if (!state.knownClients.includes(key)) {
      state.knownClients.push(key);
      state.knownClients = state.knownClients.slice(-50);
      saveState();
      void emitEvent({
        kind: "new_address_signin", service: "alerts.marko.win", state: "warn", level: "warn",
        message: "a new client address signed in",
        fields: { client: maskAddress(key), "last check": formatTime() },
      });
    }
    attempts.delete(key);
    const oldSession = sessionFor(req);
    if (oldSession) sessions.delete(oldSession.id);
    const session = newSession();
    sendRedirect(res, "/", { "Set-Cookie": sessionCookie(session.id) });
    return;
  }

  const session = authFor(req);
  // The inbound secret opens the inbound route and the rule routes, so a
  // machine can add a rule without the page session. The compare is constant
  // time and the value is never logged or returned.
  const inboundSecret = String(req.headers["x-alerts-inbound"] || "");
  const secretOk = Boolean(inboundSecret) && sameToken(inboundSecret, INBOUND_TOKEN);
  if (!session && !secretOk) {
    sendJson(res, 401, { ok: false, error: { code: "unauthorized", message: "sign in first." } });
    return;
  }
  if (session && !secretOk && !sameToken(String(req.headers["x-csrf"] || ""), session.csrf)) {
    sendJson(res, 403, { ok: false, error: { code: "bad_csrf", message: "the request was refused." } });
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
    sendJson(res, 400, { ok: false, error: { code: "bad_request", message: "the request was not understood." } });
    return;
  }

  if (path === "/api/config") {
    try {
      await saveChannelConfig(payload);
      sendJson(res, 200, { ok: true, config: publicChannelConfig(config), thresholds: config.thresholds, mutes: config.mutes, maintenance: config.maintenance }, refreshCookie(session));
    } catch (error) {
      sendJson(res, 400, { ok: false, error: { code: "bad_config", message: String(error.message || "the request was refused.").toLowerCase() } }, refreshCookie(session));
    }
    return;
  }

  if (path === "/api/rules") {
    try {
      const rule = saveRule(payload && payload.rule ? payload.rule : payload);
      sendJson(res, 200, {
        ok: true,
        rule: ruleRows().find((item) => item.id === rule.id) || rule,
        rules: ruleRows(),
      }, session ? refreshCookie(session) : {});
    } catch (error) {
      sendJson(res, 400, { ok: false, error: { code: "bad_rule", message: String(error.message || "the request was refused.").toLowerCase() } }, session ? refreshCookie(session) : {});
    }
    return;
  }

  if (path === "/api/rules/delete") {
    try {
      deleteRule(payload && payload.id);
      sendJson(res, 200, { ok: true, rules: ruleRows() }, session ? refreshCookie(session) : {});
    } catch (error) {
      sendJson(res, 400, { ok: false, error: { code: "bad_rule", message: String(error.message || "the request was refused.").toLowerCase() } }, session ? refreshCookie(session) : {});
    }
    return;
  }

  if (path === "/api/subscribe") {
    const subscription = payload && payload.subscription;
    if (!validSubscription(subscription)) {
      sendJson(res, 400, { ok: false, error: { code: "bad_subscription", message: "this browser subscription is not valid." } }, refreshCookie(session));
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

  if (path === "/api/inbound") {
    const candidate = payload && (payload.url || payload["public url"] || (payload.fields && (payload.fields.url || payload.fields["public url"])));
    if (candidate && !(await isPublicHttpUrl(candidate))) {
      sendJson(res, 400, { ok: false, error: { code: "bad_url", message: "the inbound url is not allowed." } }, session ? refreshCookie(session) : {});
      return;
    }
    const kind = payload && payload.kind === "inbound_alert" ? "inbound_alert" : "custom_check";
    const level = LEVELS.includes(payload && payload.level) ? payload.level : "info";
    const entry = await emitEvent({
      kind,
      service: String((payload && payload.service) || "custom check").slice(0, 80),
      state: String((payload && payload.state) || "info").slice(0, 40),
      level,
      message: String((payload && payload.message) || "an inbound alert was received").slice(0, 1000),
      fields: payload && payload.fields && typeof payload.fields === "object" ? payload.fields : {},
    });
    const status = entry ? entry.status || "none" : "none";
    const suppressed = entry && Array.isArray(entry.suppressed) ? entry.suppressed : [];
    const queued = entry && Array.isArray(entry.queued) ? entry.queued : [];
    let message = "sent";
    if (status === "suppressed") message = `ignored for frequency by ${suppressed.map((item) => item.rule).join(", ")}`;
    else if (status === "queued") message = `queued for ${queued.map((item) => `${item.channel} ${item.reason}`).join(", ")}`;
    else if (status === "blocked") message = "recorded without a channel";
    sendJson(res, 200, {
      ok: true,
      status,
      id: entry ? entry.id : null,
      channels: entry ? entry.channels : [],
      suppressed,
      queued,
      message,
    }, session ? refreshCookie(session) : {});
    return;
  }

  if (path === "/api/test" || path === "/api/test-all") {
    const channel = path === "/api/test" ? String(payload.channel || "") : "";
    if (channel && !["push", "discord", "webhook"].includes(channel)) {
      sendJson(res, 400, { ok: false, error: { code: "bad_channel", message: "that channel does not exist." } }, refreshCookie(session));
      return;
    }
    const entry = await emitEvent({
      kind: "test",
      service: "alerts.marko.win",
      state: "test",
      message: "manual test from the alerts page",
    }, { force: true, instant: true, only: channel || undefined });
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
    if (!res.headersSent) sendText(res, 500, "the request failed.");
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

server.listen(PORT, BIND, () => {
  log(`listening on ${BIND}:${PORT}`);
  console.log(`alerts: http://${BIND}:${PORT} (loopback only)`);
  setTimeout(() => {
    void emitEvent({
      kind: "boot",
      service: "server",
      state: "info",
      level: "info",
      message: `server booted at ${localTimeText()}`,
      fields: { "last check": localTimeText(), uptime: "0 s" },
    }, { force: true, instant: true });
  }, 2000);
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
  setInterval(() => { void flushQueues(); }, 5000);
  setInterval(() => { void flushSummaries(); }, 5000);
  setTimeout(() => { void flushQueues(); void flushSummaries(); }, 8000);
});
