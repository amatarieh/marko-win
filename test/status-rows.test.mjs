import test from "node:test";
import assert from "node:assert/strict";
import { buildSnapshot } from "../api/services.mjs";

// These tests use a fake http call. No test touches the network.
// The one row has its states: up, degraded (slow), down (error or no answer
// in 3 s) and unknown (name or connection).

const GITHUB_URL = "http://127.0.0.1:9022/v1/github/repos";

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

test("the page has one row and the summary counts it", async () => {
  const http = byUrl({
    [GITHUB_URL]: () => json(200, { ok: true }),
  });
  const data = await buildSnapshot({ http });
  assert.deepEqual(
    data.services.map((row) => row.name),
    ["github api"]
  );
  assert.equal(data.services.some((row) => /tunnel/i.test(row.name)), false);
  assert.equal(data.summary.total, 1);
  assert.equal(data.summary.up, 1);
  assert.equal(data.services.find((row) => row.key === "github").code, 200);
  assert.equal(
    data.summary.up + data.summary.degraded + data.summary.down + data.summary.unknown,
    data.summary.total
  );
});

test("an error answer is down and counted as down", async () => {
  const http = byUrl({
    [GITHUB_URL]: () => plain(500),
  });
  const data = await buildSnapshot({ http });
  const github = data.services.find((row) => row.key === "github");
  assert.equal(github.state, "down");
  assert.equal(github.detail, "HTTP 500");
  assert.equal(github.code, 500);
  assert.equal(data.summary.total, 1);
  assert.equal(data.summary.up, 0);
  assert.equal(data.summary.down, 1);
});

test("a name that does not resolve is unknown, not down", async () => {
  const http = byUrl({
    [GITHUB_URL]: () => dns("ENOTFOUND"),
  });
  const data = await buildSnapshot({ http });
  const github = data.services.find((row) => row.key === "github");
  assert.equal(github.state, "unknown");
  assert.match(github.detail, /The name did not resolve/);
  assert.equal(github.code, null);
  assert.equal(data.summary.unknown, 1);
  assert.equal(data.summary.down, 0);
});
