/** A goal's records and its notebook, in the workspace's own database.
 *
 * Spec §9.1. Rows follow the `attachments` model, not `TABLE_SHAPES`: a table created by migration, read and written by
 * direct SQL here, carried by `src/backup.js`. `TABLE_SHAPES` mirrors the in-memory state document and is diffed on every
 * write, so rows there would sit in memory and in the snapshot; the snapshot carries only counts and the newest few.
 *
 * The rules are pure and live in `shared/records-rules.js`: which field is inside data, how a `key` upserts, the
 * 20,000-row cap, the 2,000-line notebook and the group-label rule. This module is only the SQL and the shapes.
 *
 * A row is stored as JSON in `data`, with its outside marks on it, so a new field type needs no migration and the mark
 * never depends on the column list.
 */
import crypto from 'node:crypto';
import {fail} from './http.js';
import {
  MAX_RECORDS_PER_GOAL, MAX_NOTES, NOTES, RECORDS_FULL, collectionShape, storedRow, refuseWrite, keyOf, noteLine,
  trimNotes, stats, byTime, groupRows, isMarked,
} from '../shared/records-rules.js';

const now = () => new Date().toISOString();
const COLLECTION = /^[A-Za-z_][A-Za-z0-9_-]{0,60}$/;

/** Throws 501 in the Pages demo, which has no database to write to. The demo has no goals either. */
function needsStore(store) {
  if (typeof store?.run !== 'function') fail('Records need the server database.', 501);
}

/** The goal record, or a 404. Every entry point goes through it, so a row can never name a goal that is gone. */
function goalOf(store, goalId) {
  const goal = (store.readonly().goals || []).find(g => g.id === goalId);
  if (!goal) fail('Goal not found.', 404);
  return goal;
}

const checkCollection = name => {
  if (!COLLECTION.test(String(name ?? ''))) fail('That collection name is not one a goal can keep.', 400);
  return name;
};

/** A stored `data` column, parsed. A row that cannot be read back is skipped rather than taking a caller down with it:
 * the write path always stores JSON, so this is only a guard against a hand-edited file. */
function dataOf(row) {
  try {
    const value = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

/** The row as a caller sees it: the stored fields, its id, and when it was made and last changed. */
const publicRow = row => {
  const data = dataOf(row);
  return data ? {...data, id: row.id, createdAt: row.created_at, updatedAt: row.updated_at} : null;
};
const publicRows = rows => rows.map(publicRow).filter(Boolean);

/** How many rows a goal keeps, all collections and notes together, against the 20,000 cap. */
export function recordCount(store, goalId) {
  return Number(store.get('SELECT COUNT(*) AS n FROM records WHERE goal_id=?', goalId)?.n || 0);
}

/** One collection's rows, oldest first. `collection` is checked, so it can never name another goal's data. */
export function goalRecords(store, goalId, collection) {
  checkCollection(collection);
  return publicRows(store.all('SELECT id, data, created_at, updated_at FROM records WHERE goal_id=? AND collection=? ORDER BY updated_at, rowid', goalId, collection));
}

/** Add a row, refusing past the cap with the one sentence the chat shows. `fromOutside` marks every non-`number` field
 * the run wrote (spec §9.1). */
export function addRecord(store, goalId, collection, data, {fromOutside = false, at = now()} = {}) {
  needsStore(store);
  checkCollection(collection);
  const goal = goalOf(store, goalId);
  const refusal = refuseWrite(recordCount(store, goalId));
  if (refusal) fail(refusal, 409);
  const shape = collectionShape(goal.blueprint, collection);
  const row = storedRow(shape, data && typeof data === 'object' ? data : {}, {fromOutside});
  const id = crypto.randomUUID();
  store.run('INSERT INTO records (goal_id, collection, id, data, created_at, updated_at) VALUES (?,?,?,?,?,?)', goalId, collection, id, JSON.stringify(row), at, at);
  return {...row, id, createdAt: at, updatedAt: at};
}

/** Add or update a row by the collection's `key` field. A row with no key value is always new, so a scout that runs
 * daily does not add the same lead twice (spec §9.1). Returns `{row, created}`. */
export function upsertRecord(store, goalId, collection, data, {fromOutside = false, at = now()} = {}) {
  needsStore(store);
  checkCollection(collection);
  const goal = goalOf(store, goalId);
  const shape = collectionShape(goal.blueprint, collection);
  const key = keyOf(shape, data);
  if (!key) return {row: addRecord(store, goalId, collection, data, {fromOutside, at}), created: true};
  const existing = store.all('SELECT id, data FROM records WHERE goal_id=? AND collection=?', goalId, collection)
    .find(row => String(dataOf(row)?.[shape.key] ?? '').trim() === key);
  if (!existing) return {row: addRecord(store, goalId, collection, data, {fromOutside, at}), created: true};
  // An update merges what the new write carries, so a scout may send only the fields it knows.
  const before = dataOf(existing) || {};
  const merged = storedRow(shape, {...before, ...(data && typeof data === 'object' ? data : {}), ...(before.outside ? {outside: true, outsideFields: {...(before.outsideFields || {}), ...clampMarks(shape, data)}} : {})}, {fromOutside: fromOutside || before.outside === true});
  store.run('UPDATE records SET data=?, updated_at=? WHERE goal_id=? AND collection=? AND id=?', JSON.stringify(merged), at, goalId, collection, existing.id);
  return {row: {...merged, id: existing.id, createdAt: before.createdAt || at, updatedAt: at}, created: false};
}

/** The field marks a new write adds to an already-marked row. A field the write does not carry keeps its old mark. */
function clampMarks(shape, data) {
  const marks = {};
  for (const name of Object.keys(data || {})) if (shape.fields?.[name] !== 'number' && shape.fields?.[name] !== 'integer') marks[name] = true;
  return marks;
}

/** Filter, sort and limit one collection, in code over its rows, so a report never depends on SQL the caller wrote. */
export function queryRecords(store, goalId, collection, {filter = null, sort = null, limit = 200} = {}) {
  let rows = goalRecords(store, goalId, collection);
  if (filter && typeof filter === 'object') {
    rows = rows.filter(row => Object.entries(filter).every(([field, value]) => row[field] === value));
  }
  if (sort && typeof sort.by === 'string') {
    const dir = sort.dir === 'desc' ? -1 : 1;
    rows = [...rows].sort((a, b) => {
      const x = a[sort.by], y = b[sort.by];
      if (typeof x === 'number' && typeof y === 'number') return (x - y) * dir;
      return String(x ?? '').localeCompare(String(y ?? '')) * dir;
    });
  }
  const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 1000) : 200;
  return rows.slice(0, cap);
}

/** A collection's code-computed numbers (spec §9.1: stats in code, so a report does not depend on a model's
 * arithmetic). `fields` is the collection's shape; a `{by: 'hour'|'weekday', field}` adds a time bucket. */
export function recordsStats(store, goalId, collection, fields = {}, {by = null, field: timeField = null} = {}) {
  const rows = goalRecords(store, goalId, collection);
  const out = stats(rows);
  const numbers = {};
  for (const [name, type] of Object.entries(fields || {})) {
    if (type !== 'number' && type !== 'integer') continue;
    const s = stats(rows, name);
    if (s.sum !== undefined) numbers[name] = {sum: s.sum, median: s.median, min: s.min, max: s.max};
  }
  if (Object.keys(numbers).length) out.numbers = numbers;
  if (by && timeField) out.by = byTime(rows, timeField, by);
  const marked = rows.filter(isMarked).length;
  if (marked) out.marked = marked;
  return out;
}

/** A collection's declared labels, grouped, with the outside rule applied (spec §9.1). */
export function recordsGroups(store, goalId, collection, field, {bucket = null} = {}) {
  needsStore(store);
  const goal = goalOf(store, goalId);
  const shape = collectionShape(goal.blueprint, collection);
  return groupRows(shape, goalRecords(store, goalId, collection), field, {bucket});
}

/** The notebook: every line, oldest first. `_notes` is one collection in the same table, so a backup needs no second
 * table and the delete-on-archive takes both. */
export function notesOf(store, goalId) {
  return goalRecords(store, goalId, NOTES);
}

/** Append one line, dropping the oldest past 2,000 (spec §9.1). A line written by a marked run keeps the mark, and a
 * marked line can approve nothing. */
export function addNote(store, goalId, text, {fromOutside = false, at = now()} = {}) {
  needsStore(store);
  const goal = goalOf(store, goalId);
  const line = noteLine(text, {at, fromOutside});
  const id = crypto.randomUUID();
  store.run('INSERT INTO records (goal_id, collection, id, data, created_at, updated_at) VALUES (?,?,?,?,?,?)', goalId, NOTES, id, JSON.stringify(line), at, at);
  // Trim the oldest past the cap, in the same module so no caller can forget it.
  const count = Number(store.get('SELECT COUNT(*) AS n FROM records WHERE goal_id=? AND collection=?', goalId, NOTES)?.n || 0);
  if (count > MAX_NOTES) {
    const extra = store.all('SELECT id FROM records WHERE goal_id=? AND collection=? ORDER BY updated_at, rowid LIMIT ?', goalId, NOTES, count - MAX_NOTES);
    for (const row of extra) store.run('DELETE FROM records WHERE goal_id=? AND collection=? AND id=?', goalId, NOTES, row.id);
  }
  return {...line, id, createdAt: at, updatedAt: at};
}

/** The kept notebook, for a caller that wants the trim rule without writing: used by the stand-up's fact builder. */
export const keptNotes = lines => trimNotes(lines, {limit: MAX_NOTES});

/** Remove every row and note of a goal, when the owner archives it and chooses to delete its data (spec §9.1). Returns
 * how many rows went. Another goal's rows are never touched. */
export function deleteGoalData(store, goalId) {
  needsStore(store);
  if (!String(goalId ?? '')) return 0;
  const count = recordCount(store, goalId);
  store.run('DELETE FROM records WHERE goal_id=?', goalId);
  return count;
}

/** Every row a goal kept in the workspace's tables, gone with the goal: its records and notebook, its outbox items and
 * its blueprint versions. Called when a goal disappears with its group (`DELETE /api/groups/:group`, which the intake
 * rollback uses too); the owner's "Delete the goal's data" (`deleteGoalData`) keeps its own meaning. A goal that still
 * exists is left alone, so a stale id can never empty a live goal. Returns how many rows went. */
export function dropGoalRows(store, goalIds) {
  if (typeof store?.run !== 'function') return 0;
  const live = new Set((store.readonly().goals || []).map(g => g.id));
  let removed = 0;
  for (const id of goalIds || []) {
    if (!id || live.has(id)) continue;
    for (const table of ['records', 'outbox_items', 'goal_versions']) {
      removed += Number(store.get(`SELECT COUNT(*) AS n FROM ${table} WHERE goal_id=?`, id)?.n || 0);
      store.run(`DELETE FROM ${table} WHERE goal_id=?`, id);
    }
  }
  return removed;
}

export {MAX_RECORDS_PER_GOAL, MAX_NOTES, NOTES, RECORDS_FULL};
