// When the load deadline fails a task mid-steps, the steps still queued stop at once (no click or type lands after the
// failure was reported), the tab's lane is let go only once the step in flight has ended, and an outbox item whose
// task failed after a click or a type ran settles `unknown`, never `failed` (a resendable outcome).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {startBrowserSession, ACTED_NOTE} from '../agent/browser.mjs';
import {createSharedBrowser} from '../agent/shared-browser.mjs';
import {fakeCdp} from './fake-cdp.js';
import {SqliteStore} from '../src/sqlite-store.js';
import {addItem, itemOf, sendOne} from '../src/outbox.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const PAGES = {'https://docs.example.com/': {title: 'Docs', text: 'Hi', elements: [{index: 1, tag: 'button', text: 'Go'}]}};
const reads = expression => expression === 'location.href' || expression === 'document.readyState' || expression.startsWith('(function(){var els=') || expression.startsWith('JSON.stringify(');

/** A shared browser over a fake page whose `slow`-th step evaluation takes `ms`, with a 150 ms deadline. */
function rig({slow = 1, ms = 400} = {}) {
  const fake = fakeCdp({pages: PAGES});
  let n = 0, inFlight = false;
  fake.hook('Runtime.evaluate', async ({expression}) => {
    if (reads(expression)) return undefined;
    if (++n === slow) { inFlight = true; await sleep(ms); inFlight = false; }
    return undefined;
  });
  const sb = createSharedBrowser({allow: ['docs.example.com'], settleMs: 0, timeoutMs: 150, start: async () => startBrowserSession({connection: fake.connection})});
  return {fake, sb, inFlight: () => inFlight};
}

test('a deadline that fires mid-steps stops the queued steps and frees the lane only after the step in flight', async () => {
  const {fake, sb, inFlight} = rig();
  const steps = [{op: 'type', index: 1, text: 'hello'}, {op: 'click', index: 1}, {op: 'click', index: 1}];
  let lanesWhileInFlight = null;
  const watch = setInterval(() => { if (inFlight() && lanesWhileInFlight === null) lanesWhileInFlight = sb.laneCount(); }, 5);
  try {
    const error = await sb.run('bot1', {url: 'https://docs.example.com/', steps}).then(() => null, e => e);
    assert.ok(error, 'the task failed');
    assert.match(error.message, /did not finish loading/);
    assert.ok(error.message.includes(ACTED_NOTE), 'the type was in flight when the deadline came: the failure says a step acted');
    assert.equal(inFlight(), false, 'the failure is reported only once the step in flight has ended');
    assert.equal(lanesWhileInFlight, 1, 'the lane was held while the step was in flight');
    assert.equal(sb.laneCount(), 0);
    const atReject = fake.actions.length;
    await sleep(800);
    assert.equal(fake.actions.length, atReject, 'no click or type landed after the failure');
    assert.equal(fake.actions.length, 1, 'only the step in flight ran');
  } finally { clearInterval(watch); }
});

test('a deadline that fires before any click or type says nothing acted', async () => {
  // The slow evaluation is a `read`, which acts on nothing.
  const {fake, sb} = rig();
  const steps = [{op: 'read', selector: 'main'}, {op: 'click', index: 1}];
  const error = await sb.run('bot1', {url: 'https://docs.example.com/', steps}).then(() => null, e => e);
  assert.match(error?.message || '', /did not finish loading/);
  assert.ok(!error.message.includes(ACTED_NOTE));
  await sleep(600);
  assert.equal(fake.actions.filter(a => a.expression.includes('el.click()')).length, 0, 'the click never ran');
});

/* ---------- the server: an outbox item whose page failed after a step acted ---------- */

const NOW = Date.parse('2026-11-27T10:00:00.000Z');
const ACC = 'acc_crm';

async function outboxRig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'capture-deadline-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'home', name: 'Home', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x', settings: {browserAccount: ACC}}]}];
    s.goals = [{id: 'g1', groupId: 'home', title: 'Leads', status: 'active', leadBotId: 'scout', ceilings: {}, metrics: [], lanes: {mail: {account: ACC, channel: 'browser', gap: {minMs: 300000, maxMs: 900000}, cap: 10}}}];
    s.services = [{service: 'supplier-a', domains: ['supplier-a.example'], accounts: ['CRM'], skills: [{service: 'supplier-a', action: 'reply', version: 1, status: 'trusted',
      steps: [{go: 'https://supplier-a.example/thread/{sku}'}, {type: 'the reply box', with: 'body'}, {click: 'Send reply'}], check: 'the thread shows {sku}'}]}];
    s.browserAccounts = [{id: ACC, name: 'CRM', site: 'supplier-a.example', deviceId: 'pc1', storage: 'cookies'}];
  });
  store.run("INSERT INTO agents (id, workspace_id, name, secret_hash, permissions, paired_at, last_seen_at) VALUES ('pc1','default','Desk','x','[\"browser.capture\"]',?,?)", new Date(NOW).toISOString(), new Date(NOW).toISOString());
  return store;
}
const skillDraft = title => ({goalId: 'g1', lane: 'mail', account: ACC, title, status: 'approved', action: {skill: {id: 'reply', version: 1, params: {sku: 'AB-12', body: 'Hello there.'}}}});

test('an outbox page that failed after a click or a type ran settles `unknown`; one that failed before settles `failed`', async t => {
  const store = await outboxRig(t);
  const {finishBrowserRequest} = await import('../src/bot-browser.js');
  const ids = {};
  for (const id of ['ob1', 'ob2']) {
    await addItem(store, skillDraft(id), {now: NOW, makeId: () => id});
    await sendOne(store, id, {now: NOW + 1000, dispatch: async (s, rid) => { ids[id] = rid; await s.update(x => { const r = (x.browserRequests || []).find(v => v.id === rid); r.status = 'dispatched'; r.account = ACC; return true; }); return {}; }});
    assert.equal(itemOf(store, id).status, 'sending');
  }
  const row = rid => store.read().browserRequests.find(r => r.id === rid);
  await finishBrowserRequest(store, row(ids.ob1), {ok: false, error: `The page did not finish loading within 60s. ${ACTED_NOTE}`});
  assert.equal(itemOf(store, 'ob1').status, 'unknown', 'a step acted before the failure: it may have gone out, and is never resent');
  await finishBrowserRequest(store, row(ids.ob2), {ok: false, error: 'The page did not finish loading within 60s.'});
  assert.equal(itemOf(store, 'ob2').status, 'failed', 'nothing acted: a clean failure');
});
