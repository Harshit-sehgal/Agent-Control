// `shared/locks.js` and `shared/errors.js` are the two pure modules with no owning test — every other module that uses them
// was covered, but a change to either would go unnoticed until a smoke failed. Both have rules worth pinning.
import test from 'node:test';
import assert from 'node:assert/strict';
import {withLocalLock} from '../shared/locks.js';
import {fail} from '../shared/errors.js';

/** Node 24's `navigator` is a getter, so a plain assignment throws: swap it through a property descriptor instead. */
function withNavigator(value, run) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {value, configurable: true, writable: true});
  return Promise.resolve().then(run).finally(() => {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else delete globalThis.navigator;
  });
}

/** A Web Locks stand-in: one exclusive holder per name, later requests queued behind earlier ones, exactly as the API does. */
function fakeLocks() {
  const tails = new Map();
  const request = (name, options, fn) => {
    const previous = tails.get(name) || Promise.resolve();
    let release;
    const mine = new Promise(resolve => { release = resolve; });
    tails.set(name, previous.then(() => mine));
    return previous.then(() => fn()).finally(() => release());
  };
  return {request, active: () => tails.size};
}

test('the lock refuses a browser without Web Locks, with one sentence, before running the callback', async () => {
  // A browser with no Web Locks: `navigator` exists, the `locks` API does not.
  await withNavigator({}, async () => {
    let ran = false;
    const error = await withLocalLock('state', async () => { ran = true; }).then(() => null, e => e);
    assert.equal(error?.status, 503);
    assert.match(error.message, /cannot safely coordinate updates across tabs/);
    assert.equal(ran, false, 'the callback never runs without a lock');
  });
});

test('one exclusive holder per name: a second call waits for the first to finish', async () => {
  await withNavigator({locks: fakeLocks()}, async () => {
    const order = [];
    let release;
    const first = withLocalLock('state', async () => {
      order.push('first-in');
      await new Promise(resolve => { release = resolve; });
      order.push('first-out');
      return 'a';
    });
    const second = withLocalLock('state', async () => { order.push('second'); return 'b'; });
    // The second has not started while the first holds the lock.
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(order, ['first-in']);
    release();
    assert.deepEqual(await Promise.all([first, second]), ['a', 'b']);
    assert.deepEqual(order, ['first-in', 'first-out', 'second']);
  });
});

test('a failure inside the callback is rethrown after the lock is released, so the next call still runs', async () => {
  await withNavigator({locks: fakeLocks()}, async () => {
    const failed = withLocalLock('state', async () => { throw new Error('save failed'); }).then(() => null, e => e);
    const next = withLocalLock('state', async () => 'after');
    const [error, value] = await Promise.all([failed, next]);
    // Node 24's LockManager keeps a lock held for ever when the callback rejects, so the error is captured and rethrown
    // outside it: the failure reaches the caller AND the next request still gets the lock.
    assert.equal(error?.message, 'save failed');
    assert.equal(value, 'after');
  });
});

test('a different name is a different lock, so two chats do not block each other', async () => {
  await withNavigator({locks: fakeLocks()}, async () => {
    let release;
    const held = withLocalLock('state', async () => { await new Promise(resolve => { release = resolve; }); return 'held'; });
    // Another name runs now, while `state` is busy.
    assert.equal(await withLocalLock('other', async () => 'free'), 'free');
    release();
    assert.equal(await held, 'held');
  });
});

test('fail carries the status the dispatcher sends, and stays an Error', () => {
  const plain = (() => { try { fail('Nope.'); } catch (e) { return e; } })();
  assert.ok(plain instanceof Error);
  assert.equal(plain.message, 'Nope.');
  assert.equal(plain.status, 400, 'the default is a bad request');
  const gone = (() => { try { fail('Not found.', 404); } catch (e) { return e; } })();
  assert.equal(gone.status, 404);
  const conflict = (() => { try { fail('Taken.', 409); } catch (e) { return e; } })();
  assert.equal(conflict.status, 409);
});
