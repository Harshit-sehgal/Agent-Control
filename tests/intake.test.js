// Spec §4.1: intake. One sentence becomes one Apply card naming the services, their rules and the team. It restates the
// goal, lists the defaults it assumed, asks at most three questions on one card, picks a pattern, and drafts a blueprint.
// It never grants: the Apply is the only way its accounts, lanes and ceilings take effect.
import test from 'node:test';
import assert from 'node:assert/strict';
import {intake, INTAKE_QUESTIONS, MAX_QUESTIONS, PATTERNS, matchPattern, restate, assumedDefaults} from '../shared/intake.js';

test('a sentence is restated as a goal, and its gaps are filled with listed defaults', () => {
  const out = intake('find 20 qualified leads a week on crm.example.com');
  assert.equal(out.ok, true);
  assert.match(out.restated, /leads/i, 'the goal is restated in the owner\'s terms');
  // Every default is listed, so the card can say what was assumed rather than hiding it.
  assert.ok(out.assumed.length >= 2);
  for (const a of out.assumed) {
    assert.equal(typeof a.what, 'string');
    assert.equal(typeof a.value, 'string');
  }
  assert.ok(out.assumed.some(a => /time zone|approve/i.test(`${a.what} ${a.value}`)));
});

test('at most three questions ride on one card', () => {
  assert.equal(MAX_QUESTIONS, 3);
  assert.ok(INTAKE_QUESTIONS.length <= MAX_QUESTIONS, 'the card carries at most three');
  assert.ok(INTAKE_QUESTIONS.length >= 1);
  for (const q of INTAKE_QUESTIONS) {
    assert.equal(typeof q.key, 'string');
    assert.equal(typeof q.ask, 'string');
    assert.ok(Array.isArray(q.options) || q.free === true, 'each is a choice or a free answer');
  }
  // A sentence with everything answered asks nothing. `approval` is always worth asking until it is answered, because it is
  // the one answer that decides whether a send waits.
  const full = intake('find 20 leads a week on crm.example.com', {site: 'crm.example.com', times: '09:00', approval: 'Yes, every send'});
  assert.deepEqual(full.questions, []);
  // Without that answer it asks exactly one question, never more than three.
  const partly = intake('find 20 leads a week on crm.example.com', {site: 'crm.example.com', times: '09:00'});
  assert.deepEqual(partly.questions.map(q => q.key), ['approval']);
});

test('a pattern is picked from the sentence, and it is one of the spec\'s', () => {
  assert.equal(matchPattern('watch the price of a chair'), 'monitor');
  assert.equal(matchPattern('find 20 qualified leads'), 'outreach');
  assert.equal(matchPattern('summarise my inbox every morning'), 'digest');
  assert.equal(matchPattern('triage support mail'), 'triage');
  assert.equal(matchPattern('keep my repo tidy'), 'upkeep');
  assert.equal(matchPattern('something nobody planned for'), 'custom', 'an unknown sentence is custom, never guessed at');
  assert.ok(PATTERNS.includes('monitor') && PATTERNS.includes('outreach') && PATTERNS.includes('digest'));
  // The pattern is named on the card, so the owner sees the shape it chose.
  const out = intake('watch the price of a chair on shop.example.com');
  assert.equal(out.pattern, 'monitor');
});

test('the draft is a blueprint and a set of ceilings, and neither grants anything', () => {
  const out = intake('find 20 qualified leads a week on crm.example.com');
  assert.ok(out.blueprint && Array.isArray(out.blueprint.roles));
  assert.ok(out.blueprint.roles.length >= 1);
  // Ceilings start from the defaults: sending without asking stays off.
  assert.equal(out.ceilings.sendWithoutAsking, false);
  // The document carries no grant, no permission and no secret.
  const text = JSON.stringify(out);
  assert.equal(/"grants"/.test(text), false);
  assert.equal(/"permissions"/.test(text), false);
  // And nothing is applied until the owner's Apply.
  assert.equal(out.applied, false);
  assert.match(out.note, /apply/i);
});

test('a service named in the sentence is looked up, and an unknown one becomes a question not a claim', () => {
  const known = [{service: 'crm', domains: ['crm.example.com'], rules: {confirmedByOwner: true, summary: 'Reading is fine.', sources: ['https://crm.example.com/terms'], checkedAt: '2026-11-20'}, actions: {read_list: {method: 'browser', allowed: 'yes'}}}];
  const out = intake('find 20 leads on crm.example.com', {services: known});
  assert.equal(out.ok, true);
  const used = out.services.find(s => s.service === 'crm');
  assert.ok(used, 'the service is named on the card');
  assert.equal(used.rulesConfirmed, true);
  assert.match(used.rules, /Reading is fine/);
  // An address no profile covers is said, not silently treated as safe.
  const unknown = intake('find 20 leads on mystery.example.com', {services: known});
  assert.ok(unknown.unknownSites.includes('mystery.example.com'));
  // And an unconfirmed summary is named as unconfirmed, so an action there defaults to asking.
  const unconfirmed = [{...known[0], rules: {...known[0].rules, confirmedByOwner: false}}];
  assert.equal(intake('find 20 leads on crm.example.com', {services: unconfirmed}).services.find(s => s.service === 'crm').rulesConfirmed, false);
});

test('an empty sentence is refused, and a very long one is cut rather than rejected', () => {
  assert.equal(intake('').ok, false);
  assert.equal(intake('   ').ok, false);
  assert.equal(intake('x'.repeat(5000)).ok, true);
  assert.ok(restate('  find leads  ').length > 0);
  assert.ok(assumedDefaults({}).length >= 2);
});
