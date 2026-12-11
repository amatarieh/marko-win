import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSnapshot,
  checkHacApi,
  checkHacApp,
  HAC_API_HEALTH_URL,
  HAC_API_SCHOOL_URL,
  HAC_APP_URL,
} from "../api/services.mjs";

// These tests use a fake http call. No test touches the network.
// Each row has its own states: up, degraded (slow or partly broken), down
// (error or no answer in 3 s) and unknown (name or connection).

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function plain(status) {
  return new Response("not json", {
    status,
    headers: { "content-type": "text/plain" },
  });
}

function timeout() {
  const error = new Error("The operation was aborted");
  error.name = "TimeoutError";
  return Promise.reject(error);
}

function dns(code = "ENOTFOUND") {
  const error = new TypeError("fetch failed");
  error.cause = { code, message: "getaddrinfo " + code };
  return Promise.reject(error);
}

function byUrl(map, fallback) {
  return async (url) => {
    const match = Object.keys(map).find((key) => url === key || url.indexOf(key) === 0);
    if (match) return map[match]();
    if (fallback) return fallback(url);
    throw new Error(`No fake answer for ${url}`);
  };
}

const APP = { url: HAC_APP_URL };
const API = { url: HAC_API_HEALTH_URL };

/* ---------- HAC Viewer app row ---------- */

test("app row: a healthy answer is up and says how long it took", async () => {
  const result = await checkHacApp(APP, { http: async () => json(200, { ok: true }) });
  assert.equal(result.state, "up");
  assert.match(result.detail, /^Answered in \d+ ms$/);
});

test("app row: a slow answer is degraded", async () => {
  const result = await checkHacApp(APP, {
    http: async () => json(200, { ok: true }),
    slowMs: 0,
  });
  assert.equal(result.state, "degraded");
  assert.match(result.detail, /^Slow answer: \d+ ms$/);
});

test("app row: an unreadable answer is degraded", async () => {
  const result = await checkHacApp(APP, { http: async () => plain(200) });
  assert.equal(result.state, "degraded");
  assert.equal(result.detail, "The answer was not readable");
});

test("app row: an error answer is down", async () => {
  const result = await checkHacApp(APP, { http: async () => plain(500) });
  assert.equal(result.state, "down");
  assert.equal(result.detail, "HTTP 500");
});

test("app row: no answer in 3 s is down", async () => {
  const result = await checkHacApp(APP, { http: timeout, timeoutMs: 3000 });
  assert.equal(result.state, "down");
  assert.equal(result.detail, "No answer in 3 s");
});

test("app row: a name that does not resolve is unknown", async () => {
  const result = await checkHacApp(APP, { http: () => dns("ENOTFOUND") });
  assert.equal(result.state, "unknown");
  assert.match(result.detail, /The name did not resolve/);
});

test("app row: a refused connection is unknown", async () => {
  const result = await checkHacApp(APP, { http: () => dns("ECONNREFUSED") });
  assert.equal(result.state, "unknown");
  assert.match(result.detail, /connection was refused/);
});

/* ---------- HAC Viewer API row ---------- */

test("api row: healthy API and school status are up", async () => {
  const http = byUrl({
    [HAC_API_HEALTH_URL]: () => json(200, { ok: true, status: "up" }),
    [HAC_API_SCHOOL_URL]: () => json(200, { ok: true, data: { schoolReachable: true } }),
  });
  const result = await checkHacApi(API, { http });
  assert.equal(result.state, "up");
  assert.match(result.detail, /^Answered in \d+ ms$/);
});

test("api row: a slow answer is degraded", async () => {
  const http = byUrl({
    [HAC_API_HEALTH_URL]: () => json(200, { ok: true }),
    [HAC_API_SCHOOL_URL]: () => json(200, { ok: true, data: { schoolReachable: true } }),
  });
  const result = await checkHacApi(API, { http, slowMs: 0 });
  assert.equal(result.state, "degraded");
  assert.match(result.detail, /^Slow answer: \d+ ms$/);
});

test("api row: a missing sign-in browser is degraded, not down", async () => {
  const http = byUrl({
    [HAC_API_HEALTH_URL]: () => json(200, { ok: true }),
    [HAC_API_SCHOOL_URL]: () => json(503, { ok: false, error: { code: "browser_unavailable" } }),
  });
  const result = await checkHacApi(API, { http });
  assert.equal(result.state, "degraded");
  assert.equal(result.detail, "The sign-in browser is missing");
});

test("api row: a school that cannot be reached is degraded", async () => {
  const http = byUrl({
    [HAC_API_HEALTH_URL]: () => json(200, { ok: true }),
    [HAC_API_SCHOOL_URL]: () => json(200, { ok: true, data: { schoolReachable: false } }),
  });
  const result = await checkHacApi(API, { http });
  assert.equal(result.state, "degraded");
  assert.equal(result.detail, "The school could not be reached");
});

test("api row: an unreadable school status is degraded", async () => {
  const http = byUrl({
    [HAC_API_HEALTH_URL]: () => json(200, { ok: true }),
    [HAC_API_SCHOOL_URL]: () => plain(200),
  });
  const result = await checkHacApi(API, { http });
  assert.equal(result.state, "degraded");
  assert.equal(result.detail, "The school status was not readable");
});

test("api row: gone HAC routes are down", async () => {
  const http = byUrl({
    [HAC_API_HEALTH_URL]: () => json(200, { ok: true }),
    [HAC_API_SCHOOL_URL]: () => json(404, { ok: false, error: { code: "not_found", message: "No route" } }),
  });
  const result = await checkHacApi(API, { http });
  assert.equal(result.state, "down");
  assert.equal(result.detail, "The HAC routes are gone (HTTP 404)");
});

test("api row: the school status that does not answer is degraded", async () => {
  const http = byUrl({
    [HAC_API_HEALTH_URL]: () => json(200, { ok: true }),
    [HAC_API_SCHOOL_URL]: timeout,
  });
  const result = await checkHacApi(API, { http });
  assert.equal(result.state, "degraded");
  assert.equal(result.detail, "The school status did not answer");
});

test("api row: an error answer from health is down", async () => {
  const http = byUrl({
    [HAC_API_HEALTH_URL]: () => plain(500),
    [HAC_API_SCHOOL_URL]: () => json(200, { ok: true, data: {} }),
  });
  const result = await checkHacApi(API, { http });
  assert.equal(result.state, "down");
  assert.equal(result.detail, "HTTP 500");
});

test("api row: no answer in 3 s is down", async () => {
  const result = await checkHacApi(API, { http: timeout, timeoutMs: 3000 });
  assert.equal(result.state, "down");
  assert.equal(result.detail, "No answer in 3 s");
});

test("api row: a name that does not resolve is unknown", async () => {
  const result = await checkHacApi(API, { http: () => dns("ENOTFOUND") });
  assert.equal(result.state, "unknown");
  assert.match(result.detail, /The name did not resolve/);
});

/* ---------- the list itself ---------- */

test("the page has four rows, no tunnel row, and the summary counts them", async () => {
  const http = byUrl(
    {
      [HAC_APP_URL]: () => json(200, { ok: true }),
      [HAC_API_HEALTH_URL]: () => json(200, { ok: true }),
      [HAC_API_SCHOOL_URL]: () => json(200, { ok: true, data: { schoolReachable: true } }),
    },
    () => json(200, { ok: true })
  );
  const data = await buildSnapshot({ http });
  assert.deepEqual(
    data.services.map((row) => row.name),
    ["GitHub API", "HAC Viewer app", "HAC Viewer API", "marko.win"]
  );
  assert.equal(data.services.some((row) => /tunnel/i.test(row.name)), false);
  assert.equal(data.summary.total, 4);
  assert.equal(
    data.summary.up + data.summary.degraded + data.summary.down + data.summary.unknown,
    4
  );
});

test("the app detail says what happened, not the badge word or the account", async () => {
  const result = await checkHacApp(APP, { http: async () => json(200, { ok: true, signedIn: true }) });
  assert.match(result.detail, /^Answered in \d+ ms$/);
  assert.doesNotMatch(result.detail, /\bup\b/i);
  assert.doesNotMatch(result.detail, /sign|account|user/i);
});


test("the list has two separate HAC rows, each with its own state", async () => {
  const http = byUrl({
    [HAC_APP_URL]: () => json(200, { ok: true }),
    [HAC_API_HEALTH_URL]: () => json(200, { ok: true }),
    [HAC_API_SCHOOL_URL]: () => json(200, { ok: true, data: { schoolReachable: false } }),
  });
  const data = await buildSnapshot({ http });
  const app = data.services.find((row) => row.name === "HAC Viewer app");
  const api = data.services.find((row) => row.name === "HAC Viewer API");
  assert.ok(app, "the app row exists");
  assert.ok(api, "the API row exists");
  assert.equal(app.link, "https://hac.marko.win");
  assert.equal(api.link, "https://api.marko.win/v1/health");
  assert.equal(app.state, "up");
  assert.equal(api.state, "degraded");
  assert.equal(data.summary.total, data.services.length);
  assert.equal(
    data.summary.up + data.summary.degraded + data.summary.down + data.summary.unknown,
    data.summary.total
  );
});
