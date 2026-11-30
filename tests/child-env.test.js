// The CLIs, Chrome and MCP servers the device starts get an allowlisted environment: what a program needs to run as
// this user and to find its own sign-in, never the app's keys, client secrets or mail settings.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {childEnv} from '../agent/child-env.mjs';
import {cliEnv, runCliModel} from '../agent/cli-model.mjs';
import {probeCli} from '../agent/cli-status.mjs';
import {startBrowserSession} from '../agent/browser.mjs';

const PLANTED = {
  GOOGLE_CLIENT_SECRET: 'planted-google', SLACK_CLIENT_SECRET: 'planted-slack', GITHUB_CLIENT_SECRET: 'planted-github',
  AI_API_KEY: 'planted-ai', GEMINI_API_KEY: 'planted-gemini', OPENAI_API_KEY: 'planted-openai', ANTHROPIC_API_KEY: 'planted-anthropic',
  SMTP_PASS: 'planted-smtp', SMTP_USER: 'planted-smtp-user', OPENAI_BASE_URL: 'http://planted.invalid', ANTHROPIC_BASE_URL: 'http://planted.invalid',
  AGENT_CONFIG: '/planted/agent.json', SESSION_SECRET: 'planted-session',
};
const KEPT = {LANG: 'en_GB.UTF-8', LC_ALL: 'C.UTF-8', XDG_CONFIG_HOME: '/tmp/xdg', HTTPS_PROXY: 'http://proxy.test:3128', TERM: 'xterm'};

/** A fake program that writes the names and values of its environment to `log`, then behaves as `then` says. */
function dumper(t, name, then = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'child-env-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const log = path.join(dir, 'env.json');
  fs.writeFileSync(path.join(dir, name), `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.env));\n${then}\n`, {mode: 0o755});
  const env = {PATH: `${dir}${path.delimiter}${path.dirname(process.execPath)}`, HOME: os.tmpdir(), ...KEPT, ...PLANTED};
  return {dir, env, seen: () => JSON.parse(fs.readFileSync(log, 'utf8'))};
}
const noPlanted = seen => {
  for (const key of Object.keys(PLANTED)) assert.equal(key in seen, false, `${key} reached the child`);
  assert.equal(Object.values(seen).some(v => String(v).startsWith('planted-')), false);
};

test('childEnv keeps the allowlist and the extra names, and nothing else', () => {
  const env = childEnv({PATH: '/bin', HOME: '/h', ...KEPT, ...PLANTED, CODEX_HOME: '/c'}, ['CODEX_HOME']);
  assert.deepEqual(Object.keys(env).sort(), ['CODEX_HOME', 'HOME', 'HTTPS_PROXY', 'LANG', 'LC_ALL', 'PATH', 'TERM', 'XDG_CONFIG_HOME']);
  const cli = cliEnv({PATH: '/bin', HOME: '/h', ...PLANTED, CLAUDE_CONFIG_DIR: '/cc', CODEX_HOME: '/c', CLAUDE_CODE_OAUTH_TOKEN: 'plan'});
  assert.deepEqual(Object.keys(cli).sort(), ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'HOME', 'PATH']);
});

test('a model run hands the CLI no planted secret, and keeps what it needs to find its sign-in', async t => {
  const {env, seen} = dumper(t, 'codex', `process.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'hi'}}));});`);
  const out = await runCliModel({engine: 'codex', input: 'x', env: {...env, CODEX_HOME: '/tmp/codex-home'}});
  assert.equal(out.text, 'hi');
  const got = seen();
  noPlanted(got);
  assert.equal(got.CODEX_HOME, '/tmp/codex-home');
  for (const [key, value] of Object.entries(KEPT)) assert.equal(got[key], value, key);
});

test('the sign-in check hands the CLI no planted secret', async t => {
  const {env, seen} = dumper(t, 'claude', `console.log(JSON.stringify({loggedIn: true}));`);
  assert.equal((await probeCli('claude', {env: {...env, CLAUDE_CONFIG_DIR: '/tmp/claude-config'}})).status, 'signed-in');
  const got = seen();
  noPlanted(got);
  assert.equal(got.CLAUDE_CONFIG_DIR, '/tmp/claude-config');
});

test('Chrome is started with no planted secret', async t => {
  const {dir, seen} = dumper(t, 'chrome', 'process.exit(3);');
  const before = {...process.env};
  Object.assign(process.env, PLANTED);
  t.after(() => { for (const key of Object.keys(PLANTED)) if (key in before) process.env[key] = before[key]; else delete process.env[key]; });
  await assert.rejects(startBrowserSession({binary: path.join(dir, 'chrome'), profile: null}), /exited before it was ready/);
  const got = seen();
  noPlanted(got);
  assert.equal(got.PATH, process.env.PATH);
});
