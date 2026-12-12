// One service process per site. MARKO_ROLE selects the process:
//
//   MARKO_ROLE=marko   port 8080  marko.win          site/portfolio.html
//   MARKO_ROLE=api     port 9022  api.marko.win      api/index.html, /docs, /v1
//   MARKO_ROLE=status  port 9025  status.marko.win   status/status.html, /v1/status
//
// Each service has its own Windows service, log, environment and restart
// policy. The status process checks the public names, never another process's
// memory. The tester process is separate in tester/server.mjs.

import { createServer } from "node:http";
import { createReadStream, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getGithubRepos, githubInfo } from "./api/github.mjs";
import { getServiceDetail, getServices } from "./shared/watch.mjs";
import {
  MAX_URL_LENGTH,
  clientKey,
  createLogger,
  corsHeaders,
  createConcurrencyGate,
  createLimiter,
  hasRequestBody,
  hostAllowed,
  hostName,
  isJsonRequest,
  isLoopback,
  originAllowed,
  readJsonCapped,
  readTextBody,
  redact,
  securityHeaders,
} from "./security.mjs";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)));
const BIND = "127.0.0.1"; // the Cloudflare tunnel runs on this machine
const ROLE = String(process.env.MARKO_ROLE || "marko").toLowerCase();
const PORTS = { marko: 8080, api: 9022, status: 9025 };
const HOSTS = { marko: "marko.win", api: "api.marko.win", status: "status.marko.win" };
const PORT = Number(process.env.MARKO_PORT) || PORTS[ROLE];
const EXPECTED_HOST = HOSTS[ROLE];

if (!PORT || !EXPECTED_HOST) {
  console.error("MARKO_ROLE must be marko, api or status.");
  process.exit(1);
}

const MAX_REQUESTS_PER_SOCKET = 100;
const MAX_SOCKETS_PER_PEER = 60;
const IN_FLIGHT_PER_CLIENT = 4;
const PROXY_TIMEOUT_MS = 4000;
const MAX_PROXY_BYTES = 2 * 1024 * 1024;
const SITE_CACHE_MS = 30 * 1000;
const API_URL = "http://127.0.0.1:9022/v1/github/repos";
const ALERTS_URL = "http://127.0.0.1:9035";
const ALERTS_DATA = process.env.MARKO_ALERTS_DATA || (process.platform === "win32" ? "C:\\ProgramData\\marko-win\\alerts" : join(ROOT, "alerts", "data"));
const ALERTS_INTERNAL_FILE = join(ALERTS_DATA, "internal.json");
const MAX_API_BODY = 4096;

let VERSION = "2.1.0";
try {
  VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version || VERSION;
} catch {
  // Keep the default version.
}

/* ---------- per service log ---------- */

const LOG_FILE = process.env.MARKO_LOG || join(ROOT, `service-${ROLE}.log`);
const LOG_MAX_BYTES = 256 * 1024;
const log = createLogger(LOG_FILE, ROLE, LOG_MAX_BYTES);

/* ---------- fixed routes ---------- */

const shared = [
  { route: "/site.css", file: "shared/site.css", type: "text/css; charset=utf-8" },
  { route: "/favicon.svg", file: "shared/favicon.svg", type: "image/svg+xml" },
  { route: "/favicon-32.png", file: "shared/favicon-32.png", type: "image/png" },
  { route: "/assets/figtree-latin.woff2", file: "shared/assets/figtree-latin.woff2", type: "font/woff2" },
  { route: "/overlay.js", file: "shared/overlay.js", type: "text/javascript; charset=utf-8" },
];

const SITE_FILES = new Map(
  [
    { route: "/", file: "site/portfolio.html", type: "text/html; charset=utf-8", html: true },
    { route: "/portfolio.js", file: "site/portfolio.js", type: "text/javascript; charset=utf-8" },
    ...shared,
  ].map((entry) => [entry.route, entry]),
);

const STATUS_FILES = new Map(
  [
    { route: "/", file: "status/status.html", type: "text/html; charset=utf-8", html: true },
    { route: "/status.js", file: "status/status.js", type: "text/javascript; charset=utf-8" },
    ...shared,
  ].map((entry) => [entry.route, entry]),
);

const API_FILES = new Map(
  [
    { route: "/", file: "api/index.html", type: "text/html; charset=utf-8", html: true },
    { route: "/index.js", file: "api/index.js", type: "text/javascript; charset=utf-8" },
    { route: "/docs", file: "api/docs.html", type: "text/html; charset=utf-8", html: true },
    { route: "/docs/", file: "api/docs.html", type: "text/html; charset=utf-8", html: true },
    { route: "/docs.html", file: "api/docs.html", type: "text/html; charset=utf-8", html: true },
    ...shared,
  ].map((entry) => [entry.route, entry]),
);

const FILES = ROLE === "marko" ? SITE_FILES : ROLE === "status" ? STATUS_FILES : API_FILES;

/* ---------- limits ---------- */

const limiter = createLimiter({
  burstLimit: ROLE === "api" ? 20 : 40,
  burstWindowMs: 10 * 1000,
  sustainedLimit: ROLE === "api" ? 90 : 240,
  sustainedWindowMs: 60 * 1000,
});

const githubLimiter = createLimiter({
  burstLimit: 6,
  burstWindowMs: 10 * 1000,
  sustainedLimit: 20,
  sustainedWindowMs: 60 * 1000,
});

const alertsLimiter = createLimiter({
  burstLimit: 6,
  burstWindowMs: 10 * 1000,
  sustainedLimit: 20,
  sustainedWindowMs: 60 * 1000,
});

const concurrency = createConcurrencyGate(IN_FLIGHT_PER_CLIENT);

/* ---------- helpers ---------- */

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

function baseHeaders(extra = {}) {
  return { ...securityHeaders(), "Cache-Control": "no-store, no-cache, must-revalidate", ...extra };
}

function sendJson(res, status, body, extra = {}, headOnly = false) {
  res.writeHead(status, { ...baseHeaders({ "Content-Type": "application/json; charset=utf-8", ...extra }) });
  res.end(headOnly ? undefined : JSON.stringify(body));
}

function sendPlain(res, status, message, extra = {}) {
  res.writeHead(status, { ...baseHeaders({ "Content-Type": "text/plain; charset=utf-8", ...extra }) });
  res.end(message);
}

function sendPageError(res, status, message, extra = {}) {
  res.writeHead(status, { ...baseHeaders({ "Content-Type": "text/html; charset=utf-8", ...extra }) });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${status}</title></head><body><p>${message}</p></body></html>`);
}

function sendNotFound(res, asJson) {
  if (asJson) {
    sendJson(res, 404, { ok: false, error: { code: "not_found", message: "no route here." } });
    return;
  }
  sendPageError(res, 404, "not found.");
}

function sendTooMany(res, retryAfter, asJson) {
  const seconds = String(Math.max(1, Math.min(3600, retryAfter || 1)));
  if (asJson) {
          sendJson(
        res,
        429,
        { ok: false, error: { code: "rate_limited", message: `too many requests, try again in ${seconds} seconds.` }, retryAfter: Number(seconds) },
        { "Retry-After": seconds },
      );
    return;
  }
  sendPageError(res, 429, `too many requests, try again in ${seconds} seconds.`, { "Retry-After": seconds });
}

function sendRedirect(res, location, method) {
  res.writeHead(302, baseHeaders({ Location: location, "Content-Type": "text/html; charset=utf-8" }));
  res.end(method === "HEAD" ? undefined : `<!doctype html><meta http-equiv="refresh" content="0;url=${location}"><p>Moved to <a href="${location}">${location}</a>.</p>`);
}

function expectedHost(req) {
  const host = hostName(req);
  return host === EXPECTED_HOST || host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

// Every request walks through this before a route. Returns false when a
// refusal was already sent.
function guard(req, res, { asJson, method, route, allowPost = false, allowBody = false }) {
  if (!hostAllowed(req) || !expectedHost(req)) {
    if (asJson) sendJson(res, 421, { ok: false, error: { code: "bad_host", message: "this host is not served here." } });
    else sendPageError(res, 421, "this host is not served here.");
    return false;
  }

  if (!originAllowed(req)) {
    if (asJson) sendJson(res, 403, { ok: false, error: { code: "bad_origin", message: "this origin is not allowed." } });
    else sendPageError(res, 403, "this origin is not allowed.");
    return false;
  }

  if (String(req.url || "").length > MAX_URL_LENGTH) {
    if (asJson) sendJson(res, 414, { ok: false, error: { code: "uri_too_long", message: "the address is too long." } });
    else sendPageError(res, 414, "the address is too long.");
    return false;
  }

  if (hasRequestBody(req) && !allowBody) {
    const headers = { Connection: "close" };
    if (asJson) sendJson(res, 413, { ok: false, error: { code: "body_not_allowed", message: "request bodies are not accepted." } }, headers);
    else sendPageError(res, 413, "request bodies are not accepted.", headers);
    return false;
  }

  const methodAllowed = method === "GET" || method === "HEAD" || (allowPost && method === "POST");
  if (!methodAllowed) {
    const headers = { Allow: allowPost ? "GET, HEAD, POST" : "GET, HEAD" };
    const message = allowPost ? "only get, head and post are allowed." : "only get and head are allowed.";
    if (asJson) sendJson(res, 405, { ok: false, error: { code: "method_not_allowed", message } }, headers);
    else sendPageError(res, 405, message, headers);
    return false;
  }

  return true;
}

async function sendFile(res, entry, method, extra = {}) {
  const file = join(ROOT, entry.file);
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a file");
  } catch {
    sendNotFound(res, false);
    return;
  }

  const isHtml = Boolean(entry.html);
  res.writeHead(200, {
    ...securityHeaders(),
    "Content-Type": entry.type,
    "Cache-Control": isHtml ? "no-store, no-cache, must-revalidate" : "no-cache",
    ...extra,
  });

  if (method === "HEAD") {
    res.end();
    return;
  }

  const stream = createReadStream(file);
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

/* ---------- site data: reads the API, never GitHub ---------- */

let siteCache = null;
let siteInflight = null;

async function askApi() {
  const response = await fetch(API_URL, {
    headers: { Accept: "application/json", "User-Agent": `marko.win-site/${VERSION}` },
    redirect: "error",
    signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`api ${response.status}`);
  return readJsonCapped(response, MAX_PROXY_BYTES);
}

function markCached(payload, stale) {
  const meta = payload.meta || {};
  return { ...payload, meta: { ...meta, cached: true, stale: Boolean(stale || meta.stale) } };
}

async function siteRepos() {
  if (siteCache && Date.now() - siteCache.at < SITE_CACHE_MS) {
    return { status: 200, body: markCached(siteCache.payload, false) };
  }

  if (!siteInflight) {
    siteInflight = askApi()
      .then((payload) => {
        siteCache = { at: Date.now(), payload };
        return payload;
      })
      .finally(() => {
        siteInflight = null;
      });
  }

  try {
    const payload = await siteInflight;
    return { status: 200, body: markCached(payload, false) };
  } catch {
    if (siteCache) return { status: 200, body: markCached(siteCache.payload, true) };
    return {
      status: 503,
      body: {
        ok: false,
        accounts: [],
        repos: [],
        meta: { cached: false, stale: false, fetchedAt: null },
        error: {
          code: "api_unavailable",
          message: "The repository API is not answering.",
          hint: "This page reads its data from api.marko.win. Try again in a minute.",
        },
      },
    };
  }
}

/* ---------- public detail helpers ---------- */

function clockOf(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "–";
  return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function uptimeText(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days} d ${hours} h`;
  if (hours > 0) return `${hours} h ${minutes} m`;
  if (minutes > 0) return `${minutes} m`;
  return `${total} s`;
}

async function publicHealth(url) {
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": `marko.win-status/${VERSION}` },
      redirect: "error",
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });
    if (!response.ok) return {};
    return await readJsonCapped(response, 64 * 1024);
  } catch {
    return {};
  }
}

async function alertsFetch(path, options = {}) {
  const response = await fetch(ALERTS_URL + path, {
    ...options,
    headers: {
      Accept: "application/json",
      "User-Agent": `marko.win-api/${VERSION}`,
      ...(options.headers || {}),
    },
    redirect: "error",
    signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
  });
  const body = await readJsonCapped(response, 256 * 1024);
  return { status: response.status, body };
}

function readInternalToken() {
  try {
    const data = JSON.parse(readFileSync(ALERTS_INTERNAL_FILE, "utf8"));
    return data && typeof data.token === "string" ? data.token : "";
  } catch {
    return "";
  }
}

async function detailInfo(key) {
  if (key === "github") {
    if (ROLE === "api") {
      const info = githubInfo();
      return { accounts: info.accounts, rateLimitRemaining: info.rateLimitRemaining, lastFailure: info.lastFailure };
    }
    const health = await publicHealth("https://api.marko.win/v1/health");
    return {
      accounts: Array.isArray(health.accounts) ? health.accounts : [],
      rateLimitRemaining: health.rateLimitRemaining,
      lastFailure: health.lastFailure || null,
    };
  }
  if (key === "markowin") {
    const health = await publicHealth("https://marko.win/health");
    return { uptime: health.ok ? uptimeText(health.uptime) : "–" };
  }
  if (key === "alerts") {
    try {
      const { body } = await alertsFetch("/api/public/summary");
      const service = body && body.ok && body.service ? body.service : null;
      return {
        uptime: service ? uptimeText(service.uptime) : "–",
        latestEvent: service ? service.latestEvent || null : null,
      };
    } catch {
      return { uptime: "–", latestEvent: null };
    }
  }
  return {};
}

/* ---------- handlers ---------- */

function makeSiteHandler() {
  return (req, res) => {
    const key = clientKey(req);
    const verdict = limiter.check(key);
    if (!verdict.ok) {
      sendTooMany(res, verdict.retryAfter, false);
      return;
    }
    if (!concurrency.enter(key)) {
      sendTooMany(res, 2, false);
      return;
    }
    res.once("close", () => concurrency.leave(key));

    const method = req.method || "GET";
    const path = pathOf(req.url);
    if (!guard(req, res, { asJson: false, method, route: path })) return;

    if (path === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (path === "/api/repos") {
      siteRepos()
        .then(({ status, body }) => sendJson(res, status, body, {}, method === "HEAD"))
        .catch(() => sendJson(res, 500, { ok: false, error: { code: "internal", message: "the request failed." } }));
      return;
    }

    const entry = path ? FILES.get(path) : null;
    if (!entry) {
      sendNotFound(res, false);
      return;
    }
    sendFile(res, entry, method);
  };
}

function makeApiHandler() {
  return (req, res) => {
    const method = req.method || "GET";
    const path = pathOf(req.url);
    const isData = Boolean(path && path.startsWith("/v1/"));
    const isAlertsTest = path === "/v1/alerts/test";
    const isAlertsRuleWrite = path === "/v1/alerts/rules" || path === "/v1/alerts/rules/delete";
    const isAlertsWrite = isAlertsTest || isAlertsRuleWrite;
    const cors = isData ? corsHeaders(req) : {};
    if (isAlertsWrite) {
      cors["Access-Control-Allow-Methods"] = "GET, HEAD, POST";
      cors["Access-Control-Allow-Headers"] = "Accept, Content-Type, x-alerts-inbound";
    }

    const key = clientKey(req);
    const verdict = (path === "/v1/github/repos" ? githubLimiter : isAlertsWrite ? alertsLimiter : limiter).check(key);
    if (!verdict.ok) {
      sendTooMany(res, verdict.retryAfter, isData);
      return;
    }
    if (!concurrency.enter(key)) {
      sendTooMany(res, 2, isData);
      return;
    }
    res.once("close", () => concurrency.leave(key));

    if (!guard(req, res, { asJson: isData, method, route: path, allowPost: isAlertsWrite, allowBody: isAlertsWrite })) return;

    if (path === "/status" || path === "/status/") {
      sendRedirect(res, "https://status.marko.win", method);
      return;
    }

    if (path === "/v1/health") {
      sendJson(res, 200, { ok: true }, cors, method === "HEAD");
      return;
    }

    if (path === "/v1/status") {
      getServices()
        .then((data) => sendJson(res, data.ok ? 200 : 503, data, cors, method === "HEAD"))
        .catch(() => sendJson(res, 500, { ok: false, error: { code: "internal", message: "the request failed." } }, cors));
      return;
    }

    if (path && path.startsWith("/v1/services/")) {
      const serviceKey = path.slice("/v1/services/".length);
      detailInfo(serviceKey)
        .then((info) => getServiceDetail(serviceKey, info))
        .then((detail) => {
          if (!detail) {
            sendNotFound(res, true);
            return;
          }
          sendJson(res, 200, { ok: true, service: detail }, cors, method === "HEAD");
        })
        .catch(() => sendJson(res, 500, { ok: false, error: { code: "internal", message: "the request failed." } }, cors));
      return;
    }

    if (path === "/v1/alerts") {
      alertsFetch("/api/public/summary")
        .then(({ status, body }) => sendJson(res, status, body, cors, method === "HEAD"))
        .catch(() => sendJson(res, 503, { ok: false, error: { code: "alerts_unavailable", message: "The alerts service is not answering." } }, cors));
      return;
    }

    if (path === "/v1/alerts/channels") {
      alertsFetch("/api/public/channels")
        .then(({ status, body }) => sendJson(res, status, body, cors, method === "HEAD"))
        .catch(() => sendJson(res, 503, { ok: false, error: { code: "alerts_unavailable", message: "The alerts service is not answering." } }, cors));
      return;
    }

    if (path === "/v1/alerts/events") {
      let limit = 20;
      try {
        const raw = new URL(req.url, "http://localhost").searchParams.get("limit");
        if (raw !== null) limit = Math.min(200, Math.max(1, Number.parseInt(raw, 10) || 20));
      } catch {
        limit = 20;
      }
      alertsFetch(`/api/public/events?limit=${limit}`)
        .then(({ status, body }) => sendJson(res, status, body, cors, method === "HEAD"))
        .catch(() => sendJson(res, 503, { ok: false, error: { code: "alerts_unavailable", message: "The alerts service is not answering." } }, cors));
      return;
    }

    if (path === "/v1/alerts/rules" && method !== "POST") {
      alertsFetch("/api/public/rules")
        .then(({ status, body }) => sendJson(res, status, body, cors, method === "HEAD"))
        .catch(() => sendJson(res, 503, { ok: false, error: { code: "alerts_unavailable", message: "The alerts service is not answering." } }, cors));
      return;
    }

    if (path === "/v1/alerts/overview") {
      alertsFetch("/api/public/overview")
        .then(({ status, body }) => sendJson(res, status, body, cors, method === "HEAD"))
        .catch(() => sendJson(res, 503, { ok: false, error: { code: "alerts_unavailable", message: "The alerts service is not answering." } }, cors));
      return;
    }

    if (path === "/v1/alerts/history") {
      let query = "";
      try {
        query = new URL(req.url, "http://localhost").searchParams.toString().slice(0, 400);
      } catch {
        query = "";
      }
      alertsFetch(`/api/public/history${query ? `?${query}` : ""}`)
        .then(({ status, body }) => sendJson(res, status, body, cors, method === "HEAD"))
        .catch(() => sendJson(res, 503, { ok: false, error: { code: "alerts_unavailable", message: "The alerts service is not answering." } }, cors));
      return;
    }

    if (isAlertsWrite) {
      if (method !== "POST") {
        sendJson(res, 405, { ok: false, error: { code: "method_not_allowed", message: "only post is allowed here." } }, { ...cors, Allow: "POST" });
        return;
      }
      if (!isJsonRequest(req)) {
        req.resume();
        sendJson(res, 415, { ok: false, error: { code: "unsupported_media_type", message: "send json." } }, cors);
        return;
      }
      readTextBody(req, MAX_API_BODY)
        .then((raw) => {
          let payload = {};
          if (raw.trim()) {
            try {
              payload = JSON.parse(raw);
            } catch {
              sendJson(res, 400, { ok: false, error: { code: "bad_request", message: "the request was not understood." } }, cors);
              return null;
            }
          }
          if (isAlertsTest) {
            const channel = payload && typeof payload.channel === "string" ? payload.channel : "";
            if (channel && !["push", "discord", "webhook"].includes(channel)) {
              sendJson(res, 400, { ok: false, error: { code: "bad_channel", message: "that channel does not exist." } }, cors);
              return null;
            }
            const token = readInternalToken();
            if (!token) {
              sendJson(res, 503, { ok: false, error: { code: "alerts_unavailable", message: "the alerts service is not ready." } }, cors);
              return null;
            }
            return alertsFetch("/internal/test", {
              method: "POST",
              headers: { "Content-Type": "application/json", "x-alerts-internal": token },
              body: JSON.stringify(channel ? { channel } : {}),
            })
              .then(({ status, body }) => sendJson(res, status, body, cors))
              .catch(() => sendJson(res, 503, { ok: false, error: { code: "alerts_unavailable", message: "The alerts service is not answering." } }, cors));
          }
          const secret = String(req.headers["x-alerts-inbound"] || "");
          if (!secret || secret.length > 512) {
            sendJson(res, 401, { ok: false, error: { code: "unauthorized", message: "the inbound secret is needed to change a rule." } }, cors);
            return null;
          }
          const target = path === "/v1/alerts/rules" ? "/api/rules" : "/api/rules/delete";
          return alertsFetch(target, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-alerts-inbound": secret },
            body: JSON.stringify(payload),
          })
            .then(({ status, body }) => sendJson(res, status, body, cors))
            .catch(() => sendJson(res, 503, { ok: false, error: { code: "alerts_unavailable", message: "The alerts service is not answering." } }, cors));
        })
        .catch(() => sendJson(res, 413, { ok: false, error: { code: "body_too_large", message: "the request is too large." } }, { ...cors, Connection: "close" }));
      return;
    }

    if (path === "/v1/github/repos") {
      getGithubRepos()
        .then((data) => sendJson(res, data.ok ? 200 : 502, data, cors, method === "HEAD"))
        .catch(() => sendJson(res, 500, { ok: false, error: { code: "internal", message: "the request failed." } }, cors));
      return;
    }

    if (isData) {
      sendNotFound(res, true);
      return;
    }

    const entry = path ? FILES.get(path) : null;
    if (!entry) {
      sendNotFound(res, false);
      return;
    }
    sendFile(res, entry, method);
  };
}

function makeStatusHandler() {
  return (req, res) => {
    const method = req.method || "GET";
    const path = pathOf(req.url);
    const isData = Boolean(path && path.startsWith("/v1/"));
    const cors = isData ? corsHeaders(req) : {};

    const key = clientKey(req);
    const verdict = limiter.check(key);
    if (!verdict.ok) {
      sendTooMany(res, verdict.retryAfter, isData);
      return;
    }
    if (!concurrency.enter(key)) {
      sendTooMany(res, 2, isData);
      return;
    }
    res.once("close", () => concurrency.leave(key));

    if (!guard(req, res, { asJson: isData, method, route: path })) return;

    if (path === "/v1/status") {
      getServices()
        .then((data) => sendJson(res, data.ok ? 200 : 503, data, cors, method === "HEAD"))
        .catch(() => sendJson(res, 500, { ok: false, error: { code: "internal", message: "the request failed." } }, cors));
      return;
    }

    if (path && path.startsWith("/v1/services/")) {
      const serviceKey = path.slice("/v1/services/".length);
      detailInfo(serviceKey)
        .then((info) => getServiceDetail(serviceKey, info))
        .then((detail) => {
          if (!detail) {
            sendNotFound(res, true);
            return;
          }
          sendJson(res, 200, { ok: true, service: detail }, cors, method === "HEAD");
        })
        .catch(() => sendJson(res, 500, { ok: false, error: { code: "internal", message: "the request failed." } }, cors));
      return;
    }

    if (path === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (isData) {
      sendNotFound(res, true);
      return;
    }

    const entry = path ? FILES.get(path) : null;
    if (!entry) {
      sendNotFound(res, false);
      return;
    }
    sendFile(res, entry, method);
  };
}

/* ---------- start ---------- */

const sockets = new Map();

function trackSockets(server) {
  server.on("connection", (socket) => {
    const peer = socket.remoteAddress || "local";
    const count = (sockets.get(peer) || 0) + 1;
    if (count > MAX_SOCKETS_PER_PEER && !isLoopbackPeer(peer)) {
      socket.destroy();
      return;
    }
    sockets.set(peer, count);
    socket.once("close", () => {
      const left = (sockets.get(peer) || 1) - 1;
      if (left <= 0) sockets.delete(peer);
      else sockets.set(peer, left);
    });

    socket.requests = 0;
  });
}

function isLoopbackPeer(peer) {
  return peer === "127.0.0.1" || peer === "::1" || String(peer).endsWith("127.0.0.1");
}

const handler = ROLE === "marko" ? makeSiteHandler() : ROLE === "api" ? makeApiHandler() : makeStatusHandler();

const server = createServer((req, res) => {
  try {
    const socket = req.socket;
    socket.requests = (socket.requests || 0) + 1;
    if (socket.requests > MAX_REQUESTS_PER_SOCKET) res.setHeader("Connection", "close");
    handler(req, res);
  } catch {
    log("request failed");
    if (!res.headersSent) sendPlain(res, 500, "the request failed.");
    else res.destroy();
  }
});

server.headersTimeout = 8000;
server.requestTimeout = ROLE === "api" || ROLE === "status" ? 65000 : 10000;
server.timeout = ROLE === "api" || ROLE === "status" ? 70000 : 15000;
server.keepAliveTimeout = 5000;
server.maxHeadersCount = 64;
server.maxConnections = 200;
server.on("clientError", (_error, socket) => {
  try {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  } catch {
    socket.destroy();
  }
});

trackSockets(server);

server.on("error", (error) => {
  log(`port ${PORT}: ${error.code === "EADDRINUSE" ? "already in use" : error.message}`);
});

server.listen(PORT, BIND, () => {
  log(`listening on ${BIND}:${PORT}`);
  console.log(`${ROLE}: http://${BIND}:${PORT} (loopback only)`);
});
