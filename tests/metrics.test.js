// The server measured nothing about its own request path, so "which route is slow" was a guess. `src/metrics.js` keeps a
// small bounded record per route *shape*, and `/api/health` answers it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {SqliteStore} from '../src/sqlite-store.js';
import {createApp} from '../src/app.js';
import {recordRequest, routeShape, slowRoutes, requestSummary, MAX_ROUTES} from '../src/metrics.js';

const book = () => ({routes: {}, size: 0, at: 0});

test('a route shape folds ids together, so a hundred groups are one row', () => {
  assert.equal(routeShape('/api/groups/h-1/bots'), '/api/groups/:x/bots');
  assert.equal(routeShape('/api/goals/3f2a4b1c-1111-4222-8333-444455556666/outbox'), '/api/goals/:x/outbox');
  assert.equal(routeShape('/api/tasks/42/retry'), '/api/tasks/:x/retry');
  assert.equal(routeShape('/api/state?x=1'), '/api/state', 'a query string is not part of the shape');
  assert.equal(routeShape('/api/health'), '/api/health', 'a fixed path is its own shape');
});

test('the record keeps count, average, slowest and errors, and is bounded', () => {
  const into = book();
  recordRequest(into, '/api/state', {ms: 10, status: 200});
  recordRequest(into, '/api/state', {ms: 30, status: 500});
  const row = into.routes['/api/state'];
  assert.equal(row.count, 2);
  assert.equal(row.ms, 40);
  assert.equal(row.slowest, 30, 'the slowest is the worst one');
  assert.equal(row.errors, 1, 'a 5xx is an error; a 4xx is the caller\'s mistake');
  const [line] = slowRoutes(into);
  assert.deepEqual(line, {route: '/api/state', count: 2, avgMs: 20, slowestMs: 30, errors: 1});
  // A 4xx is not a server error.
  recordRequest(into, '/api/x', {ms: 1, status: 404});
  assert.equal(into.routes['/api/x'].errors, 0);
});

test('past MAX_ROUTES the map stops growing and counts the rest as `other`', () => {
  const into = book();
  for (let i = 0; i < MAX_ROUTES; i++) recordRequest(into, `/api/r${i}`, {ms: 1, status: 200});
  assert.equal(Object.keys(into.routes).length, MAX_ROUTES);
  recordRequest(into, '/api/a-new-one', {ms: 1, status: 200});
  assert.ok(Object.keys(into.routes).length <= MAX_ROUTES + 1, 'the record stays bounded, plus the `other` row');
  assert.equal(into.routes.other.count, 1);
  // And a shape it already has is still counted exactly, not folded into `other`.
  recordRequest(into, '/api/r0', {ms: 1, status: 200});
  assert.equal(into.routes['/api/r0'].count, 2);
});

test('the summary is nothing until a request has been counted', () => {
  assert.equal(requestSummary(book()), null);
  const into = book();
  recordRequest(into, '/api/state', {ms: 4, status: 200});
  assert.deepEqual(requestSummary(into).count, 1);
  assert.equal(requestSummary(into).slowest.route, '/api/state');
  // A nonsense duration cannot poison the average.
  recordRequest(into, '/api/state', {ms: NaN, status: 200});
  assert.equal(requestSummary(into).avgMs, 2);
});

test('/api/health answers what the server is spending its time on, and does not count itself', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'metrics-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  const app = createApp({store, auth: {session: () => ({email: 'o@x.test', role: 'owner', workspaceId: 'default', userId: 'o'}), hasPassword: () => false, listWorkspaces: () => [], roleOf: () => 'owner'}, workspaces: {get: () => store, holding: () => store, stores: () => [store]}, push: {}, version: 't'});
  const get = async url => {
    const req = Object.assign(Readable.from([]), {method: 'GET', url, headers: {host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', cookie: 'agent_session=o'}, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, statusCode: null, writeHead(s) { this.status = s; this.statusCode = s; return this; }, end(b) { this.body = b; }, setHeader() {}, getHeader() {}};
    await app.handler(req, res);
    return {status: res.status, body: res.body ? JSON.parse(res.body) : null};
  };
  // Two requests are counted; the health probe is not.
  await get('/api/state');
  await get('/api/state');
  await get('/api/health');
  const health = await get('/api/health');
  assert.equal(health.body.requests.count, 2, 'only the two real requests are in the record');
  assert.equal(health.body.slow[0].route, '/api/state');
  assert.ok(health.body.slow[0].count === 2);
});
