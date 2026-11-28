// Handoff §6.1: a revoked computer's `agent_accounts:` and `agent_features:` rows survived, so a later paired computer
// could read another one's account states, and a re-pair could carry stale features. Revoking must drop them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as agent from '../src/agent.js';
import {SqliteStore} from '../src/sqlite-store.js';

async function rig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'revoke-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  agent.attachVault(store, path.join(dir, 'state.json'));
  store.run("INSERT OR IGNORE INTO workspaces (id,name,created_at) VALUES ('default','Primary workspace',?)", new Date().toISOString());
  const {code} = agent.createPairing(store, 'default', {});
  const device = agent.redeemPairing(store, {code, name: 'Desk', permissions: ['browser.capture']});
  return {store, agentId: device.agentId};
}

test('revoking a computer drops what it reported about its accounts and what it can do', async t => {
  const {store, agentId} = await rig(t);
  // The computer holds an account, and has told the server about it and about its features.
  await store.update(s => { s.browserAccounts = [{id: 'a1', name: 'CRM', site: 'crm.example.com', deviceId: agentId, storage: 'cookies'}]; });
  agent.recordAccountReports(store, agentId, [{id: 'a1', state: 'signed-in', storage: 'cookies'}]);
  store.run('INSERT OR REPLACE INTO kv (key,value) VALUES (?,?)', `agent_features:${agentId}`, JSON.stringify(['browser-accounts-v1']));
  assert.ok(store.get('SELECT value FROM kv WHERE key=?', `agent_accounts:${agentId}`));
  assert.ok(store.get('SELECT value FROM kv WHERE key=?', `agent_features:${agentId}`));

  agent.revokeAgent(store, agentId);
  assert.equal(store.get('SELECT value FROM kv WHERE key=?', `agent_accounts:${agentId}`), undefined, 'its account states are gone');
  assert.equal(store.get('SELECT value FROM kv WHERE key=?', `agent_features:${agentId}`), undefined, 'so are its features');
  // The agent row itself stays, with its revocation time, so the owner sees it was revoked.
  const row = store.get('SELECT revoked_at, status FROM agents WHERE id=?', agentId);
  assert.ok(row.revoked_at);
  assert.equal(row.status, 'revoked');
});

test('a revoked computer is not read as holding an account any more', async t => {
  const {store, agentId} = await rig(t);
  const {code} = agent.createPairing(store, 'default', {});
  const other = agent.redeemPairing(store, {code, name: 'Laptop', permissions: ['browser.capture']});
  await store.update(s => { s.browserAccounts = [{id: 'a1', name: 'CRM', site: 'crm.example.com', deviceId: agentId, storage: 'cookies'}]; });
  agent.recordAccountReports(store, agentId, [{id: 'a1', state: 'signed-in', storage: 'cookies'}]);
  agent.revokeAgent(store, agentId);
  // The other computer's own report is what reads, so the revoked one's sign-in state cannot show on it.
  assert.deepEqual(agent.readAccountReports(store, other.agentId), []);
});

test('revoking tells the live hub at once: the computer stops serving the view before its poll goes stale', async t => {
  const {store, agentId} = await rig(t);
  const {browserLive, createLiveHub} = await import('../src/browser-live.js');
  const {revokeAgentFinishingPages} = await import('../src/bot-browser.js');
  // A private hub, as the routes would wire it, so the test sees only its own devices.
  const hub = createLiveHub();
  // The computer polls, so it is the workspace's live device and the one that polled last.
  hub.agentSync('default', agentId, {});
  hub.agentSync('other', agentId, {});
  assert.equal(hub.agentLive('default', agentId), true);
  assert.equal(hub.agentId('default'), agentId);
  // The revoke path the route and a re-pair both come through, told the hub it serves.
  await revokeAgentFinishingPages(store, agentId, {}, hub);
  assert.equal(hub.agentLive('default', agentId), false, 'its space is gone, not waiting out the poll freshness');
  assert.equal(hub.agentLive('other', agentId), false, 'in every workspace it polled in');
  assert.equal(hub.agentId('default'), null, 'and it is no longer the computer that polled last');
  // The process's own singleton is the hub the route passes when nobody names one, and the drop reaches it too.
  browserLive.agentSync('default', agentId, {});
  await revokeAgentFinishingPages(store, agentId);
  assert.equal(browserLive.agentLive('default', agentId), false);
  browserLive.close();
  hub.close();
});

test('a refusal is answered in the view\'s own shape, and registers no viewer', async t => {
  const {createLiveHub} = await import('../src/browser-live.js');
  const hub = createLiveHub();
  // Nobody has polled: the refusal says so through the same keys a real view uses.
  const out = hub.refused('default', 'web', {agentId: null, notice: 'This bot\'s browser account is on a computer that is not available.'});
  assert.deepEqual(out, {botId: 'web', agent: false, seq: 0, changed: false, notice: 'This bot\'s browser account is on a computer that is not available.'});
  assert.equal(hub.agentId('default'), null, 'asking for a refused view creates nothing');
  assert.throws(() => hub.refused('default', 'web', {agentId: null}), /needs its notice/);
  hub.close();
});
