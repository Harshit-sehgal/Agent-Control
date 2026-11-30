// While the owner holds a takeover of a bot's tab, the page the bot was waiting on is parked on the device until the hand
// back. Its ten-minute deadline must not run out under the owner: it is pushed on while they drive, so it still has its
// full wait when they hand back.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as agent from '../src/agent.js';
import {SqliteStore} from '../src/sqlite-store.js';
import * as browser from '../src/bot-browser.js';

async function harness(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'takeover-deadline-'));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  t.after(async () => { await store.close(); await fs.rm(dir, {recursive: true, force: true}); });
  store.run("INSERT INTO workspaces (id,name,created_at) VALUES ('default','Primary workspace',?)", new Date().toISOString());
  agent.attachVault(store, path.join(dir, 'state.json'));
  const {code} = agent.createPairing(store, 'default', {});
  const {agentId} = agent.redeemPairing(store, {code, name: 'Laptop', permissions: ['browser.capture']});
  agent.touchAgent(store, agentId);
  const {task} = agent.enqueueAgentTask(store, agentId, {kind: 'browser.capture', payload: {url: 'https://example.com'}});
  const past = Date.now() - 1000;
  await store.update(s => {
    s.groups = [{id: 'lab', name: 'Lab', bots: [{id: 'web', name: 'Web', instructions: 'x'}]}];
    s.browserRequests = [{id: 'br1', status: 'dispatched', via: 'agent', kind: 'browser.action', url: 'https://example.com', steps: [], botId: 'web', botName: 'Web', chatKey: 'web', depth: 0, agentTaskIds: [task.id], notAfter: past, updatedAt: new Date().toISOString()}];
  });
  return {store, task};
}

test('a page parked under the owner\'s takeover is not failed when its deadline passes; its deadline moves on', async t => {
  const {store, task} = await harness(t);
  const asked = [];
  const hub = {isDriving: (ws, botId) => { asked.push([ws, botId]); return true; }};
  const now = Date.now();
  assert.equal(await browser.expireBrowserTasks(store, {}, now, {hub}), 0, 'nothing expired while the owner drives');
  assert.deepEqual(asked, [['default', 'web']], 'asked about this bot in the computer\'s own workspace');
  const request = store.read().browserRequests[0];
  assert.equal(request.status, 'dispatched');
  assert.ok(request.notAfter >= now + browser.BROWSER_WAIT_MS, 'the deadline restarts, so the hand back still has the full wait');
  assert.equal(store.get('SELECT status FROM agent_tasks WHERE id=?', task.id).status, 'queued');
});

test('without a takeover, the same page fails at its deadline as before', async t => {
  const {store} = await harness(t);
  const hub = {isDriving: () => false};
  assert.equal(await browser.expireBrowserTasks(store, {}, Date.now(), {hub}), 1);
  assert.equal(store.read().browserRequests[0].status, 'failed');
  assert.match(store.read().browserRequests[0].error, /did not open the page in time/);
});
