// Spec §9.1: a role appends a line to its goal's notebook from its own turn. These run a real group run with a goal and a
// scripted model whose reply carries a `note` block, then read the notebook back through the same `notesOf` the page and the
// stand-up use.
import test from 'node:test';
import assert from 'node:assert/strict';
import {company, model, ask} from './run-fixture.js';
import {notesOf} from '../src/records.js';
import {makeGoal} from '../shared/goals.js';

const NOW = '2026-11-29T10:00:00.000Z';

/** A company with one active goal on `home`, so a run can carry its id. */
async function withGoal(t) {
  const rig = await company(t);
  await rig.store.update(s => {
    s.goals = [makeGoal({id: 'g1', groupId: 'home', title: 'Leads', leadBotId: rig.ids.atlas, now: NOW})];
    for (const bot of s.groups.find(g => g.id === 'home').bots) bot.settings = {...(bot.settings || {}), lead: bot.id === rig.ids.atlas};
  });
  return rig;
}

test('a bot\'s `note` block lands in its goal\'s notebook, and never in the chat text', async t => {
  const {store, ids} = await withGoal(t);
  const ai = model({Atlas: 'Quotes came in 12% apart this week.\n```note\n{"text":"Supplier A quotes 12% less than B."}\n```'});
  await ask(store, {message: 'Check the quotes', to: ids.atlas, executor: ai.executor, extra: {goalId: 'g1'}});
  const lines = notesOf(store, 'g1');
  assert.equal(lines.length, 1, 'one line was kept');
  assert.match(lines[0].text, /Supplier A quotes 12% less than B/);
  assert.equal(lines[0].outside, undefined, 'a run that read nothing outside writes an inside line');
  // The chat shows the sentence, not the block.
  const chat = (store.read().groupMessages?.home || []).map(m => m.text).join('\n');
  assert.match(chat, /12% apart/);
  assert.doesNotMatch(chat, /```note/, 'the block is never chat text');
});

test('a line written in a run that read outside text carries the outside mark', async t => {
  const {store, ids} = await withGoal(t);
  // A page block and a note in one reply: by the time the line is written the run has asked for outside content, so the
  // line cannot later approve, grant or auto-apply anything.
  const reply = 'Reading it now.\n```browser\n{"url":"https://supplier-a.example/quote"}\n```\n```note\n{"text":"Their page says quotes are valid for 7 days."}\n```';
  const ai = model({Atlas: reply});
  await ask(store, {message: 'Check their page', to: ids.atlas, executor: ai.executor, extra: {goalId: 'g1'}});
  const lines = notesOf(store, 'g1');
  assert.ok(lines.length >= 1, 'the line was kept');
  assert.equal(lines[0].outside, true, 'a line from a run that read outside text is marked');
});

test('a reply with no note block writes nothing', async t => {
  const {store, ids} = await withGoal(t);
  const ai = model({Atlas: 'All done, nothing to record.'});
  await ask(store, {message: 'Say hello', to: ids.atlas, executor: ai.executor, extra: {goalId: 'g1'}});
  assert.deepEqual(notesOf(store, 'g1'), []);
});
