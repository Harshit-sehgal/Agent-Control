// The goal machinery's audit findings (2026-11-30), each as the behaviour the spec asks for: the lane cap and quiet
// hours place slots instead of stranding items, a timer is the item's own, an apply projects lanes and playbooks, the
// ceilings are enforced where they apply, and approving an item schedules it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SqliteStore} from '../src/sqlite-store.js';
import {addItem, itemOf, answerItem, armLane, armGoal, ceilingListRefusal} from '../src/outbox.js';
import {fireTimer, timerRefusal} from '../src/timers.js';
import {goalBudgetRefusal, meterTurn} from '../src/usage.js';
import {standupSchedule, setStandup, standupGoalOf} from '../src/standup.js';
import {enqueueTask} from '../shared/tasks.js';
import {laneSettings, batchCard} from '../shared/outbox.js';
import {validateBlueprint, botOps, blueprintDiff, sortDiff, emptyBlueprint, runtimeParts} from '../shared/blueprints.js';
import {collectionShape} from '../shared/records-rules.js';
import {resolveGo} from '../shared/services.js';

const NOW = Date.parse('2026-11-27T10:00:00.000Z');
const HOUR = 3600000, DAY = 24 * HOUR;
const pinned = () => 0;

async function rig(t, {lane = {}, ceilings = {}, goals = null} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'goal-audit-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [
      {id: 'home', name: 'Home', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x'}]},
      {id: 'other', name: 'Other', description: '', bots: [{id: 'atlas', name: 'Atlas', instructions: 'x'}]},
    ];
    s.goals = goals || [{id: 'g1', groupId: 'home', title: 'Leads', status: 'active', ceilings, metrics: [], lanes: {mail: {account: 'a@x.test', gap: {minMs: 300000, maxMs: 900000}, cap: 10, ...lane}}}];
    s.connectors = [{id: 'google', kind: 'google', name: 'Gmail', status: 'ready'}];
  });
  return store;
}
const draft = (over = {}) => ({goalId: 'g1', lane: 'mail', account: 'a@x.test', title: 'Hi', action: {connector: {id: 'google', tool: 'gmail.send', args: {to: ['b@x.test']}}}, ...over});
async function approved(store, ids, over = {}) {
  for (const id of ids) {
    await addItem(store, draft(over), {now: NOW, makeId: () => id});
    await answerItem(store, id, 'approve', {now: NOW});
  }
}
const liveTimers = store => store.read().tasks.filter(t => t.kind === 'timer' && ['queued', 'paused'].includes(t.status));
const timerOf = (store, id) => liveTimers(store).find(t => t.payload.timer.then.outbox === id);

/* ---------- #3: the cap, quiet hours and a pause never strand an item ---------- */

test('#3 a lane armed with exactly its cap: no item counts itself against the cap at its slot', async t => {
  const store = await rig(t, {lane: {cap: 2}});
  await approved(store, ['ob1', 'ob2']);
  assert.equal((await armLane(store, 'g1', 'mail', {now: NOW, random: pinned})).length, 2);
  for (const id of ['ob1', 'ob2']) {
    const task = timerOf(store, id);
    const nowMs = Date.parse(task.runAt);
    const {itemsOf} = await import('../src/outbox.js');
    assert.equal(timerRefusal(store.read(), {...task.payload.timer, goalId: 'g1'}, {nowMs, items: itemsOf(store, 'g1')}), null, `${id} goes at its slot`);
  }
});

test('#3 a batch bigger than the cap spreads over the next day instead of refusing at its slot', async t => {
  const store = await rig(t, {lane: {cap: 2}});
  await approved(store, ['ob1', 'ob2', 'ob3']);
  const out = await armLane(store, 'g1', 'mail', {now: NOW, random: pinned});
  assert.equal(out.length, 3);
  const [a, , c] = out.map(i => Date.parse(i.fireAt));
  assert.ok(c >= a + DAY, 'the third waits until the first has left the 24-hour window');
});

test('#3 the lane\'s own quiet hours move the slot; the push notices\' QUIET_HOURS does not', async t => {
  const store = await rig(t, {lane: {quiet: {from: 9 * 60, to: 12 * 60}}});
  await approved(store, ['ob1']);
  const [item] = await armLane(store, 'g1', 'mail', {now: NOW, random: pinned});
  assert.ok(Date.parse(item.fireAt) >= Date.parse('2026-11-27T12:00:00.000Z'), 'placed after the lane\'s quiet hours');
  const before = process.env.QUIET_HOURS;
  process.env.QUIET_HOURS = '00:00-23:59';
  t.after(() => { if (before === undefined) delete process.env.QUIET_HOURS; else process.env.QUIET_HOURS = before; });
  const task = timerOf(store, 'ob1');
  const {itemsOf} = await import('../src/outbox.js');
  assert.equal(timerRefusal(store.read(), {...task.payload.timer, goalId: 'g1'}, {nowMs: Date.parse(task.runAt), items: itemsOf(store, 'g1')}), null);
});

test('#3 a timer that meets its goal paused puts the item back to approved, and resuming arms it again', async t => {
  const store = await rig(t);
  await approved(store, ['ob1']);
  await armLane(store, 'g1', 'mail', {now: NOW, random: pinned});
  await store.update(s => { s.goals[0].status = 'paused'; return true; });
  const task = timerOf(store, 'ob1');
  const fired = await fireTimer(store, task, {now: Date.parse(task.runAt)});
  assert.equal(fired.refusal, 'its goal is paused');
  assert.equal(itemOf(store, 'ob1').status, 'approved', 'never left scheduled with no timer');
  await store.update(s => { s.goals[0].status = 'active'; return true; });
  await armGoal(store, 'g1', {now: NOW + HOUR, random: pinned});
  assert.equal(itemOf(store, 'ob1').status, 'scheduled');
  assert.ok(timerOf(store, 'ob1'), 'with a live timer');
});

/* ---------- #4: an item's timer is its own ---------- */

test('#4 scheduling again after the earlier timer finished makes a new timer', async t => {
  const store = await rig(t);
  await approved(store, ['ob1']);
  await armLane(store, 'g1', 'mail', {now: NOW, random: pinned});
  await answerItem(store, 'ob1', 'edit', {now: NOW});
  assert.equal(liveTimers(store).length, 0, 'an edit cancels the item\'s timer');
  await answerItem(store, 'ob1', 'approve', {now: NOW});
  await armLane(store, 'g1', 'mail', {now: NOW, random: pinned});
  assert.equal(itemOf(store, 'ob1').status, 'scheduled');
  assert.equal(liveTimers(store).length, 1);
  assert.equal(liveTimers(store)[0].id, itemOf(store, 'ob1').timerId);
});

test('#4 a timer drawn for a slot the item no longer holds does nothing', async t => {
  const store = await rig(t);
  await approved(store, ['ob1']);
  await armLane(store, 'g1', 'mail', {now: NOW, random: pinned});
  const old = timerOf(store, 'ob1');
  await answerItem(store, 'ob1', 'edit', {now: NOW});
  await answerItem(store, 'ob1', 'approve', {now: NOW});
  await armLane(store, 'g1', 'mail', {now: NOW + HOUR, random: pinned});
  assert.notEqual(itemOf(store, 'ob1').timerId, old.id);
  const fired = await fireTimer(store, old, {now: Date.parse(old.runAt)});
  assert.equal(fired.acted, false);
  assert.equal(fired.stale, true);
  assert.equal(itemOf(store, 'ob1').status, 'scheduled', 'the item still waits for its own timer');
});

/* ---------- #5: a role key never takes another group's bot id ---------- */

test('#5 a blueprint role whose key is a bot id outside the goal is refused', () => {
  const workspace = {groups: [{id: 'home', bots: [{id: 'scout', name: 'Scout'}]}, {id: 'other', bots: [{id: 'atlas', name: 'Atlas'}]}]};
  const out = botOps({roles: [{key: 'scout', job: 'scout'}, {key: 'atlas', job: 'Buy things'}]}, {group: workspace.groups[0], limits: {bots: 6}, workspace});
  assert.equal(out.ok, false);
  assert.match(out.problems[0], /atlas/);
  assert.deepEqual(out.ops, []);
});

/* ---------- #6: an apply projects what the runtime reads ---------- */

test('#6 a blueprint\'s lanes and playbooks become the runtime shape, keeping a pause', () => {
  const blueprint = {lanes: [{key: 'mail', account: 'a@x.test', dailyCap: 2, gap: {min: '1m', max: '2m'}, quiet: '19:00-08:30'}], playbooks: [{key: 'daily', trigger: {kind: 'daily', at: '09:00'}, steps: [{op: 'note', text: 'x'}]}]};
  const parts = runtimeParts(blueprint, {lanes: {mail: {paused: true}}, playbooks: [{key: 'daily', failStreak: 2}]});
  const lane = laneSettings({lanes: parts.lanes}, 'mail');
  assert.equal(lane.cap, 2);
  assert.deepEqual(lane.gap, {minMs: 60000, maxMs: 120000});
  assert.deepEqual(lane.quiet, {from: 19 * 60, to: 8 * 60 + 30});
  assert.equal(lane.paused, true);
  assert.equal(parts.playbooks[0].key, 'daily');
  assert.equal(parts.playbooks[0].failStreak, 2);
  // A lane in the blueprint's own list shape reads the same, not the defaults.
  assert.equal(laneSettings({lanes: blueprint.lanes}, 'mail').cap, 2);
});

test('#6 a collection field written as {enum: [...]} is an enum', () => {
  const shape = collectionShape({collections: {leads: {key: 'site', fields: {site: 'text', stage: {enum: ['new', 'won']}}}}}, 'leads');
  assert.equal(shape.fields.stage, 'enum');
  assert.deepEqual(shape.enums.stage, ['new', 'won'], 'its values are the declared enum, so a group label is inside data');
});

/* ---------- #8: the card says what each item does, as whom; a skill bot is the goal's ---------- */

test('#8 the batch card names each draft\'s account and what it does, and shows drafts only', () => {
  const goal = {id: 'g1', lanes: {mail: {account: 'a@x.test'}}};
  const card = batchCard(goal, [
    {id: 'ob1', lane: 'mail', status: 'draft', title: 'Hi', account: 'a@x.test', action: {connector: {id: 'google', tool: 'gmail.send', args: {}}}, createdAt: new Date(NOW).toISOString()},
    {id: 'ob2', lane: 'mail', status: 'scheduled', title: 'Later', createdAt: new Date(NOW).toISOString()},
  ]);
  assert.deepEqual(card.items.map(i => i.id), ['ob1']);
  assert.equal(card.items[0].account, 'a@x.test');
  assert.ok(card.items[0].does, 'what it does, in words');
});

test('#8 a skill item for a bot outside the goal\'s team is refused', async t => {
  const store = await rig(t);
  await assert.rejects(addItem(store, draft({action: {skill: {id: 'message', version: 1, params: {}, botId: 'atlas'}}}), {now: NOW, makeId: () => 'ob1'}), /not on this goal's team/);
  // The goal's own bot is accepted as a draft.
  const ok = await addItem(store, draft({action: {skill: {id: 'message', version: 1, params: {}, botId: 'scout'}}}), {now: NOW, makeId: () => 'ob2'});
  assert.equal(ok.status, 'draft');
});

/* ---------- #9: a widened gap carrying a raised cap is power ---------- */

test('#9 a lane change that widens the gap and also raises the cap is not free', () => {
  const before = {...emptyBlueprint(), lanes: [{key: 'mail', gap: {min: '5m', max: '15m'}, dailyCap: 10, startAfter: 'approval'}]};
  const after = {...emptyBlueprint(), lanes: [{key: 'mail', gap: {min: '6m', max: '15m'}, dailyCap: 200, startAfter: 'now'}]};
  assert.notEqual(sortDiff(blueprintDiff(before, after))[0].sort, 'free');
  const gapOnly = {...emptyBlueprint(), lanes: [{key: 'mail', gap: {min: '6m', max: '15m'}, dailyCap: 10, startAfter: 'approval'}]};
  assert.equal(sortDiff(blueprintDiff(before, gapOnly))[0].sort, 'free', 'a wider gap alone is still free');
});

/* ---------- #10: a parameter cannot move a skill's path ---------- */

test('#10 a "." or ".." parameter is refused, so a read cannot land on an acting path', () => {
  for (const x of ['.', '..', '%2e', '%2E%2e']) {
    const out = resolveGo('https://shop.example/account/{x}/delete', {x}, {domains: ['shop.example']});
    assert.equal(out.ok, false, `${x} refused`);
  }
  assert.equal(resolveGo('https://shop.example/account/{x}/view', {x: 'abc'}, {domains: ['shop.example']}).ok, true);
});

/* ---------- #11: every ceiling is enforced where it applies ---------- */

test('#11 a goal\'s spent day stops its next model turn, naming the ceiling', async t => {
  const goal = {id: 'g1', title: 'Leads', ceilings: {modelRunsPerDay: 2}};
  assert.match(goalBudgetRefusal(goal, {modelRuns: 2, tokens: 0}), /Model runs a day/);
  assert.equal(goalBudgetRefusal(goal, {modelRuns: 1, tokens: 0}), null);
  const day = new Date().toISOString().slice(0, 10);
  const store = await rig(t, {goals: [{id: 'g1', groupId: 'home', title: 'Leads', status: 'active', ceilings: {modelRunsPerDay: 1}, metrics: [], byDay: {[day]: {modelRuns: 1, tokens: 10}}}]});
  let ran = false;
  await assert.rejects(meterTurn(store, {goalId: 'g1'}, async () => { ran = true; }), err => err.code === 'goal-budget');
  assert.equal(ran, false);
});

test('#11 a lane is clamped by its goal\'s "Actions a lane a day" and "Minimum gap" ceilings', () => {
  const lane = laneSettings({id: 'g1', ceilings: {actionsPerLanePerDay: 3, minGapMs: 20 * 60000}, lanes: {mail: {cap: 50, gap: {minMs: 60000, maxMs: 120000}}}}, 'mail');
  assert.equal(lane.cap, 3);
  assert.ok(lane.gap.minMs >= 20 * 60000);
  assert.ok(lane.gap.maxMs >= lane.gap.minMs);
});

test('#11 the accounts, connections and sites ceilings: an empty list is no limit, a filled one is the only ones', () => {
  assert.equal(ceilingListRefusal({ceilings: {}}, 'accounts', 'a@x.test'), null);
  assert.equal(ceilingListRefusal({ceilings: {accounts: ['a@x.test']}}, 'accounts', 'a@x.test'), null);
  assert.match(ceilingListRefusal({ceilings: {accounts: ['a@x.test']}}, 'accounts', 'b@x.test'), /Accounts/);
  assert.equal(ceilingListRefusal({ceilings: {sites: ['shop.example']}}, 'sites', 'www.shop.example'), null);
});

test('#11 a role\'s model must be one of the goal\'s model tiers when the owner listed them', () => {
  const bp = {roles: [{key: 'scout', job: 'x', model: 'strong'}]};
  assert.equal(validateBlueprint(bp, {ceilings: {modelTiers: ['cheap']}}).ok, false);
  assert.equal(validateBlueprint(bp, {ceilings: {modelTiers: []}}).ok, true);
});

test('#11 no more timers than "Timers a goal" allows; the rest stay approved', async t => {
  const store = await rig(t, {ceilings: {timersPerGoal: 1}});
  await approved(store, ['ob1', 'ob2']);
  const out = await armLane(store, 'g1', 'mail', {now: NOW, random: pinned});
  assert.equal(out.length, 1);
  assert.equal(out.held, 'timers');
  assert.equal(itemOf(store, 'ob2').status, 'approved');
});

/* ---------- #12: lanes are per goal ---------- */

test('#12 two goals with a lane of the same name never pace each other', async t => {
  const lanes = {mail: {account: 'a@x.test', gap: {minMs: 300000, maxMs: 300000}, cap: 10}};
  const store = await rig(t, {goals: [
    {id: 'g1', groupId: 'home', title: 'One', status: 'active', ceilings: {}, metrics: [], lanes},
    {id: 'g2', groupId: 'other', title: 'Two', status: 'active', ceilings: {}, metrics: [], lanes},
  ]});
  await approved(store, ['a1']);
  await armLane(store, 'g1', 'mail', {now: NOW, random: pinned});
  await addItem(store, draft({goalId: 'g2'}), {now: NOW, makeId: () => 'b1'});
  await answerItem(store, 'b1', 'approve', {now: NOW});
  const [b] = await armLane(store, 'g2', 'mail', {now: NOW, random: pinned});
  assert.equal(Date.parse(b.fireAt), NOW + 300000, 'g2 starts from now, not after g1\'s slot');
});

/* ---------- UI #5: the stand-up has a daily schedule the owner can move or turn off ---------- */

test('UI #5 the stand-up schedule keeps its marker, its time, and can be moved or turned off', () => {
  const s = {tasks: [], events: [], groups: [{id: 'team', bots: [{id: 'lead', name: 'Lead'}]}]};
  const goal = {id: 'g1', groupId: 'team', leadBotId: 'lead', title: 'Leads'};
  const now = Date.now();
  const {task} = enqueueTask(s, standupSchedule(goal, {now}));
  assert.equal(standupGoalOf(task), 'g1', 'it runs as the stand-up, not a plain bot turn');
  assert.ok(Date.parse(task.runAt) > now);
  const moved = setStandup(s, goal, {at: '07:30', now});
  assert.equal(new Date(moved.runAt).toISOString().slice(11, 16), '07:30');
  assert.equal(s.tasks.filter(x => standupGoalOf(x) === 'g1' && ['queued', 'paused'].includes(x.status)).length, 1, 'moved, not doubled');
  assert.equal(setStandup(s, goal, {off: true, now}), null);
  assert.equal(s.tasks.filter(x => standupGoalOf(x) === 'g1' && ['queued', 'paused'].includes(x.status)).length, 0);
});

test('UI #5 the group chat shows the stand-up\'s daily time, with its Move control', async () => {
  const {goalEntries} = await import('../shared/ui-feed.js');
  const s = {tasks: [], events: [], groups: [{id: 'team', bots: [{id: 'lead', name: 'Lead'}]}], goals: [{id: 'g1', groupId: 'team', title: 'Leads', status: 'active', leadBotId: 'lead'}], outboxItems: []};
  setStandup(s, s.goals[0], {at: '08:15', now: Date.now()});
  const line = goalEntries(s, 'team-team', Date.now()).find(e => e.kind === 'standup');
  assert.equal(line.standup.on, true);
  assert.equal(line.standup.time, '08:15');
});

/* ---------- UI #1, #5, #10 over HTTP: approve schedules, Approve all is one pass, a new goal has its stand-up, a timer moves ---------- */

async function http(t) {
  const {createApp} = await import('../src/app.js');
  const {Readable} = await import('node:stream');
  const store = await rig(t);
  const app = createApp({store, auth: {session: cookie => (cookie === 'owner' ? {email: 'owner@x.test', role: 'owner', workspaceId: 'default'} : null)}, workspaces: {get: () => store, holding: () => store}, push: {}, version: 't'});
  const send = async (method, url, body) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const req = Object.assign(Readable.from(text ? [Buffer.from(text)] : []), {method, url, headers: {host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', cookie: 'agent_session=owner'}, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, writeHead(status) { this.status = status; return this; }, end(b) { this.body = b; }};
    await app.handler(req, res);
    return {status: res.status, body: res.body ? JSON.parse(res.body) : null};
  };
  return {store, send};
}

test('UI #1 approving one draft schedules it in its lane, with a timer', async t => {
  const {store, send} = await http(t);
  await addItem(store, draft(), {makeId: () => 'ob1'});
  const out = await send('POST', '/api/goals/g1/outbox/ob1', {answer: 'approve'});
  assert.equal(out.status, 200);
  assert.equal(itemOf(store, 'ob1').status, 'scheduled');
  assert.ok(timerOf(store, 'ob1'));
});

test('UI #1 Approve all approves every draft and schedules the lane once, spaced, in one call', async t => {
  const {store, send} = await http(t);
  for (const id of ['ob1', 'ob2', 'ob3']) await addItem(store, draft(), {makeId: () => id});
  const out = await send('POST', '/api/goals/g1/outbox/approve-all', {ids: ['ob1', 'ob2', 'ob3']});
  assert.equal(out.status, 200);
  assert.equal(out.body.approved, 3);
  assert.equal(out.body.scheduled, 3);
  assert.equal(out.body.card, null, 'nothing is left to answer, so the card clears');
  const slots = ['ob1', 'ob2', 'ob3'].map(id => Date.parse(itemOf(store, id).fireAt));
  assert.ok(slots[0] < slots[1] && slots[1] < slots[2], 'each its own slot, chained');
  assert.equal(liveTimers(store).length, 3);
});

test('UI #5 a new goal gets its daily stand-up schedule, which the owner can move or turn off', async t => {
  const {store, send} = await http(t);
  const made = await send('POST', '/api/goals', {groupId: 'other', title: 'Second', brief: 'x'});
  assert.equal(made.status, 200);
  const id = made.body.goal.id;
  const standups = () => store.read().tasks.filter(x => standupGoalOf(x) === id && ['queued', 'paused'].includes(x.status));
  assert.equal(standups().length, 1);
  assert.equal((await send('POST', `/api/goals/${id}/standup/schedule`, {at: '07:30'})).status, 200);
  assert.equal(standups().length, 1);
  assert.equal(new Date(standups()[0].runAt).toISOString().slice(11, 16), '07:30');
  assert.equal((await send('POST', `/api/goals/${id}/standup/schedule`, {off: true})).body.standup.on, false);
  assert.equal(standups().length, 0);
});

test('UI #10 a timer\'s Edit moves the timer and its item\'s slot together', async t => {
  const {store, send} = await http(t);
  await addItem(store, draft(), {makeId: () => 'ob1'});
  await send('POST', '/api/goals/g1/outbox/ob1', {answer: 'approve'});
  const task = timerOf(store, 'ob1');
  const at = new Date(Date.now() + 2 * HOUR).toISOString();
  assert.equal((await send('POST', `/api/goals/g1/timers/${task.id}/at`, {at})).status, 200);
  assert.equal(timerOf(store, 'ob1').runAt, at);
  assert.equal(itemOf(store, 'ob1').fireAt, at);
  assert.equal((await send('POST', `/api/goals/g1/timers/${task.id}/at`, {at: new Date(Date.now() + 40 * DAY).toISOString()})).status, 400);
});
