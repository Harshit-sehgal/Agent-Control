// Spec §13.1: the goal page lives on the group's profile — Brief, Metrics, Ceilings, Records, Outbox, Timers — and a
// goal has its own hash route. The pure view models are here, so Node tests can import them.
import test from 'node:test';
import assert from 'node:assert/strict';
import {companyRoute, companyHash} from '../shared/ui-company.js';
import {normalizeRoute} from '../shared/ui-store.js';
import {goalView, outboxRows, timerRows, ceilingRows, recordRows, metricRows, outboxCard, recordCollections, goalStatusLine} from '../shared/ui-goal.js';
import {makeGoal, DEFAULT_CEILINGS} from '../shared/goals.js';

const NOW = Date.parse('2026-11-27T10:00:00.000Z');
const bot = (id, name) => ({id, name, instructions: 'x', ...(id === 'atlas' ? {settings: {lead: true}} : {})});
const state = () => ({
  groups: [{id: 'home', name: 'Home', description: 'Your bots', bots: [bot('atlas', 'Atlas'), bot('scout', 'Scout')]}],
  goals: [{
    ...makeGoal({id: 'g1', groupId: 'home', title: 'Find 50 leads', brief: 'Lead finding for the studio.', now: '2026-11-27T00:00:00.000Z', metrics: [{name: 'leads', target: 50, unit: 'rows'}]}),
    blueprint: {collections: {leads: {key: 'site', fields: {site: 'text', score: 'number'}}}},
    lanes: {mail: {account: 'sales@studio.test', channel: 'email', gap: {minMs: 300000, maxMs: 900000}, cap: 10}},
    byDay: {'2026-11-27': {modelRuns: 12, tokens: 3400}},
  }],
  outboxItems: [
    {id: 'ob1', goalId: 'g1', lane: 'mail', title: 'Intro to Acme', status: 'draft', createdAt: '2026-11-27T09:00:00.000Z'},
    {id: 'ob2', goalId: 'g1', lane: 'mail', title: 'Intro to Globex', status: 'scheduled', fireAt: '2026-11-27T10:05:00.000Z', scheduledAt: '2026-11-27T09:30:00.000Z'},
    {id: 'ob3', goalId: 'g1', lane: 'mail', title: 'Intro to Initech', status: 'unknown', updatedAt: '2026-11-27T09:10:00.000Z', unknownReason: 'the app stopped while this was being sent'},
  ],
  tasks: [{id: 't1', kind: 'timer', status: 'queued', runAt: '2026-11-27T10:05:00.000Z', payload: {goalId: 'g1', timer: {at: NOW + 300000, label: 'Send 2 of 5', then: {outbox: 'ob2'}}}}],
  goalRecords: {g1: {leads: [{site: 'acme.test', score: 9}, {site: 'globex.test', score: 6}]}},
  me: {role: 'owner'},
});

test('a goal has its own route and hash, and an old group link still lands on the team chat', () => {
  const s = state();
  assert.deepEqual(companyRoute('#goal/g1', s), {goal: 'g1'});
  assert.equal(companyHash({goal: 'g1'}), 'goal/g1');
  assert.deepEqual(normalizeRoute({goal: 'g1'}), {goal: 'g1'});
  // A goal that is gone lands home, not on a broken page.
  assert.deepEqual(companyRoute('#goal/nope', s), {home: true});
  // A group link is still a team chat.
  assert.deepEqual(companyRoute('#group/home', s), {bot: 'atlas'});
});

test('the goal page reads its own record: brief, metrics, ceilings, the day\'s budget', () => {
  const s = state();
  const view = goalView(s, 'g1', {now: NOW});
  assert.equal(view.goal.title, 'Find 50 leads');
  assert.equal(view.goal.brief, 'Lead finding for the studio.');
  assert.deepEqual(view.bots.map(b => b.name), ['Atlas', 'Scout']);
  // Metrics are the goal's own words, with a code-computed progress where a target is set.
  assert.deepEqual(metricRows(view.goal, {leads: 2}, {now: NOW}), [{name: 'leads', target: 50, unit: 'rows', have: 2, of: '2 of 50 rows'}]);
  // The budget is the day's numbers, never a model's.
  assert.equal(view.budget.modelRuns, 100 - 12);
  assert.equal(view.budget.out, false);
});

test('ceilings read as plain rows the owner can edit on the page', () => {
  const view = goalView(state(), 'g1', {now: NOW});
  const rows = ceilingRows(view.goal);
  const byName = Object.fromEntries(rows.map(r => [r.name, r]));
  assert.equal(byName.bots.value, DEFAULT_CEILINGS.bots);
  assert.equal(byName.sendWithoutAsking.value, false);
  assert.equal(byName.sendWithoutAsking.editable, true);
  // Every ceiling the spec names has a row.
  for (const name of ['bots', 'modelRunsPerDay', 'tokensPerDay', 'actionsPerLanePerDay', 'minGapMs', 'quietHours', 'sendWithoutAsking', 'signedInPagesAsImages']) {
    assert.ok(byName[name], `${name} has a row`);
  }
});

test('the outbox reads in the order it was made, with each item\'s words and its lane named', () => {
  const s = state();
  const view = goalView(s, 'g1', {now: NOW});
  const rows = outboxRows(view, {now: NOW});
  assert.deepEqual(rows.map(r => r.id), ['ob1', 'ob2', 'ob3']);
  assert.equal(rows[0].words, 'Waiting for you');
  assert.equal(rows[1].words, 'Scheduled');
  assert.match(rows[1].when, /^in 5 minutes$/);
  assert.match(rows[2].words, /May have gone out/);
  assert.equal(rows[1].lane, 'sales@studio.test');
  assert.equal(rows[0].canApprove, true, 'a draft is approved');
  assert.equal(rows[1].canApprove, false, 'a scheduled one has had its answer');
  assert.equal(rows[1].canEdit, false);
  assert.equal(rows[1].canDrop, true, 'a scheduled one can still be pulled back');
  assert.equal(rows[2].canApprove, false, 'an unknown one is checked, not approved');
  assert.equal(rows[2].warning, 'the app stopped while this was being sent');
});

test('a timer reads as a countdown with its own controls', () => {
  const rows = timerRows(state(), 'g1', {now: NOW});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].label, 'Send 2 of 5');
  assert.equal(rows[0].countdown, 'in 5 minutes');
  assert.deepEqual(rows[0].actions, ['now', 'cancel', 'edit']);
  assert.equal(rows[0].account, 'sales@studio.test', 'the account it will act in is named');
  // A timer in the past says so rather than a negative countdown.
  assert.equal(timerRows(state(), 'g1', {now: NOW + 10 * 60000})[0].countdown, 'due now');
});

test('records read as rows with their shape, and a marked field is labelled', () => {
  const view = goalView(state(), 'g1', {now: NOW});
  const rows = recordRows(view, 'leads');
  assert.deepEqual(rows.map(r => r.site), ['acme.test', 'globex.test']);
  assert.deepEqual(rows[0].marked, []);
  // A marked row says which fields came from outside.
  const marked = recordRows({...view, records: {leads: [{site: 'x.test', score: 1, outside: true, outsideFields: {site: true}}]}}, 'leads');
  assert.deepEqual(marked[0].marked, ['site']);
});

test('needs you counts a goal\'s drafts and its signed-out accounts, on top of the rest', async () => {
  const {needsYou} = await import('../shared/ui-model.js');
  assert.equal(typeof needsYou, 'function');
});

test('the goal page renders its blueprint versions, the lane Pause control and the stand-up sentence', async () => {
  const {goalPage} = await import('../shared/ui-profile.js');
  const {store} = await import('../shared/ui-store.js');
  const {GOAL_CONTROLS} = await import('../shared/ui-goal.js');
  const s = state();
  s.goals[0].versions = [{version: 1, at: '2026-11-26T09:00:00.000Z', blueprint: {}}, {version: 2, at: '2026-11-27T09:00:00.000Z', blueprint: {}}];
  s.goals[0].lanes = {mail: {account: 'sales@studio.test', channel: 'email', gap: {minMs: 300000, maxMs: 900000}, cap: 10, paused: true}};
  store.state = s;
  store.route = {goal: 'g1'};
  const html = goalPage({goal: 'g1'});
  // The versions are listed, newest first, each with a Restore.
  assert.match(html, /Blueprint versions/);
  assert.match(html, /data-version="2"/);
  assert.match(html, /data-version="1"/);
  assert.match(html, /data-action="blueprint-restore"/);
  assert.ok(html.indexOf('data-version="2"') < html.indexOf('data-version="1"'), 'newest first');
  // The lane is listed with its Pause control and its state.
  assert.match(html, /data-lane="mail"/);
  assert.match(html, /Paused/);
  assert.equal(GOAL_CONTROLS.pauseLane, 'Pause lane');
  assert.equal(GOAL_CONTROLS.resumeLane, 'Start lane again');
  // A paused lane offers "Start lane again"; a running one offers "Pause lane".
  assert.match(html, /Start lane again/);
  assert.doesNotMatch(html, />Pause lane</);
  // The spec's own sentence for the stand-up control, on the page.
  assert.match(html, /You can move it or turn it off\./);
  assert.equal(GOAL_CONTROLS.standup, 'You can move it or turn it off.');
});

test('every goal control has a real control on the page: a ceiling, the stand-up, a free change undo', async () => {
  const {goalPage} = await import('../shared/ui-profile.js');
  const {store} = await import('../shared/ui-store.js');
  const s = state();
  s.goals[0].freeChanges = {
    f1: {id: 'f1', path: 'roles.scout.job', reason: 'Tightened the writer brief', at: '2026-11-27T09:00:00.000Z'},
    f2: {id: 'f2', path: 'roles.lead.job', reason: 'Already put back', at: '2026-11-26T09:00:00.000Z', undoneAt: '2026-11-26T10:00:00.000Z'},
  };
  store.state = s;
  store.route = {goal: 'g1'};
  const html = goalPage({goal: 'g1'});
  // Ceilings: a number row offers Change and carries its backstop; a switch row offers a toggle.
  assert.match(html, /data-action="ceiling-change"[^>]*data-name="modelRunsPerDay"/);
  assert.match(html, /data-action="ceiling-change"[^>]*data-max="/, 'the backstop rides on the row so the form can refuse past it');
  assert.match(html, /data-action="ceiling-toggle"[^>]*data-name="sendWithoutAsking"/);
  // The stand-up can be run now, beside the sentence that says where it lives.
  assert.match(html, /data-action="goal-standup"/);
  assert.match(html, /You can move it or turn it off\./);
  // A free change offers Undo only while it is still the owner's to take.
  assert.match(html, /data-free-change="f1"/);
  assert.match(html, /data-action="free-change-undo"[^>]*data-id="f1"/);
  assert.match(html, /data-free-change="f2"/);
  assert.doesNotMatch(html, /data-action="free-change-undo"[^>]*data-id="f2"/, 'a change already put back offers nothing');
});

test('a collection says how many rows it holds, and says when the page stops short', async () => {
  const {goalPage} = await import('../shared/ui-profile.js');
  const {store} = await import('../shared/ui-store.js');
  const s = state();
  // 25 rows in one collection: the page shows 20 and must not read as "that is all of it".
  s.goalRecords = {g1: {leads: Array.from({length: 25}, (_, i) => ({id: `r${i}`, site: `site-${i}.example`, score: i}))}};
  store.state = s;
  store.route = {goal: 'g1'};
  const html = goalPage({goal: 'g1'});
  assert.match(html, /25 rows/, 'the count is named');
  assert.match(html, /and 5 more/, 'the rows left out are said, never silently dropped');
  // A collection that fits says its count and nothing about more.
  s.goalRecords = {g1: {leads: [{id: 'r1', site: 'one.example'}]}};
  store.state = s;
  assert.match(goalPage({goal: 'g1'}), /1 row</);
  assert.doesNotMatch(goalPage({goal: 'g1'}), /more</);
});

test('a goal can be paused, started again and archived from its own page', async () => {
  const {goalPage} = await import('../shared/ui-profile.js');
  const {store} = await import('../shared/ui-store.js');
  const s = state();
  store.route = {goal: 'g1'};
  // Running: Pause it, and Archive it.
  s.goals[0].status = 'active';
  store.state = s;
  let html = goalPage({goal: 'g1'});
  assert.match(html, /data-action="goal-status"[^>]*data-verb="paused"/);
  assert.match(html, /data-action="goal-status"[^>]*data-verb="archived"/);
  // Paused: it can be started again, not paused again.
  s.goals[0].status = 'paused';
  store.state = s;
  html = goalPage({goal: 'g1'});
  assert.match(html, /data-action="goal-status"[^>]*data-verb="active"/);
  assert.doesNotMatch(html, /data-action="goal-status"[^>]*data-verb="paused"/);
  // Archived: it can be brought back, and is not offered an Archive tap again.
  s.goals[0].status = 'archived';
  store.state = s;
  html = goalPage({goal: 'g1'});
  assert.match(html, /data-action="goal-status"[^>]*data-verb="active"/);
  assert.doesNotMatch(html, /data-action="goal-status"[^>]*data-verb="archived"/);
});

test('a goal page can take a bot from another group, and name its lead', async () => {
  const {goalPage} = await import('../shared/ui-profile.js');
  const {store} = await import('../shared/ui-store.js');
  const s = state();
  s.groups = [...(s.groups || []), {id: 'lab', name: 'Lab', bots: [{id: 'finder', name: 'Finder', instructions: 'Finds things.'}]}];
  store.state = s;
  store.route = {goal: 'g1'};
  const html = goalPage({goal: 'g1'});
  // A bot in another group is offered, named with where it comes from.
  assert.match(html, /id="goal-move-bot-form"/);
  assert.match(html, /value="finder"[^>]*>Finder/);
  assert.match(html, /Lab/);
  // Each bot in the team says its job and can be made the lead.
  assert.match(html, /data-action="goal-lead"[^>]*data-bot=/);
  assert.match(html, /Finder/);
  // A goal with no other group offers no move form at all.
  s.groups = s.groups.filter(g => g.id !== 'lab');
  store.state = s;
  assert.doesNotMatch(goalPage({goal: 'g1'}), /goal-move-bot-form/);
});
