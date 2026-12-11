// Keeps the marko.win server running for the Windows service.
// If server.mjs stops, this starts it again after a short pause.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const server = join(here, "..", "server.mjs");

let child = null;
let stopping = false;

function start() {
  child = spawn(process.execPath, [server], { stdio: "inherit" });
  console.log(`keepalive: server started, pid ${child.pid}`);

  child.on("exit", (code, signal) => {
    console.log(`keepalive: server stopped (code ${code}, signal ${signal})`);
    if (stopping) return;
    setTimeout(start, 3000);
  });
}

function stop() {
  stopping = true;
  try {
    if (child && !child.killed) child.kill();
  } catch {
    // The process may already be gone.
  }
  process.exit(0);
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.on("SIGBREAK", stop);

start();
