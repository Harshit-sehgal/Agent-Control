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

/* ---------- timersPerBot counts outbox timers against the drafting bot ---------- */

test('an outbox timer is counted against the bot that drafted its item, and "Timers a bot" holds the rest', async t => {
  const {addItem, armLane} = await import('../src/outbox.js');
  const store = await rig(t, {
    groups: [{id: 'home', name: 'Home', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x'}, {id: 'lead', name: 'Lead', instructions: 'x'}]}],
    goals: [{id: 'g1', groupId: 'home', title: 'Leads', status: 'active', leadBotId: 'lead', ceilings: {timersPerBot: 2, actionsPerLanePerDay: 50}, metrics: [], lanes: {mail: {account: 'a@x.test', gap: {minMs: 60000, maxMs: 60000}, cap: 50}}}],
  });
  await store.update(s => { s.connectors = [{id: 'google', kind: 'google', name: 'Gmail', status: 'ready'}]; });
  // Scout already has one timer waiting from elsewhere: it counts.
  const {enqueueTask} = await import('../shared/tasks.js');
  const other = await store.update(s => enqueueTask(s, {kind: 'timer', title: 'Elsewhere', payload: {goalId: 'g1', botId: 'scout', timer: {at: Date.now() + 3600000, label: 'x', then: {outbox: 'elsewhere'}}}}).task.id);
  const body = n => ({goalId: 'g1', lane: 'mail', account: 'a@x.test', botId: 'scout', status: 'approved', title: `Hi ${n}`, action: {connector: {id: 'google', tool: 'gmail.send', args: {to: ['b@x.test']}}}});
  for (const n of [1, 2, 3]) await addItem(store, body(n));
  const out = await armLane(store, 'g1', 'mail', {random: () => 0});
  assert.equal(out.length, 1, 'only one more timer fits under Scout\'s two');
  assert.equal(out.held, 'timers-bot');
  const timers = store.read().tasks.filter(x => x.kind === 'timer' && x.id !== other);
  assert.deepEqual(timers.map(x => x.payload.botId), ['scout'], 'the timer names the drafting bot');
  // An item with no drafting bot of its own is counted against the bot that would act, the goal's lead, and Scout's
  // full count does not hold it back.
  await addItem(store, {...body(4), botId: undefined});
  const more = await armLane(store, 'g1', 'mail', {random: () => 0});
  assert.deepEqual(more.map(i => i.title), ['Hi 4']);
  assert.ok(store.read().tasks.some(x => x.kind === 'timer' && x.payload.botId === 'lead'));
  const {draftingBot} = await import('../src/outbox.js');
  const s = store.read();
  assert.equal(draftingBot(s, s.goals[0], {}), 'lead');
  assert.equal(draftingBot(s, s.goals[0], {botId: 'scout'}), 'scout');
  assert.equal(draftingBot(s, s.goals[0], {botId: 'gone'}), 'lead', 'a bot that left the team no longer counts');
  // A bot outside the goal's team is never stamped as the drafter.
  await assert.rejects(addItem(store, {...body(5), botId: 'stranger'}), /not on this goal's team/);
});

/* ---------- a removed group takes its goal's rows and tasks with it ---------- */

async function appRig(t) {
  const {Readable} = await import('node:stream');
  const {createApp} = await import('../src/app.js');
  const store = await rig(t, {
    groups: [{id: 'home', name: 'Home', description: '', bots: [{id: 'atlas', name: 'Atlas', instructions: 'x', settings: {lead: true}}]}, {id: 'team1', name: 'Team', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x'}]}],
    goals: [
      {id: 'g1', groupId: 'team1', title: 'Leads', status: 'active', leadBotId: 'scout', ceilings: {}, metrics: [], lanes: {mail: {account: 'a@x.test', gap: {minMs: 60000, maxMs: 60000}, cap: 10}}},
      {id: 'g2', groupId: 'home', title: 'Other', status: 'active', ceilings: {}, metrics: []},
    ],
  });
  await store.update(s => { s.connectors = [{id: 'google', kind: 'google', name: 'Gmail', status: 'ready'}]; });
  const app = createApp({store, auth: {session: cookie => (cookie === 'owner' ? {email: 'owner@x.test', role: 'owner', workspaceId: 'default'} : null)}, workspaces: {get: () => store, holding: () => store}, push: {}, version: 't'});
  const send = async (method, url, body) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const req = Object.assign(Readable.from(text ? [Buffer.from(text)] : []), {method, url, headers: {host: 'localhost:3999', origin: 'http://localhost:3999', cookie: 'agent_session=owner'}, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, writeHead(status) { this.status = status; return this; }, end(b) { this.body = b; }};
    await app.handler(req, res);
    return {status: res.status, body: res.body ? JSON.parse(res.body) : null};
  };
  return {store, send};
}

test('removing a goal\'s group removes its records, outbox items and versions, and cancels its timers and playbooks', async t => {
  const {store, send} = await appRig(t);
  const {addRecord, addNote} = await import('../src/records.js');
  const {addItem, armLane} = await import('../src/outbox.js');
  const {keepVersion} = await import('../src/goal-versions.js');
  const {enqueueTask} = await import('../shared/tasks.js');
  for (const goalId of ['g1', 'g2']) {
    addRecord(store, goalId, 'leads', {name: 'Acme'});
    addNote(store, goalId, 'a line');
    keepVersion(store, goalId, {version: 1, blueprint: {roles: []}});
    await addItem(store, {goalId, lane: 'mail', account: 'a@x.test', status: 'approved', title: 'Hi', action: {connector: {id: 'google', tool: 'gmail.send', args: {to: ['b@x.test']}}}});
  }
  await armLane(store, 'g1', 'mail', {random: () => 0});
  await store.update(s => {
    enqueueTask(s, {kind: 'playbook', title: 'Daily', payload: {goalId: 'g1', playbook: 'scout'}});
    enqueueTask(s, {kind: 'playbook', title: 'Daily', payload: {goalId: 'g2', playbook: 'scout'}});
  });
  const count = (table, goalId) => store.get(`SELECT COUNT(*) AS n FROM ${table} WHERE goal_id=?`, goalId).n;
  assert.ok(count('records', 'g1') > 0 && count('outbox_items', 'g1') > 0 && count('goal_versions', 'g1') > 0);
  const removed = await send('DELETE', '/api/groups/team1');
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  for (const table of ['records', 'outbox_items', 'goal_versions']) {
    assert.equal(count(table, 'g1'), 0, `${table} of the removed goal is gone`);
    assert.ok(count(table, 'g2') > 0, `${table} of the other goal stays`);
  }
  const open = store.read().tasks.filter(x => ['timer', 'playbook'].includes(x.kind) && ['queued', 'paused'].includes(x.status));
  assert.deepEqual(open.map(x => x.payload.goalId), ['g2'], 'only the other goal\'s playbook still waits');
  assert.deepEqual(store.read().goals.map(g => g.id), ['g2']);
});

test('the demo removes a goal\'s outbox items and cancels its timers and playbooks with its group', async () => {
  const {removeGroup} = await import('../shared/workflow.js');
  const state = {
    groups: [{id: 'home', name: 'Home', bots: []}, {id: 'team1', name: 'Team', bots: []}],
    activity: [], events: [],
    goals: [{id: 'g1', groupId: 'team1'}, {id: 'g2', groupId: 'home'}],
    outboxItems: [{id: 'o1', goalId: 'g1'}, {id: 'o2', goalId: 'g2'}],
    tasks: [
      {id: 't1', kind: 'timer', status: 'queued', payload: {goalId: 'g1'}},
      {id: 't2', kind: 'playbook', status: 'paused', payload: {goalId: 'g1'}},
      {id: 't3', kind: 'timer', status: 'queued', payload: {goalId: 'g2'}},
    ],
  };
  const out = removeGroup(state, 'team1');
  assert.deepEqual(out.goalIds, ['g1'], 'the caller is told which goals went, so the server can drop their rows');
  assert.deepEqual(state.outboxItems.map(i => i.id), ['o2']);
  assert.deepEqual(state.tasks.map(x => [x.id, x.status]), [['t1', 'cancelled'], ['t2', 'cancelled'], ['t3', 'queued']]);
});
