// The only place in this project that talks to GitHub.
//
// - A read only token is optional. It comes from the machine environment
//   variable MARKO_GITHUB_TOKEN and is sent as a Bearer header. With a token
//   the limit is 5000 requests per hour; without one it is 60.
// - The token is never logged, never returned, never written to a file. If it
//   is missing or GitHub refuses it, the code falls back to anonymous access.
// - Anonymous limit: 60 requests per hour per address.
// - The list is kept for 60 seconds. A request older than that asks GitHub
//   again, on the request, not on a timer.
// - Every call is conditional: ETag and If-None-Match. A 304 answer costs
//   nothing against the 60 per hour budget.
// - In-flight guard: a burst of visitors makes one upstream call, not many.
// - On failure the last good copy stays, marked cached and stale.
// - Account names come from a fixed list. No request input reaches a URL.
// - Every outbound call has a timeout, a content type check and a size limit.

import { readJsonCapped, ReadError } from "../security.mjs";

export const ACCOUNTS = ["MarkoVityk", "amatarieh"];

const CACHE_MS = 60 * 1000;
const TIMEOUT_MS = 5000;
const MAX_BYTES = 2 * 1024 * 1024;
const USER_AGENT = "api.marko.win/2.2 (+https://api.marko.win)";
const API = "https://api.github.com";

// Name of the machine level environment variable that holds the token.
const TOKEN_ENV = "MARKO_GITHUB_TOKEN";
const TOKEN_MIN_LENGTH = 20;

// Set when GitHub answers 401 to a request that carried the token. From then
// on this process uses anonymous access, so the pages keep working.
let tokenRejected = false;

// The value stays in this function. Nothing outside it may hold the token.
function readToken() {
  const raw = process.env[TOKEN_ENV];
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value.length < TOKEN_MIN_LENGTH) return null;
  if (/\s/.test(value)) return null;
  return value;
}

// True only when a token is present and GitHub has not refused it.
export function tokenInUse() {
  return !tokenRejected && readToken() !== null;
}

// For /v1/health. Booleans and a short state word. Never the value.
export function authState() {
  const configured = readToken() !== null;
  if (!configured) return { token: false, tokenState: "anonymous" };
  if (tokenRejected) return { token: false, tokenState: "rejected" };
  return { token: true, tokenState: "token" };
}

// login -> { etag, canonical, repos, at }
const accounts = new Map();

let payload = null;
let builtAt = 0;
let inflight = null;
let lastError = null;
let lastRateLimit = null;

class GithubError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function pick(repo) {
  return {
    name: String(repo.name || ""),
    description: typeof repo.description === "string" ? repo.description : "",
    language: typeof repo.language === "string" ? repo.language : "",
    stars: Number.isFinite(repo.stargazers_count) ? repo.stargazers_count : 0,
    updatedAt: repo.pushed_at || repo.updated_at || "",
    archived: Boolean(repo.archived),
    url: String(repo.html_url || ""),
    homepage: typeof repo.homepage === "string" ? repo.homepage : "",
  };
}

// Forks are hidden. Archived repositories show only when nothing else is left.
function selectRepos(repos) {
  const own = repos.filter((repo) => !repo.fork);
  const live = own.filter((repo) => !repo.archived);
  const archived = own.filter((repo) => repo.archived);
  const chosen = live.length > 0 ? live : archived;
  chosen.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
  return chosen;
}

// Returns { notModified, etag, list } or throws GithubError.
async function getJson(path, etag, mayRetry = true) {
  const headers = {
    "User-Agent": USER_AGENT,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (etag) headers["If-None-Match"] = etag;

  const token = tokenRejected ? null : readToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  let response;
  try {
    response = await fetch(`${API}${path}`, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new GithubError("network", timedOut ? "GitHub did not answer in time." : "GitHub could not be reached.");
  }

  const remaining = response.headers.get("x-ratelimit-remaining");
  if (remaining !== null && /^\d+$/.test(remaining)) lastRateLimit = Number(remaining);

  if (response.status === 304) {
    if (response.body) response.body.cancel().catch(() => {});
    return { notModified: true, etag, list: null };
  }

  // A refused token must not break the page. Drop it and ask again without it.
  if (response.status === 401 && token && mayRetry) {
    tokenRejected = true;
    if (response.body) response.body.cancel().catch(() => {});
    // The message says what happened. It never holds the value.
    console.error("github: the token was refused, using anonymous access");
    return getJson(path, etag, false);
  }
  if (response.status === 401) throw new GithubError("unauthorized", "GitHub refused the request.");

  if (response.status === 403 || response.status === 429) {
    throw new GithubError(
      "rate_limit",
      remaining === "0" ? "The GitHub anonymous rate limit is used up." : "GitHub refused the request.",
    );
  }
  if (response.status === 404) throw new GithubError("not_found", "The account was not found on GitHub.");
  if (!response.ok) throw new GithubError("upstream", `GitHub returned error ${response.status}.`);

  let list;
  try {
    list = await readJsonCapped(response, MAX_BYTES);
  } catch (error) {
    throw new GithubError(
      "bad_response",
      error instanceof ReadError ? "GitHub sent an answer this service will not read." : "GitHub sent a broken answer.",
    );
  }

  if (!Array.isArray(list)) throw new GithubError("bad_response", "GitHub sent an unexpected answer.");

  return { notModified: false, etag: response.headers.get("etag") || null, list };
}

async function refreshLogin(login) {
  const known = accounts.get(login);
  const result = await getJson(
    `/users/${encodeURIComponent(login)}/repos?per_page=100&sort=updated&type=owner`,
    known && known.etag ? known.etag : null,
  );

  if (result.notModified && known) {
    known.at = Date.now();
    return { login: known.canonical, notModified: true };
  }

  const list = result.list;
  const repos = selectRepos(list.map(pick));

  // Real letter case, as GitHub writes it.
  let canonical = known ? known.canonical : login;
  if (list.length > 0 && list[0].owner && typeof list[0].owner.login === "string") {
    canonical = list[0].owner.login;
  } else if (!known) {
    const user = await getJson(`/users/${encodeURIComponent(login)}`);
    if (user.list && typeof user.list.login === "string") canonical = user.list.login;
  }

  accounts.set(login, { etag: result.etag, canonical, repos, at: Date.now() });
  return { login: canonical, notModified: false };
}

async function build() {
  let notModified = 0;
  const order = [];

  for (const login of ACCOUNTS) {
    const result = await refreshLogin(login);
    if (result.notModified) notModified += 1;
    order.push(result.login);
  }

  const list = [];
  const summary = [];

  for (const login of order) {
    const entry = [...accounts.values()].find((item) => item.canonical === login);
    if (!entry) continue;
    summary.push({
      login,
      url: `https://github.com/${login}`,
      count: entry.repos.length,
    });
    for (const repo of entry.repos) {
      list.push({ ...repo, owner: login, ownerUrl: `https://github.com/${login}` });
    }
  }

  list.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));

  const fresh = {
    ok: true,
    version: 1,
    accounts: summary,
    repos: list,
    meta: {
      source: tokenInUse()
        ? "GitHub REST API, read only token, forks hidden"
        : "GitHub REST API, no token, forks hidden",
      auth: tokenInUse() ? "token" : "anonymous",
      fetchedAt: new Date().toISOString(),
      cached: notModified > 0,
      revalidated: notModified > 0,
      cacheSeconds: CACHE_MS / 1000,
    },
  };

  payload = fresh;
  builtAt = Date.now();
  lastError = null;
  return fresh;
}

// What the status detail panel may show. No token, no header, no path.
export function githubInfo() {
  return {
    accounts: ACCOUNTS.slice(),
    auth: tokenInUse() ? "token" : "anonymous",
    rateLimitRemaining: lastRateLimit,
    lastFailure: lastError,
  };
}

export async function getGithubRepos() {
  const fresh = payload && Date.now() - builtAt < CACHE_MS;
  if (fresh) {
    return {
      ...payload,
      meta: { ...payload.meta, cached: true, ageSeconds: Math.round((Date.now() - builtAt) / 1000) },
    };
  }

  if (inflight) return inflight;

  inflight = (async () => {
    try {
      return await build();
    } catch (error) {
      const code = error instanceof GithubError ? error.code : "unknown";
      const message = error instanceof GithubError ? error.message : "The repository data could not be read.";
      lastError = message;

      if (payload) {
        return {
          ...payload,
          meta: {
            ...payload.meta,
            cached: true,
            stale: true,
            ageSeconds: Math.round((Date.now() - builtAt) / 1000),
            lastError: message,
          },
        };
      }
      return {
        ok: false,
        version: 1,
        accounts: [],
        repos: [],
        error: { code, message },
        meta: {
          source: "GitHub REST API",
          auth: tokenInUse() ? "token" : "anonymous",
          fetchedAt: null,
          cached: false,
          cacheSeconds: CACHE_MS / 1000,
        },
      };
    } finally {
      inflight = null;
    }
  })();

  return inflight;
}
