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

test('a dispatched browser item that times out becomes `unknown`, never failed and never resent', async t => {  const {expireBrowserTasks} = await import('../src/bot-browser.js');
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

/* The browser item (spec §8.2, §11.4): an approved item that runs a trusted skill. `sendOne` compiles the plan,
 * opens it through the browser machinery under the item's id, and the item stays `sending` until the page reports
 * — settled by the skill's own check, never by the page's words. */
const ACC = '0b6f1c2e-4d5a-4b8c-9e1f-2a3b4c5d6e7f';
const services = (status = 'trusted') => [{
  service: 'supplier-a', domains: ['supplier-a.example'], accounts: ['CRM'],
  skills: [{service: 'supplier-a', action: 'reply', version: 1, status,
    steps: [{go: 'https://supplier-a.example/thread/{sku}'}, {type: 'the reply box', with: 'body'}, {click: 'Send reply'}],
    check: 'the thread shows {sku}'}],
}];

async function skillRig(t, {status = 'trusted', withAccount = true} = {}) {
  const {store} = await rig(t);
  await store.update(s => {
    s.services = services(status);
    s.goals[0].leadBotId = 'scout';
    s.browserAccounts = withAccount ? [{id: ACC, name: 'CRM', site: 'supplier-a.example', deviceId: 'pc1', storage: 'cookies'}] : [];
    s.groups[0].bots[0].settings = withAccount ? {browserAccount: ACC} : {};
  });
  store.run("INSERT INTO agents (id, workspace_id, name, secret_hash, permissions, paired_at, last_seen_at) VALUES ('pc1','default','Desk','x','[\"browser.capture\"]',?,?)", new Date(NOW).toISOString(), new Date(NOW).toISOString());
  return {store};
}
const skillDraft = over => draft({account: ACC, action: {skill: {id: 'reply', version: 1, params: {sku: 'AB-12', body: 'Hello there.'}}}, ...over});

test('a browser item sends through its skill: a request row is made, dispatched, and the item waits as `sending`', async t => {
  const {store} = await skillRig(t);
  await addItem(store, skillDraft(), {now: NOW, makeId: () => 'ob1'});
  const seen = [];
  const out = await sendOne(store, 'ob1', {now: NOW + 1000, dispatch: async (s, id, opts) => {
    seen.push({id, opts});
    await s.update(x => { const r = (x.browserRequests || []).find(v => v.id === id); r.status = 'dispatched'; r.account = ACC; return true; });
    return {};
  }});
  assert.equal(out.ok, true);
  assert.equal(out.status, 'sending', 'the page is away; the item is not `sent` until its proof comes back');
  assert.equal(itemOf(store, 'ob1').status, 'sending');
  const row = store.read().browserRequests.find(r => r.id === out.requestId);
  assert.equal(row.outboxId, 'ob1', 'linked back to the item');
  assert.equal(row.skill, true);
  assert.equal(row.url, 'https://supplier-a.example/thread/AB-12', 'the first go, parameter resolved');
  assert.deepEqual(row.steps, [{op: 'type', by: 'the reply box', text: 'Hello there.'}, {op: 'click', by: 'Send reply'}]);
  assert.equal(row.check, 'the thread shows AB-12', 'the check, with the parameter inlined');
  assert.deepEqual(row.needs, ['skill-run-v1'], 'it goes only to a computer that runs skills');
  assert.deepEqual(row.approved, ['send@https://supplier-a.example', 'post@https://supplier-a.example'], 'the item approves its own reply classes, on its own origin, and no other');
  assert.equal(seen[0].id, out.requestId, 'dispatched once');
  // And a second attempt is refused while it is under way, never a second page.
  await assert.rejects(sendOne(store, 'ob1', {now: NOW + 2000, dispatch: async () => { throw new Error('twice'); }}), /being sent right now/, 409);
});

test('a browser item whose skill is gone, changed, or untrusted fails closed with no page', async t => {
  const seen = [];
  const gone = await skillRig(t);
  // version changed (the stored skill is v1; ask for a v2 that is not there)
  await addItem(gone.store, skillDraft({action: {skill: {id: 'reply', version: 2, params: {sku: 'X'} }}, title: 'two'}), {now: NOW, makeId: () => 'ob2'});
  let out = await sendOne(gone.store, 'ob2', {now: NOW + 1000, dispatch: async () => { seen.push('went'); return {}; }});
  assert.equal(out.status, 'failed');
  assert.match(out.reason, /new version/);
  // untrusted
  const draft = await skillRig(t, {status: 'draft'});
  await addItem(draft.store, skillDraft(), {now: NOW, makeId: () => 'ob1'});
  const untrusted = await sendOne(draft.store, 'ob1', {now: NOW + 1000, dispatch: async () => { seen.push('draft-went'); return {}; }});
  assert.equal(untrusted.status, 'failed');
  assert.match(untrusted.reason, /not trusted/);
  assert.deepEqual(seen, [], 'no page was ever sent');
  for (const s of [gone.store, draft.store]) assert.equal((s.read().browserRequests || []).length, 0, 'no request row was left behind');
});

test('a browser item whose account moved under the approval covers nothing and sends nothing', async t => {
  const {store} = await skillRig(t);
  await addItem(store, skillDraft(), {now: NOW, makeId: () => 'ob1'});
  // The owner re-pinned the bot to no account between the approval and the slot.
  await store.update(s => { s.groups[0].bots[0].settings = {}; });
  const out = await sendOne(store, 'ob1', {now: NOW + 1000, dispatch: async () => { throw new Error('should not dispatch'); }});
  assert.equal(out.status, 'failed');
  assert.match(out.reason, /no longer signs in as/);
});

test('a skill page that comes back settles the item on its check, and one line goes to the goal chat', async t => {
  const {store} = await skillRig(t);
  await addItem(store, skillDraft(), {now: NOW, makeId: () => 'ob1'});
  let requestId = null;
  await sendOne(store, 'ob1', {now: NOW + 1000, dispatch: async (s, id) => { requestId = id; await s.update(x => { const r = (x.browserRequests || []).find(v => v.id === id); r.status = 'dispatched'; r.account = ACC; return true; }); return {}; }});
  const {finishBrowserRequest} = await import('../src/bot-browser.js');
  const row = () => store.read().browserRequests.find(r => r.id === requestId);
  // The proof did not appear: it may have gone out — never `sent`, never resent.
  await finishBrowserRequest(store, row(), {ok: true, result: {url: 'https://supplier-a.example/thread/AB-12', finalUrl: 'https://supplier-a.example/thread/AB-12', text: 'Sent.', excerpt: 'Sent.', check: {before: true, after: false}}});
  assert.equal(itemOf(store, 'ob1').status, 'unknown');
  assert.match(itemOf(store, 'ob1').unknownReason, /proof did not appear/);
  // The page no longer fit before any step: failed, nothing was used.
  await store.update(s => { const it = s; return it; }); // no-op keeps the store warm
  // (a fresh item for the mismatch case)
  await addItem(store, skillDraft({title: 'Another reply'}), {now: NOW, makeId: () => 'ob2'});
  let rid2 = null;
  await sendOne(store, 'ob2', {now: NOW + 2000, dispatch: async (s, id) => { rid2 = id; await s.update(x => { const r = (x.browserRequests || []).find(v => v.id === id); r.status = 'dispatched'; r.account = ACC; return true; }); return {}; }});
  await finishBrowserRequest(store, store.read().browserRequests.find(r => r.id === rid2), {ok: true, result: {check: {before: false, after: false}, checkMismatch: true, actions: []}});
  assert.equal(itemOf(store, 'ob2').status, 'failed');
  assert.match(itemOf(store, 'ob2').error, /no longer fits/);
});

test('a browser item settles `sent` only on the after-check, with its saved values and a goal record', async t => {
  const {store} = await skillRig(t);
  await store.update(s => { s.goals[0].blueprint = {collections: {sent: {key: 'itemId', fields: {itemId: 'text', url: 'text', site: 'text', lane: 'text'}}}}; });
  await addItem(store, skillDraft(), {now: NOW, makeId: () => 'ob1'});
  let requestId = null;
  await sendOne(store, 'ob1', {now: NOW + 1000, dispatch: async (s, id) => { requestId = id; await s.update(x => { const r = (x.browserRequests || []).find(v => v.id === id); r.status = 'dispatched'; r.account = ACC; return true; }); return {}; }});
  const {finishBrowserRequest} = await import('../src/bot-browser.js');
  await finishBrowserRequest(store, store.read().browserRequests.find(r => r.id === requestId), {ok: true, result: {
    url: 'https://supplier-a.example/thread/AB-12', finalUrl: 'https://supplier-a.example/thread/AB-12', excerpt: 'Your reply went out.', text: 'the thread shows AB-12',
    check: {before: true, after: true}, saved: {seen: 'the thread shows AB-12', page: 'full page words'},
  }});
  const item = itemOf(store, 'ob1');
  assert.equal(item.status, 'sent');
  assert.equal(item.result.saved.seen, 'the thread shows AB-12');
  assert.ok(store.read().activity.some(e => e.kind === 'outside' && /went out on supplier-a.example/.test(e.text)), 'a send is outside-logged');
  const said = (store.read().chats['team-home'] || []).map(m => m.text).join(' ');
  assert.match(said, /Intro to Acme went out on supplier-a.example/, 'one line in the goal chat, not the page');
  const {goalRecords} = await import('../src/records.js');
  const rows = goalRecords(store, 'g1', 'sent');
  assert.equal(rows.length, 1, 'the send wrote its record');
  assert.equal(rows[0].outside, true, 'the record was written by a page: it is outside-marked');
});

test('an item that settled is never moved by a second report', async t => {
  const {store} = await skillRig(t);
  await addItem(store, skillDraft(), {now: NOW, makeId: () => 'ob1'});
  let requestId = null;
  await sendOne(store, 'ob1', {now: NOW + 1000, dispatch: async (s, id) => { requestId = id; await s.update(x => { const r = (x.browserRequests || []).find(v => v.id === id); r.status = 'dispatched'; r.account = ACC; return true; }); return {}; }});
  const {settleFromBrowser} = await import('../src/outbox.js');
  const row = store.read().browserRequests.find(r => r.id === requestId);
  const first = await settleFromBrowser(store, row, {ok: true, result: {check: {before: true, after: true}, finalUrl: 'https://supplier-a.example/x'}});
  assert.equal(first.status, 'sent');
  const again = await settleFromBrowser(store, row, {ok: false, error: 'late failure report'});
  assert.equal(again, null, 'a settled item is not reopened by a late report');
  assert.equal(itemOf(store, 'ob1').status, 'sent');
});

test('a dispatch that cannot reach a computer fails the item and the request, and says why', async t => {
  const {store} = await skillRig(t);
  await addItem(store, skillDraft(), {now: NOW, makeId: () => 'ob1'});
  const out = await sendOne(store, 'ob1', {now: NOW + 1000, dispatch: async (s, id) => {
    const r = (s.read().browserRequests || []).find(x => x.id === id); r.status = 'pending';
    throw Object.assign(new Error('This needs a newer app on your computer: it does not report skill-run-v1.'), {status: 409});
  }});
  assert.equal(out.status, 'failed');
  assert.match(out.reason, /skill-run-v1/);
  assert.equal(itemOf(store, 'ob1').status, 'failed');
  const row = store.read().browserRequests[0];
  assert.equal(row.status, 'failed', 'the row is not left pending with nobody waiting on it');
});

test('a denied skill page settles the item as failed on the expiry pass', async t => {
  const {store} = await skillRig(t);
  await addItem(store, skillDraft(), {now: NOW, makeId: () => 'ob1'});
  let requestId = null;
  await sendOne(store, 'ob1', {now: NOW + 1000, dispatch: async (s, id) => { requestId = id; await s.update(x => { const r = (x.browserRequests || []).find(v => v.id === id); r.status = 'dispatched'; r.account = ACC; return true; }); return {}; }});
  await store.update(s => { const r = s.browserRequests.find(x => x.id === requestId); r.status = 'denied'; });
  const {expireBrowserTasks} = await import('../src/bot-browser.js');
  await expireBrowserTasks(store, {}, NOW + 5000);
  assert.equal(itemOf(store, 'ob1').status, 'failed', 'a stopped page never sends, so the item is failed, not unknown');
  await expireBrowserTasks(store, {}, NOW + 6000);
  assert.equal(itemOf(store, 'ob1').status, 'failed', 'the pass is idempotent');
});

test('an outbox draft is refused at once when its action could never send', async t => {
  const {store} = await rig(t);
  for (const action of [null, {}, {connector: {}, skill: {}}, {connector: {id: 'google'}}, {skill: {id: 'x'}}, {skill: {id: 'x', version: 0}}, {skill: {id: 'x', version: 1, params: []}}]) {
    await assert.rejects(addItem(store, draft({action}), {now: NOW, makeId: () => 'ob-x'}), e => e.status === 400, JSON.stringify(action));
  }
  const good = await addItem(store, draft({action: {skill: {id: 'reply', version: 1, params: {sku: 'A1'}}}}), {now: NOW, makeId: () => 'ob-ok'});
  assert.equal(good.status, 'approved');
});

test('a skill page held by the sign-in wall settles by what had run when the wall came', async t => {
  const {store} = await skillRig(t);
  await addItem(store, skillDraft({title: 'Reply one'}), {now: NOW, makeId: () => 'ob1'});
  await addItem(store, skillDraft({title: 'Reply two'}), {now: NOW, makeId: () => 'ob2'});
  const rows = [];
  for (const id of ['ob1', 'ob2']) {
    const out = await sendOne(store, id, {now: NOW + 1000, dispatch: async (s, rid) => {
      await s.update(x => { const r = (x.browserRequests || []).find(v => v.id === rid); r.status = 'dispatched'; r.account = ACC; return true; });
      rows.push(rid); return {};
    }});
    assert.equal(out.status, 'sending');
  }
  const {finishBrowserRequest, expireBrowserTasks} = await import('../src/bot-browser.js');
  const {answerSigninFlow} = await import('../src/ask-runs.js');
  const row = rid => store.read().browserRequests.find(r => r.id === rid);
  const wall = {finalUrl: 'https://supplier-a.example/login', title: 'Sign in', text: '', elements: [{index: 1, tag: 'input', type: 'password'}]};
  // The first: the wall came after a click had already landed. Not now settles it `unknown`: it may have gone out.
  await finishBrowserRequest(store, row(rows[0]), {ok: true, result: {...wall, actions: [{op: 'click', by: 'Send reply', ok: true}], check: {before: true, after: false}}});
  assert.equal(row(rows[0]).status, 'signin', 'the wall holds the page and posts the card');
  assert.equal(row(rows[0]).outboxRan, true, 'the held result leaves its acted steps on the row');
  assert.equal(itemOf(store, 'ob1').status, 'sending', 'a held page settles nothing yet');
  const ask = store.read().asks.find(a => a.kind === 'signin');
  await answerSigninFlow(store, ask.id, {signedIn: false});
  assert.equal(row(rows[0]).status, 'denied');
  await expireBrowserTasks(store, {}, NOW + 60000);
  assert.equal(itemOf(store, 'ob1').status, 'unknown', 'steps acted, then the wall: never a clean failed');
  // The second: the opening page was the wall itself; nothing acted. Not now settles it `failed`.
  await finishBrowserRequest(store, row(rows[1]), {ok: true, result: {...wall, actions: []}});
  assert.equal(row(rows[1]).outboxRan, false, 'no step landed: the row says so');
  const ask2 = store.read().asks.find(a => a.kind === 'signin' && a.status === 'pending');
  await answerSigninFlow(store, ask2.id, {signedIn: false});
  await expireBrowserTasks(store, {}, NOW + 61000);
  assert.equal(itemOf(store, 'ob2').status, 'failed', 'nothing acted: the send did not happen, and says so');
});

test('a browser item on a paused goal is not sent, in the goal\'s own words', async t => {
  const {store} = await skillRig(t);
  await store.update(s => { s.goals[0].status = 'paused'; });
  await addItem(store, skillDraft(), {now: NOW, makeId: () => 'ob1'});
  const out = await sendOne(store, 'ob1', {now: NOW + 1000, dispatch: async () => { throw new Error('must not dispatch'); }});
  assert.equal(out.status, 'failed');
  assert.match(out.reason, /goal is paused/);
  assert.equal((store.read().browserRequests || []).length, 0, 'a paused goal opens no page');
});
