// A goal's kept blueprint versions must survive a backup round trip, and versions an older build kept inline in kv `goals`
// (before schema v18 gave them a table) must still restore: the audit of 30 Nov 2026, store findings 1 and 2.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {SqliteStore} from '../src/sqlite-store.js';
import * as backup from '../src/backup.js';
import {makeGoal} from '../shared/goals.js';
import {keepVersion, versionOf} from '../src/goal-versions.js';

const box = async (t, d) => {
  d ??= await fs.mkdtemp(path.join(os.tmpdir(), 'versions-restore-'));
  t.after(() => fs.rm(d, {recursive: true, force: true}));
  return {dir: d, store: await new SqliteStore(path.join(d, 'state.db'), path.join(d, 'state.json')).init()};
};
const blueprint = title => ({goal: {title}, roles: [], playbooks: [], lanes: [], collections: []});
const inlineIn = store => JSON.parse(store.get("SELECT value FROM kv WHERE key='goals'")?.value || '[]')
  .flatMap(g => (g.versions || []).filter(v => v && typeof v === 'object' && 'blueprint' in v));

test('a restore keeps every blueprint version its goals had', async t => {
  const {store: a} = await box(t), {store: b} = await box(t);
  await a.update(s => { const g = makeGoal({id: 'g1', groupId: s.groups[0].id, title: 'G'}); g.blueprintVersion = 1; g.versions = [{version: 1, at: '2026-11-01T00:00:00.000Z'}]; s.goals = [g]; });
  keepVersion(a, 'g1', {version: 1, blueprint: blueprint('old')});
  const doc = JSON.parse(JSON.stringify(backup.exportBackup(a)));
  assert.equal(doc.tables.goal_versions.length, 1);
  backup.importBackup(b, doc, {force: true});
  assert.deepEqual(versionOf(b, 'g1', 1), {blueprint: blueprint('old')}, 'Restore can still read the version');
});

test('a goal_versions row whose goal the backup does not restore is still dropped', async t => {
  const {store: a} = await box(t), {store: b} = await box(t);
  await a.update(s => { s.goals = [makeGoal({id: 'g1', groupId: s.groups[0].id, title: 'G'})]; });
  keepVersion(a, 'g1', {version: 1, blueprint: blueprint('kept')});
  keepVersion(a, 'gone', {version: 1, blueprint: blueprint('orphan')});
  backup.importBackup(b, JSON.parse(JSON.stringify(backup.exportBackup(a))), {force: true});
  assert.ok(versionOf(b, 'g1', 1));
  assert.equal(versionOf(b, 'gone', 1), null);
});

test('versions an older build kept inline move to the table when the workspace opens', async t => {
  const {dir, store} = await box(t);
  await store.update(s => { const g = makeGoal({id: 'g1', groupId: s.groups[0].id, title: 'G'}); g.blueprintVersion = 2; s.goals = [g]; });
  // What a v17 build wrote: the whole document inside each version entry.
  const goals = JSON.parse(store.get("SELECT value FROM kv WHERE key='goals'").value);
  goals[0].versions = [{version: 1, at: '2026-11-01T00:00:00.000Z', blueprint: blueprint('one')}, {version: 2, at: '2026-11-02T00:00:00.000Z', blueprint: blueprint('two')}];
  store.run("UPDATE kv SET value=? WHERE key='goals'", JSON.stringify(goals));
  store.db.close();
  const reopened = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  t.after(() => reopened.db.close());
  assert.deepEqual(versionOf(reopened, 'g1', 1), {blueprint: blueprint('one')});
  assert.deepEqual(versionOf(reopened, 'g1', 2), {blueprint: blueprint('two')});
  assert.deepEqual(inlineIn(reopened), [], 'no blueprint is left in the state document');
  assert.deepEqual(reopened.readonly().goals[0].versions, [{version: 1, at: '2026-11-01T00:00:00.000Z'}, {version: 2, at: '2026-11-02T00:00:00.000Z'}], 'the index stays');
});

test('a backup from an older build, with versions inline, restores them into the table', async t => {
  const {store: a} = await box(t), {store: b} = await box(t);
  await a.update(s => { const g = makeGoal({id: 'g1', groupId: s.groups[0].id, title: 'G'}); g.blueprintVersion = 1; s.goals = [g]; });
  const doc = JSON.parse(JSON.stringify(backup.exportBackup(a)));
  const row = doc.tables.owner_settings.find(r => r.key === 'goals');
  const goals = JSON.parse(row.value);
  goals[0].versions = [{version: 1, at: '2026-11-01T00:00:00.000Z', blueprint: blueprint('inline')}];
  row.value = JSON.stringify(goals);
  delete doc.tables.goal_versions;
  // The checksum covers the tables, so the hand edit is re-signed the way an older build would have signed it.
  doc.checksum = crypto.createHash('sha256').update(JSON.stringify(doc.tables)).digest('hex');
  backup.importBackup(b, doc, {force: true});
  assert.deepEqual(versionOf(b, 'g1', 1), {blueprint: blueprint('inline')});
  assert.deepEqual(inlineIn(b), [], 'the restored state document holds the index only');
});
