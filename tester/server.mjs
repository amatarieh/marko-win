// Test panel for tester.marko.win. This process only writes temporary display
// overrides to a shared data file. It never changes a service, GitHub data,
// DNS or the tunnel.

import { createServer } from "node:http";
import { createReadStream, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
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
  maskAddress,
  originAllowed,
  readTextBody,
  redact,
  securityHeaders,
} from "../security.mjs";
import { STATES, WATCHED, readOverrideFile } from "../shared/watch.mjs";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)));
const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BIND = "127.0.0.1";
const PORT = Number(process.env.MARKO_PORT) || 9030;
const TESTER_DATA = process.env.MARKO_TESTER_DATA || join(ROOT, "data");
const DATA_DIR = process.env.MARKO_DATA_DIR || join(ROOT, "data");
const OVERRIDES_FILE = join(DATA_DIR, "overrides.json");
const HASH_FILE = join(TESTER_DATA, "login.json");
const LOG_FILE = process.env.MARKO_LOG || join(ROOT, "tester.log");
const VERSION = "1.0.0";
const SESSION_MS = 30 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const MAX_LOGIN_TRIES = 5;
const MAX_BODY = 2048;
const LOG_MAX_BYTES = 256 * 1024;

let VERSION_PACKAGE = VERSION;
try {
  VERSION_PACKAGE = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).version || VERSION;
} catch {
  // Keep the local version.
}

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const log = createLogger(LOG_FILE, "tester", LOG_MAX_BYTES);

function pathOf(url) {
  const raw = String(url || "/");
  const cut = raw.split("?")[0].split("#")[0];
  try {
    const decoded = decodeURIComponent(cut);
    return decoded.startsWith("/") ? decoded : null;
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
  res.writeHead(429, headers({ "Retry-After": seconds, "Content-Type": "text/plain; charset=utf-8" }));
  res.end("too many requests, try again later.");
}

function expectedHost(req) {
  const host = hostName(req);
  return host === "tester.marko.win" || host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

async function sendFile(res, file, type, method = "GET") {
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a file");
    res.writeHead(200, headers({ "Content-Type": type, "Cache-Control": "no-cache" }));
    if (method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(file).pipe(res);
  } catch {
    sendNotFound(res);
  }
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

/* ---------- login attempts ---------- */

const attempts = new Map();

function attemptState(key, now = Date.now()) {
  const item = attempts.get(key);
  if (!item) return { blocked: false };
  if (item.lockUntil && item.lockUntil > now) return { blocked: true, retryAfter: Math.ceil((item.lockUntil - now) / 1000) };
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
    return;
  }
  item.count += 1;
  if (item.count >= MAX_LOGIN_TRIES) {
    item.lockUntil = now + LOGIN_LOCK_MS;
    item.count = MAX_LOGIN_TRIES;
  }
}

/* ---------- sessions ---------- */

const sessions = new Map();

function cookieValue(req, name) {
  const raw = String(req.headers.cookie || "");
  for (const part of raw.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function sessionFor(req) {
  const id = cookieValue(req, "tester_session");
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
  return `tester_session=${id}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.floor(SESSION_MS / 1000)}`;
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

/* ---------- password ---------- */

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

function checkPassword(password, data) {
  try {
    const salt = Buffer.from(data.salt, "base64");
    const expected = Buffer.from(data.hash, "base64");
    const actual = scryptSync(Buffer.from(password, "utf8"), salt, data.keylen, { N: data.N, r: data.r, p: data.p });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/* ---------- overrides ---------- */

function readOverridesRaw() {
  try {
    const data = JSON.parse(readFileSync(OVERRIDES_FILE, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function writeOverrides(data) {
  const temp = `${OVERRIDES_FILE}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
  renameSync(temp, OVERRIDES_FILE);
}

async function liveOverrides() {
  return readOverrideFile(OVERRIDES_FILE);
}

async function panelData(csrf) {
  const live = await liveOverrides();
  return {
    ok: true,
    csrf,
    services: WATCHED.map((service) => {
      const item = live[service.key];
      return {
        key: service.key,
        name: service.name,
        forced: Boolean(item),
        state: item ? item.state : null,
        remaining: item ? Math.max(0, Math.ceil((item.until - Date.now()) / 1000)) : 0,
      };
    }),
  };
}

/* ---------- pages ---------- */

async function readFileText(file) {
  return readFile(file, "utf8");
}

async function loginPage(error) {
  let html = await readFileText(join(ROOT, "login.html"));
  const message = error
    ? `<p class="notice notice-error" role="alert">${error}</p>`
    : "";
  return html.replace("<!--ERROR-->", message);
}

/* ---------- handlers ---------- */

const limiter = createLimiter({
  burstLimit: 40,
  burstWindowMs: 10 * 1000,
  sustainedLimit: 240,
  sustainedWindowMs: 60 * 1000,
});

const loginLimiter = createLimiter({ burstLimit: 10, burstWindowMs: 60 * 1000, sustainedLimit: 20, sustainedWindowMs: 15 * 60 * 1000 });
const actionLimiter = createLimiter({ burstLimit: 10, burstWindowMs: 60 * 1000, sustainedLimit: 30, sustainedWindowMs: 15 * 60 * 1000 });

function allowedOrigin(req) {
  return originAllowed(req);
}

async function handler(req, res) {
  const method = req.method || "GET";
  const path = pathOf(req.url);

  if (!hostAllowed(req) || !expectedHost(req)) {
    sendText(res, 421, "this host is not served here.");
    return;
  }
  if (!allowedOrigin(req)) {
    log(`origin rejected: ${maskAddress(String(req.headers.origin || ""))}`);
    sendText(res, 403, "this origin is not allowed.");
    return;
  }
  if (String(req.url || "").length > MAX_URL_LENGTH) {
    sendText(res, 414, "the address is too long.");
    return;
  }

  const key = clientKey(req);
  if (method === "GET" || method === "HEAD") {
    const verdict = limiter.check(key);
    if (!verdict.ok) {
      sendTooMany(res, verdict.retryAfter);
      return;
    }

    if (path === "/") {
      const session = sessionFor(req);
      if (session) {
        sendHtml(res, 200, await readFileText(join(ROOT, "panel.html")), { "Set-Cookie": sessionCookie(session.id) });
      } else {
        sendHtml(res, 200, await loginPage(""));
      }
      return;
    }
    if (path === "/login") {
      if (sessionFor(req)) {
        sendRedirect(res, "/");
        return;
      }
      sendHtml(res, 200, await loginPage(""));
      return;
    }
    if (path === "/panel") {
      const session = sessionFor(req);
      if (!session) {
        sendRedirect(res, "/login");
        return;
      }
      sendHtml(res, 200, await readFileText(join(ROOT, "panel.html")), { "Set-Cookie": sessionCookie(session.id) });
      return;
    }
    if (path === "/api/overrides") {
      const session = sessionFor(req);
      if (!session) {
        sendJson(res, 401, { ok: false, error: { code: "unauthorized", message: "sign in first." } });
        return;
      }
      sendJson(res, 200, await panelData(session.csrf), { "Set-Cookie": sessionCookie(session.id) });
      return;
    }
    if (path === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    const files = new Map([
      ["/site.css", [join(REPO, "shared/site.css"), "text/css; charset=utf-8"]],
      ["/overlay.js", [join(REPO, "shared/overlay.js"), "text/javascript; charset=utf-8"]],
      ["/panel.js", [join(ROOT, "panel.js"), "text/javascript; charset=utf-8"]],
      ["/login.js", [join(ROOT, "login.js"), "text/javascript; charset=utf-8"]],
      ["/favicon.svg", [join(REPO, "shared/favicon.svg"), "image/svg+xml"]],
      ["/favicon-32.png", [join(REPO, "shared/favicon-32.png"), "image/png"]],
      ["/assets/figtree-latin.woff2", [join(REPO, "shared/assets/figtree-latin.woff2"), "font/woff2"]],
    ]);
    const entry = files.get(path);
    if (!entry) {
      sendNotFound(res);
      return;
    }
    await sendFile(res, entry[0], entry[1], method);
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

  const routeLimiter = path === "/login" ? loginLimiter : actionLimiter;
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

  if (path === "/login") {
    const state = attemptState(key);
    if (state.blocked) {
      sendHtml(res, 429, await loginPage("too many tries. try again later."), { "Retry-After": String(state.retryAfter || 1) });
      return;
    }

    const password = parseForm(body).password || "";
    const hash = readHashFile();
    if (!hash) {
      sendHtml(res, 503, await loginPage("sign in is not available."));
      return;
    }
    if (!password || !checkPassword(password, hash)) {
      failedAttempt(key);
      sendHtml(res, 401, await loginPage("the password is not correct."));
      return;
    }

    attempts.delete(key);
    const oldSession = sessionFor(req);
    if (oldSession) sessions.delete(oldSession.id);
    const session = newSession();
    sendRedirect(res, "/", { "Set-Cookie": sessionCookie(session.id) });
    return;
  }

  const session = sessionFor(req);
  if (!session) {
    sendJson(res, 401, { ok: false, error: { code: "unauthorized", message: "sign in first." } });
    return;
  }

  const token = String(req.headers["x-csrf"] || "");
  if (!sameToken(token, session.csrf)) {
    sendJson(res, 403, { ok: false, error: { code: "bad_csrf", message: "the request was refused." } });
    return;
  }

  if (path === "/api/logout") {
    sessions.delete(session.id);
    sendRedirect(res, "/login", { "Set-Cookie": "tester_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0" });
    return;
  }

  if (path === "/api/force" || path === "/api/clear") {
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      sendJson(res, 400, { ok: false, error: { code: "bad_request", message: "the request was not understood." } });
      return;
    }
    const keyName = String(payload.key || "");
    if (!WATCHED.some((service) => service.key === keyName)) {
      sendJson(res, 400, { ok: false, error: { code: "unknown_service", message: "that service is not watched here." } });
      return;
    }

    const data = readOverridesRaw();
    if (path === "/api/clear") {
      delete data[keyName];
    } else {
      const state = String(payload.state || "");
      const seconds = Math.floor(Number(payload.seconds));
      if (!STATES.includes(state) || !Number.isFinite(seconds) || seconds < 1 || seconds > 86400) {
        sendJson(res, 400, { ok: false, error: { code: "bad_request", message: "choose a state and 1 to 86400 seconds." } });
        return;
      }
      data[keyName] = { state, until: Date.now() + seconds * 1000 };
    }

    writeOverrides(data);
    sendJson(res, 200, await panelData(session.csrf), { "Set-Cookie": sessionCookie(session.id) });
    return;
  }

  sendNotFound(res);
}

const server = createServer((req, res) => {
  handler(req, res).catch((error) => {
    log(`request failed: ${error && error.code ? error.code : "internal"}`);
    if (!res.headersSent) sendText(res, 500, "the request failed.");
    else res.destroy();
  });
});

server.headersTimeout = 8000;
server.requestTimeout = 15000;
server.timeout = 15000;
server.keepAliveTimeout = 5000;
server.maxHeadersCount = 64;
server.maxConnections = 80;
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
  console.log(`tester: http://${BIND}:${PORT} (loopback only)`);
});
