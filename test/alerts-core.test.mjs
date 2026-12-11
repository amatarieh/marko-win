import test from "node:test";
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COOLDOWN_MS,
  defaultConfig,
  discordBody,
  historyEntry,
  maskUrl,
  normaliseConfig,
  publicChannelConfig,
  shouldEmit,
  stateChanges,
  webhookBody,
} from "../alerts/core.mjs";
import { encryptPayload, loadVapid, sendPush } from "../alerts/push.mjs";

const services = [
  { key: "github", name: "github api", state: "down" },
  { key: "markowin", name: "marko.win", state: "up" },
  { key: "api", name: "api.marko.win", state: "degraded" },
  { key: "status", name: "status.marko.win", state: "unknown" },
];

test("one state change makes one event, and no change makes none", () => {
  const before = { github: "up", markowin: "up", api: "up", status: "up" };
  const changes = stateChanges(before, services);
  assert.equal(changes.length, 3);
  assert.deepEqual(changes.map((item) => item.kind), [
    "service_down",
    "service_degraded",
    "service_unknown",
  ]);
  assert.equal(changes[0].service, "github api");
  assert.equal(changes[0].message, "github api is down");
  assert.equal(stateChanges({ github: "down" }, [services[0]]).length, 0);

  const recovered = stateChanges({ github: "down" }, [{ key: "github", name: "github api", state: "up" }]);
  assert.deepEqual(recovered.map((item) => item.kind), ["service_up"]);
});

test("the cooldown is per service and state, and recovery has its own key", () => {
  const now = 1_000_000;
  const down = { service: "github api", kind: "service_down" };
  const up = { service: "github api", kind: "service_up" };
  assert.equal(shouldEmit(down, {}, now, COOLDOWN_MS), true);
  assert.equal(shouldEmit(down, { "github api|service_down": now }, now + 1_000, COOLDOWN_MS), false);
  assert.equal(shouldEmit(down, { "github api|service_down": now }, now + COOLDOWN_MS, COOLDOWN_MS), true);
  assert.equal(shouldEmit(up, { "github api|service_down": now }, now + 1_000, COOLDOWN_MS), true);
  assert.equal(shouldEmit({ kind: "test", service: "x" }, {}, now, COOLDOWN_MS), true);
});

test("empty channel event lists stay empty and secrets are masked", () => {
  const config = normaliseConfig({
    channels: {
      push: { enabled: true, kinds: [] },
      discord: { enabled: true, url: "https://discord.com/api/webhooks/123/secret", kinds: [] },
      webhook: {
        enabled: true,
        url: "https://example.test/hook?key=secret",
        headerName: "x-alert-secret",
        headerValue: "shared-value",
        kinds: ["service_down"],
      },
    },
    thresholds: { diskFreePercent: 200, memoryPercent: 0, cpuPercent: 85, cpuSustainedSeconds: 60 },
  });
  assert.deepEqual(config.channels.push.kinds, []);
  assert.deepEqual(config.channels.discord.kinds, []);
  assert.equal(config.thresholds.diskFreePercent, 99);
  assert.equal(config.thresholds.memoryPercent, 1);
  const shown = publicChannelConfig(config);
  assert.equal(shown.push.kinds.length, 0);
  assert.match(shown.discord.url, /\/\*\*\*\*$/);
  assert.equal(shown.discord.url.includes("secret"), false);
  assert.equal(shown.webhook.headerValue, "****");
  assert.equal(JSON.stringify(shown).includes("shared-value"), false);
  assert.equal(maskUrl("https://example.test/hook?key=secret"), "https://example.test/****");
  assert.equal(maskUrl("not a url"), "saved");
});

test("the two message bodies carry the event fields and no channel secret", () => {
  const event = {
    kind: "service_down",
    service: "github api",
    state: "down",
    time: "2026-12-12 00:00:00Z",
    message: "github api is down",
  };
  const discord = discordBody(event);
  assert.match(discord.content, /service down/);
  assert.match(discord.content, /github api/);
  assert.match(discord.content, /2026-12-12/);
  assert.equal(Object.keys(discord).join(","), "content");
  assert.deepEqual(webhookBody(event), {
    kind: "service_down",
    service: "github api",
    state: "down",
    time: "2026-12-12 00:00:00Z",
    message: "github api is down",
  });
  const entry = historyEntry(event, ["push", "webhook"]);
  assert.equal(entry.service, "github api");
  assert.deepEqual(entry.channels, ["push", "webhook"]);
  assert.ok(defaultConfig().channels.push.kinds.includes("service_down"));
});

test("VAPID keys are generated once and the push body encrypts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "marko-vapid-"));
  const file = join(dir, "vapid.json");
  try {
    const first = loadVapid(file);
    const second = loadVapid(file);
    assert.equal(first.publicKey, second.publicKey);
    assert.equal(Buffer.from(first.publicKey, "base64url").length, 65);
    assert.match(first.privateKey, /BEGIN PRIVATE KEY/);
    const saved = JSON.parse(await readFile(file, "utf8"));
    assert.equal(saved.publicKey, first.publicKey);

    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const subscription = {
      endpoint: "https://push.example.test/send/abc",
      keys: {
        p256dh: ua.getPublicKey().toString("base64url"),
        auth: randomBytes(16).toString("base64url"),
      },
    };
    const body = encryptPayload(subscription, { title: "alerts.marko.win", body: "github api is down" });
    assert.ok(body.length > 86);
    assert.equal(body.subarray(21, 86).length, 65);

    const calls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      calls.push({ url: String(url), options });
      return new Response("", { status: 201 });
    };
    try {
      const result = await sendPush(subscription, { title: "test" }, first);
      assert.deepEqual(result, { removed: false, status: 201 });
      assert.equal(calls.length, 1);
      assert.match(String(calls[0].options.headers.Authorization), /^vapid t=.+, k=/);
      assert.equal(calls[0].options.headers["Content-Encoding"], "aes128gcm");
      assert.ok(calls[0].options.body.length > 86);
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
