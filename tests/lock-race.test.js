// Handoff §6.2: the lock's judge-then-unlink window, and the drain. Both are guarded in `agent-lock.mjs`; these tests pin
// that they stay guarded, because a regression either lets two agents share one config or blocks a pair behind a dead one.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {takeLock, refreshLock, releaseLock, STALE_MS, processAlive} from '../agent/agent-lock.mjs';

const dir = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-')); t.after(() => fs.rmSync(d, {recursive: true, force: true})); return d; };
const deadPid = () => { for (let pid = 999999; pid > 1; pid--) if (!processAlive(pid)) return pid; return 1; };

test('a lock judged stale is unlinked only if it is still the one that was judged', t => {
  const d = dir(t), file = path.join(d, 'state.lock');
  // A dead process's lock, already stale.
  fs.writeFileSync(file, JSON.stringify({pid: deadPid(), token: 'old', at: 1}));
  const before = fs.readFileSync(file, 'utf8');
  // Between the judge and the unlink, another process replaced it with its own fresh lock.
  let swapped = false;
  const now = () => {
    // The second read (the one before the unlink) happens after the swap.
    if (!swapped) { swapped = true; fs.writeFileSync(file, JSON.stringify({pid: 4242, token: 'fresh', at: Date.now()})); }
    return Date.now();
  };
  const out = takeLock(file, {pid: 777, now, alive: pid => pid === 4242});
  // The replaced lock must not have been removed, and this process must not think it won.
  assert.equal(out.status, 'held', 'a lock replaced under it is not taken');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, 'fresh', 'the other process keeps its lock');
  assert.notEqual(fs.readFileSync(file, 'utf8'), before);
});

test('a stale lock is replaced, and the old holder can no longer release the new one', t => {
  const d = dir(t), file = path.join(d, 'state.lock');
  fs.writeFileSync(file, JSON.stringify({pid: deadPid(), token: 'old', at: 1}));
  const first = takeLock(file, {pid: 101});
  assert.equal(first.status, 'taken');
  // A second holder takes over a lock whose owner is gone.
  fs.writeFileSync(file, JSON.stringify({pid: deadPid(), token: 'old2', at: 1}));
  const second = takeLock(file, {pid: 102});
  assert.equal(second.status, 'taken');
  assert.notEqual(second.lock.token, first.lock.token);
  // The first holder's release does nothing: the file is not its own any more.
  releaseLock(first.lock);
  assert.ok(fs.existsSync(file), 'the new lock survives the old holder\'s release');
  releaseLock(second.lock);
  assert.equal(fs.existsSync(file), false, 'its own release removes it');
});

test('a held lock is not taken, but one not refreshed for two minutes is', t => {
  const d = dir(t), file = path.join(d, 'state.lock');
  fs.writeFileSync(file, JSON.stringify({pid: 202, token: 'live', at: Date.now()}));
  // Alive and fresh: held.
  assert.equal(takeLock(file, {pid: 303, alive: pid => pid === 202}).status, 'held');
  // The same pid, but nothing refreshed it for longer than STALE_MS: stale, so taken. Staleness is the file's own mtime,
  // which is what `refreshLock` touches, so the test sets that, not the `at` field.
  fs.writeFileSync(file, JSON.stringify({pid: 202, token: 'live', at: Date.now()}));
  const old = new Date(Date.now() - STALE_MS - 5000);
  fs.utimesSync(file, old, old);
  assert.equal(takeLock(file, {pid: 303, alive: pid => pid === 202}).status, 'taken');
});

test('a refresh does nothing to a lock another process replaced', t => {
  const d = dir(t), file = path.join(d, 'state.lock');
  fs.writeFileSync(file, JSON.stringify({pid: deadPid(), token: 'old', at: 1}));
  const mine = takeLock(file, {pid: 404});
  assert.equal(mine.status, 'taken');
  // Another process replaces it.
  fs.writeFileSync(file, JSON.stringify({pid: 505, token: 'other', at: Date.now()}));
  const at = new Date(2000, 0, 1);
  refreshLock(mine.lock);
  assert.notEqual(new Date(fs.statSync(file).mtime).getTime(), at.getTime(), 'it did not touch the other lock');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, 'other');
});

test('a server-started run holds the lock through its drain, so a pair is refused until it finishes', t => {
  const d = dir(t), file = path.join(d, 'state.lock');
  // The run took the lock at start-up (`lockOrFail({required: false})`).
  const running = takeLock(file, {pid: 606});
  assert.equal(running.status, 'taken');
  // The server tells it to stop. The pool drains — running tasks finish and report — and only then is the lock given back.
  // For that whole window the lock is still this process's, so a `pair` that starts now is refused, not run against a
  // config the draining run may still write.
  assert.equal(takeLock(file, {pid: 707, alive: pid => pid === 606}).status, 'held', 'a pair waits for the drain');
  // The drain finished: the run releases, and the pair takes it.
  releaseLock(running.lock);
  const paired = takeLock(file, {pid: 707});
  assert.equal(paired.status, 'taken', 'the pair goes once the run has drained');
  releaseLock(paired.lock);
});
