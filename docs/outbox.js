/** The outbox and its lanes: one item waiting for the owner's approval, and the pacing that spaces them out.
 *
 * Pure and browser-safe, so the Pages demo runs the same pacer as the server (spec §13.2). `src/outbox.js` owns the
 * `outbox_items` table and does the sending; this module decides the order, the next slot and the status words.
 *
 * A **lane is one per account and channel** (spec §8.3). It has a gap window, a daily cap, quiet hours and
 * `startAfter: approval | now`. The pacer spaces each item from the lane's last *scheduled* send, not its last fired
 * one:
 *
 *     fireAt = max(now, lastScheduledAt) + random(window)
 *
 * Each gap is drawn on its own, so approving a batch of five chains them 5 to 15 minutes apart instead of bunching
 * them. `random` is injected so a test can pin it and the demo can keep it reproducible.
 */
import {ceilingsOf} from './goals.js?v=bbe810f3a5';

/** The status chain of one item (spec §8.2). `unknown` is a send that may have happened: never resent. */
export const ITEM_STATUSES = ['draft', 'approved', 'scheduled', 'sending', 'sent', 'failed', 'unknown', 'cancelled'];
/** The statuses an approval card shows. A `sending` or `unknown` item is the owner's to look at, not to approve. */
export const OPEN_STATUSES = ['draft', 'approved', 'scheduled'];
/** The statuses the pacer may take in a new slot for. */
export const PACED_STATUSES = ['approved', 'scheduled'];
/** What a card can offer on one item. `edit` sends it back to `draft`, so an approval covers the exact payload. */
export const ITEM_ANSWERS = ['approve', 'edit', 'drop'];
/** The most items one batch card shows. Past it the drafts are split into more than one card. */
export const MAX_BATCH = 20;
/** The default gap window and cap of a lane with none set: 5 to 15 minutes, 10 a day (spec §14). */
export const DEFAULT_GAP = {minMs: 5 * 60000, maxMs: 15 * 60000};
export const DEFAULT_CAP = 10;
/** A lane's own cap can never pass this, so a blueprint cannot turn a lane into a firehose. */
export const MAX_CAP = 200;
/** The quietest gap a lane may be given, so "no gap" is not expressible. */
export const MIN_GAP_MS = 15000;
/** A held send's window: the 30 seconds `src/held-sends.js` uses, kept as a lane setting now (spec §8.2). */
export const UNDO_WINDOW_MS = 30000;

const DAY_MS = 24 * 3600000;
const isTime = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/** A duration as milliseconds: `"5m"`, `"15 minutes"`, `"1h"`, or a number of milliseconds. Null when it is not one.
 * It lives here, not in `shared/blueprints.js` (which re-exports it), because a lane reads it and blueprints already
 * import this module. */
export function parseDuration(value) {
  if (Number.isFinite(value)) return Number(value);
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|sec|second|m|min|minute|h|hour|d|day)s?\s*$/i.exec(String(value ?? ''));
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  const scale = unit.startsWith('s') ? 1000 : unit.startsWith('h') ? 3600000 : unit.startsWith('d') ? 86400000 : 60000;
  return Math.round(n * scale);
}

/** A lane gap, in milliseconds, from `{min, max}` in either spelling. */
export function laneGap(gap) {
  const min = parseDuration(gap?.min ?? gap?.minMs);
  const max = parseDuration(gap?.max ?? gap?.maxMs);
  return {min, max};
}

/** A quiet window as `{from, to}` in minutes from midnight: the object the goal's ceiling keeps, or the
 * `"19:00-08:30"` a blueprint lane writes. Null for none. */
export function quietWindow(value) {
  if (value && typeof value === 'object' && Number.isFinite(value.from) && Number.isFinite(value.to) && value.from !== value.to) return {from: value.from, to: value.to};
  if (typeof value !== 'string') return null;
  const [a, b, extra] = value.split('-');
  if (extra !== undefined || b === undefined) return null;
  const minutes = text => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(text).trim()); return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null; };
  const from = minutes(a), to = minutes(b);
  return from === null || to === null || from === to ? null : {from, to};
}

/** The goal's own ceilings. Only a real goal record (one with an id or ceilings) is bounded by them, so a lane read on
 * its own (`laneOf`) keeps exactly what it says. */
const goalCeilings = goal => (goal && (goal.id || goal.ceilings) ? ceilingsOf(goal) : null);

/** A lane's settings, read with the defaults applied. `gap` is `{minMs, maxMs}`, kept in bounds and in order, so a
 * hand-edited blueprint cannot make a gap of zero or a window whose max is below its min. Both shapes read the same:
 * the runtime's `{cap, gap: {minMs, maxMs}}` and a blueprint's `{dailyCap, gap: {min: '5m', max: '15m'}}`. A goal's
 * ceilings bound every lane of it (spec §9.3): the cap is never above `actionsPerLanePerDay`, the gap never below
 * `minGapMs`, and a lane with no quiet hours of its own keeps the goal's. Reading an already-normalised lane gives the
 * same lane back, key included, so a caller may pass either shape. */
export function laneSettings(goal, laneKey) {
  const lane = goal?.lanes?.[laneKey] || (Array.isArray(goal?.lanes) ? goal.lanes.find(l => (l.key || l.name) === laneKey) : null) || {};
  const gap = laneGap(lane.gap || {});
  const ceilings = goalCeilings(goal);
  const floor = Math.max(MIN_GAP_MS, ceilings?.minGapMs ?? 0);
  const minMs = Math.max(floor, isTime(gap.min) ? gap.min : DEFAULT_GAP.minMs);
  const maxMs = Math.max(minMs, isTime(gap.max) ? gap.max : Math.max(DEFAULT_GAP.maxMs, minMs));
  const own = Number.isInteger(lane.cap) ? lane.cap : Number.isInteger(lane.dailyCap) ? lane.dailyCap : DEFAULT_CAP;
  const ceilingCap = Number.isInteger(ceilings?.actionsPerLanePerDay) ? ceilings.actionsPerLanePerDay : MAX_CAP;
  const cap = clamp(Math.min(own, ceilingCap), 0, MAX_CAP);
  return {
    key: typeof lane.key === 'string' && lane.key ? lane.key : laneKey,
    account: typeof lane.account === 'string' ? lane.account : null,
    channel: typeof lane.channel === 'string' ? lane.channel : null,
    gap: {minMs, maxMs},
    cap,
    // Which one set the cap, so a refusal names where the owner raises it.
    capFrom: ceilingCap < own ? 'ceiling' : 'lane',
    startAfter: lane.startAfter === 'now' ? 'now' : 'approval',
    // The lane's own quiet hours, then the goal's (never the push notices' `QUIET_HOURS`).
    quiet: quietWindow(lane.quiet) || quietWindow(ceilings?.quietHours),
    // The clock the quiet hours are read on: the lane's, then the goal's; the caller falls back to the owner's.
    tz: typeof lane.tz === 'string' && lane.tz ? lane.tz : typeof goal?.tz === 'string' && goal.tz ? goal.tz : null,
    paused: lane.paused === true,
  };
}

/** Normalise a lane that a caller already holds, keeping the key it names. */
const laneOf = lane => laneSettings({lanes: {[lane?.key || 'x']: lane}}, lane?.key || 'x');

/** Every lane of a goal, by key. `goal.lanes` may be a map or a list; both read the same. */
export function laneKeys(goal) {
  const lanes = goal?.lanes;
  if (!lanes) return [];
  return Array.isArray(lanes) ? lanes.map((l, i) => l.key || l.name || String(i)) : Object.keys(lanes);
}

/** The next slot for one item: `max(now, lastScheduledAt) + random(window)`. Each call draws its own gap, so
 * `random` is called exactly once. A lane with no previous send starts from `now`. */
export function nextSlot(lane, {now = Date.now(), lastScheduledAt = null, random = Math.random} = {}) {
  const settings = lane?.gap ? lane : laneOf(lane);
  const from = Math.max(now, isTime(lastScheduledAt) ? lastScheduledAt : 0);
  const span = Math.max(0, settings.gap.maxMs - settings.gap.minMs);
  const drawn = settings.gap.minMs + Math.round(random() * span);
  return {fireAt: from + drawn, gapMs: drawn};
}

/** The statuses that spend a lane's cap, and the moment each one spends it: when it goes out (`fireAt`), else when it
 * went (`sentAt`), else when it was scheduled (a row written before slots were kept). */
const COUNTED = ['scheduled', 'sending', 'sent', 'unknown'];
const spentAt = item => Date.parse(['sent', 'unknown'].includes(item.status) ? (item.sentAt || item.fireAt || item.scheduledAt || '') : (item.fireAt || item.scheduledAt || item.sentAt || ''));

/** How many items this lane sends in the 24 hours up to `now`, each counted at the moment it goes out, so a batch of
 * twelve under a cap of ten spreads over the time it fits in rather than refusing itself. `except` leaves one item
 * out: a timer asking about its own item must not count that item against itself. Lane keys are a goal's own, so
 * pass one goal's items. */
export function sentToday(items, laneKey, {now = Date.now(), except = null} = {}) {
  const since = now - DAY_MS;
  return (items || []).filter(item => item.lane === laneKey && item.id !== except && COUNTED.includes(item.status) && spentAt(item) > since && spentAt(item) <= now).length;
}

/** Why a new slot cannot be taken now, or null. The order is the order the card explains: paused, then out of cap,
 * then quiet hours. `inQuiet` is passed in, so this rule stays free of the clock's time zone. */
export function laneHold(lane, items, {now = Date.now(), inQuiet = false, except = null} = {}) {
  const settings = lane?.gap ? lane : laneOf(lane);
  if (settings.paused) return 'paused';
  if (sentToday(items, settings.key ?? lane.key, {now, except}) >= settings.cap) return 'cap';
  if (inQuiet) return 'quiet';
  return null;
}

/** Minutes from midnight of `at` (ms) on the clock of `zone`; UTC when the zone is not one this runtime knows. */
function minuteOf(at, zone) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {timeZone: zone || 'UTC', hour: 'numeric', minute: 'numeric', hourCycle: 'h23'}).formatToParts(new Date(at));
    const part = type => Number(parts.find(p => p.type === type)?.value);
    return part('hour') * 60 + part('minute');
  } catch { const d = new Date(at); return d.getUTCHours() * 60 + d.getUTCMinutes(); }
}

/** Is `at` (ms) inside a quiet window, on `zone`'s clock? A window that starts at night wraps past midnight. */
export function inQuietWindow(window, at, zone = 'UTC') {
  if (!window) return false;
  const minute = minuteOf(at, zone);
  return window.from < window.to ? minute >= window.from && minute < window.to : minute >= window.from || minute < window.to;
}

/** The first moment at or after `at` that is outside the quiet window, to the minute. */
export function quietEnds(window, at, zone = 'UTC') {
  if (!inQuietWindow(window, at, zone)) return at;
  let t = Math.ceil(at / 60000) * 60000;
  for (let i = 0; i < 1441 && inQuietWindow(window, t, zone); i++) t += 60000;
  return t;
}

/** The slot one item takes: `nextSlot`'s draw, moved on until the lane may send then — past the time its cap is full
 * (the 24 hours before the slot already hold `cap` sends) and past its quiet hours. `items` is the goal's rows, with
 * the slots already drawn in this pass, so a batch counts itself. Returns `{fireAt, gapMs}`, or `{held: 'cap'}` for a
 * lane whose cap is 0, which no slot satisfies. */
export function placeSlot(lane, {now = Date.now(), lastScheduledAt = null, random = Math.random, items = [], zone = 'UTC', except = null} = {}) {
  const settings = lane?.gap ? lane : laneOf(lane);
  if (settings.cap <= 0) return {held: 'cap'};
  const slot = nextSlot(settings, {now, lastScheduledAt, random});
  let at = slot.fireAt;
  for (let guard = 0; guard < 400; guard++) {
    const before = at;
    const spent = (items || []).filter(i => i.lane === settings.key && i.id !== except && COUNTED.includes(i.status))
      .map(spentAt).filter(t => t > at - DAY_MS && t <= at).sort((a, b) => a - b);
    // Full: the slot moves to just after the oldest send that keeps it full drops out of the 24 hours.
    if (spent.length >= settings.cap) at = spent[spent.length - settings.cap] + DAY_MS + 1000;
    at = quietEnds(settings.quiet, at, zone);
    if (at === before) break;
  }
  return {fireAt: at, gapMs: slot.gapMs};
}

/** The refusal sentence for a lane hold, in the owner's words. Tested strings: a plan quotes these. */
export const LANE_HOLD_WORDS = {
  paused: 'This lane is paused, so nothing went out.',
  cap: 'This lane has sent all it may today, so nothing went out.',
  quiet: 'This lane is in its quiet hours, so nothing went out.',
};

/** One line for the chat when an item waits or cannot go. `account` and `channel` are named, because a lane is per
 * account and channel and the owner needs to know which one was held. A cap the goal's ceiling set says where the
 * owner raises it. */
export function laneLine(lane, item, reason) {
  const who = lane?.account || lane?.channel || 'this lane';
  const where = reason === 'cap' && lane?.capFrom === 'ceiling' ? ' The goal\'s "Actions a lane a day" ceiling sets this; raise it on the goal\'s page.' : '';
  return `${LANE_HOLD_WORDS[reason] || LANE_HOLD_WORDS.paused} (${who})${where}`;
}

/** What one item does, in words the card can show: the connector, the tool and its arguments, or the skill, its
 * version and its parameters. The title is free text from whoever drafted the item; this is what the approval covers. */
export function actionWords(action) {
  const short = value => (typeof value === 'string' ? value : JSON.stringify(value ?? '')).replace(/\s+/g, ' ').slice(0, 120);
  const pairs = obj => Object.entries(obj && typeof obj === 'object' ? obj : {}).slice(0, 8).map(([k, v]) => `${k}: ${short(Array.isArray(v) ? v.join(', ') : v)}`).join('; ');
  if (action?.connector) {
    const c = action.connector;
    const args = pairs(c.args);
    return `${c.tool || 'a tool'} through ${c.id || 'a connector'}${args ? ` (${args})` : ''}`.slice(0, 600);
  }
  if (action?.skill) {
    const s = action.skill;
    const params = pairs(s.params);
    return `${s.service ? `${s.service}: ` : ''}${s.id || 'a skill'} v${s.version || '?'}${s.botId ? ` as ${s.botId}` : ''}${params ? ` (${params})` : ''}`.slice(0, 600);
  }
  return 'Nothing it could send.';
}

/** The items of one batch card, in the order they will go out. Drafts only: an approved or scheduled item has had its
 * answer, a `sending` or `unknown` one is not something a batch can approve, and a `sent` one is done. */
export function batchOf(items, {lane = null, limit = MAX_BATCH} = {}) {
  // Oldest first. Two made in the same turn share a timestamp, and the list's own order is the order they were made in,
  // so a tie keeps it rather than sorting on the id (which would put them in an order the owner never saw).
  return (items || [])
    .filter(item => item.status === 'draft' && (lane === null || item.lane === lane))
    .sort((a, b) => Date.parse(a.createdAt || '') - Date.parse(b.createdAt || ''))
    .slice(0, limit);
}

/** The card a batch shows: each item with what it does, its account and lane, and its own Approve, Edit or Drop, plus
 * Approve all. Returns the pure view model the UI renders, so the same shape serves the server and the demo. */
export function batchCard(goal, items, {lane = null, limit = MAX_BATCH} = {}) {
  const chosen = batchOf(items, {lane, limit});
  if (!chosen.length) return null;
  const lanes = [...new Set(chosen.map(item => item.lane))];
  const names = lanes.map(key => laneSettings(goal, key).account || laneSettings(goal, key).channel || key);
  return {
    kind: 'outbox-batch',
    goalId: goal?.id ?? null,
    lane: lanes.length === 1 ? lanes[0] : null,
    title: `${chosen.length} draft${chosen.length === 1 ? '' : 's'} for ${names.join(', ')}`,
    items: chosen.map(item => ({
      id: item.id, lane: item.lane, title: item.title || item.actionTitle || '', preview: item.preview || '', status: item.status, fireAt: item.fireAt || null,
      account: item.account || laneSettings(goal, item.lane).account || laneSettings(goal, item.lane).channel || '',
      does: actionWords(item.action),
    })),
    answers: ITEM_ANSWERS,
    approveAll: true,
  };
}

/** What an answer to one item means. `approve` makes it approved (the server then schedules it in its lane), `edit`
 * sends it back to draft so the changed payload is approved again, `drop` cancels it. Approving an item that is already
 * approved or scheduled changes nothing: its slot stands. Answers that do not fit the item's status are refused with
 * one sentence. */
export const ITEM_REFUSALS = {
  sent: 'This one has already gone out.',
  unknown: 'This one may have gone out already, so check before sending it again.',
  sending: 'This one is being sent right now.',
  cancelled: 'This one was dropped.',
  notopen: 'This one is not waiting for you.',
};

export function answerItem(item, answer, {now = Date.now()} = {}) {
  if (!item || !ITEM_ANSWERS.includes(answer)) return {refusal: ITEM_REFUSALS.notopen};
  if (['sent', 'unknown', 'sending', 'cancelled'].includes(item.status)) return {refusal: ITEM_REFUSALS[item.status]};
  if (answer === 'approve' && ['approved', 'scheduled'].includes(item.status)) return {status: item.status};
  if (answer === 'approve') return {status: 'approved', approvedAt: new Date(now).toISOString()};
  if (answer === 'edit') return {status: 'draft', editedAt: new Date(now).toISOString()};
  return {status: 'cancelled', cancelledAt: new Date(now).toISOString()};
}

/** Where an item's editable values live: a connector call's arguments, or a skill's parameters. */
const valuesOf = action => (action?.connector ? {key: 'args', values: action.connector.args || {}} : action?.skill ? {key: 'params', values: action.skill.params || {}} : {key: null, values: {}});

/** The fields Edit opens (spec §8.2): the item's title and preview, and each argument of its call (or parameter of its
 * skill) by name. A value that is not text is shown as JSON and read back as its own type. The connector, the tool, the
 * skill and its version, the lane and the account are not fields: changing those is a new item, not an edit. */
export function editFields(item) {
  const {values} = valuesOf(item?.action);
  return [
    {name: 'title', label: 'Title', value: String(item?.title ?? ''), type: 'string'},
    {name: 'preview', label: 'Preview', value: String(item?.preview ?? ''), type: 'string'},
    ...Object.entries(values).map(([key, value]) => ({
      name: `arg:${key}`, label: key,
      type: typeof value === 'string' ? 'string' : typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'json',
      value: typeof value === 'string' ? value : JSON.stringify(value),
    })),
  ];
}

/** The Edit form's values back as changes `editItem` reads: each field in its own type. Returns the changes, or
 * `{refusal}` naming the field that does not read. */
export function editChanges(item, form = {}) {
  const {key} = valuesOf(item?.action);
  const out = {};
  const values = {};
  for (const field of editFields(item)) {
    if (!Object.hasOwn(form, field.name)) continue;
    const raw = String(form[field.name] ?? '');
    let value = raw;
    if (field.type === 'number') { value = Number(raw); if (raw.trim() === '' || !Number.isFinite(value)) return {refusal: `${field.label} must be a number.`}; }
    else if (field.type === 'boolean') { if (!['true', 'false'].includes(raw.trim())) return {refusal: `${field.label} must be true or false.`}; value = raw.trim() === 'true'; }
    else if (field.type === 'json') { try { value = JSON.parse(raw); } catch { return {refusal: `${field.label} is not valid JSON.`}; } }
    if (field.name.startsWith('arg:')) values[field.name.slice(4)] = value;
    else out[field.name] = value;
  }
  if (key && Object.keys(values).length) out[key] = {...valuesOf(item.action).values, ...values};
  return out;
}

/** An edit to one item (spec §8.2): its title, its preview, and its call's arguments or its skill's parameters, each one
 * the item already has. Anything else is refused, so an edit can never re-point a send at another connector, tool, skill,
 * lane or account. Returns `{title, preview, action}` (the caller sends the item back to draft and hashes it again), or
 * `{refusal}`. */
export function editItem(item, changes = {}) {
  const refused = answerItem(item, 'edit');
  if (refused.refusal) return {refusal: refused.refusal};
  const {key, values} = valuesOf(item.action);
  const allowed = new Set(['title', 'preview', ...(key ? [key] : [])]);
  const other = Object.keys(changes || {}).filter(k => !allowed.has(k));
  if (other.length) return {refusal: `An edit changes only the title, the preview and the ${key === 'params' ? 'skill\'s parameters' : 'call\'s arguments'}: \`${other[0]}\` is not one of them.`};
  let action = item.action;
  if (key && changes[key] !== undefined) {
    const given = changes[key];
    if (!given || typeof given !== 'object' || Array.isArray(given)) return {refusal: 'The arguments are a list of names and values.'};
    const extra = Object.keys(given).filter(k => !Object.hasOwn(values, k));
    if (extra.length) return {refusal: `\`${extra[0]}\` is not one of this item's arguments, so an edit cannot add it.`};
    action = key === 'args' ? {connector: {...item.action.connector, args: {...values, ...given}}} : {skill: {...item.action.skill, params: {...values, ...given}}};
    const problem = itemActionProblem(action);
    if (problem) return {refusal: problem};
  }
  return {
    title: changes.title !== undefined ? String(changes.title).slice(0, 200) : item.title,
    preview: changes.preview !== undefined ? String(changes.preview).slice(0, 500) : item.preview,
    action,
  };
}

/** The status an item shows in words, for the chat line and the goal page. */
export const STATUS_WORDS = {
  draft: 'Waiting for you',
  approved: 'Approved, not scheduled yet',
  scheduled: 'Scheduled',
  sending: 'Sending',
  sent: 'Sent',
  failed: 'Failed',
  unknown: 'May have gone out',
  cancelled: 'Dropped',
};

/** One line the goal page shows for an item, in plain words, naming its lane. */
export function itemLine(item, goal) {
  const lane = item?.lane ? laneSettings(goal, item.lane) : null;
  const who = lane?.account || lane?.channel || 'this lane';
  const what = item?.title || item?.actionTitle || item?.action?.connector?.tool || item?.action?.skill?.id || 'An action';
  return `${what} (${who}): ${STATUS_WORDS[item?.status] || item?.status}`;
}

/** What one item's `action` must be (spec §8.2): exactly one of a connector call or a skill run, each complete enough
 * that the approval covers a real payload. Returns a sentence, or null when the action is good. An item drafted any
 * other way could be approved while covering nothing it could later send. */
export function itemActionProblem(action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) return 'An outbox item names one thing to do: a connector call or a skill.';
  const keys = Object.keys(action);
  if (keys.length !== 1 || (keys[0] !== 'connector' && keys[0] !== 'skill')) return 'An outbox item does one thing: it names a `connector` call or a `skill`, not both and not anything else.';
  if (keys[0] === 'connector') {
    const c = action.connector;
    if (!c || typeof c !== 'object' || Array.isArray(c)) return 'A connector call is an object naming the connector, the tool and its arguments.';
    if (typeof c.id !== 'string' || !c.id.trim()) return 'A connector call names the connector.';
    if (typeof c.tool !== 'string' || !c.tool.trim()) return 'A connector call names the tool.';
    if (c.args !== undefined && (typeof c.args !== 'object' || c.args === null || Array.isArray(c.args))) return 'A connector call\'s arguments are a list of names and values.';
    return null;
  }
  const s = action.skill;
  if (!s || typeof s !== 'object' || Array.isArray(s)) return 'A skill action names the skill, its version and its parameters.';
  if (typeof s.id !== 'string' || !s.id.trim()) return 'A skill action names the skill: its action, or `service:action`.';
  if (!Number.isInteger(s.version) || s.version < 1) return 'A skill action names the version you approved: a new version asks again.';
  if (s.params !== undefined && (typeof s.params !== 'object' || s.params === null || Array.isArray(s.params))) return 'A skill action\'s parameters are a list of names and values.';
  if (s.service !== undefined && typeof s.service !== 'string') return 'A skill action may name the service it belongs to, as a word.';
  if (s.botId !== undefined && typeof s.botId !== 'string') return 'A skill action may name the bot that opens it, as a word.';
  return null;
}

/** A new draft's shape, so the server and the demo write the same fields. `payloadHash` is not set here: it is taken
 * over the account, the call and every parameter by `src/outbox.js`, which has the canonical JSON encoder. */
/** A new item. It starts as a draft unless the caller names another open status: a restore or a test may need an item
 * that is already approved or scheduled, and a status outside the chain is never accepted. */
export function draftItem({goalId, lane, account, action, title = '', preview = '', status = 'draft', botId = null, now = Date.now(), makeId}) {
  return {
    id: makeId(),
    goalId, lane, account, action,
    ...(typeof botId === 'string' && botId ? {botId} : {}),
    title: String(title).slice(0, 200),
    preview: String(preview).slice(0, 500),
    status: ITEM_STATUSES.includes(status) ? status : 'draft',
    fireAt: null,
    scheduledAt: null,
    sentAt: null,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
}

/** The sentence for an item that could not be sent, with the reason. Never claims it went out. */
export function failedLine(item, reason) {
  const what = item?.title || item?.actionTitle || 'It';
  return `${what} was not sent: ${String(reason || 'the app said no').slice(0, 300)}`;
}

/** The restart rule (spec §8.2, §9.4): an item still `sending` when the server comes back becomes `unknown`, is never
 * resent, and the owner is told. Returns the changed items, so the caller can say one line each. */
export function settleOnStart(items, {now = Date.now()} = {}) {
  const settled = [];
  for (const item of items || []) {
    if (item.status !== 'sending') continue;
    item.status = 'unknown';
    item.updatedAt = new Date(now).toISOString();
    item.unknownReason = 'the app stopped while this was being sent';
    settled.push(item);
  }
  return settled;
}

/** A restore's rule (spec §9.4): `sending` becomes `unknown`; `scheduled` goes back to `approved` with its timer
 * cancelled; drafts stay drafts. Returns what changed. */
export function settleRestored(items) {
  const changed = [];
  for (const item of items || []) {
    if (item.status === 'sending') { item.status = 'unknown'; item.timerId = null; changed.push(item); }
    else if (item.status === 'scheduled') { item.status = 'approved'; item.fireAt = null; item.timerId = null; changed.push(item); }
  }
  return changed;
}
