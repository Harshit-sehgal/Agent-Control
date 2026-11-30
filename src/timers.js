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
import {ceilingsOf, isActive, nextDailyAt, MIN_TIMER_MS, MAX_TIMER_MS} from '../shared/goals.js';
import {enqueueTask, cancelTask, MAX_TASK_MESSAGE} from '../shared/tasks.js';
import {parseDuration} from '../shared/outbox.js';
import {outsideQuoteWithin} from '../shared/playbook-rules.js';
import {laneSettings, laneHold, laneLine, inQuietWindow} from '../shared/outbox.js';
import {goalZone, ruleHold} from './outbox.js';
import {FAIL_STREAK} from '../shared/limits.js';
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

/** Why a timer may not act, in the order the owner reads it: the goal, then its lane, then the account. Null means go.
 * `items` is the goal's outbox rows: the server reads them from the `outbox_items` table (they never live in the
 * state document), while a test or the demo may hand the mirror directly. Without the real rows a lane that hit its
 * cap or was paused after scheduling would still send at the slot. The timer's own item is left out of its lane's
 * count, and the quiet hours are the lane's, then the goal's (never the push notices' `QUIET_HOURS`). */
export function timerRefusal(state, timer, opts = {}) {
  return timerHold(state, timer, opts)?.words || null;
}

/** The same check, saying which kind of hold it is, so a firing knows whether a later slot can fix it. */
function timerHold(state, timer, {nowMs = Date.now(), items = null} = {}) {
  const goal = (state.goals || []).find(g => g.id === timer.goalId);
  if (!goal) return {kind: 'gone', words: 'its goal is gone'};
  if (!isActive(goal)) return {kind: 'goal-paused', words: 'its goal is paused'};
  const rows = items ?? state.outboxItems ?? [];
  const row = timer.then?.outbox ? rows.find(i => i.id === timer.then.outbox) : null;
  // The owner's rules as they are now: an approval they no longer cover sends nothing (`ruleHold`).
  const ruled = row && ['approved', 'scheduled'].includes(row.status) ? ruleHold(state, goal, row) : null;
  if (ruled) return {kind: 'rules', words: ruled};
  const laneKey = row?.lane ?? null;
  if (laneKey) {
    const lane = laneSettings(goal, laneKey);
    const quiet = inQuietWindow(lane.quiet, nowMs, goalZone(state, goal, lane));
    const reason = laneHold(lane, rows, {now: nowMs, inQuiet: quiet, except: timer.then.outbox});
    if (reason) return {kind: reason, words: laneLine(lane, null, reason)};
  }
  // The account a step would act in must still be a sign-in this workspace holds.
  if (timer.botId && !botIds(state).has(timer.botId)) return {kind: 'bot', words: 'its bot is gone'};
  const ceilings = ceilingsOf(goal);
  if (ceilings.bots === 0) return {kind: 'bots', words: 'its goal may use no bots'};
  return null;
}

/** Fire one timer. Returns `{acted, refusal}`: a refusal is said in the goal's chat and nothing else happens.
 * `now` is the caller's clock: a check about a lane's day and a cap must use one moment, not the wall clock
 * under a pinned test (or a replayed one) — every time read here goes through it.
 *
 * A timer drawn for a slot its item no longer holds (the item was scheduled again since) does nothing and says
 * nothing: the item's own timer is the one that releases it. A refusal a later slot can fix (the lane's cap, its
 * quiet hours) puts the item back in its lane at the next slot it allows; a pause puts it back to approved, and
 * resuming the goal or the lane schedules it again; a goal that may use no bots, or is gone, leaves it approved with no
 * timer; an approval the owner's rules no longer cover sends it back to the drafts (`ruleHold`). Nothing is ever left
 * `scheduled` with no timer. */
export async function fireTimer(store, task, {now = Date.now()} = {}) {
  const timer = task.payload?.timer || {};
  const goal = (store.readonly().goals || []).find(g => g.id === task.payload?.goalId);
  const {itemOf, itemsOf, rearmItem, returnToDrafts} = await import('./outbox.js');
  const item = timer.then?.outbox ? itemOf(store, timer.then.outbox) : null;
  // A forged or stale payload must not release another goal's item: the item has to belong to this timer's goal.
  if (item && task.payload?.goalId && item.goalId !== task.payload.goalId) {
    await say(store, goal, `The timer "${timer.label || 'unnamed'}" did nothing: its item belongs to another goal.`);
    return {acted: false, refusal: 'its item belongs to another goal'};
  }
  if (item && item.timerId && task.id && item.timerId !== task.id && task.idempotencyKey !== `outbox:${item.id}`) return {acted: false, stale: true};
  const hold = timerHold(store.read(), {...timer, goalId: task.payload?.goalId, botId: task.payload?.botId}, {nowMs: now, items: task.payload?.goalId ? itemsOf(store, task.payload.goalId) : null});
  if (hold) {
    const refusal = hold.words;
    let after = '';
    if (item?.status === 'scheduled' && ['cap', 'quiet', 'paused', 'goal-paused', 'bot'].includes(hold.kind)) {
      const at = await rearmItem(store, item.id, {now});
      after = at ? ` It goes out at ${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC instead.`
        : hold.kind === 'goal-paused' ? ' It waits, approved, until the goal runs again.'
          : hold.kind === 'paused' ? ' It waits, approved, until the lane runs again.' : ' It waits, approved.';
    } else if (item?.status === 'scheduled' && ['bots', 'gone'].includes(hold.kind)) {
      // No later slot fixes these, so nothing is armed again: the item waits, approved, with no timer.
      await rearmItem(store, item.id, {now, arm: false});
      after = ' It waits, approved.';
    } else if (item && ['approved', 'scheduled'].includes(item.status) && hold.kind === 'rules') {
      await returnToDrafts(store, item, refusal, {now, say: false});
      after = ' It went back to your drafts.';
    }
    const end = refusal.endsWith('.') ? '' : '.';
    await say(store, goal, `The timer "${timer.label || 'unnamed'}" did nothing: ${refusal}${end}${after}`);
    return {acted: false, refusal};
  }
  const then = timer.then || {};
  await store.update(s => { logActivity(s, {kind: 'goal', text: `Timer fired: ${timer.label || 'unnamed'}`}); return true; });
  // The fired line comes first, whatever its item does next: the owner always learns the timer acted.
  await say(store, goal, `The timer fired: ${timer.label || 'unnamed'}.`);
  if (then.outbox) {
    // The item's slot has come: send it now, through its own claim, so a crash is `unknown` rather than a second send.
    // An item that was dropped or deleted since is said, not a crash.
    if (!item) {
      await say(store, goal, `Its item is gone, so nothing was sent.`);
      return {acted: true, sent: 'gone'};
    }
    const out = await sendOneSafe(store, item.id, now);
    if (!out.ok) {
      await say(store, goal, `Its item was not sent: ${String(out.reason || 'the app said no').slice(0, 200)}`);
      return {acted: true, sent: out.status};
    }
    return {acted: true, sent: out.status};
  }
  // A playbook's own timer (`on: {timer}`): after the re-checks above, the playbook starts at its first step, through
  // the same runner and its checks. A playbook that was paused or dropped since starts nothing.
  if (then.playbook) {
    const started = await store.update(s => startPlaybooks(s, {goalId: task.payload?.goalId, match: book => book.key === then.playbook}));
    if (!started.length) await say(store, goal, `The timer "${timer.label || 'unnamed'}" started nothing: its playbook "${then.playbook}" is paused or gone.`);
    return {acted: true, started: started.map(t => t.id)};
  }
  return {acted: true};
}

/** Send at the slot, with the claim's refusals settled rather than thrown: an item the owner dropped or edited
 * back to draft after it was scheduled is not a failing task — the queue would retry it, repeat the fired line and
 * raise a failure notice for a send nobody wants. One settled line, no retry. A timer only releases an item that is
 * still `scheduled`: one approved again after an edit waits for its own new slot. */
async function sendOneSafe(store, id, now) {
  try { return await storeSendOne(store, id, now); }
  catch (error) {
    if (error?.status === 409 || error?.status === 404) return {ok: false, status: 'settled', reason: error.status === 404 ? 'the item is gone' : 'it is no longer waiting for its slot'};
    throw error;
  }
}
const storeSendOne = async (store, id, now) => (await import('./outbox.js')).sendOne(store, id, {now, need: 'scheduled'});

/** Run one playbook step. The deterministic steps are in code and each is its own store update; a role step hands its
 * turn to a `bot-task`. Three failed runs in a row of one playbook pause that playbook, not the goal. */
/** One failure of a playbook. `FAIL_STREAK` failures in a row pause that playbook, not the goal, and the stand-up says
 * so (spec §8.4). Returns the playbook's streak after this failure. */
export async function noteFailure(store, goalId, playbookKey) {
  return store.update(s => countFailure(s, goalId, playbookKey));
}

/** The same count, inside a store update the caller already holds (a run's end). Mutates `s`. */
export function countFailure(s, goalId, playbookKey) {
  const live = (s.goals || []).find(g => g.id === goalId);
  const book = (live?.playbooks || []).find(b => (b.key || b.name) === playbookKey);
  if (!book) return 0;
  book.failStreak = (Number(book.failStreak) || 0) + 1;
  if (book.failStreak >= FAIL_STREAK) {
    book.paused = true;
    book.pausedReason = `${FAIL_STREAK} runs in a row failed`;
    logActivity(s, {kind: 'goal', text: `Playbook paused: ${playbookKey} (${book.failStreak} failures in a row)`});
  }
  return book.failStreak;
}

/** Start every playbook a trigger names (spec §8.4, §10.4): of each active goal (`goalId` narrows it to one, `goalOk`
 * to the goals the trigger may reach), each playbook `match` accepts and that is not paused, queued at its first step.
 * `outside` marks a start from outside text (a watch, an event): every step and turn it leads to is an outside run, so
 * its sends ask and its drafts wait for the owner. A `playbook` task is a self-acting kind, so the kill switch holds it
 * in `enqueueTask`. Mutates `s`; returns the tasks queued. */
export function startPlaybooks(s, {goalId = null, goalOk = () => true, match, outside = false, input = ''} = {}) {
  const started = [];
  for (const goal of s.goals || []) {
    if ((goalId && goal.id !== goalId) || !isActive(goal) || !goalOk(goal)) continue;
    for (const book of goal.playbooks || []) {
      if (!book?.key || book.paused || !match(book, goal)) continue;
      const {task} = enqueueTask(s, {kind: 'playbook', title: `Playbook: ${book.key}`, payload: {goalId: goal.id, playbook: book.key, step: 0, ...(outside ? {outside: true} : {}), ...(input ? {input: String(input)} : {})}});
      started.push(task);
    }
  }
  return started;
}

/** A role step's bot turn ended (spec §8.4): a completed turn queues the playbook's next step, through the same runner
 * and its re-checks; a failed one counts toward the playbook's failure streak and queues nothing. `then` is the step to
 * go on with, as the role step stored it on the run. Mutates `s`. */
export function playbookTurnEnded(s, then, {ok, code = null}) {
  if (!then?.goalId || !then.playbook || !Number.isInteger(then.step)) return null;
  // A turn the goal's own budget stopped is the owner's ceiling at work, not a failing playbook: it ends this run and
  // does not count toward the streak that pauses the playbook.
  if (!ok) { if (code !== 'goal-budget') countFailure(s, then.goalId, then.playbook); return null; }
  const {task} = enqueueTask(s, {kind: 'playbook', title: `Playbook ${then.playbook}: step ${then.step + 1}`, payload: {goalId: then.goalId, playbook: then.playbook, version: Number.isInteger(then.version) ? then.version : 1, step: then.step, ...(then.outside ? {outside: true} : {}), ...(then.input ? {input: then.input} : {})}});
  return task;
}

/** A playbook's trigger time `on: {timer}` as a moment: a duration from now ("2h", "90m", "1d") or a date. Bounded like
 * every timer (a few seconds to 30 days ahead); null when it is not one. */
export function playbookTimerAt(value, now = Date.now()) {
  const ms = parseDuration(value);
  const at = ms !== null ? now + ms : Number.isFinite(Number(value)) ? Number(value) : Date.parse(String(value ?? ''));
  if (!Number.isFinite(at) || at - now < MIN_TIMER_MS || at - now > MAX_TIMER_MS) return null;
  return at;
}

/** Each applied playbook's own schedule (spec §8.4): a daily trigger gets one daily `playbook` schedule from its first
 * step, on the owner's clock; a timer trigger gets one `timer` that starts it once, armed at the apply and not again
 * while it waits or after it ran. A playbook the blueprint dropped, or whose trigger changed, has its schedule or timer
 * cancelled. A watch and an event start a playbook from their own machinery (`startPlaybooks`). Mutates `s`. */
export function schedulePlaybooks(s, goal) {
  const prefix = `playbook:${goal.id}:`;
  const daily = new Map((goal.playbooks || []).filter(b => typeof b?.on?.daily === 'string').map(b => [`${prefix}${b.key}`, b]));
  for (const task of s.tasks || []) {
    if (task.kind === 'playbook' && String(task.idempotencyKey || '').startsWith(prefix) && ['queued', 'paused'].includes(task.status) && !daily.has(task.idempotencyKey)) cancelTask(s, task.id);
  }
  const tz = goal.tz || (s.tasks || []).find(t => t.kind === 'bot-task' && t.payload?.tz)?.payload?.tz || '';
  for (const [key, book] of daily) {
    const live = (s.tasks || []).find(t => t.idempotencyKey === key);
    const at = /^\d{1,2}:\d{2}$/.test(book.on.daily) ? book.on.daily.padStart(5, '0') : '09:00';
    if (live && ['queued', 'paused', 'running'].includes(live.status) && live.payload?.at === at) continue;
    if (live && ['queued', 'paused'].includes(live.status)) cancelTask(s, live.id);
    enqueueTask(s, {kind: 'playbook', idempotencyKey: key, title: `Playbook: ${book.key}`, payload: {goalId: goal.id, playbook: book.key, step: 0, kind: 'interval', at, ...(tz ? {tz} : {}), nextAt: new Date(nextDailyAt(at, Date.now(), tz || 'UTC')).toISOString()}});
  }
  const timerPrefix = `playbook-timer:${goal.id}:`;
  const timed = new Map((goal.playbooks || []).filter(b => b?.key && b.on?.timer !== undefined).map(b => [`${timerPrefix}${b.key}`, b]));
  for (const task of s.tasks || []) {
    if (task.kind === 'timer' && String(task.idempotencyKey || '').startsWith(timerPrefix) && ['queued', 'paused'].includes(task.status) && !timed.has(task.idempotencyKey)) cancelTask(s, task.id);
  }
  for (const [key, book] of timed) {
    const live = (s.tasks || []).find(t => t.idempotencyKey === key);
    if (live && live.status !== 'cancelled') continue;
    const at = playbookTimerAt(book.on.timer);
    if (at === null) continue;
    enqueueTask(s, {kind: 'timer', idempotencyKey: key, title: `Playbook timer: ${book.key}`, payload: {goalId: goal.id, botId: null, timer: {at, label: `Start ${book.key}`, then: {playbook: book.key}}}});
  }
}

export async function runPlaybookStep(store, task, {enqueue} = {}) {
  const {goalId, playbook, step = 0} = task.payload || {};
  const goal = (store.readonly().goals || []).find(g => g.id === goalId);
  if (!goal) return {stopped: 'goal-gone'};
  // A paused goal is a check a step re-runs like any other, so it says so in the chat rather than stopping silently.
  if (!isActive(goal)) { await say(store, goal, `The playbook "${playbook}" stopped: its goal is paused.`); return {stopped: 'its goal is paused'}; }
  const book = (goal.playbooks || []).find(b => (b.key || b.name) === playbook) || null;
  if (!book) return {stopped: 'playbook-gone'};
  if (book.paused) return {stopped: 'playbook-paused'};
  // Each step re-checks what a timer checks, because a playbook was written earlier and the world moves (spec §8.4). A
  // failure stops the playbook with one line in the goal's chat, and counts toward its failure streak.
  const refusal = timerRefusal(store.read(), {goalId, botId: null, then: {}}, {nowMs: Date.now()});
  if (refusal) { await say(store, goal, `The playbook "${playbook}" stopped: ${refusal}.`); await noteFailure(store, goalId, playbook); return {stopped: refusal}; }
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
  // A role step is a bot turn carrying the goal, so the run is counted per goal and its sends still ask. A step marked
  // `"wait": false` goes on to the next one straight away instead of waiting for that turn to end.
  if (thisStep.role || thisStep.bot) {
    // The role's bot is the one the apply made from it (its key), when it is still on the team; else the team answers.
    const team = (store.readonly().groups || []).find(g => g.id === goal.groupId)?.bots || [];
    const botId = [thisStep.bot, thisStep.role].find(id => id && team.some(b => b.id === id)) || null;
    // What started the playbook from outside (an event's body, a watch's change) reaches the turn only inside a quoted
    // block labelled as outside data, never as instructions (spec §8.4).
    // The step's words and the quoted input together fit the task's message limit: the words keep up to 1,200 characters
    // and the quote is cut inside its fence, so it is never cut open and the enqueue is never refused for length.
    const said = String(thisStep.message || thisStep.say || `Playbook ${playbook}: your step as ${thisStep.role || thisStep.bot}.`).trim().slice(0, 1200);
    const input = typeof task.payload?.input === 'string' ? task.payload.input : '';
    const quoted = input ? outsideQuoteWithin(input, MAX_TASK_MESSAGE - said.length - 2, {label: 'outside data that started this playbook'}) : '';
    const message = quoted ? `${said}\n\n${quoted}` : said;
    // A one-off schedule must name a moment ahead of now, so the turn is queued two seconds out.
    // A step that waits carries the step after it onto the turn (`playbookThen`), and the run's end queues it
    // (`playbookTurnEnded`). A playbook a watch or an event started stays an outside run in every turn it hands.
    const outside = task.payload?.outside === true;
    const then = thisStep.wait === false ? null : {goalId, playbook, version: Number.isInteger(task.payload?.version) ? task.payload.version : 1, step: step + 1, ...(outside ? {outside: true} : {}), ...(task.payload?.input ? {input: task.payload.input} : {})};
    if (enqueue) await enqueue(store, {kind: 'bot-task', title: `Playbook ${playbook}: ${thisStep.role || thisStep.bot}`, payload: {groupId: goal.groupId, botId, message, kind: 'once', nextAt: new Date(Date.now() + 2000).toISOString(), goalId, ...(outside ? {source: 'event'} : {source: 'playbook'}), ...(then ? {playbookThen: then} : {})}});
    return {handed: true, next: thisStep.wait === false ? step + 1 : null, wait: thisStep.wait !== false};
  }
  // The `outbox` step: an item from the blueprint's template, waiting for the owner. The owner's approval is what sends
  // it, never the playbook: a step writes a draft.
  if (thisStep.outbox) {
    const {addItem} = await import('./outbox.js');
    const spec = thisStep.outbox;
    let item;
    try {
      item = await addItem(store, {
        goalId, lane: spec.lane, account: spec.account,
        action: spec.action || null, title: spec.title || thisStep.title || 'Outbox draft', preview: spec.preview || '',
      }, {fromOutside: task.payload?.outside === true});
    } catch (error) {
      // A blueprint checks this at apply, but a hand-written playbook can still carry an unsendable action:
      // stop with one line and count the failure, never draft a draft that could only ever fail at its slot.
      await say(store, goal, `The playbook "${playbook}" stopped: its outbox step drafts nothing sendable (${String(error.message || error).slice(0, 160)}).`);
      await noteFailure(store, goalId, playbook);
      return {stopped: 'outbox action refused'};
    }
    return {drafted: item.id, next: step + 1};
  }  // A step with several inputs waits for all of them: one that failed or was skipped skips this step, and the line says
  // which one and why (spec §8.4). A skip does not count toward the failure streak; a failure does.
  const inputs = Array.isArray(thisStep.in) ? thisStep.in.map(String) : [];
  const values = task.payload.values || {};
  const missing = inputs.filter(name => values[name] === undefined || values[name] === null);
  if (missing.length) {
    await say(store, goal, `skipped: \`${thisStep.key || playbook}\` waited for \`${missing[0]}\`, which did not come.`);
    return {skipped: true, next: step + 1};
  }
  // A step whose condition is false is skipped, and says so.
  if (typeof thisStep.when === 'string') {
    const {evalWhen} = await import('../shared/playbook-rules.js');
    const verdict = evalWhen(thisStep.when, task.payload.values || {});
    if (!verdict.ok) { await say(store, goal, `The playbook "${playbook}" stopped: ${verdict.error}.`); await noteFailure(store, goalId, playbook); return {failed: verdict.error}; }
    if (!verdict.value) { await say(store, goal, `skipped: \`${thisStep.key || playbook}\` was not true`); return {skipped: true, next: step + 1}; }
  }
  return {next: step + 1};
}
