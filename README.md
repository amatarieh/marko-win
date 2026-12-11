# marko.win / api.marko.win

Two hosts, one small Node process, one Windows service. No build step, no
framework, no token.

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
| `security.mjs` | Security headers, CORS, per client rate limits, safe JSON reading. |
| `site/` | The page on port 8080: `portfolio.html` and `portfolio.js`. |
| `api/` | The page and API on port 9022: `api.html`, `api.js`, `apis.json`, `github.mjs`, `services.mjs`. |
| `shared/` | `site.css`, `favicon.svg` and the Figtree font. |
| `service/` | `keepalive.mjs` (a manual helper) and the local `nssm.exe`. |
| `install-service.ps1` | Installs the `markoWin` service. Run once, as Administrator. |

## How the data moves

```
browser -> marko.win:8080 -> /api/repos -> 127.0.0.1:9022/v1/github/repos -> GitHub
```

Only the API side (`api/github.mjs`) talks to GitHub. It owns the request
cache and the anonymous rate limit budget. The site never calls GitHub. It
asks the API over loopback, keeps its own copy for 60 seconds, and shows the
last good copy, marked as cached, when the API is down.

## Routes

Port 8080: `/`, `/site.css`, `/portfolio.js`, `/favicon.svg`,
`/assets/figtree-latin.woff2`, `/api/repos`. Everything else is a 404.

Port 9022: `/`, `/site.css`, `/api.js`, `/favicon.svg`,
`/assets/figtree-latin.woff2`, `/v1/health`, `/v1/status`,
`/v1/github/repos`. Everything else is a 404. There is no directory listing
and no file server: every route is written by hand, so a dotfile, `.git` or a
source file cannot be fetched.

### `GET /v1/health`

```json
{ "ok": true, "service": "api.marko.win", "status": "up", "version": "2.0.0" }
```

This is the self check in `api/apis.json`.

### `GET /v1/github/repos`

```json
{
  "ok": true,
  "version": 1,
  "accounts": [
    { "login": "MarkoVityk", "url": "https://github.com/MarkoVityk", "count": 6 },
    { "login": "amatarieh", "url": "https://github.com/amatarieh", "count": 0 }
  ],
  "repos": [
    {
      "name": "Vibeblox",
      "owner": "MarkoVityk",
      "ownerUrl": "https://github.com/MarkoVityk",
      "description": "",
      "language": "",
      "stars": 0,
      "updatedAt": "2026-10-04T01:01:47Z",
      "archived": false,
      "url": "https://github.com/MarkoVityk/Vibeblox"
    }
  ],
  "meta": {
    "source": "GitHub REST API, no token, forks hidden",
    "fetchedAt": "2026-12-11T02:45:52.247Z",
    "cached": false,
    "cacheSeconds": 300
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
| GitHub repository lists | 5 minutes | `api/github.mjs` |
| Data the site shows | 60 seconds | `server.mjs` |
| Service checks | 60 seconds | `api/services.mjs` |

Two GitHub requests every 5 minutes is about 24 of the 60 anonymous requests
per hour. If GitHub fails, the last good copy is served and marked
`"cached": true, "stale": true`.

## Add a service to the status page

Edit `api/apis.json`. One object per service:

```json
[
  {
    "name": "api.marko.win GitHub API",
    "check": "http",
    "url": "http://127.0.0.1:9022/v1/health",
    "link": "https://api.marko.win/v1/health",
    "note": "This service."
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

What is in place:

- **Rate limits per client address on every route.** The address comes from
  the tunnel header when the peer is loopback, otherwise from the socket.
  Site: 40 requests per 10 seconds and 240 per minute. Other API routes: 20 per
  10 seconds and 90 per minute. `/v1/github/repos`: 6 per 10 seconds and 20 per
  minute. A refused request gets `429`, a `Retry-After` header and a JSON body.
- **Fixed input.** No parameter is used to build a GitHub URL. The account
  list is a constant.
- **Timeouts and size caps.** GitHub: 5 s timeout, JSON content type required,
  2 MiB cap while reading. Service checks: 4 s timeout, body never read. The
  site to API call: 4 s, 2 MiB.
- **Headers on every response.** A strict Content-Security-Policy (`'self'`
  only, no inline script), `X-Content-Type-Options`, `Referrer-Policy:
  no-referrer`, `Strict-Transport-Security`, `Cross-Origin-Resource-Policy`,
  `Cross-Origin-Opener-Policy`, and a `Permissions-Policy` that turns off
  hardware features the pages do not use.
- **CORS only for the site.** Data routes answer `Access-Control-Allow-Origin:
  https://marko.win`. There is no `*`.
- **No secrets.** No token, no password, no key in the code or the repository.
- **No internal detail in errors.** Error bodies carry a short code and a
  sentence. No stack traces, no paths.
- **Loopback only.** Both ports listen on `127.0.0.1`. Only the tunnel on this
  machine can reach them.

What is not guaranteed:

- There is no login and no API key. Anyone who can reach the host through the
  tunnel can read the public data. That is deliberate: it is public data.
- Rate limits are kept in process memory. A restart clears them, and several
  clients behind many addresses share nothing. They slow abuse; they do not
  stop a determined attacker.
- The service runs as `LocalSystem`, the account the install script uses. That
  is more right than the code needs. Moving it to a low right account means
  moving the files out of the user profile and giving that account read access;
  that has not been done.
- The GitHub budget is 60 anonymous requests per hour for the whole machine,
  shared with anything else here that calls GitHub.
- TLS ends at Cloudflare. This process speaks plain HTTP on loopback.
- No system can promise it cannot be broken. These measures lower the risk;
  they do not remove it. Review the code and the machine yourself.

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

Log rotation is off, so `service.log` stays one file. If a stop ever hangs,
end the service's `nssm.exe` process and run `sc.exe start markoWin`.

## License

MIT. See `LICENSE`.
