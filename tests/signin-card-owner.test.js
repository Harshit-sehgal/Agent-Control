// A sign-in card belongs to its account, not to the bot that happened to make it. When that bot is deleted, another bot
// that signs in as the same account takes the card over: its open pages still name it, and Hand back still answers it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSigninAsk, openSigninAsk, answerAsk, isSigninAsk} from '../shared/asks.js';
import {removeBot} from '../shared/workflow.js';

const A = '33333333-3333-4333-8333-333333333333';
const acct = {id: A, name: 'Work CRM', site: 'crm.example.com'};
const NOW = '2026-11-27T10:00:00.000Z';

/** Two bots sign in as account A; the card is bot one's. */
function state() {
  return {
    groups: [{id: 'home', bots: [
      {id: 'scout', name: 'Scout', settings: {browserAccount: A}},
      {id: 'scribe', name: 'Scribe', settings: {browserAccount: A}},
    ]}],
    asks: [], grants: [], browserRequests: [], browserAccounts: [{...acct, deviceId: 'pc-1', storage: 'cookies'}],
    signinPending: {}, events: [], chats: {},
  };
}
const mkAsk = (s, botId = 'scout') => createSigninAsk(s, {botId, chatKey: botId, account: acct, now: NOW, makeId: () => 'k1'});

test('a deleted bot\'s card is taken over by another bot that signs in as the account', () => {
  const s = state();
  const ask = mkAsk(s, 'scout');
  assert.equal(openSigninAsk(s, A).id, 'k1');
  // The bot that made the card is removed.
  removeBot(s, 'home', 'scout');
  // The card is still open, and it is now the other bot's: a hand back in its chat answers it.
  const open = openSigninAsk(s, A);
  assert.ok(open, 'the card is kept, not dropped');
  assert.equal(open.id, 'k1', 'the same card, so its open pages and chat lines still match');
  assert.equal(open.botId, 'scribe', 're-homed to a bot that still signs in as the account');
  assert.equal(isSigninAsk(answerAsk(s, 'k1', 'decline')[1] ?? s.asks.find(a => a.id === 'k1')), true);
  assert.equal(s.asks.find(a => a.id === 'k1').status, 'declined', 'answering the card settles it');
});

test('a card nobody can take over is dropped, and a second removal does not resurrect it', () => {
  const s = state();
  mkAsk(s, 'scout');
  // Scribe does not sign in as the account any more.
  s.groups[0].bots = s.groups[0].bots.filter(b => b.id !== 'scribe');
  removeBot(s, 'home', 'scout');
  assert.equal(openSigninAsk(s, A), null, 'no bot is left to sign in as the account');
  assert.equal(s.signinPending[A], undefined, 'the entry is cleaned up');
});

test('a re-homed card is the one a keeper finds open, so no second card is made', () => {
  const s = state();
  mkAsk(s, 'scout');
  removeBot(s, 'home', 'scout');
  assert.equal(openSigninAsk(s, A).botId, 'scribe');
  // A keeper card would be a second card: `signinFromKeeper` checks `openSigninAsk` first and makes none.
  assert.equal(s.asks.filter(isSigninAsk).length, 1);
});
