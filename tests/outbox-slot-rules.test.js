// An outbox item is read by the owner's rules as they are at its slot, not only as they were when it was drafted.
// I1: an item the goal's "Send without asking" ceiling approved goes back to drafts, with one line, when the owner has
// since set Don't allow or Ask each time, turned the ceiling off, or applied Careful; an item the owner approved still
// stops at a Don't allow. M1: an auto-approve that cannot happen leaves the draft, never a 409 over a written row.
// M2: a timer held for the goal's Bots ceiling or a gone goal leaves its item approved, never `scheduled` with no
// timer. M4: a lane the goal does not have is refused. M5: a browser account named in the Accounts ceiling by its name
// covers its items.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SqliteStore} from '../src/sqlite-store.js';
import {addItem, sendOne, itemOf, answerItem, armLane} from '../src/outbox.js';
import {fireTimer} from '../src/timers.js';
import {setGrant} from '../shared/asks.js';
import {connectorAction} from '../shared/connectors.js';
import {coordinationState} from '../src/coordination.js';
import {applyPreset} from '../shared/presets.js';

const NOW = Date.parse('2026-11-27T10:00:00.000Z');
const ACC = '0b6f1c2e-4d5a-4b8c-9e1f-2a3b4c5d6e7f';

async function rig(t, {lead = 'scout', ceilings = {sendWithoutAsking: true}} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'slot-rules-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'team', name: 'Team', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x', type: 'custom'}]}];
    s.goals = [{id: 'g1', groupId: 'team', title: 'Leads', status: 'active', ...(lead ? {leadBotId: lead} : {}), ceilings, metrics: [], lanes: {mail: {gap: {minMs: 60000, maxMs: 60000}, cap: 10}}}];
    s.connectors = [{id: 'google', kind: 'mcp', name: 'Gmail', status: 'ready', account: 'me@x.test', tools: [{name: 'send_email'}]}];
    s.services = [{service: 'supplier-a', domains: ['supplier-a.example'], accounts: ['CRM'], skills: [{service: 'supplier-a', action: 'reply', version: 1, status: 'trusted',
      steps: [{go: 'https://supplier-a.example/thread/{sku}'}, {type: 'the reply box', with: 'body'}, {click: 'Send reply'}], check: 'the thread shows {sku}'}]}];
    coordinationState(s);
  });
  return store;
}
const mail = {goalId: 'g1', lane: 'mail', action: {connector: {id: 'google', tool: 'send_email', args: {to: ['a@b.test']}}}, title: 'Hello'};
const sendAction = store => connectorAction(store.read().connectors[0], true, 'send_email');
const lines = store => (store.read().chats?.['team-team'] || []).map(m => m.text);
const timerOf = (store, item) => store.read().tasks.find(t => t.id === item.timerId);

test('M2: a timer held by a Bots ceiling of 0 leaves its item approved, with no timer left', async t => {
  const store = await rig(t);
  const item = await addItem(store, mail, {now: NOW});
  await store.update(s => { s.goals[0].ceilings = {...s.goals[0].ceilings, bots: 0}; return true; });
  const out = await fireTimer(store, timerOf(store, item), {now: NOW + 60000});
  assert.equal(out.acted, false);
  const held = itemOf(store, item.id);
  assert.equal(held.status, 'approved', 'never `scheduled` with no timer');
  assert.equal(held.timerId, null);
  assert.ok(!store.read().tasks.some(t => t.kind === 'timer' && ['queued', 'paused'].includes(t.status)), 'no timer is left to fire again');
});

test('M2: a timer whose goal is gone leaves its item approved', async t => {
  const store = await rig(t);
  const item = await addItem(store, mail, {now: NOW});
  const task = timerOf(store, item);
  await store.update(s => { s.goals = []; return true; });
  const out = await fireTimer(store, task, {now: NOW + 60000});
  assert.equal(out.refusal, 'its goal is gone');
  assert.equal(itemOf(store, item.id).status, 'approved');
});

test('M4: a lane the goal does not have is refused in plain words', async t => {
  const store = await rig(t);
  await assert.rejects(addItem(store, {...mail, lane: 'mail2'}, {now: NOW}), e => e.status === 400 && /no lane called "mail2"/.test(e.message));
  assert.equal(store.all('SELECT id FROM outbox_items').length, 0, 'nothing was written');
});

test('M5: a browser account named in the Accounts ceiling by its name covers its skill items', async t => {
  const store = await rig(t, {ceilings: {accounts: ['CRM']}});
  await store.update(s => {
    s.browserAccounts = [{id: ACC, name: 'CRM', site: 'supplier-a.example', deviceId: 'pc1', storage: 'cookies'}];
    s.groups[0].bots[0].settings = {browserAccount: ACC};
    return true;
  });
  const item = await addItem(store, {goalId: 'g1', lane: 'mail', action: {skill: {id: 'reply', version: 1, params: {sku: 'AB-12', body: 'Hi.'}}}, title: 'Reply'}, {now: NOW});
  await answerItem(store, item.id, 'approve', {now: NOW, by: 'owner'});
  const pages = [];
  const out = await sendOne(store, item.id, {now: NOW + 1000, dispatch: async (s, id) => { pages.push(id); return {}; }});
  assert.equal(out.status, 'sending', out.reason);
  assert.equal(pages.length, 1);
});

test('armLane still schedules the approved items (sanity for the rig)', async t => {
  const store = await rig(t, {ceilings: {}});
  const item = await addItem(store, mail, {now: NOW});
  await answerItem(store, item.id, 'approve', {now: NOW, by: 'owner'});
  const armed = await armLane(store, 'g1', 'mail', {now: NOW});
  assert.equal(armed.length, 1);
});
