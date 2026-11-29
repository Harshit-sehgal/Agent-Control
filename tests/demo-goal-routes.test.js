// Spec §13.2: the demo gets the same routes from `shared/local-api.js`. A goal, its outbox and a blueprint checked, diffed
// and applied run on the same pure rules; a send shows "sent (demo)" and nothing leaves the page; devices and sign-in answer
// "this needs the server" as connectors do.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {installWebLocks} from './web-locks.js';

// The demo is a browser script: it reads `localStorage` and hangs itself on `window`. A small fake stands in for both, so the
// same file the Pages build ships is driven here, not a copy of it.
const store = new Map();
globalThis.localStorage = {getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k)};
globalThis.window = globalThis;
// Every local request runs inside a Web Lock; Node 22, the floor CI runs, has no `navigator.locks`.
installWebLocks();
await import('../shared/local-api.js');
const localApi = globalThis.AGENT_LOCAL_API;

const NOW = '2026-11-27T10:00:00.000Z';
const call = (path, method = 'GET', body = {}) => localApi(path, method, body);
const state = () => JSON.parse(store.get('agent-control-ghpages-v1'));

/** Reset the demo, then put one goal and one draft in it the way a person would leave them. */
async function withGoal() {
  await call('/api/reset-workspace', 'POST');
  const s = state();
  const group = s.groups[0];
  s.goals = [{id: 'g1', groupId: group.id, title: 'Find leads', status: 'active', ceilings: {}, metrics: [], blueprint: {goal: {}, roles: [{key: group.bots[0].id, job: 'Leads.'}], playbooks: [], lanes: [], collections: []}, lanes: {mail: {account: 'sales@studio.test', channel: 'email', gap: {minMs: 300000, maxMs: 900000}, cap: 10}}, blueprintVersion: 1, versions: [], createdAt: NOW, updatedAt: NOW}];
  s.outboxItems = [{id: 'ob1', goalId: 'g1', lane: 'mail', title: 'Intro to Acme', status: 'draft', createdAt: NOW}];
  store.set('agent-control-ghpages-v1', JSON.stringify(s));
}

test('the demo lists a goal and its outbox, and answers one item', async () => {
  await withGoal();
  const goals = await call('/api/goals');
  assert.equal(goals.goals.length, 1);
  assert.equal(goals.goals[0].title, 'Find leads');
  const outbox = await call('/api/goals/g1/outbox');
  assert.deepEqual(outbox.items.map(i => i.id), ['ob1']);
  assert.match(outbox.card.title, /1 draft for/);
  const answered = await call('/api/goals/g1/outbox/ob1', 'POST', {answer: 'approve'});
  assert.equal(answered.item.status, 'approved');
  await assert.rejects(() => call('/api/goals/g1/outbox/nope', 'POST', {answer: 'approve'}), e => e.status === 404);
});

test('a demo send says "sent (demo)" and leaves nothing behind', async () => {
  await withGoal();
  await call('/api/goals/g1/outbox/ob1', 'POST', {answer: 'approve'});
  const sent = await call('/api/goals/g1/outbox/ob1/send', 'POST', {});
  assert.equal(sent.status, 'sent');
  assert.equal(sent.note, 'sent (demo)');
  assert.equal(sent.item.result.externalId, 'demo');
  await assert.rejects(() => call('/api/goals/g1/outbox/ob1/send', 'POST', {}), e => e.status === 409);
});

test('a demo blueprint is checked, diffed and applied on the same rules', async () => {
  await withGoal();
  const lead = state().goals[0].blueprint.roles[0].key;
  const next = {goal: {}, roles: [{key: lead, job: 'Leads better.'}], playbooks: [], lanes: [], collections: []};
  const check = await call('/api/goals/g1/blueprint/check', 'POST', {blueprint: next});
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  assert.deepEqual(check.changes.map(c => c.path), [`roles.${lead}`]);
  // A document with a grant is refused before anything is written.
  await assert.rejects(() => call('/api/goals/g1/apply', 'POST', {blueprint: {...next, grants: []}}), e => e.status === 400);
  const applied = await call('/api/goals/g1/apply', 'POST', {blueprint: next, hash: check.hash});
  assert.equal(applied.version, 2);
  assert.equal(state().goals[0].blueprint.roles[0].job, 'Leads better.');
});

test('intake and the templates answer in the demo, and a device still needs the server', async () => {
  await withGoal();
  const out = await call('/api/goals/intake', 'POST', {sentence: 'find 20 leads a week on crm.example.com'});
  assert.equal(out.ok, true);
  assert.equal(out.pattern, 'outreach');
  const templates = await call('/api/goal-templates');
  assert.equal(templates.builtIn.length, 4);
  // Accounts read empty and say so (`demo: true`, as connectors do), and a write is refused with one line: this demo has
  // no computer to keep a sign-in on.
  const accounts = await call('/api/browser-accounts');
  assert.deepEqual(accounts, {accounts: [], demo: true});
  await assert.rejects(() => call('/api/browser-accounts', 'POST', {name: 'CRM', site: 'crm.example.com'}), e => e.status === 409 && /no computer/.test(e.message));
});

test('a goal reads the same in the demo as on the server: ceilings, standup key, notebook, counts', async () => {
  // The demo's list spread the raw record, so `ceilings` was absent and the page showed no budgets, while the server's
  // `publicGoal` supplies them. This pins the two shapes together.
  await withGoal();
  const goals = await call('/api/goals');
  const goal = goals.goals[0];
  for (const field of ['ceilings', 'standupKey', 'notes', 'counts', 'bots']) {
    assert.ok(field in goal, `the demo's goal carries ${field}, as the server's does`);
  }
  assert.equal(typeof goal.ceilings.bots, 'number', 'ceilings are the live defaults, not undefined');
  assert.match(goal.standupKey, /^goal:g1:standup$/);
  assert.deepEqual(goal.notes, []);
  assert.deepEqual(Object.keys(goal.counts).sort(), ['drafts', 'notes', 'outbox', 'records']);
});
