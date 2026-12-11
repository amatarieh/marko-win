// Service list for the status page (port 9022 only).
//
// The list lives in apis.json. One entry per API or service:
//   { "name": "...", "check": "http", "url": "https://...", "link": "https://..." }
//   { "name": "...", "check": "manual", "status": "up", "link": "https://..." }
//
// "http" asks the URL for an answer (any status under 400 counts as up).
// "manual" takes the status written in the file. The result is kept for one
// minute. Every check has a hard timeout and the body is never read.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const DATA_FILE = fileURLToPath(new URL("./apis.json", import.meta.url));
const CACHE_MS = 60 * 1000;
const TIMEOUT_MS = 4000;
const MAX_ENTRIES = 50;
const USER_AGENT = "api.marko.win/2.0 (+https://api.marko.win)";

let snapshot = null;

function failure(message, hint) {
  return {
    ok: false,
    count: 0,
    services: [],
    error: { message, hint },
    checkedAt: new Date().toISOString(),
  };
}

async function readEntries() {
  let text;
  try {
    text = await readFile(DATA_FILE, "utf8");
  } catch {
    return { error: failure("The service list file apis.json is missing.", "Create api/apis.json, or copy api/apis.example.json.") };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: failure("The service list file apis.json is not valid JSON.", "Check the file for a missing comma or bracket.") };
  }

  if (!Array.isArray(parsed)) {
    return { error: failure("apis.json must hold a list.", "Wrap the entries in square brackets.") };
  }

  return { entries: parsed.slice(0, MAX_ENTRIES) };
}

async function checkUrl(url) {
  try {
    new URL(url);
  } catch {
    return { state: "unknown", detail: "Not a valid url" };
  }

  const started = Date.now();
  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      headers: { "User-Agent": USER_AGENT, Accept: "*/*" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { state: "down", detail: timedOut ? "No answer in time" : "Could not connect" };
  }

  if (response.body) {
    try {
      await response.body.cancel();
    } catch {
      // The body is already gone.
    }
  }

  const up = response.status > 0 && response.status < 400;
  return { state: up ? "up" : "down", detail: `HTTP ${response.status}`, ms: Date.now() - started };
}

function manualState(value) {
  const text = String(value || "").toLowerCase();
  if (text === "up" || text === "online" || text === "ok") return "up";
  if (text === "down" || text === "offline" || text === "fail") return "down";
  return "unknown";
}

async function buildSnapshot() {
  const { entries, error } = await readEntries();
  if (error) return error;

  const checkedAt = new Date().toISOString();
  const services = await Promise.all(
    entries.map(async (entry) => {
      if (!entry || typeof entry !== "object" || !entry.name) return null;

      const name = String(entry.name).slice(0, 80);
      const url = typeof entry.url === "string" ? entry.url : "";
      const link = typeof entry.link === "string" ? entry.link : url;
      const base = { name, url, link, note: typeof entry.note === "string" ? entry.note.slice(0, 160) : "", checkedAt };

      if (entry.check === "http") {
        if (!url) return { ...base, check: "http", state: "unknown", detail: "No url given" };
        const result = await checkUrl(url);
        return { ...base, check: "http", state: result.state, detail: result.detail, ms: result.ms };
      }

      return {
        ...base,
        check: "manual",
        state: manualState(entry.status),
        detail: "Set by hand in apis.json",
      };
    }),
  );

  const list = services.filter(Boolean);

  return {
    ok: true,
    count: list.length,
    services: list,
    error: null,
    cacheSeconds: CACHE_MS / 1000,
    checkedAt,
  };
}

export async function getServices() {
  if (snapshot && Date.now() - Date.parse(snapshot.checkedAt) < CACHE_MS) {
    return { ...snapshot, cached: true };
  }
  try {
    const fresh = await buildSnapshot();
    snapshot = fresh;
    return { ...fresh, cached: false };
  } catch {
    if (snapshot) return { ...snapshot, cached: true };
    return failure("The service list could not be read.", "Check api/apis.json on the server.");
  }
}
