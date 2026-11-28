// Spec §5.4: "Several connections per app, each its own vault credential." A second Google connection gets its own id
// (`google-2`), the old `google` keeps working, and a bot may be pinned to the ones it uses.
import test from 'node:test';
import assert from 'node:assert/strict';
import {newConnectorId, findConnector, publicConnector, connectorsForBot, mayUseConnector, envelopeConnectors, GOOGLE_ID, MAX_CONNECTORS} from '../shared/connectors.js';
import {validateBotSettings, botSettings} from '../shared/bot-settings.js';

const state = (connectors = []) => ({connectors, groups: [{id: 'home', name: 'Home', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x'}]}]});
const google = (id, account = 'sales@studio.test') => ({id, kind: 'google', name: `Gmail (${account})`, account, status: 'ready'});

test('the first Google connection keeps the old id, and a second gets its own', () => {
  const s = state();
  const first = newConnectorId(s, 'Gmail', 'google');
  assert.equal(first, GOOGLE_ID, 'the first one is still `google`, so an older grant and its calls keep working');
  s.connectors.push(google(first));
  const second = newConnectorId(s, 'Gmail', 'google');
  assert.equal(second, 'google-2');
  assert.notEqual(second, GOOGLE_ID);
  s.connectors.push(google(second, 'work@studio.test'));
  assert.equal(newConnectorId(s, 'Gmail', 'google'), 'google-3');
});

test('an app\'s connections are found by id or by name, and never two at once', () => {
  const s = state([google('google'), google('google-2', 'work@studio.test')]);
  assert.equal(findConnector(s, 'google').id, 'google');
  assert.equal(findConnector(s, 'google-2').id, 'google-2');
  // A name resolves to exactly one connection, and an unknown name to none: a name is never guessed at, because two
  // connections of one app share a prefix and picking one would run the owner's action in the wrong mailbox.
  assert.equal(findConnector(s, 'gmail (sales@studio.test)').id, 'google');
  assert.equal(findConnector(s, 'gmail (work@studio.test)').id, 'google-2');
  assert.equal(findConnector(s, 'gmail'), null, 'a prefix is not a name');
  assert.equal(findConnector(s, 'nobody'), null);
});

test('a public connector shows its account, so two of one app read apart', () => {
  const a = publicConnector(google('google'));
  const b = publicConnector(google('google-2', 'work@studio.test'));
  assert.equal(a.account, 'sales@studio.test');
  assert.equal(b.account, 'work@studio.test');
  assert.notEqual(a.id, b.id);
  // No token, no cookie: the record is metadata.
  assert.equal(Object.keys(a).includes('credentialId'), false);
});

test('a bot may be pinned to the connections it uses, and an unpinned bot keeps today\'s behaviour', () => {
  // No pin: the bot may use whatever the workspace has, as it does today.
  assert.equal(botSettings({settings: {}}).connections, null);
  // A pin is a list of ids, and it is validated so a model's text cannot invent one.
  const settings = validateBotSettings({connections: ['google', 'google-2']});
  assert.deepEqual(settings.connections, ['google', 'google-2']);
  // An empty list means "none", which is different from no pin at all.
  assert.deepEqual(validateBotSettings({connections: []}).connections, []);
  // Anything that is not a list of short ids is refused rather than stored.
  assert.equal(validateBotSettings({connections: 'google'}).connections, null);
  assert.deepEqual(validateBotSettings({connections: ['google', 'google', 42, '']}).connections, ['google']);
});

test('the connection cap is still twenty, whatever the app', () => {
  assert.equal(MAX_CONNECTORS, 20);
  const s = state(Array.from({length: MAX_CONNECTORS}, (_, i) => google(`g${i}`)));
  const id = newConnectorId(s, 'Gmail', 'google');
  assert.equal(s.connectors.some(c => c.id === id), false, 'the new id is free');
});

test('a bot sees only the connections it is pinned to, and an unpinned bot sees them all', () => {
  const s = state([google('google'), google('google-2', 'work@studio.test')]);
  s.groups[0].bots.push({id: 'writer', name: 'Writer', instructions: 'x', settings: {connections: ['google-2']}});
  const scout = s.groups[0].bots[0], writer = s.groups[0].bots[1];
  // No pin: every connection, as today.
  assert.deepEqual(connectorsForBot(s, scout).map(c => c.id), ['google', 'google-2']);
  assert.deepEqual(envelopeConnectors(s, scout).map(c => c.id), ['google', 'google-2']);
  // Pinned: only that one is described, and the model is never told about one it cannot use.
  assert.deepEqual(connectorsForBot(s, writer).map(c => c.id), ['google-2']);
  assert.deepEqual(envelopeConnectors(s, writer).map(c => c.id), ['google-2']);
  // And the gate refuses the other one.
  assert.equal(mayUseConnector(s, writer, s.connectors[0]), false);
  assert.equal(mayUseConnector(s, writer, s.connectors[1]), true);
  // An empty pin means none.
  s.groups[0].bots.push({id: 'none', name: 'None', instructions: 'x', settings: {connections: []}});
  assert.deepEqual(connectorsForBot(s, s.groups[0].bots[2]), []);
});

test('the pin is owner-only: a new bot and a model block never carry one', async () => {
  const {buildCreatedBot} = await import('../shared/bot-create.js');
  const made = buildCreatedBot({name: 'New', job: 'Writes things.', connections: ['google-2']});
  assert.equal(botSettings(made).connections, null, 'a bot made from text cannot pin a connection');
});

test('the pin is checked by the route: it must name a connection that exists, and only the owner sets it', async t => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const {Readable} = await import('node:stream');
  const {createApp} = await import('../src/app.js');
  const {SqliteStore} = await import('../src/sqlite-store.js');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'conn-pin-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'home', name: 'Home', description: '', bots: [{id: 'scout', name: 'Scout', instructions: 'x', settings: {}}]}];
    s.connectors = [{id: 'google', kind: 'google', name: 'Gmail', account: 'sales@studio.test', status: 'ready'}, {id: 'google-2', kind: 'google', name: 'Gmail work', account: 'work@studio.test', status: 'ready'}];
  });
  const roles = {owner: 'owner', member: 'member'};
  const app = createApp({store, auth: {session: cookie => (roles[cookie] ? {email: `${cookie}@x.test`, role: roles[cookie], workspaceId: 'default'} : null)}, workspaces: {get: () => store, holding: () => store}, push: {}, version: 't'});
  const send = async (method, url, {cookie = 'owner', body} = {}) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const req = Object.assign(Readable.from(text ? [Buffer.from(text)] : []), {method, url, headers: {host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', cookie: `agent_session=${cookie}`}, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, writeHead(status) { this.status = status; return this; }, end(b) { this.body = b; }};
    await app.handler(req, res);
    return {status: res.status, body: res.body ? JSON.parse(res.body) : null};
  };
  // Only the owner sets a pin.
  assert.equal((await send('PATCH', '/api/groups/home/bots/scout', {cookie: 'member', body: {settings: {connections: ['google']}}})).status, 403);
  // A pin naming a connection that is gone is refused, never silently dropped.
  const gone = await send('PATCH', '/api/groups/home/bots/scout', {body: {settings: {connections: ['nope']}}});
  assert.equal(gone.status, 400);
  assert.match(gone.body.error, /does not exist: nope/);
  // A real one is stored.
  const ok = await send('PATCH', '/api/groups/home/bots/scout', {body: {settings: {connections: ['google-2']}}});
  assert.equal(ok.status, 200, ok.body?.error);
  assert.deepEqual(store.read().groups[0].bots[0].settings.connections, ['google-2']);
});
