// Spec §9.1–§9.4 over HTTP: a goal's record, its records and notes, its ceilings (the owner's, never past a backstop),
// moving a bot, and deleting a goal's data. Roles are watched: reading records is a member's, the rest the owner's.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {createApp} from '../src/app.js';
import {SqliteStore} from '../src/sqlite-store.js';
import {RECORDS_FULL} from '../shared/records-rules.js';
import {MAX_GOALS, MAX_GOAL_BOTS, CEILING_BACKSTOP_WORDS, MOVE_REFUSALS} from '../shared/goals.js';

const blueprint = {collections: {leads: {key: 'site', fields: {site: 'text', company: 'text', score: 'number'}}}};

async function rig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'goals-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [
      {id: 'home', name: 'Home', description: 'Your bots', bots: [{id: 'atlas', name: 'Atlas', instructions: 'lead'}]},
      {id: 'team2', name: 'Team two', description: 'Other', bots: []},
    ];
    s.goals = [{id: 'g1', groupId: 'home', title: 'Leads', brief: 'Find leads.', status: 'active', ceilings: {}, blueprint, metrics: [], createdAt: '2026-11-27T00:00:00.000Z', updatedAt: '2026-11-27T00:00:00.000Z'}];
  });
  const roles = {owner: 'owner', member: 'member', viewer: 'viewer'};
  const app = createApp({store, auth: {session: cookie => (roles[cookie] ? {email: `${cookie}@x.test`, role: roles[cookie], workspaceId: 'default'} : null)}, workspaces: {get: () => store, holding: () => store}, push: {}, version: 't'});
  const send = async (method, url, {cookie = 'owner', body} = {}) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const req = Object.assign(Readable.from(text ? [Buffer.from(text)] : []), {method, url, headers: {host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', cookie: `agent_session=${cookie}`}, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, writeHead(status) { this.status = status; return this; }, end(b) { this.body = b; }};
    await app.handler(req, res);
    return {status: res.status, body: res.body ? JSON.parse(res.body) : null};
  };
  return {store, send};
}

test('a goal reads with its counts and its bots, and creating one needs the owner', async t => {
  const {store, send} = await rig(t);
  const list = await send('GET', '/api/goals', {cookie: 'member'});
  assert.equal(list.status, 200);
  assert.equal(list.body.goals.length, 1);
  assert.equal(list.body.goals[0].title, 'Leads');
  assert.deepEqual(list.body.goals[0].bots, [{id: 'atlas', name: 'Atlas'}]);
  assert.equal(list.body.goals[0].counts.records, 0);
  assert.equal(list.body.goals[0].standupKey, 'goal:g1:standup');
  // A member may read; only the owner creates.
  assert.equal((await send('POST', '/api/goals', {cookie: 'member', body: {groupId: 'team2', title: 'Second'}})).status, 403);
  const made = await send('POST', '/api/goals', {body: {groupId: 'team2', title: 'Second goal', brief: 'Do it.'}});
  assert.equal(made.status, 200);
  assert.equal(made.body.goal.groupId, 'team2');
  assert.equal(made.body.goal.status, 'active');
  assert.equal(store.read().goals.length, 2);
  // One goal per group, and a group that does not exist.
  assert.equal((await send('POST', '/api/goals', {body: {groupId: 'team2', title: 'Again'}})).status, 409);
  assert.equal((await send('POST', '/api/goals', {body: {groupId: 'nope', title: 'Nope'}})).status, 404);
});

test('records and notes are written and read by a member, with the key upserting', async t => {
  const {send} = await rig(t);
  const one = await send('POST', '/api/goals/g1/records/leads', {cookie: 'member', body: {data: {site: 'acme.test', company: 'Acme', score: 4}}});
  assert.equal(one.status, 200);
  assert.equal(one.body.created, true);
  const two = await send('POST', '/api/goals/g1/records/leads', {cookie: 'member', body: {data: {site: 'acme.test', company: 'Acme Ltd', score: 9}}});
  assert.equal(two.body.created, false, 'the same key updates the row');
  const read = await send('GET', '/api/goals/g1/records/leads', {cookie: 'member'});
  assert.equal(read.status, 200);
  assert.equal(read.body.rows.length, 1);
  assert.equal(read.body.rows[0].company, 'Acme Ltd');
  assert.deepEqual(read.body.shape.fields, blueprint.collections.leads.fields);
  assert.equal(read.body.stats.numbers.score.sum, 9);
  // Notes go through their own route.
  await send('POST', '/api/goals/g1/notes', {cookie: 'member', body: {text: 'Called Acme.'}});
  const notes = await send('GET', '/api/goals/g1/notes', {cookie: 'member'});
  assert.deepEqual(notes.body.rows.map(n => n.text), ['Called Acme.']);
  // Writing records needs a member, not a viewer.
  assert.equal((await send('POST', '/api/goals/g1/records/leads', {cookie: 'viewer', body: {data: {site: 'x'}}})).status, 403);
  // The query string filters and sorts: a filter that silently did nothing would pass every other assertion here.
  await send('POST', '/api/goals/g1/records/leads', {cookie: 'member', body: {data: {site: 'globex.test', company: 'Globex', score: 2}}});
  const filtered = await send('GET', '/api/goals/g1/records/leads?filter=%7B%22company%22%3A%22Globex%22%7D', {cookie: 'member'});
  assert.deepEqual(filtered.body.rows.map(r => r.site), ['globex.test']);
  const sorted = await send('GET', '/api/goals/g1/records/leads?by=score&dir=desc&limit=1', {cookie: 'member'});
  assert.deepEqual(sorted.body.rows.map(r => r.score), [9]);
  assert.equal((await send('POST', '/api/goals/nope/records/leads', {body: {data: {}}})).status, 404);
});

test('a ceiling is the owner\'s, never past a backstop, and the change is logged', async t => {
  const {store, send} = await rig(t);
  assert.equal((await send('POST', '/api/goals/g1/ceilings', {cookie: 'member', body: {modelRunsPerDay: 200}})).status, 403);
  const refused = await send('POST', '/api/goals/g1/ceilings', {body: {bots: MAX_GOAL_BOTS + 1}});
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, CEILING_BACKSTOP_WORDS.bots);
  const ok = await send('POST', '/api/goals/g1/ceilings', {body: {modelRunsPerDay: 200, sendWithoutAsking: false}});
  assert.equal(ok.status, 200);
  assert.equal(ok.body.goal.ceilings.modelRunsPerDay, 200);
  assert.deepEqual(ok.body.changed, [{name: 'modelRunsPerDay', from: 100, to: 200}]);
  assert.ok(store.read().activity.some(e => e.kind === 'goal' && /Ceilings changed/.test(e.text)));
});

test('moving a bot is the owner\'s and is logged; a bot already in another goal is refused', async t => {
  const {store, send} = await rig(t);
  // A bot in a plain group (no goal) can be moved into a goal.
  await store.update(s => { s.groups.find(g => g.id === 'team2').bots.push({id: 'clerk', name: 'Clerk', instructions: 'x', settings: {}}); });
  const moved = await send('POST', '/api/goals/g1/move-bot', {body: {botId: 'clerk'}});
  assert.equal(moved.status, 200, moved.body?.error);
  assert.equal(moved.body.goal.bots.length, 2);
  assert.equal(moved.body.goal.bots.some(b => b.id === 'clerk'), true);
  assert.ok(store.read().activity.some(e => /Bot moved into/.test(e.text)));
  assert.equal(store.read().groups.find(g => g.id === 'team2').bots.length, 0, 'it left the plain group');

  // A bot already in another goal's group is refused, with the one sentence, until the owner moves it out.
  await store.update(s => {
    s.goals.push({id: 'g3', groupId: 'third', title: 'Third', status: 'active', ceilings: {}, metrics: []});
    s.groups.push({id: 'third', name: 'Third', description: '', bots: [{id: 'other-clerk', name: 'Other clerk', instructions: 'x', settings: {}}]});
  });
  const refused = await send('POST', '/api/goals/g1/move-bot', {body: {botId: 'other-clerk'}});
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, MOVE_REFUSALS.taken);
  // A bot nowhere is refused too.
  assert.equal((await send('POST', '/api/goals/g1/move-bot', {body: {botId: 'nobody'}})).body.error, MOVE_REFUSALS.gone);
});

test('deleting a goal\'s data is the owner\'s and leaves another goal alone', async t => {
  const {store, send} = await rig(t);
  await store.update(s => { s.goals.push({id: 'g2', groupId: 'team2', title: 'Other', status: 'active', ceilings: {}, metrics: []}); });
  await send('POST', '/api/goals/g1/records/leads', {body: {data: {site: 'a.test'}}});
  await send('POST', '/api/goals/g2/records/leads', {body: {data: {site: 'b.test'}}});
  assert.equal((await send('DELETE', '/api/goals/g1/data', {cookie: 'member'})).status, 403);
  const gone = await send('DELETE', '/api/goals/g1/data');
  assert.equal(gone.body.removed, 1);
  assert.equal((await send('GET', '/api/goals/g1/records/leads')).body.rows.length, 0);
  assert.equal((await send('GET', '/api/goals/g2/records/leads')).body.rows.length, 1);
});

test('a workspace keeps at most 20 goals', async t => {
  const {store, send} = await rig(t);
  await store.update(s => {
    for (let i = 0; i < MAX_GOALS - 1; i++) { s.groups.push({id: `gx${i}`, name: `G${i}`, description: '', bots: []}); s.goals.push({id: `gx${i}`, groupId: `gx${i}`, title: `G${i}`, status: 'active', ceilings: {}, metrics: []}); }
  });
  assert.equal(store.read().goals.length, MAX_GOALS);
  await store.update(s => { s.groups.push({id: 'extra', name: 'Extra', description: '', bots: []}); });
  const refused = await send('POST', '/api/goals', {body: {groupId: 'extra', title: 'One too many'}});
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /at most 20 goals/);
});

test('the Pause lane route is the owner\'s, and a paused lane is what `laneHold` reads', async t => {
  const {store, send} = await rig(t);
  await store.update(s => { s.goals[0].lanes = {mail: {account: 'sales@studio.test', channel: 'email', gap: {minMs: 300000, maxMs: 900000}, cap: 10}}; });
  const {laneSettings, laneHold} = await import('../shared/outbox.js');
  assert.equal(laneHold(laneSettings(store.read().goals[0], 'mail'), [], {now: Date.now()}), null, 'a running lane takes work');
  // A member may not pause it.
  assert.equal((await send('POST', '/api/goals/g1/lanes/mail/pause', {cookie: 'member', body: {paused: true}})).status, 403);
  const paused = await send('POST', '/api/goals/g1/lanes/mail/pause', {body: {paused: true}});
  assert.equal(paused.status, 200, paused.body?.error);
  assert.equal(paused.body.lane.paused, true);
  // The same function the sender and the timer read now holds the lane, with the one sentence.
  const held = laneHold(laneSettings(store.read().goals[0], 'mail'), [], {now: Date.now()});
  assert.equal(held, 'paused');
  assert.ok(store.read().activity.some(e => /Lane paused: mail/.test(e.text)));
  // And starting it again lets it go.
  assert.equal((await send('POST', '/api/goals/g1/lanes/mail/pause', {body: {paused: false}})).body.lane.paused, false);
  assert.equal(laneHold(laneSettings(store.read().goals[0], 'mail'), [], {now: Date.now()}), null);
  // A lane the goal does not have is a 404.
  assert.equal((await send('POST', '/api/goals/g1/lanes/nope/pause', {body: {paused: true}})).status, 404);
});

test('raising the Bots ceiling from 0 arms the items a held timer left approved', async t => {
  const {store, send} = await rig(t);
  const {addItem, itemOf} = await import('../src/outbox.js');
  assert.equal((await send('POST', '/api/goals/g1/ceilings', {body: {bots: 0}})).status, 200);
  const item = await addItem(store, {goalId: 'g1', lane: 'mail', status: 'approved', title: 'Hello', action: {connector: {id: 'google', tool: 'send_email', args: {to: ['a@b.test']}}}});
  assert.equal(itemOf(store, item.id).status, 'approved');
  assert.equal((await send('POST', '/api/goals/g1/ceilings', {body: {bots: 2}})).status, 200);
  assert.equal(itemOf(store, item.id).status, 'scheduled', 'the lane is armed again');
});
