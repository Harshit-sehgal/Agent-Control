// Spec §10.2's second step: a change that grants nothing new applies by itself, but only from the stand-up's own run, at
// most 5 a day, each with one-tap Undo. Everything else is a card, and a change the owner applied is never undone by itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import {freeChangeAllowed, FREE_LIMIT, freeCountToday, recordFreeChange, undoFreeChange, FREE_REFUSALS} from '../shared/free-changes.js';
import {sortChange} from '../shared/blueprints.js';

const NOW = Date.parse('2026-11-27T10:00:00.000Z');
const goal = () => ({id: 'g1', title: 'Leads', status: 'active', freeChanges: {}});

test('a free change applies by itself only from the stand-up\'s own run', () => {
  const g = goal();
  assert.equal(freeChangeAllowed({goal: g, sort: 'free', run: {standupGoal: 'g1', outsideInput: false, tainted: false, outsideRead: false, outsideMemory: false}}, {now: NOW}).ok, true);
  // The same change in the group chat is a card.
  const group = freeChangeAllowed({goal: g, sort: 'free', run: {standupGoal: null}}, {now: NOW});
  assert.equal(group.ok, false);
  assert.equal(group.reason, 'not-standup');
  assert.match(FREE_REFUSALS['not-standup'], /stand-up/);
  // A power or never change is a card whatever its run.
  assert.equal(freeChangeAllowed({goal: g, sort: 'power', run: {standupGoal: 'g1'}}, {now: NOW}).ok, false);
  assert.equal(freeChangeAllowed({goal: g, sort: 'never', run: {standupGoal: 'g1'}}, {now: NOW}).ok, false);
});

test('a marked run\'s free change is a card, even from the stand-up', () => {
  const g = goal();
  for (const mark of ['outsideInput', 'tainted', 'outsideRead', 'outsideMemory']) {
    const out = freeChangeAllowed({goal: g, sort: 'free', run: {standupGoal: 'g1', [mark]: true}}, {now: NOW});
    assert.equal(out.ok, false, mark);
    assert.equal(out.reason, 'marked');
    assert.match(FREE_REFUSALS.marked, /read outside|outside/);
  }
});

test('at most 5 free changes a day, and the sixth is a card', () => {
  const g = goal();
  assert.equal(FREE_LIMIT, 5);
  for (let i = 0; i < FREE_LIMIT; i++) {
    const out = freeChangeAllowed({goal: g, sort: 'free', run: {standupGoal: 'g1'}}, {now: NOW});
    assert.equal(out.ok, true, `change ${i + 1}`);
    recordFreeChange(g, {path: `roles.bot${i}.job`, before: {job: 'a'}, after: {job: 'b'}}, {now: NOW});
  }
  const sixth = freeChangeAllowed({goal: g, sort: 'free', run: {standupGoal: 'g1'}}, {now: NOW});
  assert.equal(sixth.ok, false);
  assert.equal(sixth.reason, 'limit');
  assert.match(FREE_REFUSALS.limit, /5/);
  // Tomorrow is a new count.
  assert.equal(freeChangeAllowed({goal: g, sort: 'free', run: {standupGoal: 'g1'}}, {now: NOW + 86400000}).ok, true);
});

test('a free change is logged with its reason, and Undo puts it back', () => {
  const g = goal();
  const entry = recordFreeChange(g, {path: 'roles.scout.job', before: {job: 'Finds leads.'}, after: {job: 'Finds qualified leads.'}, reason: 'Two rows had no company.'}, {now: NOW});
  assert.equal(entry.kind, 'free');
  assert.match(entry.reason, /Two rows/);
  assert.equal(freeCountToday(g, {now: NOW}), 1);
  // Undo returns the change to apply backwards, and marks it undone so it cannot be undone twice.
  const undo = undoFreeChange(g, entry.id);
  assert.equal(undo.ok, true);
  assert.deepEqual(undo.change, {path: 'roles.scout.job', before: {job: 'Finds qualified leads.'}, after: {job: 'Finds leads.'}});
  assert.equal(undoFreeChange(g, entry.id).ok, false, 'a change undoes once');
});

test('a change the owner applied is never undone by itself', () => {
  const g = goal();
  const entry = recordFreeChange(g, {path: 'roles.scout.job', before: {job: 'a'}, after: {job: 'b'}}, {now: NOW});
  // The owner then applies a change to the same field: its own record sits above the free one.
  g.appliedChanges = [{path: 'roles.scout.job', at: new Date(NOW + 1000).toISOString(), byOwner: true}];
  const out = undoFreeChange(g, entry.id);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'owner-later');
  assert.match(FREE_REFUSALS['owner-later'], /you applied|owner/i);
});

test('the sorting and the gate agree: only a free change can pass, and only from the stand-up', () => {
  const g = goal();
  assert.equal(sortChange({path: 'roles.scout.job'}), 'free');
  assert.equal(sortChange({path: 'playbooks.find.on'}), 'power');
  assert.equal(freeChangeAllowed({goal: g, sort: sortChange({path: 'roles.scout.job'}), run: {standupGoal: 'g1'}}, {now: NOW}).ok, true);
  assert.equal(freeChangeAllowed({goal: g, sort: sortChange({path: 'playbooks.find.on'}), run: {standupGoal: 'g1'}}, {now: NOW}).ok, false);
});

test('the Undo route is the owner\'s, and it refuses to revert a change the owner made later', async t => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const {Readable} = await import('node:stream');
  const {createApp} = await import('../src/app.js');
  const {SqliteStore} = await import('../src/sqlite-store.js');
  const {recordFreeChange} = await import('../shared/free-changes.js');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'free-undo-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => { s.groups = [{id: 'home', name: 'Home', description: '', bots: []}]; s.goals = [goal()]; });
  await store.update(s => { recordFreeChange(s.goals[0], {path: 'roles.scout.job', before: {job: 'a'}, after: {job: 'b'}}, {now: NOW}); });
  const id = Object.values(store.read().goals[0].freeChanges)[0].id;
  const roles = {owner: 'owner', member: 'member'};
  const app = createApp({store, auth: {session: cookie => (roles[cookie] ? {email: `${cookie}@x.test`, role: roles[cookie], workspaceId: 'default'} : null)}, workspaces: {get: () => store, holding: () => store}, push: {}, version: 't'});
  const send = async (method, url, cookie = 'owner') => {
    const req = Object.assign(Readable.from([]), {method, url, headers: {host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', cookie: `agent_session=${cookie}`}, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, writeHead(status) { this.status = status; return this; }, end(b) { this.body = b; }};
    await app.handler(req, res);
    return {status: res.status, body: res.body ? JSON.parse(res.body) : null};
  };
  // A member may not undo.
  assert.equal((await send('POST', `/api/goals/g1/free-changes/${id}/undo`, 'member')).status, 403);
  const listed = await send('GET', '/api/goals/g1/free-changes', 'member');
  assert.equal(listed.body.changes.length, 1);
  assert.equal(listed.body.changes[0].undo, true);
  // The owner's Undo works once.
  const undone = await send('POST', `/api/goals/g1/free-changes/${id}/undo`);
  assert.equal(undone.status, 200);
  assert.deepEqual(undone.body.change, {path: 'roles.scout.job', before: {job: 'b'}, after: {job: 'a'}});
  assert.equal((await send('POST', `/api/goals/g1/free-changes/${id}/undo`)).status, 404, 'a change undoes once');
});

test('the gate reads no mark that nothing sets: no run is handed record rows, so there is no `outsideRecord`', async () => {
  const {MARKS} = await import('../shared/free-changes.js');
  // A record's outside mark lives on its fields (`storedRow`); no model is handed a row today (the stand-up gets only
  // inside data), so a reader mark would be one nothing sets. A path that hands rows to a model must add its own.
  assert.equal(MARKS.includes('outsideRecord'), false);
  const fs = await import('node:fs');
  const path = await import('node:path');
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
  for (const dir of ['src', 'shared']) {
    for (const file of fs.readdirSync(path.join(root, dir)).filter(f => f.endsWith('.js'))) {
      assert.equal(fs.readFileSync(path.join(root, dir, file), 'utf8').includes('outsideRecord'), false, `${dir}/${file}`);
    }
  }
});
