// Slate: pure data helpers for the notes service. No network, no files, no
// clock reading. Every limit lives here so the API, the tests and the docs
// agree on one number.

import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export const PRODUCT = "slate";
export const ACCOUNT = "marko";

// A message for the person using the page, not a server fault.
export class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = "InputError";
  }
}

export const LIMITS = {
  boardTitle: 80,
  boardDescription: 1000,
  listTitle: 80,
  cardTitle: 200,
  cardDescription: 4000,
  comment: 2000,
  checklistItem: 200,
  labelName: 40,
  search: 120,
  boards: 40,
  listsPerBoard: 30,
  cardsPerList: 500,
  checklistPerCard: 100,
  labelsPerCard: 10,
  labelsPerBoard: 12,
  commentsPerCard: 300,
  activity: 2000,
  importBytes: 512 * 1024,
};

// Solid colours only. The page maps a name to a token, never a raw value.
export const LABEL_COLORS = ["red", "amber", "green", "blue", "violet", "grey"];

export const FILTERS = ["all", "overdue", "due-soon", "has-checklist", "archived"];

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

export function newId() {
  return randomBytes(9).toString("base64url");
}

export function nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}

/* ---------- password ---------- */

export function hashPassword(password, params = SCRYPT) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(password), salt, params.keylen, { N: params.N, r: params.r, p: params.p });
  return {
    algo: "scrypt",
    user: ACCOUNT,
    salt: salt.toString("base64"),
    hash: hash.toString("base64"),
    N: params.N,
    r: params.r,
    p: params.p,
    keylen: params.keylen,
    createdAt: nowIso(),
  };
}

export function validLoginRecord(record) {
  if (!record || typeof record !== "object") return false;
  if (record.algo !== "scrypt") return false;
  if (typeof record.salt !== "string" || typeof record.hash !== "string") return false;
  if (!Number.isInteger(record.N) || record.N < 1024 || record.N > 1 << 20) return false;
  if (!Number.isInteger(record.r) || record.r < 1 || record.r > 32) return false;
  if (!Number.isInteger(record.p) || record.p < 1 || record.p > 16) return false;
  if (!Number.isInteger(record.keylen) || record.keylen < 16 || record.keylen > 128) return false;
  return true;
}

// Constant time for the hash compare. The caller also compares the user name
// in constant time and runs one dummy scrypt for an unknown name, so a wrong
// name and a wrong password take the same time.
export function passwordMatches(password, record) {
  if (!validLoginRecord(record)) return false;
  try {
    const salt = Buffer.from(record.salt, "base64");
    const expected = Buffer.from(record.hash, "base64");
    const actual = scryptSync(String(password), salt, record.keylen, { N: record.N, r: record.r, p: record.p });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function burnPasswordCheck(password = "not a password") {
  const salt = Buffer.alloc(16, 7);
  scryptSync(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return false;
}

/* ---------- text ---------- */

export function textValue(value, max, { multiline = false } = {}) {
  if (typeof value !== "string") return "";
  let text = value.replace(/\r\n/g, "\n");
  text = multiline ? text.replace(/[^\S\n]+/g, " ").replace(/\n{3,}/g, "\n\n") : text.replace(/\s+/g, " ");
  text = text.trim();
  return text.slice(0, max);
}

export function needTitle(value, max, label) {
  const text = textValue(value, max + 1);
  if (!text) throw new InputError(`the ${label} needs a title.`);
  if (text.length > max) throw new InputError(`the ${label} title is longer than ${max} characters.`);
  return text;
}

export function cleanDate(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new InputError("the due date must be a calendar date.");
  const date = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) {
    throw new InputError("the due date is not a real day.");
  }
  return text;
}

export function cleanColor(value) {
  return LABEL_COLORS.includes(value) ? value : "grey";
}

export function cleanChecklist(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value.slice(0, LIMITS.checklistPerCard)) {
    if (!item || typeof item !== "object") continue;
    const text = textValue(item.text, LIMITS.checklistItem);
    if (!text) continue;
    out.push({ id: typeof item.id === "string" && item.id ? item.id.slice(0, 40) : newId(), text, done: Boolean(item.done) });
  }
  return out;
}

export function cleanLabelIds(value, board) {
  if (!Array.isArray(value)) return [];
  const allowed = new Set(board.labels || []);
  const out = [];
  for (const id of value) {
    if (typeof id !== "string" || !allowed.has(id) || out.includes(id)) continue;
    out.push(id);
    if (out.length >= LIMITS.labelsPerCard) break;
  }
  return out;
}

/* ---------- data ---------- */

export function emptyData() {
  return { version: 1, boards: {}, lists: {}, cards: {}, labels: {}, activity: [] };
}

// Repair a stored file. A missing parent id is dropped, never guessed.
export function normaliseData(raw) {
  const data = emptyData();
  if (!raw || typeof raw !== "object") return data;
  const labels = raw.labels && typeof raw.labels === "object" ? raw.labels : {};
  const boards = raw.boards && typeof raw.boards === "object" ? raw.boards : {};
  const lists = raw.lists && typeof raw.lists === "object" ? raw.lists : {};
  const cards = raw.cards && typeof raw.cards === "object" ? raw.cards : {};

  for (const [id, board] of Object.entries(boards)) {
    if (!board || typeof board !== "object" || typeof board.id !== "string") continue;
    const labelIds = (Array.isArray(board.labels) ? board.labels : []).filter((labelId) => labels[labelId] && labels[labelId].boardId === id);
    data.boards[id] = {
      id,
      title: textValue(board.title, LIMITS.boardTitle) || "untitled board",
      description: textValue(board.description, LIMITS.boardDescription, { multiline: true }),
      lists: (Array.isArray(board.lists) ? board.lists : []).filter((listId) => lists[listId] && lists[listId].boardId === id),
      labels: labelIds,
      createdAt: typeof board.createdAt === "string" ? board.createdAt : nowIso(),
      updatedAt: typeof board.updatedAt === "string" ? board.updatedAt : nowIso(),
    };
  }

  for (const [id, label] of Object.entries(labels)) {
    if (!label || typeof label !== "object" || !data.boards[label.boardId]) continue;
    data.labels[id] = {
      id,
      boardId: label.boardId,
      name: textValue(label.name, LIMITS.labelName),
      color: cleanColor(label.color),
    };
  }

  for (const [id, list] of Object.entries(lists)) {
    if (!list || typeof list !== "object" || !data.boards[list.boardId]) continue;
    data.lists[id] = {
      id,
      boardId: list.boardId,
      title: textValue(list.title, LIMITS.listTitle) || "untitled list",
      cards: (Array.isArray(list.cards) ? list.cards : []).filter((cardId) => cards[cardId] && cards[cardId].listId === id),
      archived: Boolean(list.archived),
      createdAt: typeof list.createdAt === "string" ? list.createdAt : nowIso(),
      updatedAt: typeof list.updatedAt === "string" ? list.updatedAt : nowIso(),
    };
  }

  for (const [id, card] of Object.entries(cards)) {
    const list = data.lists[card && card.listId];
    if (!card || typeof card !== "object" || !list) continue;
    const board = data.boards[list.boardId];
    data.cards[id] = {
      id,
      boardId: board.id,
      listId: list.id,
      title: textValue(card.title, LIMITS.cardTitle) || "untitled card",
      description: textValue(card.description, LIMITS.cardDescription, { multiline: true }),
      labels: cleanLabelIds(card.labels, board),
      checklist: cleanChecklist(card.checklist),
      due: (() => {
        try {
          return cleanDate(card.due);
        } catch {
          return "";
        }
      })(),
      comments: (Array.isArray(card.comments) ? card.comments : [])
        .filter((item) => item && typeof item.text === "string" && item.text.trim())
        .slice(-LIMITS.commentsPerCard)
        .map((item) => ({
          id: typeof item.id === "string" ? item.id : newId(),
          text: textValue(item.text, LIMITS.comment, { multiline: true }),
          time: typeof item.time === "string" ? item.time : nowIso(),
        })),
      archived: Boolean(card.archived),
      createdAt: typeof card.createdAt === "string" ? card.createdAt : nowIso(),
      updatedAt: typeof card.updatedAt === "string" ? card.updatedAt : nowIso(),
    };
  }

  data.activity = (Array.isArray(raw.activity) ? raw.activity : [])
    .filter((item) => item && typeof item.text === "string")
    .slice(0, LIMITS.activity)
    .map((item) => ({
      id: typeof item.id === "string" ? item.id : newId(),
      time: typeof item.time === "string" ? item.time : nowIso(),
      kind: typeof item.kind === "string" ? item.kind.slice(0, 40) : "edit",
      text: textValue(item.text, 300),
      boardId: typeof item.boardId === "string" ? item.boardId : "",
      listId: typeof item.listId === "string" ? item.listId : "",
      cardId: typeof item.cardId === "string" ? item.cardId : "",
    }));

  return data;
}

export function addActivity(data, entry, now = Date.now()) {
  const item = {
    id: newId(),
    time: nowIso(now),
    kind: textValue(entry.kind, 40) || "edit",
    text: textValue(entry.text, 300),
    boardId: entry.boardId || "",
    listId: entry.listId || "",
    cardId: entry.cardId || "",
  };
  data.activity.unshift(item);
  if (data.activity.length > LIMITS.activity) data.activity.length = LIMITS.activity;
  return item;
}

export function boardLists(data, boardId) {
  const board = data.boards[boardId];
  if (!board) return [];
  return board.lists.map((id) => data.lists[id]).filter(Boolean);
}

export function listCards(data, listId, { includeArchived = true } = {}) {
  const list = data.lists[listId];
  if (!list) return [];
  return list.cards.map((id) => data.cards[id]).filter((card) => card && (includeArchived || !card.archived));
}

/* ---------- due dates ---------- */

export function todayText(now = Date.now()) {
  const date = new Date(now);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function dayNumber(value) {
  const [year, month, day] = value.split("-").map(Number);
  return Date.UTC(year, month - 1, day) / 86400000;
}

export function dueInfo(due, today = todayText()) {
  if (!due) return { state: "none", days: null };
  const days = dayNumber(due) - dayNumber(today);
  if (days < 0) return { state: "overdue", days };
  if (days === 0) return { state: "today", days };
  if (days <= 3) return { state: "soon", days };
  return { state: "later", days };
}

/* ---------- search and filters ---------- */

function cardWords(data, card) {
  const labelNames = card.labels.map((id) => (data.labels[id] && data.labels[id].name) || "").join(" ");
  const comments = card.comments.map((item) => item.text).join(" ");
  return `${card.title} ${card.description} ${labelNames} ${comments}`.toLowerCase();
}

export function cardRow(data, card) {
  const list = data.lists[card.listId] || {};
  const board = data.boards[card.boardId] || {};
  return {
    cardId: card.id,
    title: card.title,
    boardId: card.boardId,
    boardTitle: board.title || "",
    listId: card.listId,
    listTitle: list.title || "",
    due: card.due,
    labels: card.labels.map((id) => data.labels[id]).filter(Boolean),
    archived: card.archived,
    checklistDone: card.checklist.filter((item) => item.done).length,
    checklistTotal: card.checklist.length,
    comments: card.comments.length,
  };
}

export function searchCards(data, query, { includeArchived = false, limit = 50 } = {}) {
  const needle = textValue(query, LIMITS.search).toLowerCase();
  if (!needle) return [];
  const rows = [];
  for (const card of Object.values(data.cards)) {
    if (!includeArchived && card.archived) continue;
    if (!cardWords(data, card).includes(needle)) continue;
    rows.push(cardRow(data, card));
    if (rows.length >= limit) break;
  }
  return rows.sort((a, b) => a.title.localeCompare(b.title));
}

export function fileCards(data, boardId, view = "all", today = todayText()) {
  const board = data.boards[boardId];
  if (!board) return [];
  const rows = [];
  for (const listId of board.lists) {
    for (const card of listCards(data, listId)) {
      const info = dueInfo(card.due, today);
      if (view === "archived") {
        if (card.archived) rows.push(cardRow(data, card));
        continue;
      }
      if (card.archived) continue;
      if (view === "overdue" && info.state !== "overdue") continue;
      if (view === "due-soon" && !(info.state === "soon" || info.state === "today")) continue;
      if (view === "has-checklist" && card.checklist.length === 0) continue;
      if (view.startsWith("label:") && !card.labels.includes(view.slice(6))) continue;
      if (view !== "all" && !FILTERS.includes(view) && !view.startsWith("label:")) continue;
      rows.push(cardRow(data, card));
    }
  }
  return rows;
}

/* ---------- export and import ---------- */

export function exportBoard(data, boardId) {
  const board = data.boards[boardId];
  if (!board) return null;
  const lists = boardLists(data, boardId).map((list) => ({
    id: list.id,
    title: list.title,
    archived: list.archived,
    cards: list.cards.map((id) => data.cards[id]).filter(Boolean).map((card) => ({
      id: card.id,
      title: card.title,
      description: card.description,
      labels: card.labels.map((labelId) => (data.labels[labelId] ? data.labels[labelId].name : "")).filter(Boolean),
      checklist: card.checklist.map((item) => ({ text: item.text, done: item.done })),
      due: card.due,
      comments: card.comments.map((item) => ({ text: item.text, time: item.time })),
      archived: card.archived,
      createdAt: card.createdAt,
    })),
  }));
  return {
    app: PRODUCT,
    version: 1,
    exportedAt: nowIso(),
    board: {
      title: board.title,
      description: board.description,
      labels: board.labels.map((id) => data.labels[id]).filter(Boolean).map((label) => ({ name: label.name, color: label.color })),
      lists,
    },
  };
}

function importText(value, max, label, fallback = "") {
  const text = textValue(value, max);
  if (!text) {
    if (fallback) return fallback;
    throw new InputError(`the import has a ${label} without text.`);
  }
  return text;
}

// Import creates fresh ids, so the same file can be imported twice.
export function importBoard(data, payload, now = Date.now()) {
  if (!payload || typeof payload !== "object") throw new InputError("the file is not a board.");
  const boardIn = payload.board && typeof payload.board === "object" ? payload.board : payload;
  const title = importText(boardIn.title, LIMITS.boardTitle, "board");
  if (Object.keys(data.boards).length >= LIMITS.boards) throw new InputError("there are too many boards. remove one first.");

  const boardId = newId();
  const board = {
    id: boardId,
    title,
    description: textValue(boardIn.description, LIMITS.boardDescription, { multiline: true }),
    lists: [],
    labels: [],
    createdAt: nowIso(now),
    updatedAt: nowIso(now),
  };
  data.boards[boardId] = board;

  const labelIds = new Map();
  const labelsIn = Array.isArray(boardIn.labels) ? boardIn.labels : [];
  for (const entry of labelsIn.slice(0, LIMITS.labelsPerBoard)) {
    const name = textValue(entry && entry.name, LIMITS.labelName);
    const color = cleanColor(entry && entry.color);
    if (!name) continue;
    const id = newId();
    data.labels[id] = { id, boardId, name, color };
    board.labels.push(id);
    labelIds.set(name.toLowerCase(), id);
  }

  const listsIn = Array.isArray(boardIn.lists) ? boardIn.lists : [];
  for (const listIn of listsIn.slice(0, LIMITS.listsPerBoard)) {
    if (!listIn || typeof listIn !== "object") continue;
    const listId = newId();
    data.lists[listId] = {
      id: listId,
      boardId,
      title: importText(listIn.title, LIMITS.listTitle, "list", "imported list"),
      cards: [],
      archived: Boolean(listIn.archived),
      createdAt: nowIso(now),
      updatedAt: nowIso(now),
    };
    board.lists.push(listId);
    const cardsIn = Array.isArray(listIn.cards) ? listIn.cards : [];
    for (const cardIn of cardsIn.slice(0, LIMITS.cardsPerList)) {
      if (!cardIn || typeof cardIn !== "object") continue;
      const cardId = newId();
      data.cards[cardId] = {
        id: cardId,
        boardId,
        listId,
        title: importText(cardIn.title, LIMITS.cardTitle, "card", "imported card"),
        description: textValue(cardIn.description, LIMITS.cardDescription, { multiline: true }),
        labels: (Array.isArray(cardIn.labels) ? cardIn.labels : [])
          .map((name) => labelIds.get(String(name).toLowerCase()))
          .filter(Boolean)
          .slice(0, LIMITS.labelsPerCard),
        checklist: cleanChecklist(cardIn.checklist),
        due: (() => {
          try {
            return cleanDate(cardIn.due);
          } catch {
            return "";
          }
        })(),
        comments: (Array.isArray(cardIn.comments) ? cardIn.comments : [])
          .slice(0, LIMITS.commentsPerCard)
          .map((item) => ({
            id: newId(),
            text: textValue(item && item.text, LIMITS.comment, { multiline: true }),
            time: item && typeof item.time === "string" ? item.time : nowIso(now),
          }))
          .filter((item) => item.text),
        archived: Boolean(cardIn.archived),
        createdAt: nowIso(now),
        updatedAt: nowIso(now),
      };
      data.lists[listId].cards.push(cardId);
    }
  }

  addActivity(data, { kind: "board.import", boardId, text: `imported the board ${title}` }, now);
  return data.boards[boardId];
}

/* ---------- counts ---------- */

export function boardCounts(data, boardId, today = todayText()) {
  const board = data.boards[boardId];
  if (!board) return { lists: 0, cards: 0, archived: 0, overdue: 0, dueToday: 0, done: 0, checklist: 0 };
  let cards = 0;
  let archived = 0;
  let overdue = 0;
  let dueToday = 0;
  let done = 0;
  let checklist = 0;
  for (const listId of board.lists) {
    for (const card of listCards(data, listId)) {
      cards += 1;
      if (card.archived) archived += 1;
      for (const item of card.checklist) {
        checklist += 1;
        if (item.done) done += 1;
      }
      if (card.archived) continue;
      const info = dueInfo(card.due, today);
      if (info.state === "overdue") overdue += 1;
      if (info.state === "today") dueToday += 1;
    }
  }
  return { lists: board.lists.length, cards, archived, overdue, dueToday, done, checklist };
}

export function accountRows(data, today = todayText()) {
  const boards = Object.values(data.boards).map((board) => ({
    id: board.id,
    title: board.title,
    description: board.description,
    updatedAt: board.updatedAt,
    counts: boardCounts(data, board.id, today),
  }));
  boards.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const dueToday = [];
  const overdue = [];
  for (const card of Object.values(data.cards)) {
    if (card.archived) continue;
    const info = dueInfo(card.due, today);
    if (info.state === "today") dueToday.push(cardRow(data, card));
    if (info.state === "overdue") overdue.push(cardRow(data, card));
  }
  overdue.sort((a, b) => a.due.localeCompare(b.due));
  dueToday.sort((a, b) => a.title.localeCompare(b.title));
  return { boards, dueToday, overdue };
}
