import test from "node:test";
import assert from "node:assert/strict";
import { checkTunnel } from "../api/services.mjs";

// These tests use a fake http call, so none of them touch the network. They
// exist to stop a false "down": a tunnel that answers must be up, a timeout
// must be down, and a name that does not resolve must be unknown.

const URLS = ["https://hac.marko.win/consent", "https://api.marko.win/v1/health"];

function answer(status) {
  return async () => new Response("", { status });
}

function timeout() {
  const error = new Error("The operation was aborted");
  error.name = "TimeoutError";
  return async () => {
    throw error;
  };
}

function dnsFailure(code = "ENOTFOUND") {
  return async () => {
    const error = new TypeError("fetch failed");
    error.cause = { code, message: "getaddrinfo " + code };
    throw error;
  };
}

test("a 3xx from the app is up", async () => {
  const result = await checkTunnel({ urls: URLS, http: answer(303) });
  assert.equal(result.state, "up");
  assert.match(result.detail, /Tunnel answered on hac\.marko\.win/);
});

test("a 200 from the API also proves the tunnel", async () => {
  let calls = 0;
  const http = async () => {
    calls += 1;
    return new Response("", { status: calls === 1 ? 502 : 200 });
  };
  const result = await checkTunnel({ urls: URLS, http });
  assert.equal(result.state, "up");
  assert.match(result.detail, /api\.marko\.win/);
});

test("no answer in the timeout is down, with a plain reason", async () => {
  const result = await checkTunnel({ urls: URLS, http: timeout(), timeoutMs: 3000 });
  assert.equal(result.state, "down");
  assert.equal(result.detail, "No answer in 3 s");
});

test("a name that does not resolve is unknown, not down", async () => {
  const result = await checkTunnel({ urls: URLS, http: dnsFailure("ENOTFOUND") });
  assert.equal(result.state, "unknown");
  assert.match(result.detail, /The name did not resolve/);
  assert.match(result.detail, /hac\.marko\.win|api\.marko\.win/);
});

test("a refused connection is unknown, not down", async () => {
  const result = await checkTunnel({ urls: URLS, http: dnsFailure("ECONNREFUSED") });
  assert.equal(result.state, "unknown");
  assert.match(result.detail, /connection was refused/);
});

test("an error status from both names is down", async () => {
  const result = await checkTunnel({ urls: URLS, http: answer(503) });
  assert.equal(result.state, "down");
  assert.equal(result.detail, "Tunnel answered with HTTP 503");
});
