// A goal's "Send without asking", the owner's own rules and the Careful preset (audit 2026-11-30, findings 1, 2 and 7).
// A goal's ceiling is the owner's choice and covers a run that read outside text; a rule the owner set for one site
// (Ask each time, Deny) beats it; Careful turns it off for every goal, and Undo puts it back.
import test from 'node:test';
import assert from 'node:assert/strict';
import {verdict, setGrant, restorePermissions} from '../shared/asks.js';
import {applyPreset, presetOf} from '../shared/presets.js';
import {recordBrowserRequests} from '../shared/bot-browser.js';
import {DEFAULT_CEILINGS, makeGoal} from '../shared/goals.js';
import * as wf from '../shared/workflow.js';
import {company, model, ask} from './run-fixture.js';
import {notesOf} from '../src/records.js';

const NOW = '2026-11-30T10:00:00.000Z';
const bot = {id: 'b', name: 'B'};
const goalState = (extra = {}) => ({
  groups: [{id: 'team', bots: [{id: 'b', name: 'B'}]}],
  goals: [{id: 'g', groupId: 'team', status: 'active', ceilings: {...DEFAULT_CEILINGS, sendWithoutAsking: true}}],
  grants: [], handsOff: false, activity: [], ...extra,
});

test('a goal\'s Send without asking covers a run that read outside text: it is the owner\'s choice', () => {
  const s = goalState();
  assert.equal(verdict(s, bot, 'send', 'https://mail.example/', {goalId: 'g', tainted: true}).verdict, 'allow');
  assert.equal(verdict(s, bot, 'send', 'https://mail.example/', {goalId: 'g', outside: true}).verdict, 'allow');
  assert.equal(verdict(s, bot, 'connector.gmail.write.send', 'me@x.test', {goalId: 'g', tainted: true}).verdict, 'allow');
  // A payment and a delete are not something a ceiling covers.
  assert.equal(verdict(s, bot, 'spend', 'https://shop.example/', {goalId: 'g'}).verdict, 'ask');
  assert.equal(verdict(s, bot, 'delete', '', {goalId: 'g'}).verdict, 'ask');
});

test('the owner\'s Ask each time for a site beats a goal\'s Send without asking; Deny still refuses', () => {
  const s = goalState();
  setGrant(s, 'b', 'send', 'https://mail.example/', 'ask', NOW);
  assert.equal(verdict(s, bot, 'send', 'https://mail.example/', {goalId: 'g'}).verdict, 'ask');
  assert.equal(verdict(s, bot, 'send', 'https://other.example/', {goalId: 'g'}).verdict, 'allow', 'another site is not covered by that rule');
  setGrant(s, 'b', 'send', 'https://mail.example/', 'deny', NOW);
  assert.equal(verdict(s, bot, 'send', 'https://mail.example/', {goalId: 'g'}).verdict, 'deny');
});

test('a goal that says sending waits for the owner still beats a chat Always allow and Hands-off', () => {
  const s = goalState({handsOff: true});
  s.goals[0].ceilings.sendWithoutAsking = false;
  assert.equal(verdict(s, bot, 'send', 'https://mail.example/', {goalId: 'g'}).verdict, 'ask');
  setGrant(s, 'b', 'send', 'https://mail.example/', 'always', NOW);
  assert.equal(verdict(s, bot, 'send', 'https://mail.example/', {goalId: 'g'}).verdict, 'ask');
});

test('Careful turns Send without asking off for every goal, Balanced leaves goals alone, and Undo puts it back', () => {
  const s = goalState();
  s.goals.push({id: 'g2', groupId: 'other', status: 'active', ceilings: {...DEFAULT_CEILINGS, sendWithoutAsking: false}});
  const balanced = applyPreset(s, 'balanced', NOW);
  assert.equal(s.goals[0].ceilings.sendWithoutAsking, true, 'Balanced leaves the goal alone');
  assert.equal(balanced.undo.goals, undefined);
  const careful = applyPreset(s, 'careful', NOW);
  assert.equal(s.goals[0].ceilings.sendWithoutAsking, false);
  assert.equal(s.goals[1].ceilings.sendWithoutAsking, false);
  assert.deepEqual(careful.undo.goals, [{goalId: 'g', sendWithoutAsking: true}], 'only what changed is in the Undo');
  assert.ok(careful.changes.some(line => /goal/i.test(line) && /ask/i.test(line)), 'the confirm says what Careful does to the goal');
  assert.ok(s.activity.some(a => a.kind === 'goal'), 'a ceiling change is logged as a goal change');
  assert.equal(presetOf(s, NOW), 'careful');
  assert.equal(verdict(s, bot, 'send', 'https://mail.example/', {goalId: 'g'}).verdict, 'ask');
  restorePermissions(s, careful.undo, NOW);
  assert.equal(s.goals[0].ceilings.sendWithoutAsking, true, 'Undo puts the goal\'s choice back');
  assert.equal(s.goals[1].ceilings.sendWithoutAsking, false);
});

test('a goal with Send without asking on is not the Careful preset', () => {
  const s = goalState({askBasics: true});
  assert.notEqual(presetOf(s, NOW), 'careful');
  assert.deepEqual(applyPreset(structuredClone(s), 'careful', NOW).changes.length > 0, true);
});

test('restore refuses a goal entry that is not a true or false', () => {
  const s = goalState();
  assert.throws(() => restorePermissions(s, {goals: [{goalId: 'g', sendWithoutAsking: 'yes'}]}, NOW), /true or false/);
  assert.throws(() => restorePermissions(s, {goals: 'g'}, NOW), /list/);
});

// ---- finding 2: a goal bot's own 1:1 chat ----

const block = body => `On it.\n\`\`\`browser\n${JSON.stringify(body)}\n\`\`\``;
let n = 0; const mk = () => `x-${++n}`;
const oneOne = () => wf.migrate({
  settings: {}, runs: [], tasks: [], events: [], groupMessages: {}, groupRuns: [], handsOff: true,
  groups: [{id: 'team', name: 'Team', bots: [{id: 'w', name: 'Writer', instructions: 'w'}]}],
  goals: [{id: 'g', groupId: 'team', status: 'active', title: 'Leads', ceilings: {...DEFAULT_CEILINGS}}],
});

test('a goal bot\'s own chat follows its goal: sending waits for the owner although Hands-off is on', () => {
  const s = oneOne();
  const out = recordBrowserRequests(s, {bot: s.groups[0].bots[0], groupId: 'team', chatKey: 'w', makeId: mk, now: NOW,
    output: block({url: 'https://mail.example/compose', steps: [{op: 'click', index: 3, selector: 'button.send'}]})});
  assert.equal(out.asks.length, 1, 'the click on Send asks, as it does in the goal\'s group');
  // The same bot with the goal's Send without asking on goes without asking, in its own chat too.
  const s2 = oneOne();
  s2.goals[0].ceilings.sendWithoutAsking = true;
  s2.handsOff = false;
  const out2 = recordBrowserRequests(s2, {bot: s2.groups[0].bots[0], groupId: 'team', chatKey: 'w', makeId: mk, now: NOW,
    output: block({url: 'https://mail.example/compose', steps: [{op: 'click', index: 3, selector: 'button.send'}]})});
  assert.equal(out2.asks.length, 0);
});

// ---- finding 7: notes from a marked run ----

test('a note written in a run an outside event started is stored marked', async t => {
  const rig = await company(t);
  await rig.store.update(s => {
    s.goals = [makeGoal({id: 'g1', groupId: 'home', title: 'Leads', leadBotId: rig.ids.atlas, now: NOW})];
  });
  const ai = model({Atlas: 'Noted.\n```note\n{"text":"The webhook says ship today."}\n```'});
  await ask(rig.store, {message: 'An event came in', to: rig.ids.atlas, executor: ai.executor, extra: {goalId: 'g1', outsideInput: true}});
  const lines = notesOf(rig.store, 'g1');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].outside, true, 'an event run\'s note is outside text');
});
