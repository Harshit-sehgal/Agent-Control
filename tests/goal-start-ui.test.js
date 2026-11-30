// Starting a goal from the UI (audit 2026-11-30, UI findings 2, 3, 8 and 11): a goal gets a group of its own, never Home;
// intake shows one Apply card naming the services, their rules and the team before anything is made; the goal's group
// chat is reachable from the chats list; and the goal controls are drawn only for the owner, whose routes they call.
import test from 'node:test';
import assert from 'node:assert/strict';
import {companyRoute, threadRows} from '../shared/ui-company.js';
import {ownsGoals, intakeCard, goalGroupName, skillDraft, retentionDays} from '../shared/ui-profile-model.js';
import {removeGroup} from '../shared/workflow.js';
import {intake} from '../shared/intake.js';

const bot = (id, name, extra = {}) => ({id, name, instructions: 'x', ...extra});
const state = () => ({
  settings: {}, chats: {}, groupRuns: [], events: [], tasks: [],
  groups: [
    {id: 'home', name: 'Home', bots: [bot('atlas', 'Atlas', {settings: {lead: true}})]},
    {id: 'gg1', name: 'Find leads', description: '', bots: [bot('lead', 'Lead'), bot('worker', 'Worker')]},
    {id: 'plain', name: 'Old team', bots: [bot('solo', 'Solo')]},
  ],
  goals: [{id: 'g1', groupId: 'gg1', title: 'Find leads', status: 'active'}],
});

test('only the owner is offered the goal controls, and the Pages demo is its own owner', () => {
  assert.equal(ownsGoals({me: {role: 'owner'}}), true);
  for (const role of ['admin', 'member', 'viewer']) assert.equal(ownsGoals({me: {role}}), false, role);
  assert.equal(ownsGoals({}), false);
  assert.equal(ownsGoals({}, {demo: true}), true);
});

test('a goal\'s group chat is reachable from the chats list, and Home is never a goal\'s chat', () => {
  const s = state();
  assert.deepEqual(companyRoute('#thread/gg1', s), {thread: 'gg1'});
  assert.deepEqual(companyRoute('#chat/team-gg1', s), {thread: 'gg1'});
  // A plain team with no goal still lands on the primary's chat, as before.
  assert.deepEqual(companyRoute('#chat/team-plain', s), {bot: 'atlas'});
  const rows = threadRows(s, {now: Date.parse('2026-11-30T10:00:00Z')});
  const ids = [...rows.waiting, ...rows.today, ...rows.earlier].map(r => r.id);
  assert.deepEqual(ids, ['gg1']);
  // An archived goal's group drops out of the list; its page stays reachable by its own route.
  s.goals[0].status = 'archived';
  const after = threadRows(s, {now: Date.parse('2026-11-30T10:00:00Z')});
  assert.equal([...after.waiting, ...after.today, ...after.earlier].length, 0);
  // Even if an old workspace put a goal on Home, Home is never listed as a goal's chat.
  s.goals[0] = {id: 'g0', groupId: 'home', title: 'Old', status: 'active'};
  assert.deepEqual(companyRoute('#chat/team-home', s), {bot: 'atlas'});
});

test('the intake card names the services, their rules and the team, and nothing is applied yet', () => {
  const known = [{service: 'crm', domains: ['crm.example.com'], rules: {confirmedByOwner: true, summary: 'Ten messages a day.'}}];
  const out = intake('find 20 qualified leads a week on crm.example.com', {services: known});
  const card = intakeCard(out);
  assert.equal(card.title, 'Find 20 qualified leads a week on crm.example.com.');
  assert.deepEqual(card.services, [{name: 'crm', rules: 'Ten messages a day.', confirmed: true}]);
  assert.deepEqual(card.team.map(r => r.name), ['lead', 'worker'], 'the names Apply gives the bots');
  assert.equal(card.team[1].reportsTo, 'lead');
  assert.ok(card.assumed.some(a => a.what === 'Sending'));
  assert.equal(card.canApply, true);
  assert.deepEqual(card.problems, []);
  // A site no service profile covers is named, with what that means.
  const unknown = intakeCard(intake('find 20 leads a week on mystery.example.com'));
  assert.deepEqual(unknown.unknownSites, ['mystery.example.com']);
  // A refused draft says why and cannot be applied.
  const refused = intakeCard({...out, ok: false, problems: ['Too many bots for this goal.']});
  assert.equal(refused.canApply, false);
  assert.deepEqual(refused.problems, ['Too many bots for this goal.']);
});

test('a goal\'s own group is named after the goal, short enough for a group name', () => {
  assert.equal(goalGroupName('Find 20 qualified leads a week.'), 'Find 20 qualified leads a week');
  assert.equal(goalGroupName('x'.repeat(200)).length, 80);
  assert.equal(goalGroupName(''), 'New goal');
});

test('a skill is drafted from plain lines, one step a line, and the server is what checks it', () => {
  const out = skillDraft('crm', {action: 'reply', check: 'Message sent', steps: 'go /inbox/{thread}\nfind Order number -> order\ntype Message box -> body\n\nclick Send\nwave at it'});
  assert.deepEqual(out.skill, {service: 'crm', action: 'reply', check: 'Message sent', steps: [
    {go: '/inbox/{thread}'}, {find: 'Order number', save: 'order'}, {type: 'Message box', with: 'body'}, {click: 'Send'},
  ]});
  assert.deepEqual(out.problems, ['Line 6: start a step with go, find, click, type, read or save.']);
  assert.deepEqual(skillDraft('crm', {action: 'reply', steps: ''}).problems, ['Write at least one step.']);
});

test('a retention window is a whole number of days from 0 to 1825', () => {
  assert.deepEqual(retentionDays('30'), {ok: true, days: 30});
  assert.deepEqual(retentionDays(' 0 '), {ok: true, days: 0});
  for (const bad of ['', '-1', '1826', '2.5', 'soon']) assert.equal(retentionDays(bad).ok, false, bad);
});

test('removing a goal\'s group takes the goal with it, so a failed start leaves nothing half-made', () => {
  const s = state();
  removeGroup(s, 'gg1');
  assert.equal(s.groups.some(g => g.id === 'gg1'), false);
  assert.deepEqual(s.goals, []);
});
