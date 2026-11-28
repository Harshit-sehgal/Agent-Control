// Spec §13.1: "Needs you" counts a goal's outbox drafts and signed-out accounts a goal needs, on top of the rest.
// Also the snapshot: a goal, its outbox counts and the newest few items reach the browser, never its records.
import test from 'node:test';
import assert from 'node:assert/strict';
import {needsYou, waitingOnYou, totalWaitingOnYou} from '../shared/ui-model.js';
import {SNAPSHOT_KEYS, snapshotOf} from '../src/routes-workflow.js';

const state = () => ({
  groups: [{id: 'home', name: 'Home', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x'}]}],
  goals: [{id: 'g1', groupId: 'home', title: 'Leads', status: 'active', ceilings: {}}],
  outboxItems: [
    {id: 'ob1', goalId: 'g1', status: 'draft', title: 'Intro to Acme'},
    {id: 'ob2', goalId: 'g1', status: 'draft', title: 'Intro to Globex'},
    {id: 'ob3', goalId: 'g1', status: 'scheduled', title: 'Intro to Initech'},
    {id: 'ob4', goalId: 'g1', status: 'unknown', title: 'Intro to Umbrella'},
    {id: 'ob5', goalId: 'other', status: 'draft', title: 'Another goal\'s'},
  ],
  groupRuns: [],
  asks: [],
});

test('a goal\'s drafts count as needing you, for any group, and its `unknown` item once', () => {
  const s = state();
  const home = s.groups[0];
  // Two drafts, one scheduled (already approved), one unknown (worth checking), one of another goal.
  assert.equal(needsYou(s, home), 3, 'two drafts and the one that may have gone out; not the scheduled one');
  // A group with no goal counts nothing extra: another goal's draft is not this group's business.
  assert.equal(needsYou(s, {id: 'other'}), 0);
  assert.equal(needsYou(null, home), 0);
});

test('the keys the browser snapshot may carry include goals and the outbox, and never records', () => {
  assert.ok(SNAPSHOT_KEYS.includes('goals'), 'the UI must see a goal');
  assert.ok(SNAPSHOT_KEYS.includes('outboxItems'), 'and its outbox');
  assert.equal(SNAPSHOT_KEYS.includes('records'), false, 'a goal\'s records stay behind: only counts reach the browser');
  const snapshot = snapshotOf({goals: [{id: 'g1'}], outboxItems: [{id: 'ob1'}], records: [{id: 'r1'}], secrets: 'x'});
  assert.deepEqual(Object.keys(snapshot).sort(), ['goals', 'outboxItems']);
});

test('#25: only a computer whose app has the browser-accounts feature is offered for an account', async () => {
  const {accountComputers} = await import('../shared/ui-profile-model.js');
  const agents = [
    {id: 'new', name: 'New app', status: 'online', features: ['browser-accounts-v1', 'secret-input-v1']},
    {id: 'old', name: 'Old app', status: 'online', features: ['secret-input-v1']},
    {id: 'none', name: 'Never reported', status: 'online', features: []},
    {id: 'gone', name: 'Revoked', status: 'revoked', features: ['browser-accounts-v1']},
  ];
  assert.deepEqual(accountComputers(agents).map(a => a.id), ['new', 'none'], 'a computer that has never reported is offered; a revoked one is not');
  assert.deepEqual(accountComputers(agents, 'secret-input-v1').map(a => a.id), ['new', 'old', 'none']);
  assert.deepEqual(accountComputers(null), []);
});
