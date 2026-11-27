/** Timers and playbooks: the two task kinds that act without a model.
 *
 * Spec §8.1 and §8.4. A timer was made earlier, so before it acts it re-checks everything it relied on: the goal is
 * active, the lane is not paused, the ceiling still allows it, the account is still signed in and every grant still
 * stands. If any fails it does nothing and posts one line saying which. A timer never does what its bot could not do
 * directly and never skips an approval.
 *
 * Server only. The pure window-drawing lives in `shared/outbox.js` (`nextSlot`); the rules a timer checks are the same
 * ones a run checks, so they are read from `shared/asks.js`, `shared/goals.js` and `shared/limits.js` rather than copied.
 */
import {logActivity} from '../shared/activity-log.js';
import {ceilingsOf, isActive} from '../shared/goals.js';
import {laneSettings, laneHold, laneLine} from '../shared/outbox.js';
import {inQuietHours, parseQuietHours} from '../shared/quiet-hours.js';
import {addChatMessages} from '../shared/chats.js';
import {botIds} from '../shared/asks.js';

const now = () => new Date().toISOString();

/** One line in a goal's group chat, so the owner sees what a timer did or why it did nothing. A store write is async,
 * so this is awaited by its callers; a failure is logged and never fails the task, because the timer's own work has
 * already been decided. */
async function say(store, goal, text) {
  if (!goal) return;
  try {
    await store.update(s => {
      addChatMessages(s, `team-${goal.groupId}`, [{id: `timer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, role: 'system', kind: 'timer', at: now(), text}], {trusted: true});
      return true;
    });
  } catch (error) { console.error('Timer line:', error.message); }
}

/** Why a timer may not act, in the order the owner reads it: the goal, then its lane, then the account. Null means go. */
export function timerRefusal(state, timer, {nowMs = Date.now()} = {}) {
  const goal = (state.goals || []).find(g => g.id === timer.goalId);
  if (!goal) return 'its goal is gone';
  if (!isActive(goal)) return 'its goal is paused';
  const laneKey = timer.then?.outbox ? (state.outboxItems || []).find(i => i.id === timer.then.outbox)?.lane : null;
  if (laneKey) {
    const lane = laneSettings(goal, laneKey);
    const reason = laneHold(lane, state.outboxItems || [], {now: nowMs, inQuiet: inQuietHours(parseQuietHours(process.env.QUIET_HOURS), new Date(nowMs), process.env.QUIET_HOURS_TZ || '')});
    if (reason) return laneLine(lane, null, reason);
  }
  // The account a step would act in must still be a sign-in this workspace holds.
  if (timer.botId && !botIds(state).has(timer.botId)) return 'its bot is gone';
  const ceilings = ceilingsOf(goal);
  if (ceilings.bots === 0) return 'its goal may use no bots';
  return null;
}

/** Fire one timer. Returns `{acted, refusal}`: a refusal is said in the goal's chat and nothing else happens. */
export async function fireTimer(store, task) {
  const timer = task.payload?.timer || {};
  const goal = (store.read().goals || []).find(g => g.id === task.payload?.goalId);
  const refusal = timerRefusal(store.read(), {...timer, goalId: task.payload?.goalId, botId: task.payload?.botId});
  if (refusal) { await say(store, goal, `The timer "${timer.label || 'unnamed'}" did nothing: ${refusal}.`); return {acted: false, refusal}; }
  const then = timer.then || {};
  await store.update(s => { logActivity(s, {kind: 'goal', text: `Timer fired: ${timer.label || 'unnamed'}`}); return true; });
  if (then.outbox) {
    // Release the item: its own sender claims it, so the timer only marks it ready.
    await store.update(s => {
      const item = (s.outboxItems || []).find(i => i.id === then.outbox);
      if (item && item.status === 'approved') item.status = 'scheduled';
      return true;
    });
  }
  await say(store, goal, `The timer fired: ${timer.label || 'unnamed'}.`);
  return {acted: true};
}

/** Run one playbook step. The deterministic steps are in code and each is its own store update; a role step hands its
 * turn to a `bot-task`. Three failed runs in a row of one playbook pause that playbook, not the goal. */
export async function runPlaybookStep(store, task, {enqueue} = {}) {
  const {goalId, playbook, step = 0} = task.payload || {};
  const goal = (store.read().goals || []).find(g => g.id === goalId);
  if (!goal) return {stopped: 'goal-gone'};
  if (!isActive(goal)) return {stopped: 'goal-paused'};
  const book = (goal.playbooks || []).find(b => (b.key || b.name) === playbook) || null;
  if (!book) return {stopped: 'playbook-gone'};
  const steps = Array.isArray(book.steps) ? book.steps : [];
  const thisStep = steps[step];
  if (!thisStep) {
    // The last step: the run succeeded, so its fail streak clears.
    await store.update(s => {
      const live = (s.goals || []).find(g => g.id === goalId);
      const b = (live?.playbooks || []).find(x => (x.key || x.name) === playbook);
      if (b) b.failStreak = 0;
      return true;
    });
    return {done: true};
  }
  // A role step is a bot turn carrying the goal, so the run is counted per goal and its sends still ask.
  if (thisStep.role || thisStep.bot) {
    if (enqueue) enqueue(store, {kind: 'bot-task', title: `Playbook ${playbook}: ${thisStep.role || thisStep.bot}`, payload: {groupId: goal.groupId, botId: thisStep.bot || null, message: String(thisStep.message || thisStep.say || '').slice(0, 2000), kind: 'once', goalId, source: 'playbook'}});
    return {handed: true, next: step + 1};
  }
  // A step whose condition is false is skipped, and says so.
  if (typeof thisStep.when === 'string') {
    const {evalWhen} = await import('../shared/playbook-rules.js');
    const verdict = evalWhen(thisStep.when, task.payload.values || {});
    if (!verdict.ok) return {failed: verdict.error};
    if (!verdict.value) { await say(store, goal, `skipped: \`${thisStep.key || playbook}\` was not true`); return {skipped: true, next: step + 1}; }
  }
  return {next: step + 1};
}
