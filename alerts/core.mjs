// Pure helpers for alerts. No network, no secrets, no files here.

export const COOLDOWN_MS = 5 * 60 * 1000;

export const EVENT_KINDS = [
  "service_down",
  "service_degraded",
  "service_up",
  "service_unknown",
  "service_crashed",
  "service_restarted",
  "power_unexpected_shutdown",
  "power_dirty_shutdown",
  "power_kernel_power_loss",
  "power_planned_restart",
  "power_planned_shutdown",
  "power_sleep",
  "power_resume",
  "disk_low",
  "memory_high",
  "cpu_high",
  "server_offline",
  "server_online",
  "test",
];

export const EVENT_LABELS = {
  service_down: "service down",
  service_degraded: "service degraded",
  service_up: "service up",
  service_unknown: "service unknown",
  service_crashed: "service crashed",
  service_restarted: "service restarted",
  power_unexpected_shutdown: "unexpected shutdown",
  power_dirty_shutdown: "dirty shutdown",
  power_kernel_power_loss: "kernel power loss",
  power_planned_restart: "planned restart",
  power_planned_shutdown: "planned shutdown",
  power_sleep: "sleep",
  power_resume: "resume",
  disk_low: "disk free low",
  memory_high: "memory high",
  cpu_high: "cpu high",
  server_offline: "server offline",
  server_online: "server online",
  test: "test",
};

export const SERVICE_NAMES = {
  marko: "marko.win",
  api: "api.marko.win",
  status: "status.marko.win",
  tester: "tester.marko.win",
  alerts: "alerts.marko.win",
};

export const SERVICE_PORTS = {
  marko: 8080,
  api: 9022,
  status: 9025,
  tester: 9030,
  alerts: 9035,
};

export const DEFAULT_THRESHOLDS = {
  diskFreePercent: 10,
  memoryPercent: 90,
  cpuPercent: 85,
  cpuSustainedSeconds: 60,
};

const CHANNEL_DEFAULT_KINDS = EVENT_KINDS.filter((kind) => kind !== "test");

export function defaultChannels() {
  return {
    push: { enabled: false, kinds: [...CHANNEL_DEFAULT_KINDS] },
    discord: { enabled: false, url: "", kinds: [...CHANNEL_DEFAULT_KINDS] },
    webhook: {
      enabled: false,
      url: "",
      method: "POST",
      headerName: "",
      headerValue: "",
      kinds: [...CHANNEL_DEFAULT_KINDS],
    },
  };
}

export function defaultConfig() {
  return { channels: defaultChannels(), thresholds: { ...DEFAULT_THRESHOLDS } };
}

function cleanKinds(value) {
  if (!Array.isArray(value)) return [];
  return EVENT_KINDS.filter((kind) => value.includes(kind));
}

function cleanNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

export function normaliseConfig(input) {
  const raw = input && typeof input === "object" ? input : {};
  const channels = raw.channels && typeof raw.channels === "object" ? raw.channels : {};
  const out = defaultConfig();
  const push = channels.push || {};
  out.channels.push = {
    enabled: Boolean(push.enabled),
    kinds: Array.isArray(push.kinds) ? cleanKinds(push.kinds) : out.channels.push.kinds,
  };
  const discord = channels.discord || {};
  out.channels.discord = {
    enabled: Boolean(discord.enabled),
    url: typeof discord.url === "string" ? discord.url.trim() : "",
    kinds: Array.isArray(discord.kinds) ? cleanKinds(discord.kinds) : out.channels.discord.kinds,
  };
  const webhook = channels.webhook || {};
  out.channels.webhook = {
    enabled: Boolean(webhook.enabled),
    url: typeof webhook.url === "string" ? webhook.url.trim() : "",
    method: ["POST", "PUT", "PATCH"].includes(webhook.method) ? webhook.method : "POST",
    headerName: typeof webhook.headerName === "string" ? webhook.headerName.trim().slice(0, 80) : "",
    headerValue: typeof webhook.headerValue === "string" ? webhook.headerValue.trim().slice(0, 300) : "",
    kinds: Array.isArray(webhook.kinds) ? cleanKinds(webhook.kinds) : out.channels.webhook.kinds,
  };
  const thresholds = raw.thresholds && typeof raw.thresholds === "object" ? raw.thresholds : {};
  out.thresholds = {
    diskFreePercent: cleanNumber(thresholds.diskFreePercent, DEFAULT_THRESHOLDS.diskFreePercent, 1, 99),
    memoryPercent: cleanNumber(thresholds.memoryPercent, DEFAULT_THRESHOLDS.memoryPercent, 1, 100),
    cpuPercent: cleanNumber(thresholds.cpuPercent, DEFAULT_THRESHOLDS.cpuPercent, 1, 100),
    cpuSustainedSeconds: cleanNumber(thresholds.cpuSustainedSeconds, DEFAULT_THRESHOLDS.cpuSustainedSeconds, 10, 600),
  };
  return out;
}

export function stateChanges(previous, current) {
  const out = [];
  for (const service of current) {
    const old = previous[service.key];
    if (!old || old === service.state) continue;
    const kind = service.state === "up"
      ? "service_up"
      : service.state === "degraded"
        ? "service_degraded"
        : service.state === "down"
          ? "service_down"
          : "service_unknown";
    out.push({
      kind,
      service: service.name,
      state: service.state,
      message: `${service.name} is ${service.state}`,
    });
  }
  return out;
}

export function eventKey(event) {
  return `${event.service}|${event.kind}`;
}

export function shouldEmit(event, lastSent = {}, now = Date.now(), windowMs = COOLDOWN_MS) {
  if (!event || event.kind === "test") return true;
  const last = Number(lastSent[eventKey(event)] || 0);
  return !last || now - last >= windowMs;
}

export function maskUrl(url) {
  const text = String(url || "").trim();
  if (!text) return "";
  try {
    const parsed = new URL(text);
    return `${parsed.protocol}//${parsed.host}/****`;
  } catch {
    return "saved";
  }
}

export function isHttpUrl(value) {
  try {
    const parsed = new URL(String(value || ""));
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function publicChannelConfig(config) {
  return {
    push: {
      enabled: config.channels.push.enabled,
      kinds: config.channels.push.kinds,
    },
    discord: {
      enabled: config.channels.discord.enabled,
      kinds: config.channels.discord.kinds,
      url: maskUrl(config.channels.discord.url),
      urlSaved: Boolean(config.channels.discord.url),
    },
    webhook: {
      enabled: config.channels.webhook.enabled,
      kinds: config.channels.webhook.kinds,
      url: maskUrl(config.channels.webhook.url),
      urlSaved: Boolean(config.channels.webhook.url),
      method: config.channels.webhook.method,
      headerName: config.channels.webhook.headerName,
      headerValue: config.channels.webhook.headerValue ? "****" : "",
      headerValueSaved: Boolean(config.channels.webhook.headerValue),
    },
  };
}

export function formatTime(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  return date.toISOString().replace("T", " ").replace(".000Z", "Z");
}

export function discordBody(event) {
  return {
    content: [
      `${EVENT_LABELS[event.kind] || event.kind} · ${event.service || "alerts"}`,
      event.message || "",
      event.time || formatTime(),
    ].filter(Boolean).join("\n"),
  };
}

export function webhookBody(event) {
  return {
    kind: event.kind,
    service: event.service || null,
    state: event.state || null,
    time: event.time || formatTime(),
    message: event.message || "",
  };
}

export function historyEntry(event, channels) {
  return {
    id: event.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    time: event.time || formatTime(),
    kind: event.kind,
    service: event.service || "alerts",
    state: event.state || null,
    message: event.message || "",
    channels: Array.isArray(channels) ? channels : [],
  };
}
