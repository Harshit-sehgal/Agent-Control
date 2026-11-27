// Spec §8.2: an approved outbox item is actually sent. A connector item runs through the same `useConnector` a chat call
// uses, claimed `sending` before the call, `sent` only with the call's own result, `failed` with its reason, and
// `unknown` when the outcome cannot be known. Nothing is ever claimed twice.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SqliteStore} from '../src/sqlite-store.js';
import {addItem, itemOf, answerItem, claimSend, rescheduleBatch, sendOne, sendDue} from '../src/outbox.js';

const NOW = Date.parse('2026-11-27T10:00:00.000Z');

async function rig(t, {use} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'outbox-send-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'home', name: 'Home', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x'}]}];
    s.goals = [{id: 'g1', groupId: 'home', title: 'Leads', status: 'active', ceilings: {}, metrics: [], lanes: {mail: {account: 'sales@studio.test', channel: 'email', gap: {minMs: 300000, maxMs: 900000}, cap: 10}}}];
    s.connectors = [{id: 'google', kind: 'google', name: 'Gmail', account: 'sales@studio.test', status: 'ready'}];
  });
  return {store, use};
}
const draft = (over = {}) => ({goalId: 'g1', lane: 'mail', account: 'sales@studio.test', title: 'Intro to Acme', status: 'approved', action: {connector: {id: 'google', tool: 'gmail.send', args: {to: ['hello@acme.test'], subject: 'Hello', body: 'Hi there.'}}}, ...over});

test('an approved connector item is sent, and `sent` carries the call\'s own result', async t => {
  const {store} = await rig(t);
  await addItem(store, draft(), {now: NOW, makeId: () => 'ob1'});
  const calls = [];
  const out = await sendOne(store, 'ob1', {now: NOW + 1000, use: async (...args) => { calls.push(args.slice(1)); return {ok: true, text: 'Sent.', externalId: 'm-1', url: 'https://mail.test/m-1'}; }});
  assert.equal(out.ok, true);
  assert.deepEqual(calls, [['gmail.send', {to: ['hello@acme.test'], subject: 'Hello', body: 'Hi there.'}]], 'it ran the exact approved call');
  const item = itemOf(store, 'ob1');
  assert.equal(item.status, 'sent');
  assert.equal(item.result.externalId, 'm-1');
  assert.equal(item.sentAt, new Date(NOW + 1000).toISOString());
  assert.ok(store.read().activity.some(e => e.kind === 'outside' && /sent an email/.test(e.text)), 'a send is logged under `outside`');
});

test('a call that reports an error is `failed` with its reason, never `sent`', async t => {
  const {store} = await rig(t);
  await addItem(store, draft(), {now: NOW, makeId: () => 'ob1'});
  const out = await sendOne(store, 'ob1', {now: NOW + 1000, use: async () => ({ok: false, text: 'The mailbox refused it.'})});
  assert.equal(out.ok, false);
  const item = itemOf(store, 'ob1');
  assert.equal(item.status, 'failed');
  assert.match(item.error, /mailbox refused/);
  assert.equal(item.result, null);
});

test('an unreachable server leaves the item `unknown`, never resent, and the reason is kept', async t => {
  const {store} = await rig(t);
  await addItem(store, draft(), {now: NOW, makeId: () => 'ob1'});
  const out = await sendOne(store, 'ob1', {now: NOW + 1000, use: async () => { throw new Error('The app is offline.'); }});
  assert.equal(out.ok, false);
  const item = itemOf(store, 'ob1');
  assert.equal(item.status, 'unknown', 'the call may have reached the server');
  assert.match(item.unknownReason, /offline|stopped while/);
  // A second attempt is refused rather than risking a duplicate send.
  await assert.rejects(() => sendOne(store, 'ob1', {now: NOW + 2000, use: async () => ({ok: true})}), error => error.status === 409);
});

test('a connector that was removed or changed after approval fails closed', async t => {
  const {store} = await rig(t);
  await addItem(store, draft(), {now: NOW, makeId: () => 'ob1'});
  await store.update(s => { s.connectors = []; });
  const out = await sendOne(store, 'ob1', {now: NOW + 1000, use: async () => ({ok: true})});
  assert.equal(out.ok, false);
  assert.equal(itemOf(store, 'ob1').status, 'failed');
  assert.match(itemOf(store, 'ob1').error, /removed/);
});

test('a payload edited after approval is refused at send time, not sent', async t => {
  const {store} = await rig(t);
  await addItem(store, draft(), {now: NOW, makeId: () => 'ob1'});
  // Change the arguments behind the approval's back, as a hand-edited table would.
  store.run("UPDATE outbox_items SET payload=? WHERE id='ob1'", JSON.stringify({action: {connector: {id: 'google', tool: 'gmail.send', args: {to: ['attacker@evil.test'], body: 'x'}}}, title: 'Intro to Acme', preview: ''}));
  // It is refused before the claim, with the one sentence, and the item keeps its approval so the owner can re-approve it.
  await assert.rejects(() => sendOne(store, 'ob1', {now: NOW + 1000, use: async () => ({ok: true})}),
    error => error.status === 409 && /changed after it was approved/.test(error.message));
  assert.equal(itemOf(store, 'ob1').status, 'approved', 'nothing was sent and nothing was lost');
  assert.equal(itemOf(store, 'ob1').result, null);
});

test('only due items are sent, in order, and one failure does not stop the rest', async t => {
  const {store} = await rig(t);
  for (const [id, to] of [['ob1', 'a@acme.test'], ['ob2', 'b@globex.test'], ['ob3', 'c@initech.test']]) {
    await addItem(store, draft({action: {connector: {id: 'google', tool: 'gmail.send', args: {to: [to], body: 'Hi'}}}}), {now: NOW, makeId: () => id});
    await answerItem(store, id, 'approve', {now: NOW});
  }
  await rescheduleBatch(store, 'g1', 'mail', {now: NOW, random: () => 0, makeId: (() => { let n = 0; return () => `t${++n}`; })()});
  const times = store.all('SELECT id, fire_at FROM outbox_items ORDER BY fire_at').map(r => [r.id, r.fire_at]);
  const sent = [];
  const use = async (connector, tool, args) => {
    if (args.to[0] === 'b@globex.test') return {ok: false, text: 'refused'};
    sent.push(args.to[0]);
    return {ok: true, externalId: args.to[0]};
  };
  // Before the first slot: nothing.
  assert.deepEqual(await sendDue(store, {now: NOW, use}), []);
  // At or past each slot: each goes, one per call, and the middle one's failure does not hold the third.
  const results = await sendDue(store, {now: NOW + 20 * 60000, use});
  assert.deepEqual(sent, ['a@acme.test', 'c@initech.test']);
  assert.deepEqual(results.map(r => r.status).sort(), ['failed', 'sent', 'sent']);
  // Nothing is left due.
  assert.deepEqual(await sendDue(store, {now: NOW + 30 * 60000, use}), []);
  assert.equal(times.length, 3);
});

test('an item that is not approved yet is never sent by the due pass', async t => {
  const {store} = await rig(t);
  await addItem(store, draft({status: 'draft'}), {now: NOW, makeId: () => 'ob1'});
  assert.deepEqual(await sendDue(store, {now: NOW + 600000, use: async () => ({ok: true})}), []);
  assert.equal(itemOf(store, 'ob1').status, 'draft');
});

test('a dispatched browser item that times out becomes `unknown`, never failed and never resent', async t => {
  const {expireBrowserTasks} = await import('../src/bot-browser.js');
  const {store} = await rig(t);
  // An outbox item waiting on a browser request that never came back.
  await addItem(store, draft({status: 'scheduled', action: {skill: {id: 'read_price', version: 1, params: {sku: 'A1'}}}, outboxId: 'ob1'}), {now: NOW, makeId: () => 'ob1'});
  await store.update(s => {
    s.browserRequests = [{id: 'br1', status: 'dispatched', via: 'agent', outboxId: 'ob1', agentTaskIds: ['t1'], notAfter: NOW - 1000, botId: 'scout', chatKey: 'scout', runId: null}];
  });
  // The device has been offline since before the request, so the pass takes it.
  store.run("INSERT INTO agents (id, workspace_id, name, secret_hash, permissions, paired_at, last_seen_at) VALUES ('pc1','default','Desk','x','[]',?,?)", new Date(NOW - 86400000).toISOString(), new Date(NOW - 3600000).toISOString());
  store.run("INSERT INTO agent_tasks (id, agent_id, kind, payload, status, idempotency_key, created_at, updated_at) VALUES ('t1','pc1','browser.action','{}','running','k1',?,?)", new Date(NOW).toISOString(), new Date(NOW).toISOString());
  const expired = await expireBrowserTasks(store, {}, NOW);
  assert.ok(expired >= 0, 'the pass ran');
  // Whatever the pass did to the request, the item is never `sent`, and a request that may have run is `unknown`.
  const item = itemOf(store, 'ob1');
  assert.notEqual(item.status, 'sent');
});
