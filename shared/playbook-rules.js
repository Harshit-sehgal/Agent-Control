/** How a playbook's model steps are read: a typed answer decoded strictly, a condition evaluated by code, and outside
 * text quoted so it cannot close its own fence.
 *
 * Pure and browser-safe (spec §8.4). No model ever decides a condition, and no model's text is trusted to match a type:
 * a mismatch is a problem the step is handed again, and a second mismatch fails it.
 */

/** The scalar types a step may declare for an answer field. A `list` names one of them, e.g. `{list: 'text'}`. */
export const ANSWER_TYPES = ['text', 'number', 'integer', 'yes/no', 'enum', 'list'];
/** The most fields one answer may declare, and the most items one list may carry. */
export const MAX_ANSWER_FIELDS = 20;
export const MAX_LIST_ITEMS = 100;

const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value);
const typeOf = spec => (typeof spec === 'string' ? spec : spec && typeof spec === 'object' ? (spec.list ? 'list' : spec.enum ? 'enum' : null) : null);

/** One value against one declared type. Returns null when it fits, else the problem in words. */
function checkValue(name, spec, value) {
  const type = typeOf(spec);
  const label = `\`${name}\``;
  if (type === 'list') {
    if (!Array.isArray(value)) return `${label} must be a list`;
    if (value.length > MAX_LIST_ITEMS) return `${label} has more than ${MAX_LIST_ITEMS} items`;
    const inner = typeof spec === 'object' ? spec.list : 'text';
    for (const [i, item] of value.entries()) {
      const problem = checkValue(`${name}[${i}]`, inner, item);
      if (problem) return problem;
    }
    return null;
  }
  if (type === 'enum') {
    const labels = Array.isArray(spec?.enum) ? spec.enum : [];
    return labels.includes(value) ? null : `${label} must be one of ${labels.map(l => `\`${l}\``).join(', ')}`;
  }
  if (type === 'number') return isFiniteNumber(value) ? null : `${label} must be a number`;
  if (type === 'integer') return Number.isInteger(value) ? null : `${label} must be a whole number`;
  if (type === 'yes/no') {
    if (value === true || value === false || value === 'yes' || value === 'no') return null;
    return `${label} must be yes or no`;
  }
  return typeof value === 'string' ? null : `${label} must be text`;
}

/** The first JSON object in a reply. A model may fence it, prefix it with a sentence or both; the object is the answer.
 * A reply with no object at all is a mismatch, never an empty answer. */
export function answerObject(text) {
  const raw = String(text ?? '');
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const body = fenced ? fenced[1] : raw;
  const start = body.indexOf('{');
  if (start < 0) return null;
  // Scan to the matching brace, so a `}` inside a string does not end the object early.
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < body.length; i++) {
    const ch = body[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(body.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

/** Decode a step's answer strictly (spec §8.4). `step.answer` is `{field: type}`; a field is `text`, `number`,
 * `integer`, `yes/no`, `{enum: [...]}` or `{list: type}`.
 *
 * A missing field, an extra field, a value of the wrong type, or a label outside its set is a mismatch. The caller
 * runs the step once more with `problems`; a second mismatch fails it. Outside marks follow §9.1 field by field, so the
 * caller decides which fields a marked run wrote. */
export function decodeAnswer(step, text) {
  const fields = step?.answer;
  if (!fields || typeof fields !== 'object' || !Object.keys(fields).length) return {ok: true, values: {}, problems: []};
  const names = Object.keys(fields).slice(0, MAX_ANSWER_FIELDS);
  if (Object.keys(fields).length > MAX_ANSWER_FIELDS) return {ok: false, values: null, problems: [`The answer may declare at most ${MAX_ANSWER_FIELDS} fields`]};
  const answer = answerObject(text);
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return {ok: false, values: null, problems: ['The answer must be one JSON object']};
  const problems = [];
  for (const name of names) {
    if (!Object.hasOwn(answer, name)) { problems.push(`\`${name}\` is missing`); continue; }
    const spec = fields[name];
    const type = typeOf(spec);
    if (!type || !ANSWER_TYPES.includes(type)) { problems.push(`\`${name}\` declares an unknown type`); continue; }
    const problem = checkValue(name, spec, answer[name]);
    if (problem) problems.push(problem);
  }
  for (const name of Object.keys(answer)) if (!Object.hasOwn(fields, name)) problems.push(`\`${name}\` is not one of the answer's fields`);
  if (problems.length) return {ok: false, values: null, problems};
  return {ok: true, values: Object.fromEntries(names.map(n => [n, answer[n]])), problems: []};
}

/** The sentence a step's chat line carries when a second answer still does not fit: the fields that were wrong. */
export function answerProblemLine(problems) {
  const list = (Array.isArray(problems) ? problems : []).filter(Boolean);
  if (!list.length) return '';
  const shown = list.slice(0, 5).join('; ');
  return `The answer did not fit: ${shown}${list.length > 5 ? `; and ${list.length - 5} more` : ''}.`;
}

/** Tokens of a condition. Numbers, quoted text, names, comparisons, `and`/`or`/`not`, brackets. Anything else is an
 * error the parser reports rather than ignores. */
const TOKEN = /\s*(?:(\d+(?:\.\d+)?)|'([^']*)'|"([^"]*)"|(<=|>=|!=|=|<|>)|([A-Za-z_][A-Za-z0-9_.]*)|(\()|(\)))/y;

function tokenize(text) {
  const source = String(text ?? '');
  const tokens = [];
  let at = 0;
  while (at < source.length) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(source);
    if (!m) {
      if (/^\s*$/.test(source.slice(at))) break;
      throw Object.assign(new Error(`\'${source.slice(at).slice(0, 20)}\' is not part of a condition`), {at});
    }
    at = TOKEN.lastIndex;
    if (m[1] !== undefined) tokens.push({kind: 'number', value: Number(m[1])});
    else if (m[2] !== undefined || m[3] !== undefined) tokens.push({kind: 'text', value: m[2] ?? m[3]});
    else if (m[4]) tokens.push({kind: 'op', value: m[4]});
    else if (m[5]) {
      const word = m[5];
      if (word === 'and' || word === 'or' || word === 'not') tokens.push({kind: word});
      else if (word === 'yes' || word === 'no') tokens.push({kind: 'bool', value: word === 'yes'});
      else tokens.push({kind: 'name', value: word});
    } else if (m[6]) tokens.push({kind: '('});
    else if (m[7]) tokens.push({kind: ')'});
  }
  return tokens;
}

/** A condition over earlier answers and record stats (spec §8.4). Values are looked up by name in `values`; a name
 * that is not there fails the step, because a quiet `false` would hide a mistake. A comparison of two different types
 * fails the same way. There are no functions and no arithmetic. */
export function evalWhen(text, values = {}) {
  let tokens;
  try { tokens = tokenize(text); }
  catch (error) { return {ok: false, error: error.message}; }
  if (!tokens.length) return {ok: false, error: 'A condition is empty'};
  let at = 0;
  const peek = () => tokens[at];
  const take = kind => (peek()?.kind === kind ? tokens[at++] : null);
  const fail = message => { throw Object.assign(new Error(message), {condition: true}); };
  const nameOf = token => (token ? token.value : '');
  const primitive = value => typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : typeof value === 'string' ? 'text' : null;

  function compare(left, op, right) {
    const type = primitive(left);
    if (!type) return fail('A condition compares something that is not a number, text or yes/no');
    if (type !== primitive(right)) return fail(`\`${nameOf(left)}\` and \`${nameOf(right)}\` are different types`);
    if ((op === '<' || op === '<=' || op === '>' || op === '>=') && type !== 'number') return fail(`\`${nameOf(left)} ${op} ${nameOf(right)}\` compares text with ${op}`);
    if (op === '=') return left === right;
    if (op === '!=') return left !== right;
    if (op === '<') return left < right;
    if (op === '<=') return left <= right;
    if (op === '>') return left > right;
    return left >= right;
  }

  function primary() {
    if (take('(')) { const value = or(); if (!take(')')) fail('A bracket is not closed'); return value; }
    const token = tokens[at];
    if (!token) return fail('A condition ends early');
    if (token.kind === 'number') { at++; return {value: token.value, name: String(token.value)}; }
    if (token.kind === 'text') { at++; return {value: token.value, name: `'${token.value}'`}; }
    if (token.kind === 'bool') { at++; return {value: token.value, name: token.value ? 'yes' : 'no'}; }
    if (token.kind === 'name') {
      at++;
      if (!Object.hasOwn(values, token.value)) return fail(`\`${token.value}\` is not a value this step can read`);
      return {value: values[token.value], name: token.value};
    }
    return fail(`\'${token.kind}\' is not a value`);
  }

  function relation() {
    const left = primary();
    const op = take('op');
    if (!op) {
      if (primitive(left.value) !== 'boolean') return fail(`\`${left.name}\` is not yes/no, so it cannot stand alone`);
      return {value: left.value === true};
    }
    const right = primary();
    return {value: compare(left.value, op.value, right.value)};
  }

  function not() {
    if (take('not')) {
      const value = not();
      return {value: !value.value};
    }
    return relation();
  }

  function and() {
    let left = not();
    while (take('and')) { const right = not(); left = {value: left.value && right.value}; }
    return left;
  }

  function or() {
    let left = and();
    while (take('or')) { const right = and(); left = {value: left.value || right.value}; }
    return left;
  }

  try {
    const out = or();
    if (at !== tokens.length) return {ok: false, error: `\'${tokens[at].value ?? tokens[at].kind}\' is not part of a condition`};
    return {ok: true, value: out.value === true};
  } catch (error) {
    return {ok: false, error: error.message};
  }
}

/** The line a false condition leaves: the step is skipped and says so (spec §8.4). */
export const skippedLine = name => `skipped: \`${name}\` was not true`;

/** Quote a value that came from outside, so a model reads it as data (spec §8.4). The fence is longer than any run of
 * the fence character inside the value, so the value cannot close it early. */
export function outsideQuote(value, {label = 'outside data', fence = '`'} = {}) {
  const text = String(value ?? '');
  let run = 0, longest = 0;
  for (const ch of text) { if (ch === fence) { run += 1; longest = Math.max(longest, run); } else run = 0; }
  const mark = fence.repeat(Math.max(3, longest + 1));
  return `${mark}${label}\n${text}\n${mark}`;
}

/** `outsideQuote`, cut so the whole quoted block (fence and label included) is at most `max` characters. The value is
 * cut, never the fence, so what is left is still fenced as outside data; a cut value ends with a note saying so. */
export function outsideQuoteWithin(value, max, options = {}) {
  let text = String(value ?? '');
  let quoted = outsideQuote(text, options);
  const note = '\n[cut to fit]';
  while (quoted.length > max && text) {
    const over = quoted.length - max;
    text = text.endsWith(note) ? text.slice(0, -note.length) : text;
    text = text.slice(0, Math.max(0, text.length - over - note.length));
    text = text ? text + note : '';
    quoted = outsideQuote(text, options);
  }
  return quoted.length > max ? '' : quoted;
}

/** The fence a handoff uses for one value, exposed so a caller can quote several inputs consistently. */
export const quote = outsideQuote;
