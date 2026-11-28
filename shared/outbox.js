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

/** A lane's settings, read with the defaults applied. `gap` is `{minMs, maxMs}`, kept in bounds and in order, so a
 * hand-edited blueprint cannot make a gap of zero or a window whose max is below its min. Reading an already-normalised
 * lane gives the same lane back, key included, so a caller may pass either shape. */
export function laneSettings(goal, laneKey) {
  const lane = goal?.lanes?.[laneKey] || (Array.isArray(goal?.lanes) ? goal.lanes.find(l => (l.key || l.name) === laneKey) : null) || {};
  const gap = lane.gap || {};
  const minMs = Math.max(MIN_GAP_MS, isTime(gap.minMs) ? gap.minMs : DEFAULT_GAP.minMs);
  const maxMs = Math.max(minMs, isTime(gap.maxMs) ? gap.maxMs : Math.max(DEFAULT_GAP.maxMs, minMs));
  const cap = clamp(Number.isInteger(lane.cap) ? lane.cap : DEFAULT_CAP, 0, MAX_CAP);
  return {
    key: typeof lane.key === 'string' && lane.key ? lane.key : laneKey,
    account: typeof lane.account === 'string' ? lane.account : null,
    channel: typeof lane.channel === 'string' ? lane.channel : null,
    gap: {minMs, maxMs},
    cap,
    startAfter: lane.startAfter === 'now' ? 'now' : 'approval',
    quiet: lane.quiet && typeof lane.quiet === 'object' ? lane.quiet : null,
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

/** How many items this lane has scheduled or sent in the last 24 hours. `scheduled` counts, so approving five at once
 * spends five of the day's cap (spec §8.3: with `startAfter: now` it counts at once). */
export function sentToday(items, laneKey, {now = Date.now()} = {}) {
  const since = now - DAY_MS;
  return (items || []).filter(item => item.lane === laneKey && ['scheduled', 'sending', 'sent', 'unknown'].includes(item.status) && Date.parse(item.scheduledAt || item.sentAt || '') >= since).length;
}

/** Why a new slot cannot be taken now, or null. The order is the order the card explains: paused, then out of cap,
 * then quiet hours. `inQuiet` is passed in (the caller reads `shared/quiet-hours.js`), so this module stays free of
 * the clock's time zone. */
export function laneHold(lane, items, {now = Date.now(), inQuiet = false} = {}) {
  const settings = lane?.gap ? lane : laneOf(lane);
  if (settings.paused) return 'paused';
  if (sentToday(items, settings.key ?? lane.key, {now}) >= settings.cap) return 'cap';
  if (inQuiet) return 'quiet';
  return null;
}

/** The refusal sentence for a lane hold, in the owner's words. Tested strings: a plan quotes these. */
export const LANE_HOLD_WORDS = {
  paused: 'This lane is paused, so nothing went out.',
  cap: 'This lane has sent all it may today, so nothing went out.',
  quiet: 'This lane is in its quiet hours, so nothing went out.',
};

/** One line for the chat when an item waits or cannot go. `account` and `channel` are named, because a lane is per
 * account and channel and the owner needs to know which one was held. */
export function laneLine(lane, item, reason) {
  const who = lane?.account || lane?.channel || 'this lane';
  return `${LANE_HOLD_WORDS[reason] || LANE_HOLD_WORDS.paused} (${who})`;
}

/** The items of one batch card, in the order they will go out. Drafts and approved items only: a `sending` or
 * `unknown` item is not something a batch can approve, and a `sent` one is done. */
export function batchOf(items, {lane = null, limit = MAX_BATCH} = {}) {
  // Oldest first. Two made in the same turn share a timestamp, and the list's own order is the order they were made in,
  // so a tie keeps it rather than sorting on the id (which would put them in an order the owner never saw).
  return (items || [])
    .filter(item => OPEN_STATUSES.includes(item.status) && (lane === null || item.lane === lane))
    .sort((a, b) => Date.parse(a.createdAt || '') - Date.parse(b.createdAt || ''))
    .slice(0, limit);
}

/** The card a batch shows: each item with its own Approve, Edit or Drop, plus Approve all. Returns the pure view model
 * the UI renders, so the same shape serves the server and the demo. */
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
    items: chosen.map(item => ({id: item.id, lane: item.lane, title: item.title || item.actionTitle || '', preview: item.preview || '', status: item.status, fireAt: item.fireAt || null})),
    answers: ITEM_ANSWERS,
    approveAll: true,
  };
}

/** What an answer to one item means. `approve` schedules it (or leaves it approved when the lane starts on approval),
 * `edit` sends it back to draft so the changed payload is approved again, `drop` cancels it. Answers that do not fit
 * the item's status are refused with one sentence. */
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
  if (answer === 'approve') return {status: 'approved', approvedAt: new Date(now).toISOString()};
  if (answer === 'edit') return {status: 'draft', editedAt: new Date(now).toISOString()};
  return {status: 'cancelled', cancelledAt: new Date(now).toISOString()};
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
export function draftItem({goalId, lane, account, action, title = '', preview = '', status = 'draft', now = Date.now(), makeId}) {
  return {
    id: makeId(),
    goalId, lane, account, action,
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
