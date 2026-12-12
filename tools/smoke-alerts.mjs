// Local smoke test for the alert engine. It starts the alerts service on a
// spare port with a temporary data folder, points the webhook at a local mock,
// sends a burst and checks that the burst folds into one summary.
//
//   node tools/smoke-alerts.mjs
//
// Nothing outside the temporary folder is read or written.

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 9036;
const MOCK = 9099;
const BASE = `http://127.0.0.1:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), "marko-alerts-smoke-"));
const received = [];

const mock = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    received.push({ path: req.url, body: body ? JSON.parse(body) : null });
    res.writeHead(204);
    res.end();
  });
});
await new Promise((resolve) => mock.listen(MOCK, "127.0.0.1", resolve));

const service = spawn(process.execPath, ["alerts/server.mjs"], {
  env: { ...process.env, MARKO_ALERTS_DATA: dir, MARKO_LOG: join(dir, "alerts.log"), MARKO_PORT: String(PORT) },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
service.stdout.on("data", (chunk) => { output += chunk; });
service.stderr.on("data", (chunk) => { output += chunk; });

function done(code) {
  service.kill();
  mock.close();
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
  process.exit(code);
}

async function json(path, options) {
  const response = await fetch(BASE + path, options);
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failed = false;
function check(name, ok, detail) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail === undefined ? "" : `: ${detail}`}`);
  if (!ok) failed = true;
}

try {
  await sleep(2500);
  const secret = JSON.parse(readFileSync(join(dir, "inbound.json"), "utf8")).token;
  const auth = { "Content-Type": "application/json", "x-alerts-inbound": secret };

  const health = await json("/health");
  check("health", health.status === 200 && health.body.ok === true);
  const page = await fetch(`${BASE}/`);
  check("login page", page.status === 200 && (await page.text()).includes("pin"));
  check("headers", (page.headers.get("content-security-policy") || "").includes("default-src 'none'"));
  const markup = readFileSync("alerts/index.html", "utf8");
  check("page markup", markup.includes("frequency rules") && markup.includes("overview") && markup.includes("history-channel"));
  const script = readFileSync("alerts/alerts.js", "utf8");
  check("page script", script.includes("renderRules") && script.includes("data-edit-rule"));

  const rules = await json("/api/public/rules");
  check("default rules", rules.body.rules.length === 2 && rules.body.rules.every((rule) => rule.critical === false));

  const created = await json("/api/rules", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ rule: { id: "rule-smoke", kind: "custom_check", channel: "webhook", maxCount: 2, windowMinutes: 1, cooldownMinutes: 0, perService: false, summary: true, critical: false, enabled: true, label: "smoke burst" } }),
  });
  check("add rule", created.status === 200 && created.body.ok && created.body.rule.id === "rule-smoke", created.body.rule && created.body.rule.text);

  const saved = await json("/api/config", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      channels: { webhook: { enabled: true, url: `http://127.0.0.1:${MOCK}/hook`, kinds: ["custom_check", "alert_suppressed", "alert_group"], method: "POST" } },
      groupSeconds: 2,
    }),
  });
  check("webhook on", saved.status === 200 && saved.body.config.webhook.enabled === true);

  const noSecret = await json("/api/rules", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "x" }) });
  check("rule write needs the secret", noSecret.status === 401);

  const statuses = [];
  for (let n = 1; n <= 6; n += 1) {
    const reply = await json("/api/inbound", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ kind: "custom_check", service: `smoke ${n}`, level: "info", message: `smoke burst ${n}` }),
    });
    statuses.push(reply.body.status);
  }
  check("first two queued, last four suppressed", statuses.join(",") === "queued,queued,suppressed,suppressed,suppressed,suppressed", statuses.join(","));

  const suppressed = await json("/api/public/history?status=suppressed&limit=20");
  check("suppressed rows in history", suppressed.body.count === 4);
  const row = suppressed.body.events[0];
  check("row keeps the rule and count", row.suppressed[0].ruleId === "rule-smoke" && row.suppressed[0].count >= 3, JSON.stringify(row.suppressed[0]).slice(0, 160));

  await sleep(4000);
  check("one group message", received.filter((item) => item.body && item.body.kind === "alert_group").length === 1, received.map((item) => item.body && item.body.kind).join(","));

  console.log("waiting 62 s for the summary window...");
  await sleep(62000);
  const summaries = received.filter((item) => item.body && item.body.kind === "alert_suppressed");
  check("one summary message", summaries.length === 1, summaries.length);
  const fields = summaries[0] ? Object.fromEntries((summaries[0].body.fields || []).map((field) => [field.name, field.value])) : {};
  check("summary count is 4", fields.count === "4", fields.count);
  check("summary has first and last", Boolean(fields.first && fields.last), `${fields.first} / ${fields.last}`);

  const summaryRow = await json("/api/public/history?status=summary&limit=5");
  check("summary row in history", summaryRow.body.count === 1 && summaryRow.body.events[0].channels.includes("webhook"));

  const byKind = await json("/api/public/history?kind=custom_check&since=15m&limit=50");
  check("history filter by kind and time", byKind.body.count === 6, byKind.body.count);
  const tally = await json("/api/public/rules");
  const smoke = tally.body.rules.find((rule) => rule.id === "rule-smoke");
  check("rule tally", smoke.suppressed === 4 && smoke.summaries === 1, `${smoke.suppressed} / ${smoke.summaries}`);

  const removed = await json("/api/rules/delete", { method: "POST", headers: auth, body: JSON.stringify({ id: "rule-smoke" }) });
  check("delete rule", removed.body.ok && removed.body.rules.length === 2);
} catch (error) {
  console.error("smoke failed:", error && error.message ? error.message : error);
  failed = true;
} finally {
  if (output.trim()) console.log("service output:", output.trim().split("\n").slice(-3).join(" | "));
  done(failed ? 1 : 0);
}
