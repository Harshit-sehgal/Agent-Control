// Spec §13.3: three health checks for a goal's outbox and timers, said once when two checks in a row see them and a
// plain notice when they really clear. A kill-switch hold and a paused goal are `heldKeys`, not alerts.
import test from 'node:test';
import assert from 'node:assert/strict';
import {healthIssues, heldKeys} from '../src/health-watch.js';

const NOW = Date.parse('2026-11-27T12:00:00.000Z');
const MIN = 60000;
const goals = [{id: 'g1', groupId: 'home', title: 'Leads', status: 'active'}];
const item = (over = {}) => ({id: 'ob1', goalId: 'g1', status: 'scheduled', updatedAt: new Date(NOW - 1000).toISOString(), ...over});

test('an item `sending` for more than 15 minutes is said once', () => {
  const issues = healthIssues({goals, outboxItems: [item({status: 'sending', updatedAt: new Date(NOW - 16 * MIN).toISOString()})], now: NOW});
  const found = issues.find(i => i.key === 'outbox-sending:ob1');
  assert.ok(found, 'the stuck send is an issue');
  assert.match(found.title, /stuck|being sent/i);
  // Just under 15 minutes is not.
  assert.equal(healthIssues({goals, outboxItems: [item({status: 'sending', updatedAt: new Date(NOW - 14 * MIN).toISOString()})], now: NOW}).some(i => i.key === 'outbox-sending:ob1'), false);
});

test('an `unknown` item the owner has not looked at is said once, and looking at it clears it', () => {
  const unknown = item({status: 'unknown', updatedAt: new Date(NOW - 60 * MIN).toISOString()});
  assert.ok(healthIssues({goals, outboxItems: [unknown], now: NOW}).some(i => i.key === 'outbox-unknown:ob1'));
  // An item the owner has seen is not said again.
  assert.equal(healthIssues({goals, outboxItems: [{...unknown, seenByOwnerAt: new Date(NOW - 30 * MIN).toISOString()}], now: NOW}).some(i => i.key === 'outbox-unknown:ob1'), false);
});

test('a timer more than 15 minutes past due while nothing holds it is said once', () => {
  const task = {id: 't1', kind: 'timer', status: 'queued', runAt: new Date(NOW - 16 * MIN).toISOString(), payload: {goalId: 'g1'}};
  assert.ok(healthIssues({goals, tasks: [task], now: NOW}).some(i => i.key === 'timer-late:t1'));
  assert.equal(healthIssues({goals, tasks: [{...task, runAt: new Date(NOW - 14 * MIN).toISOString()}], now: NOW}).some(i => i.key === 'timer-late:t1'), false);
});

test('a paused goal and a kill-switch hold are held, not alerts', () => {
  const pausedGoals = [{...goals[0], status: 'paused'}];
  const stuck = item({status: 'sending', updatedAt: new Date(NOW - 30 * MIN).toISOString()});
  assert.equal(healthIssues({goals: pausedGoals, outboxItems: [stuck], now: NOW}).some(i => i.key === 'outbox-sending:ob1'), false, 'a paused goal is not late');
  // The kill switch holds the timer, so it cannot be "late while nothing holds it".
  const timer = {id: 't1', kind: 'timer', status: 'queued', runAt: new Date(NOW - 30 * MIN).toISOString(), payload: {goalId: 'g1'}};
  assert.equal(healthIssues({goals, tasks: [timer], schedulesPaused: true, now: NOW}).some(i => i.key === 'timer-late:t1'), false);
  const held = heldKeys({goals: pausedGoals, outboxItems: [stuck], tasks: [timer], schedulesPaused: true, now: NOW});
  assert.equal(held.hold.has('outbox-sending:ob1'), true, 'a paused goal holds its own outbox alert');
  assert.equal(held.hold.has('timer-late:t1'), true, 'so does the switch');
});

test('an item or a timer of an unknown goal is not a goal issue', () => {
  const orphan = item({goalId: 'gone', status: 'sending', updatedAt: new Date(NOW - 30 * MIN).toISOString()});
  assert.equal(healthIssues({goals, outboxItems: [orphan], now: NOW}).some(i => i.key.startsWith('outbox-sending')), false);
  const timer = {id: 't9', kind: 'timer', status: 'queued', runAt: new Date(NOW - 30 * MIN).toISOString(), payload: {goalId: 'gone'}};
  assert.equal(healthIssues({goals, tasks: [timer], now: NOW}).some(i => i.key.startsWith('timer-late')), false);
});
