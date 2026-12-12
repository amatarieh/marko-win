// Tests for Slate. Each test starts its own app on port 0 with a fresh data
// folder, then speaks HTTP to it the way the tunnel does: a Host header, a
// signed cookie and a CSRF token. No test touches the network.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApp } from "../notes/app.mjs";
import { hashPassword } from "../notes/core.mjs";

const PASSWORD = "test-password-1";
const LOGIN = hashPassword(PASSWORD);
const SECRET = "s".repeat(48);
const HOST = "notes.marko.win";

// Test addresses are built from parts, so the tree holds no literal address.
const ipFor = (a, b, c, d) => [a, b, c, d].join(".");
const CLIENT_A = ipFor(198, 51, 100, 10);

async function withApp(run) {
  const dir = mkdtempSync(join(tmpdir(), "slate-"));
  const app = createApp({ dataDir: dir, login: LOGIN, secret: SECRET });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const port = app.server.address().port;
  try {
    await run({ app, dir, port });
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function call(port, path, options = {}) {
  const method = options.method || "GET";
  const payload = options.body === undefined ? null : JSON.stringify(options.body);
  const headers = {
    host: options.host || HOST,
    ...(payload !== null
      ? {
          "content-type": options.contentType || "application/json",
          "content-length": Buffer.byteLength(payload),
          "x-csrf": options.csrf || "",
        }
      : {}),
    ...(options.cookie ? { cookie: options.cookie } : {}),
    ...(options.origin ? { origin: options.origin } : {}),
    ...(options.headers || {}),
  };
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function signIn(port, ip = CLIENT_A) {
  const answer = await call(port, "/api/login", {
    method: "POST",
    body: { username: "marko", password: PASSWORD },
    headers: { "cf-connecting-ip": ip },
  });
  assert.equal(answer.status, 200, answer.text);
  const cookie = String(answer.headers["set-cookie"][0]).split(";")[0];
  const state = await call(port, "/api/state", { cookie });
  assert.equal(state.status, 200, state.text);
  return { cookie, csrf: state.json.csrf, state };
}

async function board(port, auth, title = "work") {
  const answer = await call(port, "/api/boards", { method: "POST", cookie: auth.cookie, csrf: auth.csrf, body: { title } });
  assert.equal(answer.status, 201, answer.text);
  return answer.json.boardId;
}

async function list(port, auth, boardId, title) {
  const answer = await call(port, `/api/boards/${boardId}/lists`, { method: "POST", cookie: auth.cookie, csrf: auth.csrf, body: { title } });
  assert.equal(answer.status, 201, answer.text);
  return answer.json.listId;
}

async function card(port, auth, listId, title, extra = {}) {
  const answer = await call(port, `/api/lists/${listId}/cards`, {
    method: "POST",
    cookie: auth.cookie,
    csrf: auth.csrf,
    body: { title, ...extra },
  });
  assert.equal(answer.status, 201, answer.text);
  return answer.json.cardId;
}

async function state(port, auth) {
  const answer = await call(port, "/api/state", { cookie: auth.cookie });
  assert.equal(answer.status, 200, answer.text);
  return answer.json;
}

/* ---------- login and session ---------- */

test("health answers without a session", async () => {
  await withApp(async ({ port }) => {
    const answer = await call(port, "/health");
    assert.equal(answer.status, 200);
    assert.equal(answer.json.ok, true);
    assert.equal(answer.json.service, "notes");
  });
});

test("state needs a session and login sets a sealed cookie", async () => {
  await withApp(async ({ port }) => {
    const anonymous = await call(port, "/api/state");
    assert.equal(anonymous.status, 401);

    const wrong = await call(port, "/api/login", { method: "POST", body: { username: "marko", password: "wrong-password" } });
    assert.equal(wrong.status, 401);

    const wrongName = await call(port, "/api/login", { method: "POST", body: { username: "someone", password: PASSWORD } });
    assert.equal(wrongName.status, 401);
    assert.equal(wrongName.json.error, wrong.json.error, "the answer must not say which field was wrong");

    const ok = await call(port, "/api/login", { method: "POST", body: { username: "marko", password: PASSWORD } });
    assert.equal(ok.status, 200);
    const raw = String(ok.headers["set-cookie"][0]);
    assert.match(raw, /HttpOnly/);
    assert.match(raw, /Secure/);
    assert.match(raw, /SameSite=Strict/);
    assert.match(raw, /Max-Age=\d+/);
    assert.equal(ok.json.user, "marko");
    assert.ok(ok.json.csrf.length >= 20);
  });
});

test("a second sign in revokes the first cookie and sign out kills the session", async () => {
  await withApp(async ({ port }) => {
    const first = await signIn(port, ipFor(198, 51, 100, 11));
    const second = await signIn(port, ipFor(198, 51, 100, 12));

    const stale = await call(port, "/api/state", { cookie: first.cookie });
    assert.equal(stale.status, 401, "the first session must be gone");

    const logout = await call(port, "/api/logout", { method: "POST", cookie: second.cookie, csrf: second.csrf, body: {} });
    assert.equal(logout.status, 200);
    const after = await call(port, "/api/state", { cookie: second.cookie });
    assert.equal(after.status, 401, "the server side session must be gone");
    assert.match(String(logout.headers["set-cookie"][0]), /Max-Age=0/);
  });
});

test("a tampered cookie is refused", async () => {
  await withApp(async ({ port }) => {
    const auth = await signIn(port);
    const tampered = `${auth.cookie.slice(0, -3)}xyz`;
    const answer = await call(port, "/api/state", { cookie: tampered });
    assert.equal(answer.status, 401);
  });
});

test("five failures lock the account, even for the right password from a new address", async () => {
  await withApp(async ({ port }) => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const answer = await call(port, "/api/login", {
        method: "POST",
        body: { username: "marko", password: `wrong-${attempt}` },
        headers: { "cf-connecting-ip": ipFor(203, 0, 113, attempt + 1) },
      });
      assert.ok([401, 429].includes(answer.status), `attempt ${attempt + 1}: ${answer.status}`);
    }
    const locked = await call(port, "/api/login", {
      method: "POST",
      body: { username: "marko", password: PASSWORD },
      headers: { "cf-connecting-ip": ipFor(203, 0, 113, 99) },
    });
    assert.equal(locked.status, 429, "the account lock must hold for a new address");
    assert.match(locked.json.error, /locked|too many/i);
    assert.ok(Number(locked.headers["retry-after"]) > 0);
  });
});

test("the same address is rate limited on login", async () => {
  await withApp(async ({ port }) => {
    const ip = ipFor(203, 0, 114, 5);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await call(port, "/api/login", { method: "POST", body: { username: "marko", password: "no" }, headers: { "cf-connecting-ip": ip } });
    }
    const answer = await call(port, "/api/login", {
      method: "POST",
      body: { username: "marko", password: PASSWORD },
      headers: { "cf-connecting-ip": ip },
    });
    assert.equal(answer.status, 429);
    assert.ok(Number(answer.headers["retry-after"]) > 0);
  });
});

/* ---------- request checks ---------- */

test("a wrong host, a wrong origin, a bad body and a wrong content type are refused", async () => {
  await withApp(async ({ port }) => {
    const auth = await signIn(port);

    const wrongHost = await call(port, "/api/state", { cookie: auth.cookie, host: "evil.example" });
    assert.equal(wrongHost.status, 421);

    const wrongOrigin = await call(port, "/api/boards", {
      method: "POST",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { title: "x" },
      origin: "https://evil.example",
    });
    assert.equal(wrongOrigin.status, 403);

    const wrongType = await call(port, "/api/boards", {
      method: "POST",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { title: "x" },
      contentType: "text/plain",
    });
    assert.equal(wrongType.status, 415);

    const tooBig = await call(port, "/api/boards", {
      method: "POST",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { title: "x".repeat(70 * 1024) },
    });
    assert.equal(tooBig.status, 413);

    const longTitle = await call(port, "/api/boards", {
      method: "POST",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { title: "y".repeat(300) },
    });
    assert.equal(longTitle.status, 400);
    assert.match(longTitle.json.error, /80 characters/);
  });
});

test("every write needs the session and the CSRF token", async () => {
  await withApp(async ({ port }) => {
    const auth = await signIn(port);

    const noSession = await call(port, "/api/boards", { method: "POST", body: { title: "x" }, csrf: auth.csrf });
    assert.equal(noSession.status, 401);

    const noToken = await call(port, "/api/boards", { method: "POST", cookie: auth.cookie, body: { title: "x" } });
    assert.equal(noToken.status, 403);

    const wrongToken = await call(port, "/api/boards", {
      method: "POST",
      cookie: auth.cookie,
      csrf: "not-the-token",
      body: { title: "x" },
    });
    assert.equal(wrongToken.status, 403);

    const ok = await call(port, "/api/boards", { method: "POST", cookie: auth.cookie, csrf: auth.csrf, body: { title: "x" } });
    assert.equal(ok.status, 201);
  });
});

/* ---------- lists and cards ---------- */

test("lists and cards keep the order the server was given", async () => {
  await withApp(async ({ port }) => {
    const auth = await signIn(port);
    const boardId = await board(port, auth);
    const todo = await list(port, auth, boardId, "todo");
    const doing = await list(port, auth, boardId, "doing");
    const done = await list(port, auth, boardId, "done");

    const one = await card(port, auth, todo, "one");
    const two = await card(port, auth, todo, "two");
    const three = await card(port, auth, todo, "three");
    const four = await card(port, auth, doing, "four");

    let data = await state(port, auth);
    assert.deepEqual(data.data.boards[boardId].lists, [todo, doing, done]);
    assert.deepEqual(data.data.lists[todo].cards, [one, two, three]);
    assert.deepEqual(data.data.lists[doing].cards, [four]);

    const reorder = await call(port, `/api/boards/${boardId}/lists/order`, {
      method: "POST",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { ids: [done, todo, doing] },
    });
    assert.equal(reorder.status, 200);

    const move = await call(port, `/api/cards/${three}/move`, {
      method: "POST",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { listId: doing, index: 0 },
    });
    assert.equal(move.status, 200);

    const within = await call(port, `/api/cards/${one}/move`, {
      method: "POST",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { listId: todo, index: 2 },
    });
    assert.equal(within.status, 200);

    data = await state(port, auth);
    assert.deepEqual(data.data.boards[boardId].lists, [done, todo, doing]);
    assert.deepEqual(data.data.lists[todo].cards, [two, one]);
    assert.deepEqual(data.data.lists[doing].cards, [three, four]);
    assert.equal(data.data.cards[one].listId, todo);

    const movedAgain = await call(port, `/api/cards/${one}/move`, {
      method: "POST",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { listId: todo, index: 0 },
    });
    assert.equal(movedAgain.status, 200);
    data = await state(port, auth);
    assert.deepEqual(data.data.lists[todo].cards, [one, two]);
    assert.deepEqual(data.data.lists[doing].cards, [three, four]);
    assert.equal(data.data.boards[boardId].lists.length, 3);
    assert.equal(data.data.lists[done].cards.length, 0);
  });
});

test("the drag order survives a restart of the app", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slate-restart-"));
  const first = createApp({ dataDir: dir, login: LOGIN, secret: SECRET });
  await new Promise((resolve) => first.server.listen(0, "127.0.0.1", resolve));
  const portA = first.server.address().port;
  const auth = await signIn(portA);
  const boardId = await board(portA, auth, "kept");
  const todo = await list(portA, auth, boardId, "todo");
  const doing = await list(portA, auth, boardId, "doing");
  const one = await card(portA, auth, todo, "one");
  const two = await card(portA, auth, todo, "two");
  await call(portA, `/api/cards/${two}/move`, { method: "POST", cookie: auth.cookie, csrf: auth.csrf, body: { listId: doing, index: 0 } });
  await first.close();

  const second = createApp({ dataDir: dir, login: LOGIN, secret: SECRET });
  await new Promise((resolve) => second.server.listen(0, "127.0.0.1", resolve));
  const portB = second.server.address().port;
  try {
    const fresh = await signIn(portB, ipFor(198, 51, 100, 20));
    const data = await state(portB, fresh);
    assert.deepEqual(data.data.lists[todo].cards, [one]);
    assert.deepEqual(data.data.lists[doing].cards, [two]);
    assert.equal(data.data.cards[two].listId, doing);
  } finally {
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- search ---------- */

test("search reads titles, descriptions, labels and comments", async () => {
  await withApp(async ({ port }) => {
    const auth = await signIn(port);
    const boardId = await board(port, auth, "writing");
    const draft = await list(port, auth, boardId, "draft");

    const label = await call(port, `/api/boards/${boardId}/labels`, {
      method: "POST",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { name: "urgent", color: "red" },
    });
    assert.equal(label.status, 201);

    const alpha = await card(port, auth, draft, "Plan the week", { description: "collect the numbers first", labels: [label.json.labelId] });
    const beta = await card(port, auth, draft, "Read the letter");
    await call(port, `/api/cards/${beta}/comments`, {
      method: "POST",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { text: "ask about the deposit" },
    });

    const byTitle = await call(port, "/api/search?q=plan", { cookie: auth.cookie });
    assert.equal(byTitle.status, 200);
    assert.deepEqual(byTitle.json.rows.map((row) => row.cardId), [alpha]);

    const byBody = await call(port, "/api/search?q=numbers", { cookie: auth.cookie });
    assert.deepEqual(byBody.json.rows.map((row) => row.cardId), [alpha]);

    const byLabel = await call(port, "/api/search?q=urgent", { cookie: auth.cookie });
    assert.deepEqual(byLabel.json.rows.map((row) => row.cardId), [alpha]);

    const byComment = await call(port, "/api/search?q=deposit", { cookie: auth.cookie });
    assert.deepEqual(byComment.json.rows.map((row) => row.cardId), [beta]);

    const nothing = await call(port, "/api/search?q=zebra", { cookie: auth.cookie });
    assert.deepEqual(nothing.json.rows, []);
  });
});

/* ---------- archive and restore ---------- */

test("a card and a list archive and restore without losing a card", async () => {
  await withApp(async ({ port }) => {
    const auth = await signIn(port);
    const boardId = await board(port, auth);
    const old = await list(port, auth, boardId, "old");
    const keep = await list(port, auth, boardId, "keep");
    const archived = await card(port, auth, old, "hidden task");
    const visible = await card(port, auth, keep, "open task");

    const hide = await call(port, `/api/cards/${archived}`, {
      method: "PATCH",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { archived: true },
    });
    assert.equal(hide.status, 200);

    let search = await call(port, "/api/search?q=hidden", { cookie: auth.cookie });
    assert.deepEqual(search.json.rows, [], "an archived card is out of the default search");
    search = await call(port, "/api/search?q=hidden&archived=1", { cookie: auth.cookie });
    assert.deepEqual(search.json.rows.map((row) => row.cardId), [archived]);

    const filter = await call(port, `/api/filter?board=${boardId}&view=archived`, { cookie: auth.cookie });
    assert.deepEqual(filter.json.rows.map((row) => row.cardId), [archived]);

    const restore = await call(port, `/api/cards/${archived}`, {
      method: "PATCH",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { archived: false },
    });
    assert.equal(restore.status, 200);

    const hideList = await call(port, `/api/lists/${old}`, {
      method: "PATCH",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { archived: true },
    });
    assert.equal(hideList.status, 200);
    let data = await state(port, auth);
    assert.equal(data.data.lists[old].archived, true);
    assert.deepEqual(data.data.lists[old].cards, [archived], "archiving a list keeps its cards");
    assert.equal(data.data.boards[boardId].lists.length, 2);

    const back = await call(port, `/api/lists/${old}`, { method: "PATCH", cookie: auth.cookie, csrf: auth.csrf, body: { archived: false } });
    assert.equal(back.status, 200);
    data = await state(port, auth);
    assert.equal(data.data.lists[old].archived, false);
    assert.deepEqual(data.data.lists[old].cards, [archived]);
    assert.ok(data.data.cards[visible]);
  });
});

/* ---------- export and import ---------- */

test("a board exports to JSON and imports as a separate board", async () => {
  await withApp(async ({ port }) => {
    const auth = await signIn(port);
    const boardId = await board(port, auth, "travel");
    const pack = await list(port, auth, boardId, "pack");
    const book = await list(port, auth, boardId, "book");
    const label = await call(port, `/api/boards/${boardId}/labels`, {
      method: "POST",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { name: "later", color: "violet" },
    });
    const passport = await card(port, auth, pack, "passport", {
      description: "in the desk drawer",
      labels: [label.json.labelId],
      due: "2027-01-15",
      checklist: [{ text: "check expiry", done: false }],
    });
    const tickets = await card(port, auth, book, "tickets", { checklist: [{ text: "print", done: true }] });
    await call(port, `/api/cards/${passport}/comments`, {
      method: "POST",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { text: "renew it first" },
    });

    const exported = await call(port, `/api/export?board=${boardId}`, { cookie: auth.cookie });
    assert.equal(exported.status, 200);
    assert.equal(exported.json.app, "slate");
    assert.equal(exported.json.board.title, "travel");
    assert.equal(exported.json.board.lists.length, 2);
    const first = exported.json.board.lists.find((entry) => entry.title === "pack");
    assert.equal(first.cards[0].title, "passport");
    assert.deepEqual(first.cards[0].labels, ["later"]);
    assert.equal(first.cards[0].due, "2027-01-15");
    assert.equal(first.cards[0].checklist.length, 1);
    assert.equal(first.cards[0].comments[0].text, "renew it first");
    assert.ok(first.cards[0].id);
    assert.ok(first.cards[0].createdAt);

    const imported = await call(port, "/api/import", { method: "POST", cookie: auth.cookie, csrf: auth.csrf, body: exported.json });
    assert.equal(imported.status, 201, imported.text);
    const copyId = imported.json.boardId;
    assert.notEqual(copyId, boardId);

    const data = await state(port, auth);
    const copy = data.data.boards[copyId];
    assert.equal(copy.title, "travel");
    assert.equal(copy.lists.length, 2);
    const packList = data.data.boards[copyId].lists.map((id) => data.data.lists[id]).find((entry) => entry.title === "pack");
    const cards = packList.cards.map((id) => data.data.cards[id]);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].title, "passport");
    assert.equal(cards[0].due, "2027-01-15");
    assert.equal(cards[0].comments[0].text, "renew it first");
    assert.notEqual(cards[0].id, passport, "an import must get fresh ids");
    assert.equal(cards[0].labels.length, 1);
    assert.equal(data.data.labels[cards[0].labels[0]].name, "later");

    const original = data.data.boards[boardId];
    assert.equal(original.lists.length, 2);
    const originalPack = original.lists.map((id) => data.data.lists[id]).find((entry) => entry.title === "pack");
    const originalCards = originalPack.cards.map((id) => data.data.cards[id]);
    assert.equal(originalCards.length, 1);
    assert.ok(data.data.cards[tickets]);
    assert.ok(data.data.cards[passport]);
  });
});

/* ---------- filters, activity, persistence ---------- */

test("the filter view finds overdue, due soon and checklist cards", async () => {
  await withApp(async ({ port }) => {
    const auth = await signIn(port);
    const boardId = await board(port, auth);
    const work = await list(port, auth, boardId, "work");
    const past = await card(port, auth, work, "late", { due: "2020-01-01" });
    const soon = await card(port, auth, work, "soon", { due: "2099-12-31" });
    const check = await card(port, auth, work, "checked", { checklist: [{ text: "one", done: false }] });

    const overdue = await call(port, `/api/filter?board=${boardId}&view=overdue`, { cookie: auth.cookie });
    assert.deepEqual(overdue.json.rows.map((row) => row.cardId), [past]);
    assert.equal(overdue.json.rows[0].due, "2020-01-01");

    const checklist = await call(port, `/api/filter?board=${boardId}&view=has-checklist`, { cookie: auth.cookie });
    assert.deepEqual(checklist.json.rows.map((row) => row.cardId), [check]);
    assert.equal(checklist.json.rows[0].checklistTotal, 1);
    assert.equal(checklist.json.rows[0].checklistDone, 0);

    const data = await state(port, auth);
    assert.ok(data.data.cards[soon]);
    const dueToday = await call(port, `/api/filter?board=${boardId}&view=due-soon`, { cookie: auth.cookie });
    assert.deepEqual(dueToday.json.rows, []);
  });
});

test("every change leaves an activity entry, per board and per account", async () => {
  await withApp(async ({ port }) => {
    const auth = await signIn(port);
    const boardId = await board(port, auth, "log");
    const work = await list(port, auth, boardId, "work");
    const task = await card(port, auth, work, "one");
    await call(port, `/api/cards/${task}`, {
      method: "PATCH",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { title: "one, renamed", due: "2027-03-01" },
    });
    await call(port, `/api/cards/${task}/comments`, {
      method: "POST",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { text: "a note" },
    });

    const data = await state(port, auth);
    const kinds = data.data.activity.map((item) => item.kind);
    for (const kind of ["board.create", "list.create", "card.create", "card.title", "card.due", "card.comment"]) {
      assert.ok(kinds.includes(kind), `missing ${kind}`);
    }
    assert.ok(data.data.activity.every((item) => item.text.length > 0));

    const scoped = await call(port, `/api/activity?board=${boardId}`, { cookie: auth.cookie });
    assert.ok(scoped.json.rows.length >= 6);
    assert.ok(scoped.json.rows.every((row) => row.boardId === boardId));
  });
});

test("user text is stored and returned as text, not markup", async () => {
  await withApp(async ({ port }) => {
    const auth = await signIn(port);
    const boardId = await board(port, auth, "<img src=x onerror=alert(1)>");
    const work = await list(port, auth, boardId, "line\nbreak");
    const task = await card(port, auth, work, "<script>alert(1)</script>");
    const data = await state(port, auth);
    assert.equal(data.data.boards[boardId].title, "<img src=x onerror=alert(1)>");
    assert.equal(data.data.lists[work].title, "line break");
    assert.equal(data.data.cards[task].title, "<script>alert(1)</script>");
    const page = await call(port, "/");
    assert.equal(page.status, 200);
    assert.match(String(page.headers["content-security-policy"]), /script-src 'self'/);
    assert.match(String(page.headers["x-content-type-options"]), /nosniff/);
    assert.match(String(page.headers["content-security-policy"]), /frame-ancestors 'none'/);
  });
});

test("a board that does not exist is a 404, and a foreign list cannot be used", async () => {
  await withApp(async ({ port }) => {
    const auth = await signIn(port);
    const one = await board(port, auth, "one");
    const other = await board(port, auth, "two");
    const otherList = await list(port, auth, other, "elsewhere");
    const cardId = await card(port, auth, otherList, "somewhere");

    const missing = await call(port, `/api/boards/does-not-exist/lists`, {
      method: "POST",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { title: "x" },
    });
    assert.equal(missing.status, 404);

    const work = await list(port, auth, one, "work");
    const cross = await call(port, `/api/cards/${cardId}/move`, {
      method: "POST",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { listId: work, index: 0 },
    });
    assert.equal(cross.status, 400, "a card cannot cross into another board");

    const bogusLabel = await call(port, `/api/cards/${cardId}`, {
      method: "PATCH",
      cookie: auth.cookie,
      csrf: auth.csrf,
      body: { labels: ["nope"] },
    });
    assert.equal(bogusLabel.status, 200, "an unknown label id is dropped, not trusted");
    const data = await state(port, auth);
    assert.deepEqual(data.data.cards[cardId].labels, []);
  });
});

test("the page shell and its files are served with a strict policy", async () => {
  await withApp(async ({ port }) => {
    const page = await call(port, "/");
    assert.equal(page.status, 200);
    assert.match(page.headers["content-type"], /text\/html/);
    assert.match(page.text, /<script src="\/app\.js(\?v=[^"]+)?" defer><\/script>/);
    assert.equal(/<script(?![^>]*src=)/.test(page.text), false, "no inline script");

    const js = await call(port, "/app.js");
    assert.equal(js.status, 200);
    assert.match(js.headers["content-type"], /javascript/);

    const css = await call(port, "/notes.css");
    assert.equal(css.status, 200);

    const missing = await call(port, "/nope.js");
    assert.equal(missing.status, 404);
  });
});
