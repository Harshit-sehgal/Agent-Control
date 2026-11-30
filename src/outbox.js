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
  ITEM_STATUSES, OPEN_STATUSES, draftItem, answerItem as answerRules, laneSettings, placeSlot, laneHold, laneLine, inQuietWindow,
  settleOnStart, settleRestored, ITEM_REFUSALS, failedLine, itemActionProblem, editItem, laneKeys,
} from '../shared/outbox.js';
import {verdict, grantFor, scopeOf} from '../shared/asks.js';
import {connectorAction} from '../shared/connectors.js';
import {findSkill, planSkillRun} from '../shared/services.js';
import {isActive, ceilingsOf, MAX_TIMERS_PER_GOAL, MAX_TIMERS_PER_BOT} from '../shared/goals.js';
import {enqueueTask, cancelTask} from '../shared/tasks.js';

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
  item.id, item.goalId, item.lane ?? null, item.account ?? null, canonical({action: item.action ?? null, title: item.title ?? '', preview: item.preview ?? '', ...(item.botId ? {botId: item.botId} : {})}),
  item.payloadHash, item.status, item.fireAt ?? null, item.timerId ?? null,
  item.approval ? JSON.stringify(item.approval) : null, item.result ? JSON.stringify(item.result) : null, item.error ?? null,
  item.createdAt, item.updatedAt, item.scheduledAt ?? null, item.sentAt ?? null,
);

/** The skill a draft names, with its service stamped on (spec §8.2): an item approved for one service's `message@1`
 * must never run another service's `message@1` because the first was removed or the list moved. A name two services
 * share needs the service said. A draft may name a skill no service has yet (it is stamped when it is approved);
 * an approval needs exactly one (`required`). Returns the stamped action, or fails with the sentence. */
function stampService(state, action, {required = false, status = 400} = {}) {
  if (!action?.skill) return action;
  const ref = action.skill;
  const id = String(ref.id || '').trim();
  const [named, act] = id.includes(':') ? id.split(':', 2) : [null, id];
  const service = ref.service || named || null;
  const matches = (state.services || []).filter(p => (!service || p.service === service) && (p.skills || []).some(s => s.action === act || `${p.service}:${s.action}` === id));
  if (!matches.length && !required) return action;
  if (!matches.length) fail(service ? `${service} has no skill "${act}", so this cannot be approved.` : `No service has a skill "${act}", so this cannot be approved.`, status);
  if (matches.length > 1) fail(`More than one service has a skill "${act}": say which with \`service\`.`, status);
  return {skill: {...ref, service: matches[0].service}};
}

/** A skill item's bot must work this goal: an item is the goal's, so it never opens a page as another goal's bot or a
 * Home bot, in that bot's browser account. */
function goalBot(state, goal, botId) {
  const group = (state.groups || []).find(g => g.id === goal?.groupId);
  return (group?.bots || []).find(b => b.id === botId) || null;
}

/** Add one draft. Its hash covers what it will send, so anything the owner edits afterwards changes the hash.
 * The action is checked at once: an item that could never send must not sit waiting for an approval.
 *
 * With the goal's "Send without asking" ceiling on, the draft is approved at once and scheduled in its lane, keeping
 * its pacing, cap and quiet hours (the owner's choice). It stays a draft when the drafter read outside text
 * (`fromOutside`), or when a rule the owner set for that bot and that action says Ask each time or Deny: an explicit
 * rule beats the broader switch. */
export async function addItem(store, body, {now: at = NOW(), makeId = () => crypto.randomUUID(), fromOutside = false} = {}) {
  needsStore(store);
  const goal = goalOf(store, body.goalId);
  const problem = itemActionProblem(body.action);
  if (problem) fail(problem, 400);
  const state = store.readonly();
  const action = stampService(state, body.action);
  if (action?.skill?.botId && !goalBot(state, goal, action.skill.botId)) fail('The bot that would open this page is not on this goal\'s team.', 400);
  // The bot that drafted it, when one did: its timers count against that bot's "Timers a bot" (`draftingBot`).
  if (body.botId && !goalBot(state, goal, body.botId)) fail('The bot that drafted this is not on this goal\'s team.', 400);
  // A lane the goal does not have would be paced at default settings, around a lane the owner paused.
  const lanes = laneKeys(goal);
  if (lanes.length && body.lane != null && !lanes.includes(String(body.lane))) fail(`This goal has no lane called "${String(body.lane).slice(0, 60)}". Use one of its lanes: ${lanes.join(', ')}.`, 400);
  const item = draftItem({goalId: goal.id, lane: body.lane, account: body.account, action, title: body.title, preview: body.preview, status: body.status, botId: body.botId || null, now: at, makeId});
  item.payloadHash = payloadHash(item);
  write(store, item);
  if (item.status === 'draft' && ceilingsOf(goal).sendWithoutAsking && !fromOutside && mayGoWithoutAsking(store.read(), goal, item)) {
    // The draft is written already: an approval that cannot happen leaves it waiting for the owner, never a refusal.
    try {
      const approved = await answerItem(store, item.id, 'approve', {now: at, by: 'ceiling'});
      await armLane(store, goal.id, approved.lane, {now: at});
    } catch (error) {
      if (error?.status !== 409) throw error;
    }
    return itemOf(store, item.id);
  }
  return item;
}
const NOW = () => Date.now();

/** The bot whose rules an item is read by: a skill item's own bot, else the goal's lead (the bot `answerItem` and
 * `sendSkillItem` open its page as); a connector item's lead, else the goal's first bot. Null when none is on the team. */
function rulesBot(state, goal, item) {
  const id = item?.action?.skill ? (item.action.skill.botId || goal?.leadBotId) : (goal?.leadBotId || goalBotsOf(state, goal)[0]?.id);
  return goalBot(state, goal, id || null);
}

/** What an item would do, as the asks a run's own send is read by (`{action, target}` each), or null when it cannot be
 * read (its connector or skill is gone): the send path refuses those in its own words. */
function itemAsks(state, item) {
  if (item?.action?.connector) {
    const connector = (state.connectors || []).find(c => c.id === item.action.connector.id);
    if (!connector) return null;
    return [{action: connectorAction(connector, true, item.action.connector.tool), target: String(connector.account || connector.name || connector.id)}];
  }
  if (item?.action?.skill) {
    const {profile, skill} = findSkill(state.services, item.action.skill);
    if (!skill) return null;
    const plan = planSkillRun(skill, profile, item.action.skill.params || {});
    if (!plan.ok) return null;
    return (SKILL_ITEM_RISKS[skill.action] || []).map(action => ({action, target: plan.url}));
  }
  return null;
}

/** Would this item's send go without asking, by the same rules a run's send is read by? The goal's ceiling is on
 * (the caller checked), so this is the owner's own rules for the bot that acts: a Deny or an Ask each time on that
 * action and place keeps the draft for the owner. A payment or a delete always asks. */
function mayGoWithoutAsking(state, goal, item) {
  const checks = itemAsks(state, item);
  const bot = rulesBot(state, goal, item);
  if (!checks?.length || !bot) return false;
  return checks.every(({action, target}) => {
    const own = grantFor(state, bot.id, action, scopeOf({action, target}));
    if (own === 'ask' || own === 'deny') return false;
    return verdict(state, bot, action, target, {goalId: goal.id}).verdict === 'allow';
  });
}

/** Why an approved item may no longer go at its slot, by the owner's rules as they are now, or null. An item the goal's
 * "Send without asking" ceiling approved (`approval.mode: 'ceiling'`) goes only while that ceiling is on and the rules
 * would still let it go without asking: a Don't allow or an Ask each time set since, the ceiling turned off or Careful
 * applied, and it waits for the owner again. An item the owner approved answered its own ask, so only a Don't allow
 * stops it. An item whose call or bot cannot be read is left to the send path, which refuses it in its own words. */
export function ruleHold(state, goal, item) {
  if (!goal || !item?.approval) return null;
  const ceiling = item.approval.mode === 'ceiling';
  if (ceiling && !ceilingsOf(goal).sendWithoutAsking) return 'its goal no longer sends without asking';
  const checks = itemAsks(state, item);
  const bot = rulesBot(state, goal, item);
  if (!checks?.length || !bot) return null;
  for (const {action, target} of checks) {
    if (verdict(state, bot, action, target).verdict === 'deny') return `${bot.name} is set to Don't allow for this`;
    if (!ceiling) continue;
    if (grantFor(state, bot.id, action, scopeOf({action, target})) === 'ask') return `${bot.name} is set to Ask each time for this`;
    if (verdict(state, bot, action, target, {goalId: goal.id}).verdict !== 'allow') return 'your rules no longer let it go without asking';
  }
  return null;
}

/** An approved item the rules now stop goes back to the drafts: approval cleared, timer cancelled, nothing sent. With
 * `say`, one line in the goal's chat says so (a timer says it in its own line). */
export async function returnToDrafts(store, item, reason, {now: at = Date.now(), say = true} = {}) {
  const back = await answerItem(store, item.id, 'edit', {now: at});
  const goal = (store.readonly().goals || []).find(g => g.id === item.goalId) || null;
  const line = `${item.title || 'An outbox item'} was not sent: ${reason}. It went back to your drafts.`;
  await store.update(s => {
    logActivity(s, {kind: 'goal', text: `Outbox: ${line}`});
    if (say && goal?.groupId) {
      try { addChatMessages(s, `team-${goal.groupId}`, [{role: 'system', kind: 'timer', at: new Date(at).toISOString(), text: line}], {trusted: true}); } catch { /* the chat is gone; the log carries it */ }
    }
    return true;
  });
  return {ok: false, status: 'draft', item: back, reason};
}
const goalBotsOf = (state, goal) => (state.groups || []).find(g => g.id === goal?.groupId)?.bots || [];

/** The bot an item's timers count against for "Timers a bot": the bot that drafted it, else the bot that would open
 * its page, else the goal's lead, else its first bot; each only while it is on the goal's team. Null for a goal with no bots. */
export function draftingBot(state, goal, item) {
  for (const id of [item?.botId, item?.action?.skill?.botId, goal?.leadBotId]) if (id && goalBot(state, goal, id)) return id;
  return goalBotsOf(state, goal)[0]?.id || null;
}

/** Every timer task still waiting to release this item. */
const timersOfItem = (state, itemId) => (state.tasks || []).filter(t => t.kind === 'timer' && t.payload?.timer?.then?.outbox === itemId && ['queued', 'paused'].includes(t.status));

/** Cancel the timers waiting on an item, in the state document: an edited, dropped or re-armed item must not be
 * released by a slot drawn for what it was before. */
function cancelItemTimers(state, itemId) {
  for (const task of timersOfItem(state, itemId)) cancelTask(state, task.id);
}

/** Cancel the timers waiting on an item, as a store write: a Send now must not leave its old slot to fire again. */
export async function cancelTimersOf(store, itemId) {
  await store.update(s => { cancelItemTimers(s, itemId); return true; });
}

/** A scheduled item's slot moved by hand (the timer line's Edit): its row says the new time the timer now holds. */
export function moveItemSlot(store, item, fireAt) {
  write(store, {...item, fireAt, updatedAt: new Date().toISOString()});
}

/** The owner's answer to one item. An edit clears the approval, so the changed payload is approved again; an edit or
 * a drop cancels any timer waiting on it. Approving an item that is already approved or scheduled changes nothing.
 * Approving a skill item stamps the bot that will open its page and that bot's browser account onto it, so the hash
 * the approval covers names both: a different bot or account at the slot is a refusal, never a silent swap. */
export async function answerItem(store, id, answer, {now: at = Date.now(), by = null, changes = null} = {}) {
  needsStore(store);
  const item = itemOf(store, id);
  if (!item) fail('That draft was not found.', 404);
  const out = answerRules(item, answer, {now: at});
  if (out.refusal) fail(out.refusal, 409);
  if (answer === 'approve' && item.status !== 'draft') return item;
  // Edit with the owner's changes (spec §8.2): only the item's own title, preview and arguments move, checked by the same
  // pure rule the demo uses, and the hash below is taken over the new payload.
  const edited = answer === 'edit' && changes && typeof changes === 'object' ? editItem(item, changes) : null;
  if (edited?.refusal) fail(edited.refusal, 400);
  const next = {...item, ...(edited || {}), ...out, updatedAt: new Date(at).toISOString()};
  if (answer === 'approve') {
    next.approval = {mode: by === 'ceiling' ? 'ceiling' : 'item', by, at: new Date(at).toISOString()};
    if (item.action?.skill) {
      const state = store.read();
      const goal = goalOf(store, item.goalId);
      const botId = item.action.skill.botId || goal.leadBotId || null;
      const bot = goalBot(state, goal, botId);
      if (!bot) fail('The bot that would open this page is not on this goal\'s team. Make one of its bots the lead, then approve it.', 409);
      const {browserAccountOf} = await import('../shared/browser-accounts.js');
      const {account, missing} = browserAccountOf(state, bot.id);
      if (missing) fail(`${bot.name}'s browser account no longer exists. Choose another on the bot's Edit page.`, 409);
      if (item.account && (!account || (account.id !== item.account && account.name !== item.account))) fail(`${bot.name} does not sign in as ${item.account}, so this cannot be approved as it is.`, 409);
      next.action = {skill: {...stampService(state, item.action, {required: true, status: 409}).skill, botId: bot.id}};
      if (account) next.account = account.id;
    }
  }
  if (answer === 'edit') { next.approval = null; next.fireAt = null; next.scheduledAt = null; next.timerId = null; }
  if (answer === 'drop') { next.approval = null; next.fireAt = null; next.timerId = null; }
  // An edit can change what the item sends, so the hash is taken again over the new payload.
  next.payloadHash = payloadHash(next);
  write(store, next);
  if (answer !== 'approve') await store.update(s => { cancelItemTimers(s, id); return true; });
  return next;
}

/** Claim a send: `sending` in its own update, before any call, so a crash is `unknown` rather than a second send. The
 * hash is checked again here, so a payload changed after approval never goes out. A timer's claim needs the item still
 * `scheduled`: an item edited and approved again after its slot was drawn waits for its new slot. */
export async function claimSend(store, id, {now: at = Date.now(), need = null} = {}) {
  needsStore(store);
  const item = itemOf(store, id);
  if (!item) fail('That draft was not found.', 404);
  if (item.status === 'sending') fail('This one is being sent right now.', 409);
  if (item.status === 'sent') fail('This one has already gone out.', 409);
  if (item.status === 'unknown') fail('This one may have gone out already, so check before sending it again.', 409);
  if (item.status === 'cancelled') fail('This one was dropped.', 409);
  if (item.status === 'draft') fail('This one is still waiting for you.', 409);
  if (need && item.status !== need) fail('This one is no longer waiting for this slot.', 409);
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

/** The clock a goal's quiet hours are read on: the lane's zone, then the goal's, then the zone the owner's own
 * schedules keep (the browser sends it), else UTC. Never `QUIET_HOURS_TZ`, which is the push notices' setting. */
export function goalZone(state, goal, lane = null) {
  if (lane?.tz) return lane.tz;
  if (typeof goal?.tz === 'string' && goal.tz) return goal.tz;
  const owner = (state?.tasks || []).find(t => t.kind === 'bot-task' && typeof t.payload?.tz === 'string' && t.payload.tz);
  return owner?.payload?.tz || 'UTC';
}

/** Arm a lane: every approved item of it (and any `scheduled` one with no timer left to release it) gets its slot and
 * its own timer, in the order the items were made. Each slot is `max(now, lastScheduledAt) + random(window)`, moved
 * on past the hours the lane's cap is full and past its quiet hours (`placeSlot`), so a batch bigger than the cap
 * spreads over the days it fits in instead of refusing itself at its slots. The lane chains from its own goal's last
 * slot only: two goals with a lane called `mail` never pace each other.
 *
 * Nothing is armed while the goal or the lane is paused (resuming either arms it), and no more timers than the goal's
 * `timersPerGoal` ceiling allows: the rest stay approved. The read, the slots, the timers and the rows are one store
 * update, so two approvals at once cannot draw the same slot twice. Returns the items scheduled, with `held` set to
 * why any were left approved. */
export async function armLane(store, goalId, laneKey, {now: at = Date.now(), random = Math.random, makeId = () => crypto.randomUUID()} = {}) {
  needsStore(store);
  goalOf(store, goalId);
  return store.update(s => {
    const out = [];
    const goal = (s.goals || []).find(g => g.id === goalId);
    if (!goal) return out;
    const lane = laneSettings(goal, laneKey);
    const items = allRows(store, goalId);
    const liveTimers = id => timersOfItem(s, id).length > 0;
    const pending = items.filter(i => i.lane === laneKey && (i.status === 'approved' || (i.status === 'scheduled' && !liveTimers(i.id))))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    if (!pending.length) return out;
    if (!isActive(goal) || lane.paused) { out.held = !isActive(goal) ? 'goal-paused' : 'paused'; return out; }
    // "Timers a goal": the record's own number when it holds a lower one, never past the backstop (`ceilingsOf` reads
    // only the owner-editable ceilings, so this one is read here).
    const asked = goal.ceilings?.timersPerGoal;
    const timerCap = Number.isInteger(asked) && asked >= 0 ? Math.min(asked, MAX_TIMERS_PER_GOAL) : MAX_TIMERS_PER_GOAL;
    const waitingTimers = (s.tasks || []).filter(t => t.kind === 'timer' && ['queued', 'paused'].includes(t.status));
    let room = timerCap - waitingTimers.filter(t => t.payload?.goalId === goalId).length;
    // "Timers a bot", read like "Timers a goal": each item's timer counts against its drafting bot, with every timer
    // that bot already has waiting, in any goal.
    const askedBot = goal.ceilings?.timersPerBot;
    const botCap = Number.isInteger(askedBot) && askedBot >= 0 ? Math.min(askedBot, MAX_TIMERS_PER_BOT) : MAX_TIMERS_PER_BOT;
    const perBot = new Map();
    for (const t of waitingTimers) if (t.payload?.botId) perBot.set(t.payload.botId, (perBot.get(t.payload.botId) || 0) + 1);
    const zone = goalZone(s, goal, lane);
    const iso = new Date(at).toISOString();
    // The lane's last slot in this goal, so a batch chains from where the lane already is.
    const waiting = new Set(pending.map(i => i.id));
    let lastScheduledAt = Math.max(0, ...items.filter(i => i.lane === laneKey && !waiting.has(i.id) && ['scheduled', 'sending', 'sent'].includes(i.status) && i.fireAt).map(i => Date.parse(i.fireAt)).filter(Number.isFinite)) || null;
    const working = items.filter(i => !waiting.has(i.id));
    for (const item of pending) {
      if (room <= 0) { out.held = 'timers'; break; }
      const botId = draftingBot(s, goal, item);
      // One bot at its "Timers a bot" leaves only its own items approved; the lane goes on with the other bots' items.
      if (botId && (perBot.get(botId) || 0) >= botCap) { out.held = 'timers-bot'; continue; }
      const slot = placeSlot(lane, {now: at, lastScheduledAt, random, items: working, zone, except: item.id});
      if (slot.held) { out.held = slot.held; break; }
      lastScheduledAt = slot.fireAt;
      cancelItemTimers(s, item.id);
      // The item waits on a stored task, never on a process timer (spec §3.1, §8.1). Its key is new for every slot
      // drawn, so an item scheduled again after its earlier timer ran gets a timer of its own, not the finished row.
      const {task} = enqueueTask(s, {kind: 'timer', idempotencyKey: `outbox:${item.id}:${makeId()}`, title: `Send: ${item.title || 'an item'}`, payload: {goalId, botId, timer: {at: slot.fireAt, label: item.title || 'Send', then: {outbox: item.id}}}});
      room -= 1;
      if (botId) perBot.set(botId, (perBot.get(botId) || 0) + 1);
      const next = {...item, status: 'scheduled', fireAt: new Date(slot.fireAt).toISOString(), scheduledAt: iso, updatedAt: iso, timerId: task.id};
      write(store, next);
      working.push(next);
      out.push(next);
    }
    return out;
  });
}

/** Schedule a lane's approved items: `armLane`, under the name the schedule route and its callers know. */
export const rescheduleBatch = armLane;

/** Arm every lane of a goal that has items waiting: after a resume, after a lane starts again, after Approve all. */
export async function armGoal(store, goalId, {now: at = Date.now(), random = Math.random} = {}) {
  needsStore(store);
  const lanes = [...new Set(allRows(store, goalId).filter(i => ['approved', 'scheduled'].includes(i.status)).map(i => i.lane))];
  const out = [];
  for (const lane of lanes) out.push(...await armLane(store, goalId, lane, {now: at, random}));
  return out;
}

/** A timer's item could not go at its slot because of the lane (its cap, its quiet hours) or because the goal or the
 * lane is paused: it goes back to `approved` with its timer gone, and is armed again at once for the next slot the
 * lane allows. A paused goal or lane arms nothing; resuming it does. Returns the new slot, or null. */
export async function rearmItem(store, id, {now: at = Date.now(), arm = true} = {}) {
  const item = itemOf(store, id);
  if (!item || item.status !== 'scheduled') return null;
  write(store, {...item, status: 'approved', fireAt: null, timerId: null, updatedAt: new Date(at).toISOString()});
  await store.update(s => { cancelItemTimers(s, id); return true; });
  if (!arm) return null;
  const armed = await armLane(store, item.goalId, item.lane, {now: at});
  return armed.find(i => i.id === id)?.fireAt || null;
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
export async function sendOne(store, id, {now: at = Date.now(), use = null, deviceId = null, dispatch = null, need = null} = {}) {
  needsStore(store);
  const item = itemOf(store, id);
  if (!item) fail('That draft was not found.', 404);
  // The owner's rules as they are now, before anything is claimed: an approval the rules no longer cover sends nothing
  // and goes back to the drafts. Only an item the claim would take is read; the claim refuses the rest in its words.
  if (['approved', 'scheduled'].includes(item.status) && (!need || item.status === need) && payloadHash(item) === item.payloadHash) {
    const held = ruleHold(store.read(), (store.readonly().goals || []).find(g => g.id === item.goalId) || null, item);
    if (held) return returnToDrafts(store, item, held, {now: at});
  }
  // The claim is the gate: a second caller gets the 409 that says it is under way or already settled.
  const claimed = await claimSend(store, id, {now: at, need});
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
  // A browser account may be listed in the ceiling by its name, as a connection may (the item carries its id).
  const accountName = (store.readonly().browserAccounts || []).find(a => a.id === claimed.account)?.name;
  const accountRefusal = ceilingListRefusal(goal, 'accounts', claimed.account || (claimed.lane ? laneSettings(goal, claimed.lane).account : null), [accountName]);
  if (accountRefusal) return refuse(accountRefusal);
  if (!call) return sendSkillItem(store, claimed, skillRef, {at, goal, refuse, dispatch});
  const connector = (store.readonly().connectors || []).find(c => c.id === call.id) || null;
  if (!connector) return refuse(`${call.id} was removed, so nothing was sent.`);
  if ((connector.status || 'ready') !== 'ready') return refuse(`${connector.name} needs reconnecting, so nothing was sent.`);
  const connectionRefusal = ceilingListRefusal(goal, 'connections', connector.id, [connector.name]);
  if (connectionRefusal) return refuse(connectionRefusal);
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

const hostOfUrl = url => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } };

/** The words for a goal's list ceilings (spec §9.3): the accounts, connections and sites its sends may use. An empty
 * list puts no limit on it; a list the owner filled is the only ones allowed. */
const LIST_CEILINGS = {accounts: ['account', 'Accounts'], connections: ['connection', 'Connections'], sites: ['site', 'Sites']};
export function ceilingListRefusal(goal, name, value, aliases = []) {
  const allowed = goal ? ceilingsOf(goal)[name] : [];
  if (!Array.isArray(allowed) || !allowed.length || !value) return null;
  const wanted = [value, ...aliases].filter(Boolean).map(v => String(v).toLowerCase());
  const ok = allowed.some(a => { const want = String(a).toLowerCase(); return wanted.some(v => v === want || (name === 'sites' && v.endsWith(`.${want}`))); });
  if (ok) return null;
  const [word, ceiling] = LIST_CEILINGS[name];
  return `This goal's "${ceiling}" ceiling does not include the ${word} ${value}, so nothing was sent. Add it to the goal's ceilings to allow it.`;
}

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
  const siteRefusal = ceilingListRefusal(goal, 'sites', hostOfUrl(plan.url));
  if (siteRefusal) return refuse(siteRefusal);
  const botId = typeof ref.botId === 'string' && ref.botId ? ref.botId : goal?.leadBotId || null;
  // Only a bot of this goal's own team opens its pages: never another goal's bot or a Home bot, in that bot's account.
  const bot = goalBot(state, goal, botId);
  if (!bot) return refuse('The bot that was to open this page is gone, or no longer on this goal\'s team. Nothing was sent.');
  const {browserAccountOf} = await import('../shared/browser-accounts.js');
  const {account, missing} = browserAccountOf(state, bot.id);
  if (missing) return refuse('This bot\'s browser account no longer exists. Choose another on the bot\'s Edit page. Nothing was sent.');
  // The approval covers one account, or none: the bot's live pin must still be what was approved (spec §3.1, by item
  // as by call). A bot that was signed out of every account at approval and has an account now acts in a place the
  // owner never saw.
  if (claimed.account && (!account || (account.id !== claimed.account && account.name !== claimed.account)))
    return refuse(`${bot.name} no longer signs in as ${claimed.account}, so this approval covers nothing. Nothing was sent.`);
  if (!claimed.account && account && claimed.approval?.at)
    return refuse(`${bot.name} now signs in as ${account.name || account.id}, which this approval did not cover. Approve it again. Nothing was sent.`);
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

/** Why a lane cannot send one of its items now, or null: the goal paused, the lane paused, its cap (the goal's
 * "Actions a lane a day" ceiling included) or its quiet hours (the lane's, else the goal's). `except` leaves the item
 * asking out of its own lane's count. The words are the ones a timer line and the Send now refusal show. */
export function laneRefusal(store, goalId, laneKey, {now: at = Date.now(), except = null} = {}) {
  const goal = goalOf(store, goalId);
  if (!isActive(goal)) return 'its goal is paused';
  const lane = laneSettings(goal, laneKey);
  const quiet = inQuietWindow(lane.quiet, at, goalZone(store.readonly(), goal, lane));
  const reason = laneHold(lane, allRows(store, goalId), {now: at, inQuiet: quiet, except});
  return reason ? laneLine(lane, null, reason) : null;
}

export {ITEM_STATUSES, OPEN_STATUSES, ITEM_REFUSALS};
