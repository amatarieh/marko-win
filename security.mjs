// Shared safety code for both ports. Request checks, security headers, CORS,
// per client rate limits with a short ban, and a capped JSON reader.
//
// Nothing here logs a client address. Addresses live only in memory, as the
// keys of the rate limiter.

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6 = /^[0-9a-fA-F:.]{2,45}$/;

const MAX_KEYS = 20000;
const BAN_MS = 60 * 1000;
const BAN_STRIKES = 3;
const STRIKE_WINDOW_MS = 2 * 60 * 1000;

export const MAX_URL_LENGTH = 1024;

const ALLOWED_HOSTS = new Set(["marko.win", "status.marko.win", "api.marko.win", "tester.marko.win", "alerts.marko.win", "localhost", "127.0.0.1"]);

const ALLOWED_ORIGINS = new Set([
  "https://marko.win",
  "https://status.marko.win",
  "https://api.marko.win",
  "https://tester.marko.win",
  "https://alerts.marko.win",
  "http://localhost:8080",
  "http://localhost:9022",
  "http://localhost:9025",
  "http://localhost:9030",
  "http://127.0.0.1:8080",
  "http://127.0.0.1:9022",
  "http://127.0.0.1:9025",
  "http://127.0.0.1:9030",
  "http://localhost:9035",
  "http://127.0.0.1:9035",
]);

const CORS_ORIGINS = new Set(["https://marko.win", "https://status.marko.win", "https://api.marko.win"]);

function isValidIp(value) {
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (text.length < 2 || text.length > 45) return false;
  if (!IPV4.test(text) && !IPV6.test(text)) return false;
  if (text.includes(":")) return true;
  return text.split(".").every((part) => {
    const number = Number(part);
    return Number.isInteger(number) && number >= 0 && number <= 255;
  });
}

function headerValue(req, name) {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export function peerAddress(req) {
  const socket = (req.socket && req.socket.remoteAddress) || "";
  return socket.replace(/^::ffff:/, "") || "local";
}

export function isLoopback(req) {
  const peer = peerAddress(req);
  return peer === "127.0.0.1" || peer === "::1" || peer === "local";
}

// The tunnel connects from this machine. For a loopback peer, trust the
// address the tunnel reports, but only when it looks like an IP. Otherwise
// fall back to the socket address.
export function clientKey(req) {
  if (isLoopback(req)) {
    const direct = headerValue(req, "cf-connecting-ip");
    if (isValidIp(direct)) return direct.trim();

    const forwarded = headerValue(req, "x-forwarded-for");
    if (typeof forwarded === "string") {
      const first = forwarded.split(",")[0].trim();
      if (isValidIp(first)) return first;
    }
  }
  const peer = peerAddress(req);
  return isValidIp(peer) ? peer : "local";
}

export function hostName(req) {
  const host = String(headerValue(req, "host") || "").trim().toLowerCase();
  if (!host) return "";
  return host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
}

export function hostAllowed(req) {
  return ALLOWED_HOSTS.has(hostName(req));
}

export function originAllowed(req) {
  const origin = headerValue(req, "origin");
  if (origin === undefined || origin === "") return true;
  return ALLOWED_ORIGINS.has(String(origin).trim().toLowerCase());
}

export function hasRequestBody(req) {
  const length = Number(headerValue(req, "content-length") || 0);
  const chunked = headerValue(req, "transfer-encoding") !== undefined;
  return chunked || (Number.isFinite(length) && length > 0);
}

// Two windows per bucket, plus a short ban for a client that keeps hitting
// the limit. Every refusal comes with a wait in seconds.
export function createLimiter({ burstLimit, burstWindowMs, sustainedLimit, sustainedWindowMs }) {
  const hits = new Map();
  const strikes = new Map();
  const bans = new Map();
  let seen = 0;

  function prune(now) {
    for (const [key, list] of hits) {
      const newest = list.length ? list[list.length - 1] : 0;
      if (now - newest > sustainedWindowMs) hits.delete(key);
    }
    for (const [key, until] of bans) {
      if (until <= now) bans.delete(key);
    }
    for (const [key, entry] of strikes) {
      if (now - entry.first > STRIKE_WINDOW_MS) strikes.delete(key);
    }
  }

  function refuse(key, now, retryAfter) {
    const entry = strikes.get(key);
    if (!entry || now - entry.first > STRIKE_WINDOW_MS) {
      strikes.set(key, { count: 1, first: now });
    } else {
      entry.count += 1;
      if (entry.count >= BAN_STRIKES) {
        bans.set(key, now + BAN_MS);
        strikes.delete(key);
        return { ok: false, retryAfter: Math.ceil(BAN_MS / 1000), banned: true };
      }
    }
    return { ok: false, retryAfter: Math.max(1, retryAfter) };
  }

  return {
    check(key, now = Date.now()) {
      seen += 1;
      if (seen % 500 === 0 || hits.size > MAX_KEYS) prune(now);

      const bannedUntil = bans.get(key);
      if (bannedUntil && bannedUntil > now) {
        return { ok: false, retryAfter: Math.ceil((bannedUntil - now) / 1000), banned: true };
      }

      const list = hits.get(key) || [];
      const sustainedStart = now - sustainedWindowMs;
      const burstStart = now - burstWindowMs;
      const recent = list.filter((stamp) => stamp > sustainedStart);

      if (recent.length >= sustainedLimit) {
        hits.set(key, recent);
        return refuse(key, now, Math.ceil((recent[0] + sustainedWindowMs - now) / 1000));
      }

      const inBurst = recent.filter((stamp) => stamp > burstStart);
      if (inBurst.length >= burstLimit) {
        hits.set(key, recent);
        return refuse(key, now, Math.ceil((inBurst[0] + burstWindowMs - now) / 1000));
      }

      recent.push(now);
      hits.set(key, recent);
      return { ok: true };
    },
  };
}

// In-flight requests per client, so one address cannot open a hundred slow
// calls at once.
export function createConcurrencyGate(limit) {
  const active = new Map();
  return {
    enter(key) {
      const count = active.get(key) || 0;
      if (count >= limit) return false;
      active.set(key, count + 1);
      return true;
    },
    leave(key) {
      const count = active.get(key) || 0;
      if (count <= 1) active.delete(key);
      else active.set(key, count - 1);
    },
  };
}

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self' https://marko.win https://status.marko.win https://api.marko.win",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export function securityHeaders() {
  return {
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    "Permissions-Policy":
      "accelerometer=(), autoplay=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), " +
      "magnetometer=(), microphone=(), midi=(), payment=(), usb=(), xr-spatial-tracking=()",
  };
}

// Data routes may be read by the three sites only. Never a wildcard origin.
// When a request carries an allowed Origin, echo that origin. Otherwise keep
// the original site origin for clients that do not send one.
export function corsHeaders(req) {
  const origin = String(headerValue(req, "origin") || "").trim().toLowerCase();
  const allow = CORS_ORIGINS.has(origin) ? origin : "https://marko.win";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, HEAD",
    "Access-Control-Allow-Headers": "Accept",
    Vary: "Origin",
  };
}

export class ReadError extends Error {}

// Read a remote JSON answer with a hard size limit and a content type check.
export async function readJsonCapped(response, maxBytes) {
  const type = String(response.headers.get("content-type") || "").toLowerCase();
  if (!type.includes("application/json")) throw new ReadError("content_type");

  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new ReadError("too_large");

  if (!response.body) throw new ReadError("empty");

  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel();
        throw new ReadError("too_large");
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The stream is already closed.
    }
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ReadError("bad_json");
  }
}
