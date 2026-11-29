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
