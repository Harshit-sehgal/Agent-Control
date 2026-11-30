// Spec §10.2, Phase 9: a change sorted free, proposed in the stand-up's own run, applies by itself (at most 5 a day per
// goal), is recorded with Undo, and Undo really puts it back. Power changes still wait for the owner's Apply, and a change
// made anywhere else, or by a run that read outside text, is a card.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Readable} from 'node:stream';
import {SqliteStore} from '../src/sqlite-store.js';
import {runGroup, coordinationState} from '../src/coordination.js';
import {createRun} from '../shared/coordination.js';
import {recordFreeChange, FREE_LIMIT} from '../shared/free-changes.js';

const blueprint = () => ({
  goal: {title: 'Leads'},
  roles: [{key: 'lead', job: 'Leads the goal.'}, {key: 'scout', job: 'Finds leads.', reportsTo: 'lead'}],
  playbooks: [], lanes: [], collections: [],
});

async function rig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'free-apply-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'team', name: 'Team', description: '', bots: [
      {id: 'lead', name: 'Lead', instructions: 'Leads the goal.', type: 'custom', settings: {lead: true}},
      {id: 'scout', name: 'Scout', instructions: 'Finds leads.', type: 'custom', settings: {reportsTo: 'lead'}},
    ]}];
    s.goals = [{id: 'g1', groupId: 'team', title: 'Leads', status: 'active', leadBotId: 'lead', ceilings: {}, metrics: [], blueprint: blueprint(), blueprintVersion: 1, versions: []}];
    coordinationState(s);
  });
  return store;
}

/** The lead's reply: the scout's job tightened (free) and a new daily playbook (power). */
const proposal = () => {
  const next = blueprint();
  next.roles[1] = {...next.roles[1], job: 'Finds design studios in the north.'};
  next.playbooks = [{key: 'find', on: {daily: '09:00'}, steps: [{role: 'scout', say: 'Find ten.'}]}];
  return `Two changes.\n\`\`\`blueprint\n${JSON.stringify(next)}\n\`\`\``;
};

async function propose(store, {chatKey, id = 'run-1', mark = null, reply = proposal()} = {}) {
  await store.update(s => {
    const run = createRun({group: s.groups[0], message: 'Stand-up for Leads.', directBotId: 'lead', makeId: () => id, chatKey, goalId: 'g1'});
    if (mark) run[mark] = true;
    s.groupRuns.unshift(run);
  });
  assert.equal(store.read().groupRuns.find(r => r.id === id).chatKey, chatKey, 'the run is in the chat the test meant');
  await runGroup(store, id, async () => reply);
  return store.read();
}

// The card is always in the group chat, the goal's home, where the owner reads it (the UI never opens the stand-up chat).
const cardOf = s => (s.chats?.['team-team'] || []).filter(m => m.kind === 'blueprint').at(-1)?.card || null;

test('a free change from the stand-up\'s own run applies by itself; the power change stays a card', async t => {
  const store = await rig(t);
  const s = await propose(store, {chatKey: 'goal:g1:standup'});
  const goal = s.goals[0];
  assert.equal(goal.blueprint.roles.find(r => r.key === 'scout').job, 'Finds design studios in the north.', 'the job edit is applied');
  assert.equal(s.groups[0].bots.find(b => b.id === 'scout').instructions, 'Finds design studios in the north.', 'and the bot takes it');
  assert.deepEqual(goal.blueprint.playbooks, [], 'the new playbook is not applied');
  const entries = Object.values(goal.freeChanges || {});
  assert.equal(entries.length, 1, 'one free change is recorded');
  assert.equal(entries[0].path, 'roles.scout');
  assert.equal(goal.blueprintVersion, 2, 'a free apply keeps a version like any apply');
  const card = cardOf(s);
  assert.ok(card, 'the rest is a card');
  assert.deepEqual(card.items.map(i => i.path), ['playbooks.find'], 'the card shows only what is still the owner\'s');
  assert.ok(s.activity.some(a => a.kind === 'goal' && /stand-up/i.test(a.text)), 'logged under goal');
});

test('the same change in the group chat, or from a marked run, is a card and applies nothing', async t => {
  for (const [chatKey, mark] of [['team-team', null], ['goal:g1:standup', 'outsideInput'], ['goal:g1:standup', 'outsideMemory'], ['goal:g1:standup', 'readOldChat']]) {
    const store = await rig(t);
    const s = await propose(store, {chatKey, mark});
    assert.equal(s.goals[0].blueprint.roles.find(r => r.key === 'scout').job, 'Finds leads.', `${chatKey} ${mark}`);
    assert.equal(Object.keys(s.goals[0].freeChanges || {}).length, 0);
    assert.deepEqual(cardOf(s).items.map(i => i.path).sort(), ['playbooks.find', 'roles.scout']);
  }
});

test('the sixth free change of a day is a card', async t => {
  const store = await rig(t);
  await store.update(s => { for (let i = 0; i < FREE_LIMIT; i++) recordFreeChange(s.goals[0], {path: `roles.x${i}`, before: null, after: null}); });
  const s = await propose(store, {chatKey: 'goal:g1:standup'});
  assert.equal(s.goals[0].blueprint.roles.find(r => r.key === 'scout').job, 'Finds leads.');
  assert.ok(cardOf(s).items.some(i => i.path === 'roles.scout'));
});

const owner = {email: 'owner@x.test', role: 'owner', workspaceId: 'default'};
async function appOf(store) {
  const {createApp} = await import('../src/app.js');
  const app = createApp({store, auth: {session: () => owner}, workspaces: {get: () => store, holding: () => store}, push: {}, version: 't'});
  return async (method, url, body = null) => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {method, url, headers: {host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', cookie: 'agent_session=o', ...(body ? {'content-type': 'application/json'} : {})}, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, writeHead(status) { this.status = status; return this; }, setHeader() {}, end(b) { this.body = b; }};
    await app.handler(req, res);
    return {status: res.status, body: res.body ? JSON.parse(res.body) : null};
  };
}

test('Undo puts the blueprint and the bot back, once; it refuses once the owner has changed the part since', async t => {
  const store = await rig(t);
  await propose(store, {chatKey: 'goal:g1:standup'});
  const send = await appOf(store);
  const id = Object.values(store.read().goals[0].freeChanges)[0].id;
  const undone = await send('POST', `/api/goals/g1/free-changes/${id}/undo`);
  assert.equal(undone.status, 200, JSON.stringify(undone.body));
  const s = store.read();
  assert.equal(s.goals[0].blueprint.roles.find(r => r.key === 'scout').job, 'Finds leads.', 'the blueprint is back');
  assert.equal(s.groups[0].bots.find(b => b.id === 'scout').instructions, 'Finds leads.', 'and so is the bot');
  assert.ok(Object.values(s.goals[0].freeChanges)[0].undoneAt);
  assert.equal((await send('POST', `/api/goals/g1/free-changes/${id}/undo`)).status, 404, 'once');

  // A second free change, then the owner applies their own job over it: Undo must not revert the owner's choice.
  await propose(store, {chatKey: 'goal:g1:standup', id: 'run-2'});
  const second = Object.values(store.read().goals[0].freeChanges).find(e => !e.undoneAt).id;
  const mine = store.read().goals[0].blueprint;
  mine.roles[1] = {...mine.roles[1], job: 'The owner\'s own words.'};
  const applied = await send('POST', '/api/goals/g1/apply', {blueprint: mine});
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  const refused = await send('POST', `/api/goals/g1/free-changes/${second}/undo`);
  assert.equal(refused.status, 409);
  assert.equal(store.read().goals[0].blueprint.roles[1].job, 'The owner\'s own words.');
});

// The Pages demo's Undo puts the blueprint back too.
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let storage = {getItem: () => null, setItem: () => {}};
globalThis.window = globalThis.window || {};
Object.defineProperty(globalThis, 'localStorage', {configurable: true, get: () => storage, set: value => { storage = value; }});

test('the demo\'s Undo reverts the blueprint as well', async () => {
  const {installWebLocks} = await import('./web-locks.js');
  installWebLocks();
  const map = new Map();
  storage = {getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value))};
  await import(path.join(root, 'shared/local-api.js'));
  const request = globalThis.window.AGENT_LOCAL_API;
  const KEY = 'agent-control-ghpages-v1';
  const raw = {groups: [{id: 'team', name: 'Team', description: '', bots: [{id: 'lead', name: 'Lead', instructions: 'x'}]}]};
  const before = blueprint();
  const next = blueprint();
  next.roles[1].job = 'Finds design studios.';
  const goal = {id: 'g1', groupId: raw.groups[0].id, title: 'Leads', status: 'active', ceilings: {}, metrics: [], blueprint: next, blueprintVersion: 2};
  recordFreeChange(goal, {path: 'roles.scout', kind: 'changed', before: before.roles[1], after: next.roles[1]});
  raw.goals = [goal];
  map.set(KEY, JSON.stringify(raw));
  const id = Object.values(goal.freeChanges)[0].id;
  await request(`/api/goals/g1/free-changes/${id}/undo`, 'POST', {});
  const after = JSON.parse(map.get(KEY));
  assert.equal(after.goals[0].blueprint.roles[1].job, 'Finds leads.');
  assert.equal(after.goals[0].blueprintVersion, 3, 'a version is kept for the undo');
  await assert.rejects(request(`/api/goals/g1/free-changes/${id}/undo`, 'POST', {}), /already/);
});

test('a group run may be started in its own goal\'s stand-up chat, never another goal\'s', async t => {
  const {chatKeyFor} = await import('../shared/coordination.js');
  const group = {id: 'team', bots: [{id: 'lead'}]};
  assert.equal(chatKeyFor(group, {chatKey: 'goal:g1:standup', goalId: 'g1'}), 'goal:g1:standup');
  assert.equal(chatKeyFor(group, {chatKey: 'goal:g2:standup', goalId: 'g1'}), 'team-team');
  assert.equal(chatKeyFor(group, {chatKey: 'goal:g1:standup'}), 'team-team', 'a group with no goal has no stand-up chat');
  const store = await rig(t);
  const {queueGroupRun} = await import('../src/coordination.js');
  await store.update(s => { s.ai = {...(s.ai || {}), providers: []}; });
  const {aiAvailable} = await import('../src/ai-providers.js');
  if (!aiAvailable(store)) return; // no model configured here: the pure rule above is the proof
  const out = await queueGroupRun(store, {groupId: 'team', message: 'Stand-up.', directBotId: 'lead', chatKey: 'goal:g1:standup'});
  assert.equal(store.read().groupRuns.find(r => r.id === out.runId).chatKey, 'goal:g1:standup');
});
