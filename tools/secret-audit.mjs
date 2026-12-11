// Fails when a secret is about to be committed.
//
// Run by hand:        node tools/secret-audit.mjs
// Run before a push:  .githooks/pre-push does it for you
//
// What it reads: every file git tracks, nothing else. What it looks for:
//   - a token pattern (GitHub, AWS, Slack, OpenAI style)
//   - a private key header
//   - a Bearer header with a long value
//   - the exact value of MARKO_GITHUB_TOKEN, when that variable is set
//
// It prints the file and the line number, never the match. The value of the
// token never enters this output.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const PATTERNS = [
  ["github token", /gh[pousr]_[A-Za-z0-9]{20,}/],
  ["github fine grained token", /github_pat_[A-Za-z0-9_]{20,}/],
  ["aws access key", /AKIA[0-9A-Z]{16}/],
  ["slack token", /xox[baprs]-[A-Za-z0-9-]{10,}/],
  ["openai style key", /sk-[A-Za-z0-9]{20,}/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["bearer literal", /Authorization["']?\s*[:=]\s*["']?Bearer\s+[A-Za-z0-9._-]{20,}/i],
  ["machine path", /[A-Za-z]:\\Users\\[^\\\s]+/],
];

function trackedFiles() {
  const output = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "buffer" });
  return output
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
}

function isText(buffer) {
  const sample = buffer.subarray(0, 4096);
  return !sample.includes(0);
}

const token = (process.env.MARKO_GITHUB_TOKEN || "").trim();
const findings = [];
let scanned = 0;

for (const file of trackedFiles()) {
  let buffer;
  try {
    buffer = readFileSync(join(ROOT, file));
  } catch {
    continue;
  }
  if (!isText(buffer)) continue;
  scanned += 1;

  const lines = buffer.toString("utf8").split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const [name, pattern] of PATTERNS) {
      if (pattern.test(line)) findings.push({ file, line: index + 1, name });
    }
    // The real value, only when the machine has one. Never printed.
    if (token.length >= 20 && line.includes(token)) {
      findings.push({ file, line: index + 1, name: "the value of MARKO_GITHUB_TOKEN" });
    }
  });
}

if (findings.length === 0) {
  console.log(`secret-audit: clean. ${scanned} text files checked${token ? ", token value checked" : ""}.`);
  process.exit(0);
}

console.error(`secret-audit: ${findings.length} problem(s) found. Nothing was committed or pushed.`);
for (const hit of findings) {
  console.error(`  ${relative(".", hit.file)}:${hit.line}  ${hit.name}`);
}
console.error("Remove the value, put it in the environment or a git ignored file, and try again.");
process.exit(1);
