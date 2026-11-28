// Handoff §6.2 leftovers that were still open.
//  #37: `declineRestoredSignin` parsed a row's `doc` with no guard. `jsonShape` upstream rejects a non-object `doc`, but a
//       `doc` that is the JSON literal `null` slips past it, and the destructuring then threw inside the restore.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SqliteStore} from '../src/sqlite-store.js';
import {exportBackup, importBackup} from '../src/backup.js';

async function rig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'leftover-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'home', name: 'Home', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x', settings: {}}]}];
    s.goals = [];
  });
  return store;
}
const insert = (store, id, doc) => store.run("INSERT INTO asks (id, bot_id, action, target, status, doc, created_at) VALUES (?,'scout','signin','https://x.test','pending',?,?)", id, doc, new Date().toISOString());

test('#37: a restored sign-in card whose doc is JSON null is refused by name, never half-read', async t => {
  const store = await rig(t);
  insert(store, 'a2', 'null');
  const backup = exportBackup(store);
  // `jsonShape` refuses it upstream with a clear sentence: better than a restore that half-read a card.
  assert.throws(() => importBackup(store, backup), error => /asks has invalid doc JSON/.test(error.message));
});

test('#37: a restored sign-in card with an empty doc is declined too', async t => {
  const store = await rig(t);
  insert(store, 'a3', '');
  const backup = exportBackup(store);
  assert.doesNotThrow(() => importBackup(store, backup));
  // A row with no doc at all restores fine; the card is still declined.
  const row = store.get('SELECT status FROM asks WHERE id=?', 'a3');
  assert.equal(row?.status, 'declined');
});

test('#37: the decline itself is defensive: a doc it cannot read is replaced, not thrown on', async () => {
  // The function is reachable from more than the one import path, so it is tested directly as well.
  const {declineRestoredSigninForTest} = await import('../src/backup.js');
  for (const doc of ['{not json', '', null, undefined, '[1,2]', 'null']) {
    const row = {id: 'x', action: 'signin', status: 'pending', doc};
    const out = declineRestoredSigninForTest(row, '2026-11-28T00:00:00.000Z');
    assert.equal(out.status, 'declined', String(doc));
    const parsed = JSON.parse(out.doc);
    assert.equal(parsed.status, 'declined');
    assert.equal(parsed.action, 'signin');
  }
  // A readable doc keeps its own fields.
  const kept = declineRestoredSigninForTest({id: 'x', action: 'signin', status: 'pending', doc: JSON.stringify({action: 'signin', site: 'crm.example.com', expiresAt: 'x'})}, '2026-11-28T00:00:00.000Z');
  assert.equal(JSON.parse(kept.doc).site, 'crm.example.com');
  assert.equal(JSON.parse(kept.doc).expiresAt, undefined, 'an ended card keeps no expiry');
});

test('#37: a malformed doc is refused by name rather than crashing mid-row', async t => {
  const store = await rig(t);
  insert(store, 'a1', '{not json');
  const backup = exportBackup(store);
  // The upstream check refuses the file with a clear sentence: a restore that half-read a card would be worse than a refusal.
  assert.throws(() => importBackup(store, backup), error => /asks has invalid doc JSON/.test(error.message));
});
