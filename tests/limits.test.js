/** Limits on how far bots go per message are the owner's choice. By default there are none: only a safety
 * backstop far above normal work. A run that keeps failing, or keeps asking for what it already has, stops and
 * says why. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {BACKSTOP, FAIL_STREAK, limitsOf, pagesCap, roundsCap, stepsCap, setLimits, limitWords} from '../shared/limits.js';

const state = () => ({groups: [], activity: []});

test('no limits by default: each cap is the backstop', () => {
  const s = state();
  assert.deepEqual(limitsOf(s), {pages: null, rounds: null, steps: null, perSite: null, askCheckpoints: false});
  assert.equal(pagesCap(s), BACKSTOP.pages);
  assert.equal(roundsCap(s), BACKSTOP.rounds);
  assert.equal(stepsCap(s), BACKSTOP.steps);
  assert.ok(BACKSTOP.pages >= 8 && BACKSTOP.rounds >= 25 && BACKSTOP.steps >= 30, 'far above normal work');
  assert.equal(FAIL_STREAK, 3);
});

test('the owner sets a limit, clears it with null, and a bad value is refused', () => {
  const s = state();
  setLimits(s, {pages: 2, rounds: 4, steps: 6, askCheckpoints: true});
  assert.deepEqual(limitsOf(s), {pages: 2, rounds: 4, steps: 6, perSite: null, askCheckpoints: true});
  assert.equal(pagesCap(s), 2);
  assert.match(s.activity.at(-1).text, /limits/i);
  setLimits(s, {rounds: null});
  assert.equal(roundsCap(s), BACKSTOP.rounds);
  assert.equal(limitsOf(s).pages, 2, 'fields not sent are kept');
  for (const bad of [{pages: 0}, {pages: 99}, {rounds: 1.5}, {steps: 'x'}, {askCheckpoints: 'yes'}, {nope: 1}]) assert.throws(() => setLimits(s, bad), /./, JSON.stringify(bad));
});

test('a stored value past the backstop reads as the backstop', () => {
  assert.equal(pagesCap({limits: {pages: 500}}), BACKSTOP.pages);
  assert.equal(limitsOf({limits: {pages: 'junk'}}).pages, null);
});

test('limit words for Settings', () => {
  assert.equal(limitWords(null), 'No limit');
  assert.equal(limitWords(3), '3');
});

test('a bot is told its budget for this message: pages per reply, rounds and steps used against the limits', async () => {
  const {runBudget} = await import('../shared/limits.js');
  const s = {limits: {pages: 3, rounds: 4}, browserRequests: [{runId: 'r1'}, {runId: 'r1'}, {runId: 'other'}]};
  const budget = runBudget(s, {id: 'r1', browserDepth: 2, connectorDepth: 1, currentStep: 1, maxSteps: 5});
  assert.equal(budget.pagesPerReply, 3);
  assert.deepEqual(budget.pageRounds, {used: 2, of: 4});
  assert.deepEqual(budget.connectorRounds, {used: 1, of: 4});
  assert.deepEqual(budget.steps, {used: 1, of: 5});
  assert.equal(budget.pagesOpened, 2);
  assert.match(budget.note, /plan/i);
  // The last-call marker never reads as more rounds than the limit.
  assert.equal(runBudget({}, {id: 'x', browserDepth: 1e6}).pageRounds.used, BACKSTOP.rounds);
});

test('the envelope each bot gets carries that budget', async t => {
  const {company, model, ask} = await import('./run-fixture.js');
  const {store, ids} = await company(t);
  const ai = model({Scholar: 'Done.'});
  await ask(store, {message: 'Summarise the paper', to: ids.scholar, executor: ai.executor});
  const [envelope] = ai.of('Scholar');
  assert.equal(envelope.budget.steps.used, 0);
  assert.ok(envelope.budget.steps.of >= 1);
  assert.equal(envelope.budget.pagesPerReply, BACKSTOP.pages);
});

test('the limits route is an admin\'s, refuses a value past its maximum or an unknown name', async t => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const {Readable} = await import('node:stream');
  const {createApp} = await import('../src/app.js');
  const {SqliteStore} = await import('../src/sqlite-store.js');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'limits-route-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => { s.groups = [{id: 'home', name: 'Home', description: '', bots: []}]; });
  const roles = {owner: 'owner', admin: 'admin', member: 'member'};
  const app = createApp({store, auth: {session: cookie => (roles[cookie] ? {email: `${cookie}@x.test`, role: roles[cookie], workspaceId: 'default'} : null)}, workspaces: {get: () => store, holding: () => store}, push: {}, version: 't'});
  const send = async (body, cookie = 'admin') => {
    const text = JSON.stringify(body);
    const req = Object.assign(Readable.from([Buffer.from(text)]), {method: 'POST', url: '/api/limits', headers: {host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', cookie: `agent_session=${cookie}`}, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, writeHead(status) { this.status = status; return this; }, end(b) { this.body = b; }};
    await app.handler(req, res);
    return {status: res.status, body: res.body ? JSON.parse(res.body) : null};
  };
  // A member may not set the workspace's limits.
  assert.equal((await send({pages: 3}, 'member')).status, 403);
  // A value past its maximum is refused by name, not stored as given: the backstop is not a value to round down to.
  const over = await send({pages: 10_000});
  assert.equal(over.status, 400);
  assert.match(over.body.error, new RegExp(`Choose a whole number from 1 to ${BACKSTOP.pages}`));
  assert.equal(limitsOf(store.read()).pages, null, 'nothing was stored');
  // A value inside the range is kept.
  const ok = await send({pages: BACKSTOP.pages, rounds: BACKSTOP.rounds});
  assert.equal(ok.status, 200, ok.body?.error);
  assert.equal(ok.body.pages, BACKSTOP.pages);
  assert.equal(ok.body.rounds, BACKSTOP.rounds);
  // A name that is not a limit is refused by name.
  const bogus = await send({nonsense: 4});
  assert.equal(bogus.status, 400);
  assert.match(bogus.body.error, /no limit called "nonsense"/);
  // Null clears a limit, and the store keeps it.
  assert.equal((await send({pages: null})).body.pages, null);
  assert.equal(limitsOf(store.read()).pages, null);
  // The change is in the activity log, in words.
  assert.ok(store.read().activity.some(e => /Bot limits changed/.test(e.text)));
});
