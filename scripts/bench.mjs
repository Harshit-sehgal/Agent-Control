#!/usr/bin/env node
/** What the server's hot paths cost, on a workspace built to be realistic.
 *
 * Every optimisation this repo has made was measured first, by hand, with a script like this one. Keeping it means the next
 * person starts from numbers instead of a profiler, and a regression has something to fail against.
 *
 * Run: npm run bench
 *
 * It builds a throwaway database (six bots, 300-message chats, 200 finished runs, 20 goals with 50 blueprint versions, 50
 * queued tasks), measures each path, and writes nothing outside its own temp folder.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {SqliteStore} from '../src/sqlite-store.js';
import {createApp} from '../src/app.js';
import {keepVersion} from '../src/goal-versions.js';

const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const CHATS = 6, MESSAGES = 300, RUNS = 200, GOALS = 20, VERSIONS = 50;

const now = Date.UTC(2026, 10, 29, 12);
const at = minutesAgo => new Date(now - minutesAgo * 60000).toISOString();

async function workspace() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bench-'));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'home', name: 'Home', description: '', bots: Array.from({length: CHATS}, (_, i) => ({id: `b${i}`, name: `Bot ${i}`, instructions: 'x'.repeat(200)}))}];
    s.chats = Object.fromEntries(Array.from({length: CHATS}, (_, g) => [`b${g}`, Array.from({length: MESSAGES}, (_, i) => ({
      id: `m${g}-${i}`, role: i % 2 ? 'bot' : 'user', text: 'x'.repeat(300), at: at(MESSAGES - i),
    }))]));
    s.groupRuns = Array.from({length: RUNS}, (_, i) => ({
      id: `r${i}`, groupId: 'home', input: 'x', recipients: ['b0'], mode: 'all', status: 'completed', currentStep: 1,
      createdAt: at(i), trace: [],
    }));
    s.goals = Array.from({length: GOALS}, (_, i) => ({id: `g${i}`, groupId: 'home', title: `Goal ${i}`, status: 'active', ceilings: {}, metrics: [], versions: []}));
    s.tasks = Array.from({length: 50}, (_, i) => ({id: `t${i}`, kind: 'bot-task', title: `Task ${i}`, status: 'queued', runAt: at(-i), payload: {message: 'x'.repeat(100)}}));
  });
  // Fifty kept versions each, in their table (as the app writes them since schema v18).
  for (let i = 0; i < GOALS; i++) {
    for (let v = 1; v <= VERSIONS; v++) keepVersion(store, `g${i}`, {version: v, blueprint: {roles: [{key: 'lead', job: 'x'.repeat(400)}], playbooks: [], lanes: [], collections: []}});
  }
  return {dir, store};
}

const time = async (label, runs, fn) => {
  // One warm-up, then the mean of `runs`.
  await fn();
  const started = performance.now();
  for (let i = 0; i < runs; i++) await fn();
  const ms = (performance.now() - started) / runs;
  console.log(`  ${label.padEnd(34)} ${ms.toFixed(3).padStart(7)} ms`);
  return ms;
};

const {dir, store} = await workspace();
const app = createApp({
  store,
  auth: {session: () => ({email: 'o@x.test', role: 'owner', workspaceId: 'default', userId: 'o'}), hasPassword: () => false, listWorkspaces: () => [], roleOf: () => 'owner'},
  workspaces: {get: () => store, holding: () => store, stores: () => [store]},
  push: {}, version: 'bench',
});
const get = async url => {
  const req = Object.assign(Readable.from([]), {method: 'GET', url, headers: {host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', cookie: 'agent_session=o'}, socket: {remoteAddress: '127.0.0.1'}});
  const res = {status: null, statusCode: 200, body: null, writeHead(s) { this.status = s; this.statusCode = s; return this; }, end(b) { this.body = b; }, setHeader() {}, getHeader() {}};
  await app.handler(req, res);
  return res;
};

console.log(`\nWorkspace: ${CHATS} chats x ${MESSAGES} messages, ${RUNS} runs, ${GOALS} goals x ${VERSIONS} versions, 50 tasks\n`);

const state = await get('/api/state');
console.log(`  GET /api/state payload             ${(state.body.length / 1024).toFixed(0).padStart(7)} KB\n`);

await time('store.readonly()', 2000, () => store.readonly());
await time('store.read()  (deep clone)', 1000, () => store.read());
await time('store.update, no-op', 300, () => store.update(() => true));
await time('store.update, one goal field', 300, () => store.update(s => { s.goals[0].title = 'x'; return true; }));
await time('store.update, one chat line', 300, () => store.update(s => { s.chats.b0.push({id: `n${Math.random()}`, role: 'user', text: 'hi', at: new Date().toISOString()}); return true; }));
await time('GET /api/state', 200, () => get('/api/state'));
await time('GET /api/goals', 200, () => get('/api/goals'));
await time('GET /api/health', 200, () => get('/api/health'));

const health = JSON.parse((await get('/api/health')).body);
console.log(`\n  the server's own numbers: ${JSON.stringify(health.requests)}\n`);

// Reopening the file, which is what a restart costs.
const reopened = [];
for (let i = 0; i < 3; i++) {
  const t0 = performance.now();
  const again = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  reopened.push(performance.now() - t0);
  await again.close();
}
console.log(`  reopen the database                 ${(reopened.reduce((a, b) => a + b, 0) / reopened.length).toFixed(1).padStart(7)} ms\n`);

await store.close();
await fs.rm(dir, {recursive: true, force: true});
