// Every new goal and service route must survive a hostile body without a 500, and must never store what the shape rules
// refuse. This is the whole-surface version of the per-route tests: it walks each route with NaN, Infinity, a huge number, a
// string where a number belongs, an array where an object belongs, null, malformed JSON and a prototype key.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {SqliteStore} from '../src/sqlite-store.js';
import {createApp} from '../src/app.js';
import {ceilingsOf, CEILING_BACKSTOP} from '../shared/goals.js';

async function rig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hostile-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'home', name: 'Home', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x', settings: {}}]}];
    s.goals = [{id: 'g1', groupId: 'home', title: 'G', status: 'active', ceilings: {}, metrics: [],
      lanes: {mail: {account: 'a', channel: 'email', gap: {minMs: 300000, maxMs: 900000}, cap: 10}},
      blueprint: {goal: {}, roles: [], playbooks: [], lanes: [], collections: []}, blueprintVersion: 1, versions: []}];
  });
  const app = createApp({store, auth: {session: () => ({email: 'o@x.test', role: 'owner', workspaceId: 'default'})}, workspaces: {get: () => store, holding: () => store}, push: {}, version: 't'});
  const send = async (method, url, body) => {
    const text = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = Object.assign(Readable.from(text ? [Buffer.from(text)] : []), {method, url, headers: {host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', cookie: 'agent_session=owner'}, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, writeHead(status) { this.status = status; return this; }, end(b) { this.body = b; }};
    await app.handler(req, res);
    return {status: res.status, body: res.body ? JSON.parse(res.body) : null};
  };
  return {store, send};
}

const ROUTES = [
  ['POST', '/api/goals/g1/ceilings'], ['POST', '/api/goals/g1/move-bot'], ['POST', '/api/goals/g1/notes'],
  ['POST', '/api/goals/g1/outbox'], ['POST', '/api/goals/g1/lanes/mail/pause'],
  ['POST', '/api/goals/g1/blueprint/check'], ['POST', '/api/goals/g1/apply'],
  ['POST', '/api/goals/intake'], ['POST', '/api/services'], ['POST', '/api/services/x/skills'],
  ['POST', '/api/goal-templates/x/fill'], ['POST', '/api/goals/g1/outbox/ob1'], ['POST', '/api/goals/g1/standup'],
];
const BODIES = [{bots: 'lots'}, {bots: NaN}, {bots: Infinity}, {bots: 1e308}, {bots: -5}, {bots: [1, 2]},
  JSON.parse('{"__proto__": {"x": 1}}'), {constructor: {x: 1}}, null, 'not json', {sentence: 'x'.repeat(9000)},
  {metrics: 'x'}, {deep: {a: {b: {c: {d: 1}}}}}, {}, []];

test('no route answers 500 to any hostile body', async t => {
  const {send} = await rig(t);
  const failures = [];
  for (const [method, url] of ROUTES) {
    for (const body of BODIES) {
      const out = await send(method, url, body);
      if (out.status >= 500) failures.push(`${method} ${url} ${JSON.stringify(body)?.slice(0, 40)} -> ${out.status} ${out.body?.error}`);
    }
  }
  assert.deepEqual(failures, [], 'a hostile body is a 4xx, never a server fault');
});

test('a hostile ceiling body never stores a value the rules refuse', async t => {
  const {store, send} = await rig(t);
  for (const body of [{bots: 999}, {bots: 1e308}, {bots: -1}, {modelRunsPerDay: 999999}, {tokensPerDay: -5}, {minGapMs: 1}]) {
    await send('POST', '/api/goals/g1/ceilings', body);
  }
  const c = ceilingsOf(store.read().goals[0]);
  for (const [name, value] of Object.entries(c)) {
    if (typeof value !== 'number') continue;
    assert.ok(Number.isFinite(value) && value >= 0, `${name} is a real, non-negative number (got ${value})`);
    // A floor is the one ceiling where a *smaller* value is the dangerous one.
    if (name === 'minGapMs') assert.ok(value >= CEILING_BACKSTOP.minGapMs, `${name} is at least its floor`);
    else if (CEILING_BACKSTOP[name] !== undefined) assert.ok(value <= CEILING_BACKSTOP[name], `${name} is inside its backstop`);
  }
  assert.equal({}.x, undefined, 'a prototype key in a body did not reach Object.prototype');
});

test('a hostile blueprint body never writes a bot or a version', async t => {
  const {store, send} = await rig(t);
  const before = {bots: store.read().groups[0].bots.length, version: store.read().goals[0].blueprintVersion};
  for (const body of [{blueprint: null}, {blueprint: 'x'}, {blueprint: {roles: 'nope'}}, {blueprint: {grants: [{botId: 'a'}]}}, 'not json']) {
    const out = await send('POST', '/api/goals/g1/apply', body);
    assert.ok(out.status >= 400 && out.status < 500, `refused (got ${out.status})`);
  }
  assert.deepEqual({bots: store.read().groups[0].bots.length, version: store.read().goals[0].blueprintVersion}, before, 'nothing moved');
});
