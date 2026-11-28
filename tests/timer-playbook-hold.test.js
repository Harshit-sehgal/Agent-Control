// Spec §8.1, §8.4, §17: the kill switch holds every task kind that acts on its own, not only `bot-task`. A `timer`
// fires with no model and a `playbook` runs steps in code, so both must be held in all five places:
// `enqueueTask`, `claimTasks`, `requeue` (through a retry), `pauseAllSchedules` and `resumeAllSchedules`.
import test from 'node:test';
import assert from 'node:assert/strict';
import {enqueueTask, claimTasks, completeTask, failTask, pauseAllSchedules, resumeAllSchedules} from '../shared/tasks.js';

const ACTING = ['timer', 'playbook'];
const NOW = Date.parse('2026-11-27T10:00:00.000Z');
const state = ({paused = false} = {}) => ({
  groups: [{id: 'home', name: 'Home', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x'}]}],
  tasks: [], events: [], activity: [], schedulesPaused: paused,
});
/** A queued row pinned to the test's clock. `enqueueTask` stamps `runAt` from the wall clock (a real caller passes
 * `nextAt`), so the fixture sets the moment explicitly to keep the test off the machine's clock. */
const at = (s, ms) => { for (const task of s.tasks) { task.runAt = new Date(ms).toISOString(); task.updatedAt = new Date(ms).toISOString(); } return s; };
// A timer's fire moment is `payload.timer.at`, drawn once and stored (spec §8.1); the row's own `runAt` is when the
// queue may look at it, which is the same moment.
const timer = (over = {}) => ({kind: 'timer', payload: {goalId: 'g1', botId: 'scout', timer: {at: NOW + 60000, label: 'Send 2 of 5', then: {outbox: 'ob1'}}}, ...over});
const playbook = (over = {}) => ({kind: 'playbook', payload: {goalId: 'g1', playbook: 'leads', version: 1, step: 0}, ...over});

test('a timer and a playbook are task kinds the queue accepts, with their payloads validated', () => {
  const s = state();
  enqueueTask(s, timer());
  enqueueTask(s, playbook());
  assert.deepEqual(s.tasks.map(t => t.kind).sort(), ['playbook', 'timer']);
  // Their payloads survive as written, because a step needs its own fields.
  const made = s.tasks.find(t => t.kind === 'timer');
  assert.equal(made.payload.timer.label, 'Send 2 of 5');
  assert.deepEqual(made.payload.timer.then, {outbox: 'ob1'});
  // A kind that is not one of the four is still refused.
  assert.throws(() => enqueueTask(state(), {kind: 'nonsense', payload: {}}), /kind|not one|unknown/i);
});

test('a timer made while the switch is on starts held, and so does a playbook', () => {
  const s = state({paused: true});
  for (const kind of ACTING) enqueueTask(s, kind === 'timer' ? timer() : playbook());
  for (const task of s.tasks) assert.equal(task.payload.pausedBy, 'switch', `${task.kind} is held at enqueue`);
  // Nothing starts while it is on.
  assert.deepEqual(claimTasks(s, {workerId: 'w1', now: NOW + 120000}), []);
});

test('the queue claims neither kind while the switch is on, and both again after Resume', () => {
  const s = state();
  enqueueTask(s, timer());
  enqueueTask(s, playbook());
  at(s, NOW + 60000);
  // The switch is turned on through the real function, which pauses what is already waiting.
  assert.equal(pauseAllSchedules(s), 2);
  assert.deepEqual(claimTasks(s, {workerId: 'w1', now: NOW + 120000}), [], 'held at claim');
  // Resume is what brings them back.
  resumeAllSchedules(s, NOW + 130000);
  // Resume queued them at its own moment, so the claim is asked a hair later, not earlier.
  assert.deepEqual(claimTasks(s, {workerId: 'w1', now: NOW + 140000}).map(t => t.kind).sort(), ['playbook', 'timer']);
});

test('Pause all holds a waiting timer and playbook, and Resume brings back only what the switch paused', () => {
  const s = state();
  enqueueTask(s, timer());
  enqueueTask(s, playbook());
  enqueueTask(s, {kind: 'notification', payload: {notificationId: 'n1', title: 'Hi', body: 'there'}});
  at(s, NOW + 60000);
  // A task the owner paused by hand keeps its own pause.
  enqueueTask(s, timer({payload: {goalId: 'g1', botId: 'scout', timer: {at: NOW + 90000, label: 'Later', then: {wake: 'scout'}}}}));
  const byHand = s.tasks.at(-1);
  byHand.status = 'paused';
  byHand.payload = {...byHand.payload, pausedBy: 'owner'};
  const count = pauseAllSchedules(s);
  assert.equal(count, 2, 'the waiting timer and playbook; not the notification, not the one paused by hand');
  for (const task of s.tasks.filter(t => ACTING.includes(t.kind) && t !== byHand)) {
    assert.equal(task.status, 'paused', `${task.kind} ${task.payload.timer?.label || task.payload.playbook}`);
    assert.equal(task.payload.pausedBy, 'switch');
  }
  assert.equal(s.tasks.find(t => t.kind === 'notification').status, 'queued', 'a notice is not work that acts');

  resumeAllSchedules(s, NOW + 30000);
  for (const task of s.tasks.filter(t => ACTING.includes(t.kind) && t !== byHand)) {
    assert.equal(task.status, 'queued', `${task.kind} came back`);
    assert.equal(task.payload.pausedBy, null);
  }
  assert.equal(byHand.status, 'paused', 'the owner\'s own pause is not touched');
});

test('a retry of a timer or playbook while the switch is on waits as paused by the switch', async () => {
  const s = state();
  enqueueTask(s, timer());
  at(s, NOW + 60000);
  const [claimed] = claimTasks(s, {workerId: 'w1', now: NOW + 120000});
  assert.equal(claimed.kind, 'timer');
  pauseAllSchedules(s);
  // A transient failure runs it through the private `requeue`: it must wait, not run. A one-shot task fails and is
  // retried by the queue's own path, so drive that path with the task still running.
  failTask(s, claimed.id, 'The app is restarting.', NOW + 130000);
  const task = s.tasks.find(t => t.id === claimed.id);
  assert.equal(task.status, 'paused', 'held on requeue');
  assert.equal(task.payload.pausedBy, 'switch');
  // Resume brings it back and it can be claimed.
  resumeAllSchedules(s, NOW + 140000);
  assert.equal(claimTasks(s, {workerId: 'w2', now: NOW + 150000}).length, 1);
});
