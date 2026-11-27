# The handoff checked against the code

Read-only audit of `docs/HANDOFF-NEXT-PHASES.md` at `8b2be19`, for a builder starting Phase 4. Every claim below was
checked against this tree, not against the handoff. Evidence is `file:function`.

**The gate is green at this commit:** `npm run check` (175 files) · `npm test` 2645 pass, 0 fail · no `docs/` drift.
One known flaky: the real-browser test in `tests/agent-browser.test.js` fails under load and passes alone.

---

## 1. Where the tree actually is

| Handoff says | Code says |
|---|---|
| Phases 0–3 merged to `main` | **True** at `7edd57a`. A stale clone is 185 commits behind; pull first. |
| Schema is v15, first new migration is v16 | **True.** `MIGRATIONS.length = 15`, `SCHEMA_DB_VERSION = 15` (`src/sqlite-store.js`), pinned by `tests/browser-account-routes.test.js:118`. |
| Every Phase 4 module is not built yet | **True.** No `shared/goals.js`/`records-rules.js`/`outbox.js`/`playbook-rules.js` (now added, see §6), no `src/outbox.js`/`records.js`/`playbooks.js`, no `records`/`outbox_items` table, no kv `goals`, no `timer`/`playbook` kind, no `goal` activity kind. |
| `fix/phase-3-review-findings` is unmerged | **True.** Two commits (`afdf8c2`, `3cccef1`) exist only on that branch. The handoff's own copy in `Downloads` describes them as fixed; the copy on `main` does not. |

## 2. Function names the handoff gets wrong

Each would send a builder to a function that does not exist. Fixed in the handoff in this branch.

| Handoff name | Real name | Where |
|---|---|---|
| `claimDue` | **`claimTasks`** (exported); `requeue` is module-private | `shared/tasks.js:214`, `:240` |
| `keepOutsideMarks` in `shared/retention.js` | defined in **`shared/asks.js:277`**, only called by `retention.js` | — |
| `UNDO_WINDOW_MS`, `holdsForUndo` in `src/held-sends.js` | both in **`shared/connectors.js:256-257`** | `held-sends.js` imports them |
| "`shared/bot-create.js` refuses permission fields" | it **silently drops** unknown keys, then hardcodes `permissions: []` | `shared/bot-create.js:93,135` |
| "watches and triggers are owner-made" | their routes are **`member`**, not owner | `src/routes-workflow.js`, `src/routes-events.js` |

## 3. Claims that are false about today's code

- **`needsYou` counts what a goal needs.** It counts only `awaiting_checkpoint` and **has no production caller**; the
  live badges use `waitingOnYou`/`totalWaitingOnYou` (`shared/ui-model.js:22-25,122-133`). Phase 4 must extend the live
  one or wire `needsYou`, not assume it.
- **Outbox batch cards can be built on `askCard`.** One ask is one question with one flat choice list
  (`shared/ui-asks.js:41-53`); a batch (per-row Approve/Edit/Drop + Approve all) is not expressible. It needs its own
  pure model — `shared/outbox.js` now provides `batchCard`.
- **"The UI never branches on the build."** False for affordances: `isStaticDemo()` gates ~20 call sites
  (`ui-conversation.js`, `ui-profile.js`, `ui-settings.js`, `ui-attach.js`…). True only for driving runs.
- **A new table "follows `attachments`" automatically.** `src/backup.js` enumerates `EXPORT_TABLES`/`OPTIONAL_TABLES`;
  an unknown table is filtered out on restore. `records` and `outbox_items` must be added by name, with row validation.
- **`run.task` is a base for goals.** `planTracked` returns `{botIds: [], matched: false}` unconditionally
  (`shared/coordination.js:91-94`), so `run.task` is null in every real path. Goals start from scratch.

## 4. What exists and is usable (verified)

`createRun` (`shared/coordination.js:218`), `queueGroupRun`/`runBotTask`/`resumeBrowserRun`/`resumeAfterAsks`
(`src/coordination.js:135,214,589,669`); run statuses (`shared/run-state.js:24,30,34`); the runaway guard
(`shared/runaway.js:19,41`); `handoffTargets` drops sender/already-in-run/off/non-summonable (`shared/coordination.js:440`);
claim-before-call with the `UNKNOWN` sentence (`src/connector-runs.js:40,59`); `holdSend`/`settleHeldOnStart`
(`src/held-sends.js`); usage per bot per day (`src/usage.js:31,46`); limits and backstops (`shared/limits.js:18`);
quiet hours, the owner's clock, the briefing; the outside marks; activity kinds; the health watch with its two-check
rule. All confirmed, none drifted.

Coordination gaps Phase 4 must add: `goalId` and `startedBy` on the run (`createRun`), through `noteUsage` and
`meterTurn`, and into `createEnvelope`; a chat key `goal:<id>:standup` registered in `shared/chats.js:23` (an unknown
key is a 404 at `:116`); and the "giver" — **the concept does not exist anywhere**, so "a task never goes back to the
giver" needs new run state before `handoffTargets` can honour it.

## 5. What the spec requires that no phase in the handoff covers

Found by reading all 750 lines of the spec against §5. Grouped by where a builder would notice.

1. **§4.2 the work loop** (`Orient → Plan → Check → Act → Verify → Record → Report`) and "when unsure, take a cheap
   reversible step and note it". No phase writes it into a prompt.
2. **§12 patterns as data.** Intake "picks a pattern", but no phase builds the nine patterns or their mapping to a
   blueprint. Phase 8 cites §12 and moves on.
3. **§8.2 sent results.** "A sent item writes its link and id into a collection, and the blueprint may attach
   follow-up timers (after an hour, a day, a week)." Entirely absent.
4. **§8.3 `Send now` and `Pause lane`.** Phase 4 lists timer-line controls only, yet §8.1's re-check reads "the lane is
   not paused" — a state with no control.
5. **§8.1 what a timer releases** (outbox item, playbook, a role's message, a device task). Phase 4 names none.
6. **§8.4 `"wait": false`; a schedule enqueuing a playbook; each step's own re-check and failure line; the think
   step's model tier and budget.**
7. **§9.1 archiving a goal and deleting its data**; **§9.2 creating a goal in chat or the lead proposing one**; the
   stand-up's "move it or turn it off".
8. **§11.2 re-reading a rules summary after a month or a block**; **§11.4 skills reused across goals, old versions kept.**
9. **§7.1 `render: true` after two empty plain reads.** Phase 6 defers it to Phase 8; Phase 8 only has the field.
10. **§13.1 blueprint versions on the goal page, blueprint/skill cards in `needsYou`, the account named on a timer line.**
11. **§8.2 item fields `timerId`, `approval`, `result`** (Phase 4 carries only the status chain).

And the reverse — in the handoff but not sanctioned by the spec: storing playbooks/lanes on the goal before blueprints
(acceptable only if Phase 7 migrates them), the Phase 5 settings UI, the Phase 6 server-runtime parity question, and
hash-binding the diff card.

## 6. Sentences the spec fixes and the handoff drops

The spec says these are tested strings. Phase plans must copy them, or the tests will invent their own.

| Where | Sentence |
|---|---|
| §8.1 | a timer re-check failure posts one line **saying which check** (the handoff drops "which one") |
| §8.4 | `skipped: \`qualify\` failed` |
| §8.4 | the goal's chat gets one line **saying which fields were wrong** |
| §9.1 | a write past 20,000 rows is **refused with one line** |
| §9.2 | `3 notes from runs that read outside pages` |
| §8.2 | the batch card is titled like `5 drafts for studio-mail` |
| §9.2 | the stand-up control: **"You can move it or turn it off."** |
| §15/§14 | `sent (demo)`; `this needs the server` |

## 7. The leftovers, re-checked at this commit

The handoff's "do first" gap — a card made in quiet hours never pushed — is **fixed** (`c1e5aba`), and so is the
optional "a deleted bot's card strands another bot's run". `docs/HANDOFF-NEXT-PHASES.md` §6.2 marks both.

The one remaining **real hang** was a run whose resume write fails staying `awaiting_ask` for ever, because
`markInterrupted` and `orphanAsks` both skip it. **Fixed** in `6fd9118`: the ask sweep now retries it
(`orphanedRuns` in `shared/asks.js`).

Next most valuable, in order:

1. **A false sign-in wall** (a visible password field on the account's own site) and **a false signed-in reading**
   after a clicked identity provider (`accountWall`, `noteResult`). One bug in two places; take them together.
2. **Phase 6 takes the device leftovers** it already edits: `blockedRequests` counting other tabs,
   `MAX_ELEMENTS = 60` hiding a login form, and `signinPage`'s host fallback accepting `localhost`/an IP/`.internal`.
3. **Jar and lock correctness**: no folder fsync, a stray `.tmp`, `chmodSync` following a symlink, a failed
   `rekeyJars` rename untested, and the lock's drain window.
4. **Re-pairing and delete atomicity** as one fail-closed cluster (`finishReplacement`, revoke, route writes).
5. Test-quality items: `LOCAL_AGENT: '0'` in `serverIn`, the wall-clock sleeps, the vacuous `sent.length` assertion.

## 8. What this branch built, with evidence

| Piece | Where | Tests |
|---|---|---|
| Quiet-hours sign-in push, once when the window ends | `src/ask-cards.js`, `src/ask-runs.js` | `tests/signin-quiet-push.test.js` (3) |
| A deleted bot's card taken over by another bot on the account | `shared/asks.js`, `src/signin-wait.js` | `tests/signin-card-owner.test.js` (3) + one e2e |
| A failed resume write no longer parks a run for ever | `shared/asks.js` (`orphanedRuns`), `src/ask-runs.js` | `tests/ask-orphan-runs.test.js` (2) |
| A password field on the account's own settings page is not a wall | `shared/bot-browser.js`, `shared/browser-accounts.js` | `tests/account-wall.test.js` (3) |
| A clicked IdP landing leaves the account's state as it was | `agent/shared-browser.mjs` | device case in `tests/shared-browser-accounts.test.js` |
| The snapshot keeps a password field past the element cap | `agent/browser.mjs` | `tests/page-read-guards.test.js` (2) |
| `KEEPER` reserved; an account's site cannot be a LAN name | `agent/shared-browser.mjs`, `shared/browser-accounts.js` | `tests/device-guards.test.js` (2) |
| Jar name survives a crash; no stray `.tmp`; no symlinked folder | `agent/account-jars.mjs` | `tests/jar-integrity.test.js` (4) |
| A revoke drops the computer's account reports and features | `src/agent.js` | `tests/agent-revoke-rows.test.js` (2) |
| Declining a sign-in is per account, proved in a unit test | `shared/asks.js` | `tests/signin-decline-scope.test.js` (3) |
| The account e2e server keeps its own agent off; two sleeps are real waits | `tests/` | — |
| Phase 4's pure rules: goals, records, outbox, playbooks | `shared/goals.js`, `records-rules.js`, `outbox.js`, `playbook-rules.js` | 41 |
| Schema v16, the `records` table, notes, outside marks | `src/records.js` | `tests/records.test.js` (8) |
| The goal routes, ceilings, moves, the `goal` activity kind | `src/routes-goals.js` | `tests/goal-routes.test.js` (6) |
| `timer` and `playbook` kinds, held in all five places | `shared/tasks.js`, `src/timers.js` | `tests/timer-playbook-hold.test.js` (5), `tests/timer-firing.test.js` (5) |
| Schema v17, the outbox table, claim, `unknown`, the pacer | `src/outbox.js` | `tests/outbox-store.test.js` (8) |
| `goalId`/`startedBy` on runs, per-goal metering | `src/usage.js`, `src/coordination.js` | `tests/goal-metering.test.js` (3) |
| The three goal health checks | `src/health-watch.js` | `tests/health-goal.test.js` (5) |
| §15's Phase 4 done when, end to end | — | `tests/phase4-e2e.test.js` (2) |

## 9. All ten phases, after this branch

| Phase | What landed | Tests |
|---|---|---|
| 4 Goal v0 | goals, records (v16), outbox (v17), `timer`/`playbook` kinds, `goalId`/`startedBy`, metering, health checks, the goal page, the batch card, the timer line, the stand-up, the capability card, the outbox sender, restore rules | `goals`, `records`, `outbox*`, `goal-*`, `timer-*`, `playbook-runner`, `phase4-e2e` |
| 5 Connector accounts | several connections per app (the old `google` id kept), a per-bot owner-only pin, per-bot envelope filtering, a block naming an unpinned connection refused | `connector-accounts` |
| 6 Reading | content-type dispatch (JSON/CSV/MD/PDF/image), checked redirects to 5 hops, `look`/`images`/`render`, images on handoffs | `page-content-types`, `page-redirects`, `page-seeing`, `page-read-guards` |
| 7 Blueprints | the versioned schema, validation, diff, sorting, hash-bound owner Apply in one update, versions, the change card | `blueprints` |
| 8 Services and skills | profiles whose `allowed` only narrows, the action vocabulary, `go` templates that cannot be steered, skills trusted only by the owner, intake | `services`, `intake` |
| 9 Free changes | only from the stand-up's own run, marked runs carded, 5 a day, Undo that refuses to revert an owner's change | `free-changes` |
| 10 Goal templates | four built-ins with blanks, one Apply card, no account id or connection carried | `goal-templates` |

**Gate at the close:** `check` 187 files · **2811 tests, 0 fail** · no `docs/` drift ·
polish smoke 10/10 · usability smoke **79/79** · live smoke PASS · tree clean.

**Still the owner's, not an agent's:** the Phase 2 real-site two-account check, the
Phase 3 phone check, and the four §16 decisions. Every phase used the documented
default for those and recorded it as a Call in its plan.

## 10. What this branch added toward Phase 4

Built test-first, all pure and browser-safe, listed in `shared/assets.js`, with `docs/` rebuilt:

| Module | Rule it carries | Tests |
|---|---|---|
| `shared/records-rules.js` | collections, `key` upsert, 20,000-row cap, stats in code, the outside mark as an allow-list, group labels (`other`), notes at 2,000 lines | 13 |
| `shared/outbox.js` | the status chain, `fireAt = max(now, lastScheduledAt) + random(window)`, lanes with gap/cap/quiet, the batch card, answers, restart and restore | 10 |
| `shared/goals.js` | the goal record, ceilings under a backstop, one goal per group, its stand-up key, budget left, the stand-up's inside-data facts | 10 |
| `shared/playbook-rules.js` | `decodeAnswer`, `evalWhen`, outside quotes | 8 |

Still to build for Phase 4: migration v16 (`records`), v17 (`outbox_items`), kv `goals`, the `timer` and `playbook`
task kinds held in all five kill-switch places, `goalId`/`startedBy`, the goal page, the cards, and the routes. The
handoff's own split (4a, 4b, 4c) is still the right one.
