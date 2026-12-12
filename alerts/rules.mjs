// Pure helpers for frequency rules, quiet hours, digests and history search.
// No network, no files, no clock reading: every time is a parameter.

import { EVENT_KINDS, EVENT_LABELS, EVENT_LEVELS } from "./core.mjs";

export const CHANNELS = ["push", "discord", "webhook"];

export const CHANNEL_LABELS = {
  push: "browser push",
  discord: "discord",
  webhook: "webhook",
};

export const LEVEL_RANK = { info: 1, warn: 2, critical: 3 };

// Two rules are always present. The repeat guard keeps the old behaviour: one
// message for each service in one state per five minutes. The burst guard
// folds a wide burst of one kind into one summary. Neither rule can silence a
// critical event until the user turns that on.
export const DEFAULT_RULES = [
  {
    id: "rule-repeat",
    label: "repeat guard",
    kind: "*",
    service: "",
    channel: "*",
    maxCount: 1,
    windowMinutes: 5,
    cooldownMinutes: 0,
    perService: true,
    summary: true,
    critical: false,
    enabled: true,
  },
  {
    id: "rule-burst",
    label: "burst guard",
    kind: "*",
    service: "",
    channel: "*",
    maxCount: 8,
    windowMinutes: 10,
    cooldownMinutes: 0,
    perService: false,
    summary: true,
    critical: false,
    enabled: true,
  },
];

const MAX_RULES = 40;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{2,39}$/i;

function whole(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function text(value, fallback, max) {
  if (typeof value !== "string") return fallback;
  const cleaned = value.replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, max) : fallback;
}

export function newRuleId() {
  return `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function describeRule(rule) {
  if (!rule) return "";
  const kind = rule.kind === "*" ? "any kind" : EVENT_LABELS[rule.kind] || rule.kind;
  const channel = rule.channel === "*" ? "any channel" : rule.channel;
  const scope = rule.perService ? "each service" : "all services";
  const parts = [`${kind} on ${channel}`];
  if (rule.maxCount > 1) parts.push(`more than ${rule.maxCount} in ${rule.windowMinutes} min`);
  else parts.push(`repeat within ${rule.windowMinutes} min`);
  if (rule.cooldownMinutes > 0) parts.push(`${rule.cooldownMinutes} min cooldown`);
  parts.push(scope);
  if (rule.critical) parts.push("critical allowed");
  return parts.join(" · ");
}

export function normaliseRule(input, index = 0) {
  const raw = input && typeof input === "object" ? input : {};
  const id = ID_PATTERN.test(String(raw.id || "")) ? String(raw.id) : newRuleId();
  const kind = raw.kind === "*" || EVENT_KINDS.includes(raw.kind) ? raw.kind : "*";
  const channel = raw.channel === "*" || CHANNELS.includes(raw.channel) ? raw.channel : "*";
  const fallbackLabel = `rule ${index + 1}`;
  const rule = {
    id,
    label: text(raw.label, "", 60),
    kind,
    service: text(raw.service, "", 80),
    channel,
    maxCount: whole(raw.maxCount, 5, 1, 1000),
    windowMinutes: whole(raw.windowMinutes, 10, 1, 1440),
    cooldownMinutes: whole(raw.cooldownMinutes, 0, 0, 1440),
    perService: raw.perService === undefined ? true : Boolean(raw.perService),
    summary: raw.summary === undefined ? true : Boolean(raw.summary),
    critical: Boolean(raw.critical),
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
  };
  if (!rule.label) rule.label = kind === "*" && channel === "*" ? fallbackLabel : describeRule(rule).split(" · ")[0];
  return rule;
}

export function normaliseRules(input) {
  if (!Array.isArray(input)) return DEFAULT_RULES.map((rule) => ({ ...rule }));
  const seen = new Set();
  const out = [];
  for (const item of input) {
    if (out.length >= MAX_RULES) break;
    const rule = normaliseRule(item, out.length);
    if (seen.has(rule.id)) continue;
    seen.add(rule.id);
    out.push(rule);
  }
  return out;
}

export function defaultDigests() {
  return Object.fromEntries(CHANNELS.map((channel) => [channel, { enabled: false, minutes: 60 }]));
}

export function normaliseDigests(input) {
  const raw = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const out = defaultDigests();
  for (const channel of CHANNELS) {
    const item = raw[channel];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    out[channel] = {
      enabled: Boolean(item.enabled),
      minutes: whole(item.minutes, 60, 5, 1440),
    };
  }
  return out;
}

export function defaultQuietHours() {
  return Object.fromEntries(CHANNELS.map((channel) => [channel, { enabled: false, start: "22:00", end: "07:00" }]));
}

export function parseClock(value, fallback) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(value || "").trim());
  if (!match) return fallback;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function clockText(minutes) {
  const value = Math.max(0, Math.min(1439, Math.round(Number(minutes) || 0)));
  return `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
}

export function normaliseQuietHours(input) {
  const raw = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const out = defaultQuietHours();
  for (const channel of CHANNELS) {
    const item = raw[channel];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    out[channel] = {
      enabled: Boolean(item.enabled),
      start: clockText(parseClock(item.start, 22 * 60)),
      end: clockText(parseClock(item.end, 7 * 60)),
    };
  }
  return out;
}

// A quiet window that crosses midnight stays active through both sides.
export function quietWindow(quiet, now = Date.now()) {
  if (!quiet || !quiet.enabled) return { active: false, until: 0 };
  const start = parseClock(quiet.start, 22 * 60);
  const end = parseClock(quiet.end, 7 * 60);
  if (start === end) return { active: false, until: 0 };
  const date = new Date(now);
  const minutes = date.getHours() * 60 + date.getMinutes();
  const active = start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
  if (!active) return { active: false, until: 0 };
  const until = new Date(now);
  until.setSeconds(0, 0);
  if (start < end) {
    until.setHours(Math.floor(end / 60), end % 60, 0, 0);
  } else if (minutes >= start) {
    until.setDate(until.getDate() + 1);
    until.setHours(Math.floor(end / 60), end % 60, 0, 0);
  } else {
    until.setHours(Math.floor(end / 60), end % 60, 0, 0);
  }
  return { active: true, until: until.getTime() };
}

export function ruleMatches(rule, event, channel) {
  if (!rule || !rule.enabled) return false;
  if (rule.channel !== "*" && rule.channel !== channel) return false;
  if (rule.kind !== "*" && rule.kind !== event.kind) return false;
  if (rule.service && event.service !== rule.service) return false;
  return true;
}

// The window is per rule, channel, kind and (if asked) service.
export function frequencyKey(rule, event, channel) {
  const service = rule.perService ? event.service || "" : "*";
  return `${rule.id}|${channel}|${event.kind}|${service}`;
}

// A summary folds every service of one kind into one message, so the burst is
// one message and not one message per service.
export function summaryKey(rule, event, channel) {
  return `${channel}|${rule.id}|${event.kind}`;
}

// One occurrence is always this event. `count` says how many events of the
// same key are inside the window, the delivered ones included.
export function frequencyVerdict({
  stamps = [],
  lastDeliveredAt = 0,
  maxCount = 5,
  windowMinutes = 10,
  cooldownMinutes = 0,
  now = Date.now(),
} = {}) {
  const windowMs = Math.max(1, Number(windowMinutes) || 1) * 60 * 1000;
  const recent = (Array.isArray(stamps) ? stamps : [])
    .map(Number)
    .filter((stamp) => Number.isFinite(stamp) && stamp <= now && now - stamp < windowMs)
    .sort((a, b) => a - b);
  const count = recent.length + 1;
  const firstAt = recent.length ? recent[0] : now;
  const cooldownMs = Math.max(0, Number(cooldownMinutes) || 0) * 60 * 1000;
  if (cooldownMs > 0 && lastDeliveredAt > 0 && now - lastDeliveredAt < cooldownMs) {
    return { suppress: true, reason: "cooldown", count, firstAt, lastAt: now, windowMs };
  }
  if (count > Math.max(1, Number(maxCount) || 1)) {
    return { suppress: true, reason: "count", count, firstAt, lastAt: now, windowMs };
  }
  return { suppress: false, reason: "", count, firstAt, lastAt: now, windowMs };
}

// A critical event is suppressed only when the rule says so on purpose.
export function shouldSuppress(rule, event, verdict) {
  if (!verdict || !verdict.suppress) return false;
  if (!event || event.level !== "critical") return true;
  return Boolean(rule && rule.critical);
}

// A digest sends one message for each group of N minutes. The first event
// starts the next window; a finished window starts again from now.
export function nextDigestAt(current, minutes, now = Date.now()) {
  const step = Math.max(5, Number(minutes) || 60) * 60 * 1000;
  const next = Number(current) || 0;
  if (!next || next <= now) return now + step;
  return next;
}

export function highestLevel(levels) {
  let best = "info";
  for (const level of levels || []) {
    if ((LEVEL_RANK[level] || 0) > (LEVEL_RANK[best] || 0)) best = level;
  }
  return best;
}

// The words shown for a folded message. Kept here so the tests and the page
// use the same text as Discord and the webhook.
export function foldedMessage(count, reason, events = []) {
  const labels = [...new Set(events.map((event) => EVENT_LABELS[event.kind] || event.kind))];
  const services = [...new Set(events.map((event) => event.service).filter(Boolean))];
  const what = labels.length === 1 ? labels[0] : `${labels.length} kinds`;
  const where = services.length === 1 ? services[0] : `${services.length} services`;
  const verb = reason === "suppressed" ? "ignored" : reason === "held" ? "held" : "grouped";
  return `${count} ${what} alerts ${verb} for ${where}`;
}

export function foldedFields(events = [], extra = {}) {
  const labels = [...new Set(events.map((event) => EVENT_LABELS[event.kind] || event.kind))];
  const services = [...new Set(events.map((event) => event.service).filter(Boolean))];
  const fields = {
    count: String(extra.count === undefined ? events.length : extra.count),
    kinds: labels.slice(0, 6).join(", "),
    services: services.slice(0, 6).join(", "),
  };
  if (labels.length > 6) fields.kinds += ` and ${labels.length - 6} more`;
  if (services.length > 6) fields.services += ` and ${services.length - 6} more`;
  return { ...fields, ...extra };
}

const HISTORY_WINDOWS = new Map([
  ["15m", 15 * 60 * 1000],
  ["1h", 60 * 60 * 1000],
  ["6h", 6 * 60 * 60 * 1000],
  ["24h", 24 * 60 * 60 * 1000],
  ["7d", 7 * 24 * 60 * 60 * 1000],
]);

export function sinceFrom(text, now = Date.now()) {
  if (!text || text === "all") return 0;
  const span = HISTORY_WINDOWS.get(String(text));
  if (span) return now - span;
  const minutes = Number(String(text).replace(/[^0-9]/g, ""));
  if (Number.isFinite(minutes) && minutes > 0) return now - Math.min(minutes, 60 * 24 * 7) * 60 * 1000;
  return 0;
}

function timeOf(entry) {
  const value = new Date(String((entry && entry.time) || "").replace(" ", "T")).getTime();
  return Number.isFinite(value) ? value : 0;
}

export function historyMatches(entry, filters = {}) {
  if (!entry) return false;
  if (filters.kind && entry.kind !== filters.kind) return false;
  if (filters.level && entry.level !== filters.level) return false;
  if (filters.service && entry.service !== filters.service) return false;
  if (filters.status && (entry.status || "sent") !== filters.status) return false;
  if (filters.channel) {
    const channels = Array.isArray(entry.channels) ? entry.channels : [];
    const suppressed = Array.isArray(entry.suppressed) ? entry.suppressed.map((item) => item.channel) : [];
    if (!channels.includes(filters.channel) && !suppressed.includes(filters.channel)) return false;
  }
  if (filters.since && timeOf(entry) < Number(filters.since)) return false;
  if (filters.search) {
    const needle = String(filters.search).toLowerCase();
    const haystack = [
      entry.kind,
      entry.service,
      entry.message,
      entry.level,
      entry.status,
      ...(Array.isArray(entry.channels) ? entry.channels : []),
      ...(Array.isArray(entry.suppressed) ? entry.suppressed.map((item) => `${item.rule} ${item.reason}`) : []),
    ].join(" ").toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

export function filterHistory(entries, filters = {}, limit = 200) {
  const rows = (Array.isArray(entries) ? entries : []).filter((entry) => historyMatches(entry, filters));
  const size = Math.max(1, Math.min(500, Number(limit) || 200));
  return rows.slice(0, size);
}

// Counts for the overview page and the public summary.
export function suppressionCount(entries, since = 0) {
  return (Array.isArray(entries) ? entries : []).reduce((sum, entry) => {
    if (!entry || !Array.isArray(entry.suppressed) || !entry.suppressed.length) return sum;
    return timeOf(entry) >= since ? sum + entry.suppressed.length : sum;
  }, 0);
}
