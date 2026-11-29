// `read()` deep-clones the whole document: measured at 686 KB and **1.26 ms**, which was two thirds of the request time of
// every route that reads a field. `readonly()` hands out the cached document instead, and is safe only where the caller
// provably does not write into it. This pins both halves: the fast path is really the same document, and the callers that
// do mutate still get a private copy.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SqliteStore} from '../src/sqlite-store.js';

async function rig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'readonly-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => { s.groups = [{id: 'home', name: 'Home', description: '', bots: []}]; });
  return store;
}

test('readonly() is the same document (no clone) and read() is a private copy', async t => {
  const store = await rig(t);
  assert.equal(store.readonly(), store.peek(), 'readonly is the cached document, not a copy');
  assert.notEqual(store.read(), store.peek(), 'read() is a copy');
  // A caller that writes into a read() result cannot reach the store; one that writes into readonly() can, which is
  // exactly why it is opt-in.
  const copy = store.read();
  copy.groups[0].name = 'changed by a copy';
  assert.equal(store.peek().groups[0].name, 'Home', 'a read() copy is private');
});

test('a write replaces the cache, so a readonly() holder keeps the document it read', async t => {
  const store = await rig(t);
  const before = store.readonly();
  await store.update(s => { s.groups[0].name = 'Renamed'; });
  // The contract in the comment: every update replaces the cache rather than changing the old object, so a holder of the
  // previous document stays consistent — it does not see the write, and is not half-updated by it.
  assert.equal(before.groups[0].name, 'Home');
  assert.equal(store.readonly().groups[0].name, 'Renamed');
  assert.notEqual(store.readonly(), before);
});

test('every caller that hands a request to finishBrowserRequest keeps read()', async () => {
  // The general rule the two takeovers are one case of: `finishBrowserRequest` settles the request it is given, so any
  // function that passes a request to it must hold a private copy. Written as a source check so a new caller cannot make
  // the same mistake quietly — the suite caught three of these one at a time.
  const {readFileSync} = await import('node:fs');
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
  const source = readFileSync(path.join(root, 'src/bot-browser.js'), 'utf8');
  // Every function body that calls `finishBrowserRequest(store, request, …)`.
  for (const m of source.matchAll(/finishBrowserRequest\(store,\s*(request|done|row)[,)]/g)) {
    const at = m.index;
    // The nearest preceding lookup of that name, in the same function.
    const before = source.slice(Math.max(0, at - 4000), at);
    const lookup = [...before.matchAll(new RegExp(`const ${m[1]} = \\(?([\\w.$]*)\\.(readonly|read)\\(\\)`, 'g'))].at(-1);
    if (lookup) assert.equal(lookup[2], 'read', `${m[1]} passed to finishBrowserRequest must come from read()`);
  }
});

test('the takeover callers use read(), because they hand the request on', async () => {
  // This is the case the suite caught: `beginTakeover` and `handBackTakeover` pass the request object to the live view and
  // to `finishBrowserRequest`, so they must not hold the cached document.
  const {readFileSync} = await import('node:fs');
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
  const browser = readFileSync(path.join(root, 'src/bot-browser.js'), 'utf8');
  for (const fn of ['beginTakeover', 'handBackTakeover']) {
    const body = browser.slice(browser.indexOf(`export async function ${fn}`), browser.indexOf(`export async function ${fn}`) + 2000);
    assert.match(body, /store\.read\(\)\.browserRequests/, `${fn} keeps a private copy of the request`);
  }
});

test('the write path\'s copy is as good as structuredClone for this document, and much cheaper', async () => {
  // Every queued update clones the document first, so this copy is on the hot path. It must copy every container a step
  // could hold — a step that mutates what it was given must not reach the cache — while sharing the immutable leaves.
  const {copyDocument} = await import('../src/sqlite-store.js');
  const doc = {
    version: 1, guard: {paused: false, at: 't'},
    groups: [{id: 'home', name: 'Home', bots: [{id: 'b', settings: {lead: true, reportsTo: null}}]}],
    chats: {b: [{id: 'm1', role: 'user', text: 'x', at: 't'}, {id: 'm2', role: 'bot', text: 'y', at: 't'}]},
    goals: [{id: 'g', ceilings: {bots: 2}, metrics: [{name: 'm', target: 5}]}],
    settings: {retention: {events: 30}},
  };
  const copy = copyDocument(doc);
  assert.deepEqual(copy, doc, 'the same value');
  // Nothing that holds rows is shared with the original.
  copy.chats.b[0].text = 'changed';
  copy.groups[0].bots[0].settings.lead = false;
  copy.goals[0].metrics[0].target = 99;
  copy.settings.retention.events = 1;
  assert.equal(doc.chats.b[0].text, 'x');
  assert.equal(doc.groups[0].bots[0].settings.lead, true);
  assert.equal(doc.goals[0].metrics[0].target, 5);
  assert.equal(doc.settings.retention.events, 30);
  assert.notEqual(copy.chats.b, doc.chats.b, 'the array itself is copied, so a push cannot reach the original');
  // A value the platform copier is needed for still works rather than being shared.
  const withDate = copyDocument({at: new Date('2026-11-29T00:00:00.000Z'), list: [new Date(0)]});
  assert.ok(withDate.at instanceof Date && withDate.at.getTime() === Date.parse('2026-11-29T00:00:00.000Z'));
  // And it is the cheaper one: a deep clone of a chat-shaped document is the cost a write pays.
  const big = {chats: {b: Array.from({length: 300}, (_, i) => ({id: `m${i}`, role: 'user', text: 'x'.repeat(300), at: 't'}))}};
  const N = 50;
  let t0 = performance.now();
  for (let i = 0; i < N; i++) structuredClone(big);
  const platform = (performance.now() - t0) / N;
  t0 = performance.now();
  for (let i = 0; i < N; i++) copyDocument(big);
  const ours = (performance.now() - t0) / N;
  assert.ok(ours <= platform, `the copy (${ours.toFixed(2)} ms) is not slower than structuredClone (${platform.toFixed(2)} ms)`);
});
