// Spec §8.4: each step re-checks what a timer checks; a false condition skips with a line; a step with several inputs
// waits for all of them; `wait: false` goes on straight away; and FAIL_STREAK failures pause that playbook, not the goal.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SqliteStore} from '../src/sqlite-store.js';
import {runPlaybookStep, noteFailure} from '../src/timers.js';
import {FAIL_STREAK} from '../shared/limits.js';

const NOW = Date.parse('2026-11-27T10:00:00.000Z');

async function rig(t, {steps = [], status = 'active'} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'playbook-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'home', name: 'Home', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x'}]}];
    s.goals = [{id: 'g1', groupId: 'home', title: 'Leads', status, ceilings: {}, metrics: [], playbooks: [{key: 'find', steps}]}];
  });
  return store;
}
const task = (over = {}) => ({kind: 'playbook', payload: {goalId: 'g1', playbook: 'find', version: 1, step: 0, ...over.payload}});
const chat = store => (store.read().chats?.['team-home'] || []).map(m => m.text).join(' | ');

test('a step whose condition is false is skipped, with a line saying so', async t => {
  const store = await rig(t, {steps: [{key: 'qualify', when: 'count > 2', think: 'x'}]});
  const out = await runPlaybookStep(store, task({payload: {values: {count: 1}}}));
  assert.equal(out.skipped, true);
  assert.equal(out.next, 1);
  assert.match(chat(store), /skipped: `qualify` was not true/);
});

test('a step with several inputs waits for all of them, and the line names the one that did not come', async t => {
  const store = await rig(t, {steps: [{key: 'write', think: 'x', in: ['scout.page', 'count.total']}]});
  const out = await runPlaybookStep(store, task({payload: {values: {'scout.page': 'x'}}}));
  assert.equal(out.skipped, true);
  assert.match(chat(store), /skipped: `write` waited for `count.total`/);
});

test('a role step with `wait: false` goes on to the next one straight away', async t => {
  const store = await rig(t, {steps: [{role: 'scout', say: 'Find leads.', wait: false}]});
  const queued = [];
  const out = await runPlaybookStep(store, task(), {enqueue: (s, spec) => queued.push(spec)});
  assert.equal(out.handed, true);
  assert.equal(out.next, 1, 'it moves on');
  assert.equal(out.wait, false);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].kind, 'bot-task');
  assert.equal(queued[0].payload.goalId, 'g1');
  // Without `wait: false` it hands the turn over and waits.
  const slow = await rig(t, {steps: [{role: 'scout', say: 'Find leads.'}]});
  const waiting = await runPlaybookStep(slow, task(), {enqueue: () => {}});
  assert.equal(waiting.wait, true);
  assert.equal(waiting.next, null);
});

test('a paused goal stops the playbook with one line naming the check', async t => {
  const store = await rig(t, {status: 'paused', steps: [{think: 'x'}]});
  const out = await runPlaybookStep(store, task());
  assert.equal(out.stopped, 'its goal is paused');
  assert.match(chat(store), /The playbook "find" stopped: its goal is paused/);
});

test('FAIL_STREAK failures in a row pause that playbook, and the pause is logged', async t => {
  const store = await rig(t, {steps: [{think: 'x'}]});
  for (let i = 1; i < FAIL_STREAK; i++) assert.equal(await noteFailure(store, 'g1', 'find'), i);
  assert.equal(store.read().goals[0].playbooks[0].paused, undefined, 'not paused before the streak');
  assert.equal(await noteFailure(store, 'g1', 'find'), FAIL_STREAK);
  const book = store.read().goals[0].playbooks[0];
  assert.equal(book.paused, true);
  assert.match(book.pausedReason, new RegExp(`${FAIL_STREAK} runs`));
  assert.ok(store.read().activity.some(e => /Playbook paused: find/.test(e.text)));
  // A paused playbook never runs again, and the goal itself is untouched.
  assert.deepEqual(await runPlaybookStep(store, task()), {stopped: 'playbook-paused'});
  assert.equal(store.read().goals[0].status, 'active');
});

test('an `outbox` step writes a draft, never a send', async t => {
  const store = await rig(t, {steps: [{outbox: {lane: 'mail', account: 'a@b.test', title: 'Intro to Acme', action: {connector: {id: 'google', tool: 'gmail.send', args: {to: ['x@y.test'], body: 'Hi'}}}}}]});
  const before = store.all('SELECT COUNT(*) AS n FROM outbox_items')[0].n;
  const out = await runPlaybookStep(store, task());
  assert.equal(typeof out.drafted, 'string');
  assert.equal(out.next, 1);
  assert.equal(store.all('SELECT COUNT(*) AS n FROM outbox_items')[0].n, before + 1);
  assert.equal(store.all("SELECT status FROM outbox_items")[0].status, 'draft', 'it waits for the owner');
});
