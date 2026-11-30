/** Service profiles and skills: what a service allows, how the team acts there, and the steps it learned.
 *
 * Pure and browser-safe, so the Pages demo checks the same rules (spec §13.2). The one rule that shapes everything:
 *
 * **`allowed` only ever narrows.** It is not a grant. `shared/asks.js` decides first, as it does today, and a profile's
 * `allowed` can only make an action stricter: `never` refuses it, `ask-each` or `approve-each` asks even where a grant
 * would let it go, and `yes` changes nothing. So a run that read a stranger's page and wrote `"update": "yes"` into a
 * profile has gained nothing.
 */

/** The action vocabulary, one list across every service so a pattern never names a platform (spec §11.1). */
export const ACTION_GROUPS = Object.freeze({
  reads: ['read_item', 'read_list', 'search', 'read_metrics', 'export'],
  own: ['create', 'update', 'upload', 'organise'],
  people: ['message', 'reply', 'publish', 'comment', 'invite', 'submit', 'book'],
  money: ['purchase', 'pay', 'delete'],
  upkeep: ['sign_in_check'],
});
export const ACTIONS = Object.freeze(Object.values(ACTION_GROUPS).flat());
/** The only four answers a profile may give, strictest last but ordered as the page shows them. */
export const ALLOWED = ['yes', 'ask-each', 'approve-each', 'never'];
/** Actions that act toward people or money: a skill step doing one is an outbox item, never a trusted read. */
export const OUTWARD = new Set([...ACTION_GROUPS.people, ...ACTION_GROUPS.money]);
/** The most of each part one service may carry. */
export const MAX_SERVICES = 30, MAX_SKILLS = 100, MAX_SKILL_VERSIONS = 20;
/** The step vocabulary a skill may use. Names mean things, not positions, so a small layout change does not break a skill. */
export const SKILL_STEPS = ['go', 'find', 'click', 'type', 'read', 'save'];
/** A `go` parameter's own limits: one path segment, no separators that could change where the address points. */
const SEGMENT = /^[A-Za-z0-9._~%+-]{0,200}$/;

const isObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const list = v => (Array.isArray(v) ? v : []);
const text = (v, max) => String(v ?? '').slice(0, max);
const HOST = /^(?!-)[a-z0-9-]{1,63}(?<!-)(?:\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/i;

/** The sentence each refusal uses, so a card and a chat line say the same words. */
export const SERVICE_REFUSALS = {
  loosen: 'Loosening what a service allows is your call: it needs a card you apply.',
  domain: 'That is not a domain a service can be defined on.',
  action: 'That is not one of the actions every service uses.',
  allowed: 'An action is allowed, asks each time, asks before every send, or is never done.',
  stepped: 'A skill step must be one this app knows: go, find, click, type, read or save.',
  escape: 'A skill step may not reach a domain outside its service.',
  unconfirmed: 'The rules summary has not been confirmed by you yet, so an action without one asks every time.',
};

/** A domains list, cleaned: lower-case host names only, no scheme or path, de-duplicated. */
function cleanDomains(domains) {
  const out = [];
  for (const raw of list(domains)) {
    const value = String(raw ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
    if (!HOST.test(value)) continue;
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

/** One profile, cleaned and checked. Returns `{ok, problems, profile}`. An action with no `allowed` keeps none, so a
 * caller reading it sees "not set" and asks (spec §11.2: unconfirmed defaults to approve-each). */
export function cleanProfile(raw) {
  const problems = [];
  const p = isObject(raw) ? raw : {};
  const service = text(p.service, 60).trim();
  if (!service) problems.push('A service profile needs a name.');
  const domains = cleanDomains(p.domains);
  if (!domains.length) problems.push('A service profile needs at least one domain, such as supplier-a.example.');
  const rawActions = isObject(p.actions) ? p.actions : {};
  const actions = {};
  for (const [name, value] of Object.entries(rawActions)) {
    if (!ACTIONS.includes(name)) { problems.push(`"${name}" is not one of the actions every service uses.`); continue; }
    const action = isObject(value) ? value : {};
    if (action.allowed !== undefined && !ALLOWED.includes(action.allowed)) { problems.push(`"${name}" is allowed "${action.allowed}", which is not one of: ${ALLOWED.join(', ')}.`); continue; }
    // A `method` is where the action is done: a connector (`connector:mail`), or the browser.
    const method = /^(connector:[\w-]{1,40}|browser)$/.test(String(action.method || 'browser')) ? String(action.method || 'browser') : 'browser';
    actions[name] = {
      method,
      ...(typeof action.skill === 'string' ? {skill: text(action.skill, 80)} : {}),
      ...(action.allowed ? {allowed: action.allowed} : {}),
      ...(typeof action.lane === 'string' ? {lane: text(action.lane, 60)} : {}),
    };
  }
  const rules = isObject(p.rules) ? p.rules : {};
  const checkedAt = typeof rules.checkedAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rules.checkedAt) ? rules.checkedAt : null;
  const pacing = {};
  for (const [name, value] of Object.entries(isObject(p.pacing) ? p.pacing : {})) {
    if (!ACTIONS.includes(name) || !isObject(value)) continue;
    const perDay = Number(value.perDay);
    pacing[name] = {perDay: Number.isInteger(perDay) && perDay >= 0 ? Math.min(10000, perDay) : 0};
  }
  const actionPaths = list(p.actionPaths).map(x => String(x ?? '').trim()).filter(x => x.startsWith('/') && x.length <= 200).slice(0, 50);
  return {
    ok: problems.length === 0,
    problems,
    profile: {
      service,
      domains,
      accounts: list(p.accounts).map(a => text(a, 60)).filter(Boolean).slice(0, 20),
      rules: {
        summary: text(rules.summary, 2000),
        sources: list(rules.sources).map(s => text(s, 400)).filter(s => /^https?:\/\//i.test(s)).slice(0, 20),
        checkedAt,
        // Only the owner's tap sets this; a model's block never does.
        confirmedByOwner: rules.confirmedByOwner === true,
      },
      actions,
      pacing,
      actionPaths,
      render: p.render === true,
    },
  };
}

/** A profile as the UI reads it: the same fields, with the actions in vocabulary order so two profiles read alike. */
export function publicProfile(profile) {
  if (!profile) return null;
  const actions = {};
  for (const name of ACTIONS) if (profile.actions?.[name]) actions[name] = profile.actions[name];
  for (const [name, value] of Object.entries(profile.actions || {})) if (!actions[name]) actions[name] = value;
  return {...profile, actions};
}

/** Whether `allowed` narrowed an action that used to be wider. A change from a stricter answer to a looser one is a card
 * the owner applies, never something a bot writes (spec §11.3). */
export function tighten(before, after) {
  if (before === undefined || before === null) return false;
  if (before === after) return false;
  const rank = {never: 0, 'approve-each': 1, 'ask-each': 2, yes: 3};
  // A move up the rank is a loosening: `never` to `approve-each`, `approve-each` to `yes`.
  return (rank[after] ?? 3) > (rank[before] ?? 0);
}

/** The gate for one action on one service: `allowed` only narrows what the asks and grants already allow.
 * `grant` is the gate's own answer (`allow`, `ask` or `deny`); the result is the stricter of the two. */
export function mayAct(profileAction, {grant = null} = {}) {
  if (grant === 'deny') return 'deny';
  const allowed = profileAction?.allowed;
  if (allowed === 'never') return 'deny';
  if (allowed === 'ask-each' || allowed === 'approve-each') return 'ask';
  // `yes` changes nothing: whatever the gate said stands, and no profile turns an ask into an allow.
  return grant === 'allow' ? 'allow' : grant || 'ask';
}

/** The profile that owns a page's host: the first whose domain it is on, exactly or below. Null when no profile covers
 * it, which means the service is unknown and nothing here narrows. */
export function profileFor(state, url) {
  let host;
  try { host = new URL(String(url)).hostname.toLowerCase(); } catch { return null; }
  return (state?.services || []).find(s => (s.domains || []).some(d => host === String(d).toLowerCase() || host.endsWith(`.${String(d).toLowerCase()}`))) || null;
}

/** The action a page visit is, in the profile's vocabulary: acting paths are `update`, everything else is `read_list`. */
export function pageAction(profile, url) {
  if (!profile) return null;
  return actionPathMatches(url, profile.actionPaths) ? 'update' : 'read_list';
}

/** Whether a navigation lands on one of the profile's acting paths, which must never be a plain page open: it goes through
 * an ask or the outbox, whatever the profile says about `update` (spec §11.4). This is true even when the profile declares
 * no `update` action at all, so an address that changes something on a plain GET cannot be opened quietly. */
export const isActingPath = (profile, url) => Boolean(profile) && actionPathMatches(url, profile.actionPaths);

/** Whether a navigation lands on one of a profile's action paths. Exact on the path, query and fragment ignored: a prefix
 * is not a match, so `/cart/remove` never covers `/cart/remove-everything`. */
export function actionPathMatches(url, actionPaths) {
  let path;
  // A skill's address still carries its `{param}` markers, which a URL parser would read as a path of their own: stand them
  // in for a plain value first, so `/cart/remove/{sku}` is compared as `/cart/remove/x`.
  const source = String(url ?? '');
  const fromTemplate = /\{[A-Za-z_][A-Za-z0-9_]*\}/.test(source);
  const stand = source.replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/g, 'x');
  try { path = new URL(stand, 'https://x.test').pathname; } catch { return false; }
  return list(actionPaths).some(p => {
    const action = String(p);
    // Exact, or the action path with one more segment that came from a parameter (`/cart/remove/{sku}`): a template may
    // name the item in the path, and that still changes something on a plain GET.
    // A prefix with more path is not a match: `/cart/remove` never covers `/cart/remove-everything`, and a bare prefix is
    // not the action either. The one extension allowed is a single segment that came from a parameter, which the caller
    // distinguishes by passing the template (its `{param}` is stood in as `x`).
    if (action === path) return true;
    // A template whose last segment is a parameter sits one level below the action path: `/cart/remove/{sku}` is the
    // action `/cart/remove` with an item, so it still changes something on a plain GET.
    return fromTemplate && path.startsWith(`${action}/`) && !path.slice(action.length + 1).includes('/');
  });
}

/** A `go` template resolved with its parameters (spec §11.4). Each parameter sits in exactly one place, as one path
 * segment or one query value, so it cannot change where the address points. The result's host must be one of the
 * profile's domains, and a parameter in the host or with a path separator is refused before the step runs. */
export function resolveGo(template, params = {}, {domains = []} = {}) {
  const problems = [];
  const source = String(template ?? '');
  if (!/^https:\/\//i.test(source)) problems.push('A skill address must be https.');
  // A parameter in the host would move the whole address, so no `{` may sit before the first path separator.
  const authority = source.replace(/^https?:\/\//i, '').split('/')[0];
  if (authority.includes('{')) problems.push('A parameter cannot be part of the host.');
  let out = source;
  for (const [, name] of source.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    const value = params?.[name];
    if (value === undefined || value === null || String(value) === '') { problems.push(`The parameter "${name}" is missing.`); continue; }
    const raw = String(value);
    // A path or query value that carries a separator could point somewhere else, so it is refused, not encoded.
    // A value that is only dots (`.` or `..`, spelt plainly or escaped) is a path step, not a name: the address would
    // lose or climb a segment and land on a path the template never named.
    const dotsOnly = /^(?:\.|%2e)+$/i.test(raw);
    if (!SEGMENT.test(raw) || dotsOnly || raw.includes('..') || raw.includes('?') || raw.includes('#') || raw.includes('/')) { problems.push(`The parameter "${name}" is refused: it would change where the step goes.`); continue; }
    out = out.replaceAll(`{${name}}`, encodeURIComponent(raw));
  }
  if (problems.length) return {ok: false, problems};
  let url;
  try { url = new URL(out); } catch { return {ok: false, problems: ['That is not an address.']}; }
  if (!/^https?:$/.test(url.protocol)) return {ok: false, problems: ['A skill address must be http(s).']};
  // The template's fixed path is kept (spec §11.4): the resolved address has exactly as many segments as the template.
  const segments = text => text.split('/').length;
  let fixed = null;
  try { fixed = new URL(source.replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/g, 'x')).pathname; } catch { /* checked above */ }
  if (fixed !== null && segments(url.pathname) !== segments(fixed)) return {ok: false, problems: ['A parameter is refused: it would change where the step goes.']};
  const host = url.hostname.toLowerCase();
  const onService = list(domains).some(d => host === String(d).toLowerCase() || host.endsWith(`.${String(d).toLowerCase()}`));
  if (!onService) return {ok: false, problems: [SERVICE_REFUSALS.escape]};
  return {ok: true, url: url.href, problems: []};
}

/** One skill, cleaned and checked. A skill never arrives `trusted`: only the owner's tap makes it so, and every new
 * version asks again (spec §11.4). */
export function cleanSkill(raw, {profile = null} = {}) {
  const problems = [];
  const s = isObject(raw) ? raw : {};
  const skill = {
    service: text(s.service, 60).trim(),
    action: text(s.action, 60).trim(),
    version: Number.isInteger(s.version) && s.version > 0 ? s.version : 1,
    steps: list(s.steps).slice(0, 40).map(step => {
      const name = SKILL_STEPS.find(k => step && typeof step === 'object' && typeof step[k] === 'string');
      if (!name) { problems.push(SERVICE_REFUSALS.stepped); return null; }
      // `with` says which parameter a `type` step types: the field is named by meaning, the words typed come from
      // the item's own parameters, which the owner's approval covers (spec §8.2).
      return {[name]: text(step[name], 500), ...(typeof step.save === 'string' ? {save: text(step.save, 40)} : {}), ...(typeof step.with === 'string' ? {with: text(step.with, 40)} : {})};
    }).filter(Boolean),
    check: text(s.check, 300),
    // A model's block never says trusted.
    status: 'draft',
    ...(Number.isInteger(s.worked) ? {worked: s.worked} : {}),
    ...(Number.isInteger(s.failedInARow) ? {failedInARow: s.failedInARow} : {}),
  };
  if (!skill.service) problems.push('A skill needs the service it belongs to.');
  if (!ACTIONS.includes(skill.action)) problems.push(SERVICE_REFUSALS.action);
  if (!skill.steps.length) problems.push('A skill needs at least one step.');
  // Every `go` is resolved now, so a step that would leave the service never reaches a run.
  for (const step of skill.steps) {
    if (typeof step.go !== 'string') continue;
    const resolved = resolveGo(step.go, {}, {domains: profile?.domains || []});
    // With no parameters it resolves as it stands; with parameters, only the addresses it could become matter.
    if (!resolved.ok && !step.go.includes('{')) problems.push(SERVICE_REFUSALS.escape);
  }
  const extra = skillProblems(raw, {profile});
  return {ok: problems.length === 0, problems: [...new Set([...problems, ...extra.filter(p => p === 'trusted-read' ? false : false)])], skill};
}

/** Problems a skill has beyond its shape, as short tags a caller can act on: `trusted-read` when a `go` changes something
 * on a plain GET, so it can never be trusted as a read (spec §11.4). */
export function skillProblems(raw, {profile = null} = {}) {
  const out = [];
  for (const step of list(raw?.steps)) {
    if (typeof step?.go !== 'string') continue;
    // A fixed query string can act on a plain GET (`/cart/remove?sku=A1`), and so can a path the profile lists as acting.
    const hasFixedQuery = /\?/.test(step.go) && !/\{[A-Za-z_][A-Za-z0-9_]*\}/.test(step.go.split('?')[1] || '');
    // The path with each `{param}` stood in for, so `/cart/remove/{sku}` still matches `/cart/remove`.
    const plain = step.go.replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/g, 'x');
    const acts = actionPathMatches(plain, profile?.actionPaths || []) || actionPathMatches(step.go, profile?.actionPaths || []);
    if (hasFixedQuery || acts) out.push('trusted-read');
  }
  return out;
}

/** A skill as the UI reads it: each step in plain words, and each address it opens, so a card shows both. */
export function publicSkill(skill) {
  if (!skill) return null;
  return {
    ...skill,
    steps: list(skill.steps).map(step => {
      const [verb] = Object.keys(step);
      const words = {go: 'Opens', find: 'Finds', click: 'Clicks', type: 'Types into', read: 'Reads', save: 'Saves'}[verb] || verb;
      return {verb, words: `${words} ${String(step[verb] ?? '').slice(0, 200)}`};
    }),
    addresses: list(skill.steps).map(s => s.go).filter(Boolean),
  };
}

/** The skill one outbox item names. `id` is the skill's action, or `service:action` when two services use the same
 * word; `service` on the reference narrows it further. A skill replaced by a new version, or a service removed, is
 * simply not found — the caller refuses with the gone sentence, never an older row. */
export function findSkill(services, ref = {}) {
  const want = String(ref.id ?? '').trim();
  if (!want) return {profile: null, skill: null};
  for (const profile of list(services)) {
    if (ref.service && profile.service !== ref.service) continue;
    for (const skill of list(profile.skills)) {
      if (skill.action === want || `${profile.service}:${skill.action}` === want) return {profile, skill};
    }
  }
  return {profile: null, skill: null};
}

/** Each `{name}` in a step's words stands for one parameter (spec §11.4). A parameter that is not there is a problem,
 * never a placeholder sent on as a word. */
function inlineParams(text, params, problems) {
  return String(text ?? '').replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (all, name) => {
    const value = isObject(params) ? params[name] : undefined;
    if (value === undefined || value === null || String(value) === '') { problems.push(`The parameter "${name}" is missing.`); return all; }
    return String(value);
  });
}

/** The steps one run may carry, the same bound the device keeps. */
const SKILL_RUN_MAX = 25;

/** A trusted skill and its parameters, as the browser plan one outbox item runs (spec §8.2, §11.4).
 * The first `go` is the page opened; the steps after it run in order. Each `go` resolves through `resolveGo`, so a
 * parameter can never move an address off the profile's domains. `check` is the skill's own sentence, parameters
 * inlined: the device reads the page before the steps (a page that no longer fits is a broken skill — nothing acts
 * on it) and again after them (that is the evidence the item went out — without it the item is never `sent`).
 * Returns `{ok, problems, url, steps, check}`; a plan that is not ok sends nothing. */
export function planSkillRun(skill, profile, params = {}) {
  const problems = [];
  if (!isObject(skill)) return {ok: false, problems: ['There is no skill to run.'], url: null, steps: [], check: null};
  if (skill.status !== 'trusted') problems.push('A skill runs from the outbox only after you have trusted it.');
  if (!isObject(profile)) problems.push('That skill\'s service has no profile here, so its steps cannot be checked.');
  const steps = [];
  for (const step of list(skill.steps)) {
    if (typeof step.go === 'string') {
      const resolved = resolveGo(step.go, params, {domains: list(profile?.domains)});
      if (!resolved.ok) { problems.push(...resolved.problems); continue; }
      steps.push({op: 'navigate', url: resolved.url});
    } else if (typeof step.find === 'string' || typeof step.read === 'string') {
      steps.push({op: 'find', by: text(inlineParams(step.find ?? step.read, params, problems), 200), ...(typeof step.save === 'string' && step.save.trim() ? {save: text(step.save, 40)} : {})});
    } else if (typeof step.click === 'string') {
      steps.push({op: 'click', by: text(inlineParams(step.click, params, problems), 200)});
    } else if (typeof step.type === 'string') {
      const key = typeof step.with === 'string' ? step.with.trim() : '';
      const value = key && isObject(params) ? params[key] : undefined;
      if (!key) problems.push('A type step must name the parameter it types (`with`), so what goes out is what you approved.');
      else if (value === undefined || value === null || String(value) === '') problems.push(`The parameter "${key}" is missing, so the field would be typed empty.`);
      steps.push({op: 'type', by: text(inlineParams(step.type, params, problems), 200), text: text(value, 2000)});
    } else if (typeof step.save === 'string' && step.save.trim()) {
      steps.push({op: 'save', save: text(inlineParams(step.save, params, problems), 40)});
    } else problems.push(SERVICE_REFUSALS.stepped);
  }
  if (!steps.length) problems.push('The skill has no steps that can run.');
  else if (steps[0].op !== 'navigate') problems.push('A skill starts by opening a page, so its first step must be a `go`.');
  else if (steps.length < 2) problems.push('A skill that only opens a page is not an outbox action: the bot can read that in chat.');
  if (steps.length > SKILL_RUN_MAX) problems.push(`A skill runs at most ${SKILL_RUN_MAX} steps.`);
  const check = typeof skill.check === 'string' && skill.check.trim() ? text(inlineParams(skill.check, params, problems), 300) : null;
  if (!check) problems.push('The skill has no check, so its going-out could never be proved, and nothing is sent.');
  if (problems.length) return {ok: false, problems: [...new Set(problems)], url: null, steps: [], check: null};
  return {ok: true, problems: [], url: steps[0].url, steps: steps.slice(1), check};
}
