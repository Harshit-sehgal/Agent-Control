/** Browser accounts on the device protocol (src/agent.js, src/routes-public.js): a computer reports each account's
 * sign-in state and hears which accounts it holds; a re-pair that proves the old secret keeps them; and a backup
 * carries names only. A cookie value never reaches the server's store. */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import * as agent from '../src/agent.js';
import {SqliteStore} from '../src/sqlite-store.js';
import * as wf from '../shared/workflow.js';
import {createApp} from '../src/app.js';
import {browserLive} from '../src/browser-live.js';
import {createRouter} from '../src/router.js';
import {browserAccountRoutes} from '../src/routes-browser-accounts.js';
import {exportBackup, importBackup} from '../src/backup.js';
import {DEVICE_FEATURES} from '../shared/device-features.js';
import {askLineId} from '../src/ask-cards.js';
import {createSigninAsk} from '../shared/asks.js';

const A = '0b6f1c2e-4d5a-4b8c-9e1f-2a3b4c5d6e7f', B = '1c7a2d3f-5e6b-4c9d-8f2a-3b4c5d6e7f80';
const acct = (id, deviceId, name = `Account ${id.slice(0, 4)}`) => ({id, name, site: 'crm.example.com', deviceId, storage: 'cookies'});
const proofOf = (secret, code) => crypto.createHmac('sha256', secret).update(`re-pair\n${code}`).digest('hex');

async function harness(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-account-beat-'));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  store.run("INSERT INTO workspaces (id,name,created_at) VALUES ('default','Primary workspace',?)", new Date().toISOString());
  agent.attachVault(store, path.join(dir, 'state.json'));
  t.after(async () => { browserLive.close(); await store.close(); await fs.rm(dir, {recursive: true, force: true}); });
  await store.update(s => { wf.migrate(s); });
  const app = createApp({store, auth: {session: () => null}, workspaces: {get: () => store, holding: () => store}, push: {}, version: 't'});
  const send = async (url, text, headers = {}) => {
    const req = Object.assign(Readable.from([Buffer.from(text)]), {method: 'POST', url, headers: {host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', ...headers}, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, writeHead(status) { this.status = status; return this; }, end(b) { this.body = b; }};
    await app.handler(req, res);
    return {status: res.status, body: res.body ? JSON.parse(res.body) : null};
  };
  let lastTs = 0;
  const beatAs = (device, body) => {
    const url = '/api/agent/heartbeat', text = JSON.stringify(body);
    const ts = Math.max(Date.now(), lastTs + 1);
    lastTs = ts;
    return send(url, text, {'x-agent-id': device.agentId, 'x-agent-ts': String(ts), 'x-agent-sig': agent.signRequest(device.secret, {method: 'POST', url, path: url, timestamp: ts, body: text})});
  };
  const pair = body => send('/api/agent/pair', JSON.stringify(body));
  const newCode = (workspaceId = 'default') => agent.createPairing(store, workspaceId, {}).code;
  const first = agent.redeemPairing(store, {code: newCode(), name: 'Laptop', permissions: ['http.check']});
  return {store, send, pair, newCode, beatAs, device: first, beat: body => beatAs(first, body), deviceId: first.agentId};
}

test('a heartbeat records its own accounts\' states, never a cookie, and hears the accounts it holds', async t => {
  const {store, beat, deviceId} = await harness(t);
  await store.update(s => { s.browserAccounts = [acct(A, deviceId), acct(B, 'other-pc')]; });
  const {body: reply} = await beat({accounts: [{id: A, state: 'signed-in', cookies: [{name: 'sid', value: 'MARKER-COOKIE'}]}, {id: B, state: 'signed-in'}, {id: 'not-an-id', state: 'signed-in'}]});
  assert.deepEqual(reply.accounts, [{id: A, site: 'crm.example.com'}]);
  const kept = store.kvGet(`agent_accounts:${deviceId}`);
  // The jar's `cookies` key and the planted value must be absent (the value "cookies" is the storage kind).
  assert.doesNotMatch(kept, /MARKER-COOKIE|"cookies"\s*:/);
  const rows = agent.readAccountReports(store, deviceId);
  assert.deepEqual(rows.map(r => [r.id, r.state, r.storage]), [[A, 'signed-in', 'cookies']], 'only the account on this computer');
  assert.ok(Date.parse(rows[0].checkedAt) > 0, 'each entry says when it was reported');
  await beat({});
  assert.equal(agent.readAccountReports(store, deviceId).length, 1, 'an older app sends no field: the last report stands');
  await beat({accounts: 'garbage'});
  assert.equal(agent.readAccountReports(store, deviceId).length, 1, 'a field that is not a list changes nothing');
  await beat({accounts: [{id: A, state: 'signed-out', lost: true}]});
  assert.deepEqual(agent.readAccountReports(store, deviceId).map(r => [r.state, r.lost]), [['signed-out', true]]);
  await beat({accounts: []});
  assert.deepEqual(agent.readAccountReports(store, deviceId), [], 'an empty list is a report: nothing is signed in');
  assert.deepEqual(agent.readAccountReports(store, 'nobody'), [], 'no report reads as none');
});

test('a report the same as the last is not written again, and keeps when its state was first said', async t => {
  const {store, beat, deviceId} = await harness(t);
  await store.update(s => { s.browserAccounts = [acct(A, deviceId), acct(B, deviceId)]; });
  await beat({accounts: [{id: A, state: 'signed-in'}, {id: B, state: 'unknown'}]});
  const first = agent.readAccountReports(store, deviceId);
  const writes = [];
  const kvSet = store.kvSet.bind(store);
  store.kvSet = (key, value) => { writes.push(key); return kvSet(key, value); };
  await new Promise(r => setTimeout(r, 5));
  await beat({accounts: [{id: A, state: 'signed-in'}, {id: B, state: 'unknown'}]});
  assert.ok(!writes.includes(`agent_accounts:${deviceId}`), 'an unchanged report writes nothing');
  assert.deepEqual(agent.readAccountReports(store, deviceId), first);
  await new Promise(r => setTimeout(r, 5));
  await beat({accounts: [{id: A, state: 'signed-in'}, {id: B, state: 'signed-out'}]});
  const now = Object.fromEntries(agent.readAccountReports(store, deviceId).map(r => [r.id, r]));
  assert.equal(now[A].checkedAt, first[0].checkedAt, 'A did not change: it keeps when it was said');
  assert.notEqual(now[B].checkedAt, first[1].checkedAt, 'B changed: it is stamped now');
  assert.equal(now[B].state, 'signed-out');
});

test('a task for an account is failed, not handed over, to a computer whose app no longer reports browser accounts', async t => {
  const {store, newCode, beatAs} = await harness(t);
  const pc = agent.redeemPairing(store, {code: newCode(), name: 'PC', permissions: ['browser.capture'], features: DEVICE_FEATURES});
  await store.update(s => {
    s.browserAccounts = [acct(A, pc.agentId)];
    s.groups.push({id: 'lab', name: 'Lab', bots: [{id: 'web', name: 'Web', settings: {browserAccount: A}}]});
  });
  const at = new Date().toISOString();
  const queue = async (id, account) => {
    const {task} = agent.enqueueAgentTask(store, pc.agentId, {kind: 'browser.capture', payload: {url: 'https://crm.example.com/', steps: [], botId: 'web'}, ...(account ? {account} : {})});
    await store.update(s => { (s.browserRequests ||= []).push({id, botId: 'web', botName: 'Web', groupId: 'lab', chatKey: 'web', url: 'https://crm.example.com/', steps: [], kind: 'browser.capture', depth: 0, status: 'dispatched', via: 'agent', agentTaskIds: [task.id], result: null, error: null, createdAt: at, updatedAt: at}); });
    return task.id;
  };
  const withAccount = await queue('r-account', A);
  const plain = await queue('r-plain', null);
  // The computer was rolled back to an app that does not report the feature, after the tasks were queued.
  const beat = await beatAs(pc, {features: []});
  assert.equal(beat.status, 200);
  assert.deepEqual(beat.body.tasks.map(task => task.id), [plain], 'only the task with no account is handed over');
  const row = store.get('SELECT status,error FROM agent_tasks WHERE id=?', withAccount);
  assert.equal(row.status, 'failed');
  assert.match(row.error, /newer app on your computer.*browser-accounts-v1/);
  const request = store.read().browserRequests.find(r => r.id === 'r-account');
  assert.equal(request.status, 'failed', 'its page is finished, so the run waiting on it goes on');
  assert.equal(store.read().browserRequests.find(r => r.id === 'r-plain').status, 'dispatched');
});

test('the owner\'s list reads each account\'s reported state, and signed out when nothing was reported', async t => {
  const {store, beat, deviceId} = await harness(t);
  await store.update(s => { s.browserAccounts = [acct(A, deviceId), acct(B, deviceId)]; });
  const router = createRouter();
  browserAccountRoutes(router, {});
  const list = async () => {
    const found = router.find('GET', '/api/browser-accounts');
    const out = await found.route.handler({store, actor: {role: 'owner', workspaceId: 'default'}, params: {}});
    return Object.fromEntries(out.accounts.map(a => [a.id, a]));
  };
  let rows = await list();
  assert.deepEqual([rows[A].state, rows[A].lost, rows[A].checkedAt], ['signed-out', false, null]);
  await beat({accounts: [{id: A, state: 'signed-in'}, {id: B, state: 'signed-out', lost: true}]});
  rows = await list();
  assert.equal(rows[A].state, 'signed-in');
  assert.equal(rows[A].lost, false);
  assert.ok(Date.parse(rows[A].checkedAt) > 0);
  assert.deepEqual([rows[B].state, rows[B].lost], ['signed-out', true]);
  await store.update(s => { s.browserAccounts[0].deviceId = 'moved-pc'; });
  assert.deepEqual([(await list())[A].state, (await list())[A].checkedAt], ['signed-out', null], 'moved to a computer that has not reported');
});

test('a proven re-pair moves nothing at pairing: the new computer\'s first beat moves the accounts and pins, and revokes the old one', async t => {
  const {store, pair, newCode, beatAs, device: d1} = await harness(t);
  await store.update(s => {
    s.browserAccounts = [acct(A, d1.agentId), acct(B, 'someone-elses-pc')];
    s.groups.push({id: 'g-t', name: 'Team', bots: [{id: 'atlas', name: 'Atlas', settings: {device: d1.agentId}}, {id: 'zed', name: 'Zed', settings: {device: 'someone-elses-pc'}}]});
  });
  const devices = () => store.read().browserAccounts.map(a => a.deviceId);
  const pins = () => Object.fromEntries(store.read().groups.flatMap(g => g.bots).map(b => [b.id, b.settings?.device]));
  const revoked = id => store.get('SELECT revoked_at FROM agents WHERE id=?', id).revoked_at;
  const code = newCode();
  const paired = await pair({code, name: 'Laptop again', previous: {agentId: d1.agentId, proof: proofOf(d1.secret, code)}});
  assert.equal(paired.status, 201);
  assert.ok(!('replaces' in paired.body), 'the reply does not name the old computer');
  assert.equal(paired.body.replaced, true, 'the reply says the proof was taken');
  const d2 = paired.body;
  assert.notEqual(d2.agentId, d1.agentId);
  // Until the new computer beats, the old one is untouched: a reply lost on the way changes nothing.
  assert.deepEqual(devices(), [d1.agentId, 'someone-elses-pc']);
  assert.equal(pins().atlas, d1.agentId);
  assert.equal(revoked(d1.agentId), null, 'the old computer still works');
  const old = await beatAs(d1, {});
  assert.equal(old.status, 200);
  assert.deepEqual(old.body.accounts, [{id: A, site: 'crm.example.com'}], 'the old computer still holds its accounts');

  const beat = await beatAs(d2, {accounts: [{id: A, state: 'signed-in'}]});
  assert.equal(beat.status, 200);
  assert.deepEqual(beat.body.accounts, [{id: A, site: 'crm.example.com'}], 'the first beat hears the moved accounts');
  assert.deepEqual(agent.readAccountReports(store, d2.agentId).map(r => [r.id, r.state]), [[A, 'signed-in']], 'and its report of them is kept');
  assert.deepEqual(devices(), [d2.agentId, 'someone-elses-pc']);
  assert.deepEqual(pins(), {atlas: d2.agentId, zed: 'someone-elses-pc'});
  assert.ok(revoked(d1.agentId), 'the old computer is revoked');
  assert.equal(revoked(d2.agentId), null);
  assert.equal((await beatAs(d1, {})).status, 403, 'the old secret no longer works');
  assert.deepEqual((await beatAs(d2, {})).body.accounts, [{id: A, site: 'crm.example.com'}], 'a later beat changes nothing');
});

test('a re-pair whose reply never reached the computer leaves the old one working, and a later re-pair still keeps its accounts', async t => {
  const {store, pair, newCode, beatAs, device: d1} = await harness(t);
  await store.update(s => { s.browserAccounts = [acct(A, d1.agentId)]; s.groups.push({id: 'g-t', name: 'Team', bots: [{id: 'pinned', name: 'Pinned', settings: {device: d1.agentId}}]}); });
  const pin = () => store.read().groups.flatMap(g => g.bots).find(b => b.id === 'pinned').settings.device;
  const lostCode = newCode();
  // The server answered, but the computer never read it: it keeps its old pairing.
  assert.equal((await pair({code: lostCode, name: 'Laptop', previous: {agentId: d1.agentId, proof: proofOf(d1.secret, lostCode)}})).body.replaced, true);
  for (let i = 0; i < 2; i++) assert.deepEqual((await beatAs(d1, {})).body.accounts, [{id: A, site: 'crm.example.com'}]);
  assert.equal(store.get('SELECT revoked_at FROM agents WHERE id=?', d1.agentId).revoked_at, null);
  assert.equal(pin(), d1.agentId, 'the bot pin stays on the old computer');
  // It pairs again with a fresh code, proving the same old secret, and this time hears the reply.
  const code = newCode();
  const again = await pair({code, name: 'Laptop', previous: {agentId: d1.agentId, proof: proofOf(d1.secret, code)}});
  assert.equal(again.body.replaced, true);
  assert.deepEqual((await beatAs(again.body, {})).body.accounts, [{id: A, site: 'crm.example.com'}]);
  assert.deepEqual(store.read().browserAccounts.map(a => a.deviceId), [again.body.agentId]);
  assert.equal(pin(), again.body.agentId);
});

test('a re-pair made again before the first new pairing ever beat still reaches the accounts', async t => {
  const {store, pair, newCode, beatAs, device: d1} = await harness(t);
  await store.update(s => { s.browserAccounts = [acct(A, d1.agentId)]; });
  const c2 = newCode();
  const d2 = (await pair({code: c2, name: 'Laptop', previous: {agentId: d1.agentId, proof: proofOf(d1.secret, c2)}})).body;
  // The computer saved the second pairing but paired once more before it ran: it proves the second secret.
  const c3 = newCode();
  const d3 = (await pair({code: c3, name: 'Laptop', previous: {agentId: d2.agentId, proof: proofOf(d2.secret, c3)}})).body;
  assert.equal(d3.replaced, true);
  assert.deepEqual((await beatAs(d3, {})).body.accounts, [{id: A, site: 'crm.example.com'}], 'the accounts of the first pairing come along');
  assert.deepEqual(store.read().browserAccounts.map(a => a.deviceId), [d3.agentId]);
  for (const id of [d1.agentId, d2.agentId]) assert.ok(store.get('SELECT revoked_at FROM agents WHERE id=?', id).revoked_at, 'both earlier pairings are retired');
});

test('a re-pair whose move fails on the first beat answers an error, lists nothing short, and finishes on the next beat', async t => {
  const {store, pair, newCode, beatAs, device: d1} = await harness(t);
  await store.update(s => { s.browserAccounts = [acct(A, d1.agentId)]; s.groups.push({id: 'g-t', name: 'Team', bots: [{id: 'pinned', name: 'Pinned', settings: {device: d1.agentId}}]}); });
  const pin = () => store.read().groups.flatMap(g => g.bots).find(b => b.id === 'pinned').settings.device;
  const revoked = id => store.get('SELECT revoked_at FROM agents WHERE id=?', id).revoked_at;
  const code = newCode();
  const d2 = (await pair({code, name: 'Laptop', previous: {agentId: d1.agentId, proof: proofOf(d1.secret, code)}})).body;
  // 1. The document write that moves the accounts throws.
  const update = store.update.bind(store);
  store.update = fn => { store.update = update; return Promise.reject(new Error('disk full')); };
  const failed = await beatAs(d2, {});
  assert.ok(failed.status >= 500, `the beat fails (${failed.status})`);
  assert.ok(!failed.body?.accounts, 'no account list goes out, so the computer wipes nothing');
  assert.deepEqual(store.read().browserAccounts.map(a => a.deviceId), [d1.agentId], 'nothing moved');
  assert.equal(pin(), d1.agentId, 'nor the bot pin');
  assert.equal(revoked(d1.agentId), null, 'the old computer still works');
  // 2. The move lands, but retiring the old computer throws.
  const run = store.run.bind(store);
  store.run = (sql, ...args) => { if (/UPDATE agents SET revoked_at/.test(sql)) { store.run = run; throw new Error('disk full'); } return run(sql, ...args); };
  const half = await beatAs(d2, {});
  assert.ok(half.status >= 500, `the beat fails (${half.status})`);
  assert.ok(!half.body?.accounts);
  assert.equal(revoked(d1.agentId), null, 'the old computer is not left half retired');
  // 3. The next beat finishes the job.
  const done = await beatAs(d2, {});
  assert.equal(done.status, 200);
  assert.deepEqual(done.body.accounts, [{id: A, site: 'crm.example.com'}]);
  assert.deepEqual(store.read().browserAccounts.map(a => a.deviceId), [d2.agentId]);
  assert.equal(pin(), d2.agentId);
  assert.ok(revoked(d1.agentId));
});

test('an old computer the owner removed before the new one beat still hands its accounts to the one that proved it', async t => {
  const {store, pair, newCode, beatAs, device: d1} = await harness(t);
  await store.update(s => {
    s.browserAccounts = [acct(A, d1.agentId)];
    s.groups.push({id: 'g-t', name: 'Team', bots: [{id: 'pinned', name: 'Pinned', settings: {device: d1.agentId}}]});
  });
  const pins = () => Object.fromEntries(store.read().groups.flatMap(g => g.bots).filter(b => b.id === 'pinned').map(b => [b.id, b.settings?.device]));
  const code = newCode();
  const d2 = (await pair({code, name: 'Laptop again', previous: {agentId: d1.agentId, proof: proofOf(d1.secret, code)}})).body;
  // The owner removes the old computer between the pair and the first beat. The new one proved it is the same
  // machine, so its accounts and pins follow the proof instead of sitting on a row nothing beats as.
  agent.revokeAgent(store, d1.agentId);
  const beat = await beatAs(d2, {});
  assert.equal(beat.status, 200);
  assert.deepEqual(beat.body.accounts, [{id: A, site: 'crm.example.com'}], 'the accounts now name the new computer');
  assert.deepEqual(store.read().browserAccounts.map(a => a.deviceId), [d2.agentId]);
  assert.equal(pins().pinned, d2.agentId, 'and so does the bot pin');
  assert.equal(store.kvGet(agent.replacesKey(d2.agentId)), null, 'the finished record is gone');
  // A second pair whose old computer was removed *before* the pair is still refused: the proof names a live row.
  agent.revokeAgent(store, d2.agentId);
  const again = newCode();
  const refused = await pair({code: again, name: 'Laptop', previous: {agentId: d2.agentId, proof: proofOf(d2.secret, again)}});
  assert.equal(refused.body.replaced, false, 'a proof against a revoked computer is not taken');
});

test('a beat that retries after the move says the replacement once, not twice', async t => {
  const {store, pair, newCode, beatAs, device: d1} = await harness(t);
  await store.update(s => { s.browserAccounts = [acct(A, d1.agentId)]; });
  const code = newCode();
  const d2 = (await pair({code, name: 'Laptop', previous: {agentId: d1.agentId, proof: proofOf(d1.secret, code)}})).body;
  // The move lands, but retiring the old computer fails; the next beat runs the whole move again.
  const run = store.run.bind(store);
  store.run = (sql, ...args) => { if (/UPDATE agents SET revoked_at/.test(sql)) { store.run = run; throw new Error('disk full'); } return run(sql, ...args); };
  const failed = await beatAs(d2, {});
  assert.ok(failed.status >= 500, 'the beat fails');
  const once = store.read().events.filter(e => /was replaced by a computer that proved/.test(e.message));
  assert.equal(once.length, 1, 'the first move said it once');
  const run2 = store.run.bind(store);
  store.run = (sql, ...args) => { if (/UPDATE agents SET revoked_at/.test(sql)) { store.run = run2; throw new Error('disk full'); } return run2(sql, ...args); };
  assert.ok((await beatAs(d2, {})).status >= 500, 'the next beat fails the same way');
  assert.equal(store.read().events.filter(e => /was replaced by a computer that proved/.test(e.message)).length, 1, 'the retry did not say it again');
  store.run = run;
  assert.equal((await beatAs(d2, {})).status, 200, 'the third beat finishes');
  assert.equal(store.read().events.filter(e => /was replaced by a computer that proved/.test(e.message)).length, 1, 'still one line');
});

test('a replacement that keeps failing reads as a computer gone quiet, not one that is online with no work', async t => {
  const {store, pair, newCode, beatAs, device: d1} = await harness(t);
  await store.update(s => { s.browserAccounts = [acct(A, d1.agentId)]; });
  const code = newCode();
  const d2 = (await pair({code, name: 'Laptop', previous: {agentId: d1.agentId, proof: proofOf(d1.secret, code)}})).body;
  const seen = () => store.get('SELECT last_seen_at FROM agents WHERE id=?', d2.agentId)?.last_seen_at;
  const before = seen();
  // The move write keeps failing: every beat fails before the computer is marked seen.
  const update = store.update.bind(store);
  store.update = () => Promise.reject(new Error('disk full'));
  const first = await beatAs(d2, {});
  assert.ok(first.status >= 500, `the beat fails (${first.status})`);
  store.update = update;
  assert.equal(seen(), before, 'a failed replacement does not mark the computer seen');
  // The beat that finally works marks it seen and hands it its accounts.
  const done = await beatAs(d2, {});
  assert.equal(done.status, 200);
  assert.notEqual(seen(), before, 'the working beat does');
  assert.deepEqual(done.body.accounts, [{id: A, site: 'crm.example.com'}]);
});

test('a wrong proof, or an old computer in another workspace, pairs a new computer and moves nothing', async t => {
  const {store, pair, newCode, beatAs, device: d1} = await harness(t);
  store.run("INSERT INTO workspaces (id,name,created_at) VALUES ('other','Other',?)", new Date().toISOString());
  const foreign = agent.redeemPairing(store, {code: newCode('other'), name: 'Foreign PC'});
  await store.update(s => { s.browserAccounts = [acct(A, d1.agentId), acct(B, foreign.agentId)]; });
  const moved = () => store.read().browserAccounts.map(a => a.deviceId);
  const revoked = id => store.get('SELECT revoked_at FROM agents WHERE id=?', id).revoked_at;
  const cases = {
    'a proof for another code': (code) => ({agentId: d1.agentId, proof: proofOf(d1.secret, 'SOMEOTHERCODE')}),
    'the wrong secret': code => ({agentId: d1.agentId, proof: proofOf('not-the-secret', code)}),
    'no proof': () => ({agentId: d1.agentId}),
    'a proof that is not hex': () => ({agentId: d1.agentId, proof: 'zz'.repeat(32)}),
    'a proof that is not a string': () => ({agentId: d1.agentId, proof: 7}),
    'an unknown computer': code => ({agentId: 'no-such-pc', proof: proofOf(d1.secret, code)}),
    'previous that is not an object': () => 'nope',
    'a computer of another workspace, rightly proved': code => ({agentId: foreign.agentId, proof: proofOf(foreign.secret, code)}),
  };
  for (const [label, make] of Object.entries(cases)) {
    const code = newCode();
    const paired = await pair({code, name: 'New', previous: make(code)});
    assert.equal(paired.status, 201, label);
    assert.equal(paired.body.replaced, false, `${label}: the reply says no proof was taken`);
    assert.notEqual(paired.body.agentId, d1.agentId, label);
    await beatAs(paired.body, {});
    assert.deepEqual(moved(), [d1.agentId, foreign.agentId], `${label}: nothing moved`);
    assert.equal(revoked(d1.agentId), null, `${label}: the old computer stays`);
    assert.equal(revoked(foreign.agentId), null, label);
  }
  // A revoked old computer cannot be replaced either, even with a good proof.
  agent.revokeAgent(store, d1.agentId);
  const code = newCode();
  const paired = await pair({code, name: 'New', previous: {agentId: d1.agentId, proof: proofOf(d1.secret, code)}});
  assert.equal(paired.status, 201);
  assert.equal(paired.body.replaced, false);
  await beatAs(paired.body, {});
  assert.deepEqual(moved(), [d1.agentId, foreign.agentId], 'a revoked computer\'s accounts are not moved');
});

test('a backup carries account names, never a report, and a restore reads every account signed out', async t => {
  const {store, beat, deviceId} = await harness(t);
  await store.update(s => { s.browserAccounts = [acct(A, deviceId, 'CRM'), acct(B, deviceId, 'Billing')]; });
  await beat({accounts: [{id: A, state: 'signed-in', jar: 'MARKER-JAR'}, {id: B, state: 'signed-in'}]});
  const document = JSON.parse(JSON.stringify(exportBackup(store)));
  const row = document.tables.owner_settings.find(r => r.key === 'browser_accounts');
  assert.ok(row, 'the accounts travel');
  assert.deepEqual(JSON.parse(row.value).map(a => Object.keys(a).sort()), Array(2).fill(['deviceId', 'id', 'name', 'site', 'storage']));
  assert.doesNotMatch(JSON.stringify(document), /agent_accounts|MARKER-JAR/);

  const other = await new SqliteStore(path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'agent-account-restore-')), 'state.db'), path.join(os.tmpdir(), `unused-${process.pid}.json`)).init();
  t.after(async () => { await other.close(); });
  // The target already holds a stale report: a restore drops it, so each account reads signed out.
  other.kvSet(`agent_accounts:${deviceId}`, JSON.stringify([{id: A, state: 'signed-in', storage: 'cookies', checkedAt: new Date().toISOString()}]));
  other.kvSet('agent_accounts:another', '[]');
  other.kvSet('agent_features:keep', '[]');
  other.kvSet('agent_replaces:pending', '["old-pc"]');
  importBackup(other, document, {force: true});
  assert.deepEqual(other.read().browserAccounts.map(a => a.name), ['CRM', 'Billing']);
  assert.equal(other.get("SELECT count(*) AS n FROM kv WHERE key LIKE 'agent\\_accounts:%' ESCAPE '\\'").n, 0, 'every report is gone');
  assert.deepEqual(agent.readAccountReports(other, deviceId), []);
  assert.equal(other.kvGet('agent_replaces:pending'), null, 'a re-pair waiting from before the restore is gone with the computers');
  assert.notEqual(other.kvGet('agent_features:keep'), null, 'other kv keys stay');
  const router = createRouter();
  browserAccountRoutes(router, {});
  const out = await router.find('GET', '/api/browser-accounts').route.handler({store: other, actor: {role: 'owner', workspaceId: 'default'}, params: {}});
  assert.deepEqual(out.accounts.map(a => [a.name, a.state, a.checkedAt]), [['CRM', 'signed-out', null], ['Billing', 'signed-out', null]]);
});

test('a re-pair, on the new computer\'s first beat, tells the runs waiting on the old computer\'s pages that they failed, and says it replaced the computer', async t => {
  const {store, pair, newCode, beatAs, device: d1} = await harness(t);
  const at = new Date().toISOString();
  const taskRow = (id, status) => store.run('INSERT INTO agent_tasks (id,agent_id,kind,payload,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', id, d1.agentId, 'browser.action', '{}', status, at, at);
  taskRow('page-queued', 'queued');
  taskRow('page-running', 'running');
  const request = (id, task) => ({id, botId: 'web', botName: 'Web', groupId: 'lab', chatKey: 'web', url: 'https://crm.example.com/', steps: [], kind: 'browser.action', depth: 0, status: 'dispatched', via: 'agent', agentTaskIds: [task], result: null, error: null, createdAt: at, updatedAt: at});
  await store.update(s => {
    s.groups.push({id: 'lab', name: 'Lab', bots: [{id: 'web', name: 'Web'}]});
    s.browserRequests = [request('r-queued', 'page-queued'), request('r-running', 'page-running')];
  });
  const code = newCode();
  const d2 = (await pair({code, name: 'Laptop again', previous: {agentId: d1.agentId, proof: proofOf(d1.secret, code)}})).body;
  assert.deepEqual(store.read().browserRequests.map(r => r.status), ['dispatched', 'dispatched'], 'pairing alone fails nothing');
  assert.equal((await beatAs(d2, {})).status, 200);
  const s = store.read();
  assert.deepEqual(s.browserRequests.map(r => r.status), ['failed', 'failed'], 'no page is left waiting on the replaced computer');
  assert.equal(s.chats.web.filter(m => /browser request failed/.test(m.text)).length, 2, 'each run is told');
  assert.ok(s.events.some(e => /replaced/i.test(e.message) && e.meta?.agentId === d1.agentId), 'the activity log says the old computer was replaced');
});

// ---- A keeper's signed-out finding posts the account's sign-in card (Phase 3, Task 3) ----
const tick = () => new Promise(r => setTimeout(r, 20));
const signinCards = store => (store.read().asks || []).filter(a => a.kind === 'signin');
async function withBot(t, extra = {}) {
  const h = await harness(t);
  const sent = [];
  h.store.notify = async event => { sent.push(event); };
  await h.store.update(s => {
    s.browserAccounts = [acct(A, h.deviceId, 'Sales CRM')];
    s.groups.push({id: 'lab', name: 'Lab', bots: [
      {id: 'idle', name: 'Idle', settings: {}},
      {id: 'web', name: 'Web', settings: {browserAccount: A}},
      {id: 'web2', name: 'Web Two', settings: {browserAccount: A}},
    ]});
    Object.assign(s, extra);
  });
  return {...h, sent};
}
const report = state => ({accounts: [{id: A, state}]});

test('a Not now stamps the account signed out, so the next beat is not a fresh fall', async t => {
  const {store, beat, sent, deviceId} = await withBot(t);
  const {answerSigninFlow} = await import('../src/ask-runs.js');
  await beat(report('signed-in'));
  // The wall held a page: the card was made in the run's path, not by the keeper, so the report still says signed-in.
  const card = await store.update(s => createSigninAsk(s, {botId: 'web', runId: null, chatKey: 'web', account: s.browserAccounts[0], now: new Date().toISOString()}));
  await answerSigninFlow(store, card.id, {signedIn: false});
  assert.deepEqual(agent.readAccountReports(store, deviceId).map(r => r.state), ['signed-out'], 'Not now stamps the finding the card was about');
  // The beat that first carries the sign-out up is not a fresh fall: no second card, no second push.
  await beat(report('signed-out'));
  await tick();
  assert.equal(signinCards(store).length, 1, 'the answered card is the only one');
  assert.equal(signinCards(store)[0].status, 'declined');
  assert.equal(sent.length, 0, 'and nothing is pushed for the echo');
  // A real sign-in, then a genuine sign-out, still makes its card: the stamp does not silence the account.
  await beat(report('signed-in'));
  await beat(report('signed-out'));
  await tick();
  assert.equal(signinCards(store).filter(c => c.status === 'pending').length, 1, 'the next real fall is said');
});

test('an account that goes from signed in to signed out on a beat posts one card and one quiet push', async t => {
  const {store, beat, sent} = await withBot(t);
  await beat(report('signed-in'));
  await tick();
  assert.deepEqual(signinCards(store), [], 'signed in posts nothing');
  assert.equal(sent.length, 0);

  const out = await beat(report('signed-out'));
  assert.equal(out.status, 200);
  assert.deepEqual(out.body.accounts, [{id: A, site: 'crm.example.com'}], 'the beat still answers with its account list');
  await tick();
  const cards = signinCards(store);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].accountId, A);
  assert.equal(cards[0].botId, 'web', 'the first bot that signs in as the account');
  assert.equal(cards[0].status, 'pending');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'signin');
  assert.equal(sent[0].urgent, false, 'a quiet push');
  assert.equal(sent[0].title, 'Sign in to crm.example.com');
  assert.equal(sent[0].route, '#bot/web');
  assert.ok((store.read().chats.web || []).some(m => m.id === askLineId(cards[0])), 'the card is in the bot\'s chat');

  await beat(report('signed-out'));
  await beat(report('signed-out'));
  await tick();
  assert.equal(signinCards(store).length, 1, 'a third beat still signed out makes nothing more');
  assert.equal(sent.length, 1, 'and pushes nothing more');
});

test('signing in and out again while a card is still open reuses it and pushes nothing new', async t => {
  const {store, beat, sent} = await withBot(t);
  await beat(report('signed-in'));
  await beat(report('signed-out'));
  await tick();
  await beat(report('signed-in'));
  await beat(report('signed-out'));
  await tick();
  assert.equal(signinCards(store).length, 1, 'one card per account');
  assert.equal(sent.length, 1);
});

test('a first report of signed out, a new account or one after a restore, posts nothing', async t => {
  const {store, beat, deviceId, sent} = await withBot(t);
  // A new account: no stored entry yet.
  assert.deepEqual(agent.readAccountReports(store, deviceId), []);
  assert.equal((await beat(report('signed-out'))).status, 200);
  await tick();
  assert.deepEqual(signinCards(store), [], 'the first report is signed out, so there is no change to tell');
  assert.equal(sent.length, 0);
  // A restore drops every report, so the account's next report is a first one again. This is a real restore of a real
  // export, not a hand-cleared key: the drop has to come from `importBackup` itself (handoff §6.2 #40).
  await beat(report('signed-in'));
  assert.equal(agent.readAccountReports(store, deviceId).length, 1, 'the account has a report before the restore');
  const document = JSON.parse(JSON.stringify(exportBackup(store)));
  store.transaction(() => {
    for (const table of ['users', 'agents', 'group_runs', 'group_messages', 'agent_tasks']) store.run(`DELETE FROM ${table}`);
  });
  importBackup(store, document, {force: true});
  assert.deepEqual(agent.readAccountReports(store, deviceId), [], 'the restore dropped every account report');
  // With no report, the next signed-out finding is a first one, not a fall — which is what decides whether the keeper
  // posts a card. Checked at the seam that makes the decision, with the account adopted back onto the restored device.
  await store.update(s => { s.browserAccounts = [acct(A, deviceId, 'Sales CRM')]; });
  assert.deepEqual(agent.recordAccountReports(store, deviceId, [{id: A, state: 'signed-out'}]), [], 'a first finding after a restore is not a fall');
  // And a fall from a real signed-in finding still is, so the rule did not just stop telling anyone.
  agent.recordAccountReports(store, deviceId, [{id: A, state: 'signed-in'}]);
  assert.deepEqual(agent.recordAccountReports(store, deviceId, [{id: A, state: 'signed-out'}]).map(f => f.id), [A], 'a real fall is still told');
});

test('a restored jar found lost after a restart posts the card: unknown, then signed out', async t => {
  const {store, beat, sent} = await withBot(t);
  await beat(report('unknown'));
  await tick();
  assert.deepEqual(signinCards(store), [], 'unknown alone is not a finding');
  await beat({accounts: [{id: A, state: 'signed-out', lost: true}]});
  await tick();
  assert.equal(signinCards(store).length, 1);
  assert.equal(signinCards(store)[0].accountId, A);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'signin');
});

test('an account no bot signs in as posts nothing', async t => {
  const {store, beat, deviceId, sent} = await withBot(t);
  await store.update(s => { for (const b of s.groups.find(g => g.id === 'lab').bots) b.settings = {}; });
  await beat(report('signed-in'));
  const out = await beat(report('signed-out'));
  assert.equal(out.status, 200);
  await tick();
  assert.deepEqual(signinCards(store), []);
  assert.equal(sent.length, 0);
  assert.equal(agent.readAccountReports(store, deviceId)[0].state, 'signed-out', 'the finding itself is still kept');
});

test('a card that cannot be posted does not fail the beat', async t => {
  const {store, beat, sent} = await withBot(t);
  await beat(report('signed-in'));
  store.notify = async () => { throw new Error('push down'); };
  const logged = [];
  const orig = console.error;
  console.error = (...a) => { logged.push(a.join(' ')); };
  t.after(() => { console.error = orig; });
  const out = await beat(report('signed-out'));
  await tick();
  assert.equal(out.status, 200, 'the beat goes through');
  assert.ok(out.body.accounts, 'with its account list in the reply');
  assert.equal(signinCards(store).length, 1, 'the card was made; only its push failed');
  assert.deepEqual(sent, [], 'the notifier was called and threw, so nothing was delivered');
  assert.ok(logged.some(l => /push down/.test(l)), 'and the failure is logged');

  // The write that makes the card itself fails: logged as `Sign-in card:`, the beat still answers.
  await store.update(s => { s.asks = []; delete s.signinPending; });
  await beat(report('signed-in'));
  const update = store.update.bind(store);
  store.update = fn => { store.update = update; return Promise.reject(new Error('disk full')); };
  const failed = await beat(report('signed-out'));
  assert.equal(failed.status, 200);
  assert.ok(failed.body.accounts);
  assert.ok(logged.some(l => /Sign-in card:.*disk full/.test(l)), 'logged as Sign-in card:');
});
