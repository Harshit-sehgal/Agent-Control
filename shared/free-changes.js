/** Free changes: a change that grants nothing new, applied by the stand-up itself.
 *
 * Spec §10.2's second step. Four rules decide it, and the order matters:
 *
 * 1. **Only a free change passes** — the sorting in `shared/blueprints.js` is an allow-list, so a change nobody classified
 *    is a card.
 * 2. **Only from the stand-up's own run.** Marks follow a run and its chat, so a change made in the group chat, where the
 *    scouts' replies sit, is a card however free its kind.
 * 3. **A marked run's change is a card.** A run that read a page, a connector or an event body, or was handed outside
 *    memory, cannot rewrite a role's job by itself.
 * 4. **At most 5 a day, each with one-tap Undo**, and a change the owner applied is never undone by itself.
 */

import {applyPlan, emptyBlueprint, CHANGE_KINDS} from './blueprints.js';

/** The most free changes one goal may make in a day. */
export const FREE_LIMIT = 5;
/** The marks that make a run's change a card: any of the existing taint flags. */
export const MARKS = ['outsideInput', 'tainted', 'outsideRead', 'outsideMemory', 'outsideRecord', 'readOldChat'];

/** The sentence each refusal uses, so a card and a chat line say the same words. */
export const FREE_REFUSALS = {
  notstandup: 'This applies only from the stand-up\'s own run, so it is yours to apply.',
  'not-standup': 'This applies only from the stand-up\'s own run, so it is yours to apply.',
  marked: 'The run that made this change read outside text, so it is yours to apply.',
  limit: `A goal may make at most ${FREE_LIMIT} free changes a day, so this one is yours to apply.`,
  'owner-later': 'You applied a change to this afterwards, so it is not undone by itself.',
  applied: 'That free change was already undone.',
  gone: 'That free change is no longer kept.',
};

const day = now => new Date(now).toISOString().slice(0, 10);

/** Whether a change may apply by itself. Returns `{ok, reason}`; a refusal says which rule held it, in plain words. */
export function freeChangeAllowed({goal, sort, run = {}} = {}, {now = Date.now()} = {}) {
  if (sort !== 'free') return {ok: false, reason: sort === 'never' ? 'never' : 'power'};
  // The stand-up's own run is the only one whose chat carries no scouts' marks.
  const standup = run?.standupGoal && goal?.id && run.standupGoal === goal.id;
  if (!standup) return {ok: false, reason: 'not-standup'};
  if (MARKS.some(mark => run[mark] === true)) return {ok: false, reason: 'marked'};
  if (freeCountToday(goal, {now}) >= FREE_LIMIT) return {ok: false, reason: 'limit'};
  return {ok: true, reason: null};
}

/** How many free changes this goal has made on `now`'s day. */
export function freeCountToday(goal, {now = Date.now()} = {}) {
  const today = day(now);
  return Object.entries(goal?.freeChanges || {}).filter(([key, entry]) => key.startsWith(today) && !entry?.undoneAt).length;
}

/** Record one free change: its path, what it was before and after, and why. It is shown in the next stand-up and can be
 * undone once. Returns the entry. */
export function recordFreeChange(goal, {path, kind = null, before = null, after = null, reason = ''} = {}, {now = Date.now(), makeId = null} = {}) {
  goal.freeChanges ??= {};
  const at = new Date(now).toISOString();
  const id = makeId || `${day(now)}-${Object.keys(goal.freeChanges).length + 1}`;
  // `change` is the diff's own kind (added, removed, changed), so Undo knows which way back is.
  const entry = {id, kind: 'free', ...(CHANGE_KINDS.includes(kind) ? {change: kind} : {}), path, before, after, reason: String(reason || '').slice(0, 300), at, byOwner: false};
  goal.freeChanges[path.startsWith(day(now)) ? id : `${day(now)}:${id}`] = entry;
  // The month is bounded like the rest of a goal's record.
  const keys = Object.keys(goal.freeChanges).sort();
  for (const old of keys.slice(0, Math.max(0, keys.length - 400))) delete goal.freeChanges[old];
  return entry;
}

/** The part of a blueprint a change path names (`roles.scout`, `collections.leads`, `goal`), or null when it is not there. */
function partAt(blueprint, path) {
  const [part, key] = String(path || '').split('.');
  if (part === 'goal') return blueprint?.goal ?? null;
  return (Array.isArray(blueprint?.[part]) ? blueprint[part] : []).find(item => (item?.key ?? item?.name) === key) ?? null;
}

/** Undo one free change. It returns the change to apply backwards and, for a change recorded with its kind, the blueprint
 * with it put back (`blueprint`), which the caller applies. It refuses when the owner has applied something over the same
 * part since, because "a change you applied is never undone by itself" (spec §10.2 step 6): the part must still be what the
 * free change left. */
export function undoFreeChange(goal, id, {now = Date.now()} = {}) {
  const entry = Object.values(goal?.freeChanges || {}).find(e => e.id === id) || null;
  if (!entry) return {ok: false, reason: 'gone'};
  if (entry.undoneAt) return {ok: false, reason: 'applied'};
  // A later owner-applied change to the same path wins: reverting it would undo the owner's own decision.
  const later = (goal?.appliedChanges || []).some(c => c.path === entry.path && c.byOwner === true && Date.parse(c.at) > Date.parse(entry.at));
  if (later) return {ok: false, reason: 'owner-later'};
  if (CHANGE_KINDS.includes(entry.change)) {
    const left = entry.change === 'removed' ? null : entry.after;
    if (JSON.stringify(partAt(goal?.blueprint, entry.path)) !== JSON.stringify(left ?? null)) return {ok: false, reason: 'owner-later'};
    const back = {added: 'removed', removed: 'added', changed: 'changed'}[entry.change];
    const change = {path: entry.path, kind: back, before: entry.after, after: entry.before};
    entry.undoneAt = new Date(now).toISOString();
    return {ok: true, change, blueprint: applyPlan(goal.blueprint || emptyBlueprint(), [change])};
  }
  entry.undoneAt = new Date(now).toISOString();
  return {ok: true, change: {path: entry.path, before: entry.after, after: entry.before}};
}

/** The line the next stand-up shows for a goal's free changes: each with what changed and that it can be undone. */
export function freeChangeLines(goal) {
  return Object.values(goal?.freeChanges || {})
    .filter(e => !e.undoneAt)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, 5)
    .map(e => ({
      id: e.id,
      text: `${e.path} changed by the stand-up${e.reason ? `: ${e.reason}` : ''}.`,
      undo: true,
      at: e.at,
    }));
}
