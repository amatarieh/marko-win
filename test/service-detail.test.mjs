import test from "node:test";
import assert from "node:assert/strict";
import { serviceDetailFrom, WATCHED } from "../shared/watch.mjs";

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
      {
        key: "notes",
        name: "notes",
        state: "up",
        code: 200,
        ms: 9,
        checkedAt,
        link: "https://notes.marko.win/",
      },
      {
        key: "alerts",
        name: "alerts",
        state: "up",
        code: 200,
        ms: 18,
        checkedAt,
        link: "https://alerts.marko.win/",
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

test("alerts detail shows its public link, port, uptime, latest event and routes", () => {
  const detail = serviceDetailFrom(snapshot(), "alerts", {
    uptime: "1 h 2 m",
    latestEvent: { kind: "service_up", service: "github api", time: "2026-12-11 21:19:00Z" },
  });
  assert.equal(valueOf(detail, "public url"), "https://alerts.marko.win/");
  assert.equal(detail.fields.find((field) => field.label === "public url").href, "https://alerts.marko.win/");
  assert.equal(valueOf(detail, "port"), "9035");
  assert.equal(valueOf(detail, "process"), "node, markoAlerts service");
  assert.equal(valueOf(detail, "uptime"), "1 h 2 m");
  assert.match(valueOf(detail, "latest event"), /service up/);
  assert.equal(detail.fields.filter((field) => field.label === "route").length, 4);
  assert.equal(detail.fields.find((field) => field.label === "route" && field.value === "/v1/alerts/test").method, "POST");
});

test("notes detail shows its public link, port, process, product and routes", () => {
  const detail = serviceDetailFrom(snapshot(), "notes", {});
  assert.equal(valueOf(detail, "answer"), "200 in 9 ms");
  assert.equal(valueOf(detail, "public url"), "https://notes.marko.win/");
  assert.equal(detail.fields.find((field) => field.label === "public url").href, "https://notes.marko.win/");
  assert.equal(valueOf(detail, "port"), "9040");
  assert.equal(valueOf(detail, "process"), "node, markoNotes service");
  assert.equal(valueOf(detail, "product"), "slate");
  assert.equal(detail.fields.filter((field) => field.label === "route").length, 3);
});

test("the watched list includes notes beside github, marko.win and alerts", () => {
  assert.deepEqual(WATCHED.map((service) => service.key), ["github", "markowin", "notes", "alerts"]);
  assert.equal(WATCHED.find((service) => service.key === "notes").url, "https://notes.marko.win/health");
  assert.equal(WATCHED.find((service) => service.key === "alerts").url, "https://alerts.marko.win/");
});
