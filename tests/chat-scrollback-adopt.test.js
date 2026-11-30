// Messages loaded by scrolling up stay on screen through later polls (a 304 too) until the owner leaves the chat (audit
// of 30 Nov 2026, store finding 3). `adopt` is what a poll runs, so it is tested here.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createOutbox} from '../shared/chats.js';

const ids = (from, n) => Array.from({length: n}, (_, i) => ({id: `m${from + i}`, role: 'user', text: `line ${from + i}`}));

test('the open chat keeps the older messages it loaded when the next poll comes', () => {
  const ob = createOutbox(async () => {});
  const window = ids(250, 50), older = ids(150, 100);
  let messages = {scout: [...older, ...window]};
  messages = ob.adopt({scout: window}, messages, ob.beginFetch(), 'scout');
  assert.equal(messages.scout.length, 150);
  assert.equal(messages.scout[0].id, 'm150');
  // A 304 hands the same snapshot back: still there.
  messages = ob.adopt({scout: window}, messages, ob.beginFetch(), 'scout');
  assert.equal(messages.scout.length, 150);
});

test('when newer messages arrive the window slides, and the loaded ones stay in order', () => {
  const ob = createOutbox(async () => {});
  let messages = {scout: [...ids(150, 100), ...ids(250, 50)]};
  messages = ob.adopt({scout: ids(255, 50)}, messages, ob.beginFetch(), 'scout');
  assert.equal(messages.scout[0].id, 'm150');
  assert.equal(messages.scout.at(-1).id, 'm304');
  assert.equal(messages.scout.length, 155);
  assert.equal(new Set(messages.scout.map(m => m.id)).size, 155, 'no message twice');
});

test('a chat the owner left goes back to the window, and a cleared or unrelated chat keeps nothing old', () => {
  const ob = createOutbox(async () => {});
  const window = ids(250, 50);
  const left = ob.adopt({scout: window}, {scout: [...ids(150, 100), ...window]}, ob.beginFetch(), 'other');
  assert.equal(left.scout.length, 50, 'left: the window only');
  const cleared = ob.adopt({}, {scout: [...ids(150, 100), ...window]}, ob.beginFetch(), 'scout');
  assert.equal(cleared.scout, undefined, 'a cleared chat shows nothing');
  // The window no longer overlaps what was loaded (far more arrived since): nothing to anchor the old block to.
  const gap = ob.adopt({scout: ids(900, 50)}, {scout: [...ids(150, 100), ...window]}, ob.beginFetch(), 'scout');
  assert.equal(gap.scout[0].id, 'm900');
});
