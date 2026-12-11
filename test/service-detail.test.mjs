import test from "node:test";
import assert from "node:assert/strict";
import { serviceDetailFrom } from "../shared/watch.mjs";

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
      {
        key: "markowin",
        name: "marko.win",
        state: "up",
        code: 200,
        ms: 12,
        checkedAt,
        link: "https://marko.win/",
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
  assert.equal(detail.fields.filter((field) => field.label === "route").length, 4);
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
});

test("marko.win detail shows its public url, port, process and uptime", () => {
  const detail = serviceDetailFrom(snapshot(), "markowin", { uptime: "2 m" });
  assert.equal(valueOf(detail, "public url"), "https://marko.win/");
  assert.equal(valueOf(detail, "port"), "8080");
  assert.equal(valueOf(detail, "process"), "node, markoWin service");
  assert.equal(valueOf(detail, "uptime"), "2 m");
});
