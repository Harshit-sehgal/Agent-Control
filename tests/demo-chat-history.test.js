// The Pages demo answers scroll-back and message search the way the server does (audit of 30 Nov 2026, store findings
// 5 and 9). The demo keeps every message in memory, so its search reads all of them.
import test from 'node:test';
import assert from 'node:assert/strict';
import {installWebLocks} from './web-locks.js';

installWebLocks();

const saved = new Map();
globalThis.localStorage = {getItem: k => (saved.has(k) ? saved.get(k) : null), setItem: (k, v) => saved.set(k, String(v)), removeItem: k => saved.delete(k)};
globalThis.window = globalThis;
await import('../shared/local-api.js');
const call = (path, method = 'GET', body = {}) => globalThis.AGENT_LOCAL_API(path, method, body);
const KEY = 'agent-control-ghpages-v1';

async function withLongChat() {
  await call('/api/reset-workspace', 'POST');
  const s = JSON.parse(saved.get(KEY));
  const bot = s.groups[0].bots[0];
  s.chats = {[bot.id]: Array.from({length: 300}, (_, i) => ({id: `m${i}`, role: i % 2 ? 'bot' : 'user', text: i === 10 ? 'invoice from acme' : `line ${i}`, at: new Date(Date.UTC(2026, 10, 29, 0, i)).toISOString()}))};
  saved.set(KEY, JSON.stringify(s));
  return bot;
}

test('the demo reads further back with the query string the page sends', async () => {
  const bot = await withLongChat();
  const out = await call(`/api/chats/${bot.id}/messages?limit=100&before=m250`);
  assert.equal(out.total, 300);
  assert.equal(out.messages.length, 100);
  assert.equal(out.messages.at(-1).id, 'm249');
  assert.deepEqual((await call(`/api/chats/${bot.id}/messages?limit=100&before=m0`)).messages, [], 'nothing is older than the first message');
});

test('the demo searches every message it keeps', async () => {
  const bot = await withLongChat();
  const out = await call('/api/search/messages?q=acme');
  assert.equal(out.hits.length, 1);
  assert.equal(out.hits[0].messageId, 'm10');
  assert.equal(out.hits[0].id, bot.id);
  assert.deepEqual((await call('/api/search/messages?q=')).hits, []);
});

// UI finding 4: the snapshot's goals have the shape `GET /api/goals` gives, in the demo as on the server.
test('the demo snapshot gives each goal its notebook and counts as GET /api/goals does', async () => {
  await call('/api/reset-workspace', 'POST');
  const s = JSON.parse(saved.get(KEY));
  s.goals = [{id: 'g1', groupId: s.groups[0].id, title: 'G', status: 'active', ceilings: {}, metrics: [], versions: [], createdAt: '2026-11-30T00:00:00.000Z'}];
  saved.set(KEY, JSON.stringify(s));
  await call('/api/goals/g1/notes', 'POST', {text: 'first line'});
  await call('/api/goals/g1/notes', 'POST', {text: 'second line'});
  const snap = await call('/api/state');
  assert.deepEqual(snap.goals, (await call('/api/goals')).goals);
  assert.deepEqual(snap.goals[0].notes.map(n => n.text), ['second line', 'first line'], 'newest first, as the server sends');
  assert.equal(snap.goals[0].counts.notes, 2);
  assert.equal(JSON.parse(saved.get(KEY)).goals[0].notes.length, 2, 'the stored notebook is left as it was');
});
