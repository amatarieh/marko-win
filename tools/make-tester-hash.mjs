// Reads one password from stdin and writes the salted scrypt hash file used by
// the test panel. The password is never written to the file, a log or stdout.

import { randomBytes, scryptSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const target = resolve(process.argv[2] || "C:/ProgramData/marko-win/tester/login.json");
const chunks = [];
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  const password = chunks.join("").replace(/[\r\n]+$/, "");
  if (!password) {
    console.error("No password was read.");
    process.exit(1);
  }
  const salt = randomBytes(32);
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(
    target,
    JSON.stringify({
      algo: "scrypt",
      N: 16384,
      r: 8,
      p: 1,
      keylen: 32,
      salt: salt.toString("base64"),
      hash: hash.toString("base64"),
    }, null, 2) + "\n",
    { mode: 0o600 },
  );
  console.log(`Wrote ${target}`);
});
