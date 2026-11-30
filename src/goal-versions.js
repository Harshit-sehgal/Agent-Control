/** A goal's kept blueprint versions (spec §10.2 step 6, §13.1).
 *
 * Each version holds a whole blueprint document. Fifty of those per goal sat in the workspace state document, so every
 * `store.update` — including the ones that change one chat line — re-serialised roughly half a megabyte of them: measured,
 * 74% of an update was `JSON.stringify` of kv fields, and `goals` was 566 KB of it. They are read one at a time (a
 * Restore), which is what a table is for, so they live in `goal_versions` and the state document keeps only `{version, at}`.
 *
 * Direct SQL, like `src/records.js`: this is a table, not something the in-memory document mirrors.
 */
import {fail} from './http.js';

/** How many versions one goal keeps, newest last. */
export const MAX_VERSIONS = 50;

const needsStore = store => {
  if (!store || typeof store.run !== 'function' || typeof store.all !== 'function') fail('Blueprint versions need the database.', 500);
};

/** Keep a version, dropping the oldest past `MAX_VERSIONS`. Returns what the state document carries for it: the number and
 * when, never the document. */
export function keepVersion(store, goalId, {version, blueprint, at = new Date().toISOString()}) {
  needsStore(store);
  if (!goalId || !Number.isInteger(version) || version < 1) fail('A version needs the goal and its number.', 400);
  store.run('INSERT INTO goal_versions (goal_id, version, at, blueprint) VALUES (?,?,?,?) ON CONFLICT(goal_id, version) DO UPDATE SET at=excluded.at, blueprint=excluded.blueprint',
    goalId, version, at, JSON.stringify(blueprint ?? null));
  const extra = store.all('SELECT version FROM goal_versions WHERE goal_id=? ORDER BY version DESC LIMIT -1 OFFSET ?', goalId, MAX_VERSIONS);
  for (const row of extra) store.run('DELETE FROM goal_versions WHERE goal_id=? AND version=?', goalId, row.version);
  return {version, at};
}

/** A kept version's document, or null. This is what Restore reads. */
export function versionOf(store, goalId, version) {
  needsStore(store);
  const row = store.get('SELECT blueprint FROM goal_versions WHERE goal_id=? AND version=?', goalId, Number(version));
  if (!row) return null;
  try { return {blueprint: JSON.parse(row.blueprint)}; } catch { return null; }
}

/** The numbers and times of a goal's kept versions, newest first: what the goal page lists. */
export function versionsOf(store, goalId, {limit = MAX_VERSIONS} = {}) {
  if (!store || typeof store.all !== 'function') return [];
  try {
    return store.all('SELECT version, at FROM goal_versions WHERE goal_id=? ORDER BY version DESC LIMIT ?', goalId, Math.max(1, Math.min(Number(limit) || MAX_VERSIONS, MAX_VERSIONS)));
  } catch { return []; }
}

/** What a goal's `versions` field holds in the state document: numbers and times only. Kept as a function so the state
 * document and the page never disagree about the shape. */
export const versionIndex = versions => (Array.isArray(versions) ? versions : []).map(v => (typeof v === 'number' ? {version: v} : {version: v?.version, at: v?.at}));

/** Versions a build before schema v18 kept inline: each entry of a goal's `versions` carried its whole `blueprint`. Moves
 * every such document into `goal_versions` and rewrites kv `goals` with the index only, so Restore can read them and the
 * state document stops carrying them. A row already in the table wins (a backup's own `goal_versions` row, or an earlier
 * move), so running it twice changes nothing. It opens no transaction of its own: the store's open and a restore each
 * call it inside theirs. Returns how many documents moved. */
export function moveInlineVersions(store) {
  needsStore(store);
  const raw = store.get("SELECT value FROM kv WHERE key='goals'")?.value;
  if (!raw) return 0;
  let goals;
  try { goals = JSON.parse(raw); } catch { return 0; }
  if (!Array.isArray(goals)) return 0;
  let moved = 0;
  for (const goal of goals) {
    if (!goal || typeof goal.id !== 'string' || !Array.isArray(goal.versions)) continue;
    if (!goal.versions.some(v => v && typeof v === 'object' && 'blueprint' in v)) continue;
    for (const v of goal.versions) {
      if (!v || typeof v !== 'object' || !('blueprint' in v) || !Number.isInteger(v.version) || v.version < 1) continue;
      const at = typeof v.at === 'string' ? v.at : new Date().toISOString();
      store.run('INSERT INTO goal_versions (goal_id, version, at, blueprint) VALUES (?,?,?,?) ON CONFLICT(goal_id, version) DO NOTHING', goal.id, v.version, at, JSON.stringify(v.blueprint ?? null));
      moved++;
    }
    goal.versions = versionIndex(goal.versions).slice(-MAX_VERSIONS);
  }
  if (moved) store.run("UPDATE kv SET value=? WHERE key='goals'", JSON.stringify(goals));
  return moved;
}
