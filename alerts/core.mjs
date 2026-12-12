// Pure helpers for alerts. No network, no secrets, no files here.

export const COOLDOWN_MS = 5 * 60 * 1000;

export const LEVELS = ["info", "warn", "critical"];

export const LEVEL_COLORS = {
  info: 0x8d8d8d,
  warn: 0xf5a524,
  critical: 0xe5484d,
};

const STATE_COLORS = {
  red: 0xe5484d,
  amber: 0xf5a524,
  green: 0x30a46c,
  grey: 0x8d8d8d,
  blue: 0x0091ff,
};

// One catalog for the page, the channels and the history. Every kind has a
// lower case label and a default level. A caller may raise or lower the level.
const EVENT_META_SOURCE = {
  service_down: ["service down", "critical"],
  service_degraded: ["service degraded", "warn"],
  service_up: ["service up", "info"],
  service_unknown: ["service unknown", "warn"],
  service_crashed: ["service crashed", "critical"],
  service_restarted: ["service restarted", "info"],
  service_slow: ["service slow", "warn"],
  latency_rising: ["latency rising", "warn"],
  service_flapping: ["service flapping", "critical"],
  port_not_listening: ["port not listening", "critical"],
  service_exit_code: ["service exit code", "critical"],
  http_code_changed: ["http code changed", "warn"],
  cert_expiring: ["certificate expiring", "warn"],
  cert_invalid: ["certificate invalid", "critical"],
  dns_failure: ["dns or tunnel failure", "critical"],
  version_changed: ["version changed", "info"],
  deploy_finished: ["deploy finished", "info"],
  power_unexpected_shutdown: ["unexpected shutdown", "critical"],
  power_dirty_shutdown: ["dirty shutdown", "critical"],
  power_kernel_power_loss: ["kernel power loss", "critical"],
  power_planned_restart: ["planned restart", "info"],
  power_planned_shutdown: ["planned shutdown", "info"],
  power_sleep: ["sleep", "info"],
  power_resume: ["resume", "info"],
  boot: ["boot", "info"],
  uptime_milestone: ["uptime milestone", "info"],
  clock_drift: ["clock drift", "warn"],
  windows_update_pending: ["windows update pending", "info"],
  update_installed: ["update installed", "info"],
  reboot_required: ["reboot required", "warn"],
  disk_low: ["disk free low", "warn"],
  disk_read_error: ["disk read error", "critical"],
  disk_write_error: ["disk write error", "critical"],
  smart_health: ["smart health", "warn"],
  smart_temp: ["smart temperature", "warn"],
  memory_high: ["memory high", "warn"],
  pagefile_high: ["pagefile high", "warn"],
  cpu_high: ["cpu high", "warn"],
  gpu_temp: ["gpu temperature", "warn"],
  fan_zero: ["fan speed zero", "critical"],
  network_link_down: ["network link down", "critical"],
  packet_loss: ["packet loss", "warn"],
  latency_high: ["latency high", "warn"],
  dns_resolve_failure: ["dns resolve failure", "critical"],
  public_ip_changed: ["public address changed", "info"],
  process_cpu: ["process cpu", "warn"],
  process_memory: ["process memory", "warn"],
  process_handles: ["process handles", "warn"],
  process_threads: ["process threads", "warn"],
  process_uptime: ["process uptime", "info"],
  start_mode_changed: ["start mode changed", "warn"],
  recovery_action: ["recovery action", "info"],
  backup_ok: ["backup ok", "info"],
  backup_failed: ["backup failed", "critical"],
  data_size: ["data size", "info"],
  data_growth: ["data growth", "warn"],
  log_error_count: ["log error count", "warn"],
  alert_delivery_failure: ["alert delivery failure", "warn"],
  webhook_4xx: ["webhook 4xx", "warn"],
  webhook_5xx: ["webhook 5xx", "critical"],
  push_endpoint_gone: ["push endpoint gone", "warn"],
  secret_audit_result: ["secret audit result", "info"],
  wrong_pin: ["wrong pin", "warn"],
  pin_lockout: ["pin lockout", "critical"],
  new_address_signin: ["new address signed in", "warn"],
  port_scan: ["port scan", "warn"],
  daily_digest: ["daily digest", "info"],
  weekly_digest: ["weekly digest", "info"],
  custom_check: ["custom check", "info"],
  inbound_alert: ["inbound alert", "info"],
  server_offline: ["server offline", "critical"],
  server_online: ["server online", "info"],
  alert_group: ["alert group", "warn"],
  alert_digest: ["alert digest", "info"],
  alert_suppressed: ["alert suppressed", "warn"],
  test: ["test", "info"],
};

export const EVENT_META = Object.fromEntries(
  Object.entries(EVENT_META_SOURCE).map(([kind, [label, level]]) => [kind, { label, level }]),
);

export const EVENT_KINDS = Object.keys(EVENT_META);
export const EVENT_LABELS = Object.fromEntries(EVENT_KINDS.map((kind) => [kind, EVENT_META[kind].label]));
export const EVENT_LEVELS = Object.fromEntries(EVENT_KINDS.map((kind) => [kind, EVENT_META[kind].level]));

export const SERVICE_NAMES = {
  marko: "marko.win",
  api: "api.marko.win",
  status: "status.marko.win",
  tester: "tester.marko.win",
  alerts: "alerts.marko.win",
  notes: "notes.marko.win",
};

export const SERVICE_PORTS = {
  marko: 8080,
  api: 9022,
  status: 9025,
  tester: 9030,
  alerts: 9035,
  notes: 9040,
};

export const DEFAULT_THRESHOLDS = {
  diskFreePercent: 10,
  memoryPercent: 90,
  cpuPercent: 85,
  cpuSustainedSeconds: 60,
  checkIntervalSeconds: 15,
  slowResponseMs: 2000,
  latencyRiseMs: 500,
  flapCount: 3,
  flapWindowSeconds: 300,
  diskGrowthPercentPerDay: 5,
  packetLossPercent: 5,
  logErrorThreshold: 5,
  backupHour: 3,
  digestHour: 8,
  uptimeMilestones: "1,7,30",
  latencyHost: "1.1.1.1",
  dnsHost: "api.marko.win",
  publicIpUrl: "https://api.ipify.org",
};

export const DEFAULT_MAINTENANCE = { until: 0, reason: "" };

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
  return {
    channels: defaultChannels(),
    thresholds: { ...DEFAULT_THRESHOLDS },
    mutes: {},
    maintenance: { ...DEFAULT_MAINTENANCE },
  };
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

function cleanText(value, fallback, max) {
  if (typeof value !== "string") return fallback;
  const text = value.trim();
  return text ? text.slice(0, max) : fallback;
}

function cleanMutes(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  for (const kind of EVENT_KINDS) {
    const item = value[kind];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const next = {};
    for (const channel of ["push", "discord", "webhook"]) {
      const until = Number(item[channel]);
      if (Number.isFinite(until) && until > 0) next[channel] = until;
    }
    if (Object.keys(next).length) out[kind] = next;
  }
  return out;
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
    cpuSustainedSeconds: cleanNumber(thresholds.cpuSustainedSeconds, DEFAULT_THRESHOLDS.cpuSustainedSeconds, 5, 3600),
    checkIntervalSeconds: cleanNumber(thresholds.checkIntervalSeconds, DEFAULT_THRESHOLDS.checkIntervalSeconds, 5, 3600),
    slowResponseMs: cleanNumber(thresholds.slowResponseMs, DEFAULT_THRESHOLDS.slowResponseMs, 100, 60000),
    latencyRiseMs: cleanNumber(thresholds.latencyRiseMs, DEFAULT_THRESHOLDS.latencyRiseMs, 10, 60000),
    flapCount: cleanNumber(thresholds.flapCount, DEFAULT_THRESHOLDS.flapCount, 2, 20),
    flapWindowSeconds: cleanNumber(thresholds.flapWindowSeconds, DEFAULT_THRESHOLDS.flapWindowSeconds, 10, 86400),
    diskGrowthPercentPerDay: cleanNumber(thresholds.diskGrowthPercentPerDay, DEFAULT_THRESHOLDS.diskGrowthPercentPerDay, 1, 100),
    packetLossPercent: cleanNumber(thresholds.packetLossPercent, DEFAULT_THRESHOLDS.packetLossPercent, 1, 100),
    logErrorThreshold: cleanNumber(thresholds.logErrorThreshold, DEFAULT_THRESHOLDS.logErrorThreshold, 1, 1000),
    backupHour: cleanNumber(thresholds.backupHour, DEFAULT_THRESHOLDS.backupHour, 0, 23),
    digestHour: cleanNumber(thresholds.digestHour, DEFAULT_THRESHOLDS.digestHour, 0, 23),
    uptimeMilestones: cleanText(thresholds.uptimeMilestones, DEFAULT_THRESHOLDS.uptimeMilestones, 40),
    latencyHost: cleanText(thresholds.latencyHost, DEFAULT_THRESHOLDS.latencyHost, 120),
    dnsHost: cleanText(thresholds.dnsHost, DEFAULT_THRESHOLDS.dnsHost, 120),
    publicIpUrl: cleanText(thresholds.publicIpUrl, DEFAULT_THRESHOLDS.publicIpUrl, 300),
  };
  out.mutes = cleanMutes(raw.mutes);
  const maintenance = raw.maintenance && typeof raw.maintenance === "object" ? raw.maintenance : {};
  out.maintenance = {
    until: cleanNumber(maintenance.until, 0, 0, Number.MAX_SAFE_INTEGER),
    reason: cleanText(maintenance.reason, "", 120),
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
    mutes: config.mutes,
    maintenance: config.maintenance,
  };
}

export function formatTime(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  return date.toISOString().replace("T", " ").replace(".000Z", "Z");
}

function oneSentence(value, fallback) {
  let text = String(value || fallback || "alert event")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 4096);
  if (!text) return "alert event.";
  if (/[.!?]$/.test(text)) return text;
  if (text.length >= 4096) text = text.slice(0, 4095);
  return `${text}.`;
}

function fieldValue(value) {
  if (value === undefined || value === null) return "";
  return String(value).replace(/\s+/g, " ").trim();
}

function eventColor(event) {
  if (event.kind === "test") return STATE_COLORS.blue;
  if (["service_up", "service_restarted", "server_online"].includes(event.kind)) return STATE_COLORS.green;
  if (event.level === "critical" || event.state === "down" || event.state === "critical") return STATE_COLORS.red;
  if (event.level === "warn" || event.state === "degraded" || event.state === "warn") return STATE_COLORS.amber;
  return STATE_COLORS.grey;
}

function embedFields(event) {
  const source = event.fields && typeof event.fields === "object" ? event.fields : {};
  const fields = [];
  const seen = new Set();

  function add(name, value) {
    const label = fieldValue(name).toLowerCase().slice(0, 256);
    const text = fieldValue(value).slice(0, 1024);
    if (!label || !text || seen.has(label)) return;
    seen.add(label);
    fields.push({ name: label, value: text, inline: false });
  }

  const pick = (...names) => {
    for (const name of names) {
      if (source[name] !== undefined && source[name] !== null && fieldValue(source[name])) return source[name];
    }
    return "";
  };

  add("service", pick("service") || event.service);
  add("state", pick("state") || event.state);
  add("level", pick("level") || event.level);
  add("public url", pick("public url", "public_url", "url") || event.url);
  add("port", pick("port") || event.port);
  add("http code", pick("http code", "http_code") || event.httpCode);
  add("response time", pick("response time", "response_time", "response_ms") || event.responseMs);
  add("uptime", pick("uptime") || event.uptime);
  add("last check", pick("last check", "last_check"));
  add("local time", pick("local time", "local_time") || event.localTime);
  add("disk free", pick("disk free", "disk_free"));
  add("memory", pick("memory"));
  add("cpu", pick("cpu"));
  add("top process", pick("top process", "top_process"));
  add("event id", pick("event id", "event_id") || event.id);

  for (const [name, value] of Object.entries(source)) {
    add(name, value);
  }
  return fields;
}

// Discord accepts one embed up to 6000 visible characters, 25 fields and
// 1024 characters per value. Drop the lowest priority fields until it fits.
export function discordEmbed(event, options = {}) {
  const host = fieldValue(options.host || "server") || "server";
  const title = `${EVENT_LABELS[event.kind] || event.kind}: ${event.service || "alerts"}`.toLowerCase().slice(0, 256);
  let description = oneSentence(event.message, EVENT_LABELS[event.kind] || event.kind);
  const fields = embedFields(event).slice(0, 25);
  const footer = {
    text: `${host} · ${event.level || "info"} · ${event.id || "no id"}`.slice(0, 2048),
  };
  const rawTime = String(event.time || "").replace(" ", "T");
  const parsed = new Date(rawTime);
  const timestamp = Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();

  function visibleLength() {
    return title.length + description.length + footer.text.length
      + fields.reduce((sum, field) => sum + field.name.length + field.value.length, 0);
  }

  while (fields.length > 25 || visibleLength() > 6000) {
    if (!fields.length) break;
    fields.pop();
  }
  if (visibleLength() > 6000) {
    const over = visibleLength() - 6000;
    description = description.slice(0, Math.max(1, description.length - over));
  }

  return {
    title,
    description,
    color: eventColor(event),
    fields,
    footer,
    timestamp,
  };
}

export function discordBody(event, options = {}) {
  return { embeds: [discordEmbed(event, options)] };
}

export function webhookBody(event, options = {}) {
  const embed = discordEmbed(event, options);
  return {
    kind: event.kind,
    service: event.service || null,
    state: event.state || null,
    level: event.level || "info",
    time: event.time || formatTime(),
    message: event.message || "",
    title: embed.title,
    description: embed.description,
    color: embed.color,
    fields: embed.fields,
    footer: embed.footer.text,
    timestamp: embed.timestamp,
  };
}

export function historyEntry(event, channels, extra = {}) {
  const base = {
    id: event.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    time: event.time || formatTime(),
    kind: event.kind,
    service: event.service || "alerts",
    state: event.state || null,
    level: event.level || EVENT_LEVELS[event.kind] || "info",
    message: event.message || "",
    channels: Array.isArray(channels) ? channels : [],
    fields: event.fields && typeof event.fields === "object" ? event.fields : {},
    status: Array.isArray(channels) && channels.length ? "sent" : "none",
  };
  const more = extra && typeof extra === "object" ? extra : {};
  return { ...base, ...more, channels: Array.isArray(channels) ? channels : [] };
}
