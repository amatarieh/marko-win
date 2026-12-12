# Slate: security note

Slate is the board tool at `https://notes.marko.win`, run by the `markoNotes`
service on `127.0.0.1:9040`. This note lists the controls in the code, so the
next reader does not have to infer them.

## The account

- One account, name `marko`, no registration route and no sign-up page. The
  login form is the only entry point.
- Only a salted scrypt hash is stored, at
  `C:\ProgramData\marko-win\notes\login.json` (N=16384, r=8, p=1, 32 byte key,
  16 byte salt). The password is never written to the repository, the log, a
  response or a command line. `tools/make-notes-login.mjs` reads it from
  `MARKO_NOTES_PASSWORD` and writes only the record.
- The name compare and the hash compare are constant time. A wrong name still
  runs one scrypt call, so a wrong name and a wrong password take the same time
  and get the same answer.
- Per address: 5 login attempts a burst, 20 in ten minutes. Per account: five
  failures inside ten minutes lock the account for fifteen minutes, from every
  address. Both answers carry `Retry-After` and no field detail.

## The session

- 32 random bytes for the session id and 24 for the CSRF token.
- Cookie `slate_sid`: `HttpOnly; Secure; SameSite=Strict; Path=/`, with
  `Max-Age` for the 24 hour absolute life. An idle session ends after 12 hours.
- The cookie is signed with HMAC-SHA256 over the id, using a 48 byte secret in
  `C:\ProgramData\marko-win\notes\session-secret`. The signature is checked in
  constant time before the id is looked up.
- Sessions live in server memory, so a restart ends them. A new sign in clears
  every earlier session, and sign out clears them and sends `Max-Age=0`. A
  copied cookie is therefore useless after either.
- Every state-changing request needs the `x-csrf` header to match the token of
  the live session. A missing or stale token is `403`.

## Requests

- `Host` must be `notes.marko.win`, `localhost` or `127.0.0.1`; anything else is
  `421`. An `Origin` header must be one of the three known origins; anything
  else is `403`.
- Writes take `application/json` (`415` otherwise) inside a hard 64 KiB cap
  (`413`), with 512 KiB for an import. A read route never changes data.
- Rate limit per client: 80 requests a burst, 1200 in five minutes for reads;
  40 a burst, 400 in five minutes for writes. The client key is the peer
  address, or Cloudflare's `cf-connecting-ip` and only from the loopback
  tunnel, so no client can reset a limit with a header it controls.
- Every limit is per field and enforced on the server: board 40, lists 30,
  cards 500 a list, checklist 100, labels 12 a board, comments 300 a card,
  activity 2000.
- A card cannot move into a list of another board. An unknown label id is
  dropped, not trusted.

## Output and transport

- Every response carries a CSP with `default-src 'none'`, `script-src 'self'`,
  `style-src 'self'`, `connect-src 'self'`, `base-uri 'none'`,
  `form-action 'none'` and `frame-ancestors 'none'`, plus `nosniff`,
  `no-referrer`, `DENY` framing, a permissions policy and HSTS.
- There is no inline script and no inline style. The page is built with DOM
  nodes and `textContent`; a card title is data, never markup.
- The service binds `127.0.0.1` only. The Cloudflare tunnel is the only public
  path, and the port is never exposed.

## Data at rest

- `C:\ProgramData\marko-win\notes\notes.json`, `login.json` and
  `session-secret` live outside the repository and are git ignored.
- The install script gives `NT AUTHORITY\LocalService` modify on the folder,
  read on the login record, and nothing to other users.
- Writes go to a temporary file and are renamed into place, so a crash cannot
  leave half a file. The service flushes on stop.

## Not covered

Slate is for one person. There is no second account, no sharing, no roles and
no multi-factor step. If it ever needs more than one person, the session and
ownership model has to be extended first.
