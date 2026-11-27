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
    if (!SEGMENT.test(raw) || raw.includes('..') || raw.includes('?') || raw.includes('#') || raw.includes('/')) { problems.push(`The parameter "${name}" is refused: it would change where the step goes.`); continue; }
    out = out.replaceAll(`{${name}}`, encodeURIComponent(raw));
  }
  if (problems.length) return {ok: false, problems};
  let url;
  try { url = new URL(out); } catch { return {ok: false, problems: ['That is not an address.']}; }
  if (!/^https?:$/.test(url.protocol)) return {ok: false, problems: ['A skill address must be http(s).']};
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
      return {[name]: text(step[name], 500), ...(typeof step.save === 'string' ? {save: text(step.save, 40)} : {})};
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
