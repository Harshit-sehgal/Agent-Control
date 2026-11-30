// The last open goal items of the 30 Nov 2026 audit: a blueprint role's account and connections reach its bot on Apply,
// `move-bot` reads the goal's own bot ceiling, and an archived goal's runs still carry the goal.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {SqliteStore} from '../src/sqlite-store.js';
import {coordinationState} from '../src/coordination.js';

const owner = {email: 'owner@x.test', role: 'owner', workspaceId: 'default'};

async function rig(t, {goal = {}, groups = null} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'goal-wave3-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = groups || [{id: 'team', name: 'Team', description: '', bots: [{id: 'lead', name: 'Lead', instructions: 'Leads.', type: 'custom'}]}];
    s.goals = [{id: 'g1', groupId: 'team', title: 'Leads', status: 'active', leadBotId: 'lead', ceilings: {}, metrics: [], blueprint: {roles: [{key: 'lead', job: 'Leads.'}], playbooks: [], lanes: [], collections: []}, blueprintVersion: 1, ...goal}];
    s.browserAccounts = [{id: 'acct1', name: 'Studio', site: 'studio.example', deviceId: 'd1', storage: 'cookies'}, {id: 'acct2', name: 'Other', site: 'studio.example', deviceId: 'd1', storage: 'cookies'}];
    s.connectors = [{id: 'gmail', kind: 'mcp', name: 'Gmail', status: 'ready'}, {id: 'slack', kind: 'mcp', name: 'Slack', status: 'ready'}];
    coordinationState(s);
  });
  const {createApp} = await import('../src/app.js');
  const app = createApp({store, auth: {session: () => owner}, workspaces: {get: () => store, holding: () => store}, push: {}, version: 't'});
  const send = async (method, url, body = null) => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {method, url, headers: {host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', cookie: 'agent_session=o', ...(body ? {'content-type': 'application/json'} : {})}, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, writeHead(status) { this.status = status; return this; }, setHeader() {}, end(b) { this.body = b; }};
    await app.handler(req, res);
    return {status: res.status, body: res.body ? JSON.parse(res.body) : null};
  };
  return {store, send};
}

const withWriter = (writer) => ({roles: [{key: 'lead', job: 'Leads.'}, {key: 'writer', job: 'Writes the mail.', reportsTo: 'lead', ...writer}], playbooks: [], lanes: [], collections: []});

test('a role\'s browser account and connections from a blueprint reach the bot it becomes, by id', async t => {
  const {store, send} = await rig(t);
  const out = await send('POST', '/api/goals/g1/apply', {blueprint: withWriter({browserAccount: 'Studio', connections: ['Gmail']})});
  assert.equal(out.status, 200, JSON.stringify(out.body));
  const writer = store.read().groups[0].bots.find(b => b.id === 'writer');
  assert.equal(writer.settings.browserAccount, 'acct1', 'the account name resolves to its id');
  assert.deepEqual(writer.settings.connections, ['gmail'], 'and so does the connection');

  // The owner then picks another account on the Edit page. A later job edit does not put the blueprint's back.
  await store.update(s => { s.groups[0].bots.find(b => b.id === 'writer').settings.browserAccount = 'acct2'; });
  const edited = await send('POST', '/api/goals/g1/apply', {blueprint: withWriter({job: 'Writes short mail.', browserAccount: 'Studio', connections: ['Gmail']})});
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(store.read().groups[0].bots.find(b => b.id === 'writer').settings.browserAccount, 'acct2');
  // A blueprint that changes the role's account does change it.
  const moved = await send('POST', '/api/goals/g1/apply', {blueprint: withWriter({job: 'Writes short mail.', browserAccount: 'acct1', connections: ['slack']})});
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const after = store.read().groups[0].bots.find(b => b.id === 'writer').settings;
  assert.equal(after.browserAccount, 'acct1');
  assert.deepEqual(after.connections, ['slack']);
});

test('a role naming an account or a connection that does not exist is refused, and nothing is applied', async t => {
  const {store, send} = await rig(t);
  assert.equal((await send('POST', '/api/goals/g1/apply', {blueprint: withWriter({browserAccount: 'Nobody'})})).status, 400);
  assert.equal((await send('POST', '/api/goals/g1/apply', {blueprint: withWriter({connections: ['Nothing']})})).status, 400);
  assert.equal(store.read().groups[0].bots.some(b => b.id === 'writer'), false);
});

test('move-bot and adding a bot both read the goal\'s own bot ceiling, not only the hard cap', async t => {
  const groups = [
    {id: 'team', name: 'Team', description: '', bots: [{id: 'lead', name: 'Lead', instructions: 'Leads.', type: 'custom'}]},
    {id: 'home', name: 'Home', description: '', bots: [{id: 'spare', name: 'Spare', instructions: 'x', type: 'custom'}]},
  ];
  const {store, send} = await rig(t, {groups, goal: {ceilings: {bots: 1}}});
  const moved = await send('POST', '/api/goals/g1/move-bot', {botId: 'spare'});
  assert.equal(moved.status, 409);
  assert.match(moved.body.error, /1 bot/);
  assert.equal(store.read().groups.find(g => g.id === 'team').bots.length, 1);
  const added = await send('POST', '/api/groups/team/bots', {name: 'Extra', instructions: 'More.'});
  assert.equal(added.status, 409);
  // With room under the ceiling both work.
  await store.update(s => { s.goals[0].ceilings = {bots: 3}; });
  assert.equal((await send('POST', '/api/goals/g1/move-bot', {botId: 'spare'})).status, 200);
  assert.equal((await send('POST', '/api/groups/team/bots', {name: 'Extra', instructions: 'More.'})).status, 201);
});

test('an archived goal\'s runs still carry the goal, so its budget counts and its ceilings keep binding', async t => {
  const {store} = await rig(t, {goal: {status: 'archived'}});
  await store.update(s => { s.ai = {providers: [{id: 'p'}], defaultProviderId: 'p'}; s.handsOff = true; });
  const {queueGroupRun} = await import('../src/coordination.js');
  const queued = await queueGroupRun(store, {groupId: 'team', message: 'Send the follow-up.', directBotId: 'lead', chatKey: 'team-team'});
  const run = store.read().groupRuns.find(r => r.id === queued.runId);
  assert.equal(run.goalId, 'g1', 'the run is counted under its goal');
  // Hands-off is on and the goal's Send without asking is off: the goal still decides, so a send asks.
  const {verdict} = await import('../shared/asks.js');
  const s = store.read();
  assert.equal(verdict(s, s.groups[0].bots[0], 'send', 'mail.example', {goalId: run.goalId}).verdict, 'ask');
});

test('applyBlueprintIn refuses a missing account before any bot moves, and keeps no half-applied team', async t => {
  const {applyBlueprintIn, checkBlueprint} = await import('../src/goal-apply.js');
  const {store} = await rig(t);
  const before = JSON.stringify(store.read().groups);
  const next = withWriter({browserAccount: 'Nowhere'});
  await assert.rejects(store.update(s => {
    const goal = s.goals.find(g => g.id === 'g1');
    // The document itself may still pass the shape check; the account is read against the live workspace.
    const checked = checkBlueprint(s, goal, next);
    applyBlueprintIn(s, store, 'g1', next, checked.ok ? {ops: checked.ops} : {});
  }), /does not exist|not valid|Nowhere/);
  assert.equal(JSON.stringify(store.read().groups), before);
  assert.equal(store.read().goals[0].blueprintVersion, 1);
});
