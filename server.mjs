// marko.win server. One Node process, two ports, three host names.
// The Windows service markoWin runs this file. Do not run start.cmd while the
// service is running: the ports are taken.
//
//   8080  marko.win         site/portfolio.html  (+ GET /api/repos)
//   9022  status.marko.win  status/status.html   (+ the same /v1 routes)
//         api.marko.win     api/index.html       (+ /docs and every /v1 route)
//
// The API port detects the host name. status.marko.win gets the status page,
// api.marko.win gets the API index. The JSON API stays on both names because
// the status page checks itself over loopback.
//
// Only the API port talks to GitHub (api/github.mjs). The site asks the API
// over loopback, so there is one GitHub cache and one budget, not two.
//
// Every route is listed by hand. There is no file server, so no dotfile, no
// .git, no README, no apis.json and no source file can be fetched.
//
// Request rules, in order: rate limit, Host, Origin, URL length, body, method.

import { createServer } from "node:http";
import { appendFileSync, createReadStream, existsSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { authState, getGithubRepos } from "./api/github.mjs";
import { getServiceDetail, getServices } from "./api/services.mjs";
import {
  MAX_URL_LENGTH,
  clientKey,
  corsHeaders,
  createConcurrencyGate,
  createLimiter,
  hasRequestBody,
  hostAllowed,
  hostName,
  isLoopback,
  originAllowed,
  peerAddress,
  readJsonCapped,
  securityHeaders,
} from "./security.mjs";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)));
const BIND = "127.0.0.1"; // the Cloudflare tunnel runs on this machine
const SITE_PORT = 8080;
const API_PORT = 9022;

const MAX_REQUESTS_PER_SOCKET = 100;
const MAX_SOCKETS_PER_PEER = 60;
const IN_FLIGHT_PER_CLIENT = 4;

let VERSION = "2.1.0";
try {
  VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version || VERSION;
} catch {
  // Keep the default version.
}

/* ---------- log ---------- */

// The app keeps its own log and rotates it, because nssm's rotation makes a
// stop hang: with AppRotateFiles 1 the service sat in "Stop Pending" and both
// ports stayed down. nssm still gets crash text through AppStdout, in a second
// file that only sees a fatal error.
const LOG_FILE = join(ROOT, "service.log");
const LOG_OLD = join(ROOT, "service-1.log");
const LOG_MAX_BYTES = 256 * 1024;

function rotateLog() {
  try {
    if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > LOG_MAX_BYTES) {
      if (existsSync(LOG_OLD)) unlinkSync(LOG_OLD);
      renameSync(LOG_FILE, LOG_OLD);
    }
  } catch {
    // A log we cannot rotate is not worth stopping for.
  }
}

// One line, time stamped, no client address, no token. Ever.
function log(message) {
  try {
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // Nothing to do if the log cannot be written.
  }
}

rotateLog();

const SITE_CACHE_MS = 30 * 1000;
const PROXY_TIMEOUT_MS = 4000;
const MAX_PROXY_BYTES = 2 * 1024 * 1024;
const API_URL = `http://127.0.0.1:${API_PORT}/v1/github/repos`;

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

/* ---------- limits ---------- */

const siteLimiter = createLimiter({
  burstLimit: 40,
  burstWindowMs: 10 * 1000,
  sustainedLimit: 240,
  sustainedWindowMs: 60 * 1000,
});

const apiLimiter = createLimiter({
  burstLimit: 20,
  burstWindowMs: 10 * 1000,
  sustainedLimit: 90,
  sustainedWindowMs: 60 * 1000,
});

const githubLimiter = createLimiter({
  burstLimit: 6,
  burstWindowMs: 10 * 1000,
  sustainedLimit: 20,
  sustainedWindowMs: 60 * 1000,
});

const siteConcurrency = createConcurrencyGate(IN_FLIGHT_PER_CLIENT);
const apiConcurrency = createConcurrencyGate(IN_FLIGHT_PER_CLIENT);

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
  res.writeHead(status, {
    ...baseHeaders({ "Content-Type": "text/plain; charset=utf-8", ...extra }),
  });
  res.end(message);
}

function sendPageError(res, status, message, extra = {}) {
  res.writeHead(status, {
    ...baseHeaders({ "Content-Type": "text/html; charset=utf-8", ...extra }),
  });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${status}</title></head><body><p>${message}</p></body></html>`);
}

function sendNotFound(res, asJson) {
  if (asJson) {
    sendJson(res, 404, { ok: false, error: { code: "not_found", message: "No route here." } });
    return;
  }
  sendPageError(res, 404, "Not found.");
}

function sendRedirect(res, location, method) {
  res.writeHead(302, baseHeaders({ Location: location, "Content-Type": "text/html; charset=utf-8" }));
  res.end(method === "HEAD" ? undefined : `<!doctype html><meta http-equiv="refresh" content="0;url=${location}"><p>Moved to <a href="${location}">${location}</a>.</p>`);
}

function sendTooMany(res, retryAfter, asJson) {
  const seconds = String(Math.max(1, Math.min(3600, retryAfter || 1)));
  if (asJson) {
    sendJson(
      res,
      429,
      { ok: false, error: { code: "rate_limited", message: `Too many requests. Try again in ${seconds} seconds.` }, retryAfter: Number(seconds) },
      { "Retry-After": seconds },
    );
    return;
  }
  sendPageError(res, 429, `Too many requests. Try again in ${seconds} seconds.`, { "Retry-After": seconds });
}

// Every request walks through this before a route. Returns false when a
// refusal was already sent.
function guard(req, res, { asJson, method, route }) {
  if (!hostAllowed(req)) {
    if (asJson) {
      sendJson(res, 421, { ok: false, error: { code: "bad_host", message: "This host is not served here." } });
    } else {
      sendPageError(res, 421, "This host is not served here.");
    }
    return false;
  }

  if (!originAllowed(req)) {
    if (asJson) {
      sendJson(res, 403, { ok: false, error: { code: "bad_origin", message: "This origin is not allowed." } });
    } else {
      sendPageError(res, 403, "This origin is not allowed.");
    }
    return false;
  }

  if (String(req.url || "").length > MAX_URL_LENGTH) {
    if (asJson) {
      sendJson(res, 414, { ok: false, error: { code: "uri_too_long", message: "The address is too long." } });
    } else {
      sendPageError(res, 414, "The address is too long.");
    }
    return false;
  }

  if (hasRequestBody(req)) {
    const headers = { Connection: "close" };
    if (asJson) {
      sendJson(res, 413, { ok: false, error: { code: "body_not_allowed", message: "Request bodies are not accepted." } }, headers);
    } else {
      sendPageError(res, 413, "Request bodies are not accepted.", headers);
    }
    return false;
  }

  if (method !== "GET" && method !== "HEAD") {
    const headers = { Allow: "GET, HEAD" };
    if (asJson) {
      sendJson(res, 405, { ok: false, error: { code: "method_not_allowed", message: "Only GET and HEAD are allowed." } }, headers);
    } else {
      sendPageError(res, 405, "Only GET and HEAD are allowed.", headers);
    }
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

let siteCache = null; // { at, payload }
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

/* ---------- handlers ---------- */

function limiterFor(path) {
  return path === "/v1/github/repos" ? githubLimiter : apiLimiter;
}

function makeSiteHandler() {
  return (req, res) => {
    const key = clientKey(req);
    const verdict = siteLimiter.check(key);
    if (!verdict.ok) {
      sendTooMany(res, verdict.retryAfter, false);
      return;
    }
    if (!siteConcurrency.enter(key)) {
      sendTooMany(res, 2, false);
      return;
    }

    res.once("close", () => siteConcurrency.leave(key));

    const method = req.method || "GET";
    const path = pathOf(req.url);

    if (!guard(req, res, { asJson: false, method, route: path })) return;

    if (path === "/api/repos") {
      siteRepos()
        .then(({ status, body }) => sendJson(res, status, body, {}, method === "HEAD"))
        .catch(() => sendJson(res, 500, { ok: false, error: { code: "internal", message: "The request failed." } }));
      return;
    }

    const entry = path ? SITE_FILES.get(path) : null;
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
    const host = hostName(req);
    const onStatusHost = host === "status.marko.win";
    const files = onStatusHost ? STATUS_FILES : API_FILES;

    const isData = Boolean(path && path.startsWith("/v1/"));
    const cors = isData ? corsHeaders(req) : {};

    const key = clientKey(req);
    const verdict = limiterFor(path).check(key);
    if (!verdict.ok) {
      sendTooMany(res, verdict.retryAfter, isData);
      return;
    }
    if (!apiConcurrency.enter(key)) {
      sendTooMany(res, 2, isData);
      return;
    }

    res.once("close", () => apiConcurrency.leave(key));

    if (!guard(req, res, { asJson: isData, method, route: path })) return;

    if (path === "/status" || path === "/status/") {
      sendRedirect(res, onStatusHost ? "/" : "https://status.marko.win", method);
      return;
    }

    if (path === "/v1/health") {
      // token is a boolean. The value itself never leaves the process.
      const auth = authState();
      sendJson(
        res,
        200,
        { ok: true, service: "api.marko.win", status: "up", version: VERSION, token: auth.token, tokenState: auth.tokenState },
        cors,
        method === "HEAD",
      );
      return;
    }

    if (path === "/v1/status") {
      getServices()
        .then((data) => sendJson(res, 200, data, cors, method === "HEAD"))
        .catch(() => {
          log("api /v1/status: read failed");
          sendJson(res, 500, { ok: false, error: { code: "internal", message: "The request failed." } }, cors);
        });
      return;
    }

    if (path && path.startsWith("/v1/services/")) {
      const key = path.slice("/v1/services/".length);
      getServiceDetail(key)
        .then((detail) => {
          if (!detail) {
            sendNotFound(res, true);
            return;
          }
          sendJson(res, 200, { ok: true, service: detail }, cors, method === "HEAD");
        })
        .catch(() => {
          log("api /v1/services: read failed");
          sendJson(res, 500, { ok: false, error: { code: "internal", message: "The request failed." } }, cors);
        });
      return;
    }

    if (path === "/v1/github/repos") {
      getGithubRepos()
        .then((data) => sendJson(res, data.ok ? 200 : 502, data, cors, method === "HEAD"))
        .catch(() => {
          log("api /v1/github/repos: read failed");
          sendJson(res, 500, { ok: false, error: { code: "internal", message: "The request failed." } }, cors);
        });
      return;
    }

    if (isData) {
      sendNotFound(res, true);
      return;
    }

    const entry = path ? files.get(path) : null;
    if (!entry) {
      sendNotFound(res, false);
      return;
    }
    sendFile(res, entry, method);
  };
}

/* ---------- start ---------- */

const sockets = new Map(); // peer address -> open sockets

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

const servers = [];

for (const [port, handler, label] of [
  [SITE_PORT, makeSiteHandler(), "site"],
  [API_PORT, makeApiHandler(), "api"],
]) {
  const server = createServer((req, res) => {
    try {
      const socket = req.socket;
      socket.requests = (socket.requests || 0) + 1;
      if (socket.requests > MAX_REQUESTS_PER_SOCKET) res.setHeader("Connection", "close");

      handler(req, res);
    } catch {
      log(`${label}: request failed`);
      if (!res.headersSent) sendPlain(res, 500, "Server error");
      else res.destroy();
    }
  });

  server.headersTimeout = 8000;
  // The API routes get the longer limits. They do not change how the site
  // routes answer.
  server.requestTimeout = port === API_PORT ? 65000 : 10000;
  server.timeout = port === API_PORT ? 70000 : 15000;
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
    log(`Port ${port}: ${error.code === "EADDRINUSE" ? "already in use" : error.message}`);
    console.error(`Port ${port}: ${error.code === "EADDRINUSE" ? "already in use" : error.message}`);
  });

  server.listen(port, BIND, () => {
    log(`${label} listening on ${BIND}:${port}`);
    console.log(`marko.win: http://${BIND}:${port}  ${label} (loopback only)`);
  });

  servers.push(server);
}

// A stop does not need a handler: Node ends the process on SIGINT and SIGTERM,
// and the two listeners die with it. A handler here once left the service in
// "Stop Pending", so there is none.
