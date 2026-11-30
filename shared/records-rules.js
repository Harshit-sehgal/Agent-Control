/** Records and notes: the typed collections a goal keeps, and the rule that decides what inside data is.
 *
 * Pure and browser-safe. `src/records.js` does the SQL; this module decides what a row is worth, and what a run may
 * be handed without a mark.
 *
 * The one rule (spec §9.1): only a **number** is inside data. A row written by a run that read outside text carries
 * `outside: true` on every field it wrote that is not a `number`, whatever type that field has. The list is an
 * allow-list, so a field type added tomorrow is outside by default. Aggregates computed here in code (count, sum,
 * median) are inside even when the rows they count came from outside, because a number cannot carry an instruction.
 *
 * A **group label** is the stored value of the grouped field. It keeps the inside-data exception only when the key is
 * a number, a time bucket (hour, weekday, date) or an `enum` field whose values the blueprint declares. Any other
 * value is counted as `other`, never shown as written. Grouping by any other field is allowed, but if any of its rows
 * are outside-marked, the result carries the mark.
 */

/** The one field type that is inside data. Kept as a set of one so the allow-list cannot drift by accident. */
export const INSIDE_TYPES = new Set(['number']);

/** The most rows one goal may keep. A write past it is refused (spec §9.1). */
export const MAX_RECORDS_PER_GOAL = 20000;
/** The most lines a goal's notebook keeps. The oldest are dropped first (spec §9.1). */
export const MAX_NOTES = 2000;
/** The notebook's collection name. It lives in the same table as the goal's other collections. */
export const NOTES = '_notes';
/** Written under a goal that has no name of its own in a message. */
export const OTHER_LABEL = 'other';

/** The field types a blueprint may declare, and the one it means when it names none. */
export const FIELD_TYPES = ['text', 'number', 'integer', 'url', 'enum', 'yes/no', 'date'];
const DEFAULT_TYPE = 'text';

/** A collection's shape, from the blueprint: `{fields: {name: type}, key?: name, enums?: {name: [values]}}`.
 * Anything missing reads as an empty shape, so a goal with no blueprint yet still records nothing rather than
 * silently accepting any field. */
export function collectionShape(blueprint, collection) {
  const meta = blueprint?.collections?.[collection] || blueprint?.collections?.find?.(c => c.name === collection) || {};
  const declared = meta.fields && typeof meta.fields === 'object' ? meta.fields : {};
  // A blueprint declares an enum where the field is, `{status: {enum: ['new', 'won']}}`: read here as the field's type
  // and its labels, so a declared label counts as inside data like any other enum.
  const fields = {}, enums = {...(meta.enums && typeof meta.enums === 'object' ? meta.enums : {})};
  for (const [name, type] of Object.entries(declared)) {
    if (type && typeof type === 'object' && Array.isArray(type.enum)) { fields[name] = 'enum'; enums[name] ??= type.enum.map(String); }
    else fields[name] = type;
  }
  return {fields, key: typeof meta.key === 'string' ? meta.key : null, enums};
}

/** One field's declared type. A field the shape does not name is `text`, which is outside data. */
export function fieldType(shape, name) {
  const type = shape?.fields?.[name];
  return FIELD_TYPES.includes(type) ? type : DEFAULT_TYPE;
}

/** Is this value the declared type? Only `number`/`integer` have to hold a number; every other type is a string, so a
 * value stored as text can never become inside data by claiming to be a number. */
export function wellTyped(type, value) {
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'yes/no') return value === true || value === false || value === 'yes' || value === 'no';
  return typeof value === 'string';
}

/** The outside marks for one row: every non-`number` field set, plus the row-level `outside` flag when any is.
 * `fromOutside` is whether the writing run was marked (tainted, outsideRead, outsideInput, outsideMemory or readOldChat).
 * These per-field marks are the whole record mark: no run is handed record rows today (the stand-up gets inside data
 * only), so there is no reader mark; a path that hands a marked field to a model must mark that run itself. A note line
 * is a row with a `text` field, so it marks the same way. */
export function marksFor(shape, data, fromOutside) {
  const fields = {};
  let any = false;
  for (const name of Object.keys(data || {})) {
    if (INSIDE_TYPES.has(fieldType(shape, name))) continue;
    fields[name] = true;
    any = true;
  }
  return {outside: Boolean(fromOutside) && any, fields: fromOutside ? fields : {}};
}

/** A row as stored: the data plus its marks. `outside` is the row flag the queries and the stand-up read. */
export function storedRow(shape, data, {fromOutside = false} = {}) {
  const marks = marksFor(shape, data, fromOutside);
  return {...data, ...(marks.outside ? {outside: true, outsideFields: marks.fields} : {})};
}

/** Does this row carry an outside mark on any field? A row flag or a per-field mark both count. */
export function isMarked(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.outside === true) return true;
  return Boolean(row.outsideFields && Object.keys(row.outsideFields).length);
}

/** The fields of a row that are marked, for the note a run is handed ("this row's `text` came from a page"). */
export function markedFields(row) {
  return row?.outsideFields ? Object.keys(row.outsideFields) : [];
}

/** A value a run may be handed without a mark: a number, an aggregate, or a label the shape declares as an enum.
 * Everything else is outside. `kind` says why: `number`, `aggregate`, `enum` or `outside`. */
export function insideValue(shape, name, value) {
  const type = fieldType(shape, name);
  if (type === 'number' || type === 'integer') return typeof value === 'number' && Number.isFinite(value) ? 'number' : 'outside';
  if (type === 'enum') return (shape.enums?.[name] || []).includes(value) ? 'enum' : 'outside';
  return 'outside';
}

/** The label a grouped value shows as. Inside only for a number, a time bucket or a declared enum; anything else is
 * `other`, never the stored text, so a stranger's words cannot become a label in a report. */
export function groupLabel(shape, field, value, {bucket = null} = {}) {
  if (bucket === 'hour' || bucket === 'weekday' || bucket === 'date') {
    const text = String(value ?? '');
    return text && text.length <= 40 ? text : OTHER_LABEL;
  }
  const type = fieldType(shape, field);
  if (type === 'number' || type === 'integer') return typeof value === 'number' && Number.isFinite(value) ? String(value) : OTHER_LABEL;
  if (type === 'enum') return (shape.enums?.[field] || []).includes(value) ? String(value) : OTHER_LABEL;
  return OTHER_LABEL;
}

/** Group rows by one field. Returns `{groups: [{label, count, rows}], outside}`, ordered by count then label.
 * `outside` is true when any row of the result is marked and the grouping is not a declared enum: a text grouping
 * carries the mark (spec §9.1). Every value is passed through `groupLabel`, so an undeclared value is `other`. */
export function groupRows(shape, rows, field, {bucket = null} = {}) {
  const byLabel = new Map();
  for (const row of rows || []) {
    const value = row?.[field];
    const key = bucket === 'hour' ? String(value ?? '').slice(0, 13) : String(value ?? '');
    const label = groupLabel(shape, field, bucket === 'hour' ? key : value, {bucket});
    const slot = byLabel.get(label) || {label, count: 0, rows: [], marked: false};
    slot.count += 1;
    slot.rows.push(row);
    if (isMarked(row)) slot.marked = true;
    byLabel.set(label, slot);
  }
  const insideKey = ['hour', 'weekday', 'date'].includes(bucket) || ['number', 'integer'].includes(fieldType(shape, field)) || (fieldType(shape, field) === 'enum');
  const groups = [...byLabel.values()]
    .map(g => (insideKey ? {label: g.label, count: g.count} : {label: g.label, count: g.count, ...(g.marked ? {outside: true} : {})}))
    .sort((a, b) => b.count - a.count || String(a.label).localeCompare(String(b.label)));
  return {groups, ...(insideKey ? {} : {outside: groups.some(g => g.outside)})};
}

/** Count and, when the field is a number, sum and median. All computed here, in code, so a report never depends on a
 * model's arithmetic (spec §9.1). Values that are not finite numbers are skipped, never coerced. */
export function stats(rows, field = null) {
  const list = Array.isArray(rows) ? rows : [];
  const out = {count: list.length};
  if (!field) return out;
  const numbers = list.map(r => r?.[field]).filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!numbers.length) return out;
  const sum = numbers.reduce((a, b) => a + b, 0);
  const mid = Math.floor(numbers.length / 2);
  return {...out, sum, median: numbers.length % 2 ? numbers[mid] : (numbers[mid - 1] + numbers[mid]) / 2, min: numbers[0], max: numbers.at(-1)};
}

/** Rows bucketed by hour or weekday of a date field. `bucket` is `hour` or `weekday`; a value that is not a date is
 * skipped rather than guessed at. */
export function byTime(rows, field, bucket = 'hour') {
  const counts = new Map();
  for (const row of rows || []) {
    const at = Date.parse(String(row?.[field] ?? ''));
    if (!Number.isFinite(at)) continue;
    const date = new Date(at);
    const key = bucket === 'weekday'
      ? ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][date.getUTCDay()]
      : `${String(date.getUTCHours()).padStart(2, '0')}:00`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const order = bucket === 'weekday' ? ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] : null;
  const labels = order ? order.filter(k => counts.has(k)) : [...counts.keys()].sort();
  return labels.map(label => ({label, count: counts.get(label)}));
}

/** The value a `key` field upserts on. A key is matched exactly, so a row with no key value is always a new row.
 * Trimmed and length-bounded, because a key is compared, never interpreted. */
export function keyOf(shape, data) {
  if (!shape?.key) return null;
  const value = data?.[shape.key];
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text ? text.slice(0, 200) : null;
}

/** Whether a write is allowed: a goal may keep `MAX_RECORDS_PER_GOAL` rows. Returns the refusal sentence for the
 * chat when it is not, so a plan can quote exactly what the owner will see. */
export const RECORDS_FULL = `This goal keeps at most ${MAX_RECORDS_PER_GOAL.toLocaleString('en-US')} records, so the new row was not saved. Archive the goal and delete its data, or raise it with a new blueprint.`;
export function refuseWrite(count, {limit = MAX_RECORDS_PER_GOAL} = {}) {
  return count >= limit ? RECORDS_FULL : null;
}

/** A note line: `{at, text, outside?}`. Kept in the same collection as the other rows, so backups need no second
 * table. The outside mark is the existing one: a line written by a marked run carries it, and a marked line can
 * approve nothing (the approval path checks `isMarked`). */
export function noteLine(text, {at = new Date().toISOString(), fromOutside = false} = {}) {
  const body = typeof text === 'string' ? text : '';
  return {at, text: body.slice(0, 2000), ...(fromOutside && body ? {outside: true, outsideFields: {text: true}} : {})};
}

/** The notebook's lines, oldest dropped first. Returns the kept list, so the caller writes what comes back. */
export function trimNotes(lines, {limit = MAX_NOTES} = {}) {
  const list = Array.isArray(lines) ? lines : [];
  return list.length > limit ? list.slice(list.length - limit) : list;
}
