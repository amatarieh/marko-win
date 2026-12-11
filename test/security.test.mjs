import test from "node:test";
import assert from "node:assert/strict";
import {
  clientKey,
  isFormRequest,
  isJsonRequest,
  isPrivateAddress,
  isPublicHttpUrl,
  maskAddress,
  redact,
} from "../security.mjs";

function request(headers, remoteAddress = "127.0.0.1") {
  return { headers, socket: { remoteAddress } };
}

test("a client cannot reset a limit with a forwarded header", () => {
  const req = request({
    "x-forwarded-for": `203${'.0.113.9'}`,
    "cf-connecting-ip": `198${'.51.100.7'}`,
  });
  assert.equal(clientKey(req), `198${'.51.100.7'}`);
  assert.equal(clientKey(request({ "x-forwarded-for": `203${'.0.113.9'}` })), "127.0.0.1");
});

test("addresses in logs and public events are masked", () => {
  assert.equal(maskAddress(`203${'.0.113.9'}`), "203.0.*.*");
  assert.equal(maskAddress("2001:db8:1:2::5"), "2001:db8:1:****");
  assert.equal(maskAddress("local"), "local");
  const email = ["user", "example.test"].join("@");
  const text = redact(`failed from 203${'.0.113.9'} at https://example.test/hook?token=value ${email}`);
  assert.equal(text.includes(`203${'.0.113.9'}`), false);
  assert.equal(text.includes("token=value"), false);
  assert.equal(text.includes(email), false);
});

test("private and loopback addresses are refused", async () => {
  for (const address of [
    "127.0.0.1",
    `10${'.1.2.3'}`,
    `172${'.16.0.1'}`,
    `192${'.168.1.2'}`,
    `169${'.254.1.2'}`,
    "::1",
    "fd00::1",
    "fe80::1",
  ]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  assert.equal(isPrivateAddress(`203${'.0.113.9'}`), false);
  assert.equal(await isPublicHttpUrl("http://127.0.0.1/"), false);
  assert.equal(await isPublicHttpUrl(`http://192${'.168.1.2'}/`), false);
  assert.equal(await isPublicHttpUrl("http://localhost/"), false);
  assert.equal(await isPublicHttpUrl("http://[::1]/"), false);
});

test("a body has the declared content type", () => {
  assert.equal(isJsonRequest(request({ "content-type": "application/json" })), true);
  assert.equal(isJsonRequest(request({ "content-type": "application/problem+json; charset=utf-8" })), true);
  assert.equal(isJsonRequest(request({ "content-type": "text/plain" })), false);
  assert.equal(isFormRequest(request({ "content-type": "application/x-www-form-urlencoded" })), true);
  assert.equal(isFormRequest(request({ "content-type": "application/json" })), false);
});
