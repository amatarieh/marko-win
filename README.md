# marko.win / api.marko.win

Two hosts, one small Node process, one Windows service. No build step, no
framework, no token, no npm dependencies.

| Port | Host | What it serves |
| --- | --- | --- |
| 8080 | marko.win | A list of public GitHub repositories of two accounts |
| 9022 | api.marko.win | An API status page and the JSON API that holds the GitHub data |

A Cloudflare tunnel publishes the two ports. The server itself listens on
`127.0.0.1` only.

## Layout

| Path | What it is |
| --- | --- |
| `server.mjs` | The entry point. Starts both ports and holds every route. |
| `security.mjs` | Host and Origin checks, headers, CORS, rate limits, concurrency gates. |
| `site/` | The page on port 8080: `portfolio.html` and `portfolio.js`. |
| `api/` | The page and API on port 9022: `api.html`, `api.js`, `apis.json`, `github.mjs`, `services.mjs`. |
| `shared/` | `site.css`, `favicon.svg`, `favicon-32.png` and the Figtree font. |
| `tools/` | `make-favicon.mjs`, which builds `favicon-32.png` from the same geometry as the SVG. |
| `service/` | `keepalive.mjs` (a manual helper) and the local `nssm.exe`. |
| `install-service.ps1` | Installs the `markoWin` service. Run once, as Administrator. |

## How the data moves

```
browser -> marko.win:8080 -> /api/repos -> 127.0.0.1:9022/v1/github/repos -> GitHub
```

Only the API side (`api/github.mjs`) talks to GitHub. It owns the cache and
the anonymous rate limit budget. The site never calls GitHub: it asks the API
over loopback, keeps its own copy for 30 seconds, and shows the last good copy,
marked as cached, when the API is down.

## Routes

Port 8080: `/`, `/site.css`, `/portfolio.js`, `/favicon.svg`,
`/favicon-32.png`, `/assets/figtree-latin.woff2`, `/api/repos`. Everything else
is a 404.

Port 9022: `/`, `/site.css`, `/api.js`, `/favicon.svg`, `/favicon-32.png`,
`/assets/figtree-latin.woff2`, `/v1/health`, `/v1/status`, `/v1/github/repos`.
Everything else is a 404.

There is no directory listing and no file server. Every route is written by
hand in `server.mjs`, so a dotfile, `.git`, a source map, `README.md`,
`apis.json` or a source file cannot be fetched.

### `GET /v1/health`

```json
{ "ok": true, "service": "api.marko.win", "status": "up", "version": "2.1.0" }
```

This is the self check in `api/apis.json`.

### `GET /v1/github/repos`

```json
{
  "ok": true,
  "version": 1,
  "accounts": [
    { "login": "MarkoVityk", "url": "https://github.com/MarkoVityk", "count": 6 },
    { "login": "amatarieh", "url": "https://github.com/amatarieh", "count": 2 }
  ],
  "repos": [
    {
      "name": "Vibeblox",
      "owner": "MarkoVityk",
      "ownerUrl": "https://github.com/MarkoVityk",
      "description": "",
      "language": "",
      "stars": 0,
      "updatedAt": "2026-10-03T21:02:11Z",
      "archived": false,
      "url": "https://github.com/MarkoVityk/Vibeblox"
    }
  ],
  "meta": {
    "source": "GitHub REST API, no token, forks hidden",
    "fetchedAt": "2026-12-11T02:55:23.114Z",
    "cached": true,
    "revalidated": false,
    "cacheSeconds": 60,
    "ageSeconds": 0
  }
}
```

`login` and `owner` use the letter case GitHub returns, not the case in the
configuration. Rules: forks are hidden; archived repositories appear only when
an account would otherwise show nothing; newest update first.

The accounts are a fixed list in `api/github.mjs` (`ACCOUNTS`). No request
parameter can change which account is read.

## Caches

| What | Kept for | Where |
| --- | --- | --- |
| GitHub repository lists | 60 seconds | `api/github.mjs` |
| Data the site shows | 30 seconds | `server.mjs` |
| Service checks | 60 seconds | `api/services.mjs` |

A request after 60 seconds does not download the list again. The stored copy
carries GitHub's `ETag`, and the next request sends `If-None-Match`. GitHub
answers `304 Not Modified` with no body, and the copy is used as it is. A 304
does not count against the 60 anonymous requests per hour.

- `"cached": true` means the answer came from memory without asking GitHub.
- `"revalidated": true` means GitHub was asked and said the copy was unchanged.
- `"fetchedAt"` moves when the copy is confirmed, and `ageSeconds` shows its age.
- One request at a time: a burst of visitors shares a single upstream call.
- If GitHub is slow or down, the last good copy is served with
  `"stale": true` and `"lastError"` set; if there is no copy, the route answers
  `502` with a short error.

## Add a service to the status page

Edit `api/apis.json`. One object per service:

```json
[
  {
    "name": "api.marko.win GitHub API",
    "check": "http",
    "url": "http://127.0.0.1:9022/v1/health",
    "link": "https://api.marko.win/v1/health",
    "note": "Serves the repository data for marko.win."
  }
]
```

| Field | Meaning |
| --- | --- |
| `name` | Shown on the page. Required. |
| `check` | `http` calls `url`. `manual` uses `status`. |
| `url` | Address that `http` calls. A status under 400 counts as up. |
| `status` | For `manual`: `up`, `down` or `unknown`. |
| `link` | Optional link on the page. |
| `note` | Optional short line under the name. |

Saved changes appear within one minute.

## Security

Assume someone is probing the ports. This is what they meet.

### What the server accepts

- Only `GET` and `HEAD`. Anything else gets `405` with `Allow: GET, HEAD`.
- No request body at all. A request that carries one gets `413`.
- `Host` must be `marko.win`, `api.marko.win`, `localhost` or `127.0.0.1`.
  Anything else gets `421`.
- `Origin`, when present, must be `https://marko.win`, `https://api.marko.win`
  or one of the two loopback ports. Anything else gets `403`.
- The URL may not be longer than 1024 characters, else `414`.
- At most 64 headers, and Node's own header parser refuses a header block over
  16 KiB before our code runs.

### What holds a slow or greedy client

| Control | Value |
| --- | --- |
| Time to send the whole request | 10 s |
| Time to send the headers | 8 s |
| Idle socket | 15 s |
| Keep-alive idle socket | 5 s |
| Requests per connection | 100, then `Connection: close` |
| Open sockets per client | 200 total, 60 per address |
| Requests in flight per client | 4, then `429` |
| Site rate limit | 40 per 10 s, 240 per minute |
| API rate limit | 20 per 10 s, 90 per minute |
| GitHub route rate limit | 6 per 10 s, 20 per minute |
| A client that keeps refusing the rules | banned from that route for 60 s after 3 refusals |

Every `429` carries `Retry-After`. The client address is `CF-Connecting-IP`
when the peer is loopback and the value is a plausible IP; otherwise it is the
socket address. The address is used to count and to ban, in memory only. It is
never written to the log.

### What else is in place

- **Fixed input.** No parameter is used to build a GitHub URL. The account list
  is a constant.
- **Timeouts and size caps.** GitHub: 5 s timeout, JSON content type required,
  2 MiB cap while reading. Service checks: 4 s timeout, body never read. Site
  to API call: 4 s, 2 MiB.
- **Headers on every response.** A strict Content-Security-Policy (`'self'`
  only, no inline script), `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
  `Strict-Transport-Security`, `Cross-Origin-Resource-Policy`,
  `Cross-Origin-Opener-Policy`, and a `Permissions-Policy` that turns off
  hardware features the pages do not use.
- **CORS only for the site.** Data routes answer `Access-Control-Allow-Origin:
  https://marko.win`. There is no `*`.
- **Generic errors.** A short code and one sentence. No stack trace, no file
  path, no internal host name. The real error goes to `service.log` only.
- **No secrets, no dependencies.** No token, no key, no password in the code or
  this repository, and no npm packages to audit. The favicon PNG is built with
  a script that uses only `node:zlib`.
- **Loopback only.** Both ports listen on `127.0.0.1`. Only the tunnel on this
  machine can reach them.
- **Log rotation on.** `service.log` rotates at 256 KiB, online, keeping one
  old file.

### What an attacker could still do

- Read the public data. That is the point of the site: it is public already.
- Use up the shared GitHub budget of 60 anonymous requests per hour by causing
  many refreshes from many addresses. The cache and the conditional requests
  make this slow, but not impossible. When it runs out, the site shows the last
  good copy with a cached note.
- Fill memory with connections, up to the socket and rate limits above. The
  limits slow that down; they do not remove it. Windows and the tunnel sit in
  front, and the tunnel can be turned off at Cloudflare in one click.
- Guess an unknown path. It gets a plain 404 with no hint about what exists.
- Exploit a bug in Node itself. The runtime is the largest remaining surface;
  keep it updated.
- Rate limits live in the process memory. A restart clears them, and a client
  with many addresses gets a fresh bucket per address. They raise the cost of
  abuse; they do not stop a determined attacker.
- TLS ends at Cloudflare. This process speaks plain HTTP on loopback, so
  anything that can read that loopback traffic can read the data. It is public
  data.
- The service runs as `LocalSystem`. A dedicated low privilege account is not
  used because the project lives inside a user profile: that account would need
  read and traverse rights on the profile, which exposes other files there. The
  clean fix is to move the project out of the profile first.

### Turn it off

```powershell
Stop-Service markoWin -Force
```

To keep it off after a reboot as well:

```powershell
Set-Service markoWin -StartupType Disabled
```

## Run and restart

The `markoWin` service runs `server.mjs` directly, through `service/nssm.exe`.
Do not run `start.cmd` while the service is running: the ports are taken.

```powershell
Restart-Service markoWin -Force
```

This takes about five seconds. Two nssm settings matter, and
`install-service.ps1` sets both:

- `AppStopMethodSkip 0`. With `7` the service sat in "Stop Pending" for ever
  and both ports stayed down.
- `AppExit Default Exit`, plus `sc.exe failure ... restart`. nssm does not
  restart the app; the Windows service manager does.

If a stop ever hangs, end the service's `nssm.exe` process and run
`sc.exe start markoWin`.

## License

MIT. See `LICENSE`.
