// Shared safety code for both ports: security headers, CORS, per client rate
// limits and safe reading of a remote JSON answer.
//
// Limits are small and fixed. Nothing here reads user input except the client
// address, and that is checked with a regex before it is used as a key.

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6 = /^[0-9a-fA-F:.]{2,45}$/;

const MAX_KEYS = 20000;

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

// The tunnel connects from this machine, so a loopback peer is either the
// tunnel or a local process. For the tunnel, take the client address from the
// header the tunnel sets. Anything that does not look like an IP is ignored.
export function clientKey(req) {
  const socket = (req.socket && req.socket.remoteAddress) || "";
  const peer = socket.replace(/^::ffff:/, "");
  const loopback = peer === "127.0.0.1" || peer === "::1" || peer === "0.0.0.0" || peer === "";

  if (loopback) {
    const direct = headerValue(req, "cf-connecting-ip");
    if (isValidIp(direct)) return direct.trim();

    const forwarded = headerValue(req, "x-forwarded-for");
    if (typeof forwarded === "string") {
      const first = forwarded.split(",")[0].trim();
      if (isValidIp(first)) return first;
    }
  }

  return isValidIp(peer) ? peer : "local";
}

// Two windows per bucket: a short burst window and a longer sustained window.
export function createLimiter({ burstLimit, burstWindowMs, sustainedLimit, sustainedWindowMs }) {
  const hits = new Map();
  let seen = 0;

  function prune(now) {
    for (const [key, list] of hits) {
      const newest = list.length ? list[list.length - 1] : 0;
      if (now - newest > sustainedWindowMs) hits.delete(key);
    }
  }

  return {
    check(key, now = Date.now()) {
      seen += 1;
      if (seen % 500 === 0 || hits.size > MAX_KEYS) prune(now);

      const list = hits.get(key) || [];
      const sustainedStart = now - sustainedWindowMs;
      const burstStart = now - burstWindowMs;
      const recent = list.filter((stamp) => stamp > sustainedStart);

      if (recent.length >= sustainedLimit) {
        hits.set(key, recent);
        const oldest = recent[0];
        return { ok: false, retryAfter: Math.max(1, Math.ceil((oldest + sustainedWindowMs - now) / 1000)) };
      }

      const inBurst = recent.filter((stamp) => stamp > burstStart);
      if (inBurst.length >= burstLimit) {
        hits.set(key, recent);
        const oldest = inBurst[0];
        return { ok: false, retryAfter: Math.max(1, Math.ceil((oldest + burstWindowMs - now) / 1000)) };
      }

      recent.push(now);
      hits.set(key, recent);
      return { ok: true, remaining: Math.min(sustainedLimit - recent.length, burstLimit - inBurst.length - 1) };
    },
  };
}

const CORS_ORIGIN = "https://marko.win";

export function securityHeaders({ json = false } = {}) {
  const headers = {
    "Content-Security-Policy": [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self'",
      "font-src 'self'",
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy":
      "accelerometer=(), autoplay=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), " +
      "magnetometer=(), microphone=(), midi=(), payment=(), usb=(), xr-spatial-tracking=()",
  };
  if (json) headers["Vary"] = "Origin";
  return headers;
}

// Data routes may be read by the site only. No wildcard origin.
export function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": CORS_ORIGIN,
    "Access-Control-Allow-Methods": "GET, HEAD",
    "Access-Control-Allow-Headers": "Accept",
    "Vary": "Origin",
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
