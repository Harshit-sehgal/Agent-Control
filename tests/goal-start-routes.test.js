// Start a goal over the real routes, the way `startGoal` in shared/ui-actions.js calls them (audit 2026-11-30, UI
// findings 2 and 3): a new group of its own, the goal on it, then Check and Apply; and a refused Apply taken back by
// removing the group, which takes the goal with it, so nothing is left half-made.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {createApp} from '../src/app.js';
import {SqliteStore} from '../src/sqlite-store.js';
import {freeRoleKeys} from '../shared/blueprints.js';

async function rig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'goal-start-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'home', name: 'Home', description: 'Your bots', bots: [{id: 'atlas', name: 'Atlas', instructions: 'lead', settings: {lead: true}}]}];
  });
  const app = createApp({store, auth: {session: cookie => (cookie === 'owner' ? {email: 'owner@x.test', role: 'owner', workspaceId: 'default'} : null)}, workspaces: {get: () => store, holding: () => store}, push: {}, version: 't'});
  const send = async (method, url, body) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const req = Object.assign(Readable.from(text ? [Buffer.from(text)] : []), {method, url, headers: {host: 'localhost:3999', origin: 'http://localhost:3999', cookie: 'agent_session=owner'}, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, writeHead(status) { this.status = status; return this; }, end(b) { this.body = b; }};
    await app.handler(req, res);
    return {status: res.status, body: res.body ? JSON.parse(res.body) : null};
  };
  send.store = store;
  return {store, send};
}

/** The same steps `startGoal` takes, as the owner. */
async function start(send, sentence) {
  const drafted = (await send('POST', '/api/goals/intake', {sentence})).body;
  const ids = send.store.readonly().groups.flatMap(g => g.bots.map(b => b.id));
  const out = {...drafted, blueprint: freeRoleKeys(drafted.blueprint, ids)};
  const group = await send('POST', '/api/groups', {name: out.restated.slice(0, 80)});
  assert.equal(group.status, 201);
  const made = await send('POST', '/api/goals', {groupId: group.body.id, title: out.restated, brief: out.restated, ceilings: out.ceilings});
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const goalId = made.body.goal.id;
  const check = await send('POST', `/api/goals/${goalId}/blueprint/check`, {blueprint: out.blueprint});
  return {out, groupId: group.body.id, goalId, check, apply: check.body.ok ? await send('POST', `/api/goals/${goalId}/apply`, {blueprint: out.blueprint, hash: check.body.hash}) : null};
}

test('a started goal gets a group of its own with its team in it, and Home keeps only its own bots', async t => {
  const {store, send} = await rig(t);
  const first = await start(send, 'find 20 qualified leads a week on crm.example.com');
  assert.equal(first.apply.status, 200, JSON.stringify(first.apply.body));
  const s = store.readonly();
  assert.equal(s.goals.length, 1);
  assert.notEqual(s.goals[0].groupId, 'home');
  assert.deepEqual(s.groups.find(g => g.id === 'home').bots.map(b => b.id), ['atlas']);
  assert.deepEqual(s.groups.find(g => g.id === first.groupId).bots.map(b => b.name).sort(), ['lead', 'worker']);
});

test('a refused Apply is taken back: the owner removes the group, and the goal goes with it', async t => {
  const {store, send} = await rig(t);
  const group = await send('POST', '/api/groups', {name: 'A goal that will not apply'});
  const made = await send('POST', '/api/goals', {groupId: group.body.id, title: 'Broken'});
  const refused = await send('POST', `/api/goals/${made.body.goal.id}/apply`, {blueprint: {roles: 'not a list'}});
  assert.equal(refused.status, 400);
  const removed = await send('DELETE', `/api/groups/${group.body.id}`);
  assert.equal(removed.status, 200, 'the owner passes the admin gate on removing a group');
  const s = store.readonly();
  assert.equal(s.groups.some(g => g.id === group.body.id), false);
  assert.equal((s.goals || []).length, 0, 'no goal is left pointing at a group that is gone');
});

// A second goal from the same pattern makes roles with the same keys; each created bot must still get an id of its own,
// so the second goal's bots never share ids (or grants) with the first's.
test('two goals started from the same pattern make bots with distinct ids', async t => {
  const {store, send} = await rig(t);
  const first = await start(send, 'find 20 qualified leads a week on crm.example.com');
  const second = await start(send, 'find 10 partners a week on partners.example.com');
  // The second goal is really made: its Check and Apply pass, so its team exists beside the first's.
  for (const made of [first, second]) {
    assert.equal(made.check.body.ok, true, JSON.stringify(made.check.body.problems));
    assert.equal(made.apply?.status, 200, JSON.stringify(made.apply?.body));
  }
  const s = store.readonly();
  assert.equal(s.goals.length, 2);
  for (const made of [first, second]) assert.equal(s.groups.find(g => g.id === made.groupId).bots.length, 2, 'each goal has its own team');
  const ids = s.groups.flatMap(g => g.bots.map(b => b.id));
  assert.equal(new Set(ids).size, ids.length, `duplicate bot ids: ${ids}`);
});

test('a renamed role key is renamed where its manager and the playbook steps name it, and a free key is left alone', () => {
  const bp = {roles: [{key: 'lead', job: 'L'}, {key: 'worker', job: 'W', reportsTo: 'lead'}, {key: 'fresh', job: 'F', reportsTo: 'worker'}],
    playbooks: [{key: 'p', on: {daily: '08:00'}, steps: [{role: 'worker', say: 'go'}, {role: 'fresh'}]}]};
  const out = freeRoleKeys(bp, ['lead', 'worker', 'worker-2']);
  assert.deepEqual(out.roles.map(r => [r.key, r.reportsTo || null]), [['lead-2', null], ['worker-3', 'lead-2'], ['fresh', 'worker-3']]);
  assert.deepEqual(out.playbooks[0].steps.map(s => s.role), ['worker-3', 'fresh']);
  assert.equal(freeRoleKeys(bp, ['someone-else']), bp, 'nothing taken, nothing changed');
});
