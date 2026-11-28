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
import * as recordsModuleImport from './records.js';
import {
  ITEM_STATUSES, OPEN_STATUSES, draftItem, answerItem as answerRules, laneSettings, nextSlot, laneHold,
  settleOnStart, settleRestored, ITEM_REFUSALS,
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
  const goal = (store.read().goals || []).find(g => g.id === id);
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

/** Add one draft. Its hash covers what it will send, so anything the owner edits afterwards changes the hash. */
export async function addItem(store, body, {now: at = NOW(), makeId = () => crypto.randomUUID()} = {}) {
  needsStore(store);
  const goal = goalOf(store, body.goalId);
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

/** The call failed. The item is `failed` with the reason, never `sent`. */
export async function settleFailed(store, id, error, {now: at = Date.now()} = {}) {
  const item = itemOf(store, id);
  if (!item) fail('That draft was not found.', 404);
  const next = {...item, status: 'failed', error: String(error || 'the app said no').slice(0, 300), updatedAt: new Date(at).toISOString()};
  write(store, next);
  return next;
}

/** A send that may have happened. Never resent, and the owner is told. */
export async function settleUnknown(store, id, {now: at = Date.now(), reason = null} = {}) {
  const item = itemOf(store, id);
  if (!item) fail('That draft was not found.', 404);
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
  return (store.read().tasks || []).filter(t => t.kind === 'timer' && t.payload?.goalId === goalId && ['queued', 'paused'].includes(t.status));
}

/** Send one approved item, now. Claimed `sending` before the call, so a crash is `unknown` rather than a second send;
 * the payload hash is checked again, so what goes out is what the owner approved; `sent` needs the call's own result.
 *
 * A connector item runs through the same `useConnector` a chat call uses. A browser or skill item waits for Phase 8: it
 * fails closed with one line rather than improvising a page. `use` is injected so a test never reaches a network. */
export async function sendOne(store, id, {now: at = Date.now(), use = null, deviceId = null} = {}) {
  needsStore(store);
  const item = itemOf(store, id);
  if (!item) fail('That draft was not found.', 404);
  // The claim is the gate: a second caller gets the 409 that says it is under way or already settled.
  const claimed = await claimSend(store, id, {now: at});
  const send = use || ((connector, tool, args) => import('./connector-use.js').then(m => m.useConnector(store, connector, tool, args, {deviceId})));
  const goal = (store.read().goals || []).find(g => g.id === claimed.goalId) || null;
  const call = claimed.action?.connector || null;
  const refuse = async (reason) => {
    const failed = await settleFailed(store, id, reason, {now: at});
    await store.update(s => { logActivity(s, {kind: 'goal', text: `Outbox: ${claimed.title || id} was not sent. ${String(reason).slice(0, 160)}`}); return true; });
    return {ok: false, status: 'failed', item: failed, reason};
  };
  if (!call) return refuse('This item is a browser or skill action, and those need the app version that runs skills. Nothing was sent.');
  const connector = (store.read().connectors || []).find(c => c.id === call.id) || null;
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
  await store.update(s => {
    logActivity(s, {kind: 'outside', text: `A goal sent an email to ${(call.args?.to || []).join(', ') || 'a recipient'}: "${String(call.args?.subject || '').slice(0, 80)}".`});
    // A sent item writes its link and id into a collection, so a report can find it (spec §8.2). A goal that keeps no
    // `sent` collection, or has reached its record cap, is not a failed send: the item itself still carries the result.
    // Anything else is a bug worth hearing about, so it is not swallowed silently.
    try {
      recordsModuleImport.addRecord(s, claimed.goalId, 'sent', {site: call.args?.to?.[0] || '', lane: claimed.lane, itemId: claimed.id, externalId: result.externalId, url: result.url, sentAt: sent.sentAt}, {fromOutside: false});
    } catch (error) {
      if (!/at most 20,000 records/.test(String(error?.message || ''))) console.error('Outbox sent-record:', error?.message ?? error);
    }
    return true;
  });
  return {ok: true, status: 'sent', item: itemOf(store, id), result, goal};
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
