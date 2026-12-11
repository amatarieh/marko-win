// Fails when a private value is in the tracked tree or anywhere in history.
//
// Run by hand:        node tools/secret-audit.mjs
// Run before a push:  .githooks/pre-push does it for you
//
// It reads every text blob reachable from every ref, not only the working
// tree. It prints the path, the line and the kind of match. It never prints
// the value that matched.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const FORBIDDEN_PATHS = [
  ["environment file", /(^|\/)\.env(?!\.example$)(\..*)?$/i],
  ["data folder", /(^|\/)(alerts\/)?data\//i],
  ["log folder", /(^|\/)logs?\//i],
  ["log file", /\.log$/i],
  ["event history", /(^|\/)history\.json$/i],
  ["runtime config", /(^|\/)(config|state|vapid|login|internal|subscriptions|overrides)\.json$/i],
  ["runtime api list", /(^|\/)api\/apis\.json$/i],
  ["service helper binary", /(^|\/)nssm\.exe$/i],
  ["private host list", /(^|\/)hosts\.conf$/i],
  ["private bridge", /(^|\/)ssh-bridge\//i],
  ["private key file", /\.(pem|key|p12|pfx)$/i],
  ["token file", /(^|\/)(token|secrets?)(\.|$)/i],
];

const PATTERNS = [
  ["github token", /gh[pousr]_[A-Za-z0-9]{20,}/],
  ["github fine grained token", /github_pat_[A-Za-z0-9_]{20,}/],
  ["aws access key", /AKIA[0-9A-Z]{16}/],
  ["slack token", /xox[baprs]-[A-Za-z0-9-]{10,}/],
  ["openai style key", /sk-[A-Za-z0-9]{20,}/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["cloudflare token", /(?:CLOUDFLARE|CF)_(?:API_)?TOKEN\s*[=:]\s*\S+/i],
  ["cloudflare tunnel token", /"TunnelToken"\s*:\s*"[^"]+"/],
  ["discord webhook", /discord(?:app)?\.com\/api\/webhooks\/\d{5,}\/[A-Za-z0-9_-]{20,}/i],
  ["slack webhook", /hooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]+/i],
  ["webhook url value", /"(?:webhookUrl|webhook_url|hookUrl|hook_url|discordUrl|slackUrl)"\s*:\s*"https?:\/\/[^"]+"/i],
  ["webhook header value", /"header(?:Value|_value)"\s*:\s*"(?!(?:your-|placeholder|example))[^"]{8,}"/i],
  ["bearer literal", /Authorization["']?\s*[:=]\s*["']?Bearer\s+[A-Za-z0-9._-]{20,}/i],
  ["pin value", /(?:^|[^A-Za-z])pin["']?\s*[=:]\s*["']?\d{6}\b/i],
  ["pin hash", /"(?:salt|hash)"\s*:\s*"[A-Za-z0-9+/=]{20,}"/],
  ["vapid private key", /"privateKey"\s*:\s*"[^"]{20,}"/],
  ["vapid public key", /"publicKey"\s*:\s*"[A-Za-z0-9_-]{60,}"/],
  ["e-mail address", /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i],
  ["windows account path", /[A-Za-z]:\\Users\\[^\\\s]+/i],
  ["unix account path", /\/Users\/[^/\s]+/],
  ["private network address", /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/],
  ["public ip address", /\b(?!127\.0\.0\.1\b|0\.0\.0\.0\b|255\.255\.255\.255\b|1\.1\.1\.1\b|8\.8\.8\.8\b|9\.9\.9\.9\b)(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/],
];

const machineHost = hostname();
const machineUser = process.env.USERNAME || process.env.USER || "";
if (machineHost && machineHost.length > 2 && !/^(localhost|build|runner|desktop)$/i.test(machineHost)) {
  PATTERNS.push(["machine host name", new RegExp(`\\b${machineHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i")]);
}
if (machineUser && machineUser.length > 2 && !/^(user|runner|node|admin)$/i.test(machineUser)) {
  PATTERNS.push(["windows account name", new RegExp(`\\b${machineUser.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i")]);
}

function git(args, options = {}) {
  return execFileSync("git", args, { cwd: ROOT, maxBuffer: 128 * 1024 * 1024, ...options });
}

function isText(buffer) {
  return !buffer.subarray(0, 4096).includes(0);
}

function scanText(text, add) {
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const [name, pattern] of PATTERNS) {
      if (pattern.test(line)) add(index + 1, name);
    }
  });
}

const findings = [];
let treeFiles = 0;
let historyBlobs = 0;

for (const file of git(["ls-files", "-z"]).toString("utf8").split("\0").filter(Boolean)) {
  if (file === "tools/secret-audit.mjs") continue;
  for (const [name, pattern] of FORBIDDEN_PATHS) {
    if (pattern.test(file)) findings.push({ where: file, line: 0, name });
  }
  let buffer;
  try {
    buffer = readFileSync(join(ROOT, file));
  } catch {
    continue;
  }
  if (!isText(buffer)) continue;
  treeFiles += 1;
  scanText(buffer.toString("utf8"), (line, name) => findings.push({ where: file, line, name }));
}

const objects = git(["rev-list", "--objects", "--all"]).toString("utf8").split("\n");
const seen = new Set();
for (const row of objects) {
  const space = row.indexOf(" ");
  if (space < 0) continue;
  const sha = row.slice(0, space);
  const path = row.slice(space + 1);
  if (!path || seen.has(`${sha}\0${path}`)) continue;
  seen.add(`${sha}\0${path}`);
  if (path === "tools/secret-audit.mjs") continue;
  for (const [name, pattern] of FORBIDDEN_PATHS) {
    if (pattern.test(path)) findings.push({ where: `${path} (history)`, line: 0, name });
  }
  let buffer;
  try {
    buffer = git(["cat-file", "-p", sha], { encoding: "buffer" });
  } catch {
    continue;
  }
  if (!isText(buffer)) continue;
  historyBlobs += 1;
  scanText(buffer.toString("utf8"), (line, name) => {
    findings.push({ where: `${path} (history ${sha.slice(0, 7)})`, line, name });
  });
}

const unique = [];
const labels = new Set();
for (const hit of findings) {
  const key = `${hit.where}:${hit.line}:${hit.name}`;
  if (labels.has(key)) continue;
  labels.add(key);
  unique.push(hit);
}

if (unique.length === 0) {
  const lookedFor = [...new Set([...FORBIDDEN_PATHS, ...PATTERNS].map(([name]) => name))];
  console.log(`secret-audit: clean. ${treeFiles} tracked text files and ${historyBlobs} history blobs checked.`);
  console.log(`secret-audit: looked for ${lookedFor.join(", ")}.`);
  process.exit(0);
}

console.error(`secret-audit: ${unique.length} problem(s) found in the tree or history. Nothing was pushed.`);
for (const hit of unique) {
  console.error(`  ${relative(".", hit.where)}${hit.line ? `:${hit.line}` : ""}  ${hit.name}`);
}
console.error("Remove the value and rewrite the history before you push.");
process.exit(1);
