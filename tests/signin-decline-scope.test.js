// Handoff §6.2: the per-account decline scope was pinned only by an end-to-end test. This is the unit proof: a
// sign-in decline is kept for the account it was about, so the next wall on that account goes to the bot, and another
// account on the same run is still carded.
import test from 'node:test';
import assert from 'node:assert/strict';
import {signinDeclined, SIGNIN_ASK} from '../shared/asks.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const run = declinedAsks => ({id: 'r1', declinedAsks});

test('a declined sign-in is remembered for its own account, not for the whole run', () => {
  const r = run([{action: SIGNIN_ASK, scope: A}]);
  assert.equal(signinDeclined(r, A), true, 'that account stays declined for the rest of the run');
  assert.equal(signinDeclined(r, B), false, 'another account on the same run still gets its own card');
  // No account at all is never a decline: the guard needs an id to match.
  assert.equal(signinDeclined(r, ''), false);
  assert.equal(signinDeclined(r, null), false);
  assert.equal(signinDeclined(null, A), false);
  assert.equal(signinDeclined({}, A), false);
});

test('a decline of another action never suppresses a sign-in card', () => {
  const r = run([{action: 'send', scope: A}, {action: 'post', scope: B}]);
  assert.equal(signinDeclined(r, A), false);
  assert.equal(signinDeclined(r, B), false);
  // A run whose declines are exactly the account's is the one that is suppressed.
  assert.equal(signinDeclined(run([{action: SIGNIN_ASK, scope: A}, {action: 'send', scope: B}]), A), true);
});

test('the run keeps a bounded history, and a later account is still matched', () => {
  const many = Array.from({length: 60}, (_, i) => ({action: SIGNIN_ASK, scope: `id-${i}`}));
  const r = run(many.slice(-50));
  assert.equal(signinDeclined(r, 'id-59'), true, 'the newest entry is kept');
  assert.equal(signinDeclined(r, 'id-0'), false, 'the oldest was dropped');
});
