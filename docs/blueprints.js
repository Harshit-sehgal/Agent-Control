/** Blueprints: one versioned document per goal, and the pure rules that check it, diff it and sort each change.
 *
 * Browser-safe, so the Pages demo runs the same rules (spec §13.2). `src/routes-goals.js` owns the apply route and the
 * versions; this module is the contract both share.
 *
 * Two rules decide what a blueprint may be:
 * - **A blueprint never carries a grant, an account id or a secret.** Account and connection choices are names the owner
 *   applies through the card; a model's block cannot widen what a bot may do.
 * - **Only the owner's Apply changes the team.** In Phase 7 every change is a card; the sorting below only classifies.
 */
import {FIELD_TYPES, MAX_RECORDS_PER_GOAL} from './records-rules.js?v=19b9c7228d';
import {CEILING_BACKSTOP, MAX_GOAL_BOTS} from './goals.js?v=19b9c7228d';
import {itemActionProblem, parseDuration, laneGap, quietWindow} from './outbox.js?v=19b9c7228d';

/** The newest versions kept per goal, oldest dropped first (spec §9.4). */
export const MAX_VERSIONS = 50;
/** The most of each part one blueprint may carry, so a document cannot be made unmanageable. */
export const MAX_ROLES = 12, MAX_PLAYBOOKS = 20, MAX_LANES = 12, MAX_COLLECTIONS = 30;
/** The diff's kinds, in the order a card groups them. */
export const CHANGE_KINDS = ['added', 'removed', 'changed'];
/** A change's sort. Only Phase 9 acts on `free`; Phase 7 shows every change as a card. */
export const SORTS = ['free', 'power', 'never'];

/** Fields a role may carry. Anything else is dropped, and a field a model may never set is a refusal. */
const ROLE_FIELDS = ['key', 'job', 'model', 'reportsTo', 'browserAccount', 'connections', 'lanes'];
/** Never allowed anywhere in a document: a grant, a guard, a secret, or the permission registry. */
const FORBIDDEN_KEYS = ['grants', 'permissions', 'guards', 'secrets', 'apiKey', 'token', 'password', 'contract', 'rules'];
const MODEL_TIERS = ['cheap', 'standard', 'strong', ''];

const isObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const list = v => (Array.isArray(v) ? v : []);

/** An empty blueprint, so a caller always has the five parts. */
export function emptyBlueprint() {
  return {goal: {}, roles: [], playbooks: [], lanes: [], collections: []};
}

/** A duration and a lane gap are read where a lane is read (`shared/outbox.js`); they are re-exported here for the
 * callers that already import blueprints. */
export {parseDuration, laneGap};

/** Every problem with a blueprint: its shape, its references, its numbers against the ceilings, and the things it may
 * never carry. Returns `{ok, problems}`; `problems` is a list of plain sentences a card or a chat line can show. */
export function validateBlueprint(blueprint, {goal = null, ceilings = null, connectors = null, accounts = null} = {}) {
  const problems = [];
  const add = message => problems.push(message);
  if (!isObject(blueprint)) return {ok: false, problems: ['A blueprint must be an object.']};
  // The forbidden keys, at any depth: a grant, a permission, a guard or a secret is never a blueprint's business.
  const walk = (value, path) => {
    if (Array.isArray(value)) return value.forEach((v, i) => walk(v, `${path}[${i}]`));
    if (!isObject(value)) return;
    for (const [key, inner] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.includes(key)) add(`A blueprint may not carry \`${path ? `${path}.` : ''}${key}\`: only the owner widens what a bot may do.`);
      walk(inner, path ? `${path}.${key}` : key);
    }
  };
  walk(blueprint, '');

  // Each part must be a list when it is there. `list()` reads a missing part as empty, but a part of the wrong shape (a
  // string, an object) would be silently dropped by every later step, so it is refused here instead (found by the hostile-body
  // walk: `{roles: "nope"}` was applied as an empty team).
  for (const part of ['roles', 'playbooks', 'lanes', 'collections']) {
    if (blueprint[part] !== undefined && !Array.isArray(blueprint[part])) add(`A blueprint's ${part} must be a list.`);
  }
  const roles = list(blueprint.roles), playbooks = list(blueprint.playbooks), lanes = list(blueprint.lanes), collections = list(blueprint.collections);
  if (roles.length > MAX_ROLES) add(`A blueprint may name at most ${MAX_ROLES} roles.`);
  if (playbooks.length > MAX_PLAYBOOKS) add(`A blueprint may name at most ${MAX_PLAYBOOKS} playbooks.`);
  if (lanes.length > MAX_LANES) add(`A blueprint may name at most ${MAX_LANES} lanes.`);
  if (collections.length > MAX_COLLECTIONS) add(`A blueprint may name at most ${MAX_COLLECTIONS} collections.`);
  if (ceilings && Number.isFinite(ceilings.bots) && roles.length > ceilings.bots) add(`This goal's ceilings allow ${ceilings.bots} bots, and the blueprint names ${roles.length}.`);

  // Roles: a key, a job, and a manager that exists.
  const keys = new Set();
  for (const role of roles) {
    if (!isObject(role) || !role.key) { add('Every role needs a key.'); continue; }
    if (keys.has(role.key)) add(`Two roles share the key \`${role.key}\`.`);
    keys.add(role.key);
    if (!role.job || !String(role.job).trim()) add(`The role \`${role.key}\` needs a job.`);
    if (role.model !== undefined && !MODEL_TIERS.includes(String(role.model))) add(`The role \`${role.key}\` names a model tier that does not exist ("${role.model}").`);
    // The goal's `modelTiers` ceiling, when the owner set one, is the tiers its roles may use (an empty list allows any).
    else if (role.model && Array.isArray(ceilings?.modelTiers) && ceilings.modelTiers.length && !ceilings.modelTiers.includes(String(role.model))) add(`The role \`${role.key}\` uses the ${role.model} model tier, and this goal's "Model tiers" ceiling allows only ${ceilings.modelTiers.join(', ')}. Change the ceiling on the goal's page to allow it.`);
    for (const field of Object.keys(role)) if (!ROLE_FIELDS.includes(field)) add(`The role \`${role.key}\` carries \`${field}\`, which a blueprint may not set.`);
    if (role.browserAccount !== undefined && role.browserAccount !== null) {
      if (!accounts || !accounts.some(a => a.id === role.browserAccount || a.name === role.browserAccount)) add(`The role \`${role.key}\` names a browser account that does not exist ("${role.browserAccount}").`);
    }
    for (const connection of list(role.connections)) {
      if (connectors && !connectors.some(c => c.id === connection || c.name === connection)) add(`The role \`${role.key}\` names a connection that does not exist ("${connection}").`);
    }
  }
  for (const role of roles) {
    if (role?.reportsTo && role.reportsTo !== 'owner' && !keys.has(role.reportsTo)) add(`The role \`${role.key}\` reports to \`${role.reportsTo}\`, which does not exist.`);
  }
  // No role may report to itself, and the chain may not loop.
  const byKey = new Map(roles.filter(r => r?.key).map(r => [r.key, r]));
  for (const role of roles) {
    if (!role?.reportsTo || role.reportsTo === 'owner') continue;
    const seen = new Set([role.key]);
    let at = role.reportsTo;
    while (at && at !== 'owner') {
      if (seen.has(at)) { add(`The roles \`${role.key}\` and \`${role.reportsTo}\` report to each other, so neither has a manager.`); break; }
      seen.add(at);
      at = byKey.get(at)?.reportsTo || null;
    }
  }
  // Playbooks: a key, a trigger, and steps whose role exists.
  for (const book of playbooks) {
    if (!isObject(book) || !book.key) { add('Every playbook needs a key.'); continue; }
    const on = book.on;
    if (!isObject(on) || !['daily', 'timer', 'watch', 'event'].some(k => on[k] !== undefined)) add(`The playbook \`${book.key}\` needs a trigger: daily, timer, watch or event.`);
    if (isObject(on) && on.daily !== undefined && !/^\d{1,2}:\d{2}$/.test(String(on.daily))) add(`The playbook \`${book.key}\` has a daily time that is not HH:MM.`);
    if (isObject(on) && on.timer !== undefined && parseDuration(on.timer) === null && !Number.isFinite(Date.parse(String(on.timer)))) add(`The playbook \`${book.key}\` has a timer that is neither a duration (such as 2h) nor a date.`);
    for (const step of list(book.steps)) {
      if (step?.role && !keys.has(step.role)) add(`The playbook \`${book.key}\` has a step for the role \`${step.role}\`, and no such role exists.`);
      if (!step?.role && !step?.record && !step?.read && !step?.call && !step?.outbox && !step?.timer && !step?.notify && !step?.think) {
        add(`The playbook \`${book.key}\` has a step that does nothing: name a role, record, read, call, outbox, timer, notify or think.`);
      }
      // A timer step releases an outbox item or starts a playbook; waking a role or a device task is not built, so it is
      // refused here rather than applied to fire and do nothing.
      if (isObject(step?.timer) && isObject(step.timer.then)) {
        const other = Object.keys(step.timer.then).filter(k => !['outbox', 'playbook'].includes(k));
        if (other.length) add(`The playbook \`${book.key}\` has a timer that would ${other[0] === 'wake' ? 'wake a role' : other[0] === 'device' ? 'run a device task' : `do \`${other[0]}\``}: a timer can release an outbox item or start a playbook ("${other[0]}" is not built yet).`);
      }
      // An outbox step drafts an item the owner will approve; an action that could never send must not apply.
      if (step?.outbox) {
        const problem = itemActionProblem(step.outbox.action);
        if (problem) add(`The playbook \`${book.key}\` drafts an item that could never send: ${problem}`);
      }
    }
    if (!list(book.steps).length) add(`The playbook \`${book.key}\` has no steps.`);
  }
  // Lanes: a key, a gap in order, a cap within its backstop.
  for (const lane of lanes) {
    if (!isObject(lane) || !lane.key) { add('Every lane needs a key.'); continue; }
    const {min, max} = laneGap(lane.gap);
    if (min === null || max === null) add(`The lane \`${lane.key}\` needs a gap of two durations, such as 5m and 15m.`);
    else if (min > max) add(`The lane \`${lane.key}\` has a gap whose minimum is longer than its maximum.`);
    if (lane.dailyCap !== undefined && (!Number.isInteger(lane.dailyCap) || lane.dailyCap < 0 || lane.dailyCap > CEILING_BACKSTOP.actionsPerLanePerDay)) add(`The lane \`${lane.key}\` has a daily cap that is not a whole number up to ${CEILING_BACKSTOP.actionsPerLanePerDay}.`);
    if (lane.startAfter !== undefined && !['approval', 'now'].includes(lane.startAfter)) add(`The lane \`${lane.key}\` starts after \`${lane.startAfter}\`, which is not approval or now.`);
    if (lane.quiet !== undefined && lane.quiet !== null && !quietWindow(lane.quiet)) add(`The lane \`${lane.key}\` has quiet hours that are not a window such as 19:00-08:30.`);
  }
  // Collections: a name, a key field, and declared field types.
  for (const collection of collections) {
    if (!isObject(collection) || !collection.name) { add('Every collection needs a name.'); continue; }
    if (collection.key && !isObject(collection.fields)) add(`The collection \`${collection.name}\` names a key but no fields.`);
    if (collection.key && isObject(collection.fields) && !Object.hasOwn(collection.fields, collection.key)) add(`The collection \`${collection.name}\` has a key \`${collection.key}\` that is not one of its fields.`);
    for (const [name, type] of Object.entries(isObject(collection.fields) ? collection.fields : {})) {
      const declared = typeof type === 'string' ? type : isObject(type) && Array.isArray(type.enum) ? 'enum' : null;
      if (!FIELD_TYPES.includes(declared)) add(`The collection \`${collection.name}\` has a field \`${name}\` of type \`${typeof type === 'string' ? type : 'unknown'}\`, which is not a field type.`);
    }
  }
  // The goal's own metrics: a name, and a whole target.
  for (const metric of list(blueprint.goal?.metrics)) {
    if (!metric?.name) add('Every metric needs a name.');
    if (metric?.target !== undefined && !Number.isInteger(metric.target)) add(`The metric \`${metric.name}\` has a target that is not a whole number.`);
  }
  return {ok: problems.length === 0, problems};
}

/** One change per role, playbook, lane, collection and metric that differs, with a dotted `path` and its kind. A whole
 * added or removed part is one change, not one per field: a card shows what changed, not every field of a new role. */
export function blueprintDiff(before, after) {
  const a = before || emptyBlueprint(), b = after || emptyBlueprint();
  const changes = [];
  const diffList = (name, keyed) => {
    const left = new Map(list(a[name]).map(item => [keyed(item), item]));
    const right = new Map(list(b[name]).map(item => [keyed(item), item]));
    for (const [key, item] of right) {
      if (!left.has(key)) changes.push({path: `${name}.${key}`, kind: 'added', after: item});
      else if (JSON.stringify(left.get(key)) !== JSON.stringify(item)) {
        // A part that changed is one change naming its fields, so a card can show only what moved.
        const fields = Object.keys({...left.get(key), ...item}).filter(f => JSON.stringify(left.get(key)[f]) !== JSON.stringify(item[f])).map(f => `${name}.${key}.${f}`);
        changes.push({path: `${name}.${key}`, kind: 'changed', before: left.get(key), after: item, fields});
      }
    }
    for (const [key, item] of left) if (!right.has(key)) changes.push({path: `${name}.${key}`, kind: 'removed', before: item});
  };
  diffList('roles', r => r?.key);
  diffList('playbooks', p => p?.key);
  diffList('lanes', l => l?.key);
  diffList('collections', c => c?.name);
  if (JSON.stringify(a.goal || {}) !== JSON.stringify(b.goal || {})) changes.push({path: 'goal', kind: 'changed', before: a.goal, after: b.goal});
  return changes;
}

/** Which sort a change is (spec §10.2's table). Written as an allow-list: anything the free list does not name is power,
 * and anything in the never list is never. */
export function sortChange(change) {
  const path = String(change?.path || '');
  // Never: the permission registry, a grant, a guard, a secret.
  if (/^(grants|permissions|guards|secrets|contract)/.test(path) || /\.permissions$/.test(path)) return 'never';
  // Free: a role's job text, a new collection or field, a wider lane gap, a retiring role.
  if (/^roles\.[^.]+\.job$/.test(path)) return 'free';
  // The diff names a changed role as one change listing its fields: a job edit is free only when the job is all it moved.
  if (/^roles\.[^.]+$/.test(path) && change.kind === 'changed' && (change.fields || []).length === 1 && change.fields[0] === `${path}.job`) return 'free';
  if (/^collections\.[^.]+$/.test(path) && (change.kind === 'added' || change.added === true)) return 'free';
  if (/^roles\.[^.]+$/.test(path) && (change.kind === 'removed' || change.removed === true)) return 'free';
  // A lane's gap, whether the change names the gap itself or the whole lane. Only a change that moves the gap and
  // nothing else: a wider gap riding with a raised cap or a new `startAfter` is a power change as a whole.
  if (/^lanes\.[^.]+\.gap$/.test(path) || (/^lanes\.[^.]+$/.test(path) && change.kind === 'changed' && (change.fields || []).length === 1 && change.fields[0] === `${path}.gap`)) {
    const before = laneGap(change.before?.gap ?? change.before).min, after = laneGap(change.after?.gap ?? change.after).min;
    if (Number.isFinite(before) && Number.isFinite(after)) {
      // A wider gap is free; a narrower one is below the owner's floor, so it is a card.
      if (after >= before) return 'free';
    }
  }
  // Anything else is power, so a change nobody classified needs the owner.
  return 'power';
}

/** A blueprint's whole diff, each change with its sort, in the order a card shows: never first, then power, then free. */
export function sortDiff(changes) {
  const rank = {never: 0, power: 1, free: 2};
  return (changes || []).map(c => ({...c, sort: sortChange(c)})).sort((x, y) => rank[x.sort] - rank[y.sort]);
}

/** The sentence each refusal uses, so a card and a chat line say the same words. */
export const BLUEPRINT_REFUSALS = {
  changed: 'This change differs from the card you were shown, so it needs a fresh card.',
  stale: 'This goal changed since the card was made, so it needs a fresh card.',
  denied: 'Only the owner can change a goal\'s team.',
  gone: 'That goal is gone.',
};

/** A hash over the live blueprint and the diff, so an Apply is bound to what the card showed (spec §10.2 step 5). */
export function blueprintHash(blueprint, diff) {
  const text = JSON.stringify({blueprint: blueprint || null, diff: (diff || []).map(c => ({path: c.path, kind: c.kind, after: c.after ?? null, before: c.before ?? null}))});
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 0x01000193); }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** The blueprint after a diff. Only the paths the diff names are written, so an Apply cannot carry anything the card did
 * not show. Returns a new document; the caller's is untouched. */
export function applyPlan(blueprint, diff) {
  const next = JSON.parse(JSON.stringify(blueprint || emptyBlueprint()));
  for (const change of diff || []) {
    const parts = String(change.path || '').split('.');
    const [part, key] = parts;
    if (part === 'goal') { next.goal = change.after || {}; continue; }
    if (!['roles', 'playbooks', 'lanes', 'collections'].includes(part) || !key) continue;
    next[part] ??= [];
    const at = next[part].findIndex(item => (item?.key ?? item?.name) === key);
    if (change.kind === 'added' || change.kind === 'changed') {
      if (at < 0) next[part].push(change.after);
      else next[part][at] = change.after;
    } else if (change.kind === 'removed' && at >= 0) next[part].splice(at, 1);
  }
  return next;
}

/** A `blueprint` block out of a reply, or null. The fence is the one grammar (`shared/reply-blocks.js`): a lead sends it,
 * and nothing inside it runs on its own. */
export function parseBlueprintBlock(text) {
  const raw = String(text ?? '');
  const m = /```blueprint\s*\n([\s\S]*?)```/i.exec(raw);
  if (!m) return null;
  try {
    const value = JSON.parse(m[1]);
    return isObject(value) ? value : null;
  } catch { return null; }
}

export {MAX_RECORDS_PER_GOAL, MAX_GOAL_BOTS};

/* ---------- roles become the group's bots (spec §10.1) ---------- */

/** What an Apply does to a group's bots, as plain operations a route can carry out in one store update. Roles become
 * bots: a role already in the group keeps its bot and takes its new job and manager; a new role adds a bot; a role the
 * blueprint dropped is retired. Nothing here carries a permission, an account id or a secret: the account and connection
 * choices arrive as names, and the route resolves them against what the owner has. */
export function botOps(blueprint, {group, roster = [], limits = {}, workspace = null} = {}) {
  const roles = list(blueprint?.roles);
  const existing = new Map((group?.bots || roster || []).map(b => [b.id, b]));
  const byName = new Map([...existing.values()].map(b => [String(b.name).toLowerCase(), b]));
  // Every bot outside this group, by id: a role's key becomes a new bot's id, and an id is one bot's for good — its
  // grants, its browser account and its goal are all looked up by it, so a second bot must never take it.
  const elsewhere = new Map((workspace?.groups || []).filter(g => g.id !== group?.id).flatMap(g => g.bots || []).map(b => [b.id, b]));
  const ops = [];
  const kept = new Set();
  const taken = [];
  for (const role of roles) {
    if (!existing.has(role.key) && !byName.has(String(role.name || role.key).toLowerCase()) && elsewhere.has(role.key)) {
      taken.push(`The role \`${role.key}\` has the id of ${elsewhere.get(role.key).name || 'a bot'} outside this goal. Give the role another key.`);
      continue;
    }
    // A role's bot is found by its key (the bot id) or by a name that matches its job's bot, so a rename does not make a
    // second bot. A role with neither is new.
    const bot = existing.get(role.key) || byName.get(String(role.name || role.key).toLowerCase()) || null;
    if (bot) { kept.add(bot.id); ops.push({op: 'update', botId: bot.id, role}); }
    else ops.push({op: 'create', role});
  }
  if (taken.length) return {ok: false, problems: taken, ops: []};
  for (const bot of existing.values()) if (!kept.has(bot.id)) ops.push({op: 'retire', botId: bot.id, name: bot.name});
  // A create past the goal's bot cap is refused rather than half-applied.
  const creating = ops.filter(o => o.op === 'create').length;
  if (Number.isFinite(limits.bots) && existing.size + creating > limits.bots) {
    return {ok: false, problems: [`This goal's ceilings allow ${limits.bots} bots, and the apply would make ${existing.size + creating}.`], ops: []};
  }
  return {ok: true, problems: [], ops};
}

/** A new goal's blueprint with every role key that is already a bot's id renamed (`lead` → `lead-2`), and the roles'
 * managers and the playbook steps that name it rewritten to match. Intake and the templates use fixed keys, so a second
 * goal from the same pattern would otherwise be refused by the id guard in `botOps`. Only for a goal with no team yet:
 * an existing goal's roles keep their keys, since a key is its bot's id. */
export function freeRoleKeys(blueprint, takenIds = []) {
  const owned = new Set([...takenIds].map(String));
  const taken = new Set(owned);
  const roles = list(blueprint?.roles);
  for (const role of roles) if (role?.key) taken.add(String(role.key));
  const renamed = new Map();
  for (const role of roles) {
    const key = role?.key && String(role.key);
    if (!key || !owned.has(key)) continue;
    let n = 2;
    while (taken.has(`${key}-${n}`)) n += 1;
    renamed.set(key, `${key}-${n}`);
    taken.add(`${key}-${n}`);
  }
  if (!renamed.size) return blueprint;
  const to = key => (renamed.has(key) ? renamed.get(key) : key);
  return {
    ...blueprint,
    roles: roles.map(r => (isObject(r) ? {...r, key: to(r.key), ...(r.reportsTo ? {reportsTo: to(r.reportsTo)} : {})} : r)),
    ...(Array.isArray(blueprint.playbooks) ? {playbooks: blueprint.playbooks.map(b => (isObject(b) && Array.isArray(b.steps) ? {...b, steps: b.steps.map(s => (isObject(s) && s.role ? {...s, role: to(s.role)} : s))} : b))} : {}),
  };
}

/** The bot record a role becomes: its name from its key, its job, and its manager's bot id when that role exists. The
 * permission, account and connection choices are the owner's, so this sets none of them (the route copies them from the
 * applied names). */
export function roleToBot(role, {idByKey = new Map(), groupId = null} = {}) {
  return {
    id: role.key,
    name: String(role.name || role.key).slice(0, 60),
    instructions: String(role.job || '').slice(0, 4000),
    settings: {
      ...(role.model ? {model: role.model} : {}),
      reportsTo: role.reportsTo && idByKey.has(role.reportsTo) ? idByKey.get(role.reportsTo) : null,
    },
    groupId,
  };
}

/** The parts of an applied blueprint the runtime reads, in the runtime's own shape (spec §8.3, §8.4): `goal.lanes` as
 * a map by key with `cap` and `gap: {minMs, maxMs}`, and `goal.playbooks` as the list `runPlaybookStep` walks. What
 * only the running goal knows is kept from `previous` (the live goal): a lane the owner paused stays paused, and a
 * playbook keeps its failure streak and its pause. Collections need no copy: `collectionShape` reads the blueprint. */
export function runtimeParts(blueprint, previous = null) {
  const oldLanes = previous?.lanes || {};
  const oldLane = key => (Array.isArray(oldLanes) ? oldLanes.find(l => (l.key || l.name) === key) : oldLanes[key]) || {};
  const lanes = {};
  for (const lane of list(blueprint?.lanes)) {
    if (!isObject(lane) || !lane.key) continue;
    const {min, max} = laneGap(lane.gap);
    lanes[lane.key] = {
      key: lane.key,
      ...(typeof lane.account === 'string' ? {account: lane.account} : {}),
      ...(typeof lane.channel === 'string' ? {channel: lane.channel} : {}),
      ...(Number.isFinite(min) && Number.isFinite(max) ? {gap: {minMs: min, maxMs: max}} : {}),
      ...(Number.isInteger(lane.dailyCap) ? {cap: lane.dailyCap} : Number.isInteger(lane.cap) ? {cap: lane.cap} : {}),
      startAfter: lane.startAfter === 'now' ? 'now' : 'approval',
      ...(quietWindow(lane.quiet) ? {quiet: quietWindow(lane.quiet)} : {}),
      ...(typeof lane.tz === 'string' && lane.tz ? {tz: lane.tz} : {}),
      ...(oldLane(lane.key).paused === true ? {paused: true} : {}),
    };
  }
  const oldBooks = new Map(list(previous?.playbooks).map(b => [b?.key || b?.name, b]));
  const playbooks = list(blueprint?.playbooks).filter(b => isObject(b) && b.key).map(b => {
    const old = oldBooks.get(b.key) || {};
    return {...JSON.parse(JSON.stringify(b)), ...(old.failStreak ? {failStreak: old.failStreak} : {}), ...(old.paused ? {paused: true, pausedReason: old.pausedReason || ''} : {})};
  });
  return {lanes, playbooks};
}

/** The card a lead's blueprint change shows: only the diff, each change in plain words with its sort, and Apply, Edit or
 * Decline. It is a card in the goal's group chat, built on the card markup, not on `askCard` (one ask cannot carry a list
 * of changes). Pure, so the server and the demo build the same one. */
export function blueprintCard(check, {goalId = null, diff = null} = {}) {
  const changes = (check?.changes || diff || []);
  if (!changes.length) return null;
  const words = c => (c.kind === 'added' ? 'Add' : c.kind === 'removed' ? 'Remove' : 'Change');
  const label = c => {
    const [part, key] = String(c.path).split('.');
    const what = {roles: 'a bot', playbooks: 'a playbook', lanes: 'a lane', collections: 'a collection', goal: 'the goal'}[part] || part;
    // Which fields moved, by their own name: `roles.scout.job` is a change to `job`, not a dotted path the owner must parse.
    const fields = (c.fields || []).map(f => String(f).split('.').at(-1)).filter(Boolean);
    const tail = fields.length ? `: ${fields.join(', ')}` : '';
    return `${words(c)} ${key ? `${what} "${key}"` : what}${tail}`;
  };
  const risky = changes.filter(c => c.sort !== 'free');
  return {
    kind: 'blueprint-diff',
    goalId,
    hash: check?.hash || null,
    title: `${changes.length} change${changes.length === 1 ? '' : 's'} to the team`,
    // A card shows what changed in words and which fields moved. It never carries a part's contents: a permission or a
    // connection hidden in a block must not ride onto the card (the apply route refuses it separately).
    items: changes.map(c => ({path: c.path, kind: c.kind, sort: c.sort, label: label(c), fields: c.fields || []})),
    powers: risky.length,
    note: check?.note || 'This checks the document and its references. It is not a full rehearsal.',
    answers: ['apply', 'edit', 'decline'],
    warning: risky.length ? `${risky.length} of these change what the team may do, so applying them is your decision.` : '',
  };
}

/* ---------- a lead's block becomes a card (spec §10.2 step 2, §13.1) ---------- */

/** The change card a lead's reply proposes, or null when it carries no block or changes nothing. `goal` is the live goal
 * record; the card shows only the diff, never the document, and carries the hash the Apply is bound to. */
export function blueprintCardOf(reply, goal) {
  const next = parseBlueprintBlock(reply);
  // A block that is not a document with the blueprint's parts is not a change: `{"roles":"not a list"}` makes no card.
  if (!next || !goal || !['roles', 'playbooks', 'lanes', 'collections'].some(k => Array.isArray(next[k]))) return null;
  const changes = sortDiff(blueprintDiff(goal.blueprint || emptyBlueprint(), next));
  if (!changes.length) return null;
  const card = blueprintCard({changes, hash: blueprintHash(goal.blueprint || emptyBlueprint(), changes), note: 'This checks the document and its references. It is not a full rehearsal: the steps themselves run when the team works.'}, {goalId: goal.id});
  // The Apply sends the document it applies, and the hash proves it is the one the card showed. The card's *display*
  // still shows only labels: `items` never carries a part's contents.
  return card ? {...card, blueprint: next} : null;
}

/** The line the group chat keeps for a lead's proposal: a `blueprint` line whose card the feed renders, or null. */
export function blueprintLine(reply, goal, {botName = 'A bot', makeId = () => crypto.randomUUID(), now = new Date().toISOString()} = {}) {
  const card = blueprintCardOf(reply, goal);
  if (!card) return null;
  return {id: makeId(), role: 'system', kind: 'blueprint', at: now, text: `${botName} proposed ${card.title}.`, card};
}

/** The reply without its `blueprint` block, so the owner reads the lead's sentence and not a page of JSON. A block that
 * does not parse is left as it came: it is the owner's to see, not the app's to hide. */
export function stripBlueprintBlock(reply) {
  const text = String(reply ?? '');
  const m = /```blueprint\s*\n([\s\S]*?)```/i.exec(text);
  if (!m) return text;
  try { if (!isObject(JSON.parse(m[1]))) return text; } catch { return text; }
  return (text.slice(0, m.index) + text.slice(m.index + m[0].length)).replace(/\n{3,}/g, '\n\n').trim();
}
