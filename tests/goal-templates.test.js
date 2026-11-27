// Spec §10.3: a goal template is a blueprint with blanks, installed through the same single Apply card. Installing grants
// nothing until the owner's Apply, and an empty blank installs nothing half-done.
import test from 'node:test';
import assert from 'node:assert/strict';
import {BUILT_IN_GOAL_TEMPLATES, goalTemplate, fillTemplate, blanksOf, installPlan, TEMPLATE_NAMES, MAX_GOAL_TEMPLATES} from '../shared/goal-templates.js';

test('the four built-ins are there, and each is a blueprint with blanks', () => {
  assert.deepEqual(TEMPLATE_NAMES, ['lead-finding', 'support-triage', 'price-watch', 'repo-upkeep']);
  assert.equal(BUILT_IN_GOAL_TEMPLATES.length, 4);
  for (const t of BUILT_IN_GOAL_TEMPLATES) {
    assert.equal(typeof t.name, 'string');
    assert.equal(typeof t.title, 'string');
    assert.ok(Array.isArray(t.blanks) && t.blanks.length, `${t.name} names its blanks`);
    assert.ok(t.blueprint && Array.isArray(t.blueprint.roles) && t.blueprint.roles.length, `${t.name} names roles`);
    // Installing one grants nothing: the shape carries no grant and no permission.
    assert.equal(JSON.stringify(t).includes('grants'), false);
    assert.equal(JSON.stringify(t.blueprint).includes('permissions'), false);
  }
});

test('the blanks are what the owner fills, and each says what it is for', () => {
  const lead = BUILT_IN_GOAL_TEMPLATES.find(t => t.name === 'lead-finding');
  const blanks = blanksOf(lead);
  assert.ok(blanks.length >= 2);
  for (const blank of blanks) {
    assert.equal(typeof blank.key, 'string');
    assert.equal(typeof blank.label, 'string');
    assert.equal(typeof blank.placeholder, 'string');
  }
  // The built-ins do not invent a service: the site or account is a blank the owner fills.
  assert.ok(blanks.some(b => /site|account|mailbox/i.test(`${b.key} ${b.label}`)));
});

test('filling a template produces its blueprint, with every blank replaced', () => {
  const lead = BUILT_IN_GOAL_TEMPLATES.find(t => t.name === 'lead-finding');
  const filled = fillTemplate(lead, {site: 'crm.example.com', topic: 'design studios in Leeds', times: '09:00'});
  assert.equal(filled.ok, true, JSON.stringify(filled.problems));
  assert.equal(JSON.stringify(filled.blueprint).includes('{{'), false, 'no blank is left in the document');
  assert.match(JSON.stringify(filled.blueprint), /design studios in Leeds/);
});

test('an empty blank installs nothing: the whole install is refused, with the blanks named', () => {
  const lead = BUILT_IN_GOAL_TEMPLATES.find(t => t.name === 'lead-finding');
  const out = fillTemplate(lead, {site: 'crm.example.com'});
  assert.equal(out.ok, false);
  assert.ok(out.missing.includes('topic'));
  assert.match(out.problems.join(' '), /topic/);
  // And whitespace is not a value.
  assert.equal(fillTemplate(lead, {site: '  ', topic: 'x', times: '09:00'}).ok, false);
});

test('a template naming a power the ceilings forbid is refused at install', () => {
  const pricing = BUILT_IN_GOAL_TEMPLATES.find(t => t.name === 'price-watch');
  const filled = fillTemplate(pricing, {site: 'shop.example.com', topic: 'the blue chair', times: '08:00'});
  assert.equal(filled.ok, true, JSON.stringify(filled.problems));
  // The install names the powers it needs, and a ceiling that forbids one refuses the whole install.
  const plan = installPlan(pricing, filled.blueprint, {ceilings: {bots: 0}});
  assert.equal(plan.ok, false);
  assert.match(plan.problems.join(' '), /bots|ceiling/);
  const ok = installPlan(pricing, filled.blueprint, {ceilings: {bots: 6}});
  assert.equal(ok.ok, true);
  assert.ok(Array.isArray(ok.powers) && ok.powers.length, 'the card lists the powers the template needs');
});

test('a template is a separate kind from a message template, and the owner keeps at most 30', () => {
  assert.equal(MAX_GOAL_TEMPLATES, 30);
  const made = goalTemplate({name: 'My team', title: 'Do the thing', blanks: [], blueprint: {roles: [], playbooks: [], lanes: [], collections: []}});
  assert.equal(made.kind, 'goal');
  // Saving a team's blueprint as a template never carries an account id or a secret.
  const saved = goalTemplate({name: 'Saved', title: 'x', blueprint: {roles: [{key: 'a', job: 'x', browserAccount: 'aaaaaaaa-1111-4111-8111-111111111111', connections: ['google']}], playbooks: [], lanes: [], collections: []}});
  assert.equal(JSON.stringify(saved).includes('aaaaaaaa-1111'), false, 'no account id is carried');
  assert.equal(JSON.stringify(saved).includes('"google"'), false, 'no connection is carried');
  assert.match(saved.note, /account|blank/i);
});
