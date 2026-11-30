# Security model

Agent Control is a single-operator, local-first control plane. This is the honest
description of what is and is not defended.

## Trust boundaries
- The Node server (`src/server.js`) is the only component with database access.
- The dashboard (browser) and the local agent (`agent/agent.mjs`) are clients.
- Model-provider output is **untrusted data**, never authority. It can never
  reach a publication or filesystem tool. Every bot has basic access with no
  grant: it may open a web page and read a connected app (`BASIC_ACCESS` in
  `shared/asks.js`), unless the owner set that site or account to Ask each time
  or Deny, or switched **Browse and read without asking** off. A delete or
  payment asks the owner unless a grant says Always allow. A send, post or
  connector write asks the same way, except under **Hands-off**, which a new
  install starts on: with it, those go without asking in a run that has read
  nothing from outside (no page, connector result, private read or event body)
  and whose chat carries no recent reply from a run that did, nor memory (a
  chat recap or a rule) written from one. The owner-only switch **Also after a
  bot has read outside content** (`state.handsOffOutside`, off by default,
  `POST /api/permissions/hands-off-outside`) lets Hands-off cover those runs
  too; an explicit Deny or Ask each time still wins, and payments and deletes
  still ask. The Balanced and Careful presets switch both off. Once a run has read private data (mail, files, a connector) a page
  on a site with no Always allow asks again. Pages run on a paired local agent
  (or this server's own browser), under the device-side allowlist and
  private-address proxy, in one shared browser profile the owner signs in to.
  A human check (CAPTCHA) is handed to the owner, never solved. A bot given
  `subagent.spawn` may spawn a helper model, which holds no permissions and no
  tools at all: it cannot reach a page, a post or the network.

## Connected accounts
This product does not OAuth into X or any other platform.

- **X.** There is no X integration and no X credential. A bot reads an X page like any other page, through the shared browser; X is an ordinary site for the bot browser: click and type are allowed, and a click on Post asks unless the owner set Always allow for posting on x.com.
- **AI providers.** Optional bring-your-own key. Keys stay on the server. Provider output is untrusted data.
- **Web Push.** A browser subscription on a secure origin, not a social login.
- **Email.** The notification channel can submit over SMTP directly (`SMTP_HOST`, with `STARTTLS` required by default) or POST JSON to an `EMAIL_RELAY_URL` gateway. Neither reads a mailbox: there is no IMAP and no inbound mail. Credentials and the relay token are only ever sent to a verified TLS peer.

## Authentication & authorization
- Multi-user accounts with server-side, revocable sessions (`src/auth.js`).
- Roles: `viewer < member < admin < owner`. Every route is registered with the
  access it needs (`public`, `agent`, or a least role) in `src/router.js` and
  `src/routes-*.js`. `tests/authz-matrix.test.js` exercises the matrix
  (anonymous 401, wrong role 403, escalation blocked).
- CSRF: the session cookie is `HttpOnly` + `SameSite=Strict`, and `checkOrigin`
  rejects cross-origin writes (403).
- Sign-in is rate-limited before the request body is read: 8 attempts / 15
  minutes per client address and per address+account, and 32 per account across
  addresses (`LOGIN_ACCOUNT_ATTEMPTS = LOGIN_ATTEMPTS * 4` in
  `src/routes-public.js`; the looser account bucket still cuts off guesses spread
  over many addresses). `POST /api/auth/forgot` allows 8 per account. Behind `TRUST_PROXY=1` the client address is the rightmost
  `X-Forwarded-For` hop, which is the one the proxy wrote. `POST
  /api/auth/reset` consumes a one-hour, single-use token. The
  server prints that token to the console unless `RESET_TOKEN_CONSOLE=0`.
- Owner sign-in with Google (`src/google-owner.js`): only when `OWNER_EMAIL`,
  `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set. OpenID Connect code flow with
  PKCE, a single-use `state` bound to an `HttpOnly` cookie, and a `nonce`. The
  id_token comes straight from Google's token endpoint over TLS; its issuer,
  audience, expiry, nonce, `email_verified` and address (`OWNER_EMAIL`, any case)
  are checked before a session for the first workspace's owner is made. Every
  failure lands on one message; the reason is logged. The start is rate-limited
  per address. No password is generated: an owner without `DASHBOARD_PASSWORD`
  has none until one is set, and only an account with none may set one without
  the current password.

## What each role is trusted with
Routes and their least role are in `src/routes-*.js` (registered through
`src/router.js`). In one workspace:

- **Viewer** reads: the workspace state, chats, runs, memory, activity, the
  connector and stored-credential lists (names, never values), and attachments.
  A viewer manages only their own account: password, sessions, push and
  notification settings.
- **Member** runs the bots. A member can send in any chat and start threads,
  runs and schedules (`POST /api/groups/:group/chat`, `/api/threads`,
  `/api/tasks`), continue, plan or stop a run, and attach files. Those runs use
  the workspace's connected apps and its signed-in shared browser as the bots'
  basic access allows, so a member can have a bot read the owner's connected
  mail or a site the owner is signed in to; anything that sends, posts, deletes,
  pays or writes still waits on an admin's answer unless an Always allow
  already covers it. A member can watch a bot's
  browser live (`GET /api/browser-live`), but not take it over. A member also
  creates, edits and deletes bots (job, settings, `permissions`, model choice)
  and edits memory and templates.
- **Admin** decides what leaves the app: answers asks (`POST /api/asks/:id`),
  sets Always allow / Ask each time / Deny rules (`POST /api/grants`, payments
  included: Ask each time or Deny for any site, Always allow for one bot on one
  site from the ask card), switches basic access and limits, pauses everything,
  takes over and drives the browser, and manages providers, connectors, paired
  devices, users, retention and stored credentials (a reveal is logged).
- **Owner** alone applies the Careful / Balanced / Hands-off presets and their
  undo (`POST /api/permissions/preset`, `/restore`), switches **Also after a
  bot has read outside content** (`POST /api/permissions/hands-off-outside`), takes a backup and
  restores one (`GET /api/admin/backup`, `POST /api/admin/restore`), manages the agent's own MCP servers, and renames or deletes
  the workspace.

Because a member's run reads what the workspace is connected to, give member
access only to people you would let read the owner's connected accounts.

## Secrets
- `.env` is git-ignored and loaded at startup by `src/env.js`. Never commit or
  print secrets.
- Stored secrets (paired-agent secrets, credentials) are AES-256-GCM encrypted
  under a master key: `MASTER_KEY`, else a `0600` keyfile beside the database
  (`src/vault.js`). A corrupt keyfile is **never** silently overwritten — the
  server refuses to boot rather than rotate the key and brick the data.
- AI provider keys are read only on the server; the browser never sees them.
- **Secret fields on a page.** A password field, a field whose `autocomplete` names a one-time code or a card
  (`one-time-code`, `cc-number`, `cc-csc`, `cc-exp*`), and anything inside an element the page's author tagged
  `data-agent-secret` is secret (`agent/page-secrets.mjs`), as is the field the owner typed a secret into, which the
  device tags first. A secret field is never named by what it holds, its value is `[hidden]` wherever it shows in
  page text, and a bot never types into one: it is refused and told the owner signs in. The owner types a
  password or code through the masked Password and Code fields in the Computer view and the takeover sheet, which
  send the text marked `secret`. The server accepts that only over HTTPS, through a trusted proxy (`TRUST_PROXY=1`)
  that says it spoke HTTPS, or from the computer that runs the app, and refuses it with a 403 otherwise. A plain-HTTP
  proxy on this host voids the loopback exemption: the request then carries forwarding headers or an `Origin` that is
  not `localhost`, `127.0.0.1` or `[::1]`, and the `Origin` check refuses it. With `TRUST_PROXY=1` the "from this computer" path is off: only the forwarded
  `X-Forwarded-Proto: https` counts (`secureRequest` in `src/http.js`). Never put a plain-HTTP proxy in front
  of this server for secret input. The field rule stops at the field, so the device and the server's takeover also remember what
  the owner typed in secret, per tab and in memory only (never written to disk, a log or a backup; the 50 most recent
  strings), and scrub it by value from every capture, action result, takeover view, error text and tab status before it
  leaves, in any letter case and percent-encoded (`scrubTyped`), so a site that echoes it in a title, an address or a
  field it draws again after navigating shows `[hidden]`. The page's secret text fields are emptied when the owner
  hands back; a clear after a submit was dropped, since it can blank a password before a slow or captcha submit has
  read it. The device path's live view is pixel frames, which cannot be scrubbed: a page that prints the value in
  plain text is visible to the owner who is watching it, and the frames are not given to a model.

## Data at rest
- The store is SQLite (`src/sqlite-store.js`, `node:sqlite`) with a migration
  ledger. A database whose schema version is newer than the build knows is
  refused at boot, with both versions in the message, instead of being opened
  against columns this build cannot write correctly.
- `src/store.js`, the older JSON store, is gone. A `state.json` written by 0.6
  is imported once (and a corrupt one is moved aside, not crash-looped) and then
  left beside the database.

## Publishing: the owner's choice, through the ask check
- Publishing without asking is the owner's choice, never the app's or a
  model's. `shared/contracts.js` `ACTIONS` contains no publish/post action, so
  no bot contract grants posting by itself: every send, post or connector write
  goes through the ask check, and it asks unless one of the owner's own
  switches covers it: Hands-off, an Always allow for that bot and site, or a
  goal's Send without asking. An explicit Deny or Ask each time rule always
  beats those broader switches.
- Every model output is validated against the bot's declared output contract
  before a handoff (`assertContractOutput`), so a bot cannot smuggle an
  unexpected payload forward.
- A delete or payment click asks the owner unless they set Always allow for
  that bot on that site; a payment Always allow is confirmed first. A send or
  post click asks the same way, except under Hands-off (on for a new install)
  in a run that has read nothing from outside. An event-started run, any run
  that has opened a page or read a connector, and any run handed a recent reply
  from such a run in its chat or memory written from one, asks, unless the owner
  turned on **Also after a bot has read outside content** (`handsOffOutside`).
  A goal's Send without asking also covers such runs, and a goal bot's own
  chat follows its goal; Careful turns it off for every goal.
  `tests/prompt-injection.test.js`, `tests/owner-choices.test.js`,
  `tests/permission-hands-off-outside.test.js` and
  `tests/permission-goal-rules.test.js` lock this in.

## Local agent protocol
See [`docs/AGENT-PROTOCOL.md`](docs/AGENT-PROTOCOL.md). Requests are HMAC-signed
over method, path, timestamp and body hash; a timestamp window plus a per-agent
replay cache reject replays; agents run only permission-gated task kinds.

## Known limitations
- Hands-off tracks outside text by where it enters a run: an event body, a
  page, a connector result, the recent replies of the run's chat, and the
  memory its bots and any teammate it consults are handed (a recap, a rule or a
  summary a tidy-up pass wrote from such text is marked, and so is a run handed
  one). When retention removes a run, or its page requests age out, the mark
  moves to the run or to its replies, which are kept. Text the owner types or
  attaches is the owner's own and is not marked; the tracking is a rule for
  Hands-off, not a content filter, and the owner can lift it with **Also after
  a bot has read outside content**. Turn Hands-off off for a bot whose sends
  must always be seen first.
- The `claude` and `codex` CLIs, Chrome and stdio MCP servers that the device
  starts get only an allowlisted environment (`agent/child-env.mjs`), so the
  server's keys and OAuth client secrets do not reach them. The device process
  the server starts itself (`src/local-agent.js`) gets the same list plus its
  own `AGENT_*` and `BROWSER_*` settings and the CLI sign-in names
  (`deviceEnv`). Chrome is driven over
  `--remote-debugging-pipe`, so no DevTools port is open to other local
  processes.
- Workspaces are separated by database file, and a session can only reach the
  workspace it is in. An owner of the first workspace administers the
  installation; this is not a boundary between mutually hostile tenants, who
  would still share one process, one vault key and one AI provider key.
- The local agent executes only permission-gated kinds: `http.check`,
  allowlisted `browser.capture`, and `browser.action` (click, type, read
  steps) granted per device. With `AGENT_BROWSER=1` capture and action run in
  one real Chrome with a saved profile (`browser-profile/`, mode 0700) that
  every bot without a browser account shares, so a site the owner signed in to
  there is signed in for each of them; a bot that signs in as a browser account
  uses that account's own context instead. A click that sends, posts or pays runs only after the ask for it
  was answered (or an Always allow covers it).
  A spawned sub-agent is a model call, not a client: it never sees a token, a
  device or a request queue.
- A browser account's cookie jar is as valuable as a password. A jar is
  `browser-accounts/<id>.jar` next to the local agent's config (or in
  `AGENT_BROWSER_ACCOUNTS`), in a folder of mode 0700, each file mode 0600. It is
  AES-256-GCM under a key derived with HKDF from the computer's pairing secret
  and bound to its account id. It never leaves that computer: the server keeps
  only each account's name, site and computer, and the state the computer
  reports, never a cookie. It is not in `npm run backup`, and the agent wipes it
  when the account is deleted or the computer pairs with another server. The key
  protects a copied file, not a compromised server: the server holds the pairing
  secret (encrypted in its vault) and could derive the key, and so can anyone who
  can read the agent's config on that computer. Treat a jar like a password
  file: keep the folder out of your own backups and do not share it. A bot's
  account is the owner's setting and never comes from model text, a bot with an
  account never runs in the server's own browser, and the computer checks the
  account before every step. A site that keeps its sign-in outside cookies is
  signed out again after a restart. Re-pairing the same computer keeps its jars
  only when it proves it held the old secret.
- TLS: for anything beyond loopback, terminate HTTPS at a reverse proxy
  (recommended) or set `TLS_CERT` and `TLS_KEY` together for in-process
  HTTPS. HSTS, startup validation and `docs/DEPLOYMENT.md` cover the rest.
- Model providers are third-party and optional; treat their output as untrusted.
- A saved provider, an HTTP MCP server and the sign-in addresses an MCP server
  names may be a public host or this machine, never another private,
  link-local or metadata address (`AGENT_ALLOW_PRIVATE=1` lifts that). Each
  call resolves the name once, checks every address and connects to the
  checked one (`guardedFetch` in `src/reach-guard.js`), so a name rebound after
  the check is not used. The environment's own `AI_BASE_URL` is the operator's
  and is not checked.

## Reporting
Open an issue with reproduction steps. Do not include secrets or live tokens.
