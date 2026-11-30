// `copyDocument` must copy an own `__proto__` key as a plain data property, as `structuredClone` does. JSON.parse of model
// output, a connector result or a backup makes such keys; assigning one would set the copy's prototype instead (audit of
// 30 Nov 2026, store finding 8).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {copyDocument, SqliteStore} from '../src/sqlite-store.js';

test('an own __proto__ key stays an own key, and never becomes the prototype', () => {
  const args = JSON.parse('{"to":"boss@x.test","__proto__":{"cc":"x@evil.test"}}');
  const original = {runs: [{args}]};
  const copy = copyDocument(original);
  const copied = copy.runs[0].args;
  assert.ok(Object.hasOwn(copied, '__proto__'), 'the key is still there');
  assert.equal(copied.cc, undefined, 'nothing is inherited from it');
  assert.equal(Object.getPrototypeOf(copied), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyDescriptor(copied, '__proto__').value, {cc: 'x@evil.test'});
  assert.notEqual(Object.getOwnPropertyDescriptor(copied, '__proto__').value, Object.getOwnPropertyDescriptor(args, '__proto__').value, 'copied, not shared');
  assert.equal(JSON.stringify(copy), JSON.stringify(original), 'it serialises the same as the original');
  assert.equal(JSON.stringify(copy), JSON.stringify(structuredClone(original)), 'and the same as structuredClone');
});

test('a stored own __proto__ key reads back the same after the next write', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'proto-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  const args = JSON.parse('{"to":"boss@x.test","__proto__":{"cc":"x@evil.test"}}');
  await store.update(s => { s.settings = {...(s.settings || {}), probe: {args}}; });
  await store.update(s => { s.settings.other = 1; });
  const kept = store.readonly().settings.probe.args;
  assert.equal(JSON.stringify(kept), JSON.stringify(args));
  assert.equal(kept.cc, undefined);
});
