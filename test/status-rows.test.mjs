import test from "node:test";
import assert from "node:assert/strict";
import { buildSnapshot } from "../shared/watch.mjs";

// These tests use a fake http call. No test touches the network.
// Each row has its own states: up, degraded (slow), down (error or no answer
// in 3 s) and unknown (name or connection).

const GITHUB_URL = "https://api.marko.win/v1/github/repos";
const MARKO_URL = "https://marko.win/";
const NOTES_URL = "https://notes.marko.win/health";
const ALERTS_URL = "https://alerts.marko.win/";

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

test("the page has four rows and the summary counts them", async () => {
  const http = byUrl({
    [GITHUB_URL]: () => json(200, { ok: true }),
    [MARKO_URL]: () => plain(200),
    [NOTES_URL]: () => json(200, { ok: true, service: "notes" }),
    [ALERTS_URL]: () => plain(200),
  });
  const data = await buildSnapshot({ http });
  assert.deepEqual(
    data.services.map((row) => row.name),
    ["github api", "marko.win", "notes", "alerts"]
  );
  assert.equal(data.services.some((row) => /tunnel/i.test(row.name)), false);
  assert.equal(data.summary.total, 4);
  assert.equal(data.summary.up, 4);
  assert.equal(data.services.find((row) => row.key === "github").code, 200);
  assert.equal(data.services.find((row) => row.key === "markowin").code, 200);
  assert.equal(data.services.find((row) => row.key === "notes").code, 200);
  assert.equal(data.services.find((row) => row.key === "notes").state, "up");
  assert.equal(data.services.find((row) => row.key === "alerts").code, 200);
  assert.equal(
    data.summary.up + data.summary.degraded + data.summary.down + data.summary.unknown,
    data.summary.total
  );
});

test("an error answer is down and counted as down", async () => {
  const http = byUrl({
    [GITHUB_URL]: () => plain(500),
    [MARKO_URL]: () => plain(200),
    [NOTES_URL]: () => json(200, { ok: true, service: "notes" }),
    [ALERTS_URL]: () => plain(200),
  });
  const data = await buildSnapshot({ http });
  const github = data.services.find((row) => row.key === "github");
  const marko = data.services.find((row) => row.key === "markowin");
  assert.equal(github.state, "down");
  assert.equal(github.detail, "HTTP 500");
  assert.equal(github.code, 500);
  assert.equal(marko.state, "up");
  assert.equal(marko.detail, "HTTP 200");
  assert.equal(marko.code, 200);
  assert.equal(data.summary.total, 4);
  assert.equal(data.summary.up, 3);
  assert.equal(data.summary.down, 1);
});

test("a name that does not resolve is unknown, not down", async () => {
  const http = byUrl({
    [GITHUB_URL]: () => json(200, { ok: true }),
    [MARKO_URL]: () => dns("ENOTFOUND"),
    [NOTES_URL]: () => json(200, { ok: true, service: "notes" }),
    [ALERTS_URL]: () => plain(200),
  });
  const data = await buildSnapshot({ http });
  const marko = data.services.find((row) => row.key === "markowin");
  assert.equal(marko.state, "unknown");
  assert.match(marko.detail, /The name did not resolve/);
  assert.equal(marko.code, null);
  assert.equal(data.summary.total, 4);
  assert.equal(data.summary.up, 3);
  assert.equal(data.summary.unknown, 1);
  assert.equal(data.summary.down, 0);
});
