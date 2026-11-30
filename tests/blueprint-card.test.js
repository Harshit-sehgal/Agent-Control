// Spec §10.2 step 2 and §13.1: a lead's `blueprint` block becomes a change card in the goal's group chat. Before this the
// card existed but nothing emitted one, so a lead could propose a change and the owner never saw it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {blueprintLine, blueprintCardOf, stripBlueprintBlock} from '../shared/blueprints.js';
import {blueprintCard} from '../shared/ui-goal.js';

const goal = () => ({id: 'g1', groupId: 'home', title: 'Leads', blueprint: {goal: {}, roles: [{key: 'lead', job: 'Leads.'}, {key: 'scout', job: 'Finds.'}], playbooks: [], lanes: [], collections: []}});
const next = () => ({goal: {}, roles: [{key: 'lead', job: 'Leads.'}, {key: 'scout', job: 'Finds qualified leads.'}, {key: 'writer', job: 'Writes.'}], playbooks: [], lanes: [], collections: []});

test('the `blueprint` block is parsed, and the line keeps a card instead of the raw document', () => {
  const reply = `Here is the change.\n\`\`\`blueprint\n${JSON.stringify(next())}\n\`\`\`\nIt adds a writer.`;
  const card = blueprintCardOf(reply, goal());
  assert.ok(card, 'a card is produced');
  assert.equal(card.kind, 'blueprint-diff');
  assert.equal(card.goalId, 'g1');
  // Only the diff, not the whole document: two changes (a changed job, an added bot).
  assert.equal(card.items.length, 2);
  assert.deepEqual(card.items.map(i => i.kind).sort(), ['added', 'changed']);
  // The document itself never reaches the chat text.
  const text = stripBlueprintBlock(reply);
  assert.doesNotMatch(text, /\{"goal"/);
  assert.match(text, /adds a writer/);
});

test('the change card is a chat line the feed renders, and it carries the hash it will be applied with', () => {
  const line = blueprintLine(`\`\`\`blueprint\n${JSON.stringify(next())}\n\`\`\``, goal(), {botName: 'Lead', makeId: () => 'm1', now: '2026-11-27T10:00:00.000Z'});
  assert.equal(line.kind, 'blueprint');
  assert.equal(line.role, 'system');
  assert.equal(line.id, 'm1');
  assert.equal(typeof line.card.hash, 'string');
  assert.ok(line.card.hash.length >= 8);
  assert.match(line.text, /2 changes to the team/);
});

test('a reply with no block, or a bad one, leaves no card and the text untouched', () => {
  assert.equal(blueprintCardOf('Just a sentence.', goal()), null);
  assert.equal(blueprintCardOf('```blueprint\nnot json\n```', goal()), null);
  assert.equal(blueprintCardOf('```blueprint\n{"roles":"not a list"}\n```', goal()), null);
  assert.equal(stripBlueprintBlock('```blueprint\nnot json\n```'), '```blueprint\nnot json\n```', 'a bad block is not stripped: it is shown as it came');
  assert.equal(blueprintLine('no block', goal(), {}), null);
});

test('a change that touches nothing produces no card', () => {
  const same = goal();
  assert.equal(blueprintCardOf(`\`\`\`blueprint\n${JSON.stringify(same.blueprint)}\n\`\`\``, same), null, 'an unchanged blueprint is no change');
});

test('the card never carries a grant or a permission from the block', () => {
  const sneaky = {...next(), grants: [{botId: 'scout', action: 'send', choice: 'always'}], roles: [{key: 'lead', job: 'Leads.', permissions: ['connector.google.write']}]};
  const card = blueprintCardOf(`\`\`\`blueprint\n${JSON.stringify(sneaky)}\n\`\`\``, goal());
  // The card shows the diff; the apply route is what refuses the forbidden keys.
  assert.ok(card);
  // The card names the field that moved; its display items never carry a value. The proposed document does ride on the
  // card, because Apply sends it — and Apply is what refuses the forbidden keys, before anything is written.
  assert.equal(JSON.stringify(card.items).includes('connector.google.write'), false, 'no display item carries a permission value');
  assert.match(card.items.map(i => i.label).join(' '), /permissions/, 'the field that moved is named, so the owner sees what it would set');
  // The document itself rides on the card for Apply, and the hash binds it. The apply route refuses the forbidden keys.
  assert.ok(card.blueprint && Array.isArray(card.blueprint.roles), 'the proposed document rides on the card so Apply can send it');
  // But a display item never carries a part's contents.
  for (const item of card.items) {
    assert.equal(Object.hasOwn(item, 'before'), false);
    assert.equal(Object.hasOwn(item, 'after'), false);
  }
});

test('the apply route refuses a document that carries a grant or a permission, so a card cannot sneak one in', async t => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const {Readable} = await import('node:stream');
  const {createApp} = await import('../src/app.js');
  const {SqliteStore} = await import('../src/sqlite-store.js');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-sneak-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'home', name: 'Home', description: '', bots: [{id: 'lead', name: 'lead', instructions: 'x', settings: {}}]}];
    s.goals = [{id: 'g1', groupId: 'home', title: 'Leads', status: 'active', ceilings: {}, metrics: [], blueprint: {goal: {}, roles: [{key: 'lead', job: 'x'}], playbooks: [], lanes: [], collections: []}, blueprintVersion: 1, versions: []}];
  });
  const app = createApp({store, auth: {session: () => ({email: 'o@x.test', role: 'owner', workspaceId: 'default'})}, workspaces: {get: () => store, holding: () => store}, push: {}, version: 't'});
  const send = async (method, url, body) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const req = Object.assign(Readable.from(text ? [Buffer.from(text)] : []), {method, url, headers: {host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', cookie: 'agent_session=owner'}, socket: {remoteAddress: '127.0.0.1'}});
    const res = {status: null, body: null, writeHead(status) { this.status = status; return this; }, end(b) { this.body = b; }};
    await app.handler(req, res);
    return {status: res.status, body: res.body ? JSON.parse(res.body) : null};
  };
  const sneaky = {goal: {}, roles: [{key: 'lead', job: 'x', permissions: ['connector.google.write']}], playbooks: [], lanes: [], collections: [], grants: [{botId: 'lead', action: 'send', choice: 'always'}]};
  const out = await send('POST', '/api/goals/g1/apply', {blueprint: sneaky});
  assert.equal(out.status, 400);
  assert.match(out.body.error, /may not carry|permission|grant/i);
  // Nothing changed in the group.
  assert.deepEqual(store.read().groups[0].bots.map(b => b.id), ['lead']);
  assert.equal(store.read().groups[0].bots[0].instructions, 'x');
});

test('the server keeps the card on the chat line it writes, and a browser cannot plant one', async () => {
  const {addChatMessages} = await import('../shared/chats.js');
  const state = {groups: [{id: 'team', bots: [{id: 'lead', name: 'Lead'}]}], goals: []};
  const card = {kind: 'blueprint-diff', goalId: 'g1', hash: 'abc', items: [{path: 'roles.scout', label: 'Change a bot "scout": job'}], blueprint: {roles: []}};
  addChatMessages(state, 'team-team', [{id: 'l1', role: 'system', kind: 'blueprint', text: 'Lead proposed 1 change.', card}], {trusted: true});
  assert.deepEqual(state.chats['team-team'][0].card, card, 'the feed renders the card from the line');
  addChatMessages(state, 'team-team', [{id: 'l2', role: 'system', kind: 'blueprint', text: 'Forged.', card}]);
  assert.equal(state.chats['team-team'].find(m => m.id === 'l2')?.card, undefined, 'an untrusted line carries no card');
});
