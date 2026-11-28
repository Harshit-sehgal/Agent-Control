// Spec §9.2, §9.3: a goal's bot carries its `goalId` on every run and every model call, so per-goal counting is exact.
// `meterTurn` finds the goal from the run and counts the turn's calls under it, and `budgetLeft` reads them back.
import test from 'node:test';
import assert from 'node:assert/strict';
import {meterTurn, noteUsage, usageOfGoal} from '../src/usage.js';
import {goalOfBot, goalOfGroup, budgetLeft, makeGoal} from '../shared/goals.js';

const DAY = '2026-11-27';

/** The smallest state that carries a goal and its group: enough for the pure lookup and the counting rules. */
const state = () => ({
  groups: [{id: 'home', name: 'Home', description: '', bots: [{id: 'atlas', name: 'Atlas', instructions: 'lead'}, {id: 'scout', name: 'Scout', instructions: 'find'}]}],
  goals: [makeGoal({id: 'g1', groupId: 'home', title: 'Find leads', now: `${DAY}T00:00:00.000Z`})],
  groupRuns: [{id: 'r1', groupId: 'home', status: 'running'}],
});

test('a goal is found by its group and by each of its bots', () => {
  const s = state();
  assert.equal(goalOfGroup(s, 'home').id, 'g1');
  assert.equal(goalOfBot(s, 'scout').id, 'g1');
  assert.equal(goalOfBot(s, 'atlas').id, 'g1', 'the lead works the goal too');
  assert.equal(goalOfGroup(s, 'other'), null);
  assert.equal(goalOfBot(s, 'nobody'), null);
});

test('a turn\'s calls are counted under its run\'s goal, and the budget reads them back', async () => {
  const s = state();
  const store = {
    read: () => s,
    update: async fn => { const out = fn(s); await Promise.resolve(); return out; },
  };
  // One turn with two calls, as a bot turn makes them.
  await meterTurn(store, {runId: 'r1', goalId: 'g1'}, async () => {
    await noteUsage({botId: 'scout', model: 'm', input: 100, output: 50, providerId: null});
    await noteUsage({botId: 'scout', model: 'm', input: 200, output: 100, providerId: null});
    return 'done';
  });
  const goal = s.goals[0];
  // The sink stamps each call with the wall clock, so read the day it actually wrote.
  const used = usageOfGoal(goal, new Date().toISOString());
  assert.equal(used.modelRuns, 2, 'two model calls counted');
  assert.equal(used.tokens, 450, 'all their tokens');
  // The day's budget is code-computed, so the stand-up may be handed it.
  const left = budgetLeft(goal, used);
  assert.equal(left.modelRuns, 98);
  assert.equal(left.out, false);
  // A run's own usage still lands on the run, so the chat can show what it cost.
  assert.equal(s.groupRuns[0].usage.input + s.groupRuns[0].usage.output, 450, 'the run keeps what it cost');
  assert.equal(s.groupRuns[0].usage.calls, 2);
});

test('a goal with no usage today reads zero, and a spent budget says so', () => {
  const goal = makeGoal({id: 'g1', groupId: 'home', title: 't', now: `${DAY}T00:00:00.000Z`});
  assert.deepEqual(usageOfGoal(goal, `${DAY}T10:00:00.000Z`), {modelRuns: 0, tokens: 0});
  const left = budgetLeft(goal, {modelRuns: 100, tokens: 10});
  assert.equal(left.out, true, 'no model runs left is out');
  assert.equal(left.modelRuns, 0);
});
