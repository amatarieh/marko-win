// Slate on notes.marko.win: the HTTP app. One account, one JSON file, signed
// sessions in memory, a CSRF token on every write and a JSON API for the
// single page app. It listens on loopback only; the tunnel is the only way in.

import http from "node:http";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { BodyError, clientKey, createLimiter, readTextBody, securityHeaders } from "../security.mjs";
import * as core from "./core.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ORIGINS = new Set([
  "https://notes.marko.win",
  "http://localhost:9040",
  "http://127.0.0.1:9040",
]);

export const COOKIE = "slate_sid";
export const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
export const SESSION_MAX_MS = 24 * 60 * 60 * 1000;
export const LOCK_AFTER = 5;
export const LOCK_WINDOW_MS = 10 * 60 * 1000;
export const LOCK_MS = 15 * 60 * 1000;
const BODY_MAX = 64 * 1024;
const IMPORT_MAX = core.LIMITS.importBytes;

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const STATIC = new Map([
  ["/", ["notes/index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["notes/app.js", "text/javascript; charset=utf-8"]],
  ["/notes.css", ["notes/notes.css", "text/css; charset=utf-8"]],
  ["/site.css", ["shared/site.css", "text/css; charset=utf-8"]],
  ["/favicon.svg", ["shared/favicon.svg", "image/svg+xml"]],
  ["/favicon-32.png", ["shared/favicon-32.png", "image/png"]],
  ["/assets/figtree-latin.woff2", ["shared/assets/figtree-latin.woff2", "font/woff2"]],
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function headerValue(req, name) {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function send(res, status, body, headers = {}) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    ...securityHeaders(),
    "Content-Security-Policy": CSP,
    "Cache-Control": "no-store",
    "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
    ...headers,
  });
  res.end(payload);
}

function sendFile(res, file, type) {
  let body;
  try {
    body = readFileSync(file);
  } catch {
    send(res, 404, { error: "not found" });
    return;
  }
  res.writeHead(200, {
    ...securityHeaders(),
    "Content-Security-Policy": CSP,
    "Cache-Control": "no-store",
    "Content-Type": type,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function signedCookie(secret, sid) {
  const mac = createHmac("sha256", secret).update(sid).digest("base64url");
  return `${sid}.${mac}`;
}

function readCookie(req, name) {
  const header = headerValue(req, "cookie");
  if (!header) return "";
  for (const part of String(header).split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    return part.slice(index + 1).trim();
  }
  return "";
}

function sameText(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function cookieHeader(value, maxAge) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

export function createApp({ dataDir, login, secret, log = () => {}, now = () => Date.now() } = {}) {
  if (!dataDir) throw new Error("dataDir is required");
  if (!core.validLoginRecord(login)) throw new Error("the login record is missing or not a scrypt record");
  if (typeof secret !== "string" || secret.length < 32) throw new Error("the session secret is too short");

  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, "notes.json");

  let data = core.emptyData();
  if (existsSync(file)) {
    try {
      data = core.normaliseData(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      throw new Error(`the data file at ${file} is not readable JSON`);
    }
  }

  let dirty = false;
  let timer = null;
  function saveNow() {
    if (!dirty) return;
    dirty = false;
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data));
    renameSync(tmp, file);
  }
  function saveSoon() {
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      saveNow();
    }, 120);
    if (timer.unref) timer.unref();
  }

  /* ---------- sessions ---------- */

  const sessions = new Map();

  function sessionFor(req) {
    const raw = readCookie(req, COOKIE);
    if (!raw) return null;
    const dot = raw.lastIndexOf(".");
    if (dot <= 0) return null;
    const sid = raw.slice(0, dot);
    const mac = raw.slice(dot + 1);
    if (!sameText(mac, createHmac("sha256", secret).update(sid).digest("base64url"))) return null;
    const session = sessions.get(sid);
    if (!session) return null;
    const at = now();
    if (at - session.last > SESSION_IDLE_MS || at - session.created > SESSION_MAX_MS) {
      sessions.delete(sid);
      return null;
    }
    session.last = at;
    return { sid, ...session };
  }

  function createSession() {
    sessions.clear();
    const sid = randomBytes(32).toString("base64url");
    const session = { created: now(), last: now(), csrf: randomBytes(24).toString("base64url") };
    sessions.set(sid, session);
    return { sid, ...session };
  }

  /* ---------- limits ---------- */

  const loginLimit = createLimiter({ burstLimit: 5, burstWindowMs: 60 * 1000, sustainedLimit: 20, sustainedWindowMs: 10 * 60 * 1000 });
  const apiLimit = createLimiter({ burstLimit: 80, burstWindowMs: 10 * 1000, sustainedLimit: 1200, sustainedWindowMs: 5 * 60 * 1000 });
  const writeLimit = createLimiter({ burstLimit: 40, burstWindowMs: 10 * 1000, sustainedLimit: 400, sustainedWindowMs: 5 * 60 * 1000 });
  const failures = new Map();

  function failureState() {
    const entry = failures.get(core.ACCOUNT);
    if (!entry) return { count: 0, until: 0 };
    return entry;
  }

  function recordFailure() {
    const at = now();
    const entry = failures.get(core.ACCOUNT) || { count: 0, first: at, until: 0 };
    if (at - entry.first > LOCK_WINDOW_MS) {
      entry.count = 0;
      entry.first = at;
    }
    entry.count += 1;
    if (entry.count >= LOCK_AFTER) {
      entry.until = at + LOCK_MS;
      entry.count = 0;
      entry.first = at;
    }
    failures.set(core.ACCOUNT, entry);
    return entry;
  }

  /* ---------- helpers ---------- */

  function touchBoard(boardId, at = now()) {
    const board = data.boards[boardId];
    if (board) board.updatedAt = core.nowIso(at);
  }

  function boardOr404(boardId) {
    const board = data.boards[boardId];
    if (!board) throw new HttpError(404, "that board does not exist.");
    return board;
  }

  function listOr404(listId) {
    const list = data.lists[listId];
    if (!list) throw new HttpError(404, "that list does not exist.");
    return list;
  }

  function cardOr404(cardId) {
    const card = data.cards[cardId];
    if (!card) throw new HttpError(404, "that card does not exist.");
    return card;
  }

  function labelOr404(labelId) {
    const label = data.labels[labelId];
    if (!label) throw new HttpError(404, "that label does not exist.");
    return label;
  }

  function note(kind, text, ids = {}) {
    core.addActivity(data, { kind, text, ...ids }, now());
  }

  function stateBody(session) {
    return {
      user: core.ACCOUNT,
      product: core.PRODUCT,
      csrf: session.csrf,
      now: core.nowIso(now()),
      limits: core.LIMITS,
      colors: core.LABEL_COLORS,
      data,
      account: core.accountRows(data),
    };
  }

  function parseJson(raw, limit) {
    if (raw.length > limit) throw new HttpError(413, "the request is too large.");
    let body;
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      throw new HttpError(400, "the request is not valid JSON.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "the request must be a JSON object.");
    return body;
  }

  async function readBody(req, limit = BODY_MAX) {
    if (headerValue(req, "content-type") && !String(headerValue(req, "content-type")).toLowerCase().startsWith("application/json")) {
      throw new HttpError(415, "send application/json.");
    }
    let raw;
    try {
      raw = await readTextBody(req, limit);
    } catch (error) {
      if (error instanceof BodyError && error.code === "too_large") throw new HttpError(413, "the request is too large.");
      throw new HttpError(400, "the body could not be read.");
    }
    return parseJson(raw, limit);
  }

  /* ---------- routes ---------- */

  const handlers = [];
  function route(method, pattern, handler, { open = false } = {}) {
    handlers.push({ method, pattern, handler, open });
  }

  route("GET", "/health", () => ({ status: 200, body: { ok: true, service: "notes", product: core.PRODUCT } }), { open: true });

  route(
    "POST",
    "/api/login",
    async ({ req, session, body }) => {
      if (session) throw new HttpError(409, "you are already signed in.");
      const at = now();
      const lock = failureState();
      if (lock.until > at) {
        const wait = Math.ceil((lock.until - at) / 1000);
        log("login refused: account locked");
        const refused = new HttpError(429, `too many failures. try again in ${Math.ceil(wait / 60)} minutes.`);
        refused.retryAfter = wait;
        throw refused;
      }
      const name = core.textValue(body.username, 40);
      const password = typeof body.password === "string" ? body.password.slice(0, 200) : "";
      const userOk = sameText(name, core.ACCOUNT);
      const passOk = userOk ? core.passwordMatches(password, login) : core.burnPasswordCheck(password);
      if (!userOk || !passOk) {
        const entry = recordFailure();
        log("login failed");
        if (entry.until > at) {
          const refused = new HttpError(429, "too many failures. this account is locked for 15 minutes.");
          refused.retryAfter = Math.ceil((entry.until - at) / 1000);
          throw refused;
        }
        throw new HttpError(401, "wrong name or password.");
      }
      failures.delete(core.ACCOUNT);
      const fresh = createSession();
      log("login accepted");
      return {
        status: 200,
        body: { ok: true, csrf: fresh.csrf, user: core.ACCOUNT },
        headers: { "Set-Cookie": cookieHeader(signedCookie(secret, fresh.sid), Math.floor(SESSION_MAX_MS / 1000)) },
      };
    },
    { open: true, login: true }
  );

  route("POST", "/api/logout", ({ res }) => {
    sessions.clear();
    return {
      status: 200,
      body: { ok: true },
      headers: { "Set-Cookie": cookieHeader("", 0) },
    };
  });

  route("GET", "/api/state", ({ session }) => ({ status: 200, body: stateBody(session) }));

  route("GET", "/api/search", ({ url }) => {
    const query = url.searchParams.get("q") || "";
    const archived = url.searchParams.get("archived") === "1";
    return { status: 200, body: { query: core.textValue(query, core.LIMITS.search), rows: core.searchCards(data, query, { includeArchived: archived }) } };
  });

  route("GET", "/api/activity", ({ url }) => {
    const boardId = url.searchParams.get("board") || "";
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") || 60) || 60));
    const rows = data.activity.filter((item) => !boardId || item.boardId === boardId).slice(0, limit);
    return { status: 200, body: { rows } };
  });

  route("GET", "/api/filter", ({ url }) => {
    const boardId = url.searchParams.get("board") || "";
    const view = core.textValue(url.searchParams.get("view") || "all", 60) || "all";
    boardOr404(boardId);
    return { status: 200, body: { view, rows: core.fileCards(data, boardId, view) } };
  });

  route("GET", "/api/export", ({ url }) => {
    const boardId = url.searchParams.get("board") || "";
    const payload = core.exportBoard(data, boardId);
    if (!payload) throw new HttpError(404, "that board does not exist.");
    return { status: 200, body: payload };
  });

  route("POST", "/api/import", async ({ body }) => {
    const board = core.importBoard(data, body, now());
    saveSoon();
    return { status: 201, body: { ok: true, boardId: board.id } };
  });

  route("POST", "/api/boards", async ({ body }) => {
    if (Object.keys(data.boards).length >= core.LIMITS.boards) {
      throw new HttpError(400, `there are already ${core.LIMITS.boards} boards.`);
    }
    const title = core.needTitle(body.title, core.LIMITS.boardTitle, "board");
    const at = now();
    const id = core.newId();
    data.boards[id] = {
      id,
      title,
      description: core.textValue(body.description, core.LIMITS.boardDescription, { multiline: true }),
      lists: [],
      labels: [],
      createdAt: core.nowIso(at),
      updatedAt: core.nowIso(at),
    };
    note("board.create", `created the board "${title}"`, { boardId: id });
    saveSoon();
    return { status: 201, body: { ok: true, boardId: id } };
  });

  route("PATCH", /^\/api\/boards\/([^/]+)$/, async ({ body, params }) => {
    const board = boardOr404(params[0]);
    if (body.title !== undefined) {
      const title = core.needTitle(body.title, core.LIMITS.boardTitle, "board");
      if (title !== board.title) {
        note("board.title", `renamed the board "${board.title}" to "${title}"`, { boardId: board.id });
        board.title = title;
      }
    }
    if (body.description !== undefined) {
      const description = core.textValue(body.description, core.LIMITS.boardDescription, { multiline: true });
      if (description !== board.description) {
        board.description = description;
        note("board.description", `changed the description of "${board.title}"`, { boardId: board.id });
      }
    }
    board.updatedAt = core.nowIso(now());
    saveSoon();
    return { status: 200, body: { ok: true } };
  });

  route("POST", /^\/api\/boards\/([^/]+)\/labels$/, async ({ body, params }) => {
    const board = boardOr404(params[0]);
    if (board.labels.length >= core.LIMITS.labelsPerBoard) throw new HttpError(400, `a board can have ${core.LIMITS.labelsPerBoard} labels.`);
    const name = core.needTitle(body.name, core.LIMITS.labelName, "label");
    const color = core.cleanColor(body.color);
    const id = core.newId();
    data.labels[id] = { id, boardId: board.id, name, color };
    board.labels.push(id);
    board.updatedAt = core.nowIso(now());
    note("label.create", `added the label "${name}" to "${board.title}"`, { boardId: board.id });
    saveSoon();
    return { status: 201, body: { ok: true, labelId: id } };
  });

  route("PATCH", /^\/api\/labels\/([^/]+)$/, async ({ body, params }) => {
    const label = labelOr404(params[0]);
    const board = boardOr404(label.boardId);
    if (body.name !== undefined) {
      const name = core.needTitle(body.name, core.LIMITS.labelName, "label");
      if (name !== label.name) {
        note("label.name", `renamed the label "${label.name}" to "${name}"`, { boardId: board.id });
        label.name = name;
      }
    }
    if (body.color !== undefined) {
      const color = core.cleanColor(body.color);
      if (color !== label.color) {
        label.color = color;
        note("label.color", `changed the colour of the label "${label.name}"`, { boardId: board.id });
      }
    }
    board.updatedAt = core.nowIso(now());
    saveSoon();
    return { status: 200, body: { ok: true } };
  });

  route("POST", /^\/api\/boards\/([^/]+)\/lists$/, async ({ body, params }) => {
    const board = boardOr404(params[0]);
    if (board.lists.length >= core.LIMITS.listsPerBoard) throw new HttpError(400, `a board can have ${core.LIMITS.listsPerBoard} lists.`);
    const title = core.needTitle(body.title, core.LIMITS.listTitle, "list");
    const at = now();
    const id = core.newId();
    data.lists[id] = { id, boardId: board.id, title, cards: [], archived: false, createdAt: core.nowIso(at), updatedAt: core.nowIso(at) };
    board.lists.push(id);
    board.updatedAt = core.nowIso(at);
    note("list.create", `added the list "${title}" to "${board.title}"`, { boardId: board.id, listId: id });
    saveSoon();
    return { status: 201, body: { ok: true, listId: id } };
  });

  route("PATCH", /^\/api\/lists\/([^/]+)$/, async ({ body, params }) => {
    const list = listOr404(params[0]);
    const board = boardOr404(list.boardId);
    if (body.title !== undefined) {
      const title = core.needTitle(body.title, core.LIMITS.listTitle, "list");
      if (title !== list.title) {
        note("list.title", `renamed the list "${list.title}" to "${title}"`, { boardId: board.id, listId: list.id });
        list.title = title;
      }
    }
    if (body.archived !== undefined) {
      const archived = Boolean(body.archived);
      if (archived !== list.archived) {
        list.archived = archived;
        note(archived ? "list.archive" : "list.restore", `${archived ? "archived" : "restored"} the list "${list.title}"`, {
          boardId: board.id,
          listId: list.id,
        });
      }
    }
    list.updatedAt = core.nowIso(now());
    board.updatedAt = list.updatedAt;
    saveSoon();
    return { status: 200, body: { ok: true } };
  });

  route("POST", /^\/api\/boards\/([^/]+)\/lists\/order$/, async ({ body, params }) => {
    const board = boardOr404(params[0]);
    const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === "string") : [];
    if (ids.length !== board.lists.length || new Set(ids).size !== ids.length) throw new HttpError(400, "send every list id once.");
    for (const id of ids) if (!board.lists.includes(id)) throw new HttpError(400, "that list is not in this board.");
    board.lists = ids;
    board.updatedAt = core.nowIso(now());
    note("list.order", `reordered the lists in "${board.title}"`, { boardId: board.id });
    saveSoon();
    return { status: 200, body: { ok: true } };
  });

  route("POST", /^\/api\/lists\/([^/]+)\/cards$/, async ({ body, params }) => {
    const list = listOr404(params[0]);
    const board = boardOr404(list.boardId);
    if (list.cards.length >= core.LIMITS.cardsPerList) throw new HttpError(400, `a list can have ${core.LIMITS.cardsPerList} cards.`);
    const title = core.needTitle(body.title, core.LIMITS.cardTitle, "card");
    const at = now();
    const id = core.newId();
    data.cards[id] = {
      id,
      boardId: board.id,
      listId: list.id,
      title,
      description: core.textValue(body.description, core.LIMITS.cardDescription, { multiline: true }),
      labels: core.cleanLabelIds(body.labels, board),
      checklist: core.cleanChecklist(body.checklist),
      due: body.due ? core.cleanDate(body.due) : "",
      comments: [],
      archived: false,
      createdAt: core.nowIso(at),
      updatedAt: core.nowIso(at),
    };
    list.cards.push(id);
    list.updatedAt = core.nowIso(at);
    board.updatedAt = list.updatedAt;
    note("card.create", `added the card "${title}" to "${list.title}"`, { boardId: board.id, listId: list.id, cardId: id });
    saveSoon();
    return { status: 201, body: { ok: true, cardId: id } };
  });

  route("PATCH", /^\/api\/cards\/([^/]+)$/, async ({ body, params }) => {
    const card = cardOr404(params[0]);
    const board = boardOr404(card.boardId);
    const list = listOr404(card.listId);
    const at = now();
    let changed = false;

    if (body.title !== undefined) {
      const title = core.needTitle(body.title, core.LIMITS.cardTitle, "card");
      if (title !== card.title) {
        note("card.title", `renamed the card "${card.title}" to "${title}"`, { boardId: board.id, listId: list.id, cardId: card.id });
        card.title = title;
        changed = true;
      }
    }
    if (body.description !== undefined) {
      const description = core.textValue(body.description, core.LIMITS.cardDescription, { multiline: true });
      if (description !== card.description) {
        card.description = description;
        note("card.description", `changed the description of "${card.title}"`, { boardId: board.id, listId: list.id, cardId: card.id });
        changed = true;
      }
    }
    if (body.due !== undefined) {
      const due = core.cleanDate(body.due);
      if (due !== card.due) {
        card.due = due;
        note("card.due", due ? `set the due date of "${card.title}" to ${due}` : `removed the due date of "${card.title}"`, {
          boardId: board.id,
          listId: list.id,
          cardId: card.id,
        });
        changed = true;
      }
    }
    if (body.labels !== undefined) {
      const labels = core.cleanLabelIds(body.labels, board);
      if (labels.join() !== card.labels.join()) {
        card.labels = labels;
        note("card.labels", `changed the labels on "${card.title}"`, { boardId: board.id, listId: list.id, cardId: card.id });
        changed = true;
      }
    }
    if (body.checklist !== undefined) {
      const checklist = core.cleanChecklist(body.checklist);
      const before = JSON.stringify(card.checklist.map((item) => [item.text, item.done]));
      const after = JSON.stringify(checklist.map((item) => [item.text, item.done]));
      if (before !== after) {
        card.checklist = checklist;
        note("card.checklist", `changed the checklist on "${card.title}"`, { boardId: board.id, listId: list.id, cardId: card.id });
        changed = true;
      }
    }
    if (body.archived !== undefined) {
      const archived = Boolean(body.archived);
      if (archived !== card.archived) {
        card.archived = archived;
        note(archived ? "card.archive" : "card.restore", `${archived ? "archived" : "restored"} the card "${card.title}"`, {
          boardId: board.id,
          listId: list.id,
          cardId: card.id,
        });
        changed = true;
      }
    }
    if (changed) {
      card.updatedAt = core.nowIso(at);
      list.updatedAt = card.updatedAt;
      board.updatedAt = list.updatedAt;
      saveSoon();
    }
    return { status: 200, body: { ok: true, changed } };
  });

  route("POST", /^\/api\/cards\/([^/]+)\/move$/, async ({ body, params }) => {
    const card = cardOr404(params[0]);
    const board = boardOr404(card.boardId);
    const target = listOr404(typeof body.listId === "string" ? body.listId : "");
    if (target.boardId !== board.id) throw new HttpError(400, "that list is in another board.");
    const index = Number.isInteger(body.index) ? body.index : target.cards.length;
    const from = listOr404(card.listId);
    from.cards = from.cards.filter((id) => id !== card.id);
    const at = Math.max(0, Math.min(index, target.cards.length));
    target.cards.splice(at, 0, card.id);
    const moved = card.listId !== target.id || from !== target;
    card.listId = target.id;
    card.updatedAt = core.nowIso(now());
    target.updatedAt = card.updatedAt;
    board.updatedAt = card.updatedAt;
    if (moved) {
      note("card.move", `moved the card "${card.title}" to "${target.title}"`, { boardId: board.id, listId: target.id, cardId: card.id });
    }
    saveSoon();
    return { status: 200, body: { ok: true, listId: target.id, index: at } };
  });

  route("POST", /^\/api\/cards\/([^/]+)\/comments$/, async ({ body, params }) => {
    const card = cardOr404(params[0]);
    const board = boardOr404(card.boardId);
    if (card.comments.length >= core.LIMITS.commentsPerCard) throw new HttpError(400, `a card can have ${core.LIMITS.commentsPerCard} comments.`);
    const text = core.textValue(body.text, core.LIMITS.comment, { multiline: true });
    if (!text) throw new HttpError(400, "write a comment first.");
    const comment = { id: core.newId(), text, time: core.nowIso(now()) };
    card.comments.push(comment);
    card.updatedAt = comment.time;
    board.updatedAt = comment.time;
    note("card.comment", `commented on "${card.title}"`, { boardId: board.id, listId: card.listId, cardId: card.id });
    saveSoon();
    return { status: 201, body: { ok: true, comment } };
  });

  /* ---------- server ---------- */

  function match(method, pathname) {
    for (const entry of handlers) {
      if (entry.method !== method) continue;
      if (typeof entry.pattern === "string") {
        if (entry.pattern === pathname) return { entry, params: [] };
        continue;
      }
      const result = entry.pattern.exec(pathname);
      if (result) return { entry, params: result.slice(1) };
    }
    return null;
  }

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      send(res, 400, { error: "bad request" });
      return;
    }
    const pathname = url.pathname;

    if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST" && req.method !== "PATCH") {
      send(res, 405, { error: "method not allowed" });
      return;
    }

    if (pathname.startsWith("/api/") || pathname === "/health") {
      try {
        if (!hostAllowedHeader(req)) throw new HttpError(421, "wrong host");
        const origin = String(headerValue(req, "origin") || "").trim().toLowerCase();
        if (origin && !ORIGINS.has(origin)) throw new HttpError(403, "wrong origin");
        const hit = match(req.method, pathname);
        if (!hit) throw new HttpError(404, "not found");
        const session = sessionFor(req);

        if (!hit.entry.open) {
          const limit = req.method === "GET" ? apiLimit.check(clientKey(req)) : writeLimit.check(clientKey(req));
          if (!limit.ok) {
            send(res, 429, { error: "too many requests. slow down." }, { "Retry-After": String(limit.retryAfter) });
            return;
          }
          if (!session) throw new HttpError(401, "sign in first.");
        }
        if (hit.entry.login) {
          const limit = loginLimit.check(clientKey(req));
          if (!limit.ok) {
            log("login rate limited");
            send(res, 429, { error: "too many attempts. try again shortly." }, { "Retry-After": String(limit.retryAfter) });
            return;
          }
        }

        let body = {};
        if (req.method === "POST" || req.method === "PATCH") {
          const limit = pathname === "/api/import" ? IMPORT_MAX : BODY_MAX;
          body = await readBody(req, limit);
        }
        if (!hit.entry.open && req.method !== "GET") {
          const token = String(headerValue(req, "x-csrf") || "");
          if (!session || !sameText(token, session.csrf)) throw new HttpError(403, "the security token is missing or stale. reload the page.");
        }
        const answer = await hit.entry.handler({ req, res, url, body, params: hit.params, session });
        send(res, answer.status, answer.body, answer.headers);
      } catch (error) {
        const known = error instanceof HttpError || (error && error.name === "InputError");
        const status = error instanceof HttpError ? error.status : known ? 400 : 500;
        if (!known) log(`error ${req.method} ${pathname}: ${error && error.message}`);
        const headers = error && error.retryAfter ? { "Retry-After": String(error.retryAfter) } : {};
        send(res, status, { error: known ? error.message : "the server could not do that." }, headers);
      }
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      send(res, 405, { error: "method not allowed" });
      return;
    }
    if (!hostAllowedHeader(req)) {
      send(res, 421, { error: "wrong host" });
      return;
    }
    const entry = STATIC.get(pathname);
    if (!entry) {
      send(res, 404, { error: "not found" });
      return;
    }
    sendFile(res, join(ROOT, entry[0]), entry[1]);
    log(`GET ${pathname} 200`);
  });

  return {
    server,
    store: {
      get data() {
        return data;
      },
      saveNow,
    },
    close() {
      saveNow();
      if (timer) clearTimeout(timer);
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

export function hostAllowedHeader(req) {
  const host = String(headerValue(req, "host") || "").trim().toLowerCase();
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  return ["notes.marko.win", "localhost", "127.0.0.1", "::1", "[::1]"].includes(name);
}
