// The snapshot ships each chat's newest messages only; the rest are read on demand. A 300-message chat was 650 KB of every
// poll, and the page shows one chat at a time.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {SqliteStore} from '../src/sqlite-store.js';
import {createApp} from '../src/app.js';
import {SNAPSHOT_CHAT_MESSAGES} from '../src/routes-workflow.js';
import {MAX_CHAT_MESSAGES} from '../shared/chats.js';

async function rig(t, role = 'owner') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'window-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'home', name: 'Home', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x', settings: {}}]}];
    s.chats = {scout: Array.from({length: MAX_CHAT_MESSAGES}, (_, i) => ({id: `m${i}`, role: i % 2 ? 'bot' : 'user', text: `line ${i}`, at: new Date(Date.UTC(2026, 10, 29, 0, i)).toISOString()}))};
  });
  const app = createApp({store, auth: {session: () => ({email: 'o@x.test', role, workspaceId: 'default', userId: 'o'}), hasPassword: () => false, listWorkspaces: () => [], roleOf: () => role}, workspaces: {get: () => store, holding: () => store}, push: {}, version: 't'});
  const get = async url => {
    const req = Object.assign(Readable.from([]), {method: 'GET', url, headers: {host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', cookie: 'agent_session=o'}, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, writeHead(s) { this.status = s; return this; }, end(b) { this.body = b; }, setHeader() {}, getHeader() {}};
    await app.handler(req, res);
    return {status: res.status, body: res.body ? JSON.parse(res.body) : null};
  };
  return {store, get};
}

test('the snapshot carries a window of each chat, newest first, not the whole history', async t => {
  const {get} = await rig(t);
  const snap = await get('/api/state');
  const chat = snap.body.chats.scout;
  assert.equal(chat.length, SNAPSHOT_CHAT_MESSAGES, 'a window, not all 300');
  assert.equal(chat.at(-1).id, `m${MAX_CHAT_MESSAGES - 1}`, 'the newest message is there');
  assert.equal(chat[0].id, `m${MAX_CHAT_MESSAGES - SNAPSHOT_CHAT_MESSAGES}`, 'and it starts exactly one window back');
  // The whole payload is metadata-sized: the point of the window.
  assert.ok(snap.body.chats.scout.length < MAX_CHAT_MESSAGES);
});

test('the rest of a chat is read on demand, before the oldest message the page has', async t => {
  const {get} = await rig(t);
  const first = (await get('/api/state')).body.chats.scout[0];
  const older = await get(`/api/chats/scout/messages?limit=100&before=${encodeURIComponent(first.id)}`);
  assert.equal(older.status, 200, older.body?.error);
  assert.equal(older.body.total, MAX_CHAT_MESSAGES, 'the caller can tell how much more there is');
  assert.equal(older.body.messages.length, 100);
  // Everything it returns is older than the anchor, and in order, so prepending it keeps the chat's order.
  assert.equal(older.body.messages.at(-1).id, `m${MAX_CHAT_MESSAGES - SNAPSHOT_CHAT_MESSAGES - 1}`);
  const ids = older.body.messages.map(m => Number(String(m.id).slice(1)));
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b), 'oldest first');
  // Asking again from that block's first message walks further back, so a reader can keep scrolling.
  const further = await get(`/api/chats/scout/messages?limit=100&before=${encodeURIComponent(older.body.messages[0].id)}`);
  assert.ok(further.body.messages.length > 0);
  assert.ok(further.body.messages.every(m => Number(String(m.id).slice(1)) < Number(String(older.body.messages[0].id).slice(1))));
});

test('a chat with less than a window, an unknown key, and a bad limit are all answered sanely', async t => {
  const {store, get} = await rig(t);
  await store.update(s => { s.chats.tiny = [{id: 'x1', role: 'user', text: 'hi', at: new Date().toISOString()}]; });
  // Fewer messages than the window: all of them ride in the snapshot.
  assert.equal((await get('/api/state')).body.chats.tiny.length, 1);
  // A key nothing has keeps the same shape.
  const none = await get('/api/chats/nothing/messages');
  assert.deepEqual(none.body.messages, []);
  assert.equal(none.body.total, 0);
  // A limit of nonsense is the default, never a crash or an unbounded read.
  assert.equal((await get('/api/chats/scout/messages?limit=abc')).body.messages.length, 100);
  assert.equal((await get('/api/chats/scout/messages?limit=99999')).body.messages.length, MAX_CHAT_MESSAGES, 'capped at what the server keeps');
});

test('the snapshot carries the newest runs only, newest first', async t => {
  const {store, get} = await rig(t);
  const {SNAPSHOT_RUNS} = await import('../src/routes-workflow.js');
  await store.update(s => {
    s.groupRuns = Array.from({length: 200}, (_, i) => ({id: `r${i}`, groupId: 'home', input: 'x', recipients: ['scout'], mode: 'all', status: 'completed', currentStep: 1, createdAt: new Date(Date.UTC(2026, 10, 29, 0, i)).toISOString(), trace: []}));
  });
  const runs = (await get('/api/state')).body.groupRuns;
  assert.equal(runs.length, SNAPSHOT_RUNS, 'a window of runs, not 200 finished ones with their traces');
  // Newest first, which is the order `recentRuns` sorts into anyway, so nothing on screen changes.
  const dates = runs.map(r => r.createdAt);
  assert.deepEqual(dates, [...dates].sort().reverse(), 'newest first');
  assert.equal(runs[0].id, 'r199', 'the newest run is there');
});

// Audit of 30 Nov 2026, store findings 4, 7 and 9.
const BUSY = ['running', 'queued', 'awaiting_browser', 'awaiting_ask', 'awaiting_plan', 'awaiting_checkpoint', 'awaiting_limit'];

test('a run that is not finished rides in the snapshot however many newer runs finished', async t => {
  const {store, get} = await rig(t);
  const {SNAPSHOT_RUNS} = await import('../src/routes-workflow.js');
  await store.update(s => {
    const waiting = BUSY.map((status, i) => ({id: `w-${status}`, groupId: 'home', input: 'x', recipients: ['scout'], mode: 'all', status, currentStep: 1, createdAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(), trace: []}));
    const finished = Array.from({length: 60}, (_, i) => ({id: `r${i}`, groupId: 'home', input: 'x', recipients: ['scout'], mode: 'all', status: i % 3 ? 'completed' : 'failed', currentStep: 1, createdAt: new Date(Date.UTC(2026, 10, 29, 0, i)).toISOString(), trace: []}));
    s.groupRuns = [...waiting, ...finished];
  });
  const runs = (await get('/api/state')).body.groupRuns;
  for (const status of BUSY) assert.ok(runs.some(r => r.id === `w-${status}`), `a ${status} run is kept`);
  assert.equal(runs.filter(r => !BUSY.includes(r.status)).length, SNAPSHOT_RUNS, 'plus the newest finished ones');
  assert.ok(runs.some(r => r.id === 'r59') && !runs.some(r => r.id === 'r0'), 'the newest finished, not the oldest');
  const dates = runs.map(r => r.createdAt);
  assert.deepEqual(dates, [...dates].sort().reverse(), 'still newest first');
});

test('a viewer may scroll back, as the snapshot already lets them read every chat', async t => {
  const {get} = await rig(t, 'viewer');
  assert.equal((await get('/api/state')).status, 200);
  const older = await get('/api/chats/scout/messages?limit=100&before=m250');
  assert.equal(older.status, 200, older.body?.error);
  assert.equal(older.body.messages.at(-1).id, 'm249');
});

test('scrolling back from the very first message returns nothing older, not the newest page again', async t => {
  const {get} = await rig(t);
  const out = await get('/api/chats/scout/messages?limit=100&before=m0');
  assert.deepEqual(out.body.messages, []);
  assert.equal(out.body.total, MAX_CHAT_MESSAGES);
});

// Audit of 30 Nov 2026, store finding 5: search reads every stored message, not the snapshot's window.
test('message search finds a line older than the snapshot window, for a viewer too', async t => {
  const {store, get} = await rig(t, 'viewer');
  await store.update(s => { s.chats.scout[10].text = 'invoice from Acme'; });
  assert.ok(!(await get('/api/state')).body.chats.scout.some(m => m.id === 'm10'), 'the line is not in the snapshot');
  const out = await get('/api/search/messages?q=acme');
  assert.equal(out.status, 200, out.body?.error);
  assert.deepEqual(out.body.hits.map(h => [h.kind, h.id, h.chatKey, h.messageId]), [['bot', 'scout', 'scout', 'm10']]);
  assert.deepEqual((await get('/api/search/messages?q=')).body.hits, [], 'an empty query finds nothing');
  const many = await get(`/api/search/messages?q=line`);
  assert.equal(many.body.hits.length, 30, 'capped');
  assert.equal(many.body.hits[0].messageId, `m${MAX_CHAT_MESSAGES - 1}`, 'newest first');
  assert.equal((await get(`/api/search/messages?q=${'a'.repeat(5000)}`)).body.q.length, 200, 'a long query is cut');
});
