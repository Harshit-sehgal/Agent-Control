// Handoff §6.2: a run whose resume write fails stays `awaiting_ask` for ever today. The ask sweep retries it, so the
// failure costs a delay, not a run parked until the workspace is reset.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {orphanedRuns} from '../shared/asks.js';
import {expirePendingAsks} from '../src/ask-runs.js';
import {company, model, ask as startRun} from './run-fixture.js';

const run = (over = {}) => ({id: 'r1', status: 'awaiting_ask', askIds: ['a1'], chatKey: 'atlas', groupId: 'home', ...over});
const ask = (over = {}) => ({id: 'a1', status: 'pending', ...over});

test('a parked run whose asks are all answered is an orphan; one still waiting on a pending ask is not', () => {
  assert.deepEqual(orphanedRuns({groupRuns: [run()], asks: [ask()]}), [], 'a pending ask holds it');
  assert.deepEqual(orphanedRuns({groupRuns: [run()], asks: [ask({status: 'allowed'})]}).map(r => r.id), ['r1'], 'answered');
  assert.deepEqual(orphanedRuns({groupRuns: [run()], asks: [ask({status: 'declined'})]}).map(r => r.id), ['r1'], 'declined');
  assert.deepEqual(orphanedRuns({groupRuns: [run()], asks: []}).map(r => r.id), ['r1'], 'its ask is gone');
  assert.deepEqual(orphanedRuns({groupRuns: [run({askIds: []})], asks: []}).map(r => r.id), ['r1'], 'no asks at all');
  // A run waiting on two asks waits while either is pending.
  assert.deepEqual(orphanedRuns({groupRuns: [run({askIds: ['a1', 'a2']})], asks: [ask({id: 'a1', status: 'allowed'}), ask({id: 'a2'})]}), [], 'one still pending');
  assert.deepEqual(orphanedRuns({groupRuns: [run({askIds: ['a1', 'a2']})], asks: [ask({id: 'a1', status: 'allowed'}), ask({id: 'a2', status: 'declined'})]}).map(r => r.id), ['r1']);
  // Only `awaiting_ask` is the sweep's business.
  for (const status of ['running', 'queued', 'awaiting_browser', 'awaiting_plan', 'completed', 'interrupted']) {
    assert.deepEqual(orphanedRuns({groupRuns: [run({status})], asks: [ask({status: 'allowed'})]}), [], status);
  }
});

test('the ask sweep carries an orphaned run on instead of leaving it parked', async t => {
  const {store, ids} = await company(t);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ask-orphan-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  store.run("INSERT OR IGNORE INTO workspaces (id,name,created_at) VALUES ('default','Primary workspace',?)", new Date().toISOString());
  const {executor} = model({});
  // A real run that parked on a question, then the question was answered and the resume write failed: the run is still
  // `awaiting_ask` with an answered ask. Written through the fixture so every column the store binds is real.
  const started = await startRun(store, {message: 'Do the thing', to: ids.atlas, executor});
  await store.update(s => {
    const run = s.groupRuns.find(r => r.id === started.id);
    run.status = 'awaiting_ask';
    run.askIds = ['a1'];
    s.asks = [{id: 'a1', botId: ids.atlas, runId: run.id, chatKey: 'atlas', action: 'send', target: 'https://x.test', detail: 'send it', status: 'allowed', scope: 'once', createdAt: new Date().toISOString(), answeredAt: new Date().toISOString()}];
  });
  const parked = store.read().groupRuns.find(r => r.id === started.id);
  assert.deepEqual(orphanedRuns(store.read()).map(r => r.id), [parked.id]);
  const out = await expirePendingAsks(store, {now: new Date().toISOString(), executor});
  assert.deepEqual(out.retryRunIds, [parked.id]);
  assert.notEqual(store.read().groupRuns.find(r => r.id === parked.id).status, 'awaiting_ask', 'the run went on');
});
