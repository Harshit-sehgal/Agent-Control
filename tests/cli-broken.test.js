// A CLI that crashes at startup (a broken install) says why: its first meaningful error line, never a secret, reaches
// the chat line and Settings → Models and keys ("broken: <reason>"). Any other startup error line reaches Settings
// only; the chat line stays generic. And codex refusing a model id is `model-not-found`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {runCliModel, runModelTask, CliModelError} from '../agent/cli-model.mjs';
import {checkCli, probeCli, cliStatusReporter} from '../agent/cli-status.mjs';
import * as agent from '../src/agent.js';
import {cliSignIn} from '../src/cli-model.js';
import {SqliteStore} from '../src/sqlite-store.js';
import {agentCliRows, subscriptionLine} from '../shared/ui-connect-model.js';

const SECRET = 'sk-proj-THISMUSTNEVERLEAVE0123456789';
// The real codex launcher is a Node script that throws while loading when its platform package is missing.
const BROKEN = `#!${process.execPath}
throw new Error('Missing optional dependency @openai/codex-linux-x64. Reinstall Codex: npm install -g @openai/codex@latest');
`;
const LEAKY = `#!${process.execPath}
throw new TypeError('Could not read the config: api_key=${SECRET} under ${os.homedir()}/.codex');
`;
// codex refusing a model the ChatGPT plan does not serve (its JSON event shape).
const NO_SUCH_MODEL = `#!/bin/sh
cat >/dev/null
echo '{"type":"thread.started","thread_id":"t"}'
echo '{"type":"turn.failed","error":{"message":"{\\"detail\\":\\"The '"'"'gpt-6-luna'"'"' model is not supported when using Codex with a ChatGPT account.\\"}"}}'
exit 1
`;

function bin(t, name, script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-broken-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.writeFileSync(path.join(dir, name), script, {mode: 0o755});
  return {PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/bin${path.delimiter}/usr/bin`, HOME: os.tmpdir()};
}

const REASON = 'Missing optional dependency @openai/codex-linux-x64. Reinstall it with npm install -g @openai/codex@latest';

test('a codex that crashes while loading names the reason and how to fix it in the chat line', async t => {
  const env = bin(t, 'codex', BROKEN);
  const started = Date.now();
  const error = await runCliModel({engine: 'codex', input: 'hi', env}).then(() => null, e => e);
  assert.ok(error instanceof CliModelError);
  assert.ok(Date.now() - started < 10000, 'it does not hang');
  assert.equal(error.message, `codex is installed incompletely: ${REASON}`);
  assert.equal(error.code, 'cli-missing', 'a broken install is treated like a missing one: the next model is asked, the status re-checked');
  const task = await runModelTask({engine: 'codex', input: 'hi'}, {env});
  assert.equal(task.message, `codex is installed incompletely: ${REASON}`);
});

test('any other startup crash keeps its own words out of the chat line, and Settings names it without the secret', async t => {
  const env = bin(t, 'codex', LEAKY);
  const error = await runCliModel({engine: 'codex', input: 'hi', env}).then(() => null, e => e);
  assert.ok(error instanceof CliModelError);
  assert.equal(error.code, 'cli-failed');
  // The chat line is read by everyone in the workspace: an error line can name an account, an org or a path.
  assert.equal(error.message, 'The codex CLI on this computer failed. Open Settings → Models and keys to check it.');
  assert.match(error.detail, /Could not read the config/, 'its words stay in the detail');
  const probed = await probeCli('codex', {env});
  assert.equal(probed.status, 'broken');
  assert.equal(probed.reason.includes(SECRET), false);
});

test('codex refusing a model id is model-not-found, not a generic failure', async t => {
  const env = bin(t, 'codex', NO_SUCH_MODEL);
  const error = await runCliModel({engine: 'codex', model: 'gpt-6-luna', input: 'hi', env}).then(() => null, e => e);
  assert.equal(error?.code, 'model-not-found', error?.message);
  assert.match(error.message, /does not offer gpt-6-luna/);
});

test('the status check reads a crashing CLI as broken, with its reason', async t => {
  const env = bin(t, 'codex', BROKEN);
  assert.equal(await checkCli('codex', {env}), 'broken');
  assert.deepEqual(await probeCli('codex', {env}), {status: 'broken', reason: REASON});
  const reporter = cliStatusReporter({env});
  reporter.snapshot();
  await reporter.refreshed();
  const snap = reporter.snapshot();
  assert.equal(snap.codex, 'broken');
  assert.equal(snap.reasons.codex, REASON);
});

test('the server keeps the reason, and Settings shows "broken: <reason>"', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cli-broken-srv-'));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  try {
    store.run("INSERT INTO workspaces (id,name,created_at) VALUES ('default','Primary workspace',?)", new Date().toISOString());
    agent.attachVault(store, path.join(dir, 'state.json'));
    const {code} = agent.createPairing(store, 'default', {});
    const {agentId} = agent.redeemPairing(store, {code, name: 'Laptop', permissions: ['model.run']});
    agent.touchAgent(store, agentId);
    agent.recordAgentCli(store, agentId, {claude: 'signed-in', codex: 'broken', reasons: {codex: REASON, claude: 'not broken, so dropped', other: 'x'}});
    const [listed] = agent.listAgents(store, 'default');
    assert.equal(listed.cli.codex, 'broken');
    assert.deepEqual(listed.cli.reasons, {codex: REASON});
    const said = cliSignIn(store, 'codex');
    assert.equal(said.status, 'broken');
    assert.match(said.message, /codex is installed incompletely|broken/);
    assert.ok(said.message.includes(REASON));
    const [row] = agentCliRows([{...listed, status: 'online'}]);
    const codex = row.engines.find(e => e.id === 'codex');
    assert.equal(codex.word, 'Broken');
    assert.equal(codex.note, `broken: ${REASON}`);
    assert.match(subscriptionLine({engine: 'codex', model: ''}, [{...listed, status: 'online'}]), new RegExp(`broken on Laptop: ${REASON.replace(/[.*+?^${}()|[\]\\@]/g, '\\$&')}`));
  } finally { await fsp.rm(dir, {recursive: true, force: true}); }
});
