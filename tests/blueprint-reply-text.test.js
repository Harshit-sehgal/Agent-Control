// A lead's `blueprint` block becomes the change card in the goal's chat; the reply line beside it must not repeat the
// raw document (audit 2026-11-30, the leftover of the blueprint card fix: `stripBlueprintBlock` had no caller).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SqliteStore} from '../src/sqlite-store.js';
import * as wf from '../shared/workflow.js';
import {createRun} from '../shared/coordination.js';
import {coordinationState, runGroup} from '../src/coordination.js';

const live = () => ({goal: {}, roles: [{key: 'lead', job: 'Leads.'}, {key: 'scout', job: 'Finds.'}], playbooks: [], lanes: [], collections: []});
const next = () => ({...live(), roles: [{key: 'lead', job: 'Leads.'}, {key: 'scout', job: 'Finds qualified leads.'}]});

test('a blueprint reply shows its card, and its chat line keeps only the words around the document', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-reply-'));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  t.after(async () => { await store.close(); await fs.rm(dir, {recursive: true, force: true}); });
  await store.update(s => {
    wf.migrate(s); coordinationState(s);
    s.groups = [{id: 'leads', name: 'Leads', bots: [{id: 'lead', name: 'Lead', instructions: 'Lead.', type: 'custom', permissions: [], settings: {}}]}];
    s.goals = [{id: 'g1', groupId: 'leads', title: 'Leads', status: 'active', blueprint: live()}];
    s.groupRuns.push(createRun({group: s.groups[0], message: 'Tighten the scout', makeId: () => 'run-bp', chatKey: 'team-leads'}));
  });
  await runGroup(store, 'run-bp', async () => `Here is the change.\n\`\`\`blueprint\n${JSON.stringify(next())}\n\`\`\`\nIt sharpens the scout.`);
  const s = store.readonly();
  assert.ok((s.chats?.['team-leads'] || []).some(m => m.kind === 'blueprint'), 'the change card is in the chat');
  const chat = s.groupMessages.leads || [];
  const said = chat.find(m => m.role === 'bot' && m.senderId === 'lead');
  assert.ok(said, 'the lead said something');
  assert.doesNotMatch(said.text, /```blueprint|"roles"/, 'the raw document is not shown above the card');
  assert.match(said.text, /sharpens the scout/);
});

test('a reply that is only the blueprint block says one plain line, never the document', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-reply-'));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  t.after(async () => { await store.close(); await fs.rm(dir, {recursive: true, force: true}); });
  await store.update(s => {
    wf.migrate(s); coordinationState(s);
    s.groups = [{id: 'leads', name: 'Leads', bots: [{id: 'lead', name: 'Lead', instructions: 'Lead.', type: 'custom', permissions: [], settings: {}}]}];
    s.goals = [{id: 'g1', groupId: 'leads', title: 'Leads', status: 'active', blueprint: live()}];
    s.groupRuns.push(createRun({group: s.groups[0], message: 'Tighten the scout', makeId: () => 'run-bp2', chatKey: 'team-leads'}));
  });
  await runGroup(store, 'run-bp2', async () => `\`\`\`blueprint\n${JSON.stringify(next())}\n\`\`\``);
  const said = (store.readonly().groupMessages.leads || []).find(m => m.role === 'bot');
  assert.ok(said);
  assert.doesNotMatch(said.text, /```blueprint|"roles"/);
  assert.match(said.text, /card/);
});
