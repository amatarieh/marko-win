import test from "node:test";
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COOLDOWN_MS,
  EVENT_KINDS,
  EVENT_LEVELS,
  LEVELS,
  defaultConfig,
  discordBody,
  discordEmbed,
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
      discord: { enabled: true, url: "https://discord.com/api/webhooks/your-webhook-id/your-webhook-token", kinds: [] },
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

test("a discord message is one rich embed with the event fields", () => {
  const event = {
    id: "event-1",
    kind: "service_down",
    service: "github api",
    state: "down",
    level: "critical",
    time: "2026-12-12 00:00:00Z",
    localTime: "12/12/2026, 00:00:00 UTC",
    message: "github api is down",
    fields: { "public url": "https://api.marko.win/", port: "9022", "http code": "503", "response time": "18 ms" },
  };
  const discord = discordBody(event, { host: "marko-host" });
  assert.deepEqual(Object.keys(discord), ["embeds"]);
  const embed = discord.embeds[0];
  assert.equal(embed.title, "service down: github api");
  assert.equal(embed.description, "github api is down.");
  assert.equal(embed.color, 0xe5484d);
  assert.deepEqual(embed.footer.text.split(" · "), ["marko-host", "critical", "event-1"]);
  assert.equal(embed.timestamp, "2026-12-12T00:00:00.000Z");
  assert.deepEqual(embed.fields.map((field) => field.name), [
    "service", "state", "level", "public url", "port", "http code", "response time", "local time", "event id",
  ]);
  assert.equal(embed.fields.some((field) => !field.value), false);
  assert.equal(new Set(embed.fields.map((field) => field.name)).size, embed.fields.length);
  const hook = webhookBody(event, { host: "marko-host" });
  assert.equal(hook.title, embed.title);
  assert.equal(hook.color, embed.color);
  assert.deepEqual(hook.fields, embed.fields);
  assert.equal(hook.footer, embed.footer.text);
  const entry = historyEntry(event, ["push", "webhook"]);
  assert.equal(entry.service, "github api");
  assert.equal(entry.level, "critical");
  assert.deepEqual(entry.channels, ["push", "webhook"]);
  assert.ok(defaultConfig().channels.push.kinds.includes("service_down"));
});

test("the embed color follows state and level", () => {
  const base = { id: "1", service: "x", message: "x", fields: {} };
  assert.equal(discordEmbed({ ...base, kind: "service_up", state: "up", level: "info" }).color, 0x30a46c);
  assert.equal(discordEmbed({ ...base, kind: "service_degraded", state: "degraded", level: "warn" }).color, 0xf5a524);
  assert.equal(discordEmbed({ ...base, kind: "power_sleep", state: "sleep", level: "info" }).color, 0x8d8d8d);
  assert.equal(discordEmbed({ ...base, kind: "test", state: "test", level: "info" }).color, 0x0091ff);
});

test("the embed never exceeds the discord field and size limits", () => {
  const fields = {};
  for (let index = 0; index < 40; index += 1) fields[`field ${index}`] = "x".repeat(1100);
  const embed = discordEmbed({
    id: "long",
    kind: "custom_check",
    service: "x".repeat(300),
    state: "info",
    level: "info",
    message: "m".repeat(5000),
    fields,
  }, { host: "h".repeat(2020) });
  assert.ok(embed.fields.length <= 25);
  assert.ok(embed.title.length <= 256);
  assert.ok(embed.description.length <= 4096);
  assert.ok(embed.footer.text.length <= 2048);
  assert.ok(embed.fields.every((field) => field.name.length <= 256 && field.value.length <= 1024));
  const total = embed.title.length + embed.description.length + embed.footer.text.length
    + embed.fields.reduce((sum, field) => sum + field.name.length + field.value.length, 0);
  assert.ok(total <= 6000);
});

test("every kind has a level and mutes and maintenance are kept", () => {
  assert.ok(EVENT_KINDS.length > 50);
  assert.equal(EVENT_KINDS.every((kind) => LEVELS.includes(EVENT_LEVELS[kind])), true);
  assert.equal(EVENT_LEVELS.service_down, "critical");
  assert.equal(EVENT_LEVELS.service_up, "info");
  const config = normaliseConfig({
    mutes: { service_down: { discord: Date.now() + 60000, push: 0 }, unknown: { push: Date.now() + 60000 } },
    maintenance: { until: Date.now() + 120000, reason: "test" },
  });
  assert.ok(config.mutes.service_down.discord > 0);
  assert.equal(config.mutes.service_down.push, undefined);
  assert.equal(config.mutes.unknown, undefined);
  assert.ok(config.maintenance.until > 0);
  assert.equal(config.maintenance.reason, "test");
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
