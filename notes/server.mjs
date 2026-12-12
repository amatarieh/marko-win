// Starts Slate for the markoNotes service. The port is fixed at 9040 and binds
// loopback only. The data folder holds notes.json, login.json and the session
// secret; none of them is in the repository.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { createLogger } from "../security.mjs";
import { createApp, SESSION_MAX_MS } from "./app.mjs";

const PORT = Number(process.env.MARKO_PORT || 9040);
const DATA_DIR = process.env.MARKO_NOTES_DATA || "C:\\ProgramData\\marko-win\\notes";
const LOG_FILE = process.env.MARKO_LOG || join(DATA_DIR, "notes.log");
const HOST = "127.0.0.1";

mkdirSync(DATA_DIR, { recursive: true });
const log = createLogger(LOG_FILE, "notes");

function readSecret() {
  const file = join(DATA_DIR, "session-secret");
  if (existsSync(file)) {
    const value = readFileSync(file, "utf8").trim();
    if (value.length >= 32) return value;
  }
  const value = randomBytes(48).toString("base64url");
  writeFileSync(file, `${value}\n`, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows ignores the mode; the install script sets the ACL.
  }
  log("created the session secret in the data folder");
  return value;
}

function readLogin() {
  const file = join(DATA_DIR, "login.json");
  if (!existsSync(file)) {
    log(`no login record at ${file}; run tools/make-notes-login.mjs first`);
    console.error(`No login record at ${file}. Run: node tools/make-notes-login.mjs`);
    process.exit(1);
  }
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    log("the login record is not valid JSON");
    process.exit(1);
  }
}

const app = createApp({ dataDir: DATA_DIR, login: readLogin(), secret: readSecret(), log });

app.server.on("error", (error) => {
  log(`server error: ${error.code || error.message}`);
  process.exit(1);
});

app.server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT} (session ${Math.round(SESSION_MAX_MS / 3600000)} h)`);
});

let closing = false;
function stop(signal) {
  if (closing) return;
  closing = true;
  log(`${signal}: stopping`);
  app.close().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
