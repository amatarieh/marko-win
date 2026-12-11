# marko.win / api.marko.win

Two sites, one Node process, one Windows service. No build step, no framework,
no npm dependencies.

| Port | Host | What it serves |
| --- | --- | --- |
| 8080 | marko.win | A list of the public GitHub repositories of two accounts |
| 9022 | api.marko.win | A status page, a small JSON API, and the only code that calls GitHub |

A Cloudflare tunnel publishes both ports. The server itself listens on
`127.0.0.1` only, so nothing but the tunnel on this machine can reach it.

## Architecture

```
browser -> marko.win:8080  /  and  /api/repos
                              |
                              |  loopback, 4 s timeout
                              v
browser -> api.marko.win:9022  /v1/github/repos -----> api.github.com
                              |                        (cache 60 s, ETag)
                              v
                          /v1/status ----> four live checks, 30 s cache
```

Three rules keep it simple:

1. Only `api/github.mjs` talks to GitHub. It owns the cache, the ETag and the
   request budget.
2. The site never calls GitHub. It asks the API over loopback. If the API is
   down, the site shows its last good copy with a note.
3. Every route is written by hand in `server.mjs`. There is no file server, so
   a dotfile, `.git`, `README.md` or `apis.json` cannot be fetched.

## Routes

Port 8080 (marko.win):

| Method | Path | Answer |
| --- | --- | --- |
| GET, HEAD | `/` | The repositories page, `text/html` |
| GET, HEAD | `/site.css` | Stylesheet, `text/css` |
| GET, HEAD | `/portfolio.js` | Page script, `text/javascript` |
| GET, HEAD | `/favicon.svg` | Icon, `image/svg+xml` |
| GET, HEAD | `/favicon-32.png` | Icon fallback, `image/png` |
| GET, HEAD | `/assets/figtree-latin.woff2` | The one font |
| GET, HEAD | `/api/repos` | The repository list as JSON (from the API) |
| anything else | any path | `404` |

Port 9022 (api.marko.win):

| Method | Path | Answer |
| --- | --- | --- |
| GET, HEAD | `/` | The status page, `text/html` |
| GET, HEAD | `/site.css`, `/api.js`, `/favicon.svg`, `/favicon-32.png`, `/assets/figtree-latin.woff2` | Static files |
| GET, HEAD | `/v1/health` | `200` service and token state |
| GET, HEAD | `/v1/status` | `200` the checks from `apis.json` |
| GET, HEAD | `/v1/github/repos` | `200` repository list, `502` when GitHub fails and no copy exists |
| any method | `/v1/hac/...` | The HAC API. See the section below |
| anything else | any path | `404` |

Both ports refuse every other method with `405` and `Allow: GET, HEAD`, refuse
a request body with `413`, and refuse an unknown `Host` with `421`.

## Response shapes

`GET /v1/health`

```json
{ "ok": true, "service": "api.marko.win", "status": "up", "version": "2.2.0",
  "token": false, "tokenState": "anonymous" }
```

`token` is `true` only when a token is configured and GitHub accepted it.
`tokenState` is `token`, `anonymous` or `rejected`. The value is never sent.

`GET /v1/github/repos`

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
    "auth": "anonymous",
    "fetchedAt": "2026-12-11T04:12:09.118Z",
    "cached": true,
    "revalidated": false,
    "cacheSeconds": 60,
    "ageSeconds": 8
  }
}
```

- `cached: true` — the answer came from memory, GitHub was not asked.
- `revalidated: true` — GitHub was asked with `If-None-Match` and answered
  `304 Not Modified`, so the copy was kept and nothing was spent.
- `stale: true` and `lastError` — GitHub failed, this is the last good copy.
- Forks are hidden. Archived repositories show only when an account has nothing
  else. Newest update first. Letter case is GitHub's own.

`GET /v1/status`

```json
{
  "ok": true,
  "count": 5,
  "summary": { "total": 5, "up": 5, "down": 0, "degraded": 0, "unknown": 0 },
  "services": [
    { "key": "github", "name": "GitHub API", "state": "up", "detail": "GitHub answered",
      "link": "https://api.marko.win/v1/github/repos", "note": "...", "checkedAt": "..." },
    { "key": "hacapp", "name": "HAC Viewer app", "state": "up", "detail": "Answered in 240 ms",
      "link": "https://hac.marko.win" },
    { "key": "hacapi", "name": "HAC Viewer API", "state": "up", "detail": "Answered in 310 ms",
      "link": "https://api.marko.win/v1/health",
      "routes": [ { "method": "GET", "path": "/v1/hac/grades", "access": "session", "note": "..." } ] }
  ],
  "checkedAt": "...",
  "cacheSeconds": 30,
  "cached": false
}
```

Each URL has its own row and its own badge:

| Row | Check |
| --- | --- |
| GitHub API | `http://127.0.0.1:9022/v1/github/repos` |
| HAC Viewer app | `https://hac.marko.win` (health route) |
| HAC Viewer API | `https://api.marko.win/v1/health`, then `/v1/hac/status` |
| marko.win | `https://marko.win/` |
| Cloudflare tunnel | `https://hac.marko.win/consent`, then `https://api.marko.win/v1/health`, both through the tunnel |

- Each check is a live call with a 3 second timeout. A normal answer under
  2 seconds is `up`.
- `degraded` means a slow answer over 2 seconds, or an answer that says a part
  is missing or broken: for the API, the sign-in browser is missing or the
  school cannot be reached.
- `down` means an error answer, or no answer in 3 seconds.
- Every row says what happened in one short line, for example "Answered in
  240 ms" or "No answer in 3 s".
- `unknown` means the call could not be made: a name that did not resolve, a
  refused connection or a broken secure connection. The detail gives the
  reason, for example "hac.marko.win: The name did not resolve". A check that
  cannot run must not look like a service that failed.
- `test/status-rows.test.mjs` uses fake calls to check every state on both HAC
  rows: up, slow degraded, unhealthy degraded, error down, timeout down and
  unknown, so a false `down` or a missing badge cannot pass.
- The results are kept for 30 seconds, so the page never hammers anything.
- Extra services can be added in `api/apis.json`. They get a plain GET check.
  The file is empty now because the four above are built in.

## HAC API

A small read-only API for one Home Access Center (HAC) account, served by this
same service on this same port. It does not open a port and it does not change
the marko.win routes. The school reader is the shared module of the HAC app
(`HAC_CORE_DIR`, default `C:\sites\hac\lib`); `api/hac.mjs` is only the HTTP
layer.

| Method | Path | Answer |
| --- | --- | --- |
| GET, HEAD | `/v1/hac/status` | School reachable or not, last fetch, cache age. Public. |
| GET, HEAD | `/v1/hac/session` | `{ signedIn, expiresAt }`. Public. |
| POST | `/v1/hac/login` | JSON `{ username, password }`. Sets the session cookie. |
| POST | `/v1/hac/logout` | Ends the session. |
| GET, HEAD | `/v1/hac/grades` | Letter and percent per course, points and missing count. |
| GET, HEAD | `/v1/hac/assignments?course=` | Assignments per course. Course id optional. |
| GET, HEAD | `/v1/hac/attendance` | Attendance events. |
| GET, HEAD | `/v1/hac/schedule` | Classes and teacher contact details. |
| GET, HEAD | `/v1/hac/grades?quarter=` | Past marking period. The value comes from the school's own selector. |
| GET, HEAD | `/v1/hac/gpa` | Cumulative, weighted and college GPA, each labelled. `null` when absent. |
| GET, HEAD | `/v1/hac/reportcard` | Report card marks by course and term, or `offered: false`. |
| GET, HEAD | `/v1/hac/ipr` | Interim progress reports, or `offered: false`. |
| GET, HEAD | `/v1/hac/transcript` | Course history by year, or `offered: false`. |
| GET, HEAD | `/v1/hac/rank` | Class rank and quartile, or `offered: false`. |
| GET, HEAD | `/v1/hac/export.csv` | CSV of the cached view. `view` and `course` are optional. |
| GET, HEAD | `/v1/hac/export.pdf` | PDF of the cached view. |

Rules:

- Every route except `status`, `session` and `login` needs the session cookie
  `__Host-hac_api` (Secure, HttpOnly, SameSite=Lax, host only).
- Sessions expire after 8 hours without use and a new session is made on every
  login.
- Login is limited per address and overall. Five failures lock that address for
  15 minutes.
- CORS allows exactly `https://hac.marko.win` and `http://127.0.0.1:8140`,
  with credentials. There is no wildcard.
- The body is JSON only, at most 4 KiB, valid UTF-8, with exactly the fields a
  route lists. Unknown fields, control characters and oversized values are
  refused before the school is asked.
- The school reader only contacts `esp-has-1.psd202.org` over HTTPS. Another
  host, a private address or a plain HTTP address is refused in code.
- Answers carry `Content-Type: application/json; charset=utf-8`, `nosniff`,
  HSTS, `X-Frame-Options: DENY` and `Referrer-Policy: same-origin`.
- Errors carry only a code and a plain message. No password, school cookie,
  session token, stack trace or raw school page is ever returned.
- Data is cached for 15 minutes per kind, and a manual refresh from the app is
  limited to once every 10 minutes.

Environment variables used by this API (all optional):

| Name | Default | Use |
| --- | --- | --- |
| `HAC_CORE_DIR` | `C:\sites\hac\lib` | Folder with the shared school reader. |
| `HAC_DATA_DIR` | `C:\ProgramData\HacViewerApi` | Encrypted account and cache for the API. |
| `HAC_REQUIRE_CONSENT` | `0` | The API has no notice screen; the app keeps that gate. |

Example:

```bash
curl -s https://api.marko.win/v1/hac/status
curl -s -c jar.txt -H 'Content-Type: application/json' \
  -d '{"username":"me","password":"secret"}' https://api.marko.win/v1/hac/login
curl -s -b jar.txt https://api.marko.win/v1/hac/grades
```

The API requires the HAC app's `lib` folder to be present on this machine. If
it is missing, the HAC routes answer `500` with a plain message and the
marko.win routes keep working. Tests skip when the folder is absent.

## `api/apis.json`

The status page reads this file. One object per service:

```json
[
  {
    "name": "marko.win github api",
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
| `link` | Optional link, opened in a new tab. |
| `note` | Optional sentence under the name. |

A saved change shows on the page within one minute.

## Environment variables

| Name | Where | Use |
| --- | --- | --- |
| `MARKO_GITHUB_TOKEN` | Machine level, set by you | Optional read only GitHub token. Sent as `Authorization: Bearer …` to `api.github.com`. |
| `NODE_OPTIONS` | Cleared by `start.cmd` | Not used by the code. `start.cmd` clears it so no tool hook changes the bind address. |

There are no other variables. Nothing is read from a file.

### The GitHub token

- With a token: 5000 requests per hour. Without one: 60 per hour, shared by the
  whole machine. The cache is 60 seconds either way.
- The token is read from the environment at the moment of a request. It is
  never written to disk, never in a response, never in a log line, never in an
  error body, and never in the page.
- If the variable is missing, short, or has spaces in it, the service uses
  anonymous access. If GitHub answers `401` to a request that carried the
  token, the token is dropped for the life of the process, the request is
  retried without it, and `/v1/health` reports `"token": false,
  "tokenState": "rejected"`. The page keeps working.
- A token cannot be hidden by encoding it. Base64, a split string or a packed
  file only hides it from a casual reader, and the server must hold the plain
  value to send it. What protects it is that it lives only in the machine
  environment, is never committed, and is never logged. A machine level
  variable is readable by accounts that can read `HKLM` in the registry; that
  is the limit of this approach, and it is why the token needs no scopes and no
  write rights.

### Store the token (one command)

Open PowerShell **as Administrator**. This line asks for the token with a
hidden prompt, writes it to the machine environment, and keeps it out of the
shell history and out of this chat:

```powershell
$s = Read-Host 'Paste the GitHub token' -AsSecureString; $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); setx /M MARKO_GITHUB_TOKEN ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)); [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b)
```

Then restart the service so it reads the new variable, and check it:

```powershell
Restart-Service markoWin -Force
(Invoke-RestMethod https://api.marko.win/v1/health).token
```

The last line prints `True` when the token is in use. Change or remove it with
the same `setx` line, or `setx /M MARKO_GITHUB_TOKEN ""` to go back to
anonymous access, then restart again.

The token needs read access to public data only. A classic token with no scopes
is enough. Do not give it `repo`, `admin` or `workflow` scopes.

## Run it locally

```bash
node server.mjs        # both ports, 8080 and 9022, loopback only
```

or `start.cmd` on Windows. Do not run either while the service is running: the
ports are taken.

## Windows service

The service `markoWin` runs `server.mjs` through `service/nssm.exe`
(`install-service.ps1` installs it, `uninstall-service.ps1` removes it).

```powershell
Restart-Service markoWin -Force          # normal restart, about 5 seconds
Stop-Service markoWin -Force             # stop
sc.exe start markoWin                    # start again
```

**Do not use `nssm restart`.** On this machine it leaves the service in
`Stop Pending` with both ports down. `Restart-Service` uses the stop sequence
the install script configured (`AppStopMethodSkip 0`) and works every time.
After any restart, check both ports answer:

```powershell
(Invoke-WebRequest http://127.0.0.1:8080/ -UseBasicParsing).StatusCode   # 200
(Invoke-WebRequest http://127.0.0.1:9022/v1/health -UseBasicParsing).StatusCode   # 200
```

If a stop ever hangs: end the service's `nssm.exe` process, then
`sc.exe start markoWin`.

### Logs

| File | Who writes it | Size |
| --- | --- | --- |
| `service.log` | `server.mjs` | Rotates at 256 KiB, keeps one old copy as `service-1.log`, at every start |
| `service-stdout.log` | nssm | Crash text only: a fatal error or a binding failure. A few dozen bytes per start |

nssm's own rotation is **off on purpose**. With `AppRotateFiles 1` this
machine sat in `Stop Pending` on every restart and both ports stayed down.
Measured with rotation off: a restart takes 1.4 s. Measured with it on: the
service never came back without a kill. The app rotates its own log instead,
so nothing grows without a limit.

## Before you commit or push

```bash
node tools/secret-audit.mjs
```

It reads every tracked file and fails on a token pattern, a private key header,
a `Bearer` literal, a Windows user path, or the value of `MARKO_GITHUB_TOKEN`
when that variable is set. It prints the file and the line, never the value.

The same check runs on every push once you enable the hook in this clone:

```bash
git config core.hooksPath .githooks
```

## Security

Full detail is in the threat model below. In short:

- Only `GET` and `HEAD`. No request bodies. `Host` must be `marko.win`,
  `api.marko.win`, `localhost` or `127.0.0.1`, else `421`. `Origin`, when
  present, must be one of the two sites or a loopback port, else `403`.
- URL capped at 1024 characters, 64 headers, 10 s to send a request, 8 s for
  the headers, 15 s idle socket, 100 requests per connection.
- 200 sockets in total and 60 per address, 4 requests in flight per client, and
  rate limits per route with a 60 second ban after 3 refusals. Every `429`
  carries `Retry-After`.
- The client address comes from `CF-Connecting-IP` when the peer is loopback
  and the value is a plausible IP, else from the socket. It is used to count,
  in memory only. It is never logged.
- Error bodies are generic. The real error goes to `service.log`.
- No directory listing and no file server, so hidden files are unreachable
  (proven with `404` answers for `/README.md`, `/server.mjs`, `/apis.json`,
  `/.git/config` and traversal paths).
- Loopback only, so the tunnel is the only way in.

What an attacker could still do:

- Read the public data. It is public already.
- Use up the GitHub budget. A token raises it to 5000 per hour; a shared
  machine can still exhaust it. When it runs out, the site shows the last good
  copy with a cached note.
- Fill memory with connections up to the caps above. The caps slow abuse; they
  do not stop a determined attacker.
- Read a machine level environment variable if they get code execution as
  another local account. A token is a credential, not a secret hidden from the
  machine.
- Break Node itself. Keep the runtime updated.

The service runs as `LocalSystem` because the project lives inside a user
profile; a dedicated account would need read and traverse rights on that
profile, which would expose the other files there.

Turn it all off with one command:

```powershell
Stop-Service markoWin -Force
```

## Known limits

- The GitHub list is a fixed set of two accounts in `api/github.mjs`. No
  parameter changes it.
- Forks are hidden by design.
- The status page is not a monitor: it checks when you open the page, then
  keeps the answer for 30 seconds.
- No TLS in this process. Cloudflare terminates TLS and speaks plain HTTP to
  loopback.
- The HAC API needs the HAC app's shared reader folder on this machine. That is
  a second repository; this one does not contain the school selectors.
- One Windows service, one machine. There is no second copy and no backup job.

## Tests

```bash
npm test
```

The HAC API tests start the router on a random loopback port and check the auth
gate, the input checks, the CORS list, the host check, the 404 and the security
headers. They read the shared reader from `HAC_CORE_DIR` and skip that suite if
it is not present.

## License

MIT. See `LICENSE`.
