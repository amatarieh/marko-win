# marko.win / api.marko.win / status.marko.win / tester.marko.win / alerts.marko.win

Five sites, five Node processes, five Windows services. No build step, no
framework, no npm dependencies.

| Service | Port | Host | What it serves |
| --- | --- | --- | --- |
| `markoWin` | 8080 | marko.win | The public repositories page |
| `markoApi` | 9022 | api.marko.win | The API index, docs and JSON API |
| `markoStatus` | 9025 | status.marko.win | The live status page |
| `markoTester` | 9030 | tester.marko.win | The password-protected test panel |
| `markoAlerts` | 9035 | alerts.marko.win | Push, Discord and webhook alerts |

Each service has its own process, port, log file, environment and automatic
restart. A crash or a stop in one does not stop another. Every process listens
on `127.0.0.1` only; the Cloudflare tunnel is the only way in.

## Architecture

```text
browser -> marko.win:8080          /  and  /api/repos
browser -> api.marko.win:9022      /, /docs, /v1/*
browser -> status.marko.win:9025   /, /v1/status, /v1/services/<key>
browser -> tester.marko.win:9030   /, /login, /api/force, /api/clear, /api/logout
browser -> alerts.marko.win:9035   /, /login, /api/overview, /api/config, /api/rules, /api/rules/delete, /api/subscribe, /api/inbound, /api/test, /api/test-all
```

The status service checks the public names:

| Row | Check |
| --- | --- |
| github api | `https://api.marko.win/v1/github/repos` |
| marko.win | `https://marko.win/` |

It has no access to the other processes' memory. If one process stops, its row
turns down while the status page itself keeps serving.

The test panel writes temporary display overrides to
`C:\ProgramData\marko-win\data\overrides.json`. The status service reads that
file on every request. An override has a state and an expiry time; when the
time runs out the file is ignored and the real check is shown again. The real
check keeps running while the override is live, so the page can show the real
state immediately after expiry.

## Routes

### Port 8080, marko.win

| Method | Path | Answer |
| --- | --- | --- |
| GET, HEAD | `/` | Repositories page |
| GET, HEAD | `/health` | A small `{ "ok": true }` answer |
| GET, HEAD | `/api/repos` | Repository list from the API |
| GET, HEAD | `/site.css`, `/overlay.js`, `/portfolio.js`, `/favicon.svg`, `/favicon-32.png`, `/assets/figtree-latin.woff2` | Shared and page assets |

### Port 9022, api.marko.win

| Method | Path | Answer |
| --- | --- | --- |
| GET, HEAD | `/` | API index |
| GET, HEAD | `/docs`, `/docs/`, `/docs.html` | API docs |
| GET, HEAD | `/status` | `302` to `https://status.marko.win` |
| GET, HEAD | `/v1/health` | A small `{ "ok": true }` answer |
| GET, HEAD | `/v1/status` | The two public checks |
| GET, HEAD | `/v1/services/<key>` | Detail for one row, `404` for an unknown key |
| GET, HEAD | `/v1/github/repos` | Repository list, `502` when GitHub fails and no copy exists |

### Port 9025, status.marko.win

| Method | Path | Answer |
| --- | --- | --- |
| GET, HEAD | `/` | Status page |
| GET, HEAD | `/health` | A small `{ "ok": true }` answer |
| GET, HEAD | `/v1/status` | The three public checks, with any live override applied |
| GET, HEAD | `/v1/services/<key>` | Detail for one row |

Both sites return `405` for other methods, `413` for a request body, `421` for
an unknown `Host` and `403` for an unknown `Origin`.

## Test panel

`tester.marko.win` is the fourth service, on port 9030.

- One password. Only a salted `scrypt` hash is stored, outside the repository,
  in `C:\ProgramData\marko-win\tester\login.json`. The file is readable only by
  `SYSTEM`, `Administrators` and the service account. The services run as
  `NT AUTHORITY\LocalService`, never as an administrator.
- Login is limited to 5 tries per 15 minutes per address, then a 15 minute
  lockout. A wrong password gets one sentence and never says which part failed.
  The hash comparison uses `crypto.timingSafeEqual`.
- A successful login sets `tester_session`: `HttpOnly`, `Secure`,
  `SameSite=Strict`, 32 random bytes, 30 minutes idle. The session itself lives
  in memory, so a restart signs everyone out.
- The tester has its own strict CSP, `form-action 'self'`, no framing, and no
  inline script.
- The panel lists `github api`, `marko.win` and `alerts`. For each row: `up`, `degraded`,
  `down`, `unknown`, a seconds field and `stop`. A live line shows the service,
  the forced state and the seconds left.
- The panel never changes GitHub data, a service, the tunnel or DNS. It only
  writes the display override file.

### Set the password hash

The hash file is not in git. Create it once on the service machine. The helper
reads the password from stdin and writes the salted `scrypt` file; it prints
only the path:

```powershell
$s = Read-Host 'Tester password' -AsSecureString
$b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
$plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)
$plain | node tools/make-tester-hash.mjs
[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b)
Remove-Variable plain
```

Then restrict the folder:

```powershell
icacls C:\ProgramData\marko-win\tester /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' 'NT AUTHORITY\LocalService:(OI)(CI)M'
```

Never put the plain password in the repository, a log, an error message or a
chat.

## Alerts

`alerts.marko.win` is the fifth service, on port 9035. It watches `github api`
and `marko.win`, the API, status, tester and alerts health routes, the System
event log for power changes, the listening process on each service port, and
free disk, memory and sustained CPU.

The event catalog has 76 kinds across service state, power, resources,
processes, data, security and digests. Each kind has a lower case label, a
default level of `info`, `warn` or `critical`, and its own switch on every
channel. The page can also set levels in the history filters. Three kinds are
made by the engine itself: `alert_group`, `alert_digest` and `alert_suppressed`.

- Discord receives one rich embed per event: a state colour, a lower case
title, a one sentence description, ordered fields, a footer with host, level
and event id, and the embed timestamp. Fields are trimmed or dropped to stay
inside Discord's 25 field and 6000 character limits, so a request never fails
for being too large. The custom webhook receives the same fields as plain JSON.
- Power events are read with the built-in Windows PowerShell `Get-WinEvent`:
  kernel power loss, dirty and unexpected shutdown, planned restart and
  shutdown, sleep and resume. No extra package is needed. Boot and 1, 7 and 30
day uptime milestones are also reported.
- A state change makes one event. Down, degraded, up and unknown are separate.
  Slow responses, rising latency, flapping, HTTP code changes, version changes
  and deploy finishes add detail without replacing the state change.
- Frequency rules ignore an event when one kind fires too often. A rule names a
  kind (or any), a channel (or any), an optional service, a maximum count, a
  rolling window in minutes and an optional cooldown in minutes. It can count
  each service apart or all services together, and it can send one summary at
  the end of the window. A suppressed event is never sent to a channel, but it
  stays in the history with the rule, the count and the first and last time.
  Two rules are on by default: `repeat guard` (one per service per five
  minutes) and `burst guard` (more than eight of one kind in ten minutes).
  Neither can mute a critical event. A rule only does that when its
  `critical` switch is on, and the page then shows `critical muted`.
- A burst of related events is grouped into one message for the channel, and a
  digest can replace instant messages per channel, for example one message
  every 60 minutes. Quiet hours per channel hold non critical events until the
  window ends and then send them as one message. Critical events always send.
  Events that wait are marked `queued` in the history.
- Channels are browser Web Push with VAPID, a Discord webhook and any JSON
  webhook with a method and an optional shared-secret header. Each channel has
  its own switch and event-kind list. One failed channel does not stop another.
  A failed delivery is recorded as an event and is not allowed to stop checks.
- Thresholds and intervals save on the server: disk free, memory, sustained
  CPU, check interval, slow response, latency rise, flap count and window,
  packet loss and uptime milestones.
- Mute and snooze work per kind and per channel, with a timed maintenance
  window that silences everything except `critical` events.
- The last 500 events stay in the data folder, newest first, with their level,
  their state (`sent`, `grouped`, `queued`, `suppressed`, `summary` or
  `blocked`) and the channels that received each one. The history filters by
  level, service, kind, channel, state, time window and free text. A row for a
  suppressed event shows the rule that matched and opens that rule for a
  change.
- The overview section shows the service states, the open alert count, the
  suppressions of the last 24 hours, what each channel delivered since the
  restart and the events that wait now.
- Rule changes are available at `POST /api/rules` and `POST /api/rules/delete`
  on the alerts service, as a session with a CSRF token or with the inbound
  secret in `x-alerts-inbound`. The public API mirrors them at
  `POST /v1/alerts/rules` and `POST /v1/alerts/rules/delete`, and the read
  routes are `GET /v1/alerts/rules`, `/v1/alerts/overview` and
  `/v1/alerts/history`.
- `POST /api/inbound` takes an authenticated, CSRF checked JSON body with
  `kind`, `service`, `state`, `level`, `message` and optional `fields` for a
  custom check or inbound alert.
- The six digit PIN is stored as the same salted `scrypt` hash as the tester,
  copied to the alerts data folder. Five wrong tries are refused; the sixth
  locks that address for 15 minutes. Wrong PIN, lockout and a new client
  address are recorded as security events. The VAPID private key, webhook URLs,
  header value and history stay outside the repository. Saved URLs are shown
  masked.
- The page uses the shared stylesheet and is full width on a desktop and one
  column on a phone. The browser subscribes from the push card; the service
  worker shows the notification when the page is closed.

`node tools/smoke-alerts.mjs` starts the alerts service on port 9036 with a
temporary data folder and a local webhook mock, sends a burst of six events,
and checks that two are queued, four are suppressed and one summary arrives.
It reads and writes nothing outside the temporary folder.

Data lives in `C:\ProgramData\marko-win\alerts`. The four older services and
their ports are not changed by `install-alerts.ps1`. The example alert config is
`alerts/config.example.json`; every value is a placeholder. The runtime config
is not in git. `api/apis.json` is also ignored; use `api/apis.example.json` as
the template.

## Windows services

`install-services.ps1` installs the first four services through `service/nssm.exe`.
`install-alerts.ps1` installs only the fifth, `markoAlerts`, and leaves the
four older services running.
It creates the data, tester and log folders, removes inherited ACLs, sets each
service to start automatically and sets recovery to restart three times at
5 second intervals.

```powershell
# PowerShell as Administrator
.\install-services.ps1

Get-Service markoWin,markoApi,markoStatus,markoTester
Restart-Service markoWin -Force
Restart-Service markoApi -Force
Restart-Service markoStatus -Force
Restart-Service markoTester -Force
```

Do not use `nssm restart`: it can leave a service in `Stop Pending`. Use
`Restart-Service`.

### Environment per service

| Service | Variables |
| --- | --- |
| markoWin | `MARKO_ROLE=marko`, `MARKO_PORT=8080`, `MARKO_LOG=C:\ProgramData\marko-win\logs\marko.log`, `MARKO_DATA_DIR=C:\ProgramData\marko-win\data` |
| markoApi | `MARKO_ROLE=api`, `MARKO_PORT=9022`, `MARKO_LOG=...\api.log`, `MARKO_DATA_DIR=...\data` |
| markoStatus | `MARKO_ROLE=status`, `MARKO_PORT=9025`, `MARKO_LOG=...\status.log`, `MARKO_DATA_DIR=...\data` |
| markoTester | `MARKO_PORT=9030`, `MARKO_LOG=...\tester.log`, `MARKO_DATA_DIR=...\data`, `MARKO_TESTER_DATA=C:\ProgramData\marko-win\tester` |
| markoAlerts | `MARKO_PORT=9035`, `MARKO_LOG=...\alerts.log`, `MARKO_DATA_DIR=...\data`, `MARKO_ALERTS_DATA=C:\ProgramData\marko-win\alerts` |

`MARKO_GITHUB_TOKEN` is optional and machine-wide. It is read by the API
process only, never written to disk or returned in a response. Copy
`.env.example` to `.env` on the machine and replace every placeholder. Never
commit `.env`.

The services use the built-in `NT AUTHORITY\LocalService` account. The install
scripts grant that account read and execute on the code, and write only on the
log and data folders. The services bind to `127.0.0.1` only. The Cloudflare
tunnel is the only public path.

## Security checks

Every response carries a strict Content-Security-Policy without inline script
or a wildcard, `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`,
`Permissions-Policy` and `Strict-Transport-Security`.

POST routes check the body type and a hard size limit. They answer `415` for a
wrong type and `413` for an oversized body. The PIN, test, inbound and state
change routes have per-address limits. A client cannot reset a limit with
`X-Forwarded-For`; only Cloudflare's address header is trusted, and only from
the loopback tunnel.

Sessions use 32 random bytes, rotate on sign in, end on sign out or after 30
minutes idle, and carry a CSRF token for every state change. The PIN and the
inbound secret use constant-time compares. Webhook URLs, header values and
inbound secrets are masked in responses and scrubbed from logs. Logs keep the
first part of an address only.

Custom checks and `/api/inbound` never fetch a URL. A URL in an inbound event
must resolve to a public address; loopback, link-local and private ranges are
refused. Webhook delivery has a timeout and never stops the other channels.

The event history, VAPID pair, PIN hash, channel secret, internal token and
inbound secret live in `C:\ProgramData\marko-win\alerts` and are git ignored.

```bash
npm ci
npm test
npm run audit
node tools/secret-audit.mjs
```

`npm run audit` fails on a high or critical advisory. `tools/secret-audit.mjs`
reads the tracked tree and every blob in history. It prints only the path, the
line and the kind of match. A clean run names the number of files and history
blobs checked.

### Logs

| File | Writer |
| --- | --- |
| `C:\ProgramData\marko-win\logs\marko.log` | markoWin |
| `C:\ProgramData\marko-win\logs\api.log` | markoApi |
| `C:\ProgramData\marko-win\logs\status.log` | markoStatus |
| `C:\ProgramData\marko-win\logs\tester.log` | markoTester |
| `C:\ProgramData\marko-win\logs\alerts.log` | markoAlerts |
| `*-stdout.log` | nssm, crash text only |

Each process rotates its own log at 256 KiB and keeps one older copy.

## Isolation check

Stop one service at a time and confirm the other services still answer:

```powershell
Stop-Service markoWin -Force
# api.marko.win, status.marko.win and tester.marko.win must still answer
Start-Service markoWin
```

Repeat for `markoApi`, `markoStatus` and `markoTester`. Check the local port
when a public route is being changed independently:

```powershell
(Invoke-WebRequest http://127.0.0.1:9025/ -Headers @{Host='status.marko.win'} -UseBasicParsing).StatusCode
```

For an automatic restart check, end the service's `node.exe` process. nssm
starts it again and the port answers within a few seconds.

## Cloudflare

The tunnel stays on this machine. The routes are:

| Host | Local service |
| --- | --- |
| marko.win | `http://localhost:8080` |
| api.marko.win | `http://localhost:9022` |
| status.marko.win | `http://localhost:9025` |
| tester.marko.win | `http://localhost:9030` |
| alerts.marko.win | `http://localhost:9035` |

The status route must point to 9025. If it still points to 9022, the API
process answers `421` for the status host and the public status page is down
even though port 9025 is healthy. Check with:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://status.marko.win/
```

## Run locally

```bash
node server.mjs                  # MARKO_ROLE defaults to marko, port 8080
MARKO_ROLE=api node server.mjs      # port 9022
MARKO_ROLE=status node server.mjs   # port 9025
node tester/server.mjs              # port 9030
```

On Windows, `start.cmd` starts one role. Do not run a role while its Windows
service is running: the port is taken.

## Tests

```bash
npm test
node tools/secret-audit.mjs
```

The suite covers the two status rows, detail rows, override expiry, the alert
state changes, cooldown, masking, message bodies, VAPID encryption and the
shared security helpers. It does not touch the network.

## Known limits

- The status page checks when a request arrives and keeps the result for 30
  seconds; it is not a 24/7 monitor.
- GitHub data is a fixed set of two accounts, hidden forks, 60-second cache.
- The tester session store is in memory and is lost on restart.
- No in-process TLS; Cloudflare terminates TLS.

## License

MIT. See `LICENSE`.
