// Spec §4.3: the capability card tells a bot what it can do. What only the owner changes (account names, primitives,
// the team) goes in `tools`, a stable key before the cache breakpoint; what changes on its own (budget left, drafts
// waiting, a signed-out account) goes after the head, so the Anthropic cache head stays byte-stable.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createEnvelope} from '../shared/coordination.js';
import {STABLE_KEYS} from '../src/ai.js';
import {capabilityCard, goalHead} from '../shared/goals.js';

const bot = {id: 'scout', name: 'Scout', instructions: 'Find leads.', permissions: []};
const run = {id: 'r1', groupId: 'home', recipients: ['scout'], chatKey: 'scout', input: 'Find leads', maxSteps: 12};
const goal = {
  id: 'g1', groupId: 'home', title: 'Find leads', status: 'active', ceilings: {sendWithoutAsking: false},
  metrics: [{name: 'leads', target: 50, unit: 'rows'}],
  lanes: {mail: {account: 'sales@studio.test', channel: 'email', gap: {minMs: 300000, maxMs: 900000}, cap: 10}},
  playbooks: [{key: 'qualify', steps: [{role: 'scout', message: 'Qualify a lead.'}]}],
};

test('the stable half names the account, the lanes and the primitives: what only the owner changes', () => {
  const card = capabilityCard(goal);
  // It goes in `tools`, a STABLE_KEYS entry, so it sits before the cache breakpoint.
  assert.ok(STABLE_KEYS.includes('tools'));
  assert.match(card.accounts, /sales@studio\.test/);
  assert.match(card.lanes, /mail/);
  assert.match(card.goal, /Find leads/);
  // The stable half never carries a number that changes on its own.
  assert.doesNotMatch(JSON.stringify(card), /budget|left|draft|waiting/i);
});

test('the volatile half carries the numbers that change: budget, drafts, a signed-out account', () => {
  const head = goalHead(goal, {used: {modelRuns: 12, tokens: 3400}, counts: {outboxDrafts: 3, timersPending: 1}, signedOut: ['sales@studio.test']});
  assert.match(head.budget, /88/);
  assert.match(head.headline, /3 drafts/);
  assert.match(head.headline, /sales@studio\.test/);
});

test('a goal\'s envelope carries its stable card in `tools` and its numbers after the head', () => {
  const env = createEnvelope({run, bot, goal});
  assert.ok(env.tools?.goal, 'the capability card is in the stable key');
  assert.match(env.tools.goal.goal, /Find leads/);
  assert.match(env.tools.goal.accounts, /sales@studio\.test/);
  // The volatile half is not a stable key, so it lands after the cache breakpoint.
  assert.equal(STABLE_KEYS.includes('goalNow'), false);
  assert.ok(env.goalNow, 'the day\'s numbers are in the envelope');
  // The stable head is unchanged when only the volatile numbers change.
  const a = createEnvelope({run, bot, goal: {...goal, byDay: {'2026-11-27': {modelRuns: 1, tokens: 10}}}});
  const b = createEnvelope({run, bot, goal: {...goal, byDay: {'2026-11-27': {modelRuns: 90, tokens: 999}}}});
  assert.deepEqual(a.tools, b.tools, 'the stable half is byte-identical whatever today\'s numbers are');
});

test('a plain chat with no goal carries neither', () => {
  const env = createEnvelope({run, bot});
  assert.equal(env.tools?.goal, undefined);
  assert.equal(env.goalNow, undefined);
});
