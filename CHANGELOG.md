# Changelog

## Unreleased — personal bot platform

X-engage is gone. The app is now a local-first personal bot platform: one owner,
a primary bot named Atlas in a Home group, other bots in groups, group runs with
handoffs, bring-your-own-key AI providers, memory, a paired local agent for
browser tasks, and accounts, workspaces and backup.

### Removed
- **The X-engage workflow.** Capturing X posts as candidates, AI-drafted
  replies, source evidence, approve/schedule/post-ready drafts, reminders, the
  voice and timing settings, and the demo sample posts are removed, along with
  the code and tests behind them.
- **The Chrome capture extension and the capture token.** `extension/`,
  `POST /api/capture` and the **Copy capture token** action are gone.
- **X home-feed reading.** A bot can no longer file a read-only home-timeline
  request. Reading a page is the opt-in `browser.use` request only.
- **The X surfaces in the interface and in the Pages demo.** The draft cards,
  Posts found, Reminders and Voice and timing sections, and the X routes in
  the browser-local engine are removed; the Pages demo answers the same
  group-chat and run routes the server does.
- **The X routes and tick on the server.** The draft routes, the scheduler's
  draft release and `makeDraft` are removed.
- **The X database tables.** Schema v11 drops them. A backup made before this
  change (schema v10 and earlier) still restores.
- **The per-bot permission checkboxes and the "run without asking" choice.**
  Grants replace them: no screen sets a bot's `permissions` or `browserApproval`
  any more (an old permission is still honoured and shown read-only).
- **The old chat list, chat info panel, You pages and group-settings UI**
  (`shared/ui-panel.js`, the new-bot and new-group sheets, the pipeline editor
  and the runs panel). Their work moved to the profile, Settings and the
  thread.

### Added
- **A goal can send through the browser.** An outbox item may now name a
  trusted skill — `{"skill": {"id": "reply", "version": 1, "params": {"sku": "AB-12"}}}` —
  instead of only a connector call. At its lane's slot the app opens the skill's
  page on the owner's own computer, through the browser account the item was
  approved for, and runs the saved steps. Before any step the device reads the
  skill's **check** sentence on the page; a page that no longer fits the skill
  acts on nothing and the item fails with one line. After the last step it reads
  the same sentence again, and only that second reading makes the item **sent** —
  a step that ran without its proof is **unknown**, never resent, exactly like a
  send whose reply was lost. Steps name their control by meaning (words, not a
  position), so a small site change does not break a saved skill. None of it is
  sayable from model text: `by`/`find`/`save`/`check` exist only on a run the
  server compiled from a skill **you** trusted, and only a computer reporting the
  new `skill-run-v1` feature is sent one. Drafts and blueprints refuse an action
  that could never send before it can be approved. (`shared/services.js`,
  `shared/outbox.js`, `src/outbox.js`, `src/bot-browser.js`, `agent/browser.mjs`,
  `agent/shared-browser.mjs`.)
- **Hold a reply for more.** Touch and hold a bot reply (right-click on a
  computer, or the menu key) for a popover at it: 👍 / 👎 (👎 asks what was
  wrong), Ask about this (your words under a quote of the reply, or of the part
  you selected), Copy, Try again, Share, Pin, Start a thread, Save as template
  (the question that got the reply) and, on a phone, Select text. Pinned replies
  show in a strip under the chat's header. A one-time tip says to hold a reply.
  It replaces the Copy and Teach buttons under each reply.
- **Bots learn from the chat.** A plain correction of a bot's last reply ("no,
  too long") and a 👍 / 👎 reach its next memory pass, which keeps only lasting
  preferences. What a correction taught shows in that chat as "Learned: …" with
  Undo, and a rule you switched off stays off. A 👍 / 👎 or a correction keeps
  where its reply came from: one from a run that read outside content marks the
  rules learned from it, so Hands-off still asks (even after that run is pruned,
  and for feedback kept before this). A pass that rewords a learned rule keeps
  its id, so Undo still reaches it. A switched-off rule with no long words
  ("Use USD.", or one not in Latin letters) no longer blocks every new rule, and
  stays off when a pass returns it with other punctuation.
  Start a thread opens with the question typed in Ask about this.
- **Connectors and subscriptions in Settings.** Settings → Connectors lists, adds,
  refreshes and deletes MCP servers (a web address with optional headers, or the
  name of a server on your agent), runs the Google setup form with its steps,
  redirect address and Testing note, and shows the connected account or
  Reconnect; `?google=connected|error` after sign-in becomes a toast. Settings →
  Models and keys adds a subscription (no key field) and shows each paired
  agent's `claude` and `codex` sign-in. In a chat, a connector line names the
  account, a send held for Undo carries an Undo button until its window ends, and
  a usage limit offers Switch to the provider the server named. The Pages demo
  says these need the server. A confirm sheet opened from Settings now sits above
  the Settings dialog instead of behind it.
- **Connectors (backend).** Bots reach Gmail, Drive and MCP servers through
  connectors, and every use is an ask. A hand-written MCP client speaks
  streamable HTTP from the server and stdio through the paired agent (the new
  `mcp.call` task; the program is named in the agent's own config, never sent by
  the server). Google sign-in uses OAuth with PKCE on your own Cloud client; the
  client secret and refresh token are encrypted in the vault and never returned,
  logged or backed up, and a revoked sign-in shows as reconnect. A bot writes a
  `connector` block; the connector, not the bot, says whether a tool reads or
  writes (no annotations means write), the card shows what the call would carry,
  and the result comes back as untrusted data. A send you have Always-allowed is
  held 30 seconds with an Undo, and every write that goes out is logged under
  "Left the app". Routes: `/api/connectors` (list, add, refresh, remove),
  `/api/connectors/google/setup|start|callback`, `/api/activity/:id/undo`.
- **A company of bots, in a new chats shell.** The three-pane messenger is
  replaced by a sidebar of bots on a laptop and a two-section home (Bots and
  Threads) on a phone. Each bot has a chat, a profile (job, memory, activity,
  permissions, model, team), an Edit page and a New bot page; threads are
  chats Atlas runs with whichever bots the work needs, with one live progress
  pill and a card that opens the handoffs. Settings is one page opened from the
  round avatar, with Company and Activity inside it. Faces are small
  characters that blink, sleep, read, wait and hop.
- **Pin and reorder by gesture.** Press and move (or long press) a bot to drag
  it, right-click or the menu key for its options, touch and hold on a phone,
  Alt+arrows from the keyboard. Drop on the pinned row to pin, drag a pinned
  face out to unpin, drop on a manager to move the bot to its team, drop among
  its team to reorder. The bot lifts, neighbours glide out of the way, it
  springs into its slot, and none of it moves under reduced motion. Pins and
  order are saved per person in the browser (`shared/ui-gestures.js`,
  `shared/ui-reorder.js`).

- **Ask cards, per-bot permissions and the pause banner.** A bot that needs
  something asks. The card sits in the chat where it works (and as "Needs you"
  in Atlas's chat), with the bot's waiting face above one sentence and
  Decline, Allow and Always allow for this bot; a payment offers only Decline
  and Allow, and an answered card collapses to one line. The needs-you count
  includes pending asks. Each bot's rules (Always allow, Ask each time, Deny)
  are listed on its profile and, for every bot, under Settings → Permissions,
  and change in place. While Bots running is off, a banner on every screen
  says "All bots are paused. Nothing runs until you resume." with Resume
  (`shared/ui-asks.js`).

### Changed
- **A new workspace starts with Atlas.** The first sign-in seeds a primary bot,
  Atlas, in a Home group, in place of the X-engage group and its example bots.
- **The package description** is now "Local-first personal bot platform with
  human-approved actions".
- **The docs say what a new install does.** README, SECURITY.md, AGENTS.md and
  OPERATIONS.md claimed every send and post asks by default and that events are
  limited past 60 a minute. A new install starts on Hands-off (a clean run
  sends and posts unasked; deletes and payments always ask), and the event
  route blocks an address after 20 refusals a minute. A test pins that limit.
- **Hands-off no longer sends on outside text carried in through the chat.** A
  run is handed the recent replies in its chat, so a reply written by a run
  that read a page or a connector brought that text into the next run, which
  still counted as clean and sent unasked. That run now asks before a send, a
  post or a connector write (`outsideRead` in `shared/asks.js`). Basic access,
  page asks, deletes and payments are unchanged.
- **Hands-off asks when a bot's memory holds outside text.** A tidy-up pass
  that read a reply from such a run wrote rules and a chat recap from it, and a
  later run handed them sent unasked. What such a pass writes is now marked
  (`outside`), the mark carries into later passes that read it, and a run
  handed a marked recap or an enabled marked rule asks before a send. The bot's
  profile labels those notes; editing or forgetting one clears it.
  A run whose bot, or a teammate it consulted, was handed such notes is
  marked as well (`outsideMemory`), so its replies count for the next run in
  the chat.
- **What a run read outlives its records.** Page requests past the newest 200
  and runs past the retention window were dropped while their replies stayed in
  the chat, so a later run counted those replies as clean. A dropped page read
  now marks its run (`readPages`), and a removed run marks its replies
  (`outside`).
- **The kill switch holds a schedule that was mid-run.** A recurring schedule
  that finished or failed after the owner switched everything off re-armed
  itself as queued, and the next sweep ran it again; so did a retry and a
  crashed worker's recovered lease. Each now waits as paused by the switch and
  comes back with its Resume, and the queue never claims a schedule while the
  switch is on. One resumed or retried by hand while it is on waits for it too. A weekdays or weekends schedule that ran out of retries is
  re-armed on a day its rule allows, as a completed one already was.
- **Weekdays and weekends follow the owner's calendar.** The server judged the
  day of each run on its own clock, so on a server in UTC an owner far from UTC
  had Monday's run skipped and Saturday's made. A day-rule schedule now carries
  the browser's time zone (`tz`, checked against the runtime's zone list) and
  the day is read there. Older schedules and ones without a zone keep the
  server's clock.
- **A daily or weekly time stays put across daylight saving.** A schedule
  stepped exactly 24 hours, so "every day at 08:00" ran at 09:00 after the
  clocks changed. A recurring schedule with a time of day now carries the
  browser's zone too, and each re-arm puts it back on that time
  (`keepWallTime` in `shared/schedules.js`).
- **Older schedules pick up the owner's zone.** A recurring schedule saved
  before schedules carried a zone gets the zone of the first browser that opens
  the app afterwards (`POST /api/tasks/zone`); one that has a zone keeps it.
- **Quiet hours can follow the owner's clock.** `QUIET_HOURS_TZ` (an IANA
  zone) sets the clock `QUIET_HOURS` is read on; without it the server's is
  used, as before.
- **The browser smokes run without a browser download.** When Playwright's own
  Chromium is not installed, `npm run test:ui` and `npm run test:e2e` drive the
  installed Google Chrome instead (`tests/browser_launch.py`).
- **A throwaway browser profile is removed on a busy machine too.** The local
  agent gave up after five quick tries, and a Chrome helper could write the
  directory back after a removal, so a temporary profile was left in the temp
  folder. It now retries for up to three seconds until the folder is gone.
- **Health stays up during a restore.** A restore stops the workspace's queue,
  and its last tick aged past a minute, so `/api/health` answered 503 and a
  container health check could restart the server mid-restore. A stopped queue
  now drops out of the check, and a started one counts at once.

### Kept
- **The posting guard.** A bot may read an X page through an approved
  `browser.use` request, but click and type on X are refused and the final Post
  click is always human.

## Unreleased

The JSON store is gone, one list decides what ships, and the app opens without
a network.

### Added
- **The owner signs in with Google.** Set `OWNER_EMAIL` with the Google client in `.env`, and the sign-in
  screen offers Continue with Google; only that verified address gets in. The server no longer makes up a
  random password and prints it on each boot: without `DASHBOARD_PASSWORD` the owner has none until one is
  set in Settings (**Set a password**, no current one asked) or with `npm run reset-password`.
- **A browser the app owns, so a bot can read a page with nothing paired.**
  An approved `browser.use` request now runs on the server itself when
  `AGENT_BROWSER_ALLOWLIST` is set and a Chrome, Chromium or Edge is installed
  (`BROWSER_RUNTIME=auto|server|agent`, `src/browser-runtime.js`). One child
  process serves a burst of requests, serial and closed after `BROWSER_IDLE_MS`
  without work and again when the server drains; each page gets a new, empty
  browser context, so a warm browser is never a signed-in one, and the egress
  proxy and allowlist are the same ones the paired agent uses. A paired agent
  still runs the request when the server has no browser, and the chat card says
  which of the two is doing it. Reaching it needs no library: the DevTools
  protocol over Node's own WebSocket (`agent/browser.mjs`).
- **A page reports the controls a bot can act on.** Every read returns a
  numbered list of the interactive elements a person would see (`[3] button
  Sign in`), disabled and invisible ones left out, and a step may name one by
  that `index` instead of a CSS selector — which is what makes the second step
  reliable on a page the bot has never seen. `AGENT_BROWSER_ALLOWLIST` is now
  read identically by the server and the device: entries are host names, matched
  on the host, so a trailing dot or a `:port` does not name a second site.
- **Take the page over and sign in yourself.** A page behind a sign-in, a 2FA
  prompt or a challenge is one a headless browser cannot reach, and a fresh
  empty context is exactly what makes that true. The request card now carries a
  **Take over** action that opens the page in a context the server *keeps*,
  sends the person a picture of it, and lets them click, type and navigate until
  they are through (`shared/ui-takeover.js`, `src/browser-runtime.js`,
  `agent/browser.mjs`). The same allowlist, the same egress proxy and the same
  click/type refusal on X apply to every step, so it is a way to sign in, never
  a way around the rules. **Hand back to the bot** reads the page as the person
  left it and continues the bot from there; the kept context is disposed when
  the takeover ends, so nothing the next capture opens is signed in either. A
  takeover times out on its own (`BROWSER_LIVE_MS`, `BROWSER_LIVE_MAX_MS`), and
  while one is open the runtime refuses a second takeover and a bot's own run.
- **Email without a relay.** The email notification channel speaks SMTP itself
  (`src/mail.js`, on `node:net` and `node:tls`, still no dependency): `EHLO`,
  `STARTTLS`, `AUTH PLAIN` or `LOGIN`, one recipient, one plain-text message.
  `SMTP_HOST` is enough, so a mailbox no longer needs the gateway you used to
  write yourself; `EMAIL_RELAY_URL` is still honoured and loses to `SMTP_HOST`.
  `STARTTLS` is required rather than optional — a server that does not offer it
  fails the send before `AUTH` instead of putting a password on a cleartext
  socket (`SMTP_REQUIRE_TLS=0` is the explicit opt-out for a relay on your own
  network), and certificates are never unverified. Failures keep the server's
  reply code and redact the credentials, so a retried queue task cannot leak
  anything into the notification feed.
- **A streaming answer and a reasoning model both work.** A gateway that
  answers `text/event-stream` without being asked is folded back into a reply
  for every protocol, and an error delivered as a stream keeps the provider's
  words. A `400` that asks for `max_completion_tokens` (or refuses a custom
  temperature) is retried once with that fix; anything else is reported as-is.
- **Azure's newer `/openai/v1` base.** A resource endpoint pasted that way uses
  `/chat/completions` with the model in the body and `api-version` in the
  query, while the classic `/openai/deployments/{name}` path still works.
- **A wider catalogue parser.** Rows are read from `data`, `models`, `value`,
  `result`, a nested `data.models`, or a bare array, so any
  OpenAI-compatible proxy's model list is understood.
- **One list of served files**: `shared/assets.js`. `scripts/build-pages.js` and
  `src/server.js` both import it, so a module imported by `index.html` reaches
  the Pages bundle and the Node server, or neither. `tests/assets.test.js`
  walks the import closure against it.
- **`npm run check` walks the tree**: `scripts/check.mjs` checks every `.js` and
  `.mjs` file under `src/`, `shared/`, `agent/`, `extension/` and `scripts/`
  (75 files) instead of a list kept by hand.
- **An offline shell.** The service worker caches the app shell as it installs
  and serves it when the server or the network is down; `/api/*` is never
  cached. A notification tap opens the app on the screen that message is about.
- **Per-account sign-in limit.** Sign-in and forgot password count attempts
  against the named account as well as the client address, 8 per 15 minutes
  each, so burning addresses does not buy unlimited guesses at one mailbox. A
  request that names no account does not touch an account bucket.
- **Unsaved admin typing survives the repaint** a click on the page triggers. A
  reveal used to blur the credential field on another row and drop it.
- **Five wire protocols for a provider.** A saved provider speaks
  `openai-chat` (`POST {base}/chat/completions`, bearer token),
  `openai-responses` (`POST {base}/responses`, bearer token), `anthropic`
  (`POST {base}/messages` with `x-api-key` and `anthropic-version`), `gemini`
  (`POST {base}/models/{model}:generateContent` with `x-goog-api-key` and
  `systemInstruction`/`contents`/`generationConfig`) or `azure-openai` (`POST
  {base}/openai/deployments/{deployment}/chat/completions?api-version=` with an
  `api-key` header, no `model` in the body). The ids and the preset endpoints
  live once in `shared/ai-presets.js`, so the server and the settings page
  cannot disagree. Presets cover OpenAI, Anthropic (Claude), Google Gemini,
  xAI, Groq, Mistral, DeepSeek, OpenRouter, Together, Fireworks, Perplexity,
  Cerebras, Cohere, Qwen, Moonshot, Zhipu, DeepInfra, Hyperbolic, Nebius, NVIDIA
  NIM, GitHub Models, Azure OpenAI, LiteLLM, Ollama, LM Studio, vLLM/llama.cpp,
  LocalAI, Jan and a custom endpoint; the local ones ignore the key.
- **A provider can carry custom headers and an Azure API version.** The form
  takes headers as one `Name: value` per line, up to eight, sent with every
  request and applied last (so a gateway may replace the auth header). Only the
  header names are ever listed again; the values join the key in the encrypted
  vault. Azure's version field falls back to `2024-10-21`, and the model id
  there is the deployment name.
- **`Test` proves a provider with one small call.** `POST
  /api/ai/providers/:id/test` sends a 16-token request with the stored key and
  reports the model and the round-trip time, so a wrong key or model shows up in
  the settings page instead of in a later drafting failure.
- **Saving a provider reads its own model catalogue** with the key just given
  (`GET {base}/models`; Anthropic paging on `has_more`, Gemini on
  `nextPageToken` with embedding-only models hidden; an Ollama `/v1` endpoint
  without `/v1/models` falls back to `/api/tags`). Both the chat-capable ids and
  the full list the key can see are stored, so a hidden model can still be typed
  by hand. A failed read is stored as `modelsError` and shown next to the
  provider without losing the save: a refresh keeps the last good list, and a
  changed endpoint, key, header set or API version starts a fresh one. Anthropic,
  Gemini and Azure need a concrete model id, so a fresh provider starts on the
  first model the catalogue reported rather than `auto`.
- **A provider can be edited, not only replaced.** `PATCH
  /api/ai/providers/:id` renames it, re-points it, rotates the key without
  deleting it — a blank key keeps the stored one — and changes its headers or
  API version; any of those re-reads the catalogue. The vault ciphertext is
  replaced in place and nothing secret is ever returned.
- **Protocol and keys from the environment.** `AI_API_STYLE` accepts `chat`,
  `responses`, `anthropic`, `gemini` and `azure` (aliases `messages`/`claude`,
  `google`, `openai`/`compatible`), and infers the protocol from the host when
  blank. With no base URL, `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` alone
  point the app at Anthropic, `GEMINI_API_KEY`/`GOOGLE_GENAI_API_KEY` alone at
  Gemini, and `AZURE_OPENAI_ENDPOINT` plus `AZURE_OPENAI_API_VERSION` reach
  Azure; `AI_API_KEY` and `OPENAI_API_KEY` keep working.

### Fixed
- **A display name in another script no longer breaks the address.** `From` and
  `To` were RFC 2047-encoded whole, so `Café Crème <bot@example.com>` left as one
  base64 word and some servers rejected the message while others showed an
  address nobody could route. Only the name is encoded (or quoted, when it holds
  a comma); the addr-spec stays literal.
- **A relay that advertises `STARTTLS` and refuses it no longer blocks the send.**
  With `SMTP_REQUIRE_TLS=0` the refusal falls back to the cleartext session the
  operator asked for; with TLS required it fails loudly, names the refusal and
  the way out. Neither path puts a password on the socket: no `AUTH` is sent
  before the handshake succeeds.
- **Ownership can be handed over, which the account-deletion refusal demanded.**
  Deleting your account while other members were around told you to "make someone
  else an owner", but `updateUser` refused every role at or above your own, so no
  second owner could exist and the owner of the first workspace (which cannot be
  deleted) could only leave by removing everyone. An owner may now promote a
  member of their own workspace to owner; an admin still cannot grant admin, and
  an owner still cannot demote or disable another owner.
- **The deploy recipe starts on its own first command.** `deploy/compose.yaml`
  requires `DOMAIN` and `deploy/.env.example` did not mention it, so the documented
  `cp ../.env.example .env && docker compose up -d --build` failed before building.
  `tests/deploy.test.js` now checks every variable compose requires is in the
  example, that the docs name the same copy command, and that the database lives
  in the mounted volume.
- **The test suite no longer depends on the Node version.** `shared/local-runs.js`
  and the demo take a Web Lock; Node 22 has no lock manager, so four lease tests
  failed on CI and passed locally. `tests/web-locks.js` installs the contract
  before anything from `shared/` is imported, and its own test proves the
  contract: one holder per name, a queue behind it, parallel names, release after
  a throw.
- **A tool block the model puts last keeps its closing fence.** The reply
  cleanup that unwraps a ```` ```markdown ```` answer also stripped a trailing
  closing fence, so an `ask` or `create-bot` block that ended the reply arrived
  unclosed at the parser. An unclosed block is plain text, so the bot's request
  silently never happened and the raw JSON reached the draft. Tool fences are
  now held back from that cleanup, and a long reply is sliced only when it
  carries no tool block (`tests/ai-protocols.test.js`).
- **The turn after a teammate answers keeps its own requests.** That turn was
  run through the control-block stripper, which threw away a `create-bot`,
  `browser` or `spawn` block the bot wrote after its question was answered, so
  asking a teammate silently disabled every other capability for that step. The
  peer's answer is still stripped (it is untrusted); the bot's own reply is only
  checked for a second ask (`tests/bot-link.test.js`).
- **A claimed batch keeps every lease alive.** One heartbeat renewed only the
  task being run, so a batch behind a slow model call looked dead to the next
  sweep and a waiting task could be executed twice. The heartbeat now renews
  every claimed task until its own turn ends.
- **A client cannot post under a run id.** A message whose id is already stored
  is skipped, and only a trusted server write of a run it executed replaces one.
  A client could otherwise reuse an id it was handed and swallow the bot's
  reply (`tests/chats.test.js`).
- **Behind `TRUST_PROXY=1` the client address is the rightmost
  `X-Forwarded-For` hop**, the one the proxy wrote; the leftmost one a caller
  invents no longer earns a fresh attempt bucket.
- **The command palette is a combobox** (`aria-controls`,
  `aria-activedescendant`, `aria-autocomplete="list"`), and an error toast is
  announced assertively while the rest stay polite.
- **Panes use `100dvh` and honour the notch and home-indicator insets**, text
  fields are 16px so iOS stops zooming on focus, and the small controls are
  44px on a coarse pointer.
- **Every untrusted URL is validated before it reaches an `href`.** The four
  sinks — a captured post's URL, an evidence link, the post a draft is about
  and the page a bot asked to open — go through `validHttpUrl`, so a
  `javascript:`, `data:` or credentialed URL never survives as a link, and a
  draft whose URL does not validate renders no link at all.
- Tests for the store's serialized `update()` path, the scheduler's ticks and
  its boot-order retention sweep, and a task re-armed from a dead process while
  a live lease is left alone.

### Changed
- **The request dispatcher is no longer the listening file.** `src/server.js`
  used to do everything at import time, so importing it opened a port and the
  dispatcher that guards every route — the anonymous-then-role check, the
  405-for-a-known-path, the static file server — had no in-process test. It now
  lives in `src/app.js` (`createApp`, `createWorkspaceStarter`,
  `processCandidate`), and `server.js` only opens the store, wires the real
  services in and listens. `tests/app-seam.test.js` drives the same handler the
  running server uses with fake requests and no socket.
- **One vocabulary for the life of a run.** The ten run statuses and the three
  lists derived from them — busy, interruptible, stoppable — were declared three
  times: in `shared/coordination.js`, in `shared/local-runs.js` as
  `LOCAL_RUN_BUSY`, and as a local `STOPPABLE` in `src/coordination.js`. They now
  live in `shared/run-state.js` and every reader derives from it, so the server,
  the Pages demo and the stop route cannot disagree about what "busy" means.
  Ending a run also goes through one helper (`endRun`), and the "deny the pages
  this run still has open and drop the device tasks they were sent as" cleanup —
  already written twice, in the restart cut and in Stop — is now `denyRunPages`,
  written once.
- **One owner for a bot turn.** The sequence that turns a single model reply
  into a bot's answer — a sub-agent round, then a peer ask, then a new-bot block
  — was written out twice, once in the group loop and again in the 1:1 route,
  and the copies had already drifted. It now lives in `src/bot-turn.js`
  (`runBotTurn`), and both callers hand it a bot and the input it was built with.
  The callers keep what genuinely differs (envelope, roster, round budgets, the
  handoff rule, and what happens to the answer); the order is owned in one
  place, so a new capability in it lands once.
- **One owner for the fence grammar.** `ask`, `spawn` and `browser` blocks were
  read with the shared fence rule in `shared/bot-link.js`, but `create-bot` had
  kept its own regex, so an unclosed final `create-bot` fence was visible text
  where the other three were real blocks. The grammar and the list of control
  fences now live in `shared/reply-blocks.js`, and all four parsers and strip
  paths call it, so whatever one accepts the others remove. The browser request
  card's permission check also now asks `canBot` like every other block instead
  of a raw `.includes` on the record.
- **"Waiting on you" is decided once.** The chat list, the chat header and the
  info panel each worked out what was blocked on a person for themselves, and
  the info panel's page count used a different rule (runs awaiting a page) from
  the header's (pending page requests), so the two could disagree. One
  `waitingOnYou(state, chatKey, runs)` in `shared/ui-model.js` now returns the
  drafts, plans, pauses, pending pages and stuck feed reads for a chat, and all
  three readers ask it and compute nothing; the chat-list badge is the plain sum
  (`totalWaitingOnYou`). The run buttons were doubled the same way — the thread's
  run note and the info panel's run card — and are now the one
  `runButtons(status, live)` rule, and the thread's stoppable list derives from
  `STOPPABLE_STATUSES` in `shared/run-state.js` instead of a second hand-written
  set. A one-to-one X chat no longer shows a drafts pill with no drafts section
  behind it. The counts and the buttons are covered by `tests/ui-model.test.js`
  rather than by regexes over the DOM modules.
- **Run following is one module, and it is tested by behaviour.** Continue,
  Start, Approve page and Decline page each wrote out the same five steps —
  turn typing on, send the decision, follow the run, turn typing off, refresh —
  and the loop that watches a server run's log is the densest UI logic with no
  DOM in it, yet it could only be checked by a regex over its own source. Both
  now live in `shared/run-follow.js`: `runWithTyping` owns the ritual (a
  Continue's POST is raced with the follow, an approve is sent first) and
  `pollRun` owns the watch, over injected pieces — the log reader, the message
  and request accessors, the append effects, the wait and the sync.
  `shared/ui-chat.js` keeps only the store-and-transport adapter. The regex
  assertions over the loop are gone, replaced by `tests/run-follow.test.js`,
  which drives fake snapshots through the states a run actually passes:
  new lines only, a pending page versus a dispatched one, a feed read that
  waits or is followed, an unreadable log, and every terminal status.
- **A run goes through the transport seam, so the UI never asks which build it
  is on.** The Pages demo ran its group `simulateGroup` inline in
  `shared/ui-chat.js`, kept the run in a second localStorage log
  (`shared/local-runs.js`) and patched it from the UI, so Continue, Start,
  Cancel and the chat list each carried an `isStaticDemo()` branch and the run
  store could drift from the workspace. The demo now answers the same routes the
  Node orchestrator serves — `GET/POST /api/groups/:group/chat` and
  `POST /api/groups/:group/runs/:run/continue|plan|cancel` — and keeps the run,
  its conversation lines and its run log in the workspace snapshot exactly where
  `src/coordination.js` puts them; the offline engine moved into
  `shared/local-api.js`. `shared/ui-chat.js` is now just the store adapter, the
  four run handlers in `shared/ui-actions.js` send one request each, and
  `recentRuns` reads the snapshot in both builds. The second store is gone:
  `shared/local-runs.js` — which held the demo's run log, leases and cancel
  bookkeeping — is deleted, leaving its one still-needed piece, the cross-tab
  Web Lock, in `shared/locks.js`. `tests/pages.test.js` drives the demo's run
  routes by behaviour instead of matching a localStorage key.
- **A write now costs what changed, not what exists.** `SqliteStore` kept the
  same `read()` / `update()` document interface but rewrote every row of every
  collection on each update, so one chat message re-inserted every message, run
  and event in the workspace. Each table's shape is now declared once
  (`TABLE_SHAPES`) and compared with the last write: changed rows are upserted in
  place, removed rows are deleted, unchanged rows are not touched at all.
  Measured at 4 000 row-writes per update, 27 ms → 10 ms, and the cost no longer
  grows with the workspace.
- **One `fail()` instead of fourteen.** The "throw an Error with an HTTP status"
  one-liner existed in a dozen modules; it now lives in `shared/errors.js`, which
  has no imports and is safe on both sides, and the modules that exported their
  own copy re-export it so callers are unchanged.
- **The JSON store is removed.** `src/store.js` and `STORE_BACKEND` are gone;
  `src/server.js` opens the SQLite store directly. A `state.json` written by 0.6
  is still imported once and left beside the database.
- **`node:sqlite` needs `--experimental-sqlite` below Node 23.4.** `npm start`,
  `dev`, `test`, `test:coverage`, `backup` and the Dockerfile `CMD` pass it, and
  the server no longer re-execs itself to add it.
- **A database written by a newer build is refused at boot**, with both schema
  versions in the message, instead of being opened against columns this build
  cannot write.

## Unreleased — bots, settings and browser control

Bots that work together, with settings you control.

### Added
- **Bot settings**: on/off, reply length, temperature, tone, chat memory,
  summonable, hand-off and colour, validated by `shared/bot-settings.js` on both
  transports and stored in SQLite (schema v7).
- **Group settings**: routing mode (pipeline, lead only, everyone), pipeline
  order, step limit up to 12, approve between steps, bot handoffs. Edit and
  delete groups; remove bots.
- **@mention any bot in any chat**, including summonable bots from other groups,
  with the chat's recent messages as context. Composer mention suggestions.
- **Bot-to-bot handoff**: a reply that @mentions a teammate extends the run,
  revalidated by `handoffTargets` and bounded by the step limit.
- **Scheduled bot tasks** (`bot-task` queue kind) that post into the chat.
- **A primary bot that can keep a task on track.** Group settings choose
  “I'll direct them” or “One bot keeps it on track” (X-engage starts on the
  second). The primary bot plans only the bots the request needs, can wait
  for Start, checks the result, and asks the owner once more if it is missing.
  You still edit and post.
- **Local browser control for any bot** (`browser.use`, opt-in): a bot asks
  for a page in its reply, the chat shows an Approve/Decline card (or the bot
  is set to run without asking), a paired local agent opens it, and the bot
  continues with the result. Click and type on X are refused.
- **Sub-agents on demand** (`subagent.spawn`, opt-in): a bot may hand one small
  job to a helper model by putting a fenced `spawn` block in its reply. The
  helper runs as a separate call with no permissions, no tools, no web access
  and no memory of the chat, its own reply is never parsed for a block, and its
  answer goes back to the bot that asked, which writes the real reply. One
  helper per reply; a failed helper never costs the reply.
- **Bots remember the chat and keep a rulebook** (schema v9): every bot turn
  receives a recap of the conversation and the rules learned for *its* model,
  and leaves both behind. Durable instructions a person writes in the chat
  become rules immediately; on a cadence one extra model call rewrites the
  book and the recap into something compact. The recap is bounded, rebuilt from
  stored messages when no provider is set, kept for `CONSOLIDATE_AFTER` turns
  after a model rewrite, and a forgotten chat stays forgotten until a newer
  message arrives. Memory is context, never a second system prompt: the task
  still wins, and a bot can be set to leave memory out entirely.
- **Bots ask each other** (`bot.ask`, opt-in): a bot may put one fenced `ask`
  block in its reply and a teammate answers as itself, on its own model and
  rulebook, with no permissions and no tools. The asker gets one more turn with
  the answer marked as untrusted text; the exchange is one round deep, a
  control block in the answer is stripped, and a refused or failed ask never
  costs the asker's reply.
- **Bots create bots** (`bot.create`, opt-in): a bot may put one fenced
  `create-bot` block in its reply, and the new bot becomes a normal roster
  record — always `custom`, no permissions, no model, no contract escalation.
  The permission is checked again against the roster inside the write, the name
  must be free, the group limit is enforced for people too, and a reply with two
  blocks creates one and says why. Schema v10 keeps who created it and how.
- **Reset password from the sign-in screen.** Forgot password asks
  `POST /api/auth/forgot`; the server still prints the one-time token in its
  log. A second form submits that token to `POST /api/auth/reset`.
- **Draft cards from a group run.** A bot with `draft.create` whose reply
  names a captured post URL files that reply as a pending draft. A second
  model call is not made.
- **Home-feed read.** A tracked request to scroll or read the feed asks the
  source bot to scroll and read `x.com/home` first. The other bots wait for
  that page, and they do not run if it is refused or the bot lacks `browser.use`.
- **Email relay.** With `EMAIL_RELAY_URL` set, the email channel POSTs
  `{to, title, body, meta, at}` to that gateway (`EMAIL_RELAY_TOKEN` as a bearer
  token when set). Operators point the URL at their own HTTPS gateway; this
  repo still does not speak SMTP. An unset relay still fails the delivery
  instead of marking the mail sent.

### Fixed
- **Not now is answered once.** Tapping Not now on a sign-in card no longer
  invites a second card seconds later: the answer stamps the account's own
  report signed-out, so the computer's next beat (still carrying the older
  finding) is not read as a fresh sign-out. The next real fall after a sign-in
  is still said.
- **A sent outbox item writes its record.** The `sent` collection row was
  written against the state document where the function needs the database, so
  every connector send silently logged a complaint and wrote nothing; a sent
  item now really lands in its goal's `sent` collection, and a browser send
  writes its row outside-marked.
- **A lane check and its firing share one clock.** `fireTimer` read the wall
  clock inside checks the caller had already made against its own moment, so a
  pinned or replayed firing could disagree with its own refusal; the clock is
  now passed through, and a browser item that fails to dispatch settles its
  item and its page row instead of leaving either waiting.
- A bot that asks for a page pauses that same run until the result is back. The
  next bot no longer runs as if the page had arrived, and the result is not
  queued as a new run (which 409'd while the first run was still going).
- Saving one X-engage group setting no longer writes the "every bot" pipeline
  over Scout → Ranker → Researcher → Writer → Reviewer.
- A scheduled task posts its chat line only after the run queues, so a busy
  group or a validation error is not logged as a run that started.
- Duplicating the primary bot no longer leaves two primaries.
- A home-feed capture that puts page text in `actions[].text` still counts as a real feed.
- Restoring a backup interrupts in-flight group runs, so a missing browser-request card cannot 409 the group forever.
- The Node build ignores leftover GitHub Pages demo runs in the chat list, thread, Runs panel, and Continue. Those leftovers used to paint Approve on a live server.
- Continue reports the run's real status after the next step (a pause or done), not a fake `running`.
- A send that comes back already paused at a checkpoint no longer claims the others are working.
- Declining a page on a checkpointed run pauses before the next bot, instead of skipping the gate.
- Grant browser access grants `browser.use` instead of only opening the profile editor, including on Pages.
- A Pages scheduled task occupies the group while it runs, then frees it.
- The Pages demo pauses for Approve between steps, same gate as Node, then continues from that bot. A paused run keeps its gate and input in the local log, and the Runs panel shows Approve next step.
- A checkpoint in a one-to-one chat counts on that chat, not the group. The drafts pill no longer counts a paused run as a draft. Continue and Start follow the run's conversation. The group home lists paused runs on Runs, not Drafts. A waiting plan or page is listed there too.
- A 1:1 browse result returns the agent POST before the follow-up model call, so the agent's 15s timeout does not abort it. The next bot turn gets the captured page (up to 3600 chars), not only the short chat summary.
- Members can read Voice and timing; only an admin can save it. Viewers cannot send, create, approve drafts, share posts, or save group settings.
- A structured contract is checked after browser fences are stripped, so a bot
  that holds `browser.use` can still ask for a page.
- Showing a tracked plan no longer switches bots on. Start does. Cancel leaves
  them off. A plan or a checkpoint counts as a live run, so a second one waits.
- Starting a shown feed plan files the home-feed read before any bot runs.
- A restart no longer cancels a shown plan or a checkpoint.
- The Pages demo refuses a second send while a plan is on screen or a group
  run is still painting.
- A Pages scheduled task waits when a plan is already on screen, and a nested
  demo API call no longer starts a second scheduled run.
- A Pages chat send occupies the group before it fetches state, so a due
  scheduled task cannot cut in.
- Browser fences at the end of a long reply are still filed; two pages in one
  reply wait for both results before that bot continues.
- An oversized run envelope is shrunk field-by-field so the model still
  receives valid JSON.
- A dispatched page that is holding a group run can be declined, the same as a
  home-feed read already sent to the device.
- Invited members can sign in with their email. Change password lives on You.
- A summonable guest keeps its real name in a group chat.
- Clearing a group chat also drops the run log, so a later stream cannot
  refill it.
- A 1:1 browse continues that bot instead of starting a group run.
- Declining a page that is holding a run keeps following the thread.
- Failed scheduled bot tasks can be retried from the chat.
- A reply that is only a browser fence still pauses for approval instead of
  becoming raw JSON the orchestrator never files. A long reply keeps a
  trailing fence instead of slicing it off at 3000 characters.
- Clearing a Pages chat (or removing its bot or group) cancels the local
  run log that was blocking the group, and a refresh interrupts a leftover
  `running` simulation. Cancel is on those stuck run cards. Clearing the
  team chat also ends a busy run that lived on a bot DM of that group.
- Clearing a chat denies waiting browser requests and cancels that
  conversation's busy runs, so a later send is not stuck behind a 409.
  Removing a bot or a group does the same for the work it was holding.
- Pages Start puts the plan back if another run in that group is already
  active, instead of leaving it queued with no Start button.
- Delete my account is on You. Disable or Enable an account is on Team.
- The invite form's temporary password matches the server (8 characters).
- A tracked plan is Handoff's own chat; the X-engage group chat still runs
  the pipeline unless you @mention one bot.
- Operator docs match the running server: route table (not `WRITE_ROUTES`),
  optional `TLS_CERT`/`TLS_KEY`, owner-only restore, `AI_TIMEOUT_MS` default
  180s, `TRUST_PROXY`, `RESET_TOKEN_CONSOLE`, `browser.action` in the agent
  protocol, and those knobs in `.env.example`.
- A run waiting on two pages of one reply keeps the second page even when the
  first request's status flip commits before its page is appended (the page is
  consumed atomically with the wait-decision), and a retried agent result is
  appended once, not twice.
- A 1:1 page result no longer flows page text back in the task message: it
  travels in its own `page` field, marked untrusted text rather than a new
  instruction.
- Browser blocks are capped at two per reply total, valid or invalid, so a
  reply cannot flood the chat with error cards.
- Queue handlers renew their lease while running, so a long model call is not
  re-claimed mid-flight, and the configured lease length actually reaches
  `claimTasks` (it was silently dropped).
- `recoverAgentTasks` counts browser-action failures as settled; removing the
  first workspace answers 409, not 500. Notification prefs PATCH is back to
  `member`; `POST /api/auth/reset` has the same per-IP throttle as login.
- Writes to X and Twitter are refused through the WebSocket upgrade too (it
  hides inside a GET), and an email relay must use https except under the
  private-network opt-in.

### Changed
- A group without a pipeline now runs every switched-on bot (up to its step
  limit) instead of the first three.
- The "Approve between steps" gate is a server-side group setting, not a
  per-browser toggle.

## 0.7.0

Bring-your-own-key AI, permissioned local-agent actions, and a hardening pass.

### Added
- **BYOK AI providers** — add any OpenAI-compatible provider (OpenAI, Groq,
  OpenRouter, Ollama/vLLM, a router) under *You → AI and models*. Keys are
  AES-256-GCM encrypted in the workspace vault; model lists come from the
  provider's own `GET /v1/models`. A workspace sets a default provider + model,
  and each bot can override both.
- **Permissioned local-agent browser actions** — a `browser.action` task kind
  drives an allowlisted page (navigate/click/type/waitFor/read, ≤25 steps)
  through the agent's real browser, inside the same allowlist and private-address
  proxy as a read, in a fresh profile unless `AGENT_BROWSER_PROFILE` opts in.
- **Opt-in signed-in journeys** — set `AGENT_BROWSER_PROFILE` to keep a browser
  profile; `TRUST_PROXY=1` makes the rate limiter and secure-cookie hint use
  `X-Forwarded-For`/`X-Forwarded-Proto` behind a reverse proxy.
- Operations runbook (`docs/OPERATIONS.md`), deployment units
  (`deploy/*.service`, `deploy/cloudflared-config.yml`) and a proven
  backup/restore drill.

### Fixed
- Output contracts validate every declared field **type**, not just presence.
- Pairing codes carry the admin's permission scope; a device can only narrow it.
- The agent's plain HTTP checks are pinned to the vetted address (no DNS-rebind
  window) and the SSRF guard decodes 6to4/NAT64 and more reserved ranges.
- Backups require a checksum, omit agent secret ciphertext, and clear sessions on
  restore; restore accepts documents larger than 128 KB.
- Agent task attempts are counted once (max-attempts off-by-one); retry backoff
  starts at 1s; task kinds validate the field they need.
- A corrupt stored password hash is refused instead of throwing; changing your
  password keeps your own session.
- Route/UI fixes: the AI admin page is a real route, legacy tabs map only for
  x-engage, history depth is read from the entry, clearing a conversation lets
  queued sends land first, overlapping sends keep the typing indicator, the push
  subscription key is validated at subscribe, and idle ticks no longer rewrite
  the store.

## 0.6.0 and earlier
See the git history and the delivered phases in `docs/BUILD-PLAN.md`.
