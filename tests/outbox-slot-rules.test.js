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

test('I1: a ceiling-approved item goes back to drafts at its slot after the owner sets Don\'t allow', async t => {
  const store = await rig(t);
  const item = await addItem(store, mail, {now: NOW});
  assert.equal(item.status, 'scheduled');
  assert.equal(item.approval.mode, 'ceiling');
  await store.update(s => { setGrant(s, 'scout', sendAction(store), 'me@x.test', 'deny'); return true; });
  const calls = [];
  const out = await sendOne(store, item.id, {now: NOW + 60000, need: 'scheduled', use: async (...a) => { calls.push(a); return {ok: true}; }});
  assert.equal(calls.length, 0, 'nothing was sent');
  assert.equal(out.ok, false);
  const back = itemOf(store, item.id);
  assert.equal(back.status, 'draft');
  assert.equal(back.approval, null);
  assert.equal(back.timerId, null);
  assert.equal(timerOf(store, item).status, 'cancelled', 'its timer is gone');
  const said = lines(store).filter(l => /drafts/.test(l));
  assert.equal(said.length, 1, 'one line in the goal\'s chat says it went back to drafts');
  assert.match(said[0], /Hello/);
});

test('I1: Ask each time set afterwards also sends it back to drafts', async t => {
  const store = await rig(t);
  const item = await addItem(store, mail, {now: NOW});
  await store.update(s => { setGrant(s, 'scout', sendAction(store), 'me@x.test', 'ask'); return true; });
  const calls = [];
  await sendOne(store, item.id, {now: NOW + 60000, need: 'scheduled', use: async (...a) => { calls.push(a); return {ok: true}; }});
  assert.equal(calls.length, 0);
  assert.equal(itemOf(store, item.id).status, 'draft');
});

test('I1: the timer refuses before it fires when the goal\'s Send without asking was turned off, with one line', async t => {
  const store = await rig(t);
  const item = await addItem(store, mail, {now: NOW});
  await store.update(s => { s.goals[0].ceilings = {...s.goals[0].ceilings, sendWithoutAsking: false}; return true; });
  const before = lines(store).length;
  const out = await fireTimer(store, timerOf(store, item), {now: NOW + 60000});
  assert.equal(out.acted, false);
  assert.equal(itemOf(store, item.id).status, 'draft');
  const added = lines(store).slice(before);
  assert.equal(added.length, 1, 'one line, and no "The timer fired"');
  assert.match(added[0], /did nothing/);
  assert.match(added[0], /drafts/);
});

test('I1: the Careful preset sends a ceiling-approved item back to drafts at its slot', async t => {
  const store = await rig(t);
  const item = await addItem(store, mail, {now: NOW});
  await store.update(s => { applyPreset(s, 'careful', NOW); return true; });
  const calls = [];
  await sendOne(store, item.id, {now: NOW + 60000, need: 'scheduled', use: async (...a) => { calls.push(a); return {ok: true}; }});
  assert.equal(calls.length, 0);
  assert.equal(itemOf(store, item.id).status, 'draft');
});

test('I1: a ceiling-approved skill item opens no page after a Don\'t allow', async t => {
  const store = await rig(t);
  await store.update(s => { s.goals[0].ceilings.sendWithoutAsking = true; return true; });
  const item = await addItem(store, {goalId: 'g1', lane: 'mail', action: {skill: {id: 'reply', version: 1, params: {sku: 'AB-12', body: 'Hi.'}}}, title: 'Reply'}, {now: NOW});
  assert.equal(item.status, 'scheduled', 'the ceiling approved it');
  await store.update(s => { setGrant(s, 'scout', 'send', 'https://supplier-a.example', 'deny'); return true; });
  const pages = [];
  await sendOne(store, item.id, {now: NOW + 60000, need: 'scheduled', dispatch: async (...a) => { pages.push(a); return {}; }});
  assert.equal(pages.length, 0, 'no page was opened');
  assert.equal(itemOf(store, item.id).status, 'draft');
  assert.equal((store.read().browserRequests || []).length, 0);
});

test('I1: an item the owner approved still stops at a Don\'t allow, and still goes under Ask each time', async t => {
  const store = await rig(t, {ceilings: {}});
  const denied = await addItem(store, mail, {now: NOW});
  await answerItem(store, denied.id, 'approve', {now: NOW, by: 'owner'});
  const asked = await addItem(store, {...mail, title: 'Two'}, {now: NOW});
  await answerItem(store, asked.id, 'approve', {now: NOW, by: 'owner'});
  await store.update(s => { setGrant(s, 'scout', sendAction(store), 'me@x.test', 'ask'); return true; });
  const calls = [];
  const use = async (...a) => { calls.push(a); return {ok: true, id: 'm1'}; };
  assert.equal((await sendOne(store, asked.id, {now: NOW + 1000, use})).status, 'sent', 'the owner\'s own yes answered the ask');
  await store.update(s => { setGrant(s, 'scout', sendAction(store), 'me@x.test', 'deny'); return true; });
  await sendOne(store, denied.id, {now: NOW + 2000, use});
  assert.equal(calls.length, 1, 'the denied one was not sent');
  assert.equal(itemOf(store, denied.id).status, 'draft');
});

test('M1: a skill item in a goal with no lead stays a draft instead of a 409 over a written row', async t => {
  const store = await rig(t, {lead: null});
  const item = await addItem(store, {goalId: 'g1', lane: 'mail', action: {skill: {id: 'reply', version: 1, params: {sku: 'AB-12', body: 'Hi.'}}}, title: 'Reply'}, {now: NOW});
  assert.equal(item.status, 'draft');
  assert.equal(itemOf(store, item.id).status, 'draft');
});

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
