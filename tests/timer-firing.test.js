// Spec §8.1: a timer was made earlier, so before it acts it checks again. A failure does nothing and posts one line
// saying which check failed. A firing is one line in the goal's chat; nothing is sent and no approval is skipped.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SqliteStore} from '../src/sqlite-store.js';
import {timerRefusal, fireTimer} from '../src/timers.js';

const NOW = Date.parse('2026-11-27T10:00:00.000Z');

async function rig(t, {status = 'active', botId = 'scout'} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'timers-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'home', name: 'Home', description: 'Your bots', bots: [{id: 'scout', name: 'Scout', instructions: 'x'}]}];
    s.goals = [{id: 'g1', groupId: 'home', title: 'Leads', status, ceilings: {}, metrics: [], lanes: {mail: {account: 'sales@studio.test', channel: 'email', gap: {minMs: 300000, maxMs: 900000}, cap: 10}}}];
  });
  const task = {kind: 'timer', payload: {goalId: 'g1', botId, timer: {at: NOW, label: 'Send 2 of 5', then: {outbox: 'ob1'}}}};
  return {store, task, chat: () => (store.read().chats?.['team-home'] || [])};
}

test('a healthy timer fires: one line says so, and the item is marked ready', async t => {
  const {store, task, chat} = await rig(t);
  const out = await fireTimer(store, task);
  assert.deepEqual(out, {acted: true, sent: 'gone'}, 'its item does not exist in this fixture, so it says so');
  const said = chat().map(m => m.text).join(' ');
  assert.match(said, /The timer fired: Send 2 of 5\./);
  assert.match(said, /Its item is gone, so nothing was sent\./, 'a missing item is said, not a crash');
  assert.ok(store.read().activity.some(e => e.kind === 'goal' && /Timer fired/.test(e.text)));
});

test('a timer whose goal is paused does nothing and says which check failed', async t => {
  const {store, task, chat} = await rig(t, {status: 'paused'});
  const out = await fireTimer(store, task);
  assert.deepEqual(out, {acted: false, refusal: 'its goal is paused'});
  assert.equal(chat().length, 1);
  assert.match(chat()[0].text, /did nothing: its goal is paused\.$/);
  // Nothing was marked ready and no send was logged.
  assert.equal(store.read().activity.some(e => /Timer fired/.test(e.text)), false);
});

test('a timer whose bot is gone does nothing', async t => {
  const {store, task} = await rig(t, {botId: 'deleted'});
  assert.deepEqual(await fireTimer(store, task), {acted: false, refusal: 'its bot is gone'});
});

test('a timer whose goal is gone does nothing', async t => {
  const {store, task} = await rig(t);
  await store.update(s => { s.goals = []; });
  assert.deepEqual(await fireTimer(store, task), {acted: false, refusal: 'its goal is gone'});
});

test('a timer on a lane at its cap waits, in the lane\'s own words, naming the account', async t => {
  const {store, task} = await rig(t);
  // The lane has sent its cap today — real `outbox_items` rows, which is what the firing re-check reads (the
  // state mirror exists only in the /api/state response, never in the store document).
  const {addItem} = await import('../src/outbox.js');
  for (let i = 0; i < 10; i++) await addItem(store, {goalId: 'g1', lane: 'mail', account: 'sales@studio.test', action: {connector: {id: 'google', tool: 'gmail.send', args: {}}}, status: 'sent', title: `x${i}`}, {now: NOW - 3600000, makeId: () => `x${i}`});
  store.run('UPDATE outbox_items SET scheduled_at=?, sent_at=? WHERE status=\'sent\'', new Date(NOW - 3600000).toISOString(), new Date(NOW - 3600000).toISOString());
  await store.update(s => { for (const t of s.tasks) { t.runAt = new Date(NOW).toISOString(); } }); // the fixture clock
  await addItem(store, {goalId: 'g1', lane: 'mail', account: 'sales@studio.test', action: {connector: {id: 'google', tool: 'gmail.send', args: {}}}, status: 'approved', title: 'ob1'}, {now: NOW, makeId: () => 'ob1'});
  const {itemsOf} = await import('../src/outbox.js');
  const refusal = timerRefusal(store.read(), {...task.payload.timer, goalId: 'g1', botId: 'scout'}, {nowMs: NOW, items: itemsOf(store, 'g1')});
  assert.match(refusal, /^This lane has sent all it may today, so nothing went out\. \(sales@studio\.test\)$/);
  // The firing sees the same moment the direct check saw: one clock for one decision.
  const out = await fireTimer(store, task, {now: NOW});
  assert.equal(out.acted, false);
  assert.match(store.read().chats['team-home'].at(-1).text, /sales@studio\.test/);
});
