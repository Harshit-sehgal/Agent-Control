/** Bot browser requests on the server: run an approved request on this host's
 * own headless browser, or hand it to a paired local agent that holds its
 * permission, then bring the result back into the conversation and let the bot
 * continue from it.
 *
 * `BROWSER_RUNTIME` decides where it runs (see `browser-runtime.js`). The
 * server path exists so a bot can read a page when no device is paired and
 * nothing of the user's is awake; the agent path stays for a laptop that has
 * the browser and the signed-in profile.
 */
import {startSweep} from './interval.js';
import * as agent from './agent.js';
import {browserRuntime} from './browser-runtime.js';
import {ACTED_NOTE} from '../agent/browser.mjs';
import {browserLive} from './browser-live.js';
import {fail} from '../shared/errors.js';
import {addChatMessages} from '../shared/chats.js';
import {browserAccountOf, browserDeviceOf, repointDevice} from '../shared/browser-accounts.js';
import {BROWSER_ACCOUNTS_V1} from '../shared/device-features.js';
import {activity, cleanText} from '../shared/core.js';
import {browserResultText, capturePageText, hostOf, MAX_BROWSER_DEPTH} from '../shared/bot-browser.js';
import {logActivity} from '../shared/activity-log.js';
import {ceilingsOf} from '../shared/goals.js';
import {holdForSignin} from './signin-wait.js';
import {notifySignin} from './ask-cards.js';

const stamp = () => new Date().toISOString();
/** The risky classes the owner cleared this request for; none for a request recorded before they were. */
const approvedOf = request => (Array.isArray(request.approved) ? request.approved.filter(a => typeof a === 'string') : []);
const say = (s, key, text) => { try { addChatMessages(s, key, [{role: 'system', kind: 'browser-result', text}], {trusted: true}); } catch { /* Conversation removed. */ } };

/** How to hand a finished page back to the conversation. The modules that own
 * those functions import this one, so a direct import would be a cycle; the
 * server sets them once (see `setBrowserResultHooks`). */
let resultHooks = {};
export function setBrowserResultHooks(hooks) { resultHooks = {...resultHooks, ...hooks}; }

/** How long a page sent to a device may take before it is failed, so a run never waits on it forever. */
export const BROWSER_WAIT_MS = 600000;
const OFFLINE = 'Your computer\'s agent is offline. A server on your own computer restarts it within a few seconds; on another machine, start it there (`node agent/agent.mjs run`), then approve again.';

/** Said when a bot pinned to one computer would have its page opened on the server instead. */
const PINNED_ON_SERVER = 'This bot is set to use one computer, and this install opens pages only on the server (BROWSER_RUNTIME=server). Clear the bot\'s computer on its profile, or set BROWSER_RUNTIME=auto.';

/** Said when a takeover would open a pinned bot's page in the server's browser. */
const PINNED_TAKEOVER = 'This bot is set to use one computer, and a takeover here opens the page in this server\'s browser. Take over from that computer\'s Computer view, or clear "Runs on" on the bot\'s Edit page.';

/** Said when a bot names a browser account that has no record: it is refused, never run in the default profile. */
export const ACCOUNT_GONE = 'This bot\'s browser account no longer exists. Choose another on the bot\'s Edit page, or clear it.';

/** Said when a bot with a browser account would have its page opened on the server instead of the account's computer. */
const ACCOUNT_ON_SERVER = 'This bot signs in as a browser account, which lives on a computer, and this install opens pages only on the server (BROWSER_RUNTIME=server). Set BROWSER_RUNTIME=auto, or clear the bot\'s account on its Edit page.';

/** Said when the computer holding a bot's browser account is revoked, lacks the permission or is gone. */
const ACCOUNT_NOT_PINNED = 'This bot\'s browser account is on a computer that is not available. Pair it again, or move the account to another computer in Settings → Local agents.';

/** Said when a takeover would open an account bot's page in the server's browser, which holds no account. */
const ACCOUNT_TAKEOVER = 'This bot signs in as a browser account, which lives on its computer. Take over from the bot\'s Computer view instead.';

/** Said when the computer holding a bot's browser account is refused a task. `chooseDevice` says `not-pinned` both for a
 * computer that is revoked, gone or quiet and for one that is paired and alive but was never granted browser access, so
 * the sentence says which of the two it is: the owner is told the exact thing to fix, not sent re-pairing a healthy
 * computer that only needs its grant. */
function accountNotPinned(store, account) {
  const row = typeof store?.get === 'function' && account?.deviceId
    ? store.get('SELECT * FROM agents WHERE id=? AND revoked_at IS NULL', account.deviceId) : null;
  if (row && agent.agentOnline(row) && !agent.agentMay(row, 'browser.capture'))
    return 'This bot\'s browser account is on a computer that has not been granted browser access. Grant it in Settings → Local agents.';
  return ACCOUNT_NOT_PINNED;
}

/** The lane a bot's pages queue on in the server's shared browser: its workspace and its id. The runtime is one
 * process for every workspace, and every workspace has a bot called `atlas`. */
export const browserLane = (store, botId) => `${store?.dbPath || ''}\u0000${botId || ''}`;

/** What a page task may ask to see (spec §7.4) and the goal's ceiling the device checks again. A run of a goal (its own
 * `goalId`, else the goal of the bot's group) carries `signedInPagesAsImages` (`allow`, null outside a goal); a picture of a signed-in account's page
 * (`look`, `images`) is dropped here, before dispatch, unless that ceiling is on, so the device is never asked for one.
 * A page with no account asks for what the request asked for. */
export function seeingOf(state, request, account) {
  const run = request?.runId ? (state.groupRuns || []).find(r => r.id === request.runId) : null;
  const inGroup = g => (state.groups || []).find(x => x.id === g.groupId)?.bots?.some(b => b.id === request?.botId);
  const goal = (state.goals || []).find(g => (run?.goalId ? g.id === run.goalId : g.status !== 'archived' && inGroup(g))) || null;
  const allow = goal ? ceilingsOf(goal).signedInPagesAsImages === true : false;
  const picture = account && !allow ? {} : {...(request?.look === true ? {look: true} : {}), ...(request?.images === true ? {images: true} : {})};
  return {picture, allow: goal ? allow : null};
}

/** Send a pending request to a local agent, or run it here. A request with no
 * capable agent stays pending, so pairing one and approving again still works. */
export async function dispatchBrowserRequest(store, id, {actor = null, runtime = browserRuntime, needs: asked = []} = {}) {
  // A request row can carry its own needs (an outbox skill run names `skill-run-v1` at creation), and a later
  // re-dispatch (a sign-in release, an answer) must keep them: a computer that ignores the `check` never runs one.
  // Each side is read once by the one rule (`normalizeNeeds`), then merged, so a non-list stays refused, not dropped.
  const row = (store.readonly().browserRequests || []).find(r => r.id === id);
  const needs = [...new Set([...agent.normalizeNeeds(row?.needs), ...agent.normalizeNeeds(asked)])];
  const request = (store.readonly().browserRequests || []).find(r => r.id === id);
  if (!request) fail('Browser request not found.', 404);
  if (request.status !== 'pending') fail('This browser request is no longer waiting.', 409);
  // A bot that names a browser account whose record is gone is refused before anything is claimed: the default
  // profile is somebody else's sign-in. With an account, the page runs on the account's computer or not at all.
  const {account, missing} = browserAccountOf(store.read(), request.botId);
  if (missing) fail(ACCOUNT_GONE, 409);
  if (account && runtime.mode === 'server') fail(ACCOUNT_ON_SERVER, 409);
  const pin = browserDeviceOf(store.read(), request.botId);
  if (pin && runtime.mode === 'server') fail(PINNED_ON_SERVER, 409);
  // A pinned bot never opens pages on the server, and a need names a device feature the server browser has none of.
  const wants = account ? [...needs, BROWSER_ACCOUNTS_V1] : needs;
  const here = !pin && !wants.length && runtime.mode !== 'agent' && runtime.available();
  let agentId = null;
  if (!here) {
    const chosen = agent.chooseDevice(store, {kind: request.kind, deviceId: pin, needs: wants});
    if (chosen.reason === 'agent-offline') fail(OFFLINE, 409);
    if (chosen.reason === 'not-pinned' && account) fail(accountNotPinned(store, account), 409);
    if (chosen.reason === 'not-pinned') fail('This bot\'s computer is not available. Pair it again, or choose another computer on the bot\'s profile.', 409);
    if (chosen.reason === 'missing-feature') fail(agent.missingFeatureLine(chosen.feature), 409);
    agentId = chosen.agent?.id || null;
  }
  if (!here && !agentId) fail(`No paired local agent holds the ${request.kind} permission. ${runtime.mode === 'agent'
    ? 'This install only runs browser requests on a paired device (BROWSER_RUNTIME=agent). Pair one in Settings → Local agents and grant it, then approve again.'
    : 'A server started on your own computer connects this computer by itself; restart it, pair one in Settings → Local agents, or give this server a browser: set AGENT_BROWSER_ALLOWLIST=* for any public site (or name hosts) and install Chrome, or point AGENT_BROWSER_PATH at one. Then approve again.'}`, 409);
  // Claim pending before any agent task exists. A denial that commits first
  // stays denied, and the device is never asked to open the page.
  const claimed = await store.update(s => {
    const live = (s.browserRequests || []).find(r => r.id === id);
    if (!live || live.status !== 'pending') fail(live ? 'This browser request is no longer waiting.' : 'Browser request not found.', live ? 409 : 404);
    live.status = 'dispatched'; live.approvedBy = actor || 'auto'; live.via = here ? 'server' : 'agent'; live.updatedAt = stamp();
    if (account) { live.account = account.id; live.accountName = account.name; }
    // Sending the page out is the moment it leaves the app. A page nobody opened (declined, stopped) is never logged.
    const n = (live.steps || []).length;
    logActivity(s, {botId: live.botId, kind: 'outside', text: `${live.botName} ${n ? 'used' : 'read'} ${hostOf(live.url) || live.url}${n ? ` (${n} step${n === 1 ? '' : 's'})` : ''}.`, threadId: live.chatKey});
    return live;
  });
  // The server has the browser: run it in the background, so the approve
  // request returns at once and the chat card fills in when the page is read.
  if (here) {
    // Nothing awaits this, so nothing may escape it: an unhandled rejection ends the whole server.
    void runHere(store, claimed.id, runtime).catch(error => console.error(`Browser request ${claimed.id} on this server:`, error.message));
    return claimed;
  }
  // `enqueueAgentTask` inserts its own row (auto-commit) from inside this document
  // write, so the task can exist even when the document write is rejected. Track
  // it separately from "the write landed", or the revert below is skipped and the
  // request stays dispatched forever with no ids to match the device's page.
  let taskId = null;
  let committed = false;
  try {
    const live = await store.update(s => {
      const current = (s.browserRequests || []).find(r => r.id === id);
      // A feed can still be denied after the claim and before this enqueue.
      if (!current || current.status !== 'dispatched') fail(current ? 'This browser request is no longer waiting.' : 'Browser request not found.', current ? 409 : 404);
      // The account could be changed or moved while the claim was written; the task goes only where it was checked.
      const now = browserAccountOf(s, request.botId);
      if (now.missing) fail(ACCOUNT_GONE, 409);
      if (now.account?.id !== account?.id || now.account?.deviceId !== account?.deviceId) fail('This bot\'s browser account changed. Approve again.', 409);
      const seen = seeingOf(s, current, account);
      const {task} = agent.enqueueAgentTask(store, agentId, {kind: request.kind, payload: {url: request.url, steps: request.steps, botId: request.botId, ...(request.skill === true ? {skill: true} : {}), ...(request.check ? {check: request.check} : {}), ...seen.picture}, approved: approvedOf(request), ...(account ? {account: account.id} : {}), ...(seen.allow === null ? {} : {signedInPagesAsImages: seen.allow}), idempotencyKey: current.signinHolds ? `browser:${id}:${current.signinHolds}` : `browser:${id}`, createdBy: actor || `bot:${request.botId}`});
      taskId = task.id;
      current.agentTaskIds = [task.id]; current.notAfter = Date.now() + BROWSER_WAIT_MS; current.updatedAt = stamp();
      activity(s, 'agent', `Sent ${current.botName}'s browser request to a local agent.`, {requestId: id, taskId: task.id});
      return current;
    });
    committed = true;
    return live;
  } catch (error) {
    // An orphaned task row would let the device open a page for a request that is
    // about to be pending again (and the idempotency key would then hand the same
    // dead task to the next approval), so fail it before reverting.
    if (!committed && taskId) {
      try { agent.discardAgentTask(store, taskId); }
      catch (cleanupError) { error.cause = cleanupError; }
    }
    // The claim already committed. Put it back unless a denial won, or the
    // task row exists and must stay tied to this dispatched request.
    if (!committed && error.status !== 404 && !(error.status === 409 && /no longer waiting/.test(error.message || ''))) {
      try {
        await store.update(s => {
          const live = (s.browserRequests || []).find(r => r.id === id);
          if (!live || live.status !== 'dispatched' || (live.agentTaskIds || []).length) return;
          live.status = 'pending'; delete live.approvedBy; delete live.via; delete live.account; delete live.accountName; live.updatedAt = stamp();
        });
      } catch (revertError) { error.cause = revertError; }
    }
    throw error;
  }
}

/** Run one claimed request on this server's browser. A failure is reported in
 * the chat exactly like a device failure, and the request is finished either
 * way, so nothing is left reading `dispatched` with no task behind it. */
async function runHere(store, id, runtime) {
  const request = (store.read().browserRequests || []).find(r => r.id === id);
  if (!request) return;
  try {
    const result = await runtime.run({url: request.url, steps: request.steps || [], approved: approvedOf(request), lane: browserLane(store, request.botId)});
    await finishBrowserRequest(store, request, {ok: true, result});
  } catch (error) {
    // The write recording the page can be the thing that failed (a store refusing writes), so this
    // second finish is guarded on its own; the request is then failed at the next restart.
    try { await finishBrowserRequest(store, request, {ok: false, error: error.message}); }
    catch (finishError) { console.error(`Browser request ${id} could not be finished:`, finishError.message); }
  }
}

/** Requests a bot set to run without asking go out at once. A failure is
 * reported in the chat and the request stays pending for a person. */
export async function autoDispatch(store, records, {runtime = browserRuntime} = {}) {
  for (const record of records) {
    try { await dispatchBrowserRequest(store, record.id, {runtime}); }
    catch (error) {
      // Already approved or denied: it is not waiting on a person.
      if (error.status === 409 && /no longer waiting/.test(error.message || '')) continue;
      await store.update(s => say(s, record.chatKey, `${record.botName}'s browser request is waiting: ${error.message}`));
    }
  }
}

/** A 1:1 browse continues that bot, with the page in its own envelope field
 * (untrusted text with a restriction, mirroring the group-run envelope).
 * Anything else is a group run. */
export function continueBrowserWork(store, spec, {runBot, runGroup}) {
  if (spec?.directBotId && typeof runBot === 'function') return runBot(store, {botId: spec.directBotId, input: spec.message, page: spec.page, browserDepth: spec.browserDepth || 0});
  return runGroup(store, spec);
}

/** Which page this is, so a bot (or a teammate handed it later) knows it already read that address. */
const pageHeading = (request, result) => {
  const url = cleanText(result?.finalUrl || result?.url || request.url, 500), title = cleanText(result?.title, 200);
  return `Page: ${url}${title ? `\nTitle: ${title}` : ''}${request.find ? `\nPassages holding: ${request.find}` : ''}\n\n`;
};

/** A browser request finished, here or on a device. Record the result, post the
 * chat line, and give the page back to the bot that asked for it. */
export async function finishBrowserRequest(store, request, {ok, result = null, error = null}, hooks = resultHooks) {
  const {continueRun, resumeBrowser} = hooks || {};
  // The owner took the browser while it ran: the steps after that point were not run, and what comes
  // back is the page as they left it. The chat and the bot are each told so.
  const tookOver = ok && result?.tookOver === true;
  const captured = ok ? `${tookOver ? 'The owner took over the browser while this ran, so the steps after that point were not run. This is the page as they left it.\n\n' : ''}${pageHeading(request, result)}${capturePageText(result, undefined, request.find || '', request.part || 1)}` : '';
  const text = ok ? `${browserResultText(request, result)}${tookOver ? '\n\nYou took over the browser, so the steps after that point were not run. This is the page as you left it.' : ''}` : `${request.botName}'s browser request failed: ${cleanText(error, 300) || 'the browser reported a failure.'}`;
  let held = null;
  const done = await store.update(s => {
    const live = (s.browserRequests || []).find(r => r.id === request.id);
    // A held request waits for the owner: a late or repeated report for the task it was sent as changes nothing.
    if (!live || ['done', 'failed', 'denied', 'signin'].includes(live.status)) return null;
    // The account's sign-in wall is not a page: the request is held, its run parks on the account's card and the
    // bot hears nothing until the owner has signed in (or the card lapses). An outbox item held here must remember
    // whether its steps had already acted when the wall came: the wall's own words are dropped with the result, and
    // a later Not now settles the item as `failed` or `unknown` from this one flag (spec §8.2).
    if (ok && !tookOver) {
      held = holdForSignin(s, live, result);
      if (held) {
        if (live.outboxId) live.outboxRan = Array.isArray(result?.actions) && result.actions.some(a => a && a.ok && (a.op === 'click' || a.op === 'type'));
        return live;
      }
    }
    live.status = ok ? 'done' : 'failed'; live.updatedAt = stamp(); live.error = ok ? null : cleanText(error, 300);
    live.result = ok && result && typeof result === 'object' ? {title: cleanText(result.title, 200) || null, finalUrl: cleanText(result.finalUrl || result.url, 2000) || null, text: cleanText(text, 4000), page: captured || null} : null;
    // A watch's page is compared by code on the watch sweep's next pass (src/watches.js): it is said in no chat and
    // handed to no bot, so a watched page never reaches a model turn. An outbox item's page is settled by `outbox.js`
    // with one line for the goal: the page text itself goes to no chat and no bot (spec §8.2).
    if (!live.watchId && !live.outboxId) say(s, live.chatKey, text);
    return live;
  });
  if (held) { if (held.fresh) notifySignin(store, held.ask, done.botName || request.botName); return done; }
  if (done?.watchId) return done;
  // The page behind an outbox item: the item settles on the skill's own proof, not on this page's words. `outboxRan`
  // carries a step that landed on an earlier attempt whose result was lost (a sign-in hold that failed on re-send),
  // and a device failure that names `ACTED_NOTE` (its deadline came after a click or a type ran), so a landed click is
  // `unknown`, never a resendable `failed` (spec §8.2).
  if (done?.outboxId) {
    try {
      const {settleFromBrowser} = await import('./outbox.js');
      const actedFirst = !ok && String(error || '').includes(ACTED_NOTE);
      await settleFromBrowser(store, done, {ok, result, error, ran: done.outboxRan === true || actedFirst});
    } catch (error) { console.error('Outbox settle:', error.message); }
    return done;
  }
  // The continued turn is one round deeper; recordBrowserRequests refuses to
  // open another page once a chain reaches MAX_BROWSER_DEPTH.
  if (done?.runId) {
    if (!resumeBrowser) {
      await store.update(s => say(s, done.chatKey, 'The page came back, but this run could not be resumed.'));
      return done;
    }
    try { await resumeBrowser(store, done, {ok, text: captured}); }
    catch (error) { await store.update(s => say(s, done.chatKey, `The result could not be handed back to ${done.botName}: ${error.message}`)); }
    return done;
  }
  if (ok && done?.status === 'done' && continueRun) {
    const peers = (store.readonly().browserRequests || []).filter(r => r.chatKey === done.chatKey && !r.runId);
    if (peers.some(r => r.id !== done.id && ['pending', 'dispatched'].includes(r.status))) return done;
    // These are the chat's *other* done pages. The request whose result has just arrived is excluded by id, so its page
    // reaches the turn once, as `captured`: joining every done peer, this one included, handed page 1 twice (handoff
    // §6.2 #36). It was only hidden before by `captured` carrying a title line the stored page does not.
    const others = peers.filter(r => r.id !== done.id && r.status === 'done').map(r => r.result?.page).filter(Boolean);
    const capturedAll = [...others, captured || text].filter(Boolean).join('\n\n---\n\n');
    const host = store.readonly().groups.find(g => g.id === done.groupId), own = host?.bots.some(b => b.id === done.botId);
    const follow = `${own ? '' : `@${done.botName} `}Here is the page you asked for. Continue the task with it.`;
    // The agent POST times out at 15s. A 1:1 model turn can take minutes, so
    // do not hold that request open for it.
    void Promise.resolve(continueRun(store, {groupId: done.groupId, message: follow, page: String(capturedAll).slice(0, 4000), directBotId: own ? done.botId : null, chatKey: done.chatKey, browserDepth: done.depth + 1}))
      .catch(error => store.update(s => say(s, done.chatKey, `The result could not be handed back to ${done.botName}: ${error.message}`)))
      // That handler is itself a write (a paused or restoring workspace refuses
      // it), and an unhandled rejection takes the whole server down.
      .catch(error => console.error('Handing a page back to a bot:', error.message));
  }
  return done;
}

/** A person takes over the page a bot asked for, to sign in or answer a
 * challenge the browser cannot pass on its own.
 *
 * The page is opened in a context the runtime keeps until `handBackTakeover`,
 * so a cookie earned here survives from one call to the next — and nothing
 * else: the next capture still starts with a fresh, signed-out context. The
 * request stays waiting on a person meanwhile, so a takeover that times out
 * leaves nothing stuck: the runtime refuses a second takeover and that bot's page
 * while the person is holding it, and the request can be taken over again. The
 * bot is resumed when the person hands the page back, with the page as they
 * left it. */
export async function beginTakeover(store, requestId, {actor = null, workspaceId = null, runtime = browserRuntime} = {}) {
  // `read()`, not `readonly()`: the request object is handed to the caller and the live view keeps a reference to it.
  const request = (store.read().browserRequests || []).find(r => r.id === requestId);
  if (!request) fail('Browser request not found.', 404);
  if (['done', 'failed', 'denied'].includes(request.status)) fail('That browser request has already finished.', 409);
  if (runtime.mode === 'agent' || !runtime.available()) fail(`No browser is available on this server to take over. ${runtime.mode === 'agent'
    ? 'This install only runs browser requests on a paired device (BROWSER_RUNTIME=agent).'
    : 'Set AGENT_BROWSER_ALLOWLIST (a host list, or * for any public site) and install Chrome, or point AGENT_BROWSER_PATH at one.'}`, 409);
  // A takeover always opens on the server's browser, which holds no browser account and which a bot pinned to one
  // computer never uses.
  const {account, missing} = browserAccountOf(store.read(), request.botId);
  if (missing) fail(ACCOUNT_GONE, 409);
  if (account) fail(ACCOUNT_TAKEOVER, 409);
  if (browserDeviceOf(store.read(), request.botId)) fail(PINNED_TAKEOVER, 409);
  const view = await runtime.beginLive({url: request.url, requestId: request.id, openedBy: actor, workspaceId, lane: browserLane(store, request.botId)});
  return {...view, requestId: request.id};
}

/** The person is done: hand the page they reached back to the bot that asked.
 * The context is disposed either way — a takeover is not a session the next
 * capture inherits. */
export async function handBackTakeover(store, sessionId, {workspaceId, runtime = browserRuntime} = {}) {
  const {requestId, page} = await runtime.endLive(sessionId, {workspaceId});
  if (!requestId) return {handedBack: false, reason: 'That takeover was not opened for a bot request.', page};
  // `read()`: the object goes to `finishBrowserRequest`, which settles it.
  const request = (store.read().browserRequests || []).find(r => r.id === requestId);
  if (!request || ['done', 'failed', 'denied'].includes(request.status)) return {handedBack: false, reason: 'That browser request has already finished.', page};
  const url = page?.url || request.url;
  const text = String(page?.text || '');
  const result = {
    url, finalUrl: url, title: page?.title || null,
    excerpt: text.slice(0, 600), text: text.slice(0, 60000),
    elements: Array.isArray(page?.elements) ? page.elements : [],
    elementCount: Number(page?.elementCount) || 0,
    blockedRequests: Number(page?.blockedRequests) || 0,
    engine: 'browser', capturedAt: stamp(),
  };
  const done = await finishBrowserRequest(store, request, {ok: true, result});
  // The owner signed in and the bot was handed what they reached: that left the app too.
  await store.update(s => logActivity(s, {botId: request.botId, kind: 'outside', text: `${request.botName} was handed ${hostOf(url) || url} after you signed in.`, threadId: request.chatKey}));
  return {handedBack: true, requestId, request: done, page};
}

/** Fail every page a device was sent and will not deliver: its computer has stopped being seen, or the
 * page is past its deadline. The task is failed first, so a device that wakes later is not handed it, and
 * the request then finishes like any failed page, which lets a run that waited on it carry on. A page whose
 * task already ended but whose request was never told — the server crashed between a replacement's revoke
 * and its page finish, or between a task's last write and the request's — is settled from the task's own
 * row here, so a result that already exists is never left waiting for a report that already happened.
 * A page whose bot's tab the owner holds (a takeover) is parked on the device until the hand back, so its deadline is
 * not reached while they drive: it is pushed on to a full wait from now on each pass, so the hand back still has one.
 * Returns how many pages were settled. */
export async function expireBrowserTasks(store, hooks = resultHooks, nowMs = Date.now(), {hub = browserLive} = {}) {
  if (typeof store.get !== 'function') return 0;
  let expired = 0;
  for (const request of (store.readonly().browserRequests || []).filter(r => r.status === 'dispatched' && r.via === 'agent')) {
    const ids = request.agentTaskIds || [];
    const rows = ids.map(id => store.get('SELECT status FROM agent_tasks WHERE id=?', id));
    // Every task of this request has already ended: the outcome is in its row, so the page is settled from it (the
    // newest one, the same row a report would have been read from). One task still queued or running means the
    // device may still be asked below, so nothing is settled here.
    if (ids.length && rows.every(row => row && ['done', 'failed'].includes(row.status))) {
      if (await onAgentTaskResult(store, ids[ids.length - 1], hooks)) expired++;
      continue;
    }
    for (const taskId of ids) {
      const task = store.get('SELECT agent_id,status FROM agent_tasks WHERE id=?', taskId);
      if (!task || !['queued', 'running'].includes(task.status)) continue;
      const device = store.get('SELECT last_seen_at,paired_at,revoked_at,workspace_id FROM agents WHERE id=?', task.agent_id);
      const offline = !agent.agentOnline(device, nowMs);
      const late = Number.isFinite(request.notAfter) && nowMs > request.notAfter;
      if (!offline && late && device?.workspace_id && hub.isDriving(device.workspace_id, request.botId)) {
        await store.update(s => { const live = (s.browserRequests || []).find(r => r.id === request.id && r.status === 'dispatched'); if (live) live.notAfter = nowMs + BROWSER_WAIT_MS; });
        continue;
      }
      const reason = offline ? 'Your computer went offline before it opened the page. Start the app on it again, then ask again.'
        : late ? 'Your computer did not open the page in time.' : null;
      if (!reason) continue;
      agent.failAgentTasks(store, [taskId], reason);
      // A request an outbox item is waiting on may have reached the page before the app again lost it, so the item becomes
      // `unknown` rather than `failed`: it is never resent, and the owner is told to check (spec §8.2).
      if (request.outboxId) {
        try {
          const {settleUnknown} = await import('./outbox.js');
          await settleUnknown(store, request.outboxId, {now: nowMs, reason: `${reason} It may have gone out.`});
        } catch { /* the item was dropped meanwhile: nothing to settle */ }
      }
      if (await onAgentTaskResult(store, taskId, hooks)) expired++;
    }
    // A dispatched page with no task behind it (a crash between the claim and the enqueue) has nothing to report
    // and never will: past the same ten-minute deadline it is failed like a page a device did not open in time.
    if (!ids.length) {
      const deadline = Number.isFinite(request.notAfter) ? request.notAfter : Date.parse(request.updatedAt) + BROWSER_WAIT_MS;
      if (nowMs > deadline) {
        await finishBrowserRequest(store, request, {ok: false, error: 'Your computer did not open the page in time.'}, hooks);
        expired++;
      }
    }
  }
  // A denied page that an item waits on (a sign-in answered Not now, a bot removed) never reports: settle the item,
  // so nothing sits `sending` on a request that will not run. Steps that had already acted when the wall came are
  // remembered on the row (`outboxRan`), so the item says "may have gone out" rather than claiming nothing did.
  // `settleFromBrowser` is a no-op once the item settled, so this pass costs nothing after the first look.
  for (const request of (store.readonly().browserRequests || []).filter(r => r.outboxId && r.status === 'denied')) {
    try {
      const {settleFromBrowser} = await import('./outbox.js');
      const stopped = request.outboxRan === true
        ? 'The sign-in wall came after the steps had already acted, and the card closed without a sign-in.'
        : 'The page was stopped before it ran.';
      await settleFromBrowser(store, request, {ok: false, ran: request.outboxRan === true, error: stopped});
    } catch { /* settled meanwhile, or the item is gone */ }
  }
  return expired;
}

/** Run `expireBrowserTasks` on a short cadence, so a page waits a bounded time even when no device beats. */
export function startBrowserExpiry(ws, intervalMs = 30000) {
  return startSweep('Browser expiry', () => expireBrowserTasks(ws), {intervalMs, ws});
}

/** Revoke a computer and finish the pages it will never open. Revoking fails its queued and running work, and a run
 * waiting on one of those pages only carries on when its request is finished, so each page's request is told here:
 * the admin's revoke and a re-pair both come through this. The live hub is told at once, so the revoked computer
 * stops serving the live view the moment it is revoked, not when its last poll goes stale. */
export async function revokeAgentFinishingPages(store, agentId, hooks = {}, hub = browserLive) {
  const pages = store.all(
    "SELECT id FROM agent_tasks WHERE agent_id=? AND kind IN ('browser.capture','browser.action') AND status IN ('queued','running')",
    agentId,
  ).map(task => task.id);
  const result = agent.revokeAgent(store, agentId);
  hub.drop(agentId);
  for (const id of pages) {
    try { await onAgentTaskResult(store, id, hooks); }
    catch (error) { console.error('Browser revocation:', error.message); }
  }
  return result;
}

/** On a re-paired computer's heartbeat, before anything reads which computer holds what: move the accounts and bot
 * pins of the pairings it proved it replaces (`agent.pendingReplacement`), then retire them. The record is the proof
 * the computer gave at pairing, so an old row the owner removed in between still hands its accounts over: removing
 * the old computer between the pair and the first beat must not strand them on a row nothing beats as. An old row of
 * another workspace counts for nothing; the move comes first and both steps are idempotent: a failure anywhere
 * leaves the record, the beat fails (so the computer is sent no list it would wipe jars by), and the next beat
 * finishes. The revoke and the record's removal are one write. */
export async function finishReplacement(store, agentId, hooks = {}) {
  const listed = agent.pendingReplacement(store, agentId);
  if (!listed.length) return 0;
  const me = store.get('SELECT workspace_id FROM agents WHERE id=?', agentId);
  const old = listed.filter(id => id !== agentId && store.get('SELECT 1 AS x FROM agents WHERE id=? AND workspace_id=?', id, me?.workspace_id));
  if (old.length) {
    await store.update(s => {
      for (const id of old) repointDevice(s, id, agentId);
      // A beat that retries after a failure between this write and the revoke below must not say the same
      // replacement twice: the move is idempotent, so the line is too.
      const gone = old[old.length - 1];
      if (!(s.events || []).some(e => e.type === 'agent' && e.meta?.agentId === gone && /was replaced by a computer that proved/.test(e.message)))
        activity(s, 'agent', 'A local agent was replaced by a computer that proved it was the same one. Its pages in flight were failed, and its accounts moved.', {agentId: gone});
    });
  }
  const pages = old.length ? store.all(
    `SELECT id FROM agent_tasks WHERE agent_id IN (${old.map(() => '?').join(',')}) AND kind IN ('browser.capture','browser.action') AND status IN ('queued','running')`, ...old,
  ).map(task => task.id) : [];
  store.transaction(() => {
    for (const id of old) agent.revokeAgent(store, id);
    for (const id of [agentId, ...listed]) store.run('DELETE FROM kv WHERE key=?', agent.replacesKey(id));
  });
  // The retired computers stop serving the live view at once, not when their last poll goes stale.
  for (const id of old) browserLive.drop(id);
  for (const id of pages) {
    try { await onAgentTaskResult(store, id, hooks); }
    catch (error) { console.error('Browser revocation:', error.message); }
  }
  return old.length;
}

/** An agent reported on a task. A task that will retry changes nothing yet. */
export async function onAgentTaskResult(store, taskId, hooks = {}) {
  const request = (store.read().browserRequests || []).find(r => (r.agentTaskIds || []).includes(taskId));
  if (!request || typeof store.get !== 'function') return null;
  const row = store.get('SELECT status,result,error FROM agent_tasks WHERE id=?', taskId);
  if (!row || !['done', 'failed'].includes(row.status)) return null;
  let result = null;
  try { result = row.result ? JSON.parse(row.result) : null; } catch { /* Unreadable result: reported as empty. */ }
  return finishBrowserRequest(store, request, {ok: row.status === 'done', result, error: row.error}, hooks);
}
