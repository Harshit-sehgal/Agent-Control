/** Structured, runnable tasks (the durable queue's document side).
 *
 * The prototype stored reminders as passive text events fired by the scheduler
 * tick. Anything with retries, leases, idempotency or an agent execution needs
 * a real record: a kind, a validated payload, a status, attempts and a lease.
 * These transitions are pure and mirror `workflow.js`: the Node worker and the
 * browser-local demo both run them, so the two backends cannot drift.
 */
import {activity, cleanText} from './core.js?v=19b9c7228d';
import {cleanDay, cleanZone, DAY_RULES, keepWallTime, needsZone, skipToDays} from './schedules.js?v=19b9c7228d';

export const MAX_ATTEMPTS_DEFAULT = 5;
/** The longest message a scheduled `bot-task` may carry. */
export const MAX_TASK_MESSAGE = 2000;

/** Wall-clock retry budget: a task keeps retrying until this long after the
 * first failure of the current run, however many attempts that takes. Five
 * attempts on the 1s-5min ladder is about fifteen seconds, and any outage
 * longer than that (a webhook 502, a greylisted SMTP relay, a provider having a
 * bad afternoon) used to end the task — which for a recurring schedule means
 * ending the schedule. Six hours covers an overnight outage; past it the task
 * is either broken or the outage is somebody's incident, and a recurring task
 * re-arms for its next window instead of giving up for good. */
export const RETRY_WINDOW_MS = 6 * 3600000;

/** Where that window starts. The tasks row has no column for retry-session
 * state and the payload is the only part of the row that survives a restart
 * verbatim, so the anchor lives there. Every payload validator builds a fresh
 * object, so this is scheduling metadata a caller cannot set. */
export const RETRY_STARTED = 'retryStartedAt';

/** How many windows in a row a recurring task has re-armed with an error (in the payload, like the anchor),
 * and the count at which the owner is told: past that, a schedule failing every window is not a blip. */
export const MISSED_WINDOWS = 'missedWindows';
export const NOTIFY_MISSED = 3;
function clearMissed(task) {
  if (!task.payload || typeof task.payload !== 'object' || !(MISSED_WINDOWS in task.payload)) return;
  const {[MISSED_WINDOWS]: _missed, ...rest} = task.payload;
  task.payload = rest;
}

/** Drop the anchor once a run succeeds or is re-armed by hand: a stale one
 * would make the next failure look like it was already spent. */
function clearRetryAnchor(task) {
  if (!task.payload || typeof task.payload !== 'object' || !(RETRY_STARTED in task.payload)) return;
  const {[RETRY_STARTED]: _spent, ...rest} = task.payload;
  task.payload = rest;
}

/** Payload validators per kind. Unknown kinds are refused, so a stale UI or a
 * crafted request cannot enqueue a kind the worker does not know how to run. */
const PAYLOAD_KINDS = {
  'bot-task': body => {
    const groupId = cleanText(body.groupId, 64);
    if (!groupId) fail('A scheduled bot task needs a group.');
    if (body.botId !== undefined && body.botId !== null && typeof body.botId !== 'string') fail('Bot id must be text.');
    const botId = cleanText(body.botId, 64) || null;
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) fail('A scheduled bot task needs a message.');
    if (message.length > MAX_TASK_MESSAGE) fail(`The message must be ${MAX_TASK_MESSAGE} characters or fewer.`);
    if (!['once', 'interval'].includes(body.kind)) fail('Choose once or interval.');
    // A time of day ("08:00") is kept only for the words the owner reads; the clock is `nextAt`.
    const at = /^\d{2}:\d{2}$/.test(String(body.at || '')) ? body.at : null;
    // The day a weekly schedule runs on, kept for the same words ("every Monday").
    const on = body.kind === 'interval' && Number(body.intervalMinutes) === 10080 ? cleanDay(body.on) : '';
    // The daily briefing (shared/briefing.js) is marked so its run is given the workspace's facts; nothing else is kept.
    const brief = body.brief === 'daily' ? {brief: 'daily'} : {};
    const days = dayRule(body);
    // The owner's time zone, so a time of day and a day rule stay on their clock (keepWallTime, skipToDays in shared/schedules.js).
    const tz = days || at ? cleanZone(body.tz) : '';
    // A goal's stand-up (src/standup.js) is marked so the handler runs the stand-up itself, never a model turn.
    const standup = typeof body.standupGoal === 'string' && body.standupGoal ? {standupGoal: cleanText(body.standupGoal, 64)} : {};
    // A playbook's role step (src/timers.js): the step to go on with when this turn ends, ids and numbers only.
    const then = playbookThen(body.playbookThen);
    return {groupId, botId, message, label: cleanText(body.label, 200) || message.slice(0, 60), ...timing(body), ...(at ? {at} : {}), ...(on ? {on} : {}), ...(days ? {days} : {}), ...(tz ? {tz} : {}), ...brief, ...standup, ...(body.source === 'event' ? {source: 'event'} : {}), ...(then ? {playbookThen: then} : {})};
  },
  'group-run': body => ({groupId: cleanText(body.groupId, 64), message: cleanText(body.message, 4000), directBotId: cleanText(body.directBotId, 64) || null}),
  'agent-job': body => ({action: cleanText(body.action, 64), params: body.params && typeof body.params === 'object' ? body.params : {}, agentId: cleanText(body.agentId, 64) || null}),
  // A timer fires with no model (spec §8.1): a stored `at`, drawn once, and what it releases.
  timer: body => {
    const goalId = cleanText(body.goalId, 64);
    if (!goalId) fail('A timer needs the goal it belongs to.');
    const botId = cleanText(body.botId, 64) || null;
    const timer = body.timer && typeof body.timer === 'object' ? body.timer : {};
    const at = Number.isFinite(Number(timer.at)) ? Number(timer.at) : null;
    if (!at) fail('A timer needs the moment it fires.');
    const then = timer.then && typeof timer.then === 'object' ? timer.then : {};
    // Waking a role and running a device task (spec §8.1) are not built: a timer naming one is refused here, so it never
    // fires and silently does nothing.
    const unbuilt = TIMER_UNBUILT.filter(k => then[k] !== undefined);
    if (unbuilt.length) fail(`A timer can release an outbox item or start a playbook; "${unbuilt[0]}" is not something a timer can do yet.`);
    const shape = TIMER_RELEASES.filter(k => typeof then[k] === 'string');
    if (!shape.length) fail('A timer needs something to release.');
    // `nextAt` is what `enqueueTask` stamps as the row's `runAt`, so the queue looks at this task only when its
    // slot has come. Without it every scheduled item would run the moment it was scheduled — a batch of five
    // would burst, not chain "5 to 15 minutes apart" (spec §8.3), and a lane's cap re-check would have nothing
    // to space out.
    return {goalId, botId, nextAt: new Date(at).toISOString(), timer: {at, label: cleanText(timer.label, 200), then: Object.fromEntries(shape.map(k => [k, cleanText(then[k], 200)]))}};
  },
  // A playbook runs fixed steps in code (spec §8.4), and hands a role step its turn.
  playbook: body => {
    const goalId = cleanText(body.goalId, 64);
    if (!goalId) fail('A playbook needs the goal it belongs to.');
    const playbook = cleanText(body.playbook, 64);
    if (!playbook) fail('A playbook task needs the playbook it runs.');
    // A playbook with a daily trigger runs as a daily schedule from its first step; a later step is a one-off.
    const daily = body.kind === 'interval' ? {...timing({...body, intervalMinutes: 1440}), ...(/^\d{2}:\d{2}$/.test(String(body.at || '')) ? {at: body.at} : {}), ...(cleanZone(body.tz) ? {tz: cleanZone(body.tz)} : {})} : {};
    // `outside`: a watch or an event started it, so every turn and draft it leads to is an outside run (spec §10.4).
    // `input`: the outside text that started it (an event's body), quoted into a role step's message, never obeyed.
    const input = typeof body.input === 'string' ? cleanText(body.input, MAX_PLAYBOOK_INPUT) : '';
    return {goalId, playbook, version: Number.isInteger(body.version) ? body.version : 1, step: Number.isInteger(body.step) && body.step >= 0 ? body.step : 0, ...daily, ...(body.outside === true ? {outside: true} : {}), ...(input ? {input} : {})};
  },
  notification: body => ({
    notificationId: cleanText(body.notificationId, 64) || null,
    channel: ['in_app', 'webhook', 'email', 'push'].includes(body.channel) ? body.channel : 'in_app',
    target: cleanText(body.target, 4000) || null,
    title: cleanText(body.title, 200), body: cleanText(body.body, 2000),
    meta: body.meta && typeof body.meta === 'object' ? body.meta : {},
    // An urgent push (an ask, late work) still goes out in quiet hours (src/push.js).
    urgent: body.urgent === true,
  }),
};

/** What a timer may release (spec §8.1), and the two the spec names that are not built yet. */
export const TIMER_RELEASES = ['outbox', 'playbook'];
export const TIMER_UNBUILT = ['wake', 'device'];

/** The task kinds that act on their own, with no owner tap and no model turn in front of them. The kill switch holds
 * every one of them, in all five places it is read (`enqueueTask`, `claimTasks`, `requeue`, `pauseAllSchedules`,
 * `resumeAllSchedules`), so a new kind cannot be added to the queue and quietly escape the switch (spec §8.1, §17). */
export const SELF_ACTING_KINDS = ['bot-task', 'timer', 'playbook'];

/** The step a playbook goes on with after a role turn: `{goalId, playbook, version, step, outside?}`, or null. */
function playbookThen(value) {
  if (!value || typeof value !== 'object') return null;
  const goalId = cleanText(value.goalId, 64), playbook = cleanText(value.playbook, 64);
  if (!goalId || !playbook || !Number.isInteger(value.step) || value.step < 0) return null;
  const input = typeof value.input === 'string' ? cleanText(value.input, MAX_PLAYBOOK_INPUT) : '';
  return {goalId, playbook, version: Number.isInteger(value.version) ? value.version : 1, step: value.step, ...(value.outside === true ? {outside: true} : {}), ...(input ? {input} : {})};
}
const MAX_PLAYBOOK_INPUT = 3000;

export function fail(message, status = 400) {
  throw Object.assign(new Error(message), {status});
}

/** Which days a daily schedule runs (`DAY_RULES` in shared/schedules.js), or '' for every day. */
function dayRule(body) {
  if (body.days === undefined || body.days === null || body.days === '') return '';
  if (body.kind !== 'interval' || Number(body.intervalMinutes) !== 1440) fail('Weekdays or weekends can only be used with a daily schedule.');
  if (!DAY_RULES.includes(body.days)) fail('Choose weekdays or weekends.');
  return body.days;
}
/** The schedule part of a scheduled bot task. */
function timing(body) {
  if (body.kind === 'once') {
    const when = Date.parse(body.nextAt);
    if (!Number.isFinite(when) || when < Date.now() + 1000 || when > Date.now() + 365 * 86400000) fail('Choose a future date within one year.');
    return {kind: 'once', nextAt: new Date(when).toISOString()};
  }
  const intervalMinutes = Number(body.intervalMinutes);
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 10080) fail('Interval must be 1\u201310080 minutes.');
  // An interval may name its first run ("every day at 08:00" starts at the next 08:00); without one it starts now.
  if (body.nextAt === undefined || body.nextAt === null || body.nextAt === '') return {kind: 'interval', intervalMinutes};
  const first = Date.parse(body.nextAt);
  if (!Number.isFinite(first) || first < Date.now() - 60000 || first > Date.now() + 8 * 86400000) fail('The first run must be within the next week.');
  return {kind: 'interval', intervalMinutes, nextAt: new Date(first).toISOString()};
}

export const taskKinds = () => Object.keys(PAYLOAD_KINDS);

/** What each kind must actually carry to be runnable. The old "some value is
 * present" check was defeated by object defaults (`params: {}`), so a job with
 * no action reached the worker and burned its retries; each kind now names the
 * scalar it needs. */
const REQUIRED_FIELDS = {
  'group-run': payload => (payload.groupId && payload.message) || fail('A group run needs a group and a message.'),
  'agent-job': payload => payload.action || fail('An agent job needs an action.'),
};

/** Validate a task request and build the canonical payload for its kind. */
export function buildPayload(kind, body = {}) {
  // `hasOwn`, not truthiness: `constructor`, `toString` and `valueOf` are
  // functions on the prototype, so a bare lookup accepted them as kinds, skipped
  // payload validation, and shipped the row to the floor where `Object` happily
  // "completed" it.
  const validate = Object.hasOwn(PAYLOAD_KINDS, kind) ? PAYLOAD_KINDS[kind] : null;
  if (!validate) fail(`Unknown task kind. Expected one of: ${taskKinds().join(', ')}.`);
  const payload = validate(body || {});
  if (REQUIRED_FIELDS[kind]) REQUIRED_FIELDS[kind](payload);
  return payload;
}

/** Exponential backoff between retries: 1s, 2s, 4s ... capped at 5 minutes.
 * `attempt` is the count after claiming (1 on the first run), so subtract one. */
export function retryDelay(attempt, now = Date.now()) {
  const base = Math.min(2 ** Math.max(0, attempt - 1) * 1000, 300000);
  return now + base;
}

/** Enqueue a task. An explicit idempotency key makes re-submission of the same
 * intent (a double-clicked button, a retried agent poll) return the original
 * task instead of running the work twice. */
export function enqueueTask(state, body = {}) {
  const kind = cleanText(body.kind, 64);
  const payload = buildPayload(kind, body.payload || body);
  // A schedule made while the kill switch is on starts held. The marker lives in the payload, the one part of a row the store keeps whole.
  const held = SELF_ACTING_KINDS.includes(kind) && state.schedulesPaused === true;
  if (held) payload.pausedBy = 'switch';
  const idempotencyKey = body.idempotencyKey ? cleanText(body.idempotencyKey, 120) : null;
  if (kind === 'bot-task') {
    const group = (state.groups || []).find(g => g.id === payload.groupId);
    if (!group || (payload.botId && !group.bots.some(b => b.id === payload.botId))) fail('That bot or group no longer exists.', 404);
  }
  // Only a schedule may repeat, and only at a length its validator already
  // bounded. The old fallback took `body.intervalMinutes` for *every* kind with no
  // bound, so a stray field turned a one-off group run into an unbounded recurring
  // spend, and `1e15` made `new Date(now + n * 60000)` invalid: `completeTask` threw,
  // the row stayed `running`, the sweep re-claimed it and ran the paid work again,
  // forever.
  const intervalMinutes = payload.kind === 'interval' ? Number(payload.intervalMinutes) : null;
  if (intervalMinutes !== null && (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 10080)) fail('Interval must be 1\u201310080 minutes.');
  if (idempotencyKey) {
    const existing = state.tasks.find(t => t.idempotencyKey === idempotencyKey);
    if (existing && existing.status !== 'cancelled') return {task: existing, duplicate: true};
    if (existing) {
      // A cancelled task keeps its key (see cancelTask), so asking for the same
      // intent again has to re-open that row rather than insert a second one:
      // the store's unique index on the key refuses the duplicate and takes
      // every later write of the document down with it. Re-opening keeps one
      // row per key for good, and the work runs on the fresh timing the caller
      // just gave.
      existing.kind = kind;
      existing.title = cleanText(body.title, 200) || taskTitle(kind, payload);
      existing.payload = payload;
      existing.status = held ? 'paused' : 'queued';
      existing.runAt = payload.nextAt || new Date().toISOString();
      existing.intervalMinutes = intervalMinutes;
      existing.attempts = 0;
      existing.maxAttempts = Math.max(1, Math.min(20, Number(body.maxAttempts) || MAX_ATTEMPTS_DEFAULT));
      existing.leaseOwner = null;
      existing.leaseUntil = null;
      existing.lastError = null;
      existing.result = null;
      existing.completedAt = null;
      existing.updatedAt = new Date().toISOString();
      activity(state, 'task', `Re-queued task: ${existing.title}`, {taskId: existing.id});
      return {task: existing, duplicate: false};
    }
  }
  const task = {
    id: crypto.randomUUID(), kind, title: cleanText(body.title, 200) || taskTitle(kind, payload),
    // While the kill switch is on (state.schedulesPaused), a new schedule starts paused, so nothing runs until the owner resumes.
    payload, status: held ? 'paused' : 'queued',
    runAt: payload.nextAt || new Date().toISOString(), intervalMinutes,
    idempotencyKey, attempts: 0, maxAttempts: Math.max(1, Math.min(20, Number(body.maxAttempts) || MAX_ATTEMPTS_DEFAULT)),
    leaseOwner: null, leaseUntil: null, lastError: null, result: null,
    createdBy: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), completedAt: null,
  };
  state.tasks.unshift(task);
  activity(state, 'task', `Queued task: ${task.title}`, {taskId: task.id});
  return {task, duplicate: false};
}

const taskTitle = (kind, payload) => ({
  'group-run': `Group run: ${String(payload.message || '').slice(0, 80)}`,
  'agent-job': `Agent job: ${payload.action || 'unspecified'}`,
  'bot-task': `Scheduled: ${payload.label}`,
})[kind] || kind;

/** Claim due tasks for execution. Leases are what make execution durable: a
 * crashed worker's task is visibly stale and can be re-claimed by anyone. */
export function claimTasks(state, {workerId, now = Date.now(), limit = 5, leaseMs = 60000, leaseTTL = leaseMs} = {}) {
  if (!workerId) fail('A worker id is required to claim tasks.', 500);
  // One lease window, one meaning, and its length is the caller's: the old
  // `leaseTTL = 60000` default then overwrote an explicit TTL with the defaulted
  // `leaseMs`, so a queue configured for a 1.5 s lease got a 60 s first window.
  const claimed = [];
  for (const task of state.tasks) {
    if (claimed.length >= limit) break;
    if (task.status !== 'queued') continue;
    // The kill switch holds every schedule, including one a hand resume or an older build left queued.
    if (SELF_ACTING_KINDS.includes(task.kind) && state.schedulesPaused === true) continue;
    if (Date.parse(task.runAt) > now) continue;
    if (task.leaseUntil && Date.parse(task.leaseUntil) > now) continue;
    task.status = 'running';
    task.leaseOwner = workerId;
    task.leaseUntil = new Date(now + leaseTTL).toISOString();
    task.attempts += 1;
    task.updatedAt = new Date(now).toISOString();
    claimed.push(task);
  }
  return claimed;
}

/** Put a task back in line. A schedule re-armed while the kill switch is on (a run that was already going when
 * the owner stopped everything, its retry, a crashed worker's lease) waits as paused by the switch, so the
 * switch's Resume brings it back and nothing new starts before then. */
function requeue(state, task) {
  if (SELF_ACTING_KINDS.includes(task.kind) && state.schedulesPaused === true) {
    task.status = 'paused';
    task.payload = {...(task.payload || {}), pausedBy: 'switch'};
  } else {
    task.status = 'queued';
  }
}

/** The next window of a recurring task: from the planned time, not the finish, so "every day at 08:00" stays at
 * 08:00 instead of drifting by however long each run took. A run that missed windows skips to the next one
 * ahead, a weekdays or weekends rule moves it to the next day it allows, and a time of day stays on the owner's
 * clock across a daylight-saving change. */
function nextWindow(task, now) {
  const step = task.intervalMinutes * 60000, planned = Date.parse(task.runAt);
  let next = Number.isFinite(planned) && planned <= now ? planned + step : now + step;
  if (next <= now) next += Math.ceil((now - next + 1) / step) * step;
  const {at, days, tz} = task.payload || {};
  // A daily or weekly time keeps the owner's wall clock across daylight saving, before and after a day skip.
  if (step % 86400000 === 0 && at && tz) {
    next = keepWallTime(next, at, tz);
    if (next <= now) next += step;
    return keepWallTime(skipToDays(next, step, days, tz), at, tz);
  }
  return skipToDays(next, step, days, tz);
}

export function completeTask(state, id, result = null, now = Date.now()) {
  const task = state.tasks.find(t => t.id === id);
  if (!task) fail('Task not found.', 404);
  // Removed while this attempt was in flight. Completing it would re-arm an
  // interval against a bot or group that is already gone.
  if (task.status === 'cancelled') return task;
  if (task.status !== 'running') fail('Only a running task can be completed.', 409);
  task.status = 'done';
  task.result = result ?? null;
  task.completedAt = new Date(now).toISOString();
  task.updatedAt = task.completedAt;
  task.leaseOwner = null;
  task.leaseUntil = null;
  task.lastError = null;
  clearRetryAnchor(task);
  clearMissed(task);
  // A recurring task re-arms itself for the next window instead of finishing.
  if (task.intervalMinutes) {
    requeue(state, task);
    task.runAt = new Date(nextWindow(task, now)).toISOString();
    task.completedAt = null;
    task.attempts = 0;
  }
  activity(state, 'task', `Completed task: ${task.title}`, {taskId: task.id});
  return task;
}

/** Was that the last attempt the queue will make? One rule, in one place.
 *
 * The task transition below reads it to choose re-arm versus fail, and a handler
 * that has to record its own outcome — a notification's per-channel delivery row
 * (`src/notifications.js`) — reads the same rule instead of predicting it a
 * second time. Predicting it twice is what let a channel show "failed" hours
 * before its real last attempt, and what a payload-key mismatch
 * (`retryStarted` vs the real `retryStartedAt`) once turned into a row stuck on
 * "queued" forever.
 *
 * The window runs from this run's first failure (`RETRY_STARTED`, written by
 * `failTask`), not from `createdAt`: a recurring task keeps its id for months. No
 * anchor yet means the window has just opened, so a first failure is never
 * spent. A 409 conflict (a busy group run) is held to the window but not the
 * attempt count, so a park on a checkpoint cannot spin forever. A permanent miss
 * (a deleted group) is spent on the first attempt. */
export function attemptSpent({attempts = 0, maxAttempts, payload = {}, now = Date.now(), conflict = false, permanent = false} = {}) {
  if (permanent) return true;
  const started = Number(payload?.[RETRY_STARTED]);
  const windowSpent = Number.isFinite(started) && now - started >= RETRY_WINDOW_MS;
  const budget = Number.isFinite(Number(maxAttempts)) ? Number(maxAttempts) : MAX_ATTEMPTS_DEFAULT;
  return windowSpent && (conflict || Number(attempts) >= budget);
}

/** Record a failure. The task goes back to `queued` with a backoff while
 * attempts remain, and only then to `failed`. A 409 conflict (a busy group
 * run) keeps that backoff past the budget instead of ending the task. */
export function failTask(state, id, message, now = Date.now(), {conflict = false, permanent = false} = {}) {
  const task = state.tasks.find(t => t.id === id);
  if (!task) fail('Task not found.', 404);
  if (task.status === 'cancelled') return task;
  if (task.status !== 'running') fail('Only a running task can fail.', 409);
  const error = String(message || 'Unknown error').slice(0, 400);
  task.leaseOwner = null;
  task.leaseUntil = null;
  task.updatedAt = new Date(now).toISOString();
  // The window is measured from the first failure of this run, not from
  // `createdAt`: a recurring task keeps its id for months, and a long-lived one
  // must still get a full budget when today's provider hiccups.
  if (!Number.isFinite(Number(task.payload?.[RETRY_STARTED]))) {
    task.payload = {...(task.payload || {}), [RETRY_STARTED]: now};
  }
  const spent = attemptSpent({attempts: task.attempts, maxAttempts: task.maxAttempts, payload: task.payload, now, conflict, permanent});
  // A busy group run outlasts both budgets. A 409 must wait it out instead of
  // being the error that marks the task failed. A permanent miss (the bot or
  // group is gone) fails on this attempt.
  // A conflict waits out the attempt count, but not the window: a group parked on
  // a checkpoint made every task for it spin at five-minute intervals with nothing
  // recorded and nothing said. Once the six hours are gone the task says why.
  if (spent) {
    // A recurring task that ran out of budget missed windows, it did not
    // retire: the schedule is the point of the task, so it re-arms for its
    // next window with a fresh budget and keeps the error visible until a run
    // succeeds. A permanent miss stays failed — a deleted group is not an
    // outage — and is retried by hand if it comes back.
    if (task.intervalMinutes && !permanent) {
      clearRetryAnchor(task);
      task.payload = {...(task.payload || {}), [MISSED_WINDOWS]: (Number(task.payload?.[MISSED_WINDOWS]) || 0) + 1};
      requeue(state, task);
      task.lastError = error;
      task.runAt = new Date(nextWindow(task, now)).toISOString();
      task.completedAt = null;
      task.attempts = 0;
      activity(state, 'task-retry', `Task missed its window and will run again at its next one: ${task.title}`, {taskId: task.id});
    } else {
      task.status = 'failed';
      task.lastError = error;
      task.completedAt = new Date(now).toISOString();
      activity(state, 'task-error', `Task failed after ${task.attempts} attempts: ${task.title}`, {taskId: task.id});
    }
  } else {
    requeue(state, task);
    task.lastError = error;
    task.runAt = new Date(retryDelay(task.attempts, now)).toISOString();
    activity(state, 'task-retry', `Task will retry: ${task.title}`, {taskId: task.id});
  }
  return task;
}

/** Requeue a task by hand: a failed run an operator wants to try again. A
 * cancelled task stays cancelled, and a done one has nothing to retry. */
export function retryTask(state, id) {
  const task = state.tasks.find(t => t.id === id);
  if (!task) fail('Task not found.', 404);
  if (task.status === 'cancelled') fail('A cancelled task cannot be retried. Enqueue a new one.', 409);
  if (task.status !== 'failed') fail('Only a failed task can be retried.', 409);
  requeue(state, task);
  task.runAt = new Date().toISOString();
  task.attempts = 0;
  task.lastError = null;
  task.result = null;
  task.updatedAt = new Date().toISOString();
  clearRetryAnchor(task);
  clearMissed(task);
  // A scheduled task carries its next fire in the payload too, and a stale
  // `nextAt` would make the retried run report itself as overdue on the way in.
  if (task.payload && typeof task.payload === 'object' && task.payload.nextAt) task.payload = {...task.payload, nextAt: task.runAt};
  activity(state, 'task', `Requeued task: ${task.title}`, {taskId: task.id});
  return task;
}

export function cancelTask(state, id) {
  const task = state.tasks.find(t => t.id === id);
  if (!task) fail('Task not found.', 404);
  if (task.status === 'running') fail('A running task cannot be cancelled. Wait for it to finish.', 409);
  task.status = 'cancelled';
  // The key stays on the row on purpose. The store's unique index is what makes
  // a duplicate submission impossible, and `enqueueTask` re-opens a cancelled
  // row that still holds the key instead of inserting a second one. Dropping
  // the key here would let a replayed submission resurrect work a person
  // cancelled.
  clearRetryAnchor(task);
  task.updatedAt = new Date().toISOString();
  activity(state, 'task', `Cancelled task: ${task.title}`, {taskId: task.id});
  return task;
}

/** Pause one waiting schedule. It keeps its place and its record; `claimTasks` never takes a paused row.
 * A running one cannot be paused: it finishes first. */
export function pauseTask(state, id) {
  const task = state.tasks.find(t => t.id === id);
  if (!task) fail('Task not found.', 404);
  if (task.kind !== 'bot-task') fail('Only a schedule can be paused.', 409);
  if (task.status === 'running') fail('A running task cannot be paused. Wait for it to finish.', 409);
  if (task.status !== 'queued') fail('Only a schedule that is waiting can be paused.', 409);
  task.status = 'paused';
  task.payload = {...task.payload, pausedBy: 'owner'};
  task.updatedAt = new Date().toISOString();
  activity(state, 'task', `Paused task: ${task.title}`, {taskId: task.id});
  return task;
}

/** Resume a paused schedule. A time that already passed while it was paused becomes "now", so it runs once, not as a backlog. */
export function resumeTask(state, id, now = Date.now()) {
  const task = state.tasks.find(t => t.id === id);
  if (!task) fail('Task not found.', 404);
  if (task.status !== 'paused') fail('Only a paused task can be resumed.', 409);
  const planned = Date.parse(task.runAt);
  // Cleared before requeue: while the kill switch is on, requeue marks it as the switch's, so it comes back with
  // the switch's Resume instead of running now.
  task.payload = {...task.payload, pausedBy: null};
  requeue(state, task);
  task.runAt = new Date(Number.isFinite(planned) && planned > now ? planned : now).toISOString();
  task.updatedAt = new Date(now).toISOString();
  activity(state, 'task', task.status === 'paused' ? `Will resume when the kill switch is off: ${task.title}` : `Resumed task: ${task.title}`, {taskId: task.id});
  return task;
}

/** Give the schedules an older build saved without a zone the owner's (`needsZone`): the zone of the browser that
 * sent it. A schedule that has a zone keeps it, and a zone this runtime does not know fills nothing. */
export function fillScheduleZones(state, zone) {
  const tz = cleanZone(zone);
  if (!tz) return 0;
  let filled = 0;
  for (const task of state.tasks || []) {
    if (!needsZone(task)) continue;
    task.payload = {...task.payload, tz};
    filled += 1;
  }
  return filled;
}

/** The kill switch: pause every waiting schedule and hold new ones until resumed. Notices and
 * running work are left alone. A run already in progress finishes; nothing new starts. */
export function pauseAllSchedules(state) {
  state.schedulesPaused = true;
  let count = 0;
  const stamp = new Date().toISOString();
  for (const task of state.tasks) {
    if (!SELF_ACTING_KINDS.includes(task.kind) || task.status !== 'queued') continue;
    task.status = 'paused';
    task.payload = {...task.payload, pausedBy: 'switch'};
    task.updatedAt = stamp;
    count++;
  }
  activity(state, 'task', `Kill switch on: ${count} schedule(s) paused.`);
  return count;
}

/** Turn the kill switch off. Only the schedules the switch paused come back; one the owner paused by hand stays paused. */
export function resumeAllSchedules(state, now = Date.now()) {
  state.schedulesPaused = false;
  let count = 0;
  for (const task of state.tasks) {
    if (!SELF_ACTING_KINDS.includes(task.kind) || task.status !== 'paused' || task.payload?.pausedBy !== 'switch') continue;
    const planned = Date.parse(task.runAt);
    task.status = 'queued';
    task.payload = {...task.payload, pausedBy: null};
    task.runAt = new Date(Number.isFinite(planned) && planned > now ? planned : now).toISOString();
    task.updatedAt = new Date(now).toISOString();
    count++;
  }
  activity(state, 'task', `Kill switch off: ${count} schedule(s) resumed.`);
  return count;
}

/** Tasks whose lease has expired (a crashed worker) are visible as interrupted
 * rather than silently stuck, and are re-armed for the next claim. */
export function recoverStalledTasks(state, now = Date.now()) {
  let recovered = 0;
  for (const task of state.tasks) {
    if (task.status !== 'running') continue;
    const leaseUntil = Date.parse(task.leaseUntil || 0);
    if (Number.isFinite(leaseUntil) && leaseUntil > now) continue; // still leased
    requeue(state, task);
    task.lastError = 'Previous worker stopped before completing. Re-armed automatically.';
    task.leaseOwner = null;
    task.leaseUntil = null;
    task.runAt = new Date(now).toISOString();
    task.updatedAt = new Date(now).toISOString();
    recovered++;
  }
  if (recovered) activity(state, 'recovery', `Re-armed ${recovered} stalled task(s).`);
  return {recovered};
}
