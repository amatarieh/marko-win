import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHacApi } from "../api/hac.mjs";

// The school reader lives in the HAC app repository. Set HAC_CORE_DIR to its
// lib folder. Without it, this suite reports skipped tests, not failures.
const CORE_DIR = process.env.HAC_CORE_DIR || "C:\\sites\\hac\\lib";
const hasCore = existsSync(join(CORE_DIR, "service.mjs"));
const t = hasCore ? test : test.skip;

let server;
let dataDir;
let base;

test.before(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "hac-api-test-"));
  process.env.HAC_DATA_DIR = dataDir;
  process.env.HAC_CORE_DIR = CORE_DIR;
  const handler = createHacApi({ coreDir: process.env.HAC_CORE_DIR, log: () => {} });
  server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

function raw(path, { method = "GET", headers = {}, body } = {}) {
  return fetch(`${base}${path}`, { method, headers, body, redirect: "manual" });
}

function rawHost(path, host) {
  return new Promise((resolve, reject) => {
    import("node:http").then((http) => {
      const request = http.request(
        {
          host: "127.0.0.1",
          port: server.address().port,
          path,
          headers: { Host: host },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        }
      );
      request.on("error", reject);
      request.end();
    });
  });
}

t("status is public and answers JSON with security headers", async () => {
  const response = await raw("/v1/hac/status");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /application\/json/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("referrer-policy"), "same-origin");
  assert.match(response.headers.get("strict-transport-security") || "", /max-age/);
  const csp = response.headers.get("content-security-policy") || "";
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.data.hasData, false);
  assert.equal(body.data.cacheSeconds, 900);
});

t("session is public and says signed out", async () => {
  const response = await raw("/v1/hac/session");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.data.signedIn, false);
  assert.equal(body.data.expiresAt, null);
});

t("a data route without the session is 401", async () => {
  for (const path of [
    "/v1/hac/grades",
    "/v1/hac/assignments",
    "/v1/hac/attendance",
    "/v1/hac/schedule",
    "/v1/hac/gpa",
    "/v1/hac/reportcard",
    "/v1/hac/ipr",
    "/v1/hac/transcript",
    "/v1/hac/rank",
    "/v1/hac/export.csv",
    "/v1/hac/export.pdf",
  ]) {
    const response = await raw(path);
    assert.equal(response.status, 401, path);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "unauthorized");
    assert.ok(!JSON.stringify(body).includes("grade"));
  }
});

t("an unknown route is 404 and leaks nothing", async () => {
  const response = await raw("/v1/hac/not-a-route");
  assert.equal(response.status, 404);
  const body = await response.json();
  assert.deepEqual(body, {
    ok: false,
    error: { code: "not_found", message: "No route here." },
  });
});

t("another host is refused", async () => {
  assert.equal(await rawHost("/v1/hac/status", "evil.example"), 421);
  assert.equal(await rawHost("/v1/hac/status", "api.marko.win"), 200);
});

t("a foreign origin is refused", async () => {
  const response = await raw("/v1/hac/status", { headers: { Origin: "https://evil.example" } });
  assert.equal(response.status, 403);
});

t("the allowed origins get an exact CORS answer, never a wildcard", async () => {
  for (const origin of ["https://hac.marko.win", "http://127.0.0.1:8140"]) {
    const response = await raw("/v1/hac/status", { headers: { Origin: origin } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), origin);
    assert.equal(response.headers.get("access-control-allow-credentials"), "true");
    assert.equal(response.headers.get("vary"), "Origin");
  }
  const preflight = await raw("/v1/hac/login", {
    method: "OPTIONS",
    headers: {
      Origin: "https://hac.marko.win",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "https://hac.marko.win");
  assert.match(preflight.headers.get("access-control-allow-methods") || "", /POST/);
});

t("a bad field is refused before the school is asked", async () => {
  const response = await raw("/v1/hac/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://hac.marko.win" },
    body: JSON.stringify({ username: "a", password: "b", database: "10" }),
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, "bad_request");
});

t("an oversized field is refused", async () => {
  const response = await raw("/v1/hac/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "a".repeat(201), password: "b" }),
  });
  assert.equal(response.status, 400);
});

t("a control character is refused", async () => {
  const response = await raw("/v1/hac/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "a\u0000b", password: "b" }),
  });
  assert.equal(response.status, 400);
});

t("a non JSON body and a large body are refused", async () => {
  const wrongType = await raw("/v1/hac/login", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "username=a&password=b",
  });
  assert.equal(wrongType.status, 415);

  const large = await raw("/v1/hac/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "a".repeat(5000), password: "b" }),
  });
  assert.ok([400, 413].includes(large.status));
});

t("a query value that is not allowed is refused", async () => {
  const response = await raw("/v1/hac/grades?view=all");
  assert.equal(response.status, 401); // no session first, as designed
  const hostBypass = await raw("/v1/hac/status?redirect=https://evil.example");
  assert.equal(hostBypass.status, 400);
});

t("POST on a read route is 401 without a session, as the gate runs first", async () => {
  const response = await raw("/v1/hac/grades", { method: "POST" });
  assert.equal(response.status, 401);
});
