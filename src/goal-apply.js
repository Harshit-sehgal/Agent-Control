/** Applying a blueprint to a goal: the one path the owner's Apply, a free change and a free change's Undo share.
 *
 * Spec §10.2 steps 5 and 6. A blueprint becomes the group's bots (a role's job and manager, a new bot, a retired one),
 * the lanes and playbooks the runtime reads, the playbooks' schedules and the stand-up's, and a kept version of what it
 * replaced. All of it lands inside the caller's one store update, so a part never applies without the rest.
 *
 * A free change (spec §10.2's second step) is applied here too, one change at a time: only from the stand-up's own run,
 * only while that run read nothing from outside, at most 5 a day per goal, each recorded with its Undo. Everything else
 * a reply proposes stays on the card for the owner.
 */
import {emptyBlueprint, validateBlueprint, blueprintDiff, sortDiff, botOps, roleToBot, runtimeParts, applyPlan} from '../shared/blueprints.js';
import {ceilingsOf, MAX_VERSIONS} from '../shared/goals.js';
import {enqueueTask} from '../shared/tasks.js';
import {logActivity} from '../shared/activity-log.js';
import {freeChangeAllowed, recordFreeChange, undoFreeChange} from '../shared/free-changes.js';
import {schedulePlaybooks} from './timers.js';
import {standupSchedule} from './standup.js';
import {keepVersion} from './goal-versions.js';

const refuse = (message, status = 409) => { throw Object.assign(new Error(message), {status}); };
const PARTS = ['roles', 'playbooks', 'lanes', 'collections'];

/** A blueprint checked against the workspace as it is now: the document, its references and the bot operations it
 * means. Returns `{ok, problems, ops}`. */
export function checkBlueprint(s, goal, next) {
  const ceilings = ceilingsOf(goal);
  const checked = validateBlueprint(next, {goal, ceilings, accounts: s.browserAccounts || [], connectors: s.connectors || []});
  if (!checked.ok) return {ok: false, problems: checked.problems, ops: []};
  const group = (s.groups || []).find(g => g.id === goal.groupId);
  const ops = botOps(next, {group, limits: ceilings, workspace: s});
  return {ok: ops.ok, problems: ops.problems || [], ops: ops.ops || []};
}

/** The browser account and connections a role names, as the bot settings the owner's Edit page writes: ids of things that
 * exist now (a blueprint may name them by id or by name). `previous` is the role as the live blueprint had it: a field the
 * blueprint did not move is left alone, so an account the owner chose on the Edit page since is never put back by an
 * unrelated job edit. Fails with the Edit page's own sentence for one that does not exist. */
function roleAccess(s, role, previous = null) {
  const out = {};
  const moved = field => role[field] !== undefined && JSON.stringify(role[field]) !== JSON.stringify(previous?.[field]);
  if (moved('browserAccount')) {
    if (role.browserAccount === null || role.browserAccount === '') out.browserAccount = null;
    else {
      const account = (s.browserAccounts || []).find(a => a.id === role.browserAccount || a.name === role.browserAccount);
      if (!account) refuse("That browser account does not exist. Choose one in Settings → Local agents, or use the computer's own browser.", 400);
      out.browserAccount = account.id;
    }
  }
  if (moved('connections')) {
    if (role.connections === null) out.connections = null;
    else {
      const ids = [];
      for (const named of Array.isArray(role.connections) ? role.connections : []) {
        const connector = (s.connectors || []).find(c => c.id === named || c.name === named);
        if (!connector) refuse(`That connection does not exist: ${named}. Choose one in Settings → Connectors.`, 400);
        ids.push(connector.id);
      }
      out.connections = [...new Set(ids)].slice(0, 20);
    }
  }
  return out;
}

/** Apply `next` to the goal inside the caller's store update. `ops` is the checked bot operations (computed here when not
 * given). Mutates `s`; returns `{applied, version}`. Logging is the caller's: an Apply and a free change say different
 * things. */
export function applyBlueprintIn(s, store, goalId, next, {ops = null} = {}) {
  const live = (s.goals || []).find(g => g.id === goalId);
  if (!live) refuse('That goal is gone.', 404);
  if (!ops) {
    const checked = checkBlueprint(s, live, next);
    if (!checked.ok) refuse(checked.problems[0] || 'That blueprint is not valid.');
    ops = checked.ops;
  }
  // Each role's account and connections are resolved before anything is written, so a missing one leaves the team and
  // the versions table untouched.
  const before = new Map((live.blueprint?.roles || []).map(r => [r?.key, r]));
  const access = new Map(ops.filter(op => op.op !== 'retire').map(op => [op.role.key, roleAccess(s, op.role, op.op === 'create' ? null : before.get(op.role.key))]));
  // Then the version: the previous document goes to its own table (outside the state document), so it is written before
  // `s` is touched, and a failure there leaves `s` as it was. This record keeps only the number and when.
  const nextVersion = (live.blueprintVersion || 0) + 1;
  keepVersion(store, live.id, {version: nextVersion, blueprint: live.blueprint || emptyBlueprint()});
  const liveGroup = s.groups.find(g => g.id === live.groupId);
  const idByKey = new Map();
  const applied = [];
  for (const op of ops) {
    if (op.op === 'update') {
      const bot = liveGroup.bots.find(b => b.id === op.botId);
      if (bot) {
        bot.instructions = String(op.role.job).slice(0, 4000);
        const given = access.get(op.role.key);
        if (Object.keys(given).length) bot.settings = {...(bot.settings || {}), ...given};
        idByKey.set(op.role.key, bot.id);
        applied.push({op: 'update', botId: bot.id});
      }
    } else if (op.op === 'create') {
      // Checked again inside the update: a bot made elsewhere since the check must not share the new id.
      if (s.groups.some(g => (g.bots || []).some(b => b.id === op.role.key))) refuse(`The role \`${op.role.key}\` has the id of a bot that already exists. Give the role another key.`);
      const made = roleToBot(op.role, {idByKey, groupId: liveGroup.id});
      // A role's own words, manager, browser account and connections (checked to exist, as the Edit page checks them): no
      // permission comes from a blueprint.
      liveGroup.bots.push({id: made.id, name: made.name, instructions: made.instructions, type: 'custom', settings: {...made.settings, ...access.get(op.role.key)}});
      idByKey.set(op.role.key, made.id);
      applied.push({op: 'create', botId: made.id});
    } else if (op.op === 'retire') {
      const at = liveGroup.bots.findIndex(b => b.id === op.botId);
      if (at >= 0) { liveGroup.bots.splice(at, 1); applied.push({op: 'retire', botId: op.botId}); }
    }
  }
  // A create whose manager had not been made yet is fixed in a second pass, so a chain reports correctly. A role is found
  // by the bot it became (`idByKey`), not by a bot whose id happens to be its key: a bot matched by its name keeps its own
  // id and still gets its manager.
  for (const role of next.roles || []) {
    const bot = liveGroup.bots.find(b => b.id === idByKey.get(role.key));
    if (bot && role.reportsTo) bot.settings = {...(bot.settings || {}), reportsTo: idByKey.get(role.reportsTo) || null};
  }
  // The parts the runtime reads, in its own shape: the lanes `laneSettings` paces and the playbooks a step walks.
  const parts = runtimeParts(next, live);
  live.lanes = parts.lanes;
  live.playbooks = parts.playbooks;
  // Each playbook with a daily trigger gets its schedule; one the blueprint dropped stops.
  schedulePlaybooks(s, live);
  // The stand-up's daily schedule, if the goal has none yet (one the owner turned off is not brought back).
  if (!(s.tasks || []).some(t => t.idempotencyKey === `standup:${live.id}`)) enqueueTask(s, standupSchedule(live, {state: s}));
  live.versions = [...(live.versions || []), {version: nextVersion, at: new Date().toISOString()}].slice(-MAX_VERSIONS);
  live.blueprint = next;
  live.blueprintVersion = nextVersion;
  live.updatedAt = new Date().toISOString();
  return {applied, version: live.blueprintVersion};
}

/** Does a free change touch only what it names? A retire is free for its own role's bot; any other bot made or retired
 * on the way (a bot the owner moved in that the blueprint never named, say) makes it the owner's card. */
function opsStayInside(change, ops) {
  const key = String(change.path).split('.')[1];
  return ops.every(op => op.op === 'update' || (op.op === 'retire' && change.kind === 'removed' && op.botId === key));
}

/** The free changes a reply's blueprint carries, applied by themselves (spec §10.2's second step). Call it only for a
 * run in the goal's stand-up chat; `marked` is whether that run read anything from outside. Each free change that the
 * gate allows is applied alone, checked against the live workspace, recorded with its Undo and logged; the rest stay
 * for the card. Mutates `s`; returns the recorded entries. */
export function applyFreeChanges(s, store, goalId, next, {marked = false, by = 'The stand-up', now = Date.now()} = {}) {
  const goal = (s.goals || []).find(g => g.id === goalId);
  if (!goal || !next || typeof next !== 'object' || !PARTS.some(k => Array.isArray(next[k]))) return [];
  // The gate reads the run's marks; this run is the stand-up's own, and `marked` carries whatever it read.
  const run = {standupGoal: goalId, outsideRead: marked === true};
  const made = [];
  for (const change of sortDiff(blueprintDiff(goal.blueprint || emptyBlueprint(), next)).filter(c => c.sort === 'free')) {
    // The count is read again for each change, so one reply cannot carry the day past its limit.
    if (!freeChangeAllowed({goal, sort: change.sort, run}, {now}).ok) break;
    const candidate = applyPlan(goal.blueprint || emptyBlueprint(), [change]);
    const checked = checkBlueprint(s, goal, candidate);
    if (!checked.ok || !opsStayInside(change, checked.ops)) continue;
    applyBlueprintIn(s, store, goalId, candidate, {ops: checked.ops});
    const fields = (change.fields || []).map(f => String(f).split('.').at(-1)).join(', ');
    const entry = recordFreeChange(goal, {path: change.path, kind: change.kind, before: change.before ?? null, after: change.after ?? null, reason: `${by} ${change.kind === 'removed' ? 'retired' : change.kind === 'added' ? 'added' : 'changed'} ${change.path}${fields ? ` (${fields})` : ''} in the stand-up`}, {now});
    logActivity(s, {kind: 'goal', text: `The stand-up changed ${change.path} by itself: ${goal.title}`});
    made.push(entry);
  }
  return made;
}

/** Undo one free change inside the caller's store update: the blueprint and the bots go back to what the change found.
 * Refused (with the reason `undoFreeChange` gives) when the part has moved since, so an Apply the owner made later is
 * never reverted. Returns `{ok, reason?, change?}`. */
export function undoFreeChangeIn(s, store, goalId, id, {now = Date.now()} = {}) {
  const live = (s.goals || []).find(g => g.id === goalId);
  if (!live) return {ok: false, reason: 'gone'};
  const out = undoFreeChange(live, id, {now});
  if (!out.ok || !out.blueprint) return out;
  const checked = checkBlueprint(s, live, out.blueprint);
  if (!checked.ok) refuse(`That change cannot be put back: ${checked.problems[0] || 'the team has moved on'}`);
  applyBlueprintIn(s, store, goalId, out.blueprint, {ops: checked.ops});
  logActivity(s, {kind: 'goal', text: `A free change was undone: ${out.change.path} (${live.title})`});
  return {ok: true, change: out.change};
}
