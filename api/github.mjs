// The only place in this project that talks to GitHub.
//
// - Public API, no token. Anonymous limit: 60 requests per hour per address.
// - Two list requests per refresh, kept for 5 minutes: about 24 requests/hour.
// - Account names come from a fixed list. No request input reaches a URL.
// - Every outbound call has a timeout, a content type check and a size limit.
// - The canonical account name (real letter case) is the `login` field GitHub
//   returns, taken from the repository owner, or from /users/{login} when the
//   account has no public repository.

import { readJsonCapped, ReadError } from "../security.mjs";

export const ACCOUNTS = ["MarkoVityk", "amatarieh"];

const CACHE_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 5000;
const MAX_BYTES = 2 * 1024 * 1024;
const USER_AGENT = "api.marko.win/2.0 (+https://api.marko.win)";
const API = "https://api.github.com";

let cache = null; // { at, payload }
let inflight = null;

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

async function getJson(path) {
  let response;
  try {
    response = await fetch(`${API}${path}`, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new GithubError("network", timedOut ? "GitHub did not answer in time." : "GitHub could not be reached.");
  }

  const remaining = response.headers.get("x-ratelimit-remaining");

  if (response.status === 403 || response.status === 429) {
    throw new GithubError(
      "rate_limit",
      remaining === "0" ? "The GitHub anonymous rate limit is used up." : "GitHub refused the request.",
    );
  }
  if (response.status === 404) throw new GithubError("not_found", "The account was not found on GitHub.");
  if (!response.ok) throw new GithubError("upstream", `GitHub returned error ${response.status}.`);

  try {
    return await readJsonCapped(response, MAX_BYTES);
  } catch (error) {
    throw new GithubError(
      "bad_response",
      error instanceof ReadError ? "GitHub sent an answer this service will not read." : "GitHub sent a broken answer.",
    );
  }
}

async function loadAccount(login) {
  const list = await getJson(
    `/users/${encodeURIComponent(login)}/repos?per_page=100&sort=updated&type=owner`,
  );
  if (!Array.isArray(list)) throw new GithubError("bad_response", "GitHub sent an unexpected answer.");

  const repos = selectRepos(list.map(pick));

  // Real letter case, as GitHub writes it.
  let canonical = login;
  if (list.length > 0 && list[0].owner && typeof list[0].owner.login === "string") {
    canonical = list[0].owner.login;
  } else {
    const user = await getJson(`/users/${encodeURIComponent(login)}`);
    if (user && typeof user.login === "string") canonical = user.login;
  }

  return {
    login: canonical,
    url: `https://github.com/${canonical}`,
    count: repos.length,
    repos: repos.map((repo) => ({ ...repo, owner: canonical })),
  };
}

async function buildPayload() {
  const accounts = [];
  const repos = [];

  for (const login of ACCOUNTS) {
    const account = await loadAccount(login);
    accounts.push({ login: account.login, url: account.url, count: account.count });
    for (const repo of account.repos) {
      repos.push({ ...repo, owner: account.login, ownerUrl: account.url });
    }
  }

  repos.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));

  return {
    ok: true,
    version: 1,
    accounts,
    repos,
    meta: {
      source: "GitHub REST API, no token, forks hidden",
      fetchedAt: new Date().toISOString(),
      cached: false,
      cacheSeconds: CACHE_MS / 1000,
    },
  };
}

export async function getGithubRepos() {
  if (cache && Date.now() - cache.at < CACHE_MS) {
    return { ...cache.payload, meta: { ...cache.payload.meta, cached: true } };
  }

  if (inflight) return inflight;

  inflight = (async () => {
    try {
      const payload = await buildPayload();
      cache = { at: Date.now(), payload };
      return payload;
    } catch (error) {
      const code = error instanceof GithubError ? error.code : "unknown";
      const message =
        error instanceof GithubError ? error.message : "The repository data could not be read.";

      if (cache) {
        return {
          ...cache.payload,
          meta: { ...cache.payload.meta, cached: true, stale: true, lastError: message },
        };
      }
      return {
        ok: false,
        version: 1,
        accounts: [],
        repos: [],
        error: { code, message },
        meta: { source: "GitHub REST API, no token", fetchedAt: null, cached: false, cacheSeconds: CACHE_MS / 1000 },
      };
    } finally {
      inflight = null;
    }
  })();

  return inflight;
}
