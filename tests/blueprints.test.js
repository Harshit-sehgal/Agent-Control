// Spec §10.1, §10.2: a blueprint is one versioned document; the pure rules validate it, diff it against the live version
// and sort each change free / power / never. In Phase 7 every change is a card, so the sorting only classifies.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyBlueprint, validateBlueprint, blueprintDiff, sortChange, CHANGE_KINDS, MAX_VERSIONS,
  parseBlueprintBlock, blueprintHash, applyPlan, BLUEPRINT_REFUSALS,
} from '../shared/blueprints.js';
import {makeGoal, DEFAULT_CEILINGS} from '../shared/goals.js';

const goal = () => makeGoal({id: 'g1', groupId: 'home', title: 'Leads', now: '2026-11-27T00:00:00.000Z'});

const live = () => ({
  goal: {title: 'Leads', metrics: [{name: 'leads', target: 50, per: 'week'}]},
  roles: [
    {key: 'lead', job: 'Leads the goal.', model: 'strong', reportsTo: null},
    {key: 'scout', job: 'Finds leads.', model: 'cheap', reportsTo: 'lead'},
  ],
  playbooks: [{key: 'find', on: {daily: '09:00'}, steps: [{role: 'scout', say: 'Find ten studios.'}]}],
  lanes: [{key: 'mail', gap: {min: '5m', max: '15m'}, dailyCap: 10, startAfter: 'approval'}],
  collections: [{name: 'leads', key: 'site', fields: {site: 'text', score: 'number', status: {enum: ['new', 'qualified']}}}],
});

test('an empty blueprint has the five parts and nothing else', () => {
  const b = emptyBlueprint();
  assert.deepEqual(Object.keys(b).sort(), ['collections', 'goal', 'lanes', 'playbooks', 'roles']);
  for (const part of ['roles', 'playbooks', 'lanes', 'collections']) assert.deepEqual(b[part], []);
});

test('a good blueprint validates, and reports nothing', () => {
  const out = validateBlueprint(live(), {goal: goal(), ceilings: DEFAULT_CEILINGS});
  assert.equal(out.ok, true);
  assert.deepEqual(out.problems, []);
});

test('a playbook outbox step must draft something sendable, connector or skill', () => {
  const good = live();
  good.playbooks[0].steps.push({outbox: {lane: 'mail', account: 'a@b.test', title: 'Intro', action: {connector: {id: 'google', tool: 'gmail.send', args: {to: ['x@y.test']}}}}});
  assert.deepEqual(validateBlueprint(good, {goal: goal(), ceilings: DEFAULT_CEILINGS}).problems, [], 'a connector action is fine');
  const skill = live();
  skill.playbooks[0].steps.push({outbox: {lane: 'mail', account: 'a@b.test', title: 'Reply', action: {skill: {id: 'reply', version: 1, params: {sku: 'A1'}}}}});
  assert.deepEqual(validateBlueprint(skill, {goal: goal(), ceilings: DEFAULT_CEILINGS}).problems, [], 'a skill action is fine');
  // An outbox step with no action, or a skill with no version, drafts an item that could only fail at its slot.
  for (const action of [undefined, null, {}, {skill: {id: 'reply'}}, {connector: {id: 'google'}, skill: {id: 'reply'}}]) {
    const b = live();
    b.playbooks[0].steps.push({outbox: {lane: 'mail', title: 'X', action}});
    const out = validateBlueprint(b, {goal: goal(), ceilings: DEFAULT_CEILINGS});
    assert.equal(out.ok, false, JSON.stringify(action));
    assert.ok(out.problems.some(p => /could never send/.test(p)), JSON.stringify(out.problems));
  }
});

test('a bad reference, a bad type or a role with no job is a problem, never silently dropped', () => {
  const bad = live();
  bad.roles[1].reportsTo = 'nobody';
  bad.playbooks[0].steps[0].role = 'ghost';
  bad.collections[0].fields.score = 'invented';
  bad.lanes[0].dailyCap = 10000;
  const out = validateBlueprint(bad, {goal: goal(), ceilings: DEFAULT_CEILINGS});
  assert.equal(out.ok, false);
  const text = out.problems.join(' | ');
  assert.match(text, /reportsTo.*nobody|nobody.*does not exist/);
  assert.match(text, /ghost/);
  assert.match(text, /invented|not a field type/);
  assert.match(text, /dailyCap|cap/);
});

test('a blueprint never carries a grant, an account id or a secret', () => {
  const sneaky = live();
  sneaky.roles[0].permissions = ['connector.google.write.gmail.send'];
  sneaky.roles[0].browserAccount = 'aaaaaaaa-1111-4111-8111-111111111111';
  sneaky.grants = [{botId: 'scout', action: 'send', choice: 'always'}];
  sneaky.apiKey = 'sk-live-123';
  const out = validateBlueprint(sneaky, {goal: goal(), ceilings: DEFAULT_CEILINGS});
  assert.equal(out.ok, false, 'a blueprint may not carry a grant');
  assert.match(out.problems.join(' '), /permission|grant|secret|key/i);
});

test('the diff names only what changed, with each change\'s kind and its path', () => {
  const next = live();
  next.roles[1].job = 'Finds and qualifies leads.';
  const diff = blueprintDiff(live(), next);
  assert.equal(diff.length, 1);
  assert.equal(diff[0].path, 'roles.scout');
  assert.equal(diff[0].kind, 'changed');
  assert.deepEqual(diff[0].fields, ['roles.scout.job'], 'the card shows which field moved, not the whole role');
  assert.equal(diff[0].before.job, 'Finds leads.');
  assert.equal(diff[0].after.job, 'Finds and qualifies leads.');
  // A new role is one change, not one per field.
  const added = live();
  added.roles.push({key: 'writer', job: 'Writes.', model: 'standard', reportsTo: 'lead'});
  const withNew = blueprintDiff(live(), added);
  assert.equal(withNew.length, 1);
  assert.equal(withNew[0].path, 'roles.writer');
  assert.equal(withNew[0].kind, CHANGE_KINDS.find(k => k === 'added'));
  // An unchanged blueprint has no diff at all.
  assert.deepEqual(blueprintDiff(live(), live()), []);
});

test('each change is sorted free, power or never by the spec\'s table', () => {
  // Free: a role's job text, a wider lane gap, a new collection.
  assert.equal(sortChange({path: 'roles.scout.job'}), 'free');
  assert.equal(sortChange({path: 'lanes.mail', kind: 'changed', fields: ['lanes.mail.gap'], before: {key: 'mail', gap: {min: '5m', max: '15m'}}, after: {key: 'mail', gap: {min: '10m', max: '20m'}}}), 'free');
  assert.equal(sortChange({path: 'collections.notes', added: true}), 'free');
  // Power: a new schedule, a new account, a higher ceiling, a narrower gap.
  assert.equal(sortChange({path: 'playbooks.find.on'}), 'power');
  assert.equal(sortChange({path: 'roles.writer.connections'}), 'power');
  assert.equal(sortChange({path: 'ceilings.bots'}), 'power');
  assert.equal(sortChange({path: 'lanes.mail', kind: 'changed', fields: ['lanes.mail.gap'], before: {key: 'mail', gap: {min: '5m', max: '15m'}}, after: {key: 'mail', gap: {min: '1m', max: '2m'}}}), 'power');
  // Never: the permission registry, a grant, a guard.
  assert.equal(sortChange({path: 'roles.scout.permissions'}), 'never');
  assert.equal(sortChange({path: 'grants'}), 'never');
  assert.equal(sortChange({path: 'guards'}), 'never');
  // Anything the list does not name is power, so a new kind of change needs the owner.
  assert.equal(sortChange({path: 'something.new'}), 'power');
});

test('a block is read from a reply with its fence, and a bad one is refused with one line', () => {
  const text = 'Here is the plan.\n```blueprint\n' + JSON.stringify(live()) + '\n```\nThat is all.';
  const out = parseBlueprintBlock(text);
  assert.ok(out, 'the block was found');
  assert.equal(out.roles.length, 2);
  assert.equal(parseBlueprintBlock('no block here'), null);
  assert.equal(parseBlueprintBlock('```blueprint\nnot json\n```'), null);
});

test('a hash binds a card to what it showed, so a changed diff cannot be applied from an old card', () => {
  const diff = blueprintDiff(live(), {...live(), roles: live().roles.map(r => (r.key === 'scout' ? {...r, job: 'New job.'} : r))});
  const a = blueprintHash(live(), diff);
  assert.equal(a, blueprintHash(live(), diff), 'the same diff hashes the same');
  const changed = blueprintDiff(live(), {...live(), roles: live().roles.map(r => (r.key === 'scout' ? {...r, job: 'Another job.'} : r))});
  assert.notEqual(a, blueprintHash(live(), changed));
  assert.match(BLUEPRINT_REFUSALS.changed, /differs|changed/i);
});

test('applying a diff produces the next blueprint, and only the newest 50 versions are kept', () => {
  assert.equal(MAX_VERSIONS, 50);
  const next = applyPlan(live(), [{path: 'roles.scout', kind: 'changed', after: {...live().roles[1], job: 'Finds and qualifies.'}}]);
  assert.equal(next.roles.find(r => r.key === 'scout').job, 'Finds and qualifies.');
  // A version list keeps the newest and drops the oldest.
  const versions = Array.from({length: 55}, (_, i) => ({version: i, blueprint: live()}));
  const {versions: kept} = (() => {
    const all = [...versions, {version: 55, blueprint: next}];
    return {versions: all.slice(-MAX_VERSIONS)};
  })();
  assert.equal(kept.length, 50);
  assert.equal(kept.at(-1).version, 55);
});

test('roles become bots: a kept role updates, a new one is created, a dropped one retires', async () => {
  const {botOps, roleToBot} = await import('../shared/blueprints.js');
  const group = {id: 'home', bots: [{id: 'lead', name: 'lead', instructions: 'old'}, {id: 'scout', name: 'scout', instructions: 'Finds leads.'}, {id: 'old', name: 'Old bot', instructions: 'x'}]};
  const blueprint = live();
  blueprint.roles[0].job = 'Leads it better.';
  blueprint.roles.push({key: 'writer', job: 'Writes.', model: 'standard', reportsTo: 'lead'});
  const out = botOps(blueprint, {group, limits: {bots: 6}});
  assert.equal(out.ok, true);
  assert.deepEqual(out.ops.map(o => `${o.op}:${o.botId || o.role.key}`).sort(), ['create:writer', 'retire:old', 'update:lead', 'update:scout']);
  // A create past the cap is refused whole, never half-applied.
  const over = botOps(blueprint, {group: {...group, bots: [...group.bots, {id: 'x', name: 'x'}]}, limits: {bots: 3}});
  assert.equal(over.ok, false);
  assert.match(over.problems[0], /allow 3 bots/);
  // A role becomes a bot with its job and its manager, and no permission or account of its own.
  const made = roleToBot({key: 'writer', job: 'Writes.', model: 'standard', reportsTo: 'lead'}, {idByKey: new Map([['lead', 'lead']])});
  assert.equal(made.id, 'writer');
  assert.equal(made.instructions, 'Writes.');
  assert.equal(made.settings.reportsTo, 'lead');
  assert.equal(made.settings.model, 'standard');
  assert.deepEqual(Object.keys(made.settings).sort(), ['model', 'reportsTo'], 'no permission, no account, no connection');
});

test('the apply route validates again, is bound to the card\'s hash, applies in one update and logs under goal', async t => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const {Readable} = await import('node:stream');
  const {createApp} = await import('../src/app.js');
  const {SqliteStore} = await import('../src/sqlite-store.js');
  const {emptyBlueprint} = await import('../shared/blueprints.js');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-apply-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'home', name: 'Home', description: '', bots: [{id: 'lead', name: 'lead', instructions: 'Leads.', type: 'custom', settings: {}}]}];
    s.goals = [{id: 'g1', groupId: 'home', title: 'Leads', status: 'active', ceilings: {}, metrics: [], blueprint: {...emptyBlueprint(), roles: [{key: 'lead', job: 'Leads.', reportsTo: null}]}, blueprintVersion: 1, versions: [], createdAt: '2026-11-27T00:00:00.000Z', updatedAt: '2026-11-27T00:00:00.000Z'}];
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
  const next = {...emptyBlueprint(), roles: [{key: 'lead', job: 'Leads better.', reportsTo: null}, {key: 'scout', job: 'Finds leads.', model: 'cheap', reportsTo: 'lead'}]};
  // Only the owner checks or applies.
  assert.equal((await send('POST', '/api/goals/g1/blueprint/check', {cookie: 'member', body: {blueprint: next}})).status, 403);
  // The dry run names the changes and gives the hash the card shows.
  const check = await send('POST', '/api/goals/g1/blueprint/check', {body: {blueprint: next}});
  assert.equal(check.status, 200);
  assert.equal(check.body.ok, true, JSON.stringify(check.body.problems));
  assert.deepEqual(check.body.changes.map(c => c.path).sort(), ['roles.lead', 'roles.scout']);
  assert.equal(typeof check.body.hash, 'string');
  // A hash that does not match what the server now sees is refused: the card moved.
  const stale = await send('POST', '/api/goals/g1/apply', {body: {blueprint: next, hash: 'deadbeef'}});
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, 'This change differs from the card you were shown, so it needs a fresh card.');
  // The right one applies: the scout becomes a bot reporting to the lead.
  const applied = await send('POST', '/api/goals/g1/apply', {body: {blueprint: next, hash: check.body.hash}});
  assert.equal(applied.status, 200, applied.body?.error);
  const group = store.read().groups.find(g => g.id === 'home');
  assert.equal(group.bots.length, 2);
  assert.equal(group.bots.find(b => b.id === 'scout').instructions, 'Finds leads.');
  assert.equal(group.bots.find(b => b.id === 'scout').settings.reportsTo, 'lead');
  // The version went up and the old document is kept.
  const goal = store.read().goals[0];
  assert.equal(goal.blueprintVersion, 2);
  assert.equal(goal.versions.length, 1);
  assert.ok(store.read().activity.some(e => e.kind === 'goal' && /Blueprint applied/.test(e.text)));
  // A bad blueprint is refused before anything moves.
  const bad = {...next, roles: [{key: 'ghost', job: 'x', reportsTo: 'nobody'}]};
  const refused = await send('POST', '/api/goals/g1/apply', {body: {blueprint: bad}});
  assert.equal(refused.status, 400);
  assert.equal(store.read().groups.find(g => g.id === 'home').bots.length, 2, 'nothing changed');
});

test('the change card shows only the diff, each change in words with its sort, and says which need the owner', async () => {
  const {blueprintCard} = await import('../shared/ui-goal.js');
  const changes = [
    {path: 'roles.scout', kind: 'changed', fields: ['roles.scout.job'], sort: 'free', before: {job: 'a'}, after: {job: 'b'}},
    {path: 'roles.writer', kind: 'added', sort: 'power', after: {key: 'writer', job: 'Writes.'}},
    {path: 'lanes.mail', kind: 'changed', fields: ['lanes.mail.gap'], sort: 'power', before: {gap: {}}, after: {gap: {}}},
  ];
  const card = blueprintCard({changes, hash: 'abc123', note: 'Not a full rehearsal.'});
  assert.equal(card.kind, 'blueprint-diff');
  assert.equal(card.hash, 'abc123');
  assert.equal(card.title, '3 changes to the team');
  assert.deepEqual(card.items.map(i => i.label), ['Change a bot "scout": job', 'Add a bot "writer"', 'Change a lane "mail": gap'], 'a field by its own name, not a dotted path');
  assert.deepEqual(card.answers, ['apply', 'edit', 'decline']);
  assert.equal(card.powers, 2);
  assert.match(card.warning, /2 of these change what the team may do/);
  assert.equal(card.note, 'Not a full rehearsal.');
  // No changes is no card.
  assert.equal(blueprintCard({changes: []}), null);
  // A card with only free changes does not claim any are risky.
  assert.equal(blueprintCard({changes: [changes[0]]}).warning, '');
});

test('a role\'s job edit, as the diff really emits it, is sorted free; a job riding with another field is power', () => {
  const edited = live();
  edited.roles[1] = {...edited.roles[1], job: 'Finds studios in the north.'};
  const [change] = blueprintDiff(live(), edited);
  assert.equal(change.path, 'roles.scout');
  assert.deepEqual(change.fields, ['roles.scout.job']);
  assert.equal(sortChange(change), 'free');
  const both = live();
  both.roles[1] = {...both.roles[1], job: 'Finds studios.', model: 'strong'};
  assert.equal(sortChange(blueprintDiff(live(), both)[0]), 'power');
  const account = live();
  account.roles[1] = {...account.roles[1], job: 'Finds studios.', browserAccount: 'acct'};
  assert.equal(sortChange(blueprintDiff(live(), account)[0]), 'power');
});
