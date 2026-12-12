import test from "node:test";
import assert from "node:assert/strict";
import {
  CHANNELS,
  DEFAULT_RULES,
  describeRule,
  filterHistory,
  foldedFields,
  foldedMessage,
  frequencyKey,
  frequencyVerdict,
  nextDigestAt,
  normaliseDigests,
  normaliseQuietHours,
  normaliseRules,
  quietWindow,
  ruleMatches,
  shouldSuppress,
  summaryKey,
  suppressionCount,
} from "../alerts/rules.mjs";

const event = {
  kind: "service_down",
  service: "github api",
  level: "critical",
};

test("the two default rules are safe: no critical mute and a short repeat window", () => {
  const rules = normaliseRules(DEFAULT_RULES);
  assert.equal(rules.length, 2);
  assert.equal(rules.every((rule) => rule.critical === false), true);
  assert.equal(rules.every((rule) => rule.enabled === true), true);
  assert.equal(rules.every((rule) => rule.summary === true), true);
  assert.equal(rules[0].maxCount, 1);
  assert.equal(rules[0].windowMinutes, 5);
  assert.equal(rules[0].perService, true);
});

test("rule values are clamped and an unknown kind or channel means any", () => {
  const rule = normaliseRules([{
    id: "rule-test",
    label: "  a  wide   rule ",
    kind: "not_a_kind",
    channel: "carrier pigeon",
    maxCount: 5000,
    windowMinutes: 0,
    cooldownMinutes: -4,
    critical: 1,
  }])[0];
  assert.equal(rule.id, "rule-test");
  assert.equal(rule.label, "a wide rule");
  assert.equal(rule.kind, "*");
  assert.equal(rule.channel, "*");
  assert.equal(rule.maxCount, 1000);
  assert.equal(rule.windowMinutes, 1);
  assert.equal(rule.cooldownMinutes, 0);
  assert.equal(rule.critical, true);
  assert.equal(rule.perService, true);
  assert.equal(rule.summary, true);
  assert.equal(normaliseRules("nope").length, 2);
});

test("duplicate ids are dropped and the rule text names the kind and channel", () => {
  const rules = normaliseRules([
    { id: "rule-aaa", kind: "service_down", channel: "discord", maxCount: 3, windowMinutes: 30 },
    { id: "rule-aaa", kind: "cpu_high", channel: "push" },
  ]);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].kind, "service_down");
  const text = describeRule(rules[0]);
  assert.match(text, /service down on discord/);
  assert.match(text, /more than 3 in 30 min/);
  assert.match(text, /each service/);
  assert.doesNotMatch(text, /critical allowed/);
});

test("a rule matches one kind, one channel and one service", () => {
  const rule = normaliseRules([{ id: "rule-kind", kind: "service_down", channel: "discord" }])[0];
  assert.equal(ruleMatches(rule, event, "discord"), true);
  assert.equal(ruleMatches(rule, event, "push"), false);
  assert.equal(ruleMatches(rule, { ...event, kind: "cpu_high" }, "discord"), false);
  assert.equal(ruleMatches({ ...rule, enabled: false }, event, "discord"), false);
  assert.equal(ruleMatches({ ...rule, service: "github api" }, event, "discord"), true);
  assert.equal(ruleMatches({ ...rule, service: "marko.win" }, event, "discord"), false);
});

test("the count rule suppresses only above the number the user set", () => {
  const now = Date.now();
  const base = { maxCount: 2, windowMinutes: 10, cooldownMinutes: 0, now };
  const first = frequencyVerdict({ ...base, stamps: [] });
  assert.equal(first.suppress, false);
  assert.equal(first.count, 1);
  const second = frequencyVerdict({ ...base, stamps: [now - 60_000] });
  assert.equal(second.suppress, false);
  assert.equal(second.count, 2);
  const third = frequencyVerdict({ ...base, stamps: [now - 120_000, now - 60_000] });
  assert.equal(third.suppress, true);
  assert.equal(third.reason, "count");
  assert.equal(third.count, 3);
  assert.equal(third.firstAt, now - 120_000);
  assert.equal(third.lastAt, now);
  const old = frequencyVerdict({ ...base, stamps: [now - 20 * 60_000] });
  assert.equal(old.suppress, false);
  assert.equal(old.count, 1);
});

test("the cooldown rule suppresses the same event again in the cooldown", () => {
  const now = Date.now();
  const base = { maxCount: 50, windowMinutes: 10, now };
  const quiet = frequencyVerdict({ ...base, stamps: [], lastDeliveredAt: 0, cooldownMinutes: 15 });
  assert.equal(quiet.suppress, false);
  const hit = frequencyVerdict({ ...base, stamps: [], lastDeliveredAt: now - 60_000, cooldownMinutes: 15 });
  assert.equal(hit.suppress, true);
  assert.equal(hit.reason, "cooldown");
  const done = frequencyVerdict({ ...base, stamps: [], lastDeliveredAt: now - 16 * 60_000, cooldownMinutes: 15 });
  assert.equal(done.suppress, false);
});

test("a critical event is not suppressed unless the rule says so", () => {
  const verdict = { suppress: true, reason: "count" };
  const warn = { kind: "cpu_high", service: "server", level: "warn" };
  const critical = { kind: "service_down", service: "github api", level: "critical" };
  assert.equal(shouldSuppress({ critical: false }, warn, verdict), true);
  assert.equal(shouldSuppress({ critical: false }, critical, verdict), false);
  assert.equal(shouldSuppress({ critical: true }, critical, verdict), true);
  assert.equal(shouldSuppress({ critical: true }, critical, { suppress: false }), false);
});

test("the frequency key follows the rule scope and the channel", () => {
  const everything = { id: "rule-a", perService: true };
  const wide = { id: "rule-b", perService: false };
  assert.equal(frequencyKey(everything, event, "discord"), "rule-a|discord|service_down|github api");
  assert.equal(frequencyKey(wide, event, "discord"), "rule-b|discord|service_down|*");
  assert.notEqual(frequencyKey(wide, event, "discord"), frequencyKey(wide, event, "push"));
});

test("a summary folds every service of one kind into one message", () => {
  const scoped = normaliseRules([{ id: "rule-wide", kind: "service_down", channel: "discord" }])[0];
  const first = summaryKey(scoped, { kind: "service_down", service: "github api" }, "discord");
  const second = summaryKey(scoped, { kind: "service_down", service: "marko.win" }, "discord");
  assert.equal(first, second);
  assert.equal(first, "discord|rule-wide|service_down");
  assert.notEqual(first, summaryKey(scoped, { kind: "service_down", service: "github api" }, "push"));
  assert.notEqual(first, summaryKey(scoped, { kind: "cpu_high", service: "github api" }, "discord"));
});

test("quiet hours work across midnight and end at the set time", () => {
  const quiet = normaliseQuietHours({ push: { enabled: true, start: "22:00", end: "07:00" } }).push;
  assert.equal(quiet.start, "22:00");
  assert.equal(quiet.end, "07:00");
  const late = new Date(2026, 11, 12, 23, 30, 0, 0);
  const lateWindow = quietWindow(quiet, late.getTime());
  assert.equal(lateWindow.active, true);
  const until = new Date(lateWindow.until);
  assert.equal(until.getDate(), 13);
  assert.equal(until.getHours(), 7);
  assert.equal(until.getMinutes(), 0);

  const early = new Date(2026, 11, 13, 6, 59, 0, 0);
  assert.equal(quietWindow(quiet, early.getTime()).active, true);
  assert.equal(quietWindow(quiet, new Date(2026, 11, 13, 7, 0, 0, 0).getTime()).active, false);
  assert.equal(quietWindow(quiet, new Date(2026, 11, 13, 12, 0, 0, 0).getTime()).active, false);
  assert.equal(quietWindow({ ...quiet, enabled: false }, late.getTime()).active, false);
  assert.equal(quietWindow(normaliseQuietHours({}).discord, late.getTime()).active, false);
});

test("a digest waits for the next window and starts again after a send", () => {
  const now = 1_700_000_000_000;
  const first = nextDigestAt(0, 15, now);
  assert.equal(first, now + 15 * 60_000);
  assert.equal(nextDigestAt(first, 15, now + 60_000), first);
  assert.equal(nextDigestAt(first, 15, first), first + 15 * 60_000);
  assert.equal(nextDigestAt(0, 1, now), now + 5 * 60_000);
  const digests = normaliseDigests({ push: { enabled: true, minutes: 9000 } });
  assert.deepEqual(digests.push, { enabled: true, minutes: 1440 });
  assert.deepEqual(digests.discord, { enabled: false, minutes: 60 });
  assert.equal(CHANNELS.length, 3);
});

test("a folded message states the count, the kind and the service", () => {
  const events = [
    { kind: "service_down", service: "github api" },
    { kind: "service_down", service: "github api" },
    { kind: "service_down", service: "github api" },
    { kind: "service_down", service: "github api" },
  ];
  assert.equal(foldedMessage(4, "suppressed", events), "4 service down alerts ignored for github api");
  assert.equal(foldedMessage(2, "held", events), "2 service down alerts held for github api");
  assert.equal(foldedMessage(3, "grouped", events), "3 service down alerts grouped for github api");
  const fields = foldedFields(events, { count: "4", first: "2026-12-12 00:00:00Z", last: "2026-12-12 00:01:00Z" });
  assert.equal(fields.count, "4");
  assert.equal(fields.kinds, "service down");
  assert.equal(fields.services, "github api");
  assert.equal(fields.first, "2026-12-12 00:00:00Z");
  const mixed = foldedFields([
    { kind: "service_down", service: "a" },
    { kind: "cpu_high", service: "b" },
    { kind: "cpu_high", service: "c" },
  ]);
  assert.equal(mixed.kinds, "service down, cpu high");
  assert.equal(mixed.services, "a, b, c");
});

test("history search and filters cover kind, level, channel, status, time and text", () => {
  const now = Date.now();
  const stamp = (offset) => new Date(now - offset).toISOString().replace("T", " ").replace(".000Z", "Z");
  const rows = [
    {
      id: "1", time: stamp(60_000), kind: "service_down", level: "critical", service: "github api",
      message: "github api is down", status: "sent", channels: ["discord"],
    },
    {
      id: "2", time: stamp(120_000), kind: "cpu_high", level: "warn", service: "server",
      message: "cpu use is high", status: "suppressed", channels: [],
      suppressed: [{ channel: "push", rule: "burst guard", reason: "count" }],
    },
    {
      id: "3", time: stamp(3 * 60 * 60_000), kind: "service_up", level: "info", service: "github api",
      message: "github api is up", status: "digested", channels: ["webhook"],
    },
  ];
  assert.equal(filterHistory(rows, {}).length, 3);
  assert.deepEqual(filterHistory(rows, { kind: "service_down" }).map((row) => row.id), ["1"]);
  assert.deepEqual(filterHistory(rows, { level: "warn" }).map((row) => row.id), ["2"]);
  assert.deepEqual(filterHistory(rows, { channel: "discord" }).map((row) => row.id), ["1"]);
  assert.deepEqual(filterHistory(rows, { channel: "push" }).map((row) => row.id), ["2"]);
  assert.deepEqual(filterHistory(rows, { status: "suppressed" }).map((row) => row.id), ["2"]);
  assert.deepEqual(filterHistory(rows, { since: now - 60 * 60_000 }).map((row) => row.id), ["1", "2"]);
  assert.deepEqual(filterHistory(rows, { search: "is up" }).map((row) => row.id), ["3"]);
  assert.deepEqual(filterHistory(rows, { search: "burst" }).map((row) => row.id), ["2"]);
  assert.deepEqual(filterHistory(rows, { service: "github api" }).map((row) => row.id), ["1", "3"]);
  assert.equal(filterHistory(rows, {}, 1).length, 1);
  assert.equal(suppressionCount(rows), 1);
  assert.equal(suppressionCount(rows, now - 180_000), 1);
  assert.equal(suppressionCount(rows, now - 60_000), 0);
  assert.equal(suppressionCount(rows, now + 1), 0);
});
