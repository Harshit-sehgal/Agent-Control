/** Model runs on the owner's own subscription: the `model.run` agent task.
 *
 * The agent spawns the unmodified `claude` or `codex` CLI that the owner signed
 * in to in their own terminal. This file never reads a credential file or a
 * token; it only starts the program, hands it the prompt, and reads its answer.
 *
 * - The prompt goes in through stdin. It is never an argument, so it cannot show
 *   in `ps` and a prompt that begins with `-` or holds shell characters is just
 *   text. There is no shell: `spawn` is given an argument list.
 * - The CLI's own file, shell and web tools are switched off, and it runs in an
 *   empty scratch directory, so a bot cannot touch the owner's files.
 * - A run has a timeout (the whole process group is killed) and an output cap, so
 *   a hung or runaway CLI fails that one run and the agent carries on.
 * - Failures get a clear code: `not-signed-in`, `usage-limit`, `model-not-found`,
 *   `cli-missing` (also a broken install, which names its reason), `timeout`,
 *   `output-too-large`, `empty-reply`, `bad-request`, `cli-failed`.
 * - The CLI gets an allowlisted environment (`cliEnv`, agent/child-env.mjs).
 *
 * Flags, each read from the local `claude --help` / `codex exec --help`:
 *   claude -p --output-format stream-json --verbose --tools "" --safe-mode
 *          --strict-mcp-config --permission-prompts none --no-session-persistence
 *          --system-prompt <fixed text> [--input-format stream-json] [--model <m>] [--effort <e>]
 *   codex  exec --json --ephemeral --skip-git-repo-check --ignore-user-config
 *          --ignore-rules -s read-only -C <scratch>
 *          -c features.<f>=false for every feature in CODEX_FEATURES_OFF
 *          [-m <m>] [-c model_reasoning_effort="<e>"] [-i <image>]…
 *          -          (the trailing `-` reads the prompt from stdin)
 */
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {cliEngineById, cleanCliModel, cleanEffort} from '../shared/ai-presets.js';
import {childEnv, CLI_SIGN_IN} from './child-env.mjs';

export const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
/** The most reply a result carries, in UTF-8 bytes once JSON-escaped: the server reads a device's
 * result with a 64 KB body limit (src/app.js), and the rest of the result needs room too. */
export const MAX_REPLY_BYTES = 48 * 1024;
const CUT_NOTE = '\n\n(cut: the reply was longer than 48 KB, so the rest was not sent)';
const jsonBytes = text => Buffer.byteLength(JSON.stringify(text), 'utf8');

/** The reply, or as much of it as fits in MAX_REPLY_BYTES with a note saying it was cut. Never splits
 * a character. */
export function capReplyText(text, max = MAX_REPLY_BYTES) {
  if (jsonBytes(text) <= max) return text;
  let low = 0, high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (jsonBytes(text.slice(0, mid) + CUT_NOTE) <= max) low = mid; else high = mid - 1;
  }
  // A high surrogate at the end would be half a character.
  const end = low > 0 && /[\uD800-\uDBFF]/.test(text[low - 1]) ? low - 1 : low;
  return text.slice(0, end) + CUT_NOTE;
}
const MAX_PROMPT_CHARS = 200000;
/** Images the owner attached, as the CLI is handed them: Claude reads image blocks on stream-json input,
 * codex reads files named with -i. The same bounds as a model request on the server (shared/attachments.js). */
const IMAGE_TYPES = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif'};
const MAX_IMAGES = 10, MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
export function cleanImages(images) {
  if (images === undefined || images === null) return [];
  const bad = why => { throw new CliModelError('bad-request', `The attached images could not be used: ${why}.`); };
  if (!Array.isArray(images)) bad('not a list');
  if (images.length > MAX_IMAGES) bad(`more than ${MAX_IMAGES}`);
  return images.map(image => {
    if (!image || typeof image !== 'object' || !IMAGE_TYPES[image.type]) bad('an image type is not PNG, JPEG, WebP or GIF');
    const data = String(image.data ?? '');
    if (!data || data.length % 4 !== 0 || !BASE64.test(data)) bad('an image is not base64');
    if (Math.floor(data.length * 3 / 4) > MAX_IMAGE_BYTES) bad('an image is over 5 MB');
    return {type: image.type, data};
  });
}
const MAX_STDERR = 16 * 1024;
export const DEFAULT_TIMEOUT_MS = 180000;
const MIN_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 600000;

/** The CLI's environment: the device's allowlist (agent/child-env.mjs) plus what the CLI reads to find its own
 * sign-in. Nothing else of the device's (or the server's) environment reaches it: not the app's keys or client
 * secrets, and not a variable that would switch it from the owner's plan to a paid API key
 * (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …) or re-point it (`OPENAI_BASE_URL`). A long-lived
 * `claude setup-token` token (CLAUDE_CODE_OAUTH_TOKEN) is a plan login and stays. */
export function cliEnv(base = process.env) {
  return childEnv(base, CLI_SIGN_IN);
}

export class CliModelError extends Error {
  constructor(code, message, detail = '') {
    super(message);
    this.name = 'CliModelError';
    this.code = code;
    this.detail = detail;
  }
}

// The CLI's own tools stay off (no shell, no files, no browser of its own). The app around it does the work: a block the
// message describes (```browser, ```connector, ```create-bot and the rest) is run by the app, and the result comes back
// in the next message. Saying "you cannot browse" here made bots refuse the very pages the app would have opened.
const SYSTEM_TEXT = 'You are a bot inside an app that does things for you. Use none of your own tools: do not run commands or read or write files. Instead, when the message describes a block (such as a ```browser block to open a web page), write that block in your reply: the app runs it and sends you the result. So you can read web pages, use connected apps and remember things through the app. Reply with text and those blocks only, following the instructions in the message.';

/** The program and argument list for one run. `dir` is the empty scratch directory. */
const CODEX_FEATURES_OFF = ['shell_tool', 'unified_exec', 'shell_snapshot', 'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'in_app_browser', 'computer_use', 'apps'];

export function buildCommand(engine, {model = '', effort = '', dir, imageFiles = [], images = false}) {
  const spec = cliEngineById(engine);
  if (!spec) throw new CliModelError('bad-request', 'Unknown engine. Use claude or codex.');
  const chosen = cleanCliModel(model);
  if (chosen === null) throw new CliModelError('bad-request', 'That model name is not valid for a CLI.');
  const level = cleanEffort(effort);
  if (level === null) throw new CliModelError('bad-request', 'That effort level is not valid. Use low, medium or high.');
  if (spec.id === 'claude') {
    return {command: 'claude', spec, args: [
      '-p', '--output-format', 'stream-json', '--verbose',
      '--tools', '',
      '--safe-mode', '--strict-mcp-config', '--permission-prompts', 'none', '--no-session-persistence',
      '--system-prompt', SYSTEM_TEXT,
      // With images the prompt is one stream-json user message: the image blocks, then the text.
      ...(images ? ['--input-format', 'stream-json'] : []),
      ...(chosen ? ['--model', chosen] : []),
      ...(level ? ['--effort', level] : []),
    ]};
  }
  return {command: 'codex', spec, args: [
    'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules',
    '-s', 'read-only', '-C', dir,
    // Every codex feature that runs a command, drives a browser or the computer
    // (names from `codex features list`). Read-only still lets a shell read
    // files, so none of them may be reachable from a bot's prompt.
    ...CODEX_FEATURES_OFF.flatMap(f => ['-c', `features.${f}=false`]),
    ...(chosen ? ['-m', chosen] : []),
    // codex reads a -c value as TOML; the quotes keep it a string.
    ...(level ? ['-c', `model_reasoning_effort="${level}"`] : []),
    ...imageFiles.flatMap(file => ['-i', file]),
    '-',
  ]};
}

/** What the model is sent, as one text: the bot's instructions, then its input. */
const promptText = ({instructions, input}) => [instructions && String(instructions).trim(), String(input ?? '')].filter(Boolean).join('\n\n');

const lines = text => String(text || '').split('\n').map(s => s.trim()).filter(Boolean);
const textOf = blocks => (Array.isArray(blocks) ? blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('') : '');

const tokens = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
/** The tokens a CLI run reported, as {input, output, cacheRead, cacheWrite}, or null when it said nothing.
 * claude's closing `result` event carries Messages-API usage (cache reads and writes apart); codex's
 * `turn.completed` carries input (cached included), cached input and output. A subscription bills none of it,
 * but the owner still sees how much a run used. */
export function usageFromCli(engine, raw) {
  let found = null;
  for (const line of lines(raw)) {
    let event; try { event = JSON.parse(line); } catch { continue; }
    const u = event?.usage;
    if (!u || typeof u !== 'object') continue;
    if (engine === 'claude' && event.type === 'result') found = {input: tokens(u.input_tokens), output: tokens(u.output_tokens), cacheRead: tokens(u.cache_read_input_tokens), cacheWrite: tokens(u.cache_creation_input_tokens)};
    else if (engine === 'codex' && event.type === 'turn.completed') {
      const cached = tokens(u.cached_input_tokens);
      found = {input: Math.max(0, tokens(u.input_tokens) - cached), output: tokens(u.output_tokens), cacheRead: cached, cacheWrite: 0};
    }
  }
  return found && Object.values(found).some(Boolean) ? found : null;
}

/** claude stream-json: the closing `result` event holds the answer. */
function readClaude(raw) {
  let result = null, assistant = '', error = '';
  for (const line of lines(raw)) {
    let event; try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === 'result') result = event;
    else if (event?.type === 'assistant') {
      assistant = textOf(event.message?.content) || assistant;
      if (typeof event.error === 'string') error = error || event.error;
    }
  }
  if (result?.is_error) return {text: '', error: String(result.result || result.subtype || error || 'The CLI reported an error.')};
  return {text: typeof result?.result === 'string' ? result.result : assistant, error: ''};
}

/** codex --json: `item.completed` carries the agent's message; an `error` event
 * can be a transient "reconnecting", so only a failed turn or no answer counts. */
function readCodex(raw) {
  let text = '', failed = '', last = '';
  for (const line of lines(raw)) {
    let event; try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') text = event.item.text;
    else if (event?.msg?.type === 'agent_message' && typeof event.msg.message === 'string') text = event.msg.message;
    else if (event?.type === 'turn.failed') failed = String(event.error?.message || 'The turn failed.');
    else if (event?.type === 'error' && typeof event.message === 'string') last = event.message;
  }
  return {text, error: failed || (text ? '' : last)};
}

const LIMIT = /usage limit|limit reached|rate.?limit|too many requests|quota|out of (extra )?usage|credit balance|hit your (usage|weekly|5-hour|daily)/i;
const SIGNED_OUT = /not (logged|signed) in|please (run )?\/?log ?in|run [`'"]?\/login|invalid api key|authentication|unauthori[sz]ed|\b401\b|sign in|log in|login required|token (has )?(expired|been revoked|invalid)/i;
const tidy = (text, n = 300) => String(text || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

/** What may never reach a chat line or Settings from a CLI's own words: a token, a key or a password, and the
 * home folder (which names the account), said as `~`. */
export function hideCliSecrets(text) {
  const home = os.homedir();
  let out = String(text || '')
    .replace(/\b(bearer|basic)\s+\S+/gi, '$1 [hidden]')
    .replace(/\b([\w-]*(?:key|token|secret|password|passwd|credential|auth)[\w-]*)(\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1$2[hidden]')
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|github_pat|xox[abprs]|AIza|ya29)[-_.A-Za-z0-9]{8,}/g, '[hidden]')
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, '[hidden]');
  if (home && home.length > 1) out = out.split(home).join('~');
  return out;
}

/** A line that says why a CLI died while loading: a JavaScript error, a missing module or library. Group 1 is a broken
 * install (its own words), group 2 any other error's message. Stack frames, source lines and the Node version match neither. */
const CRASH_LINE = /^(?:\w*Error(?: \[\w+\])?:\s*|Uncaught\s+)?(.*(?:Missing optional dependency|Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|error while loading shared libraries|exec format error).*)$|^\w*Error(?: \[\w+\])?:\s*(.+)$/;
const REINSTALL = {claude: 'npm install -g @anthropic-ai/claude-code', codex: 'npm install -g @openai/codex@latest'};
/** A CLI that failed before answering: `{broken, reason}` (broken: its install is incomplete, and the reason says how
 * to reinstall it), or null when what it printed is not a startup crash. The reason is its first meaningful error
 * line, with secrets hidden. */
export function startupFailure(engine, text) {
  for (const raw of String(text || '').split('\n')) {
    // Node echoes the source line that threw: that is code, not the message.
    if (/^(throw\b|at\s)/.test(raw.trim()) || /\bnew \w*Error\(/.test(raw)) continue;
    const m = CRASH_LINE.exec(raw.trim());
    if (!m) continue;
    let said = tidy(hideCliSecrets(m[1] || m[2]), 240);
    if (!said) continue;
    if (!m[1]) return {broken: false, reason: /[.!?]$/.test(said) ? said : `${said}.`};
    // The CLI's own "Reinstall …: <command>" becomes one plain sentence with the command it named, else the usual one.
    const named = /npm (?:install|i) -g [@\w./-]+/.exec(said)?.[0];
    said = said.replace(/\s*Reinstall\b.*$/i, '').trim();
    if (said && !/[.!?]$/.test(said)) said += '.';
    return {broken: true, reason: `${said} Reinstall it with ${named || REINSTALL[engine] || `the ${engine} installer`}`.trim()};
  }
  return null;
}

/** Name what the CLI said it could not do. */
const NO_MODEL = /issue with the selected model|model[^.]{0,80}(does not exist|not found|not available|not supported|no access|do not have access)|(unknown|invalid|unsupported) model/i;
function classify(said, spec, model = '') {
  const detail = tidy(said);
  // Before the sign-in check: "you do not have access" is about the model, not the login.
  if (NO_MODEL.test(said)) return new CliModelError('model-not-found', `${spec.label.replace(/ \(.*/, '')} does not offer ${model || 'that model'}. Pick another model on the bot's profile.`, detail);
  if (LIMIT.test(said)) return new CliModelError('usage-limit', `${spec.label.replace(/ \(.*/, '')} subscription has reached its usage limit.`, detail);
  if (SIGNED_OUT.test(said)) return new CliModelError('not-signed-in', `${spec.label.replace(/ \(.*/, '')} is not signed in on this machine. ${spec.signIn}`, detail);
  // A CLI that died while loading says why in one line, secrets hidden: a broken install reads like a missing one (the
  // next model is asked and the sign-in status checked again), any other startup crash as a failure with its reason.
  const crashed = startupFailure(spec.id, said);
  if (crashed?.broken) return new CliModelError('cli-missing', `${spec.binary} is installed incompletely: ${crashed.reason}`, detail);
  if (crashed) return new CliModelError('cli-failed', `The ${spec.binary} CLI on this computer failed at startup: ${crashed.reason} Open Settings → Models and keys to check it.`, detail);
  // Anything else the CLI printed stays in `detail`, which goes back in the task's result (kept with the task on the
  // server, read by the effort retry) and is shown nowhere: it can carry paths, account names or a token, and the
  // chat line is read by everyone in the workspace.
  return new CliModelError('cli-failed', `The ${spec.binary} CLI on this computer failed. Open Settings → Models and keys to check it.`, detail);
}

/** Kill the process group, so a CLI's own children go too. */
export function kill(child) {
  try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); }
  catch { try { child.kill('SIGKILL'); } catch { /* Already gone. */ } }
}

/** Run one prompt through a CLI and return `{text, engine, model, ms}`, or throw a CliModelError.
 * An older CLI that does not know the effort flag fails naming it; that run is
 * made once more without the effort rather than failing the bot's turn. */
export async function runCliModel(options = {}) {
  try { return await runCliOnce(options); } catch (error) {
    if (options.effort && error instanceof CliModelError && error.code === 'cli-failed' && /effort/i.test(`${error.message} ${error.detail || ''}`)) return runCliOnce({...options, effort: ''});
    throw error;
  }
}
async function runCliOnce({engine, model = '', effort = '', instructions = '', input = '', images = [], timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = MAX_STDOUT_BYTES, env = process.env} = {}) {
  const prompt = promptText({instructions, input});
  if (!prompt.trim()) throw new CliModelError('bad-request', 'There is nothing to send to the model.');
  if (prompt.length > MAX_PROMPT_CHARS) throw new CliModelError('bad-request', 'The prompt is too long to send to a CLI.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-'));
  try {
    const pictures = cleanImages(images);
    // codex reads images from files: they go in the run's own empty folder, which is removed after.
    const imageFiles = engine === 'codex' ? pictures.map((image, i) => {
      const file = path.join(dir, `image-${i + 1}.${IMAGE_TYPES[image.type]}`);
      fs.writeFileSync(file, Buffer.from(image.data, 'base64'), {mode: 0o600});
      return file;
    }) : [];
    const {command, args, spec} = buildCommand(engine, {model, effort, dir, imageFiles, images: engine === 'claude' && pictures.length > 0});
    const started = Date.now();
    return await new Promise((resolve, reject) => {
      const child = spawn(command, args, {cwd: dir, env: cliEnv(env), stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32'});
      const out = []; let bytes = 0, err = '', settled = false;
      const done = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        kill(child);
        if (error) reject(error); else resolve(value);
      };
      const timer = setTimeout(() => done(new CliModelError('timeout', `The ${spec.binary} command did not answer within ${Math.round(timeoutMs / 1000)}s and was stopped.`)), timeoutMs);
      child.once('error', e => done(e.code === 'ENOENT'
        ? new CliModelError('cli-missing', `The ${spec.binary} command was not found on this machine. Install it, then run \`${spec.binary}\` to sign in.`)
        : new CliModelError('cli-failed', `The ${spec.binary} command could not be started: ${tidy(e.message)}`)));
      child.stdout.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) return done(new CliModelError('output-too-large', `The ${spec.binary} command printed more than ${Math.round(maxBytes / 1048576)} MB and was stopped.`));
        out.push(chunk);
      });
      child.stderr.on('data', chunk => { err = (err + chunk).slice(-MAX_STDERR); });
      child.stdin.on('error', () => { /* The CLI exited before reading its prompt; its exit says why. */ });
      child.once('close', code => {
        const raw = Buffer.concat(out).toString('utf8');
        const read = spec.id === 'claude' ? readClaude(raw) : readCodex(raw);
        const text = read.text.trim();
        if (code === 0 && !read.error && text) return done(null, {text: capReplyText(text), engine: spec.id, model: cleanCliModel(model) || null, ms: Date.now() - started, usage: usageFromCli(spec.id, raw)});
        const said = [read.error, err].filter(Boolean).join('\n');
        if (code === 0 && !said.trim()) return done(new CliModelError('empty-reply', `The ${spec.binary} command finished without an answer.`));
        done(classify(said, spec, cleanCliModel(model) || ''));
      });
      // codex has no system-prompt flag, so it gets the same fixed words as a lead-in.
      if (spec.id === 'codex') child.stdin.end(`${SYSTEM_TEXT}\n\n${prompt}`);
      else if (pictures.length) child.stdin.end(JSON.stringify({type: 'user', message: {role: 'user', content: [
        ...pictures.map(image => ({type: 'image', source: {type: 'base64', media_type: image.type, data: image.data}})),
        {type: 'text', text: prompt},
      ]}}) + '\n');
      else child.stdin.end(prompt);
    });
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
}

/** The `model.run` task: validate the payload, run it, and answer in a plain
 * structure. It never throws, so one bad run cannot take the agent loop down.
 * `{ok: true, text, engine, model, ms}` or `{ok: false, code, message, detail}`. */
export async function runModelTask(payload, {env = process.env} = {}) {
  try {
    const p = payload && typeof payload === 'object' ? payload : {};
    if (!cliEngineById(p.engine)) throw new CliModelError('bad-request', 'Unknown engine. Use claude or codex.');
    if (typeof p.input !== 'string' || !p.input.trim()) throw new CliModelError('bad-request', 'There is nothing to send to the model.');
    if (p.instructions !== undefined && typeof p.instructions !== 'string') throw new CliModelError('bad-request', 'Instructions must be text.');
    const asked = Number(p.timeoutMs);
    const timeoutMs = Number.isFinite(asked) && asked > 0 ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, asked)) : DEFAULT_TIMEOUT_MS;
    const images = cleanImages(p.images);
    const done = await runCliModel({engine: cliEngineById(p.engine).id, model: p.model || '', effort: p.effort || '', instructions: p.instructions || '', input: p.input, images, timeoutMs, env});
    return {ok: true, ...done};
  } catch (error) {
    if (error instanceof CliModelError) return {ok: false, code: error.code, message: error.message, detail: error.detail};
    return {ok: false, code: 'cli-failed', message: `The model run failed: ${tidy(error?.message)}`, detail: ''};
  }
}
