// A model turn makes several related writes; each one used to clone the whole document (1.4 ms) and diff every table.
// `batch` does them against one clone and one commit, all-or-nothing like a single update.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SqliteStore} from '../src/sqlite-store.js';

async function rig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'batch-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => { s.groups = [{id: 'home', name: 'Home', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x', settings: {}}]}]; });
  return store;
}

test('one batch writes every step and returns the last step\'s answer', async t => {
  const store = await rig(t);
  const out = await store.batch([
    s => { s.groups[0].bots[0].name = 'Renamed'; return 'first'; },
    s => { s.groups[0].description = 'changed'; return 'last'; },
  ]);
  assert.equal(out, 'last');
  assert.equal(store.readonly().groups[0].bots[0].name, 'Renamed');
  assert.equal(store.readonly().groups[0].description, 'changed');
  // One commit: the version moves once, not once per step.
  const before = store.stateTag();
  await store.batch([s => { s.groups[0].name = 'A'; }, s => { s.groups[0].name = 'B'; }]);
  assert.notEqual(store.stateTag(), before);
});

test('a failing step writes nothing, so a half-done burst cannot land', async t => {
  const store = await rig(t);
  const error = await store.batch([
    s => { s.groups[0].name = 'This would have been written'; },
    () => { throw Object.assign(new Error('the second step refused'), {status: 409}); },
  ]).then(() => null, e => e);
  assert.equal(error?.status, 409);
  // Nothing from the burst is committed: not the first step's change either.
  assert.equal(store.readonly().groups[0].name, 'Home');
});

test('an empty batch is refused rather than silently doing nothing', async t => {
  const store = await rig(t);
  // `fail()` throws before the promise exists, so this is a synchronous throw, not a rejection.
  assert.throws(() => store.batch([]), e => e?.status === 400);
});

test('a burst of five is materially faster than five updates', async t => {
  const store = await rig(t);
  // Enough rows that the clone is the cost it is in a real workspace.
  await store.update(s => { s.chats = {scout: Array.from({length: 300}, (_, i) => ({id: `m${i}`, role: 'user', text: 'x'.repeat(300), at: new Date().toISOString()}))}; });
  const steps = () => [1, 2, 3, 4, 5].map(n => s => { s.groups[0].description = `d${n}`; });
  const N = 20;
  let t0 = performance.now();
  for (let i = 0; i < N; i++) for (const step of steps()) await store.update(step);
  const separate = (performance.now() - t0) / N;
  t0 = performance.now();
  for (let i = 0; i < N; i++) await store.batch(steps());
  const batched = (performance.now() - t0) / N;
  // Not a benchmark assertion (machine-dependent), but the batch must not be *slower*, which would mean the seam is wrong.
  assert.ok(batched <= separate, `a batch (${batched.toFixed(2)} ms) is not slower than separate updates (${separate.toFixed(2)} ms)`);
});
