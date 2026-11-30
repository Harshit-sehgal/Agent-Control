/** A goal's daily stand-up.
 *
 * Spec §9.2. It is the daily briefing narrowed to one goal, and it runs under its own chat key, `goal:<id>:standup`,
 * never the group chat, so it does not inherit the scouts' marks (spec §2.2 item 17). It is handed only inside data:
 * code-computed numbers, declared `enum` labels, outbox and timer counts, the budget left, and notes lines with no
 * outside mark. A marked note is only counted. Its one status line is posted to the group chat.
 *
 * Server only. The inside-data rule itself lives in `standupFacts` (`shared/goals.js`), so the demo can run it too; this
 * module assembles the facts from the real tables and writes the two lines.
 */
import {standupFacts, isActive, nextDailyAt} from '../shared/goals.js';
import {enqueueTask, cancelTask} from '../shared/tasks.js';
import {NOTES, isMarked} from '../shared/records-rules.js';
import {notesOf, goalRecords} from './records.js';
import {itemsOf} from './outbox.js';
import {usageOfGoal} from './usage.js';
import {addChatMessages, goalOfStandup} from '../shared/chats.js';
import * as blueprintsModule from '../shared/blueprints.js';
import * as freeModule from '../shared/free-changes.js';
import {logActivity} from '../shared/activity-log.js';

const now = () => new Date().toISOString();

/** The goal's groups of records, as the stand-up may see them: every collection except the notebook. */
function recordsOf(store, goalId) {
  const out = {};
  try {
    const names = store.all('SELECT DISTINCT collection FROM records WHERE goal_id=? AND collection<>?', goalId, NOTES).map(r => r.collection);
    for (const name of names) out[name] = goalRecords(store, goalId, name);
  } catch { /* an older database with no table */ }
  return out;
}

/** Build one goal's stand-up facts. `nowMs` is for tests. */
export function goalStandupFacts(store, goalId, {nowMs = Date.now()} = {}) {
  const state = store.read();
  const goal = (state.goals || []).find(g => g.id === goalId) || null;
  if (!goal) return null;
  const items = itemsOf(store, goalId);
  const timers = (state.tasks || []).filter(t => t.kind === 'timer' && t.payload?.goalId === goalId && ['queued', 'paused'].includes(t.status));
  const notes = notesOf(store, goalId).map(n => ({at: n.at, text: n.text, ...(isMarked(n) ? {outside: true, outsideFields: n.outsideFields} : {})}));
  return standupFacts({
    goal,
    records: recordsOf(store, goalId),
    notes,
    blueprint: goal.blueprint || null,
    counts: {
      outboxDrafts: items.filter(i => i.status === 'draft').length,
      outboxUnknown: items.filter(i => i.status === 'unknown').length,
      outboxScheduled: items.filter(i => i.status === 'scheduled').length,
      sentToday: items.filter(i => i.status === 'sent' && String(i.sentAt || '').slice(0, 10) === String(new Date(nowMs).toISOString()).slice(0, 10)).length,
      timersPending: timers.length,
    },
    used: usageOfGoal(goal, new Date(nowMs).toISOString()),
  });
}

/** The words the stand-up's own chat line carries: the goal's numbers, never a model's arithmetic. */
export function standupLine(facts) {
  if (!facts) return '';
  const parts = [];
  const rows = facts.collections?.find(c => c.collection === 'leads') || facts.collections?.[0] || null;
  if (rows) parts.push(`${rows.count} row${rows.count === 1 ? '' : 's'}`);
  if (facts.counts?.outboxDrafts) parts.push(`${facts.counts.outboxDrafts} waiting for you`);
  if (facts.counts?.outboxUnknown) parts.push(`${facts.counts.outboxUnknown} to check`);
  if (facts.notes?.line) parts.push(facts.notes.line);
  parts.push(facts.budget?.out ? 'budget spent' : `${facts.budget.modelRuns} model runs left`);
  return `${facts.title}: ${parts.join(', ')}.`;
}

/** The sorts this goal's last blueprint change would need, each one classified by the spec's table. Used before a
 * change is proposed, so the stand-up knows which of them it may make by itself. */
export function freeChangeCandidates(goal, changes = []) {
  const {sortDiff} = blueprintsModule;
  return sortDiff(changes).filter(c => c.sort === 'free');
}

/** A free change the stand-up may make by itself: only from its own run (spec §10.2 step 4), and only when the gate
 * allows it. It writes the change, records it with its reason, and returns the line for the next stand-up. */
export async function applyFreeChange(store, goalId, {path, before = null, after = null, reason = ''} = {}, {now = Date.now(), run = null} = {}) {
  const {freeChangeAllowed, recordFreeChange} = freeModule;
  const state = store.read();
  const goal = (state.goals || []).find(g => g.id === goalId) || null;
  if (!goal) return {ok: false, reason: 'gone'};
  // The stand-up's own run is the one whose chat carries no scouts' marks. `run` says whether this is it.
  const allowed = freeChangeAllowed({goal, sort: 'free', run: run || {standupGoal: goalId}}, {now});
  if (!allowed.ok) return allowed;
  const entry = await store.update(s => {
    const live = (s.goals || []).find(g => g.id === goalId);
    if (!live) return null;
    const made = recordFreeChange(live, {path, before, after, reason}, {now});
    logActivity(s, {kind: 'goal', text: `The stand-up changed ${path}${reason ? `: ${reason}` : ''}`});
    return made;
  });
  return entry ? {ok: true, entry} : {ok: false, reason: 'gone'};
}

/** Undo a free change: the one-tap the stand-up line offers. */
export async function undoFreeChangeFlow(store, goalId, id) {
  const {undoFreeChange} = freeModule;
  const out = await store.update(s => {
    const live = (s.goals || []).find(g => g.id === goalId);
    return live ? undoFreeChange(live, id) : {ok: false, reason: 'gone'};
  });
  return out;
}

/** The goal a chat key is a stand-up for, or null: the one place a caller asks instead of parsing `goal:<id>:standup`.
 * `runStandup` refuses a key that is not a stand-up's, so a typo cannot write a goal's facts into a bot's chat. */
export const standupFor = key => goalOfStandup(key);

/** Run one goal's stand-up: its own facts into its own chat, and one status line into the group chat.
 * Returns `{line, wrote}`; a paused goal writes nothing. */
export async function runStandup(store, goalId, {nowMs = Date.now()} = {}) {
  const state = store.read();
  const goal = (state.goals || []).find(g => g.id === goalId) || null;
  if (!goal || !isActive(goal)) return {line: '', wrote: false};
  const facts = goalStandupFacts(store, goalId, {nowMs});
  const line = standupLine(facts);
  const at = new Date(nowMs).toISOString();
  await store.update(s => {
    // The facts go into the stand-up's own chat, so the owner can read what it was handed.
    addChatMessages(s, `goal:${goalId}:standup`, [{id: `standup-${goalId}-${nowMs}`, role: 'system', kind: 'standup', at, text: JSON.stringify(facts)}], {trusted: true});
    // And its one status line goes to the group chat.
    addChatMessages(s, `team-${goal.groupId}`, [{id: `standup-line-${goalId}-${nowMs}`, role: 'system', kind: 'standup', at, text: line}], {trusted: true});
    logActivity(s, {kind: 'goal', text: `Stand-up: ${line}`});
    return true;
  });
  return {line, wrote: true, facts};
}

/** The schedule a goal's stand-up runs on: an ordinary owner-applied schedule whose body is the stand-up, so the rule
 * that only the owner makes schedules holds (spec §16.4). Returned as a task body a route or a card may enqueue. It
 * first runs at the next `at` on the owner's clock (never the moment it is made), and it is filed under the goal's
 * lead (else the team's first bot), so it shows on that bot's Schedule page with the other schedules, where it can be
 * stopped. `state` gives the team and the owner's zone. */
export function standupSchedule(goal, {at = '09:00', state = null, now = Date.now()} = {}) {
  const bots = (state?.groups || []).find(g => g.id === goal.groupId)?.bots || [];
  const botId = bots.some(b => b.id === goal.leadBotId) ? goal.leadBotId : bots[0]?.id || null;
  const tz = goal.tz || (state?.tasks || []).find(t => t.kind === 'bot-task' && t.payload?.tz)?.payload?.tz || '';
  return {
    kind: 'bot-task', title: `Stand-up: ${goal.title}`, idempotencyKey: `standup:${goal.id}`,
    payload: {groupId: goal.groupId, botId, message: `Stand-up for ${goal.title}.`, label: `Stand-up for ${goal.title}`, kind: 'interval', intervalMinutes: 1440, at, ...(tz ? {tz} : {}), nextAt: new Date(nextDailyAt(at, now, tz || 'UTC')).toISOString(), standupGoal: goal.id},
  };
}

/** Move a goal's stand-up to another time of day, or turn it off (and on again). The schedule keeps its one key, so
 * moving it re-opens the same row rather than making a second. Mutates `state`; returns the task, or null when off. */
export function setStandup(state, goal, {at = null, off = false, now = Date.now()} = {}) {
  const live = (state.tasks || []).find(t => t.idempotencyKey === `standup:${goal.id}`) || null;
  if (off) {
    if (live && ['queued', 'paused'].includes(live.status)) cancelTask(state, live.id);
    logActivity(state, {kind: 'goal', text: `Stand-up turned off: ${goal.title}`});
    return null;
  }
  const time = /^\d{2}:\d{2}$/.test(String(at || '')) ? at : live?.payload?.at || '09:00';
  // The live row is cancelled first, so `enqueueTask` re-opens it on the new time instead of handing it back as is.
  if (live && ['queued', 'paused'].includes(live.status)) cancelTask(state, live.id);
  const {task} = enqueueTask(state, standupSchedule(goal, {at: time, state, now}));
  logActivity(state, {kind: 'goal', text: `Stand-up moved to ${time} every day: ${goal.title}`});
  return task;
}
/** Whether a task body is a goal's stand-up, and for which goal. */
export const standupGoalOf = task => (typeof task?.payload?.standupGoal === 'string' ? task.payload.standupGoal : null);
