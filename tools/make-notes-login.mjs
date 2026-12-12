// Writes the one login record for Slate. The password is read from the
// environment and never printed, never written to the repository and never
// passed on a command line. Only the salted scrypt hash reaches the disk.
//
//   set MARKO_NOTES_PASSWORD=...        (PowerShell: $env:MARKO_NOTES_PASSWORD="...")
//   node tools/make-notes-login.mjs
//
// The record goes to C:\ProgramData\marko-win\notes\login.json unless
// MARKO_NOTES_DATA points somewhere else.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ACCOUNT, hashPassword, LIMITS } from "../notes/core.mjs";

const password = process.env.MARKO_NOTES_PASSWORD || "";
const dataDir = process.env.MARKO_NOTES_DATA || "C:\\ProgramData\\marko-win\\notes";

if (!password) {
  console.error("Set MARKO_NOTES_PASSWORD to the password, then run this again.");
  process.exit(1);
}
if (password.length < 8 || password.length > 200) {
  console.error("The password must be 8 to 200 characters.");
  process.exit(1);
}

mkdirSync(dataDir, { recursive: true });
const record = hashPassword(password);
const file = join(dataDir, "login.json");
writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });

console.log(`wrote the ${ACCOUNT} scrypt record to ${file}`);
console.log(`scrypt N=${record.N} r=${record.r} p=${record.p}, ${LIMITS.boards} boards allowed`);
