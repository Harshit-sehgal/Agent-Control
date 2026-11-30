/** A subscription bot's turn, from the server's side.
 *
 * A bot on a `local-cli` provider does not make a fetch. Its model call becomes a
 * `model.run` task for a paired local agent that holds that permission; the agent
 * runs the owner's own signed-in `claude` or `codex` CLI (agent/cli-model.mjs)
 * and reports the answer. This file finds the agent, queues the task, waits for
 * the result and turns what comes back into either text or an error that carries
 * a code. The app never sees the owner's login.
 *
 * While it waits, the caller is simply still awaiting its model call, so the run
 * stays `running` and the thread keeps its "working" line. If the wait runs out
 * the task is cancelled, so an agent that wakes up late does not spend the plan
 * on an answer nobody is waiting for.
 */
import {cliEngineById, LOCAL_CLI_KIND} from '../shared/ai-presets.js';
import {pinnedDevice} from '../shared/bot-settings.js';
import {agentOnline, chooseDevice, enqueueAgentTask, failAgentTasks, missingFeatureLine, readAgentCli} from './agent.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** How long a turn waits for the agent in all: pickup (one poll interval),
 * queueing behind another run and the CLI itself. AI_CLI_TIMEOUT_MS overrides. */
export const cliWaitMs = () => {
  const n = Number(process.env.AI_CLI_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 200 ? n : 300000;
};

const problem = (message, status, code, extra = {}) => Object.assign(new Error(message), {status, code, ...extra});

/** The computer to use, from the one chooser (`chooseDevice`): the bot's pinned one, else the most recently seen that
 * may run models, reports every name in `needs` and is online. Throws the sentence that says what to do when there is none. */
function pickAgent(store, spec, {deviceId = null, needs = [], nowMs = Date.now()} = {}) {
  const found = chooseDevice(store, {kind: 'model.run', deviceId, needs, nowMs});
  if (found.agent) return found.agent;
  const says = {
    'no-agent': `No computer is connected to run \`${spec.binary}\`. A server started on your own computer connects it by itself; otherwise pair one in Settings → Local agents. Then run \`${spec.binary}\` there once to sign in.`,
    'no-permission': 'Your paired agent is not allowed to run models. Allow model.run for it under Settings, then try again.',
    'agent-offline': 'Your computer\'s agent is offline. A server on your own computer restarts it within a few seconds; on another machine, start it there (`node agent/agent.mjs run`), then try again.',
    'not-pinned': 'This bot is set to use a computer that is not available or may not run models. Choose another computer on the bot\'s profile, or set it to any computer.',
    'missing-feature': missingFeatureLine(found.feature),
  }[found.reason];
  throw problem(says, 422, found.reason);
}

/** Is this engine signed in on the paired machine? Read from what the agent's
 * heartbeat last reported of the CLI's own status command; no model is called, so
 * checking costs nothing on the plan. `status` is signed-in, signed-out, missing, broken (with its reason)
 * or unknown, or no-agent / no-permission / agent-offline when no usable agent. */
export function cliSignIn(store, engine, nowMs = Date.now()) {
  const spec = cliEngineById(engine);
  if (!spec) throw problem('Unknown engine. Use claude or codex.', 400, 'bad-request');
  let device;
  try { device = pickAgent(store, spec, {nowMs}); }
  catch (error) { return {ok: false, status: error.code, agent: null, message: error.message, checkedAt: null}; }
  const reported = readAgentCli(store, device.id);
  const status = ['signed-in', 'signed-out', 'missing', 'broken'].includes(reported?.[spec.id]) ? reported[spec.id] : 'unknown';
  const reason = reported?.reasons?.[spec.id];
  const message = {
    'signed-in': `${spec.label.replace(/ \(.*/, '')} is signed in on ${device.name}.`,
    'signed-out': `${spec.label.replace(/ \(.*/, '')} is not signed in on ${device.name}. ${spec.signIn}`,
    missing: `The ${spec.binary} command was not found on ${device.name}. Install it, then run \`${spec.binary}\` to sign in.`,
    broken: `The ${spec.binary} command on ${device.name} is broken: ${reason || 'it fails as soon as it starts. Reinstall it.'}`,
    unknown: `${device.name} has not reported whether ${spec.binary} is signed in yet. Give it a minute, or ${spec.signIn.charAt(0).toLowerCase()}${spec.signIn.slice(1)}`,
  }[status];
  return {ok: status === 'signed-in', status, agent: device.name, message, checkedAt: reported?.checkedAt || null};
}

/** Run one prompt on the paired agent and return the reply text. */
/** `withUsage` answers `{text, usage}` instead of the text, with the tokens the CLI reported (or null). */
export async function runOnAgent(store, {engine, model = '', effort = '', instructions = '', input, images = [], label = '', waitMs = cliWaitMs(), pollMs = 250, botId = null, providerId = null, withUsage = false, needs = []}) {
  const spec = cliEngineById(engine);
  if (!spec) throw problem('Unknown engine. Use claude or codex.', 400, 'bad-request');
  const meta = {engine: spec.id, botId, providerId, model: model || null};
  const device = pickAgent(store, spec, {deviceId: botId ? pinnedDevice(store.read(), botId) : null, needs});
  // The agent stops its CLI before the server stops waiting, leaving room for the
  // agent's own pickup delay and the report back.
  const timeoutMs = Math.max(5000, waitMs - 45000);
  // `notAfter` is when this side stops waiting: a device that picks the task up later skips it instead of spending the plan.
  const deadline = Date.now() + waitMs;
  const {task} = enqueueAgentTask(store, device.id, {kind: 'model.run', payload: {engine: spec.id, model, ...(effort ? {effort} : {}), instructions, input, ...(images?.length ? {images: images.map(({type, data}) => ({type, data}))} : {}), timeoutMs, notAfter: deadline}, createdBy: botId ? `bot:${botId}` : 'bot'});
  for (;;) {
    const row = store.get('SELECT status,result,error FROM agent_tasks WHERE id=?', task.id);
    if (!row) throw problem('The model task disappeared before it finished.', 502, 'agent-failed', meta);
    if (row.status === 'done') return readResult(row.result, spec, meta, withUsage);
    if (row.status === 'failed') throw problem(`The paired agent could not run the model: ${row.error || 'it reported a failure'}`, 502, 'agent-failed', meta);
    // A laptop that sleeps or an agent that is killed stops beating: give up now, not at the end of the wait.
    if (!agentOnline(store.get('SELECT last_seen_at,paired_at FROM agents WHERE id=?', device.id))) {
      failAgentTasks(store, [task.id], 'The computer went offline before the model answered.');
      throw problem(`Your computer went offline while running ${label || spec.label}. Start the app on it again, then retry.`, 503, 'agent-offline', meta);
    }
    if (Date.now() >= deadline) {
      failAgentTasks(store, [task.id], 'The run timed out waiting for the agent.');
      throw problem(`${label || spec.label} did not answer in time. Check that the agent is running and the CLI is signed in.`, 504, 'timeout', meta);
    }
    await sleep(pollMs);
  }
}

const STATUS = {'not-signed-in': 422, 'usage-limit': 429, 'model-not-found': 422, 'cli-missing': 422, timeout: 504, 'bad-request': 400, 'output-too-large': 502, 'empty-reply': 502, 'cli-failed': 502};

/** What the agent reported: the text, or an error with the agent's own code. */
function readResult(raw, spec, meta, withUsage = false) {
  let result = null;
  try { result = JSON.parse(raw); } catch { /* Handled below. */ }
  if (result?.ok === true && typeof result.text === 'string' && result.text.trim()) return withUsage ? {text: result.text, usage: result.usage && typeof result.usage === 'object' ? result.usage : null} : result.text;
  if (result?.ok === false) {
    const code = Object.hasOwn(STATUS, result.code) ? result.code : 'cli-failed';
    throw problem(String(result.message || `The ${spec.binary} command failed.`).slice(0, 400), STATUS[code], code, meta);
  }
  throw problem(`The paired agent returned no answer for ${spec.binary}.`, 502, 'agent-failed', meta);
}

/** The `run` a local-cli config carries: one model call through the paired agent. */
export function cliRunner(store, {botId = null, provider}) {
  return ({engine, model, effort, instructions, input, images}) => runOnAgent(store, {engine, model, effort, instructions, input, images, label: provider.label, botId, providerId: provider.id, withUsage: true});
}

/** The chat line for a hit usage limit, or null for any other error. It carries
 * the bot, and `switchTo`: the id of another connected model, one that is not the
 * same CLI login. The card's button sends the existing bot PATCH
 * (`PATCH /api/ai/bots/:bot` with `{providerId: switchTo, model: ''}`). */
const WHAT_WENT_WRONG = {
  'usage-limit': plan => `${plan} has reached its usage limit`,
  quota: plan => `${plan} is out of credit or quota`,
  'model-not-found': (plan, model) => `${plan} does not offer ${model || 'that model'}`,
  auth: plan => `${plan} rejected its key`,
  'rate-limit': plan => `${plan} is rate limiting this key`,
};
export function modelLimitLine(state, error, {runId}) {
  const said = WHAT_WENT_WRONG[error?.code];
  if (!said) return null;
  const providers = state.ai?.providers || [];
  const failing = providers.find(p => p.id === error.providerId);
  const bot = (state.groups || []).flatMap(g => g.bots || []).find(b => b.id === error.botId);
  const other = providers.find(p => p.id !== error.providerId && !(p.kind === LOCAL_CLI_KIND && failing?.kind === LOCAL_CLI_KIND && p.engine === failing.engine));
  const who = bot?.name || 'This bot';
  const plan = failing?.label || cliEngineById(error.engine)?.label || 'subscription';
  const why = said(plan, error.model);
  const text = other
    ? `${who} could not answer: ${why}. You can switch ${who} to ${other.label}.`
    : `${who} could not answer: ${why}. Connect another model in Settings to switch ${who}.`;
  return {id: `${runId}-model-limit`.slice(0, 64), role: 'system', kind: 'model-limit', text, runId, ...(error.botId ? {botId: error.botId} : {}), ...(other ? {switchTo: other.id} : {})};
}
