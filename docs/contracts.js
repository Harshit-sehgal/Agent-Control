/** Bot contracts and per-action tool permissions.
 *
 * A bot used to be a name plus free-text instructions. To coordinate safely,
 * each bot now declares what it accepts (inputs), what it must produce
 * (output shape), and which actions it may trigger (permissions). Two rules
 * make this more than paperwork:
 *
 * 1. The Node engine validates every model output against the declared output
 *    contract before handing it to the next bot, so a bot cannot smuggle an
 *    unexpected payload through a handoff.
 * 2. Actions are gated by explicit permission. A contract never grants
 *    publishing: there is no `publish.post` action here. A send or post goes
 *    through the ask check (asks.js), and whether it asks is the owner's choice:
 *    it asks unless the owner's own switch covers it (Hands-off, an Always
 *    allow for that bot and site, a goal's Send without asking). Payments and
 *    deletes still ask, and an explicit Deny or Ask each time always wins.
 *
 * Pure functions over bot records, like the other shared modules.
 */
import {validHttpUrl} from './core.js?v=19b9c7228d';
import {fail} from './errors.js?v=19b9c7228d';
import {BASIC_KIT, isBasicKit, isAskAction, verdict} from './asks.js?v=19b9c7228d';

export const CONTRACT_VERSION = 1;

export const INPUTS = ['objective', 'previous_output', 'settings', 'identity'];
export const OUTPUT_KINDS = ['text', 'structured'];
export const FIELD_TYPES = ['text', 'number', 'boolean', 'string_list', 'url'];

/** Actions a bot contract may be granted. No publish/post action is here, so
 * no contract grants one: publishing is decided in the ask check by the owner's
 * switches, never by a contract. If it is not in this list, no profile can ever enable it.
 * `browser.use` asks the user's paired local agent for a page; see
 * bot-browser.js for why a click on Post still asks the owner. `subagent.spawn`
 * lets a bot hand one small job to a helper model; see subagents.js for why
 * that helper has no tools at all. `bot.ask` lets a bot put one question to a
 * teammate, and `bot.create` lets it add permissionless bots (up to five a reply);
 * see bot-link.js and bot-create.js. */
export const ACTIONS = ['schedule.set', 'agent.dispatch', 'chat.send', 'browser.use', 'subagent.spawn', 'bot.ask', 'bot.create'];

/** The basic kit: what every bot may do without being granted it. Asking a bot,
 * making a bot and setting a schedule never ask the owner; the limits on them
 * are checkpoints (`shared/ask-limits.js`) and the runaway guard. The list is
 * declared with the asks (`shared/asks.js`), which this module reads. */
export {BASIC_KIT};

export {fail};

export function defaultContract() {
  return {version: CONTRACT_VERSION, inputs: [...INPUTS], output: {kind: 'text', fields: []}};
}

/** Every bot starts with no permissions; actions are granted explicitly. */
export function defaultPermissions() {
  return [];
}

export function validateContract(contract) {
  if (contract === undefined || contract === null) return defaultContract();
  if (typeof contract !== 'object') fail('Contract must be an object.');
  const inputs = Array.isArray(contract.inputs) ? contract.inputs : fail('Contract inputs must be an array.');
  for (const input of inputs) {
    if (!INPUTS.includes(input)) fail(`Unknown contract input "${String(input).slice(0, 40)}".`);
  }
  const output = contract.output || fail('Contract output is required.');
  if (!OUTPUT_KINDS.includes(output.kind)) fail(`Contract output kind must be one of: ${OUTPUT_KINDS.join(', ')}.`);
  const fields = Array.isArray(output.fields) ? output.fields : fail('Contract output fields must be an array.');
  if (output.kind === 'structured' && !fields.length) fail('A structured output must declare at least one field.');
  for (const field of fields) {
    if (!field || typeof field !== 'object' || !field.name) fail('Every output field needs a name.');
    if (!FIELD_TYPES.includes(field.type)) fail(`Unknown output field type "${String(field.type || '').slice(0, 40)}".`);
  }
  const names = fields.map(f => f.name);
  if (new Set(names).size !== names.length) fail('Output field names must be unique.');
  return {
    version: CONTRACT_VERSION,
    inputs: [...new Set(inputs)],
    output: {kind: output.kind, fields: fields.map(f => ({name: String(f.name).slice(0, 60), type: f.type, required: Boolean(f.required), description: f.description ? String(f.description).slice(0, 240) : undefined}))},
  };
}

export function validatePermissions(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) fail('Permissions must be an array.');
  const granted = [];
  for (const action of list) {
    // An unknown action is refused loudly rather than ignored: silently
    // dropping a typo would hide that the bot can do less than configured.
    if (!ACTIONS.includes(action)) fail(`Unknown permission "${String(action).slice(0, 40)}". Allowed: ${ACTIONS.join(', ')}.`);
    if (!granted.includes(action)) granted.push(action);
  }
  return granted;
}

/** Backfill contract/permissions on stored bots. Idempotent; never downgrades
 * an explicitly configured value. */
export function normalizeBot(bot) {
  if (!bot || typeof bot !== 'object') fail('Bot record is invalid.', 500);
  bot.contract ??= defaultContract();
  // A contract saved before X-engage was removed may name its inputs or an
  // evidence-list field. Drop and widen them, or the bot could never be saved.
  if (Array.isArray(bot.contract.inputs)) bot.contract.inputs = bot.contract.inputs.filter(input => INPUTS.includes(input));
  for (const field of bot.contract.output?.fields || []) if (field?.type === 'evidence_list') field.type = 'string_list';
  if (!Array.isArray(bot.permissions)) bot.permissions = defaultPermissions();
  else bot.permissions = [...new Set(bot.permissions.filter(action => ACTIONS.includes(action)))];
  return bot;
}

/** May this bot do `action` right now? The basic kit: yes. Given the workspace (`{state, scope}`), an
 * action that asks is allowed only when the owner said Always allow for this bot (at this origin or
 * account); Deny and Ask each time both mean "not without an answer" here, and `verdict` in
 * `shared/asks.js` says which of the two it is. With no workspace the old permission list decides. */
export function canBot(bot, action, ctx) {
  if (!bot) return false;
  if (isBasicKit(action)) return true;
  if (ctx?.state && isAskAction(action)) return verdict(ctx.state, bot, action, ctx.scope).verdict === 'allow';
  if (!ACTIONS.includes(action)) return false;
  return Array.isArray(bot.permissions) && bot.permissions.includes(action);
}

/** Validate a bot step's output against its contract. Returns the parsed
 * structured value when the contract asks for one (tolerating code fences,
 * which models emit constantly), or the text itself. Throws on violation so
 * the coordinator records a real failure instead of passing garbage on. */
/** True when `value` matches the declared field type. */
function matchesType(value, type) {
  switch (type) {
    case 'text': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'url': return typeof value === 'string' && validHttpUrl(value) !== null;
    case 'string_list': return Array.isArray(value) && value.every(v => typeof v === 'string');
    default: return false;
  }
}

export function assertContractOutput(bot, output) {
  const text = String(output ?? '');
  if (!text.trim()) fail('Bot returned an empty output.', 502);
  const contract = bot?.contract || defaultContract();
  const declared = contract.output;
  if (!declared || typeof declared !== 'object') fail('Contract output is required.', 502);
  if (!OUTPUT_KINDS.includes(declared.kind)) fail(`Contract output kind must be one of: ${OUTPUT_KINDS.join(', ')}.`, 502);
  if (declared.kind !== 'structured') return text;
  const fields = Array.isArray(declared.fields) ? declared.fields : fail('Structured output must declare its fields.', 502);
  if (!fields.length) fail('A structured output must declare at least one field.', 502);
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let parsed;
  try { parsed = JSON.parse(cleaned); } catch { fail('Structured output was not valid JSON.', 502); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('Structured output must be a JSON object.', 502);
  const names = new Set();
  for (const field of fields) {
    if (!field || typeof field !== 'object' || !field.name) fail('Structured output field is invalid.', 502);
    names.add(field.name);
    const value = parsed[field.name];
    // An absent value only fails a required field; a present value must still
    // match its declared type, so the coordinator never hands a mis-typed
    // payload to the next bot.
    if (value === undefined || value === null || value === '') {
      if (field.required) fail(`Structured output is missing the required field "${field.name}".`, 502);
      continue;
    }
    if (!matchesType(value, field.type)) fail(`Structured output field "${field.name}" must be of type ${field.type}.`, 502);
  }
  for (const key of Object.keys(parsed)) {
    if (!names.has(key)) fail(`Structured output has unexpected field "${String(key).slice(0, 40)}".`, 502);
  }
  return parsed;
}
