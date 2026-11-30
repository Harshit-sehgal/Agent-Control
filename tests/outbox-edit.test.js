// Spec §8.2: Edit opens an item's fields, saves them back as a draft, and the approval's hash is taken again over the new
// payload. Only what the item says (its title, its preview, its call's arguments or its skill's parameters) can change:
// the connector, the tool, the skill and its version, the lane and the account stay what the owner approved.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Readable} from 'node:stream';
import {SqliteStore} from '../src/sqlite-store.js';
import {editFields, editItem, editChanges} from '../shared/outbox.js';

const item = () => ({id: 'i1', goalId: 'g1', lane: 'mail', account: 'a@x.test', status: 'approved', title: 'Hello', preview: 'Hi there', action: {connector: {id: 'gmail', tool: 'send', args: {to: 'b@x.test', body: 'Hi there', count: 2}}}});

test('Edit opens the item\'s own fields and turns the form back into changes', () => {
  const fields = editFields(item());
  assert.deepEqual(fields.map(f => f.name), ['title', 'preview', 'arg:to', 'arg:body', 'arg:count']);
  const changes = editChanges(item(), {title: 'Hello again', preview: 'Hi', 'arg:to': 'c@x.test', 'arg:body': 'Hi', 'arg:count': '3'});
  assert.deepEqual(changes, {title: 'Hello again', preview: 'Hi', args: {to: 'c@x.test', body: 'Hi', count: 3}});
  assert.match(editChanges(item(), {'arg:count': 'many'}).refusal, /number/);
});

test('an edit changes only what the item says, and refuses anything else', () => {
  const out = editItem(item(), {title: 'New', args: {to: 'c@x.test', body: 'Bye', count: 2}});
  assert.equal(out.refusal, undefined);
  assert.deepEqual(out.action, {connector: {id: 'gmail', tool: 'send', args: {to: 'c@x.test', body: 'Bye', count: 2}}});
  assert.equal(out.title, 'New');
  assert.match(editItem(item(), {args: {to: 'c@x.test', bcc: 'all@x.test'}}).refusal, /bcc/);
  assert.match(editItem(item(), {tool: 'delete'}).refusal, /only/i);
  assert.match(editItem({...item(), status: 'sent'}, {title: 'x'}).refusal, /gone out/);
  const skill = {...item(), action: {skill: {id: 'message', version: 2, params: {text: 'a'}}}};
  assert.deepEqual(editItem(skill, {params: {text: 'b'}}).action, {skill: {id: 'message', version: 2, params: {text: 'b'}}});
});

async function rig(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'outbox-edit-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'team', name: 'Team', description: '', bots: [{id: 'lead', name: 'Lead', instructions: 'x', type: 'custom'}]}];
    s.goals = [{id: 'g1', groupId: 'team', title: 'Leads', status: 'active', leadBotId: 'lead', ceilings: {}, metrics: [], lanes: {mail: {account: 'a@x.test'}}}];
    s.connectors = [{id: 'gmail', kind: 'mcp', name: 'Gmail', status: 'ready'}];
  });
  const {createApp} = await import('../src/app.js');
  const app = createApp({store, auth: {session: () => ({email: 'o@x.test', role: 'owner', workspaceId: 'default'})}, workspaces: {get: () => store, holding: () => store}, push: {}, version: 't'});
  const send = async (method, url, body = null) => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {method, url, headers: {host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', cookie: 'agent_session=o', ...(body ? {'content-type': 'application/json'} : {})}, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, writeHead(status) { this.status = status; return this; }, setHeader() {}, end(b) { this.body = b; }};
    await app.handler(req, res);
    return {status: res.status, body: res.body ? JSON.parse(res.body) : null};
  };
  return {store, send};
}

test('the route saves the edit as a draft and takes the hash again over the new payload', async t => {
  const {send} = await rig(t);
  const made = await send('POST', '/api/goals/g1/outbox', {lane: 'mail', account: 'a@x.test', title: 'Hello', preview: 'Hi', action: {connector: {id: 'gmail', tool: 'send', args: {to: 'b@x.test', body: 'Hi'}}}});
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const {id, payloadHash} = made.body.item;
  const edited = await send('POST', `/api/goals/g1/outbox/${id}`, {answer: 'edit', changes: {title: 'Hello again', args: {to: 'c@x.test', body: 'Hi'}}});
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.item.status, 'draft');
  assert.equal(edited.body.item.title, 'Hello again');
  assert.equal(edited.body.item.action.connector.args.to, 'c@x.test');
  assert.notEqual(edited.body.item.payloadHash, payloadHash, 'the approval will cover the new payload');
  assert.equal((await send('POST', `/api/goals/g1/outbox/${id}`, {answer: 'edit', changes: {args: {to: 'c@x.test', cc: 'x@x.test'}}})).status, 400);
});

// The Pages demo saves the same edit.
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let storage = {getItem: () => null, setItem: () => {}};
globalThis.window = globalThis.window || {};
Object.defineProperty(globalThis, 'localStorage', {configurable: true, get: () => storage, set: value => { storage = value; }});

test('the demo saves an edit back as a draft', async () => {
  const {installWebLocks} = await import('./web-locks.js');
  installWebLocks();
  const map = new Map();
  storage = {getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value))};
  const KEY = 'agent-control-ghpages-v1';
  map.set(KEY, JSON.stringify({groups: [{id: 'team', name: 'Team', description: '', bots: []}], goals: [{id: 'g1', groupId: 'team', title: 'Leads', status: 'active', ceilings: {}, metrics: []}], outboxItems: [{...item(), status: 'draft'}]}));
  await import(path.join(root, 'shared/local-api.js'));
  const out = await globalThis.window.AGENT_LOCAL_API('/api/goals/g1/outbox/i1', 'POST', {answer: 'edit', changes: {preview: 'Bye', args: {to: 'b@x.test', body: 'Bye', count: 2}}});
  assert.equal(out.item.status, 'draft');
  assert.equal(out.item.preview, 'Bye');
  assert.equal(JSON.parse(map.get(KEY)).outboxItems[0].action.connector.args.body, 'Bye');
});
