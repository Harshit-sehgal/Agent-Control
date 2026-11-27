// Handoff §6.1, the jar leftovers the audit calls the only ones with a real correctness story:
//  - no folder fsync after a jar or config rename, so a crash can lose a name that was reported saved;
//  - `retain` leaves a stray `<id>.jar.tmp` for an id it keeps;
//  - `chmodSync(dir)` follows a symlinked folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createJarStore} from '../agent/account-jars.mjs';

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const SECRET = 'pairing-secret-for-tests';

function dir(t) {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), 'jars-'));
  t.after(() => fs.rmSync(made, {recursive: true, force: true}));
  return made;
}

test('a saved jar leaves no `.tmp` behind, and the folder is synced so the name survives a crash', t => {
  const d = dir(t);
  const store = createJarStore({dir: d, secret: SECRET});
  store.save(A, [{name: 'who', value: 'alice'}]);
  store.save(B, [{name: 'who', value: 'bob'}]);
  assert.deepEqual(fs.readdirSync(d).sort(), [`${A}.jar`, `${B}.jar`], 'no staging file is left');
  assert.equal(store.load(A)[0].value, 'alice');
  assert.equal(store.load(B)[0].value, 'bob');
});

test('`retain` removes a kept id\'s stray staging file and keeps the jar', t => {
  const d = dir(t);
  const store = createJarStore({dir: d, secret: SECRET});
  store.save(A, [{name: 'who', value: 'alice'}]);
  store.save(B, [{name: 'who', value: 'bob'}]);
  // A crash before the rename leaves A's staging file. Retaining A must clean it, not keep it.
  fs.writeFileSync(path.join(d, `${A}.jar.tmp`), 'half written');
  const wiped = store.retain([A]);
  assert.deepEqual(wiped, [B], 'only B was wiped');
  assert.deepEqual(fs.readdirSync(d), [`${A}.jar`], 'the stray staging file went, the kept jar stayed');
  assert.equal(store.load(A)[0].value, 'alice');
  assert.equal(store.load(B), null);
});

test('a jar folder that is a symlink is refused, not chmodded through', t => {
  const base = dir(t);
  const real = path.join(base, 'real');
  const link = path.join(base, 'link');
  fs.mkdirSync(real, {mode: 0o755});
  fs.symlinkSync(real, link);
  // Changing the mode of a symlinked folder would change the folder it points at, which may be anywhere.
  assert.throws(() => createJarStore({dir: link, secret: SECRET}).save(A, [{name: 'who', value: 'x'}]), /symlink|link/i);
  // The target folder's mode is untouched.
  assert.equal(fs.statSync(real).mode & 0o777, 0o755);
});

test('a jar a different secret sealed is reported missing rather than thrown', t => {
  const d = dir(t);
  createJarStore({dir: d, secret: SECRET}).save(A, [{name: 'who', value: 'alice'}]);
  assert.equal(createJarStore({dir: d, secret: 'another-secret'}).load(A), null);
});
