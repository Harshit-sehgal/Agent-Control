// Spec §9.4's restore table, through the real restore path: a goal comes back paused, an outbox item `sending` becomes
// `unknown`, `scheduled` goes back to `approved` with no timer, drafts stay drafts, and a row that cannot be read is
// dropped rather than restored half-formed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SqliteStore} from '../src/sqlite-store.js';
import {exportBackup, importBackup} from '../src/backup.js';

async function rig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'goal-restore-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'home', name: 'Home', description: '', bots: [{id: 'atlas', name: 'Atlas', instructions: 'x'}]}];
    s.goals = [{id: 'g1', groupId: 'home', title: 'Leads', status: 'active', ceilings: {bots: 3}, metrics: [], createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z'}];
  });
  const insert = store.db.prepare('INSERT INTO outbox_items (id, goal_id, lane, account, payload, payload_hash, status, fire_at, timer_id, approval, result, error, created_at, updated_at, scheduled_at, sent_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const at = '2026-11-27T09:00:00.000Z';
  insert.run('ob1', 'g1', 'mail', 'a@b.test', '{}', 'h1', 'sending', null, 't1', null, null, null, at, at, null, null);
  insert.run('ob2', 'g1', 'mail', 'a@b.test', '{}', 'h2', 'scheduled', '2026-11-27T11:00:00.000Z', 't2', null, null, null, at, at, at, null);
  insert.run('ob3', 'g1', 'mail', 'a@b.test', '{}', 'h3', 'draft', null, null, null, null, null, at, at, null, null);
  insert.run('ob4', 'g1', 'mail', 'a@b.test', '{}', 'h4', 'nonsense', null, null, null, null, null, at, at, null, null);
  return store;
}

test('a restore applies the outbox table: unknown, approved with no timer, and a draft unchanged', async t => {
  const store = await rig(t);
  const backup = exportBackup(store);
  const restored = await importBackup(store, backup, {now: '2026-11-28T00:00:00.000Z'});
  assert.ok(restored);
  const rows = Object.fromEntries(store.all('SELECT id, status, fire_at, timer_id, error FROM outbox_items').map(r => [r.id, r]));
  assert.equal(rows.ob1.status, 'unknown', 'a sending item may have gone out');
  assert.equal(rows.ob1.timer_id, null);
  assert.match(rows.ob1.error, /stopped while/);
  assert.equal(rows.ob2.status, 'approved');
  assert.equal(rows.ob2.fire_at, null, 'no timer survives the restore');
  assert.equal(rows.ob2.timer_id, null);
  assert.equal(rows.ob3.status, 'draft', 'a draft stays a draft');
  assert.equal(rows.ob4, undefined, 'a row with a status outside the chain is dropped, not restored');
  // Every goal comes back paused, so nothing acts until the owner resumes it.
  assert.equal(store.read().goals[0].status, 'paused');
});

test('a restore keeps a goal\'s ceilings but never a ceiling past its backstop', async t => {
  const store = await rig(t);
  await store.update(s => { s.goals[0].ceilings = {bots: 999, modelRunsPerDay: 5}; });
  const backup = exportBackup(store);
  // Hand-edit the backup the way a tampered file would.
  const row = backup.tables.owner_settings.find(r => r.key === 'goals');
  const goals = JSON.parse(row.value);
  goals[0].ceilings = {bots: 999, modelRunsPerDay: 5};
  row.value = JSON.stringify(goals);
  await importBackup(store, backup, {now: '2026-11-28T00:00:00.000Z'});
  const goal = store.read().goals[0];
  assert.equal(goal.ceilings.modelRunsPerDay, 5, 'a real ceiling is kept');
  assert.ok(goal.ceilings.bots <= 12, 'a ceiling past its backstop is clamped, never restored as written');
  assert.equal(goal.status, 'paused');
});

test('a restored record row is checked: a real goal, a collection name, and JSON data', async t => {
  const store = await rig(t);
  const insert = store.db.prepare('INSERT INTO records (goal_id, collection, id, data, created_at, updated_at) VALUES (?,?,?,?,?,?)');
  const at = '2026-11-27T09:00:00.000Z';
  insert.run('g1', 'leads', 'r1', JSON.stringify({site: 'acme.test', score: 9}), at, at);
  insert.run('g1', 'not a collection!', 'r2', '{}', at, at);
  insert.run('g1', 'leads', 'r3', 'not json', at, at);
  insert.run('g1', 'leads', 'r4', JSON.stringify([1, 2]), at, at);
  const backup = exportBackup(store);
  await importBackup(store, backup, {now: '2026-11-28T00:00:00.000Z'});
  assert.deepEqual(store.all('SELECT id FROM records ORDER BY id').map(r => r.id), ['r1'], 'only the readable row survives');
});
