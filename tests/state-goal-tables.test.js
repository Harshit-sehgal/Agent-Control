// The snapshot carries what lives in the direct-SQL tables (a goal's notes, records and outbox), so a write there must
// change its ETag, and each goal must carry its notebook and counts as `GET /api/goals` gives them (audit of 30 Nov 2026,
// store finding 6 and UI findings 4 and 7).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {SqliteStore} from '../src/sqlite-store.js';
import {createApp} from '../src/app.js';
import {makeGoal} from '../shared/goals.js';
import {addNote, upsertRecord} from '../src/records.js';

async function rig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'state-tables-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => { s.goals = [makeGoal({id: 'g1', groupId: s.groups[0].id, title: 'G'})]; });
  const app = createApp({store, auth: {session: () => ({email: 'o@x.test', role: 'owner', workspaceId: 'default', userId: 'o'}), hasPassword: () => false, listWorkspaces: () => [], roleOf: () => 'owner'}, workspaces: {get: () => store, holding: () => store}, push: {}, version: 't'});
  const get = async (url, etag) => {
    const headers = {host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', cookie: 'agent_session=o', ...(etag ? {'if-none-match': etag} : {})};
    const req = Object.assign(Readable.from([]), {method: 'GET', url, headers, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, h: {}, writeHead(s, h) { this.status = s; Object.assign(this.h, h || {}); return this; }, end(b) { this.body = b; }, setHeader(k, v) { this.h[k] = v; }, getHeader(k) { return this.h[k]; }};
    await app.handler(req, res);
    return {status: res.status, etag: res.h.ETag || res.h.etag, body: res.body ? JSON.parse(res.body) : null};
  };
  return {store, get};
}

test('an unchanged snapshot still answers 304', async t => {
  const {get} = await rig(t);
  const first = await get('/api/state');
  assert.equal((await get('/api/state', first.etag)).status, 304);
});

test('a note, a record or an outbox row written by SQL alone changes the ETag', async t => {
  const {store, get} = await rig(t);
  const writes = [
    () => addNote(store, 'g1', 'a note a bot wrote'),
    () => upsertRecord(store, 'g1', 'leads', {name: 'Acme'}),
    () => store.run("INSERT INTO outbox_items (id, goal_id, payload, payload_hash, status, created_at, updated_at) VALUES ('o1','g1','{\"title\":\"Hi\"}','h','draft','2026-11-30T00:00:00.000Z','2026-11-30T00:00:00.000Z')"),
    () => store.run("UPDATE outbox_items SET status='approved' WHERE id='o1'"),
  ];
  for (const write of writes) {
    const before = await get('/api/state');
    write();
    const after = await get('/api/state', before.etag);
    assert.equal(after.status, 200, `${write} must not be hidden behind a 304`);
  }
});

test('each goal in the snapshot carries its notebook and counts, as GET /api/goals does', async t => {
  const {store, get} = await rig(t);
  addNote(store, 'g1', 'first line');
  addNote(store, 'g1', 'second line');
  upsertRecord(store, 'g1', 'leads', {name: 'Acme'});
  const snap = (await get('/api/state')).body;
  const listed = (await get('/api/goals')).body;
  assert.deepEqual(snap.goals, listed.goals);
  const goal = snap.goals[0];
  assert.deepEqual(goal.notes.map(n => n.text), ['second line', 'first line'], 'newest first');
  assert.deepEqual({records: goal.counts.records, notes: goal.counts.notes}, {records: 3, notes: 2});
});
