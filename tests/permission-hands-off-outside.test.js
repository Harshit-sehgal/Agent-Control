// The owner's choice on automated publishing: "Also after a bot has read outside content" (`handsOffOutside`) beside
// Hands-off. Off by default, owner only, logged, carried by presets, Undo, backups, the Pages demo, the per-bot summary
// and the first-run checklist. A rule the owner set still wins; payments and deletes still ask.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {verdict, setGrant, setHandsOffOutside, restorePermissions} from '../shared/asks.js';
import {applyPreset, presetOf, PRESETS} from '../shared/presets.js';
import {permissionSummary} from '../shared/ui-asks.js';
import {setupChecklist} from '../shared/ui-profile-model.js';
import {installWebLocks} from './web-locks.js';
import {openStore} from '../src/sqlite-store.js';
import {createRouter} from '../src/router.js';
import {groupRoutes} from '../src/routes-groups.js';
import {SNAPSHOT_KEYS} from '../src/routes-workflow.js';
import * as backup from '../src/backup.js';
import * as wf from '../shared/workflow.js';

const NOW = '2026-11-30T10:00:00.000Z';
const mail = {id: 'mail', name: 'Mailroom'};
const fresh = (extra = {}) => ({groups: [{id: 'home', name: 'Home', settings: {}, bots: [{id: 'mail', name: 'Mailroom', instructions: 'Mail.', settings: {}}]}], asks: [], grants: [], chats: {}, connectors: [], ai: {providers: []}, activity: [], ...extra});
const SEND = ['send', 'https://mail.example/'];
const marks = [{tainted: true}, {outside: true}, {readPrivate: true}];

test('off by default: Hands-off covers only a run that read nothing from outside', () => {
  const s = fresh({handsOff: true});
  assert.equal(verdict(s, mail, ...SEND).verdict, 'allow');
  for (const mark of marks) assert.equal(verdict(s, mail, ...SEND, mark).verdict, 'ask', JSON.stringify(mark));
});

test('with both switches on, Hands-off covers sends, posts and connector writes after outside content', () => {
  const s = fresh({handsOff: true, handsOffOutside: true});
  for (const mark of marks) {
    assert.equal(verdict(s, mail, ...SEND, mark).verdict, 'allow', JSON.stringify(mark));
    assert.equal(verdict(s, mail, 'post', 'https://x.com/', mark).verdict, 'allow');
    assert.equal(verdict(s, mail, 'connector.gmail.write.send', 'me@x.test', mark).verdict, 'allow');
    // Payments and deletes still ask.
    assert.equal(verdict(s, mail, 'spend', 'https://shop.example/', mark).verdict, 'ask');
    assert.equal(verdict(s, mail, 'delete', '', mark).verdict, 'ask');
  }
  // Opening a new page after reading private data still asks: the switch covers sends, not reads.
  assert.equal(verdict(s, mail, 'browser.use', 'https://elsewhere.example/', {readPrivate: true}).verdict, 'ask');
});

test('it does nothing without Hands-off, and the owner\'s Ask each time or Deny for a site still wins', () => {
  const s = fresh({handsOff: false, handsOffOutside: true});
  assert.equal(verdict(s, mail, ...SEND, {tainted: true}).verdict, 'ask');
  assert.equal(verdict(s, mail, ...SEND).verdict, 'ask');
  s.handsOff = true;
  setGrant(s, 'mail', 'send', 'https://mail.example/', 'ask', NOW);
  assert.equal(verdict(s, mail, ...SEND, {tainted: true}).verdict, 'ask');
  setGrant(s, 'mail', 'send', 'https://mail.example/', 'deny', NOW);
  assert.equal(verdict(s, mail, ...SEND, {tainted: true}).verdict, 'deny');
});

test('the switch is logged and takes only true or false', () => {
  const s = fresh();
  assert.deepEqual(setHandsOffOutside(s, true, NOW), {handsOffOutside: true});
  assert.equal(s.handsOffOutside, true);
  assert.equal(s.activity.at(-1)?.kind ?? s.activity[0].kind, 'perm');
  assert.throws(() => setHandsOffOutside(s, 'yes', NOW), /true or false/);
});

test('Careful and Balanced turn it off, Hands-off leaves it, and Undo puts it back', () => {
  for (const id of ['careful', 'balanced']) {
    const s = fresh({handsOff: true, handsOffOutside: true});
    const out = applyPreset(s, id, NOW);
    assert.equal(s.handsOffOutside, false, id);
    assert.ok(out.changes.some(line => /read/.test(line)), `${id} says it`);
    assert.equal(presetOf(s, NOW), id);
    restorePermissions(s, out.undo, NOW);
    assert.equal(s.handsOffOutside, true, `${id}: Undo puts it back`);
    assert.equal(s.handsOff, true);
  }
  const s = fresh({handsOff: false, handsOffOutside: true});
  applyPreset(s, 'handsOff', NOW);
  assert.equal(s.handsOffOutside, true, 'Hands-off leaves it as it is');
  assert.equal(presetOf(s, NOW), 'handsOff');
});

test('a preset shows as on exactly when applying it would change nothing', () => {
  const states = [fresh(), fresh({handsOff: true}), fresh({handsOffOutside: true}), fresh({askBasics: true, handsOffOutside: true}), fresh({handsOff: true, handsOffOutside: true})];
  for (const s of states) for (const p of PRESETS) {
    const copy = structuredClone(s);
    const {changes} = applyPreset(copy, p.id, NOW);
    assert.equal(presetOf(s, NOW) === p.id, changes.length === 0, `${p.id} on ${JSON.stringify({a: s.askBasics, h: s.handsOff, o: s.handsOffOutside})}`);
  }
});

test('the per-bot summary and the checklist say it', () => {
  const plain = permissionSummary(fresh({handsOff: true}), 'mail');
  assert.ok(plain.asks.some(x => /after reading/.test(x.text)), 'Hands-off alone still asks after outside content');
  const both = permissionSummary(fresh({handsOff: true, handsOffOutside: true}), 'mail');
  assert.ok(both.free.some(x => /even after reading/.test(x.text)));
  assert.ok(!both.asks.some(x => /after reading/.test(x.text)));
  const off = permissionSummary(fresh({handsOffOutside: true}), 'mail');
  assert.ok(!off.free.some(x => /after reading/.test(x.text)), 'without Hands-off it adds nothing');
  assert.equal(setupChecklist(fresh({handsOffOutside: true})).items.find(i => i.id === 'perm').done, true);
});

// ---- the route, the store, backups and the Pages demo ----

async function freshStore(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hands-off-outside-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'db.sqlite');
  const store = await openStore(file);
  await store.update(s => { wf.migrate(s); s.groups = fresh().groups; });
  return {store, file};
}

test('the route is the owner\'s, the switch survives a restart, starts off, and the browser sees it', async t => {
  const router = createRouter();
  groupRoutes(router, {});
  assert.equal(router.find('POST', '/api/permissions/hands-off-outside').route.access, 'owner');
  assert.ok(SNAPSHOT_KEYS.includes('handsOffOutside'));
  const {store, file} = await freshStore(t);
  assert.equal(store.read().handsOffOutside, false, 'a new install starts with it off');
  const f = router.find('POST', '/api/permissions/hands-off-outside');
  const call = body => f.route.handler({store, params: f.params, actor: {email: 'owner@example.test'}, body: async () => body});
  assert.deepEqual(await call({on: true}), {handsOffOutside: true});
  await assert.rejects(call({on: 'yes'}), e => e.status === 400);
  assert.ok(store.read().activity.some(a => a.kind === 'perm' && /outside message/.test(a.text)), 'logged');
  store.close?.();
  const again = await openStore(file);
  assert.equal(again.read().handsOffOutside, true);
  again.close?.();
});

test('a backup carries the switch and a restore checks it', async t => {
  const a = await freshStore(t), b = await freshStore(t);
  await a.store.update(s => { s.handsOffOutside = true; });
  const document = JSON.parse(JSON.stringify(backup.exportBackup(a.store)));
  assert.ok(document.tables.owner_settings.some(r => r.key === 'hands_off_outside' && r.value === '1'));
  backup.importBackup(b.store, document, {force: true});
  assert.equal(b.store.read().handsOffOutside, true);
  const bad = JSON.parse(JSON.stringify(document));
  bad.tables.owner_settings.find(r => r.key === 'hands_off_outside').value = 'yes';
  const seal = doc => ({...doc, checksum: crypto.createHash('sha256').update(JSON.stringify(doc.tables)).digest('hex')});
  assert.throws(() => backup.validateBackup(seal(bad)), e => e.status === 400);
  a.store.close?.(); b.store.close?.();
});

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let storage = {getItem: () => null, setItem: () => {}};
globalThis.window = globalThis.window || {};
Object.defineProperty(globalThis, 'localStorage', {configurable: true, get: () => storage, set: value => { storage = value; }});
installWebLocks();
await import(path.join(root, 'shared/local-api.js'));

test('the Pages demo answers the same route', async () => {
  const map = new Map();
  storage = {getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value))};
  const request = globalThis.window.AGENT_LOCAL_API;
  assert.deepEqual(await request('/api/permissions/hands-off-outside', 'POST', {on: true}), {handsOffOutside: true});
  assert.equal((await request('/api/state')).handsOffOutside, true);
  const out = await request('/api/permissions/preset', 'POST', {preset: 'balanced'});
  assert.equal((await request('/api/state')).handsOffOutside, false);
  await request('/api/permissions/restore', 'POST', out.undo);
  assert.equal((await request('/api/state')).handsOffOutside, true);
});
