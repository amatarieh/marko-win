import test from "node:test";
import assert from "node:assert/strict";
import { serviceDetailFrom } from "../api/services.mjs";

const checkedAt = new Date().toISOString();

function snapshot() {
  return {
    services: [
      {
        key: "github",
        name: "github api",
        state: "up",
        code: 200,
        ms: 42,
        checkedAt,
        link: "https://api.marko.win/v1/github/repos",
      },
    ],
  };
}

function valueOf(detail, label) {
  return (detail.fields.find((field) => field.label === label) || {}).value;
}

test("github detail shows the public routes, account, rate limit and failure", () => {
  const detail = serviceDetailFrom(snapshot(), "github", {
    accounts: ["MarkoVityk", "amatarieh"],
    rateLimitRemaining: 57,
    lastFailure: null,
  });
  assert.ok(detail);
  assert.equal(valueOf(detail, "answer"), "200 in 42 ms");
  assert.equal(valueOf(detail, "base url"), "https://api.marko.win");
  assert.equal(detail.fields.filter((field) => field.label === "route").length, 3);
  assert.equal(valueOf(detail, "account"), "MarkoVityk, amatarieh");
  assert.equal(valueOf(detail, "rate limit left"), "57");
  assert.equal(valueOf(detail, "last failure"), "–");
  assert.equal(JSON.stringify(detail).includes("127.0.0.1"), false);
});

test("a missing value is a dash and a missing key is null", () => {
  const detail = serviceDetailFrom(
    { services: [{ key: "github", name: "github api", state: "unknown", code: null, ms: null, checkedAt, link: null }] },
    "github",
    {},
  );
  assert.equal(valueOf(detail, "answer"), "–");
  assert.equal(valueOf(detail, "rate limit left"), "–");
  assert.equal(valueOf(detail, "last failure"), "–");
  assert.equal(serviceDetailFrom(snapshot(), "nope"), null);
  assert.equal(serviceDetailFrom(snapshot(), "markowin"), null);
});
