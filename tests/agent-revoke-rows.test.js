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
