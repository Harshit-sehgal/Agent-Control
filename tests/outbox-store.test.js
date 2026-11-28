// Spec §8.2, §8.3, §9.4: outbox items live in their own table, claimed before a call, `sending` at start-up becomes
// `unknown` and is never resent, a restore sends `scheduled` back to `approved`, and the pacer chains a batch from the
// lane's last scheduled item.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SqliteStore, SCHEMA_DB_VERSION} from '../src/sqlite-store.js';
import {
  addItem, itemsOf, itemOf, answerItem, claimSend, settleSent, settleUnknown, settleRestoredItems, startOutbox,
  payloadHash, rescheduleBatch, pendingTimers,
} from '../src/outbox.js';
import {batchCard, laneSettings, nextSlot} from '../shared/outbox.js';

const NOW = Date.parse('2026-11-27T10:00:00.000Z');
const goal = () => ({id: 'g1', groupId: 'home', title: 'Leads', status: 'active', ceilings: {}, metrics: [], lanes: {
  mail: {account: 'sales@studio.test', channel: 'email', gap: {minMs: 300000, maxMs: 900000}, cap: 10},
}});

async function rig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'outbox-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'home', name: 'Home', description: 'Your bots', bots: []}];
    s.goals = [goal()];
  });
  return store;
}
const draft = (over = {}) => ({goalId: 'g1', lane: 'mail', account: 'sales@studio.test', action: {connector: {id: 'google', tool: 'gmail.send', args: {to: 'a@b.test', body: 'Hi'}}}, title: 'Intro to Acme', ...over});

test('schema v17 adds the outbox table, and an item is stored and read back', async t => {
  const store = await rig(t);
  assert.equal(SCHEMA_DB_VERSION, 17);
  const item = await addItem(store, draft(), {now: NOW, makeId: () => 'ob1'});
  assert.equal(item.id, 'ob1');
  assert.equal(item.status, 'draft');
  assert.equal(typeof item.payloadHash, 'string');
  assert.deepEqual(itemsOf(store, 'g1').map(i => i.id), ['ob1']);
  assert.equal(itemOf(store, 'ob1').title, 'Intro to Acme');
  // Its rows are not in the state document.
  assert.equal(store.read().outboxItems, undefined);
});

test('the payload hash covers the account, the call and every parameter, so an edit changes it', async t => {
  const base = draft();
  const a = payloadHash(base);
  assert.equal(payloadHash({...base}), a, 'the same payload hashes the same');
  assert.notEqual(payloadHash({...base, account: 'other@studio.test'}), a, 'another account is another payload');
  assert.notEqual(payloadHash({...base, action: {connector: {id: 'google', tool: 'gmail.send', args: {to: 'c@d.test', body: 'Hi'}}}}), a, 'a changed argument is another payload');
  assert.notEqual(payloadHash({...base, lane: 'x'}), a, 'so is another lane');
  // Key order inside the arguments does not change the hash.
  assert.equal(payloadHash({...base, action: {connector: {id: 'google', tool: 'gmail.send', args: {body: 'Hi', to: 'a@b.test'}}}}), a);
});

test('an answer drives the status chain, and an edit goes back to draft so it is approved again', async t => {
  const store = await rig(t);
  await addItem(store, draft(), {now: NOW, makeId: () => 'ob1'});
  assert.equal((await answerItem(store, 'ob1', 'approve', {now: NOW})).status, 'approved');
  assert.equal((await answerItem(store, 'ob1', 'edit', {now: NOW})).status, 'draft', 'an edit needs approval again');
  await assert.rejects(() => answerItem(store, 'nope', 'approve'), error => error.status === 404);
});

test('a send is claimed in its own update before the call, and "sent" needs the call\'s own result', async t => {
  const store = await rig(t);
  await addItem(store, draft({status: 'approved'}), {now: NOW, makeId: () => 'ob1'});
  const claimed = await claimSend(store, 'ob1', {now: NOW});
  assert.equal(claimed.status, 'sending');
  assert.equal(claimed.sentAt, null, 'nothing claims a send yet');
  // A second claim is refused: one item, one send.
  await assert.rejects(() => claimSend(store, 'ob1', {now: NOW}), error => error.status === 409);
  const sent = await settleSent(store, 'ob1', {url: 'https://mail.test/x', externalId: 'm1'}, {now: NOW});
  assert.equal(sent.status, 'sent');
  assert.equal(sent.sentAt, new Date(NOW).toISOString());
  assert.deepEqual(sent.result, {url: 'https://mail.test/x', externalId: 'm1'});
  assert.equal((await itemsOf(store, 'g1')).length, 1);
});

test('a start-up settles a sending item as unknown, never resends it, and says so once', async t => {
  const store = await rig(t);
  await addItem(store, draft({status: 'approved'}), {now: NOW, makeId: () => 'ob1'});
  await claimSend(store, 'ob1', {now: NOW});
  const settled = await settleUnknown(store, 'ob1', {now: NOW + 1000});
  assert.equal(settled.status, 'unknown');
  assert.match(settled.unknownReason, /stopped while/);
  // The start-up pass finds nothing left to change, and never sends it.
  assert.deepEqual(await startOutbox(store, {now: NOW + 2000}), []);
  assert.equal(itemOf(store, 'ob1').status, 'unknown');
}, 20000);

test('a restore sends scheduled back to approved with no timer, and leaves a draft a draft', async t => {
  const store = await rig(t);
  await addItem(store, draft({status: 'scheduled', fireAt: NOW + 600000}), {now: NOW, makeId: () => 'a'});
  await addItem(store, draft({status: 'draft'}), {now: NOW, makeId: () => 'b'});
  await addItem(store, draft({status: 'sending'}), {now: NOW, makeId: () => 'c'});
  const changed = await settleRestoredItems(store, {now: NOW});
  assert.deepEqual(changed.map(i => i.id).sort(), ['a', 'c']);
  assert.equal(itemOf(store, 'a').status, 'approved');
  assert.equal(itemOf(store, 'a').fireAt, null);
  assert.equal(itemOf(store, 'b').status, 'draft');
  assert.equal(itemOf(store, 'c').status, 'unknown');
});

test('a batch of three is chained 5 to 15 minutes apart from the lane, each gap its own draw', async t => {
  const store = await rig(t);
  for (const id of ['ob1', 'ob2', 'ob3']) await addItem(store, draft({status: 'approved'}), {now: NOW, makeId: () => id});
  const draws = [0, 1, 0.5];
  let i = 0;
  const scheduled = await rescheduleBatch(store, 'g1', 'mail', {now: NOW, random: () => draws[Math.min(i++, draws.length - 1)]});
  assert.equal(scheduled.length, 3);
  const lane = laneSettings(goal(), 'mail');
  const times = scheduled.map(i => i.fireAt);
  assert.equal(times[0], new Date(NOW + lane.gap.minMs).toISOString());
  assert.equal(times[1], new Date(NOW + lane.gap.minMs + lane.gap.maxMs).toISOString());
  for (let k = 1; k < times.length; k++) {
    const gap = Date.parse(times[k]) - Date.parse(times[k - 1]);
    assert.ok(gap >= lane.gap.minMs && gap <= lane.gap.maxMs, `gap ${gap} inside the window`);
  }
  for (const item of scheduled) assert.equal(item.status, 'scheduled');
  // A card names the account and holds all three for one tap.
  const card = batchCard(goal(), itemsOf(store, 'g1'));
  assert.equal(card.title, '3 drafts for sales@studio.test');
  assert.equal(card.items.length, 3);
});

test('the pacer never goes backwards after downtime, and a timer is made for each scheduled item', async t => {
  const store = await rig(t);
  await addItem(store, draft({status: 'approved'}), {now: NOW, makeId: () => 'ob1'});
  // Downtime: the batch is approved ten hours after it was made.
  const late = NOW + 10 * 3600000;
  const [item] = await rescheduleBatch(store, 'g1', 'mail', {now: late, random: () => 0});
  assert.equal(item.fireAt, new Date(late + 300000).toISOString(), 'from now, not from the past');
  const timers = await pendingTimers(store, 'g1');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].payload.timer.then.outbox, 'ob1');
});
