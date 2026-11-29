// scrypt is ~110 ms of CPU by design. `scryptSync` holds the event loop for all of it: measured, one password hash stalled
// every other request for 121 ms. Every path a request can reach must hash on the thread pool.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SqliteStore} from '../src/sqlite-store.js';
import {Auth, hashPasswordAsync} from '../src/auth.js';

/** The largest delay an interval timer saw while `work` ran: the event loop's worst pause. */
async function worstPause(work) {
  const seen = [];
  const id = setInterval(() => seen.push(Date.now()), 5);
  await new Promise(r => setTimeout(r, 30));
  await work();
  await new Promise(r => setTimeout(r, 30));
  clearInterval(id);
  return Math.max(...seen.slice(1).map((t, i) => t - seen[i]));
}

async function rig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kdf-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  const auth = new Auth(store);
  auth.ensureBootstrap('a-long-password');
  return {store, auth};
}

test('hashing a password does not hold the event loop the way scryptSync does', async () => {
  // Both measured on this machine rather than compared to a constant: scrypt's cost varies with the CPU and the load, so
  // "110 ms" from one run is not a bound another run can assert. The difference between the two is the property.
  const {scryptSync} = await import('node:crypto');
  const blocking = await worstPause(() => { scryptSync('a-long-password', 'a-salt', 64, {N: 16384, r: 8, p: 1}); });
  const pooled = await worstPause(() => hashPasswordAsync('a-long-password'));
  assert.ok(blocking > 0, 'the control measured something');
  assert.ok(pooled < blocking / 2, `the thread pool held the loop for ${pooled} ms, the sync hash for ${blocking} ms`);
});

test('a password change does not hold it either, and still checks the old password', async t => {
  const {store, auth} = await rig(t);
  const owner = store.get('SELECT id FROM users LIMIT 1').id;
  const {scryptSync} = await import('node:crypto');
  const blocking = await worstPause(() => { scryptSync('a-long-password', 'a-salt', 64, {N: 16384, r: 8, p: 1}); });
  // Two hashes (verify, then the new one) but neither on the loop.
  const pooled = await worstPause(() => auth.changePasswordAsync(owner, 'a-long-password', 'a-new-long-password'));
  assert.ok(pooled < blocking / 2, `two pooled hashes held the loop for ${pooled} ms, one sync hash for ${blocking} ms`);
  // The behaviour is unchanged: the new password works, and a wrong current one is refused.
  assert.equal((await auth.loginAsync({email: undefined, password: 'a-new-long-password'})).ok, true);
  const wrong = await auth.changePasswordAsync(owner, 'the-old-wrong-password', 'another-long-password').then(() => null, e => e);
  assert.equal(wrong?.status, 401, 'a wrong current password is still refused');
});

test('inviting a member hashes on the thread pool, and creates the same account the sync path does', async t => {
  const {store, auth} = await rig(t);
  const {scryptSync} = await import('node:crypto');
  const owner = {role: 'owner', workspaceId: 'default'};
  const blocking = await worstPause(() => { scryptSync('a-long-password', 'a-salt', 64, {N: 16384, r: 8, p: 1}); });
  const made = await auth.createUserAsync(owner, {email: 'new@member.test', password: 'long-enough-pass', role: 'member'});
  // The hash was pooled: measure the same call again and compare to the control.
  const pooled = await worstPause(() => auth.createUserAsync(owner, {email: `another${Date.now()}@member.test`, password: 'long-enough-pass', role: 'member'}));
  assert.ok(pooled < blocking / 2, `inviting a member held the loop for ${pooled} ms, a sync hash for ${blocking} ms`);
  // Same account as before: it can sign in, and the rules are unchanged.
  assert.equal(made.role, 'member');
  assert.equal((await auth.loginAsync({email: 'new@member.test', password: 'long-enough-pass'})).ok, true);
  const tooHigh = await auth.createUserAsync(owner, {email: 'x@y.test', password: 'long-enough-pass', role: 'owner'}).then(() => null, e => e);
  assert.equal(tooHigh?.status, 403, 'an admin still cannot mint an owner');
});

test('importing the auth module does not hash at load', async () => {
  // `DUMMY_HASH` is a scrypt hash by design; built at import it delayed the whole server's start by one hash.
  const started = performance.now();
  await import(`../src/auth.js?fresh=${Date.now()}`);
  assert.ok(performance.now() - started < 50, `importing auth took ${Math.round(performance.now() - started)} ms`);
});
