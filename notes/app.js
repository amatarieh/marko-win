// Slate on notes.marko.win. One page, no framework, no inline script. Every
// value from the server is set as text or as an input value, never as markup.

"use strict";

const els = {
  app: document.getElementById("app"),
  login: document.getElementById("login"),
  loginForm: document.getElementById("login-form"),
  loginError: document.getElementById("login-error"),
  loginButton: document.getElementById("login-button"),
  nav: document.getElementById("nav"),
  actions: document.getElementById("actions"),
  search: document.getElementById("search"),
  searchForm: document.getElementById("search-form"),
  signOut: document.getElementById("sign-out"),
  status: document.getElementById("status"),
  footNow: document.getElementById("foot-now"),
  toast: document.getElementById("toast"),
  toastText: document.getElementById("toast-text"),
  toastUndo: document.getElementById("toast-undo"),
  toastClose: document.getElementById("toast-close"),
  sheet: document.getElementById("sheet"),
  sheetBody: document.getElementById("sheet-body"),
  sheetCrumb: document.getElementById("sheet-crumb"),
  sheetClose: document.getElementById("sheet-close"),
  backdrop: document.getElementById("sheet-backdrop"),
  importFile: document.getElementById("import-file"),
};

let state = null;
let openCardId = null;
const filters = new Map();
const saveTimers = new Map();
let undoAction = null;
let toastTimer = null;
let drag = null;
let lastDragEnd = 0;

/* ---------- helpers ---------- */

function h(tag, attrs, ...kids) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "value") node.value = value;
    else if (key === "checked") node.checked = Boolean(value);
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const kid of kids.flat(2)) {
    if (kid === null || kid === undefined || kid === false) continue;
    node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

function clear(node) {
  node.replaceChildren();
  return node;
}

function todayText() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function dateLabel(text) {
  if (!text) return "";
  const date = new Date(`${text}T00:00:00`);
  if (Number.isNaN(date.getTime())) return text;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function dueInfo(due) {
  if (!due) return { state: "none", text: "" };
  const days = Math.round((new Date(`${due}T00:00:00`) - new Date(`${todayText()}T00:00:00`)) / 86400000);
  if (days < 0) return { state: "overdue", text: days === -1 ? "1 day late" : `${-days} days late` };
  if (days === 0) return { state: "today", text: "today" };
  if (days === 1) return { state: "soon", text: "tomorrow" };
  if (days <= 3) return { state: "soon", text: `in ${days} days` };
  return { state: "later", text: dateLabel(due) };
}

function timeAgo(iso) {
  const at = new Date(iso).getTime();
  if (!Number.isFinite(at)) return "";
  const seconds = Math.round((Date.now() - at) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 8) return `${days} d ago`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function setStatus(text, bad = false) {
  els.status.textContent = text;
  els.status.classList.toggle("bad", bad);
}

function slug(text) {
  return String(text || "board").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "board";
}

/* ---------- api ---------- */

class HttpFailure extends Error {}

async function api(path, options = {}) {
  const method = options.method || "GET";
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  const headers = {};
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    headers["x-csrf"] = state ? state.csrf : "";
  }
  const response = await fetch(path, { method, headers, body, credentials: "same-origin" });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    if (response.status === 401 && path !== "/api/login") {
      state = null;
      showLogin("the session ended. sign in again.");
    }
    throw new HttpFailure((payload && payload.error) || `request failed (${response.status}).`);
  }
  return payload || {};
}

async function refresh() {
  state = await api("/api/state");
  render();
  if (openCardId) renderSheet();
}

function queueSave(key, run) {
  setStatus("saving…");
  clearTimeout(saveTimers.get(key));
  saveTimers.set(
    key,
    setTimeout(async () => {
      saveTimers.delete(key);
      try {
        await run();
        setStatus("saved");
      } catch (error) {
        setStatus(error.message, true);
      }
    }, 400)
  );
}

async function mutate(path, body, method = "POST") {
  const answer = await api(path, { method, body });
  await refresh();
  return answer;
}

/* ---------- undo ---------- */

function offerUndo(label, run) {
  undoAction = { label, run };
  els.toastText.textContent = label;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 9000);
}

function hideToast() {
  els.toast.hidden = true;
  undoAction = null;
}

async function runUndo() {
  if (!undoAction) return;
  const action = undoAction;
  hideToast();
  try {
    await action.run();
    setStatus("undone");
  } catch (error) {
    setStatus(error.message, true);
  }
}

/* ---------- session ---------- */

function showLogin(message = "") {
  closeSheet();
  els.login.hidden = false;
  els.app.hidden = true;
  els.nav.hidden = true;
  els.actions.hidden = true;
  els.loginError.textContent = message;
  els.loginError.hidden = !message;
  const name = els.loginForm.elements.username;
  if (name) setTimeout(() => name.focus(), 40);
}

function showApp() {
  els.login.hidden = true;
  els.app.hidden = false;
  els.nav.hidden = false;
  els.actions.hidden = false;
}

async function signIn(event) {
  event.preventDefault();
  const form = new FormData(els.loginForm);
  const username = String(form.get("username") || "");
  const password = String(form.get("password") || "");
  els.loginButton.disabled = true;
  els.loginError.hidden = true;
  try {
    await api("/api/login", { method: "POST", body: { username, password } });
    els.loginForm.reset();
    state = await api("/api/state");
    showApp();
    render();
    setStatus("signed in");
  } catch (error) {
    els.loginError.textContent = error.message;
    els.loginError.hidden = false;
  } finally {
    els.loginButton.disabled = false;
  }
}

async function signOut() {
  try {
    await api("/api/logout", { method: "POST", body: {} });
  } catch {
    // The session is gone either way.
  }
  state = null;
  setStatus("");
  showLogin("");
}

/* ---------- render ---------- */

function route() {
  const hash = location.hash.replace(/^#/, "");
  if (!hash || hash === "/") return { name: "home" };
  if (hash === "/activity") return { name: "activity" };
  if (hash.startsWith("/b/")) return { name: "board", id: decodeURIComponent(hash.slice(3)) };
  if (hash.startsWith("/s/")) return { name: "search", query: decodeURIComponent(hash.slice(3)) };
  return { name: "home" };
}

function render() {
  if (!state) return;
  const view = route();
  els.nav.querySelectorAll("a").forEach((link) => {
    const href = link.getAttribute("href");
    const active = href === "#/" ? view.name === "home" : view.name === "activity";
    link.classList.toggle("active", active);
  });
  els.search.value = view.name === "search" ? view.query : els.search.value;
  clear(els.app);
  if (view.name === "board") els.app.append(boardView(view.id));
  else if (view.name === "activity") els.app.append(activityView());
  else if (view.name === "search") els.app.append(searchView(view.query));
  else els.app.append(homeView());
  document.title = view.name === "board" && state.data.boards[view.id] ? `${state.data.boards[view.id].title} · slate` : "slate";
}

/* ---------- home ---------- */

function pill(text, kind = "") {
  return h("span", { class: `pill ${kind}`.trim(), text });
}

function cardLink(row, showList = true) {
  const info = dueInfo(row.due);
  return h(
    "li",
    { class: "row card-row" },
    h(
      "a",
      { class: "row-main", href: `#/b/${encodeURIComponent(row.boardId)}`, "data-open-card": row.cardId },
      h("span", { class: "row-title", text: row.title }),
      h(
        "span",
        { class: "row-sub" },
        showList ? `${row.boardTitle} › ${row.listTitle}` : row.listTitle,
        ...row.labels.map((label) => h("span", { class: `label-dot ${label.color}`, title: label.name }))
      )
    ),
    info.text ? pill(info.text, info.state === "overdue" ? "down" : info.state === "soon" || info.state === "today" ? "warn" : "") : null
  );
}

function homeView() {
  const account = state.account;
  const boards = account.boards;
  const wrap = h("div", { class: "stack" });
  wrap.append(
    h(
      "section",
      { class: "page-head" },
      h(
        "div",
        {},
        h("h1", { class: "page-title", text: "boards" }),
        h("p", {
          class: "muted",
          text: `${boards.length} ${boards.length === 1 ? "board" : "boards"} · ${boards.reduce((sum, b) => sum + b.counts.cards, 0)} cards · ${account.overdue.length} overdue`,
        })
      ),
      h("button", { class: "slate-btn", type: "button", onclick: (event) => newBoard(event.currentTarget) }, "new board")
    )
  );

  if (!boards.length) {
    wrap.append(h("p", { class: "empty", text: "no boards yet. create one to start." }));
  } else {
    const rows = h("ul", { class: "rows" });
    for (const board of boards) {
      rows.append(
        h(
          "li",
          { class: "row board-row" },
          h(
            "a",
            { class: "row-main", href: `#/b/${encodeURIComponent(board.id)}` },
            h("span", { class: "row-title", text: board.title }),
            h("span", {
              class: "row-sub",
              text: `${board.counts.lists} lists · ${board.counts.cards} cards${board.counts.archived ? ` · ${board.counts.archived} archived` : ""}${board.counts.dueToday ? ` · ${board.counts.dueToday} due today` : ""}`,
            })
          ),
          board.counts.overdue ? pill(`${board.counts.overdue} overdue`, "down") : null
        )
      );
    }
    wrap.append(h("section", { class: "panel" }, rows));
  }

  const due = h("section", { class: "panel" });
  due.append(h("h2", { class: "panel-title", text: "due today" }));
  due.append(account.dueToday.length ? h("ul", { class: "rows" }, ...account.dueToday.map((row) => cardLink(row))) : h("p", { class: "empty", text: "nothing due today." }));

  const late = h("section", { class: "panel" });
  late.append(h("h2", { class: "panel-title", text: "overdue" }));
  late.append(late && account.overdue.length ? h("ul", { class: "rows" }, ...account.overdue.map((row) => cardLink(row))) : h("p", { class: "empty", text: "nothing is late." }));

  const recent = h("section", { class: "panel wide" });
  recent.append(
    h("h2", { class: "panel-title", text: "recent activity" }),
    state.data.activity.length ? activityList(state.data.activity.slice(0, 12), true) : h("p", { class: "empty", text: "no activity yet." })
  );

  wrap.append(h("div", { class: "grid" }, due, late), recent);
  return wrap;
}

function newBoard(button) {
  if (els.app.querySelector(".composer.board")) {
    els.app.querySelector(".composer.board input").focus();
    return;
  }
  const form = h(
    "form",
    { class: "composer board" },
    h("input", { name: "title", placeholder: "board name", maxlength: 80, required: true, autocomplete: "off" }),
    h("input", { name: "description", placeholder: "description (optional)", maxlength: 1000, autocomplete: "off" }),
    h(
      "div",
      { class: "composer-actions" },
      h("button", { class: "slate-btn", type: "submit" }, "create"),
      h("button", { class: "slate-btn ghost", type: "button", onclick: () => form.remove() }, "cancel")
    )
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    try {
      const answer = await mutate("/api/boards", {
        title: String(data.get("title") || ""),
        description: String(data.get("description") || ""),
      });
      form.remove();
      location.hash = `#/b/${encodeURIComponent(answer.boardId)}`;
    } catch (error) {
      setStatus(error.message, true);
    }
  });
  button.insertAdjacentElement("afterend", form);
  form.querySelector("input").focus();
}

/* ---------- activity ---------- */

function activityList(items, withBoard) {
  const list = h("ul", { class: "rows activity" });
  for (const item of items) {
    const board = state.data.boards[item.boardId];
    list.append(
      h(
        "li",
        { class: "row" },
        h("span", { class: "row-time", text: timeAgo(item.time), title: new Date(item.time).toLocaleString() }),
        h(
          "span",
          { class: "row-text" },
          item.text,
          withBoard && board ? h("a", { class: "row-board", href: `#/b/${encodeURIComponent(board.id)}`, text: board.title }) : null
        )
      )
    );
  }
  return list;
}

function activityView() {
  const wrap = h("div", { class: "stack" });
  const boards = state.account.boards;
  wrap.append(
    h(
      "section",
      { class: "page-head" },
      h("div", {}, h("h1", { class: "page-title", text: "activity" }), h("p", { class: "muted", text: "every change, newest first." }))
    )
  );
  const rows = state.data.activity.slice(0, 200);
  wrap.append(h("section", { class: "panel" }, rows.length ? activityList(rows, true) : h("p", { class: "empty", text: "no activity yet." })));
  if (boards.length) {
    const links = h("p", { class: "muted small" }, "boards: ");
    for (const board of boards) links.append(h("a", { class: "inline-link", href: `#/b/${encodeURIComponent(board.id)}`, text: board.title }), " ");
    wrap.append(links);
  }
  return wrap;
}

/* ---------- search ---------- */

function searchView(query) {
  const wrap = h("div", { class: "stack" });
  const head = h("section", { class: "page-head" });
  head.append(h("div", {}, h("h1", { class: "page-title", text: `search: ${query}` }), h("p", { class: "muted", text: "titles, descriptions, labels and comments." })));
  wrap.append(head);
  const panel = h("section", { class: "panel" });
  wrap.append(panel);
  panel.append(h("p", { class: "empty", text: "searching…" }));
  api(`/api/search?q=${encodeURIComponent(query)}`)
    .then((answer) => {
      clear(panel);
      if (!answer.rows.length) {
        panel.append(h("p", { class: "empty", text: "nothing matched." }));
        return;
      }
      panel.append(h("ul", { class: "rows" }, ...answer.rows.map((row) => cardLink(row))));
    })
    .catch((error) => {
      clear(panel);
      panel.append(h("p", { class: "empty", text: error.message }));
    });
  return wrap;
}

/* ---------- board ---------- */

function currentFilter(boardId) {
  return filters.get(boardId) || "all";
}

function cardNode(card) {
  const info = dueInfo(card.due);
  const done = card.checklist.filter((item) => item.done).length;
  const node = h("article", { class: "card", "data-card": card.id, tabindex: "0", role: "button", "aria-label": `open ${card.title}` });
  if (card.archived) node.classList.add("archived");
  if (card.labels.length) {
    const bar = h("div", { class: "card-labels" });
    for (const id of card.labels) {
      const label = state.data.labels[id];
      if (label) bar.append(h("span", { class: `label ${label.color}`, text: label.name }));
    }
    node.append(bar);
  }
  node.append(h("h3", { class: "card-title", text: card.title }));
  const meta = h("div", { class: "card-meta" });
  if (info.text) meta.append(pill(info.text, info.state === "overdue" ? "down" : info.state === "soon" || info.state === "today" ? "warn" : ""));
  if (card.checklist.length) meta.append(h("span", { class: "meta-item", text: `${done}/${card.checklist.length} done` }));
  if (card.comments.length) {
    meta.append(h("span", { class: "meta-item", text: `${card.comments.length} ${card.comments.length === 1 ? "comment" : "comments"}` }));
  }
  if (meta.childElementCount) node.append(meta);
  return node;
}

function boardView(boardId) {
  const board = state.data.boards[boardId];
  const wrap = h("div", { class: "stack board-stack" });
  if (!board) {
    wrap.append(h("p", { class: "empty", text: "that board does not exist." }), h("a", { class: "inline-link", href: "#/", text: "back to boards" }));
    return wrap;
  }
  const filter = currentFilter(board.id);

  const title = h("input", { class: "board-title", value: board.title, maxlength: 80, "aria-label": "board title" });
  title.addEventListener("input", () => {
    const value = title.value;
    queueSave(`board:${board.id}:title`, async () => {
      await api(`/api/boards/${board.id}`, { method: "PATCH", body: { title: value } });
      state.data.boards[board.id].title = value;
      document.title = `${value} · slate`;
    });
  });
  const description = h("textarea", { class: "board-description", rows: 1, maxlength: 1000, placeholder: "add a description", "aria-label": "board description" });
  description.value = board.description;
  description.addEventListener("input", () => {
    const value = description.value;
    queueSave(`board:${board.id}:description`, async () => {
      await api(`/api/boards/${board.id}`, { method: "PATCH", body: { description: value } });
      state.data.boards[board.id].description = value;
    });
  });

  const tools = h(
    "div",
    { class: "board-tools" },
    h("button", { class: "slate-btn ghost small", type: "button", onclick: () => openLabels(board.id) }, "labels"),
    h("button", { class: "slate-btn ghost small", type: "button", onclick: () => exportBoard(board.id) }, "export"),
    h("button", { class: "slate-btn ghost small", type: "button", onclick: () => els.importFile.click() }, "import"),
    h("a", { class: "slate-btn ghost small", href: "#/", text: "all boards" })
  );

  wrap.append(
    h("section", { class: "board-head" }, h("div", { class: "board-id" }, h("a", { class: "crumb", href: "#/", text: "boards" }), h("span", { class: "crumb-sep", text: "/" }), title), description, tools)
  );

  const chips = h("div", { class: "chips", role: "toolbar", "aria-label": "filters" });
  const views = [
    ["all", "all"],
    ["overdue", "overdue"],
    ["due-soon", "due soon"],
    ["has-checklist", "checklist"],
    ["archived", "archived"],
  ];
  for (const [value, label] of views) {
    chips.append(
      h("button", {
        class: `chip${filter === value ? " on" : ""}`,
        type: "button",
        onclick: () => {
          filters.set(board.id, value);
          render();
        },
        text: label,
      })
    );
  }
  for (const labelId of board.labels) {
    const label = state.data.labels[labelId];
    if (!label) continue;
    const key = `label:${label.id}`;
    chips.append(
      h("button", {
        class: `chip label-chip ${label.color}${filter === key ? " on" : ""}`,
        type: "button",
        onclick: () => {
          filters.set(board.id, filter === key ? "all" : key);
          render();
        },
        text: label.name,
      })
    );
  }
  wrap.append(chips);

  if (filter !== "all") {
    wrap.append(h("div", { class: "filter-note" }, h("span", { text: `showing: ${filter.replace("label:", "label ")}` }), h("button", { class: "slate-btn ghost small", type: "button", onclick: () => { filters.set(board.id, "all"); render(); } }, "clear")));
  }

  const lists = h("div", { class: "lists" });
  for (const listId of board.lists) {
    const list = state.data.lists[listId];
    if (!list) continue;
    if (list.archived && filter !== "archived" && filter !== "all") continue;
    lists.append(listNode(board, list, filter));
  }
  const addList = h("button", { class: "add-list", type: "button", onclick: () => composeList(board.id) }, "+ list");
  lists.append(h("div", { class: "list-rail" }, addList));
  wrap.append(lists);
  return wrap;
}

function listNode(board, list, filter) {
  const section = h("section", { class: `list${list.archived ? " archived" : ""}`, "data-list": list.id });
  const title = h("input", { class: "list-title", value: list.title, maxlength: 80, "aria-label": "list title" });
  title.addEventListener("input", () => {
    const value = title.value;
    queueSave(`list:${list.id}:title`, async () => {
      await api(`/api/lists/${list.id}`, { method: "PATCH", body: { title: value } });
      state.data.lists[list.id].title = value;
    });
  });
  const count = h("span", { class: "list-count", text: String(list.cards.length) });
  section.append(h("header", { class: "list-head" }, title, count, listMenu(board, list)));

  const zone = h("div", { class: "cards", "data-drop": list.id });
  for (const cardId of list.cards) {
    const card = state.data.cards[cardId];
    if (!card) continue;
    if (filter === "all" && card.archived) continue;
    if (filter === "archived" && !card.archived) continue;
    if (filter === "overdue" && dueInfo(card.due).state !== "overdue") continue;
    if (filter === "due-soon" && !["soon", "today"].includes(dueInfo(card.due).state)) continue;
    if (filter === "has-checklist" && !card.checklist.length) continue;
    if (filter.startsWith("label:") && !card.labels.includes(filter.slice(6))) continue;
    zone.append(cardNode(card));
  }
  if (filter === "all" && !list.archived) {
    const add = h("button", { class: "add-card", type: "button", onclick: () => composeCard(list.id, add) }, "+ card");
    zone.append(add);
  }
  section.append(zone);
  return section;
}

function listMenu(board, list) {
  const details = h("details", { class: "menu" });
  details.append(h("summary", { class: "icon-btn", "aria-label": "list menu", title: "list menu", text: "⋯" }));
  const body = h("div", { class: "menu-body" });
  const move = (delta) => async () => {
    const order = board.lists.slice();
    const at = order.indexOf(list.id);
    const to = at + delta;
    if (to < 0 || to >= order.length) return;
    order.splice(at, 1);
    order.splice(to, 0, list.id);
    details.open = false;
    await mutate(`/api/boards/${board.id}/lists/order`, { ids: order });
  };
  body.append(
    h("button", { class: "menu-item", type: "button", onclick: move(-1) }, "move left"),
    h("button", { class: "menu-item", type: "button", onclick: move(1) }, "move right"),
    h(
      "button",
      {
        class: "menu-item",
        type: "button",
        onclick: async () => {
          details.open = false;
          const archived = !list.archived;
          await mutate(`/api/lists/${list.id}`, { archived }, "PATCH");
          offerUndo(archived ? "list archived" : "list restored", async () =>
            mutate(`/api/lists/${list.id}`, { archived: !archived }, "PATCH")
          );
        },
      },
      list.archived ? "restore list" : "archive list"
    )
  );
  details.append(body);
  return details;
}

function composeCard(listId, after) {
  const form = h(
    "form",
    { class: "composer card-composer" },
    h("textarea", { name: "title", rows: 2, placeholder: "card title", maxlength: 200, required: true }),
    h(
      "div",
      { class: "composer-actions" },
      h("button", { class: "slate-btn small", type: "submit" }, "add"),
      h("button", { class: "slate-btn ghost small", type: "button", onclick: () => form.remove() }, "cancel")
    )
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const value = String(new FormData(form).get("title") || "").trim();
    if (!value) return;
    try {
      await mutate(`/api/lists/${listId}/cards`, { title: value });
      const list = state.data.lists[listId];
      const newest = list.cards[list.cards.length - 1];
      if (newest) openCard(newest);
    } catch (error) {
      setStatus(error.message, true);
    }
  });
  after.insertAdjacentElement("beforebegin", form);
  form.querySelector("textarea").focus();
}

function composeList(boardId) {
  if (els.app.querySelector(".composer.list")) {
    els.app.querySelector(".composer.list input").focus();
    return;
  }
  const rail = els.app.querySelector(".list-rail");
  if (!rail) return;
  const form = h(
    "form",
    { class: "composer list" },
    h("input", { name: "title", placeholder: "list name", maxlength: 80, required: true, autocomplete: "off" }),
    h("button", { class: "slate-btn small", type: "submit" }, "add")
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const value = String(new FormData(form).get("title") || "").trim();
    if (!value) return;
    try {
      await mutate(`/api/boards/${boardId}/lists`, { title: value });
      form.remove();
    } catch (error) {
      setStatus(error.message, true);
    }
  });
  rail.prepend(form);
  form.querySelector("input").focus();
}

/* ---------- labels ---------- */

function openLabels(boardId) {
  const board = state.data.boards[boardId];
  const body = h("div", { class: "sheet-section" });
  body.append(h("h3", { class: "sheet-title", text: "labels" }));
  const list = h("ul", { class: "label-list" });
  for (const labelId of board.labels) {
    const label = state.data.labels[labelId];
    if (!label) continue;
    const name = h("input", { class: "label-name", value: label.name, maxlength: 40, "aria-label": "label name" });
    name.addEventListener("change", () => {
      api(`/api/labels/${label.id}`, { method: "PATCH", body: { name: name.value } })
        .then(() => openLabels(board.id))
        .catch((error) => setStatus(error.message, true));
    });
    const colors = h("div", { class: "swatches" });
    for (const color of state.colors) {
      colors.append(
        h("button", {
          class: `swatch ${color}${color === label.color ? " on" : ""}`,
          type: "button",
          "aria-label": color,
          onclick: () =>
            api(`/api/labels/${label.id}`, { method: "PATCH", body: { color } })
              .then(() => openLabels(board.id))
              .catch((error) => setStatus(error.message, true)),
        })
      );
    }
    list.append(h("li", { class: "label-row" }, h("span", { class: `label ${label.color}`, text: label.name }), name, colors));
  }
  body.append(list.childElementCount ? list : h("p", { class: "empty", text: "no labels yet." }));
  const form = h(
    "form",
    { class: "composer" },
    h("input", { name: "name", placeholder: "new label", maxlength: 40, required: true }),
    h("button", { class: "slate-btn small", type: "submit" }, "add label")
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = String(new FormData(form).get("name") || "").trim();
    if (!name) return;
    try {
      const color = state.colors[board.labels.length % state.colors.length];
      await mutate(`/api/boards/${board.id}/labels`, { name, color });
      openLabels(board.id);
    } catch (error) {
      setStatus(error.message, true);
    }
  });
  body.append(form);
  openSheetPanel("labels", null, body);
}

/* ---------- card sheet ---------- */

function openSheetPanel(crumb, cardId, content) {
  const wasHidden = els.sheet.hidden;
  openCardId = cardId;
  els.sheetCrumb.textContent = crumb;
  clear(els.sheetBody).append(content);
  els.sheet.hidden = false;
  els.backdrop.hidden = false;
  document.body.classList.add("sheet-open");
  if (wasHidden) els.sheetClose.focus({ preventScroll: true });
}

function openCard(cardId) {
  if (!state.data.cards[cardId]) return;
  openCardId = cardId;
  renderSheet();
}

function closeSheet() {
  if (els.sheet.hidden) return;
  openCardId = null;
  els.sheet.hidden = true;
  els.backdrop.hidden = true;
  document.body.classList.remove("sheet-open");
  if (state) render();
}

function renderSheet() {
  const card = state.data.cards[openCardId];
  if (!card) {
    closeSheet();
    return;
  }
  const list = state.data.lists[card.listId];
  const body = h("div", { class: "card-sheet" });

  const title = h("textarea", { class: "card-sheet-title", rows: 2, maxlength: 200, "aria-label": "card title" });
  title.value = card.title;
  title.addEventListener("input", () => {
    const value = title.value;
    queueSave(`card:${card.id}:title`, async () => {
      await api(`/api/cards/${card.id}`, { method: "PATCH", body: { title: value } });
      state.data.cards[card.id].title = value;
    });
  });

  const labels = h("div", { class: "sheet-labels" });
  const board = state.data.boards[card.boardId];
  for (const labelId of board.labels) {
    const label = state.data.labels[labelId];
    if (!label) continue;
    const on = card.labels.includes(labelId);
    labels.append(
      h("button", {
        class: `chip label-chip ${label.color}${on ? " on" : ""}`,
        type: "button",
        onclick: async () => {
          const next = on ? card.labels.filter((id) => id !== labelId) : [...card.labels, labelId];
          try {
            await mutate(`/api/cards/${card.id}`, { labels: next }, "PATCH");
          } catch (error) {
            setStatus(error.message, true);
          }
        },
        text: on ? label.name : `+ ${label.name}`,
      })
    );
  }

  const due = h("input", { type: "date", class: "due-input", value: card.due, "aria-label": "due date" });
  due.addEventListener("change", async () => {
    try {
      await mutate(`/api/cards/${card.id}`, { due: due.value }, "PATCH");
    } catch (error) {
      setStatus(error.message, true);
    }
  });
  const info = dueInfo(card.due);
  const dueRow = h("div", { class: "sheet-row" }, h("span", { class: "sheet-label", text: "due" }), due, info.text ? pill(info.text, info.state === "overdue" ? "down" : info.state === "soon" || info.state === "today" ? "warn" : "") : null, card.due ? h("button", { class: "slate-btn ghost small", type: "button", onclick: async () => { try { await mutate(`/api/cards/${card.id}`, { due: "" }, "PATCH"); } catch (error) { setStatus(error.message, true); } } }, "clear") : null);

  const listSelect = h("select", { class: "list-select", "aria-label": "move to list" });
  for (const listId of board.lists) listSelect.append(h("option", { value: listId, selected: listId === card.listId }, state.data.lists[listId].title));
  listSelect.addEventListener("change", async () => {
    try {
      const target = state.data.lists[listSelect.value];
      await mutate(`/api/cards/${card.id}/move`, { listId: listSelect.value, index: target.cards.length });
    } catch (error) {
      setStatus(error.message, true);
    }
  });

  const description = h("textarea", { class: "card-description", rows: 5, maxlength: 4000, placeholder: "description", "aria-label": "description" });
  description.value = card.description;
  description.addEventListener("input", () => {
    const value = description.value;
    queueSave(`card:${card.id}:description`, async () => {
      await api(`/api/cards/${card.id}`, { method: "PATCH", body: { description: value } });
      state.data.cards[card.id].description = value;
    });
  });

  const checklist = h("ul", { class: "checklist" });
  card.checklist.forEach((item, index) => {
    const box = h("input", { type: "checkbox", checked: item.done, "aria-label": `done: ${item.text}` });
    box.addEventListener("change", () => {
      const next = card.checklist.map((entry, at) => (at === index ? { ...entry, done: box.checked } : entry));
      card.checklist = next;
      api(`/api/cards/${card.id}`, { method: "PATCH", body: { checklist: next } })
        .then(() => setStatus("saved"))
        .catch((error) => setStatus(error.message, true));
    });
    const text = h("input", { class: `check-text${item.done ? " done" : ""}`, value: item.text, maxlength: 200, "aria-label": "checklist item" });
    text.addEventListener("change", () => {
      const next = card.checklist.map((entry, at) => (at === index ? { ...entry, text: text.value } : entry));
      card.checklist = next;
      api(`/api/cards/${card.id}`, { method: "PATCH", body: { checklist: next } })
        .then(() => setStatus("saved"))
        .catch((error) => setStatus(error.message, true));
    });
    checklist.append(
      h(
        "li",
        { class: "check-row" },
        box,
        text,
        h("button", {
          class: "slate-x small",
          type: "button",
          "aria-label": "remove item",
          text: "×",
          onclick: () => {
            const next = card.checklist.filter((entry, at) => at !== index);
            card.checklist = next;
            api(`/api/cards/${card.id}`, { method: "PATCH", body: { checklist: next } }).then(renderSheet).catch((error) => setStatus(error.message, true));
          },
        })
      )
    );
  });
  const checkForm = h(
    "form",
    { class: "composer inline" },
    h("input", { name: "item", placeholder: "add an item", maxlength: 200, required: true }),
    h("button", { class: "slate-btn small", type: "submit" }, "add")
  );
  checkForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const value = String(new FormData(checkForm).get("item") || "").trim();
    if (!value) return;
    const next = [...card.checklist, { text: value, done: false }];
    try {
      await mutate(`/api/cards/${card.id}`, { checklist: next }, "PATCH");
      renderSheet();
    } catch (error) {
      setStatus(error.message, true);
    }
  });

  const comments = h("ul", { class: "comments" });
  for (const comment of card.comments) {
    comments.append(h("li", { class: "comment" }, h("p", { class: "comment-text", text: comment.text }), h("time", { class: "comment-time", datetime: comment.time, title: new Date(comment.time).toLocaleString(), text: timeAgo(comment.time) })));
  }
  if (!card.comments.length) comments.append(h("li", { class: "empty small", text: "no comments yet." }));
  const commentForm = h(
    "form",
    { class: "composer comment-composer" },
    h("textarea", { name: "text", rows: 2, maxlength: 2000, placeholder: "write a comment", required: true }),
    h("button", { class: "slate-btn small", type: "submit" }, "comment")
  );
  commentForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const value = String(new FormData(commentForm).get("text") || "").trim();
    if (!value) return;
    try {
      await mutate(`/api/cards/${card.id}/comments`, { text: value });
      renderSheet();
    } catch (error) {
      setStatus(error.message, true);
    }
  });

  const cardActivity = state.data.activity.filter((item) => item.cardId === card.id).slice(0, 8);

  const footer = h(
    "div",
    { class: "card-sheet-foot" },
    h("span", { class: "sheet-label", text: "list" }),
    listSelect,
    h(
      "button",
      {
        class: "slate-btn ghost small",
        type: "button",
        onclick: async () => {
          const archived = !card.archived;
          closeSheet();
          await mutate(`/api/cards/${card.id}`, { archived }, "PATCH");
          offerUndo(archived ? "card archived" : "card restored", async () => {
            await mutate(`/api/cards/${card.id}`, { archived: !archived }, "PATCH");
            if (!archived) openCard(card.id);
          });
        },
      },
      card.archived ? "restore card" : "archive card"
    )
  );

  body.append(
    title,
    h("p", { class: "sheet-sub", text: `${board.title} › ${list ? list.title : ""}` }),
    h("div", { class: "sheet-section" }, h("span", { class: "sheet-label", text: "labels" }), labels),
    dueRow,
    h("div", { class: "sheet-section" }, h("span", { class: "sheet-label", text: "description" }), description),
    h("div", { class: "sheet-section" }, h("span", { class: "sheet-label", text: `checklist ${card.checklist.length ? `(${card.checklist.filter((item) => item.done).length}/${card.checklist.length})` : ""}` }), checklist, checkForm),
    h("div", { class: "sheet-section" }, h("span", { class: "sheet-label", text: "comments" }), comments, commentForm),
    cardActivity.length ? h("div", { class: "sheet-section" }, h("span", { class: "sheet-label", text: "card activity" }), activityList(cardActivity, false)) : null,
    footer
  );

  openSheetPanel(`card`, card.id, body);
  els.sheetCrumb.textContent = board.title;
}

/* ---------- drag and drop ---------- */

function startDrag(event) {
  if (!drag || drag.active) return;
  drag.active = true;
  drag.wasTouch = !event || event.pointerType !== "mouse";
  document.body.classList.add("dragging");
  const rect = drag.el.getBoundingClientRect();
  drag.offsetX = drag.x - rect.left;
  drag.offsetY = drag.y - rect.top;
  drag.ghost = drag.el.cloneNode(true);
  drag.ghost.classList.add("drag-ghost");
  drag.ghost.style.width = `${rect.width}px`;
  document.body.append(drag.ghost);
  drag.el.classList.add("drag-source");
  moveGhost(drag.x, drag.y);
  if (navigator.vibrate) navigator.vibrate(8);
}

function moveGhost(x, y) {
  if (!drag || !drag.ghost) return;
  drag.ghost.style.transform = `translate(${Math.round(x - drag.offsetX)}px, ${Math.round(y - drag.offsetY)}px)`;
}

function dropTargetAt(x, y) {
  const hit = document.elementFromPoint(x, y);
  if (!hit) return null;
  const list = hit.closest(".list");
  if (!list) return null;
  const zone = list.querySelector("[data-drop]");
  if (!zone) return null;
  const cards = [...zone.querySelectorAll(".card")].filter((node) => node !== drag.el);
  let index = cards.length;
  for (let at = 0; at < cards.length; at += 1) {
    const rect = cards[at].getBoundingClientRect();
    if (y < rect.top + rect.height / 2) {
      index = at;
      break;
    }
  }
  return { listId: zone.dataset.drop, index, zone, cards };
}

function placeDropLine(target) {
  if (!drag) return;
  if (!drag.line) {
    drag.line = h("div", { class: "drop-line", "aria-hidden": "true" });
  }
  if (target.cards[target.index]) target.zone.insertBefore(drag.line, target.cards[target.index]);
  else {
    const add = target.zone.querySelector(".add-card");
    if (add) target.zone.insertBefore(drag.line, add);
    else target.zone.append(drag.line);
  }
}

function onPointerMove(event) {
  if (!drag) return;
  drag.x = event.clientX;
  drag.y = event.clientY;
  if (!drag.active) {
    const away = Math.abs(event.clientX - drag.startX) + Math.abs(event.clientY - drag.startY);
    if (drag.touch) {
      if (away > 10) cleanupDrag();
      return;
    }
    if (away < 5) return;
    startDrag(event);
  }
  if (event.cancelable) event.preventDefault();
  moveGhost(drag.x, drag.y);
  const target = dropTargetAt(drag.x, drag.y);
  drag.target = target;
  if (target) placeDropLine(target);
}

async function onPointerUp() {
  if (!drag) return;
  if (!drag.active) return cleanupDrag();
  const target = drag.target;
  const cardId = drag.cardId;
  lastDragEnd = Date.now();
  cleanupDrag();
  if (!target) return;
  const card = state.data.cards[cardId];
  if (!card) return;
  const from = state.data.lists[card.listId];
  if (from) from.cards = from.cards.filter((id) => id !== cardId);
  const to = state.data.lists[target.listId];
  if (to) {
    const index = Math.max(0, Math.min(target.index, to.cards.length));
    to.cards.splice(index, 0, cardId);
  }
  if (from && to && from.id === to.id) {
    // The list array already holds the new order.
  }
  render();
  try {
    await api(`/api/cards/${cardId}/move`, { method: "POST", body: { listId: target.listId, index: target.index } });
    setStatus("saved");
  } catch (error) {
    setStatus(error.message, true);
    await refresh();
  }
}

function cleanupDrag() {
  if (!drag) return;
  clearTimeout(drag.hold);
  if (drag.ghost) drag.ghost.remove();
  if (drag.line) drag.line.remove();
  if (drag.el) drag.el.classList.remove("drag-source");
  document.body.classList.remove("dragging");
  window.removeEventListener("pointermove", onPointerMove);
  window.removeEventListener("pointerup", onPointerUp);
  window.removeEventListener("pointercancel", cleanupDrag);
  drag = null;
}

function onPointerDown(event) {
  if (event.button !== 0) return;
  const cardEl = event.target.closest(".card");
  if (!cardEl) return;
  if (event.target.closest("button, a, input, textarea, select, summary")) return;
  const cardId = cardEl.dataset.card;
  drag = {
    cardId,
    el: cardEl,
    x: event.clientX,
    y: event.clientY,
    startX: event.clientX,
    startY: event.clientY,
    offsetX: 0,
    offsetY: 0,
    active: false,
    touch: event.pointerType !== "mouse",
    target: null,
    hold: null,
  };
  if (drag.touch) {
    drag.hold = setTimeout(() => {
      if (drag && !drag.active) {
        drag.x = drag.startX;
        drag.y = drag.startY;
        startDrag({ pointerType: "touch" });
      }
    }, 260);
  }
  window.addEventListener("pointermove", onPointerMove, { passive: false });
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", cleanupDrag);
}

/* ---------- export and import ---------- */

function exportBoard(boardId) {
  const board = state.data.boards[boardId];
  const link = document.createElement("a");
  link.href = `/api/export?board=${encodeURIComponent(boardId)}`;
  link.download = `${slug(board ? board.title : "board")}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setStatus("exported");
}

async function importBoard() {
  const file = els.importFile.files && els.importFile.files[0];
  els.importFile.value = "";
  if (!file) return;
  if (file.size > 512 * 1024) {
    setStatus("that file is too large.", true);
    return;
  }
  try {
    const payload = JSON.parse(await file.text());
    const answer = await mutate("/api/import", payload);
    setStatus("imported");
    location.hash = `#/b/${encodeURIComponent(answer.boardId)}`;
  } catch (error) {
    setStatus(error.message, true);
  }
}

/* ---------- keyboard ---------- */

function isTyping(target) {
  const tag = (target.tagName || "").toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable;
}

function onKeyDown(event) {
  if (event.key === "Escape") {
    if (!els.sheet.hidden) closeSheet();
    else if (!els.toast.hidden) hideToast();
    return;
  }
  if (isTyping(event.target) || event.metaKey || event.ctrlKey || event.altKey) {
    return;
  }
  if (event.key.toLowerCase() === "z" && event.shiftKey && undoAction) {
    event.preventDefault();
    runUndo();
    return;
  }  const view = route();
  if (event.key === "/") {
    event.preventDefault();
    els.search.focus();
    els.search.select();
  } else if (event.key === "?") {
    event.preventDefault();
    openShortcuts();
  } else if (event.key === "b" && view.name !== "board") {
    event.preventDefault();
    location.hash = "#/";
    setTimeout(() => {
      const button = els.app.querySelector(".page-head .slate-btn");
      if (button) newBoard(button);
    }, 30);
  } else if (event.key === "n" && view.name === "board") {
    event.preventDefault();
    const button = els.app.querySelector(".add-card");
    if (button) {
      button.click();
      setTimeout(() => {
        const form = els.app.querySelector(".card-composer textarea");
        if (form) form.focus();
      }, 30);
    }
  }
}

function openShortcuts() {
  const rows = [
    ["/", "focus search"],
    ["n", "new card in the first list"],
    ["b", "new board"],
    ["?", "this list"],
    ["esc", "close the panel"],
    ["ctrl/⌘ z", "undo the last archive or move"],
  ];
  const list = h("dl", { class: "keys" });
  for (const [key, text] of rows) list.append(h("dt", {}, h("kbd", { text: key })), h("dd", { text }));
  openSheetPanel("shortcuts", null, h("div", { class: "sheet-section" }, h("h3", { class: "sheet-title", text: "keyboard" }), list));
}

/* ---------- chrome ---------- */

function wire() {
  els.loginForm.addEventListener("submit", signIn);
  els.signOut.addEventListener("click", signOut);
  els.searchForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const query = els.search.value.trim();
    if (query) location.hash = `#/s/${encodeURIComponent(query)}`;
  });
  els.sheetClose.addEventListener("click", closeSheet);
  els.backdrop.addEventListener("click", closeSheet);
  els.toastUndo.addEventListener("click", runUndo);
  els.toastClose.addEventListener("click", hideToast);
  els.importFile.addEventListener("change", importBoard);
  document.addEventListener("keydown", onKeyDown);
  window.addEventListener("hashchange", () => {
    closeSheet();
    render();
  });
  window.addEventListener("pointerdown", onPointerDown, true);
  els.app.addEventListener("click", (event) => {
    const cardEl = event.target.closest(".card");
    if (!cardEl) return;
    if (event.target.closest("button, a, input, textarea, select")) return;
    if (Date.now() - lastDragEnd < 350) return;
    openCard(cardEl.dataset.card);
  });
  els.app.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const cardEl = event.target.closest(".card");
    if (!cardEl || event.target !== cardEl) return;
    event.preventDefault();
    openCard(cardEl.dataset.card);
  });
  window.addEventListener("click", (event) => {
    const link = event.target.closest("[data-open-card]");
    if (!link) return;
    event.preventDefault();
    const cardId = link.dataset.openCard;
    const boardId = link.getAttribute("href").slice(3);
    if (route().name !== "board") location.hash = `#/b/${boardId}`;
    setTimeout(() => openCard(cardId), 40);
  });
  els.footNow.textContent = new Date().toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

async function boot() {
  wire();
  try {
    state = await api("/api/state");
    showApp();
    render();
  } catch {
    showLogin("");
  }
}

boot();
