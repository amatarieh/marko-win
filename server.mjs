// marko.win server. One Node process, two ports, two clearly separate pages.
// The Windows service markoWin runs this file. Do not run start.cmd while the
// service is running: the ports are taken.
//
//   8080  marko.win    site/portfolio.html  (+ GET /api/repos)
//   9022  api.marko.win  api/api.html      (+ /v1/health, /v1/status, /v1/github/repos)
//
// Only this API port talks to GitHub (api/github.mjs). The site asks the API
// port for the data over loopback, so there is one cache and one rate limit
// budget for GitHub, not two.
//
// Every route is listed here by hand. There is no directory listing, no
// generic file server, and no way to reach a dotfile, .git or a source file.

import { createServer } from "node:http";
import { createReadStream, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getGithubRepos } from "./api/github.mjs";
import { getServices } from "./api/services.mjs";
import {
  clientKey,
  corsHeaders,
  createLimiter,
  readJsonCapped,
  securityHeaders,
} from "./security.mjs";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)));
const BIND = "127.0.0.1"; // the Cloudflare tunnel runs on this machine
const SITE_PORT = 8080;
const API_PORT = 9022;

let VERSION = "2.0.0";
try {
  VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version || VERSION;
} catch {
  // Keep the default version.
}

const SITE_CACHE_MS = 60 * 1000;
const PROXY_TIMEOUT_MS = 4000;
const MAX_PROXY_BYTES = 2 * 1024 * 1024;
const API_URL = `http://127.0.0.1:${API_PORT}/v1/github/repos`;

/* ---------- fixed route tables ---------- */

const shared = [
  { route: "/site.css", file: "shared/site.css", type: "text/css; charset=utf-8" },
  { route: "/favicon.svg", file: "shared/favicon.svg", type: "image/svg+xml" },
  { route: "/assets/figtree-latin.woff2", file: "shared/assets/figtree-latin.woff2", type: "font/woff2" },
];

const SITE_FILES = new Map(
  [
    { route: "/", file: "site/portfolio.html", type: "text/html; charset=utf-8", html: true },
    { route: "/portfolio.js", file: "site/portfolio.js", type: "text/javascript; charset=utf-8" },
    ...shared,
  ].map((entry) => [entry.route, entry]),
);

const API_FILES = new Map(
  [
    { route: "/", file: "api/api.html", type: "text/html; charset=utf-8", html: true },
    { route: "/api.js", file: "api/api.js", type: "text/javascript; charset=utf-8" },
    ...shared,
  ].map((entry) => [entry.route, entry]),
);

/* ---------- rate limits, per client address ---------- */

// Static page: generous. A page load asks for four or five files.
const siteLimiter = createLimiter({
  burstLimit: 40,
  burstWindowMs: 10 * 1000,
  sustainedLimit: 240,
  sustainedWindowMs: 60 * 1000,
});

// Any API route. The tunnel, the site and the status page all come from this
// machine, but they are counted apart from real visitors.
const apiLimiter = createLimiter({
  burstLimit: 20,
  burstWindowMs: 10 * 1000,
  sustainedLimit: 90,
  sustainedWindowMs: 60 * 1000,
});

// The GitHub route is stricter: it can cost two GitHub requests.
const githubLimiter = createLimiter({
  burstLimit: 6,
  burstWindowMs: 10 * 1000,
  sustainedLimit: 20,
  sustainedWindowMs: 60 * 1000,
});

/* ---------- helpers ---------- */

function pathOf(url) {
  const raw = String(url || "/");
  const cut = raw.split("?")[0].split("#")[0];
  if (cut.length > 200) return null;
  try {
    const decoded = decodeURIComponent(cut);
    return decoded.startsWith("/") ? decoded : null;
  } catch {
    return null;
  }
}

function sendJson(res, status, body, extra = {}, headOnly = false) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    ...securityHeaders({ json: true }),
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate",
    ...extra,
  });
  res.end(headOnly ? undefined : text);
}

function sendText(res, status, text, extra = {}) {
  res.writeHead(status, {
    ...securityHeaders(),
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate",
    ...extra,
  });
  res.end(text);
}

function send404(res, asJson) {
  if (asJson) {
    sendJson(res, 404, { ok: false, error: { code: "not_found", message: "No route here." } });
    return;
  }
  res.writeHead(404, {
    ...securityHeaders(),
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate",
  });
  res.end("<!doctype html><html lang=en><meta charset=utf-8><title>404</title><p>Not found.");
}

function send429(res, retryAfter, asJson) {
  const seconds = String(Math.max(1, Math.min(3600, retryAfter || 1)));
  if (asJson) {
    sendJson(
      res,
      429,
      {
        ok: false,
        error: {
          code: "rate_limited",
          message: `Too many requests. Try again in ${seconds} seconds.`,
        },
        retryAfter: Number(seconds),
      },
      { "Retry-After": seconds },
    );
    return;
  }
  res.writeHead(429, {
    ...securityHeaders(),
    "Content-Type": "text/html; charset=utf-8",
    "Retry-After": seconds,
    "Cache-Control": "no-store",
  });
  res.end(`<!doctype html><html lang=en><meta charset=utf-8><title>429</title><p>Too many requests. Try again in ${seconds} seconds.`);
}

async function sendFile(res, entry, method, extra = {}) {
  const file = join(ROOT, entry.file);
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a file");
  } catch {
    send404(res, false);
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

/* ---------- site port: reads the API, never GitHub ---------- */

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

async function siteRepos() {
  const now = Date.now();
  if (siteCache && now - siteCache.at < SITE_CACHE_MS) {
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
    if (siteCache) {
      return { status: 200, body: markCached(siteCache.payload, true) };
    }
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

function markCached(payload, stale) {
  const meta = payload.meta || {};
  return {
    ...payload,
    meta: {
      ...meta,
      cached: true,
      stale: Boolean(stale || meta.stale),
    },
  };
}

/* ---------- handlers ---------- */

function makeSiteHandler() {
  return (req, res) => {
    const method = req.method || "GET";
    const path = pathOf(req.url);

    const verdict = siteLimiter.check(clientKey(req));
    if (!verdict.ok) {
      send429(res, verdict.retryAfter, false);
      return;
    }

    if (path === "/api/repos") {
      if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { ok: false, error: { code: "method", message: "Only GET is allowed." } }, { Allow: "GET, HEAD" });
        return;
      }
      siteRepos()
        .then(({ status, body }) => sendJson(res, status, body, {}, method === "HEAD"))
        .catch(() => sendJson(res, 500, { ok: false, error: { code: "internal", message: "The request failed." } }));
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      sendText(res, 405, "Method not allowed", { Allow: "GET, HEAD" });
      return;
    }

    const entry = path ? SITE_FILES.get(path) : null;
    if (!entry) {
      send404(res, false);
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
    const cors = isData ? corsHeaders() : {};

    const limiter = path === "/v1/github/repos" ? githubLimiter : apiLimiter;
    const verdict = limiter.check(clientKey(req));
    if (!verdict.ok) {
      send429(res, verdict.retryAfter, isData);
      return;
    }

    if (method === "OPTIONS" && isData) {
      res.writeHead(204, { ...securityHeaders({ json: true }), ...cors, "Cache-Control": "no-store" });
      res.end();
      return;
    }

    if (path === "/v1/health") {
      if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { ok: false, error: { code: "method", message: "Only GET is allowed." } }, { ...cors, Allow: "GET, HEAD" });
        return;
      }
      sendJson(
        res,
        200,
        { ok: true, service: "api.marko.win", status: "up", version: VERSION },
        cors,
        method === "HEAD",
      );
      return;
    }

    if (path === "/v1/status") {
      if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { ok: false, error: { code: "method", message: "Only GET is allowed." } }, { ...cors, Allow: "GET, HEAD" });
        return;
      }
      getServices()
        .then((data) => sendJson(res, 200, data, cors, method === "HEAD"))
        .catch(() => sendJson(res, 500, { ok: false, error: { code: "internal", message: "The request failed." } }, cors));
      return;
    }

    if (path === "/v1/github/repos") {
      if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { ok: false, error: { code: "method", message: "Only GET is allowed." } }, { ...cors, Allow: "GET, HEAD" });
        return;
      }
      getGithubRepos()
        .then((data) => sendJson(res, data.ok ? 200 : 502, data, cors, method === "HEAD"))
        .catch(() =>
          sendJson(res, 500, { ok: false, error: { code: "internal", message: "The request failed." } }, cors),
        );
      return;
    }

    if (isData) {
      send404(res, true);
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      sendText(res, 405, "Method not allowed", { Allow: "GET, HEAD" });
      return;
    }

    const entry = path ? API_FILES.get(path) : null;
    if (!entry) {
      send404(res, false);
      return;
    }
    sendFile(res, entry, method);
  };
}

/* ---------- start ---------- */

const servers = [];

for (const [port, handler, label] of [
  [SITE_PORT, makeSiteHandler(), "site"],
  [API_PORT, makeApiHandler(), "api"],
]) {
  const server = createServer((req, res) => {
    try {
      handler(req, res);
    } catch {
      if (!res.headersSent) sendText(res, 500, "Server error");
      else res.destroy();
    }
  });
  server.on("error", (error) => {
    console.error(`Port ${port}: ${error.code === "EADDRINUSE" ? "already in use" : error.message}`);
  });
  server.listen(port, BIND, () => {
    console.log(`marko.win: http://${BIND}:${port}  ${label} (loopback only)`);
  });
  servers.push(server);
}

// Stop at once when the service asks, so the service manager never waits for
// an open browser connection to time out.
function stop() {
  for (const server of servers) {
    server.close();
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  }
  process.exit(0);
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);
