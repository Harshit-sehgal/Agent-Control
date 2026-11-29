// A goal's kept blueprint versions live in `goal_versions`, not in the state document: each is a whole blueprint, and 50 of
// them per goal meant every store update re-serialised half a megabyte of them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SqliteStore} from '../src/sqlite-store.js';
import {keepVersion, versionOf, versionsOf, versionIndex, MAX_VERSIONS} from '../src/goal-versions.js';

const dir = async t => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'versions-'));
  t.after(() => fs.rm(d, {recursive: true, force: true}));
  return await new SqliteStore(path.join(d, 'state.db'), path.join(d, 'state.json')).init();
};
const doc = n => ({goal: {title: `v${n}`}, roles: [{key: 'lead', job: 'x'.repeat(400)}], playbooks: [], lanes: [], collections: []});

test('a version keeps its document in the table and returns only its number and when', async t => {
  const store = await dir(t);
  const out = keepVersion(store, 'g1', {version: 1, blueprint: doc(1), at: '2026-11-01T00:00:00.000Z'});
  assert.deepEqual(Object.keys(out).sort(), ['at', 'version'], 'the record carries no document');
  assert.deepEqual(versionOf(store, 'g1', 1), {blueprint: doc(1)});
  // A number nothing kept is null, so a Restore says "not kept any more" rather than restoring nothing.
  assert.equal(versionOf(store, 'g1', 99), null);
  assert.equal(versionOf(store, 'other', 1), null);
});

test('the newest MAX_VERSIONS are kept and the rest dropped, and the list is newest first', async t => {
  const store = await dir(t);
  for (let n = 1; n <= MAX_VERSIONS + 5; n++) keepVersion(store, 'g1', {version: n, blueprint: doc(n)});
  const kept = versionsOf(store, 'g1');
  assert.equal(kept.length, MAX_VERSIONS);
  assert.equal(kept[0].version, MAX_VERSIONS + 5, 'newest first');
  assert.equal(kept.at(-1).version, 6, 'the oldest five are gone');
  assert.equal(versionOf(store, 'g1', 1), null, 'a dropped version cannot be restored');
  assert.ok(versionOf(store, 'g1', MAX_VERSIONS + 5), 'the newest can');
});

test('keeping the same number twice replaces it rather than adding a row', async t => {
  const store = await dir(t);
  keepVersion(store, 'g1', {version: 1, blueprint: doc(1)});
  keepVersion(store, 'g1', {version: 1, blueprint: doc(2)});
  assert.equal(versionsOf(store, 'g1').length, 1);
  assert.deepEqual(versionOf(store, 'g1', 1), {blueprint: doc(2)}, 'the later document wins');
});

test('the state record reads as {version, at} whatever it came from', () => {
  // An older document carried the whole blueprint in each entry; the page only ever needs the number and when.
  assert.deepEqual(versionIndex([{version: 2, at: 'x', blueprint: doc(2)}, {version: 1, at: 'y', blueprint: doc(1)}]),
    [{version: 2, at: 'x'}, {version: 1, at: 'y'}]);
  assert.deepEqual(versionIndex([3, 2]), [{version: 3}, {version: 2}]);
  assert.deepEqual(versionIndex(null), []);
});

test('a version with no goal or a bad number is refused, not written', async t => {
  const store = await dir(t);
  assert.throws(() => keepVersion(store, '', {version: 1, blueprint: doc(1)}), e => e.status === 400);
  assert.throws(() => keepVersion(store, 'g1', {version: 0, blueprint: doc(1)}), e => e.status === 400);
  assert.throws(() => keepVersion(store, 'g1', {version: 1.5, blueprint: doc(1)}), e => e.status === 400);
  assert.equal(versionsOf(store, 'g1').length, 0);
});
