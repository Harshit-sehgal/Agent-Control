// The last goal fixes of the 2026-11-30 audit: the budget is checked before every model call of a goal's run, and the
// rest of the goal machinery the first pass left partial (playbook triggers, timers per bot, signed-in page images,
// a removed goal's rows).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SqliteStore} from '../src/sqlite-store.js';
import {meterTurn} from '../src/usage.js';
import {complete, clearCoolOff} from '../src/ai.js';

async function rig(t, {goals = [], groups = null} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'goal-final-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = groups || [{id: 'home', name: 'Home', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x'}]}];
    s.goals = goals;
  });
  return store;
}

/* ---------- the budget, before every model call ---------- */

const cli = (calls, usage = {input: 5, output: 5}) => ({kind: 'local-cli', engine: 'claude', model: 'm', providerId: 'p-own', run: async () => { calls.push(1); return {text: 'ok', usage}; }});

test('a goal\'s model-runs ceiling stops the next model call inside the same turn, not only the next turn', async t => {
  clearCoolOff();
  const store = await rig(t, {goals: [{id: 'g1', groupId: 'home', title: 'Leads', status: 'active', ceilings: {modelRunsPerDay: 2}, metrics: []}]});
  const own = [], spare = [];
  const config = {...cli(own), fallbacks: [{...cli(spare), providerId: 'p-spare'}]};
  let thrown = null;
  await meterTurn(store, {goalId: 'g1'}, async () => {
    await complete({instructions: 'x', input: 'a', config});
    await complete({instructions: 'x', input: 'b', config});
    try { await complete({instructions: 'x', input: 'c', config}); } catch (e) { thrown = e; }
  });
  assert.equal(own.length, 2, 'the third call never reached the model');
  assert.equal(spare.length, 0, 'a spent budget is not a provider failure, so no fallback is asked');
  assert.equal(thrown?.code, 'goal-budget');
  assert.match(thrown.message, /Model runs a day/);
  assert.match(thrown.message, /Ceilings on the goal's page/);
  // Not a cool-off: outside the goal the bot's own model is asked at once.
  await complete({instructions: 'x', input: 'd', config});
  assert.equal(own.length, 3);
  const day = new Date().toISOString().slice(0, 10);
  assert.equal(store.read().goals[0].byDay[day].modelRuns, 2);
});

test('a goal\'s tokens ceiling stops the next model call once the day\'s tokens reach it', async t => {
  clearCoolOff();
  const store = await rig(t, {goals: [{id: 'g1', groupId: 'home', title: 'Leads', status: 'active', ceilings: {tokensPerDay: 1000}, metrics: []}]});
  const own = [];
  const config = cli(own, {input: 600, output: 500});
  await assert.rejects(meterTurn(store, {goalId: 'g1'}, async () => {
    await complete({instructions: 'x', input: 'a', config});
    await complete({instructions: 'x', input: 'b', config});
  }), err => err.code === 'goal-budget' && /Tokens a day/.test(err.message));
  assert.equal(own.length, 1);
});
