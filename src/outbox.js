/** The outbox: items waiting for approval and for their lane's next slot, in the workspace's own database.
 *
 * Spec §8.2 and §8.3. Items live for hours or days, so they get their own table (`outbox_items`, schema v17), written by
 * direct SQL here, the way `attachments` and `records` are. They do not go in kv, which a backup leaves out, and not in
 * one JSON blob rewritten on every change.
 *
 * The rules are pure and live in `shared/outbox.js`: the status chain, the pacer
 * `max(now, lastScheduledAt) + random(window)`, lanes, the batch card and the restart rules. This module is the SQL and
 * the one write that must happen before a call: `claimSend` marks an item `sending` in its own update, so a crash in the
 * middle is `unknown` rather than a second send.
 */
import crypto from 'node:crypto';
import {fail} from './http.js';
import {logActivity} from '../shared/activity-log.js';
import {addChatMessages} from '../shared/chats.js';
import * as recordsModuleImport from './records.js';
import {
  ITEM_STATUSES, OPEN_STATUSES, draftItem, answerItem as answerRules, laneSettings, nextSlot, laneHold,
  settleOnStart, settleRestored, ITEM_REFUSALS, failedLine, itemActionProblem,
} from '../shared/outbox.js';
import {isActive} from '../shared/goals.js';

const now = () => new Date().toISOString();

/** A stable JSON encoding, so the same payload always hashes the same whatever order its keys were written in. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}

/** The hash an approval covers: the account, the call (or skill version) and every parameter with its text (spec §8.2). */
export function payloadHash(item) {
  return crypto.createHash('sha256').update(canonical({account: item.account ?? null, lane: item.lane ?? null, action: item.action ?? null})).digest('base64url').slice(0, 32);
}

function needsStore(store) {
  if (typeof store?.run !== 'function') fail('The outbox needs the server database.', 501);
}

const goalOf = (store, id) => {
  const goal = (store.readonly().goals || []).find(g => g.id === id);
  if (!goal) fail('Goal not found.', 404);
  return goal;
};

const parse = (text, fallback) => { try { const v = JSON.parse(text); return v ?? fallback; } catch { return fallback; } };

/** One row as a caller sees it: the payload's fields, the status and times, and nothing internal. */
const publicItem = row => row ? ({
  id: row.id, goalId: row.goal_id, lane: row.lane, account: row.account,
  ...(row.payload ? parse(row.payload, {}) : {}),
  payloadHash: row.payload_hash, status: row.status,
  fireAt: row.fire_at, timerId: row.timer_id,
  approval: parse(row.approval, null), result: parse(row.result, null), error: row.error,
  // Why an item is `unknown`: a restart while it was being sent. The goal page shows it, so it survives a reopen.
  ...(row.status === 'unknown' && row.error ? {unknownReason: row.error} : {}),
  createdAt: row.created_at, updatedAt: row.updated_at, scheduledAt: row.scheduled_at, sentAt: row.sent_at,
}) : null;

// Insertion order, not id order: drafts made in one turn share a timestamp, and the id order is not the order the
// owner saw them in.
const allRows = (store, goalId) => store.all('SELECT * FROM outbox_items WHERE goal_id=? ORDER BY created_at, rowid', goalId).map(publicItem);

/** A goal's items, oldest first. */
export function itemsOf(store, goalId) {
  return allRows(store, goalId);
}

/** One item, or null. */
export function itemOf(store, id) {
  return publicItem(store.get('SELECT * FROM outbox_items WHERE id=?', id));
}

const write = (store, item) => store.run(
  `INSERT INTO outbox_items (id, goal_id, lane, account, payload, payload_hash, status, fire_at, timer_id, approval, result, error, created_at, updated_at, scheduled_at, sent_at)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
   ON CONFLICT(id) DO UPDATE SET lane=excluded.lane, account=excluded.account, payload=excluded.payload,
     payload_hash=excluded.payload_hash, status=excluded.status, fire_at=excluded.fire_at, timer_id=excluded.timer_id,
     approval=excluded.approval, result=excluded.result, error=excluded.error, updated_at=excluded.updated_at,
     scheduled_at=excluded.scheduled_at, sent_at=excluded.sent_at`,
  item.id, item.goalId, item.lane ?? null, item.account ?? null, canonical({action: item.action ?? null, title: item.title ?? '', preview: item.preview ?? ''}),
  item.payloadHash, item.status, item.fireAt ?? null, item.timerId ?? null,
  item.approval ? JSON.stringify(item.approval) : null, item.result ? JSON.stringify(item.result) : null, item.error ?? null,
  item.createdAt, item.updatedAt, item.scheduledAt ?? null, item.sentAt ?? null,
);

/** Add one draft. Its hash covers what it will send, so anything the owner edits afterwards changes the hash.
 * The action is checked at once: an item that could never send must not sit waiting for an approval. */
export async function addItem(store, body, {now: at = NOW(), makeId = () => crypto.randomUUID()} = {}) {
  needsStore(store);
  const goal = goalOf(store, body.goalId);
  const problem = itemActionProblem(body.action);
  if (problem) fail(problem, 400);
  const item = draftItem({goalId: goal.id, lane: body.lane, account: body.account, action: body.action, title: body.title, preview: body.preview, status: body.status, now: at, makeId});
  item.payloadHash = payloadHash(item);
  write(store, item);
  return item;
}
const NOW = () => Date.now();

/** The owner's answer to one item. An edit clears the approval, so the changed payload is approved again. */
export async function answerItem(store, id, answer, {now: at = Date.now(), by = null} = {}) {
  needsStore(store);
  const item = itemOf(store, id);
  if (!item) fail('That draft was not found.', 404);
  const out = answerRules(item, answer, {now: at});
  if (out.refusal) fail(out.refusal, 409);
  const next = {...item, ...out, updatedAt: new Date(at).toISOString()};
  if (answer === 'approve') next.approval = {mode: 'item', by, at: new Date(at).toISOString()};
  if (answer === 'edit') { next.approval = null; next.fireAt = null; next.scheduledAt = null; next.timerId = null; }
  if (answer === 'drop') { next.approval = null; next.fireAt = null; }
  // An edit can change what the item sends, so the hash is taken again over the new payload.
  next.payloadHash = payloadHash(next);
  write(store, next);
  return next;
}

/** Claim a send: `sending` in its own update, before any call, so a crash is `unknown` rather than a second send. The
 * hash is checked again here, so a payload changed after approval never goes out. */
export async function claimSend(store, id, {now: at = Date.now()} = {}) {
  needsStore(store);
  const item = itemOf(store, id);
  if (!item) fail('That draft was not found.', 404);
  if (item.status === 'sending') fail('This one is being sent right now.', 409);
  if (item.status === 'sent') fail('This one has already gone out.', 409);
  if (item.status === 'unknown') fail('This one may have gone out already, so check before sending it again.', 409);
  if (item.status === 'cancelled') fail('This one was dropped.', 409);
  if (item.status === 'draft') fail('This one is still waiting for you.', 409);
  if (payloadHash(item) !== item.payloadHash) fail('What this would send changed after it was approved, so it needs approving again.', 409);
  const next = {...item, status: 'sending', updatedAt: new Date(at).toISOString()};
  write(store, next);
  return next;
}

/** Record a send that the call's own result proves. Without a result the item is never `sent`. */
export async function settleSent(store, id, result, {now: at = Date.now()} = {}) {
  const item = itemOf(store, id);
  if (!item) fail('That draft was not found.', 404);
  if (item.status !== 'sending') fail('Only a send that is under way can be settled.', 409);
  if (!result || typeof result !== 'object') fail('A sent item needs the call\'s own result.', 400);
  const next = {...item, status: 'sent', result, sentAt: new Date(at).toISOString(), updatedAt: new Date(at).toISOString()};
  write(store, next);
  return next;
}

/** The call failed. The item is `failed` with the reason, never `sent`. A settled item (sent/unknown/cancelled) is
 * left as it is: an expiry or a late failure must not downgrade a send the evidence already proved. */
export async function settleFailed(store, id, error, {now: at = Date.now()} = {}) {
  const item = itemOf(store, id);
  if (!item) fail('That draft was not found.', 404);
  if (['sent', 'unknown', 'cancelled'].includes(item.status)) return item;
  const next = {...item, status: 'failed', error: String(error || 'the app said no').slice(0, 300), updatedAt: new Date(at).toISOString()};
  write(store, next);
  return next;
}

/** A send that may have happened. Never resent, and the owner is told. A proven `sent` item is never downgraded. */
export async function settleUnknown(store, id, {now: at = Date.now(), reason = null} = {}) {
  const item = itemOf(store, id);
  if (!item) fail('That draft was not found.', 404);
  if (['sent', 'cancelled'].includes(item.status)) return item;
  if (item.status === 'unknown') return item;
  const why = reason ? String(reason).slice(0, 300) : 'the app stopped while this was being sent';
  const next = {...item, status: 'unknown', unknownReason: why, error: why, updatedAt: new Date(at).toISOString()};
  write(store, next);
  return next;
}

/** The restart pass: an item still `sending` when the server comes back becomes `unknown`. Returns what changed, in the
 * order it changed, so the caller can say one line for each. */
export async function startOutbox(store, {now: at = Date.now()} = {}) {
  needsStore(store);
  const rows = store.all("SELECT * FROM outbox_items WHERE status='sending'").map(publicItem);
  const changed = settleOnStart(rows, {now: at});
  // The reason is part of the record, not only the returned value: the goal page reads it back.
  for (const item of changed) write(store, {...item, error: item.unknownReason});
  return changed;
}

/** The restore pass: `sending` becomes `unknown`, `scheduled` goes back to `approved` with its timer cancelled, and a
 * draft stays a draft (spec §9.4). */
export async function settleRestoredItems(store, {now: at = Date.now()} = {}) {
  needsStore(store);
  const rows = store.all('SELECT * FROM outbox_items').map(publicItem);
  const changed = settleRestored(rows);
  for (const item of changed) write(store, {...item, updatedAt: new Date(at).toISOString()});
  return changed;
}

/** Schedule a lane's approved items: each gets `max(now, lastScheduledAt) + random(window)`, and a timer is stored for
 * it so the item waits on a task, never on a process timer. Items late after downtime go one per gap, in order. */
export async function rescheduleBatch(store, goalId, laneKey, {now: at = Date.now(), random = Math.random, makeId = () => crypto.randomUUID()} = {}) {
  needsStore(store);
  const goal = goalOf(store, goalId);
  const lane = laneSettings(goal, laneKey);
  const items = allRows(store, goalId).filter(i => i.lane === laneKey && i.status === 'approved')
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  if (!items.length) return [];
  // The lane's last scheduled send, so a batch chains from where the lane already is.
  const last = store.get("SELECT MAX(fire_at) AS at FROM outbox_items WHERE lane=? AND status IN ('scheduled','sending','sent')", laneKey)?.at;
  let lastScheduledAt = last ? Date.parse(last) : null;
  const out = [];
  const timers = [];
  for (const item of items) {
    const slot = nextSlot(lane, {now: at, lastScheduledAt, random});
    lastScheduledAt = slot.fireAt;
    const timerId = makeId();
    const next = {...item, status: 'scheduled', fireAt: new Date(slot.fireAt).toISOString(), scheduledAt: new Date(at).toISOString(), updatedAt: new Date(at).toISOString(), timerId};
    write(store, next);
    out.push(next);
    // The item waits on a stored task, never on a process timer (spec §3.1, §8.1). The task carries the goal and the
    // item it releases, and the kill switch holds it like any other acting task.
    timers.push({kind: 'timer', idempotencyKey: `outbox:${item.id}`, title: `Send: ${item.title || 'an item'}`, payload: {goalId, botId: null, timer: {at: slot.fireAt, label: item.title || 'Send', then: {outbox: item.id}}}});
  }
  // The timers are enqueued in the same pass, so an item is never `scheduled` with nothing to fire it.
  const {enqueueTask} = await import('../shared/tasks.js');
  await store.update(s => { for (const spec of timers) enqueueTask(s, spec); return true; });
  return out;
}

/** The timers that are waiting now, one per scheduled item of a goal: the queue's own rows, so a restart does not move
 * a drawn window (spec §8.1, §9.4). */
export async function pendingTimers(store, goalId) {
  return (store.readonly().tasks || []).filter(t => t.kind === 'timer' && t.payload?.goalId === goalId && ['queued', 'paused'].includes(t.status));
}

/** Send one approved item, now. Claimed `sending` before the call, so a crash is `unknown` rather than a second send;
 * the payload hash is checked again, so what goes out is what the owner approved; `sent` needs the call's own result.
 *
 * A connector item runs through the same `useConnector` a chat call uses. A browser item runs a trusted skill (spec
 * §8.2): `sendSkillItem` compiles the plan, opens the page through the browser machinery under the item's id, and the
 * item stays `sending` until that page reports back (`settleFromBrowser` here, the timeout in `expireBrowserTasks`).
 * `use` and `dispatch` are injected so a test never reaches a network or a device. */
export async function sendOne(store, id, {now: at = Date.now(), use = null, deviceId = null, dispatch = null} = {}) {
  needsStore(store);
  const item = itemOf(store, id);
  if (!item) fail('That draft was not found.', 404);
  // The claim is the gate: a second caller gets the 409 that says it is under way or already settled.
  const claimed = await claimSend(store, id, {now: at});
  const send = use || ((connector, tool, args) => import('./connector-use.js').then(m => m.useConnector(store, connector, tool, args, {deviceId})));
  const goal = (store.readonly().goals || []).find(g => g.id === claimed.goalId) || null;
  const call = claimed.action?.connector || null;
  const skillRef = claimed.action?.skill || null;
  const refuse = async (reason) => {
    const failed = await settleFailed(store, id, reason, {now: at});
    await store.update(s => { logActivity(s, {kind: 'goal', text: `Outbox: ${claimed.title || id} was not sent. ${String(reason).slice(0, 160)}`}); return true; });
    return {ok: false, status: 'failed', item: failed, reason};
  };
  if (!call && !skillRef) return refuse('This item names no connector call and no skill, so nothing went out.');
  if (!call) return sendSkillItem(store, claimed, skillRef, {at, goal, refuse, dispatch});
  const connector = (store.readonly().connectors || []).find(c => c.id === call.id) || null;
  if (!connector) return refuse(`${call.id} was removed, so nothing was sent.`);
  if ((connector.status || 'ready') !== 'ready') return refuse(`${connector.name} needs reconnecting, so nothing was sent.`);
  let outcome;
  try { outcome = await send(connector, call.tool, call.args || {}); }
  catch (error) {
    // The call may have reached the server. It is never resent, and the owner is told to check.
    const unknown = await settleUnknown(store, id, {now: at, reason: `${String(error?.message || 'The call failed.')} It may have gone out.`});
    await store.update(s => { logActivity(s, {kind: 'goal', text: `Outbox: ${claimed.title || id} may have gone out. ${String(error?.message || '').slice(0, 160)}`}); return true; });
    return {ok: false, status: 'unknown', item: unknown, reason: error?.message || 'The call failed.'};
  }
  if (!outcome || outcome.ok !== true) return refuse(outcome?.text || 'The app said no.');
  // `sent` needs evidence: the call's own success result, with an id or a link where the tool returns one.
  const result = {url: outcome.url || null, externalId: outcome.externalId || outcome.id || null, text: String(outcome.text || '').slice(0, 500)};
  const sent = await settleSent(store, id, result, {now: at});
  // A sent item writes its link and id into a collection, so a report can find it (spec §8.2). Records are their
  // own table written by direct SQL: `store`, never the state document — and `addRecord` takes a store. A goal that
  // keeps no `sent` collection, or has reached its record cap, is not a failed send: the item itself still carries
  // the result. Anything else is a bug worth hearing about, so it is not swallowed silently.
  try {
    recordsModuleImport.addRecord(store, claimed.goalId, 'sent', {site: call.args?.to?.[0] || '', lane: claimed.lane, itemId: claimed.id, externalId: result.externalId, url: result.url, sentAt: sent.sentAt}, {fromOutside: false});
  } catch (error) {
    if (!/at most 20,000 records/.test(String(error?.message || ''))) console.error('Outbox sent-record:', error?.message ?? error);
  }
  await store.update(s => {
    logActivity(s, {kind: 'outside', text: `A goal sent an email to ${(call.args?.to || []).join(', ') || 'a recipient'}: "${String(call.args?.subject || '').slice(0, 80)}".`});
    return true;
  });
  return {ok: true, status: 'sent', item: itemOf(store, id), result, goal};
}

/** The risk classes an item's own approval clears on its page's origin (spec §8.2: the item is the per-payload yes,
 * and the device still refuses any other risky control). One action, its classes: never more. */
const SKILL_ITEM_RISKS = {
  message: ['send'], reply: ['send', 'post'], comment: ['post'], publish: ['post'], invite: ['send'],
  submit: ['send', 'post'], book: ['send'], purchase: ['spend'], pay: ['spend'], delete: ['delete'],
};

const rosterBot = (state, id) => (state.groups || []).flatMap(g => g.bots || []).find(b => b.id === id) || null;

/** The page behind a browser item (spec §8.2): compile the owner-trusted skill and its approved parameters into
 * the plan, open it through the browser machinery under this item's id, and leave the item `sending` until the page
 * reports back. Anything the approval no longer covers — a replaced version, a revoked trust, a moved account, the
 * goal paused, no device that runs skills — refuses with one line and opens nothing. */
async function sendSkillItem(store, claimed, ref, {at, goal, refuse, dispatch}) {
  if (goal && !isActive(goal)) return refuse('its goal is paused, so nothing went out.');
  const state = store.read();
  const {findSkill, planSkillRun} = await import('../shared/services.js');
  const {profile, skill} = findSkill(state.services, ref);
  if (!skill || skill.version !== ref.version) return refuse('The skill this item was approved for is gone, or became a new version. Nothing was sent.');
  if (skill.status !== 'trusted') return refuse('That skill is not trusted yet. Trust it on the service page, then send this.');
  const plan = planSkillRun(skill, profile, ref.params || {});
  if (!plan.ok) return refuse(plan.problems[0] || 'The skill plan was refused.');
  const botId = typeof ref.botId === 'string' && ref.botId ? ref.botId : goal?.leadBotId || null;
  const bot = rosterBot(state, botId);
  if (!bot) return refuse('The bot that was to open this page is gone. Nothing was sent.');
  const {browserAccountOf} = await import('../shared/browser-accounts.js');
  const {account, missing} = browserAccountOf(state, bot.id);
  if (missing) return refuse('This bot\'s browser account no longer exists. Choose another on the bot\'s Edit page. Nothing was sent.');
  // The approval covers one account: the bot's live pin must still name it (spec §3.1, by item as by call).
  if (claimed.account && (!account || (account.id !== claimed.account && account.name !== claimed.account)))
    return refuse(`${bot.name} no longer signs in as ${claimed.account}, so this approval covers nothing. Nothing was sent.`);
  const {SKILL_RUN_V1} = await import('../shared/device-features.js');
  const {hostOf, approvedFor} = await import('../shared/bot-browser.js');
  const iso = new Date(at).toISOString();
  const row = {
    id: crypto.randomUUID(), kind: 'browser.action', skill: true, check: plan.check,
    botId: bot.id, botName: bot.name, groupId: goal?.groupId || 'home',
    chatKey: goal?.groupId ? `team-${goal.groupId}` : bot.id,
    runId: null, outboxId: claimed.id, title: claimed.title || '',
    url: plan.url, steps: plan.steps, needs: [SKILL_RUN_V1],
    // The item's approval is the owner's yes for its own action, on its own origin: the device still refuses
    // anything else risky, and a plan with no outward action clears nothing at all.
    approved: (SKILL_ITEM_RISKS[skill.action] || []).map(action => approvedFor(action, plan.url)),
    status: 'pending', agentTaskIds: [], result: null, error: null, depth: 0,
    createdAt: iso, updatedAt: iso,
  };
  await store.update(s => { (s.browserRequests ??= []).push(row); return true; });
  const sendPage = dispatch || (await import('./bot-browser.js')).dispatchBrowserRequest;
  try {
    await sendPage(store, row.id, {actor: 'outbox', needs: [SKILL_RUN_V1]});
  } catch (error) {
    const reason = String(error?.message || 'The page could not be sent to a computer.').slice(0, 300);
    await store.update(s => {
      const live = (s.browserRequests || []).find(r => r.id === row.id);
      if (live && live.status === 'pending') { live.status = 'failed'; live.error = reason; live.updatedAt = new Date().toISOString(); }
      return true;
    });
    return refuse(reason);
  }
  await store.update(s => { logActivity(s, {kind: 'goal', text: `Outbox: ${claimed.title || claimed.id} is going out on ${hostOf(plan.url) || plan.url}.`}); return true; });
  return {ok: true, status: 'sending', item: itemOf(store, claimed.id), goal, requestId: row.id};
}

/** A page's captured values, read as what they are (page text): at most 12 names, each text to 400 characters. */
function cleanSaved(saved) {
  const out = {};
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return out;
  for (const [key, value] of Object.entries(saved)) {
    if (typeof value !== 'string' || !value) continue;
    out[String(key).slice(0, 40)] = value.slice(0, 400);
    if (Object.keys(out).length >= 12) break;
  }
  return out;
}

/** The page behind a browser item reported back (spec §8.2). The rules, in the order the owner hears them:
 * - the page did not fit the skill's check before any step ran: `failed` — a broken skill, nothing was used;
 * - the check holds after the last step: `sent` — that is the evidence, nothing else;
 * - the steps ran but the check does not hold: `unknown`, never resent — it may have gone out;
 * - a failure with no step landed: `failed`; one where a click or a type landed: `unknown`.
 * One line goes to the goal's chat and the activity log, and a `sent` item writes its `sent` record — marked
 * outside, because its saved values are the page's own words. Returns {item, status, line}, or null when the
 * item settled already (a timeout got here first, or a restart did). */
export async function settleFromBrowser(store, request, {ok, result = null, error = null, ran = false, now: at = Date.now()} = {}) {
  needsStore(store);
  const item = itemOf(store, request.outboxId);
  if (!item || item.status !== 'sending') return null;
  const title = item.title || 'It';
  const {hostOf} = await import('../shared/bot-browser.js');
  const host = hostOf(result?.finalUrl || result?.url || request.url) || 'the page';
  const check = ok && result && typeof result === 'object' ? result.check : null;
  const acted = ran || (Array.isArray(result?.actions) && result.actions.some(a => a && a.ok && (a.op === 'click' || a.op === 'type')));
  let settled = null; let line = ''; let status = '';
  if (ok && check && check.before === false) {
    settled = await settleFailed(store, item.id, 'The page no longer fits this skill, so nothing on it was used.', {now: at});
    line = failedLine(item, 'the page no longer fits the saved skill');
    status = 'failed';
  } else if (ok && check && check.after === true) {
    const saved = cleanSaved(result.saved);
    settled = await settleSent(store, item.id, {
      url: result.finalUrl || result.url || null, externalId: null,
      text: String(result.excerpt || '').slice(0, 500), ...(Object.keys(saved).length ? {saved} : {}),
    }, {now: at});
    line = `${title} went out on ${host}.`;
    status = 'sent';
  } else if (ok || acted) {
    const reason = ok
      ? 'The steps ran, but the skill\'s proof did not appear on the page.'
      : `${String(error || 'The page failed on the way.').slice(0, 200)} It may have gone out.`;
    settled = await settleUnknown(store, item.id, {now: at, reason});
    line = ok ? `${title} may have gone out: its proof did not appear. Check the page.` : `${title} may have gone out: the page failed on the way. Check it.`;
    status = 'unknown';
  } else {
    const reason = String(error || 'The page could not be opened.').slice(0, 300);
    settled = await settleFailed(store, item.id, reason, {now: at});
    line = failedLine(item, reason);
    status = 'failed';
  }
  await store.update(s => {
    logActivity(s, {kind: status === 'sent' ? 'outside' : 'goal', text: `Outbox: ${line}`});
    try { addChatMessages(s, request.chatKey, [{role: 'system', kind: 'browser-result', text: line}], {trusted: true}); } catch { /* the chat is gone; the item and the log carry it */ }
    return true;
  });
  if (status === 'sent') {
    // Records are direct SQL over the store (not the state document). The row's own words came from the page,
    // so it is written outside-marked: a stand-up reads counts, never these strings (spec §9.1).
    try {
      recordsModuleImport.addRecord(store, item.goalId, 'sent', {site: host, lane: item.lane || '', itemId: item.id, externalId: null, url: settled.result?.url || null, sentAt: settled.sentAt}, {fromOutside: true});
    } catch (error) {
      if (!/at most 20,000 records/.test(String(error?.message || ''))) console.error('Outbox sent-record:', error?.message ?? error);
    }
  }
  return {item: settled, status, line};
}


/** Every item whose slot has come, oldest slot first, each in its own send. A batch approved together goes one per gap,
 * never in a burst; one failure does not stop the rest. Returns one summary per item attempted. */
export async function sendDue(store, {now: at = Date.now(), use = null} = {}) {
  needsStore(store);
  if (at < Date.now() - 0) { /* the caller's clock is its own */ }
  const due = store.all("SELECT id, fire_at FROM outbox_items WHERE status='scheduled' AND fire_at IS NOT NULL AND fire_at<=? ORDER BY fire_at, rowid", new Date(at).toISOString()).map(r => r.id);
  const out = [];
  for (const id of due) {
    // A send that came due while the app was down still waits for its own slot; the pass only takes what is due now.
    const item = itemOf(store, id);
    if (!item || item.status !== 'scheduled') continue;
    const result = await sendOne(store, id, {now: at, use});
    out.push({id, status: result.status, ok: result.ok, reason: result.reason});
  }
  return out;
}

/** Why a lane cannot take another item now, or null. The order is the order the card explains. */
export function laneRefusal(store, goalId, laneKey, {now: at = Date.now(), inQuiet = false} = {}) {
  const goal = goalOf(store, goalId);
  if (!isActive(goal)) return 'its goal is paused';
  const lane = laneSettings(goal, laneKey);
  const reason = laneHold(lane, allRows(store, goalId), {now: at, inQuiet});
  if (!reason) return null;
  return reason === 'paused' ? 'This lane is paused, so nothing went out.'
    : reason === 'cap' ? 'This lane has sent all it may today, so nothing went out.'
      : 'This lane is in its quiet hours, so nothing went out.';
}

export {ITEM_STATUSES, OPEN_STATUSES, ITEM_REFUSALS};
