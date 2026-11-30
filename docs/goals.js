/** Goals: one goal is one group, with a brief, a lead, metrics and the ceilings only the owner may raise.
 *
 * Pure and browser-safe. `src/routes-goals.js` owns the routes and `src/goals.js` the counting; this module holds the
 * record shape, the ceiling rules and the stand-up's inside-data rule.
 *
 * Two rules decide almost everything here:
 * - **Only the owner raises a ceiling**, and never past a backstop (spec §9.3).
 * - **The stand-up is handed only inside data**: code-computed numbers, declared `enum` labels, counts, and notes
 *   with no outside mark. A marked note is only counted, never quoted (spec §9.2).
 */
import {MAX_RECORDS_PER_GOAL, NOTES, isMarked, insideValue, collectionShape, stats} from './records-rules.js?v=bbe810f3a5';

/** The most bots a goal may name. The app's own per-group cap, kept here so a ceiling can never pass it. */
export const MAX_GOAL_BOTS = 12;
/** The most goals one workspace may keep. */
export const MAX_GOALS = 20;
/** Blueprint versions kept per goal; the oldest are dropped first (spec §9.4). */
export const MAX_VERSIONS = 50;
/** The most timers a goal may have pending, and one bot within it (spec §8.1). */
export const MAX_TIMERS_PER_GOAL = 500;
export const MAX_TIMERS_PER_BOT = 50;
/** A timer's own bounds: 10 seconds to 30 days (spec §8.1). */
export const MIN_TIMER_MS = 10000;
export const MAX_TIMER_MS = 30 * 24 * 3600000;
/** The goal states. `paused` is what every goal comes back as after a restore (spec §9.4). */
export const GOAL_STATUSES = ['active', 'paused', 'archived'];

/** The hard ceiling every goal's ceilings are clamped under. A blueprint or a bot can never pass one of these, however
 * it asks: the runaway guard and the kill switch still hold over everything on top (spec §9.3). */
export const CEILING_BACKSTOP = {
  bots: MAX_GOAL_BOTS,
  modelRunsPerDay: 300,
  tokensPerDay: 5_000_000,
  actionsPerLanePerDay: 200,
  minGapMs: 15000,
  records: MAX_RECORDS_PER_GOAL,
  noteLines: 2000,
  timersPerGoal: MAX_TIMERS_PER_GOAL,
  timersPerBot: MAX_TIMERS_PER_BOT,
};

/** The ceilings a goal starts with. Sending without asking is off, whatever Hands-off says (spec §8.2, §16.2). */
export const DEFAULT_CEILINGS = {
  bots: 6,
  modelRunsPerDay: 100,
  tokensPerDay: 1_000_000,
  actionsPerLanePerDay: 10,
  minGapMs: 5 * 60000,
  accounts: [],
  connections: [],
  sites: [],
  modelTiers: [],
  quietHours: null,
  sendWithoutAsking: false,
  signedInPagesAsImages: false,
};

const isCount = value => Number.isInteger(value) && value >= 0;

/** One ceiling, clamped under its backstop. A value that is not a whole count keeps the default: a bad number never
 * silently widens a ceiling, and never narrows it to nothing either. */
export function ceilingValue(name, value, fallback) {
  if (name === 'sendWithoutAsking' || name === 'signedInPagesAsImages') return value === true;
  if (name === 'quietHours') return value && typeof value === 'object' && typeof value.from === 'number' && typeof value.to === 'number' ? {from: value.from, to: value.to} : null;
  if (Array.isArray(fallback)) return Array.isArray(value) ? value.map(v => String(v).slice(0, 200)).filter(Boolean).slice(0, 50) : fallback;
  if (!isCount(value)) return fallback;
  if (name === 'minGapMs') return Math.max(CEILING_BACKSTOP.minGapMs, value);
  return Math.min(CEILING_BACKSTOP[name] ?? value, value);
}

/** A goal's ceilings, with every field bounded. A goal saved before a ceiling existed reads the default for it. */
export function ceilingsOf(goal) {
  const given = goal?.ceilings || {};
  const out = {};
  for (const [name, fallback] of Object.entries(DEFAULT_CEILINGS)) out[name] = ceilingValue(name, given[name], fallback);
  return out;
}

/** Every ceiling that differs from its default, in the order the goal page shows them. Used by the log line and by
 * the card that says what a change would do. */
export function ceilingChanges(goal, next) {
  const before = ceilingsOf(goal), after = ceilingsOf({...goal, ceilings: {...(goal?.ceilings || {}), ...(next || {})}});
  const changed = [];
  for (const name of Object.keys(DEFAULT_CEILINGS)) {
    const a = JSON.stringify(before[name]), b = JSON.stringify(after[name]);
    if (a !== b) changed.push({name, from: before[name], to: after[name]});
  }
  return changed;
}

/** Whether a ceiling can still be raised: only by the owner, and never past its backstop. Returns the refusal
 * sentence, so a route and a card say the same words. */
export const CEILING_BACKSTOP_WORDS = {
  bots: `A goal may have at most ${MAX_GOAL_BOTS} bots.`,
  records: `A goal may keep at most ${MAX_RECORDS_PER_GOAL.toLocaleString('en-US')} records.`,
  noteLines: 'A goal\'s notebook may keep at most 2,000 lines.',
  timersPerGoal: `A goal may have at most ${MAX_TIMERS_PER_GOAL} timers waiting.`,
  timersPerBot: `A bot may have at most ${MAX_TIMERS_PER_BOT} timers waiting.`,
  modelRunsPerDay: `A goal may run at most ${CEILING_BACKSTOP.modelRunsPerDay} model runs a day.`,
  tokensPerDay: 'A goal may use at most 5,000,000 tokens a day.',
  actionsPerLanePerDay: `A lane may send at most ${CEILING_BACKSTOP.actionsPerLanePerDay} actions a day.`,
  minGapMs: 'A lane\'s gap may be no shorter than 15 seconds.',
};
export function refuseCeiling(name, value) {
  if (!(name in CEILING_BACKSTOP)) return null;
  const back = CEILING_BACKSTOP[name];
  if (name === 'minGapMs') return isCount(value) && value < back ? CEILING_BACKSTOP_WORDS.minGapMs : null;
  return isCount(value) && value > back ? CEILING_BACKSTOP_WORDS[name] || `That is above the most this ceiling allows (${back}).` : null;
}

/** A goal's record, in the shape spec §9.2 names. `blueprintVersion` is 0 until a blueprint is applied, so Phase 7
 * can add versions without moving this data. */
export function makeGoal({id, groupId, title, brief = '', leadBotId = null, metrics = [], deadline = null, now = new Date().toISOString(), ceilings = null}) {
  return {
    id, groupId,
    title: String(title ?? '').slice(0, 200),
    brief: String(brief ?? '').slice(0, 4000),
    leadBotId: leadBotId || null,
    metrics: (Array.isArray(metrics) ? metrics : []).slice(0, 20).map(m => ({
      name: String(m?.name ?? '').slice(0, 80),
      target: isCount(m?.target) ? m.target : null,
      unit: String(m?.unit ?? '').slice(0, 40),
    })).filter(m => m.name),
    deadline: typeof deadline === 'string' && !Number.isNaN(Date.parse(deadline)) ? deadline : null,
    status: 'active',
    // Every ceiling is read through its own bound, so a hand-edited backup (or a blueprint) can never set one past its
    // backstop on the way in (spec §9.3).
    ceilings: Object.fromEntries(Object.entries(DEFAULT_CEILINGS).map(([name, fallback]) => [name, ceilingValue(name, ceilings?.[name], fallback)])),
    blueprintVersion: 0,
    createdAt: now,
    updatedAt: now,
  };
}

/** Is the goal's group the one this chat belongs to? A goal runs in its group's chat and its own stand-up key. */
export function goalOfGroup(state, groupId) {
  return (state.goals || []).find(g => g.groupId === groupId) || null;
}

/** The goal a bot belongs to, or null. A bot belongs to at most one goal, so this is the `goalId` every run and model
 * call of that bot carries (spec §9.2). */
export function goalOfBot(state, botId) {
  for (const goal of state.goals || []) {
    const group = (state.groups || []).find(g => g.id === goal.groupId);
    if ((group?.bots || []).some(b => b.id === botId)) return goal;
  }
  return null;
}

/** Every bot id of a goal's group: the goal's roles (spec §9.2). */
export function goalBots(state, goal) {
  return ((state.groups || []).find(g => g.id === goal?.groupId)?.bots || []).map(b => b.id);
}

/** Can this bot be moved into a goal? At most one goal per bot (spec §9.2), and the target group must have room.
 * Returns the refusal, so the move route and a card say the same words. */
export const MOVE_REFUSALS = {
  taken: 'That bot already works in another goal. Move it out of that goal first.',
  full: `A goal may have at most ${MAX_GOAL_BOTS} bots.`,
  gone: 'That bot is no longer in its group.',
};
/** Is this group a goal's, with no room for one more bot? The goal's own "Bots" ceiling, which only the owner raises,
 * and never past `MAX_GOAL_BOTS`. Returns the refusal, or null when there is room (or the group is a plain team). */
export function goalFull(state, groupId) {
  const group = (state.groups || []).find(g => g.id === groupId);
  const goal = (state.goals || []).find(g => g.groupId === groupId) || null;
  const count = (group?.bots || []).length;
  if (goal && count >= MAX_GOAL_BOTS) return MOVE_REFUSALS.full;
  const cap = goal ? ceilingsOf(goal).bots : null;
  if (Number.isFinite(cap) && count >= cap) return `This goal's ceilings allow ${cap} bot${cap === 1 ? '' : 's'}. Raise "Bots" on the goal's page first.`;
  return null;
}
export function refuseMove(state, botId, toGroupId) {
  const group = (state.groups || []).find(g => g.id === toGroupId);
  if (!group) return MOVE_REFUSALS.gone;
  // The bot must exist somewhere: it is being moved into this goal's group, so it need not be there yet.
  const exists = (state.groups || []).some(g => (g.bots || []).some(b => b.id === botId));
  if (!exists) return MOVE_REFUSALS.gone;
  if (!(group.bots || []).some(b => b.id === botId)) { const full = goalFull(state, toGroupId); if (full) return full; }
  // A bot that already works in another goal's group stays there until the owner moves it out: one goal at a time, and the
  // move is that owner's tap. A bot already in this goal's group is no move at all.
  const current = goalOfBot(state, botId);
  if (current && current.groupId !== toGroupId) return MOVE_REFUSALS.taken;
  return null;
}

/** The stand-up's own chat key (spec §9.2). It is never the group chat, so a stand-up does not inherit the scouts'
 * marks (spec §2.2 item 17). */
export const standupKey = goalId => `goal:${goalId}:standup`;

/** The daily budget left for a goal, from the day's usage. `used` is `{modelRuns, tokens}`; the numbers are
 * code-computed, so they are inside data the stand-up may be handed. */
export function budgetLeft(goal, used = {}) {
  const ceilings = ceilingsOf(goal);
  const runs = Math.max(0, ceilings.modelRunsPerDay - (isCount(used.modelRuns) ? used.modelRuns : 0));
  const tokens = Math.max(0, ceilings.tokensPerDay - (isCount(used.tokens) ? used.tokens : 0));
  return {modelRuns: runs, tokens, out: runs === 0 || tokens === 0};
}

/** What one marked note contributes to the stand-up: a count, never its words. The sentence is the spec's
 * (".3 notes from runs that read outside pages"), and the stand-up shows it only when it is not zero. */
export function markedNoteLine(count) {
  if (!isCount(count) || count === 0) return '';
  return `${count} note${count === 1 ? '' : 's'} from runs that read outside pages`;
}

/** The stand-up's facts: inside data only (spec §9.2). Whatever is handed here is what a model sees, so this function
 * is the one place the rule is applied rather than trusted.
 *
 * Handed: code-computed record stats and declared `enum` group labels; outbox and timer counts; budget left; the
 * number of marked notes.
 * Not handed: anything from a marked row, a text or url label, a marked note\'s words, or a raw value that is not a
 * number, an enum or an aggregate. */
export function standupFacts({goal, records = [], counts = {}, used = {}, notes = [], blueprint = null} = {}) {
  const facts = {title: String(goal?.title ?? '').slice(0, 200), metrics: [], collections: [], counts: {}, budget: budgetLeft(goal, used), notes: {unmarked: [], markedCount: 0, line: ''}};
  // Codes-computed counts of whatever the caller says has happened: outbox, timers, runs, pages.
  for (const [name, value] of Object.entries(counts || {})) if (isCount(value)) facts.counts[String(name).slice(0, 40)] = value;
  // Records: a count, a sum, a median and enum labels. A text grouping is left out entirely rather than shown marked.
  for (const [collection, rows] of Object.entries(records || {})) {
    if (collection === NOTES) continue;
    const shape = collectionShape(blueprint, collection);
    const list = Array.isArray(rows) ? rows : [];
    // A number or integer field's sum and median are aggregates computed in code, so they are inside data.
    const agg = {};
    for (const field of Object.keys(shape.fields)) {
      if (shape.fields[field] !== 'number' && shape.fields[field] !== 'integer') continue;
      const s = stats(list, field);
      if (s.sum !== undefined) agg[field] = {sum: s.sum, median: s.median};
    }
    const labels = {};
    for (const [field, values] of Object.entries(shape.enums || {})) {
      const counts2 = {};
      for (const row of list) {
        const label = insideValue(shape, field, row?.[field]) === 'enum' ? row[field] : 'other';
        counts2[label] = (counts2[label] || 0) + 1;
      }
      if (Object.keys(counts2).length) labels[field] = counts2;
    }
    facts.collections.push({collection, count: list.length, ...(Object.keys(agg).length ? {numbers: agg} : {}), ...(Object.keys(labels).length ? {labels} : {})});
  }
  // Notes: an unmarked line is handed; a marked one is only counted.
  const lines = Array.isArray(notes) ? notes : [];
  for (const line of lines) {
    if (isMarked(line)) { facts.notes.markedCount += 1; continue; }
    if (facts.notes.unmarked.length < 20 && typeof line?.text === 'string') facts.notes.unmarked.push({at: String(line.at ?? '').slice(0, 40), text: line.text.slice(0, 500)});
  }
  facts.notes.line = markedNoteLine(facts.notes.markedCount);
  return facts;
}

/** The capability card's stable half (spec §4.3): what only the owner changes. The account names, the lanes and the
 * goal's own words. It goes in `tools`, a STABLE_KEYS entry, so it sits before the Anthropic cache breakpoint and must
 * never carry a number that changes on its own. */
export function capabilityCard(goal) {
  if (!goal) return null;
  const lanes = Object.keys(goal.lanes || {});
  const accounts = [...new Set(lanes.map(k => laneAccountOf(goal, k)).filter(Boolean))];
  return {
    goal: `You work the goal "${String(goal.title ?? '').slice(0, 120)}"${goal.brief ? `: ${String(goal.brief).slice(0, 400)}` : ''}.`,
    ...(accounts.length ? {accounts: `The accounts you act in: ${accounts.join(', ')}.`} : {}),
    ...(lanes.length ? {lanes: `You may send through: ${lanes.join(', ')}.`} : {}),
    ...(Array.isArray(goal.metrics) && goal.metrics.length ? {metrics: `Measured on: ${goal.metrics.map(m => `${m.name}${m.target ? ` (target ${m.target}${m.unit ? ` ${m.unit}` : ''})` : ''}`).join(', ')}.`} : {}),
    ...(Array.isArray(goal.playbooks) && goal.playbooks.length ? {playbooks: `Your playbooks: ${goal.playbooks.map(p => p.key || p.name).filter(Boolean).join(', ')}.`} : {}),
  };
}

/** One lane's account or channel, read without importing the outbox module (which imports this one). */
function laneAccountOf(goal, key) {
  const lane = goal?.lanes?.[key] || (Array.isArray(goal?.lanes) ? goal.lanes.find(l => (l.key || l.name) === key) : null) || {};
  return typeof lane.account === 'string' ? lane.account : (typeof lane.channel === 'string' ? lane.channel : '');
}

/** The card's volatile half (spec §4.3): the numbers that change on their own. It is deliberately not a STABLE_KEYS
 * entry, so it lands after the cache breakpoint. `used`, `counts` and `signedOut` are code-computed. */
export function goalHead(goal, {used = {}, counts = {}, signedOut = []} = {}) {
  if (!goal) return null;
  const ceilings = ceilingsOf(goal);
  const left = budgetLeft(goal, used);
  const parts = [];
  if (counts.outboxDrafts) parts.push(`${counts.outboxDrafts} draft${counts.outboxDrafts === 1 ? '' : 's'} wait for the owner`);
  if (counts.outboxUnknown) parts.push(`${counts.outboxUnknown} may have gone out`);
  if (counts.timersPending) parts.push(`${counts.timersPending} timer${counts.timersPending === 1 ? '' : 's'} wait`);
  const out = signedOut.filter(Boolean);
  if (out.length) parts.push(`${out.join(', ')} ${out.length === 1 ? 'is' : 'are'} signed out`);
  return {
    budget: `${left.modelRuns} model runs and ${left.tokens} tokens left today${left.out ? ' (out: nothing more runs until tomorrow or the owner raises it)' : ''}.`,
    ...(parts.length ? {headline: `Right now: ${parts.join('; ')}.`} : {}),
    ...(ceilings.sendWithoutAsking ? {} : {sending: 'Sending waits for the owner: this goal does not send without asking.'}),
  };
}

/** The next moment it is `hhmm` ("09:00") on the clock of `zone` (an IANA name; UTC when unusable), after `now`. A
 * daily schedule's first run, so a stand-up made at noon first runs tomorrow at nine, not at once. */
export function nextDailyAt(hhmm, now = Date.now(), zone = 'UTC') {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? ''));
  const want = m ? Math.min(23, Number(m[1])) * 60 + Math.min(59, Number(m[2])) : 540;
  let minute;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {timeZone: zone || 'UTC', hour: 'numeric', minute: 'numeric', hourCycle: 'h23'}).formatToParts(new Date(now));
    minute = Number(parts.find(p => p.type === 'hour')?.value) * 60 + Number(parts.find(p => p.type === 'minute')?.value);
  } catch { const d = new Date(now); minute = d.getUTCHours() * 60 + d.getUTCMinutes(); }
  let at = Math.floor(now / 60000) * 60000 + (want - minute) * 60000;
  while (at <= now) at += 24 * 3600000;
  return at;
}

/** Whether a goal counts as running: active, not archived, and holding no pause of its own. */
export const isActive = goal => goal?.status === 'active' || goal?.status == null;
