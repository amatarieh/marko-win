// HAC API: the school side of the personal Home Access Center viewer.
//
// It runs inside the existing api.marko.win service on port 9022. It does not
// open a port of its own and it does not touch the marko.win routes.
//
// The school reader is the shared module the HAC app uses (lib/ of the app).
// This file is only the HTTP layer: a session, strict input checks, CORS for
// two exact origins, rate limits, and JSON answers.
//
// Nothing here returns a password, a school cookie, a session token, a stack
// trace or a raw school page.

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PREFIX = "/v1/hac/";
const ALLOWED_HOSTS = new Set(["api.marko.win", "localhost", "127.0.0.1"]);
const ALLOWED_ORIGINS = new Set([
  "https://hac.marko.win",
  "http://127.0.0.1:8140",
]);

const SESSION_COOKIE = "__Host-hac_api";
const SESSION_IDLE_MS = 8 * 60 * 60 * 1000;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_GLOBAL_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_GLOBAL_MAX = 40;
const BODY_LIMIT = 4096;
const URL_LIMIT = 1024;

const BASE_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cache-Control": "no-store",
};

const READ_ROUTES = new Set([
  "session",
  "grades",
  "reportcard",
  "ipr",
  "transcript",
  "rank",
  "assignments",
  "attendance",
  "schedule",
  "gpa",
  "export.csv",
  "export.pdf",
  "status",
]);

class ApiError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

function originOf(req) {
  const value = req.headers.origin;
  return typeof value === "string" ? value.trim() : "";
}

function corsFor(origin) {
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    Vary: "Origin",
  };
}

function clientIp(req) {
  const peer = String((req.socket && req.socket.remoteAddress) || "")
    .replace(/^::ffff:/, "")
    .toLowerCase();
  if (peer === "127.0.0.1" || peer === "::1" || peer === "local") {
    const direct = String(req.headers["cf-connecting-ip"] || "").trim();
    if (/^[0-9a-fA-F:.]{3,45}$/.test(direct)) return direct.toLowerCase();
  }
  return peer || "local";
}

function cookie(name, value, maxAgeSeconds) {
  return [
    `${name}=${value}`,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ].join("; ");
}

function readCookie(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at === -1) continue;
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return "";
}

function decodeUtf8(buffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new ApiError(400, "bad_encoding", "The request body must be UTF-8.");
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const type = String(req.headers["content-type"] || "").toLowerCase();
    if (!type.startsWith("application/json")) {
      reject(new ApiError(415, "bad_content_type", "Send the body as application/json."));
      req.resume();
      return;
    }
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(new ApiError(413, "body_too_large", "The request body is too large."));
        return;
      }
      try {
        resolve(decodeUtf8(Buffer.concat(chunks)));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", () => reject(new ApiError(400, "bad_body", "The request body could not be read.")));
  });
}

export function createHacApi({ coreDir, dataDir, log = () => {} } = {}) {
  const dir = coreDir || process.env.HAC_CORE_DIR || "C:\\sites\\hac\\lib";
  if (!process.env.HAC_DATA_DIR) {
    process.env.HAC_DATA_DIR = dataDir || process.env.HAC_API_DATA_DIR || "C:\\ProgramData\\HacViewerApi";
  }
  // The API has no notice screen. The browser app keeps its own consent gate.
  if (!process.env.HAC_REQUIRE_CONSENT) process.env.HAC_REQUIRE_CONSENT = "0";

  let corePromise = null;
  function core() {
    if (!corePromise) {
      corePromise = (async () => {
        const load = (name) => import(pathToFileURL(join(dir, name)).href);
        const [service, grades, exports, errors, validate, config] = await Promise.all([
          load("service.mjs"),
          load("grades.mjs"),
          load("exports.mjs"),
          load("hac/errors.mjs"),
          load("validate.mjs"),
          load("config.mjs"),
        ]);
        return { service, grades, exports, errors, validate, config };
      })();
    }
    return corePromise;
  }

  const sessions = new Map();
  const limits = new Map();
  const locks = new Map();
  let globalFailures = [];

  function rate(ip, bucket, limit, windowMs) {
    const now = Date.now();
    const key = `${bucket}|${ip}`;
    const entry = limits.get(key);
    if (!entry || now > entry.resetAt) {
      limits.set(key, { count: 1, resetAt: now + windowMs });
      return { ok: true };
    }
    entry.count += 1;
    if (entry.count > limit) {
      return { ok: false, retryAfter: Math.ceil((entry.resetAt - now) / 1000) };
    }
    return { ok: true };
  }

  function loginAllowed(ip) {
    const now = Date.now();
    const lock = locks.get(ip);
    if (lock && lock.until > now) {
      return { ok: false, retryAfter: Math.ceil((lock.until - now) / 1000) };
    }
    globalFailures = globalFailures.filter((stamp) => now - stamp < LOGIN_GLOBAL_WINDOW_MS);
    if (globalFailures.length >= LOGIN_GLOBAL_MAX) {
      const oldest = globalFailures[0] || now;
      return {
        ok: false,
        retryAfter: Math.ceil((oldest + LOGIN_GLOBAL_WINDOW_MS - now) / 1000),
      };
    }
    return { ok: true };
  }

  function loginFailed(ip) {
    const now = Date.now();
    const entry = locks.get(ip) || { failures: 0, until: 0 };
    entry.failures += 1;
    if (entry.failures >= LOGIN_MAX_FAILURES) entry.until = now + LOGIN_LOCK_MS;
    locks.set(ip, entry);
    globalFailures.push(now);
  }

  function sessionFor(req) {
    const token = readCookie(req, SESSION_COOKIE);
    if (!token) return null;
    const session = sessions.get(token);
    if (!session) return null;
    const now = Date.now();
    if (now - session.lastSeen > SESSION_IDLE_MS) {
      sessions.delete(token);
      return null;
    }
    session.lastSeen = now;
    return session;
  }

  function createSession() {
    const token = randomBytes(24).toString("hex");
    const now = Date.now();
    sessions.set(token, { createdAt: now, lastSeen: now });
    return token;
  }

  setInterval(() => {
    const now = Date.now();
    for (const [token, session] of sessions) {
      if (now - session.lastSeen > SESSION_IDLE_MS) sessions.delete(token);
    }
    for (const [key, entry] of limits) {
      if (now > entry.resetAt) limits.delete(key);
    }
    for (const [ip, entry] of locks) {
      if (entry.until && entry.until < now) locks.delete(ip);
    }
    globalFailures = globalFailures.filter((stamp) => now - stamp < LOGIN_GLOBAL_WINDOW_MS);
  }, 5 * 60 * 1000).unref();

  function send(req, res, status, body, extra = {}) {
    const headers = {
      ...BASE_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      ...corsFor(originOf(req)),
      ...extra,
    };
    const text = JSON.stringify(body);
    res.writeHead(status, headers);
    if (req.method === "HEAD") res.end();
    else res.end(text);
  }

  function fail(req, res, error) {
    if (error instanceof ApiError) {
      send(req, res, error.status, { ok: false, error: { code: error.code, message: error.message } }, error.headers);
      return;
    }
    log("hac api: request failed");
    send(req, res, 500, {
      ok: false,
      error: { code: "internal", message: "The request failed." },
    });
  }

  function query(url, allowed) {
    const fields = {};
    for (const key of new Set(url.searchParams.keys())) {
      if (!allowed.includes(key)) {
        throw new ApiError(400, "bad_query", "This address has a value that is not allowed.");
      }
      const values = url.searchParams.getAll(key);
      if (values.length !== 1) {
        throw new ApiError(400, "bad_query", "A value was sent more than once.");
      }
      fields[key] = values[0];
    }
    return fields;
  }

  function requireSession(req) {
    const session = sessionFor(req);
    if (!session) {
      throw new ApiError(401, "unauthorized", "Sign in first.");
    }
    return session;
  }

  async function handle(req, res, path) {
    const started = Date.now();
    const ip = clientIp(req);
    const name = path.slice(PREFIX.length);
    const url = new URL(req.url, "http://127.0.0.1");

    try {
      const host = String(req.headers.host || "").split(":")[0].toLowerCase();
      if (!ALLOWED_HOSTS.has(host)) {
        throw new ApiError(421, "bad_host", "This host is not served here.");
      }
      const origin = originOf(req);
      if (origin && !ALLOWED_ORIGINS.has(origin)) {
        throw new ApiError(403, "bad_origin", "This origin is not allowed.");
      }
      if (String(req.url || "").length > URL_LIMIT) {
        throw new ApiError(414, "uri_too_long", "The address is too long.");
      }

      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          ...BASE_HEADERS,
          ...corsFor(origin),
          "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Accept",
          "Access-Control-Max-Age": "600",
        });
        res.end();
        return;
      }

      if (!READ_ROUTES.has(name) && name !== "login" && name !== "logout") {
        throw new ApiError(404, "not_found", "No route here.");
      }

      const general = rate(ip, "hac", 120, 60 * 1000);
      if (!general.ok) {
        throw new ApiError(429, "rate_limited", "Too many requests. Try again soon.", {
          "Retry-After": String(general.retryAfter || 60),
        });
      }

      if (name === "session") {
        query(url, []);
        if (req.method !== "GET" && req.method !== "HEAD") {
          throw new ApiError(405, "method_not_allowed", "Only GET is allowed here.", {
            Allow: "GET, HEAD",
          });
        }
        const session = sessionFor(req);
        send(req, res, 200, {
          ok: true,
          data: {
            signedIn: Boolean(session),
            expiresAt: session ? new Date(session.lastSeen + SESSION_IDLE_MS).toISOString() : null,
          },
        });
        return;
      }

      if (name === "login") {
        if (req.method !== "POST") {
          throw new ApiError(405, "method_not_allowed", "Only POST is allowed here.", {
            Allow: "POST",
          });
        }
        const gate = loginAllowed(ip);
        if (!gate.ok) {
          throw new ApiError(429, "login_locked", "Too many sign-in attempts. Try again later.", {
            "Retry-After": String(gate.retryAfter || 60),
          });
        }
        const modules = await core();
        const text = await readJson(req);
        let body;
        try {
          body = modules.validate.parseJsonObject(text, BODY_LIMIT);
          const fields = modules.validate.loginFields(body);
          await modules.service.login(fields.username, fields.password);
        } catch (error) {
          if (error instanceof modules.validate.ValidationError) {
            throw new ApiError(400, "bad_request", error.message);
          }
          if (error instanceof modules.errors.SchoolLoginError) {
            loginFailed(ip);
            throw new ApiError(401, "login_failed", "The school did not accept that user name or password.");
          }
          if (error instanceof modules.errors.PageChangedError) {
            throw new ApiError(502, "page_changed", "The school changed its sign-in page. Update needed.");
          }
          if (error instanceof modules.errors.SchoolNetworkError) {
            throw new ApiError(502, "school_unreachable", "The school's site could not be reached.");
          }
          if (error && error.name === "BrowserUnavailableError") {
            throw new ApiError(503, "browser_unavailable", "The sign in browser did not start.");
          }
          throw error;
        }
        locks.delete(ip);
        const token = createSession();
        send(
          req,
          res,
          200,
          {
            ok: true,
            data: { signedIn: true, expiresAt: new Date(Date.now() + SESSION_IDLE_MS).toISOString() },
          },
          { "Set-Cookie": cookie(SESSION_COOKIE, token, SESSION_IDLE_MS / 1000) }
        );
        return;
      }

      if (name === "status") {
        query(url, []);
        if (req.method !== "GET" && req.method !== "HEAD") {
          throw new ApiError(405, "method_not_allowed", "Only GET is allowed here.", {
            Allow: "GET, HEAD",
          });
        }
        const modules = await core();
        const status = await modules.service.statusInfo();
        send(req, res, 200, {
          ok: true,
          data: {
            schoolReachable:
              status.lastAttempt && typeof status.lastAttempt.ok === "boolean"
                ? status.lastAttempt.ok
                : null,
            lastAttemptAt: status.lastAttempt ? status.lastAttempt.at : null,
            lastFetchAt: status.lastFetchAt,
            cacheAgeSeconds: status.cacheAgeSeconds,
            hasData: status.hasData,
            cacheSeconds: 900,
            sections: status.sections,
          },
        });
        return;
      }

      if (name === "logout") {
        if (req.method !== "POST") {
          throw new ApiError(405, "method_not_allowed", "Only POST is allowed here.", {
            Allow: "POST",
          });
        }
        requireSession(req);
        sessions.delete(readCookie(req, SESSION_COOKIE));
        await readJson(req).catch(() => "{}");
        send(req, res, 200, { ok: true, data: { signedIn: false } }, {
          "Set-Cookie": cookie(SESSION_COOKIE, "", 0),
        });
        return;
      }

      requireSession(req);

      if (req.method !== "GET" && req.method !== "HEAD") {
        throw new ApiError(405, "method_not_allowed", "Only GET is allowed here.", {
          Allow: "GET, HEAD",
        });
      }

      const modules = await core();

      if (name === "export.csv" || name === "export.pdf") {
        const fields = query(url, ["view", "course"]);
        const view = fields.view || "grades";
        if (!modules.exports.VIEWS.includes(view)) {
          throw new ApiError(400, "bad_query", "That view is not valid.");
        }
        let courseId = "";
        try {
          courseId = modules.validate.requireCourseId(fields.course);
        } catch {
          throw new ApiError(400, "bad_query", "That course id is not valid.");
        }
        const result = await modules.service.ensureData();
        if (!result.snapshot) throw new ApiError(404, "no_data", "No data is cached yet.");
        const format = name.endsWith("csv") ? "csv" : "pdf";
        const body =
          format === "csv"
            ? modules.exports.buildCsv(view, result.snapshot, { courseId })
            : modules.exports.buildPdf(view, result.snapshot, { courseId });
        const filename = modules.exports.exportName(view, format);
        res.writeHead(200, {
          ...BASE_HEADERS,
          ...corsFor(origin),
          "Content-Type": format === "csv" ? "text/csv; charset=utf-8" : "application/pdf",
          "Content-Disposition": `attachment; filename="${filename}"`,
        });
        res.end(req.method === "HEAD" ? undefined : body);
        return;
      }

      const allowQuery = [];
      if (name === "assignments" || name === "gpa") allowQuery.push("course");
      if (name === "grades" || name === "assignments") allowQuery.push("quarter");
      if (name === "ipr") allowQuery.push("date");
      const fields = query(url, allowQuery);
      let courseId = "";
      try {
        courseId = modules.validate.requireCourseId(fields.course);
      } catch {
        throw new ApiError(400, "bad_query", "That course id is not valid.");
      }
      const quarter = (fields.quarter || "").slice(0, 40);
      if (quarter && !/^[A-Za-z0-9._-]{1,40}$/.test(quarter)) {
        throw new ApiError(400, "bad_query", "That marking period is not valid.");
      }

      const result = await modules.service.ensureData();
      const snapshot = result.snapshot;
      const meta = {
        cached: Boolean(result.cached),
        fetchedAt: snapshot ? snapshot.fetchedAt : null,
        warnings: snapshot && snapshot.warnings ? snapshot.warnings.length : 0,
      };

      if (name === "grades") {
        const picked = quarter
          ? (snapshot.quarters || []).find((item) => item.value === quarter)
          : null;
        if (quarter && !picked) {
          throw new ApiError(404, "no_quarter", "That marking period is not in the cached copy.");
        }
        const courses = ((picked ? picked.courses : snapshot.courses) || []).map((course) => {
          const points = modules.grades.pointsSummary(course);
          return {
            id: course.id,
            code: course.code,
            name: course.name,
            letter: modules.grades.courseLetter(course),
            percent: modules.grades.currentPercent(course),
            missing: points.missing,
            earned: points.earned,
            possible: points.possible,
          };
        });
        send(req, res, 200, {
          ok: true,
          data: { quarter: picked ? { value: picked.value, label: picked.label } : null, courses },
          meta,
        });
        return;
      }

      if (name === "assignments") {
        const all = snapshot.courses || [];
        const chosen = courseId ? all.filter((course) => course.id === courseId) : all;
        if (courseId && chosen.length === 0) {
          throw new ApiError(404, "no_course", "That course is not in the cached copy.");
        }
        const courses = chosen.map((course) => ({
          id: course.id,
          code: course.code,
          name: course.name,
          categories: course.categories || [],
          assignments: (course.assignments || []).map((assignment) => ({
            name: assignment.name,
            due: assignment.due,
            assigned: assignment.assigned,
            category: assignment.category,
            score: assignment.score,
            possible: assignment.possible,
            percent: assignment.percent,
            missing: Boolean(assignment.missing),
          })),
        }));
        send(req, res, 200, { ok: true, data: { courses }, meta });
        return;
      }

      if (name === "schedule") {
        send(req, res, 200, { ok: true, data: { classes: snapshot.classes || [] }, meta });
        return;
      }

      if (name === "attendance") {
        const attendance = snapshot.attendance || { events: [], recognised: false };
        send(req, res, 200, {
          ok: true,
          data: {
            recognised: Boolean(attendance.recognised),
            events: attendance.events || [],
          },
          meta,
        });
        return;
      }

      if (name === "gpa") {
        const detail = snapshot.gpaDetail || {};
        send(req, res, 200, {
          ok: true,
          data: {
            // "gpa" is the cumulative number kept for older clients.
            gpa: snapshot.gpa == null ? null : snapshot.gpa,
            cumulative: snapshot.gpa == null ? null : snapshot.gpa,
            weighted: detail.weighted == null ? null : detail.weighted,
            college: detail.college == null ? null : detail.college,
            rank: detail.rank || null,
            quartile: detail.quartile || null,
            labels: {
              cumulative: "Cumulative GPA",
              weighted: "Weighted GPA",
              college: "College GPA",
            },
          },
          meta,
        });
        return;
      }

      if (name === "reportcard" || name === "ipr") {
        const source = name === "reportcard" ? snapshot.reportCard : snapshot.ipr;
        const offered = Boolean(source && source.offered);
        send(req, res, 200, {
          ok: true,
          data: {
            offered,
            message: offered
              ? null
              : name === "reportcard"
                ? "This school does not list a report card in HAC."
                : "This school does not list interim progress reports in HAC.",
            ...(name === "reportcard" ? { terms: source ? source.terms : [] } : source ? source : {}),
          },
          meta,
        });
        return;
      }

      if (name === "transcript") {
        const source = snapshot.transcript || { offered: false, years: [] };
        send(req, res, 200, {
          ok: true,
          data: {
            offered: Boolean(source.offered),
            message: source.offered ? null : "This school does not list a transcript in HAC.",
            years: source.years || [],
            gpa: snapshot.gpaDetail || {},
          },
          meta,
        });
        return;
      }

      if (name === "rank") {
        const detail = snapshot.gpaDetail || {};
        const offered = Boolean(detail.rank || detail.quartile);
        send(req, res, 200, {
          ok: true,
          data: {
            offered,
            message: offered ? null : "This school does not list a class rank in HAC.",
            rank: detail.rank || null,
            quartile: detail.quartile || null,
          },
          meta,
        });
        return;
      }

      throw new ApiError(404, "not_found", "No route here.");
    } catch (error) {
      fail(req, res, error);
    } finally {
      log(`hac api ${req.method || "GET"} ${PREFIX}${name} ${res.statusCode} ${Date.now() - started}ms`);
    }
  }

  return function route(req, res) {
    try {
      const raw = String(req.url || "/");
      const cut = raw.split("?")[0].split("#")[0];
      let path;
      try {
        path = decodeURIComponent(cut);
      } catch {
        path = null;
      }
      if (!path || !path.startsWith(PREFIX)) {
        res.writeHead(404, { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: { code: "not_found", message: "No route here." } }));
        return;
      }
      handle(req, res, path);
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: { code: "internal", message: "The request failed." } }));
      } else {
        res.end();
      }
    }
  };
}
