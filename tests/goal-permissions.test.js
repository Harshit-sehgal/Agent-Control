// Spec §8.2: "Hands-off does not reach a goal's lanes. A goal sends without asking only if its ceilings say so (default
// off), whatever the workspace's Hands-off switch says. For a run with a `goalId`, the goal's "no" also overrides any
// Always allow the bot already holds from chat."
import test from 'node:test';
import assert from 'node:assert/strict';
import {verdict} from '../shared/asks.js';
import {DEFAULT_CEILINGS} from '../shared/goals.js';

const bot = {id: 'scout', name: 'Scout'};
const target = 'https://mail.test';
/** A workspace with Hands-off on and an Always allow for this bot on this site, which is the strongest case chat gives. */
const permissive = (goalId = 'g1') => ({
  handsOff: true,
  // The bot must be on the roster: `grantFor` refuses a grant for a bot that is not there, which is the fail-closed rule.
  groups: [{id: 'home', name: 'Home', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x'}]}, {id: 'other', name: 'Other', description: '', bots: []}],
  asks: [],
  grants: [{botId: 'scout', action: 'send', scope: 'https://mail.test', choice: 'always', at: '2026-11-01T00:00:00.000Z'}],
  goals: [{id: 'g1', groupId: 'home', title: 'Leads', status: 'active', ceilings: DEFAULT_CEILINGS}, {id: 'g2', groupId: 'other', title: 'Open', status: 'active', ceilings: {...DEFAULT_CEILINGS, sendWithoutAsking: true}}],
  ...(goalId === null ? {} : {goalId}),
});

test('Hands-off and an Always allow do not let a goal send: the default ceiling asks', () => {
  const state = permissive();
  // A plain chat run keeps today's rules: Hands-off covers it.
  assert.equal(verdict(state, bot, 'send', target).verdict, 'allow');
  // The same run inside a goal, whose ceilings say nothing about sending without asking, must ask.
  const goalRun = verdict(state, bot, 'send', target, {goalId: 'g1'});
  assert.equal(goalRun.verdict, 'ask', 'the goal\'s default "no" beats both Hands-off and the chat grant');
});

test('a goal whose ceilings say so may send without asking, and only that goal', () => {
  const state = permissive();
  assert.equal(verdict(state, bot, 'send', target, {goalId: 'g2'}).verdict, 'allow');
  // Its neighbour still asks.
  assert.equal(verdict(state, bot, 'send', target, {goalId: 'g1'}).verdict, 'ask');
});

test('a goal never widens a Deny, a payment or a delete', () => {
  const state = permissive();
  // A Deny always wins, in a goal or out of it.
  state.grants.push({botId: 'scout', action: 'send', scope: 'https://deny.test', choice: 'deny', at: '2026-11-01T00:00:00.000Z'});
  assert.equal(verdict(state, bot, 'send', 'https://deny.test', {goalId: 'g2'}).verdict, 'deny');
  // A payment asks every time, whatever a goal's ceilings say (`spend` is not something Hands-off covers).
  assert.equal(verdict(state, bot, 'spend', target, {goalId: 'g2'}).verdict, 'ask');
  // And a send on the denied site stays denied, not merely asked.
  assert.equal(verdict(state, bot, 'send', 'https://deny.test', {goalId: 'g1'}).verdict, 'deny');
  // A delete asks every time too.
  assert.equal(verdict(state, bot, 'delete', target, {goalId: 'g2'}).verdict, 'ask');
});

test('a goal does not change a plain chat, a read, or the basic kit', () => {
  const state = permissive();
  state.grants = [];
  // A plain send with Hands-off on is still Hands-off.
  assert.equal(verdict(state, bot, 'send', target).verdict, 'allow');
  // A read is basic access and needs no answer.
  assert.equal(verdict(state, bot, 'browser.use', target, {goalId: 'g1'}).verdict, 'allow');
  // The basic kit is never asked about.
  assert.equal(verdict(state, bot, 'bot.create', '', {goalId: 'g1'}).verdict, 'allow');
  // A goal whose ceilings allow sending does not open reads it would otherwise ask about.
  const guarded = {...state, askBasics: true};
  assert.equal(verdict(guarded, bot, 'browser.use', target, {goalId: 'g2'}).verdict, 'ask');
});
