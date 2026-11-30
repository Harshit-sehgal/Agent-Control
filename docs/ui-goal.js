/** The goal page and its cards, as pure view models.
 *
 * Spec §13.1: a goal's page lives on its group's profile and shows its Brief, Metrics, Ceilings, Records, Outbox and
 * Timers; the group chat carries the outbox cards and the timer lines. Pure and browser-safe, so Node tests import it and
 * the Pages demo renders the same rows (spec §13.2).
 *
 * Every number here is code-computed. Nothing on this page is a model's arithmetic, and a marked record field says so
 * rather than showing its value as if the owner wrote it.
 */
import {ceilingsOf, budgetLeft, CEILING_BACKSTOP, MAX_GOAL_BOTS} from './goals.js?v=19b9c7228d';
import {laneSettings, STATUS_WORDS, batchOf} from './outbox.js?v=19b9c7228d';
import {isMarked, markedFields, NOTES} from './records-rules.js?v=19b9c7228d';

const MIN = 60000, HOUR = 3600000, DAY = 86400000;

/** "in 5 minutes", "in 2 hours", "due now", "5 minutes ago": the words a countdown and a queue show. Pure. */
export function inWords(whenMs, now = Date.now()) {
  const ms = Number(whenMs) - Number(now);
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'due now';
  const unit = ms >= DAY ? [DAY, 'day'] : ms >= HOUR ? [HOUR, 'hour'] : [MIN, 'minute'];
  const n = Math.round(ms / unit[0]);
  return `in ${n} ${unit[1]}${n === 1 ? '' : 's'}`;
}
export const agoWords = (whenMs, now = Date.now()) => {
  const ms = Number(now) - Number(whenMs);
  return Number.isFinite(ms) && ms > 0 ? `${inWords(now - ms, now).replace(/^in /, '')} ago` : '';
};

/** One goal, with its group's bots, its ceilings and the day's budget: what the page needs in one object. */
export function goalView(state, goalId, {now = Date.now()} = {}) {
  const goal = (state?.goals || []).find(g => g.id === goalId) || null;
  if (!goal) return null;
  const group = (state?.groups || []).find(g => g.id === goal.groupId) || null;
  const day = String(new Date(now).toISOString()).slice(0, 10);
  const used = goal.byDay?.[day] || {modelRuns: 0, tokens: 0};
  const items = (state?.outboxItems || []).filter(i => i.goalId === goalId);
  const timers = (state?.tasks || []).filter(t => t.kind === 'timer' && t.payload?.goalId === goalId);
  return {
    id: goal.id,
    goal,
    group,
    // The team, with what a page needs to show: its job, whether it leads, and — for the owner — the bots in other groups
    // a goal could take, since a bot works in one goal at a time and moving it is that owner's tap (spec §9.2).
    bots: (group?.bots || []).map(b => ({id: b.id, name: b.name, job: String(b.instructions || '').slice(0, 120), isLead: b.settings?.lead === true || goal.leadBotId === b.id})),
    movable: (state?.groups || []).filter(g => g.id !== goal.groupId).flatMap(g => (g.bots || []).map(b => ({id: b.id, name: b.name, from: g.name || g.id}))).slice(0, 100),
    ceilings: ceilingsOf(goal),
    budget: budgetLeft(goal, used),
    used,
    items,
    timers,
    records: state?.goalRecords?.[goalId] || {},
    lanes: Object.fromEntries(Object.keys(goal.lanes || {}).map(k => [k, laneSettings(goal, k)])),
    standupKey: `goal:${goal.id}:standup`,
    // The free changes the last stand-up made, each with whether Undo is still the owner's to take (spec §10.2 step 6).
    freeChanges: freeChangeRows(goal),
    counts: {records: Object.values(state?.goalRecords?.[goalId] || {}).reduce((n, rows) => n + (Array.isArray(rows) ? rows.length : 0), 0), outbox: items.length},
  };
}

/** The free changes the goal has made, newest first, as rows with an Undo where one is still allowed: a change is never
 * undone once the owner has applied something over the same field, and a change already undone offers nothing. */
export function freeChangeRows(goal, {limit = 20} = {}) {
  const all = Object.values(goal?.freeChanges || {});
  return all.slice(-limit).reverse().map(c => ({
    id: c.id,
    what: String(c.reason || c.label || c.path || 'A change').slice(0, 200),
    when: String(c.at || '').slice(0, 16).replace('T', ' '),
    undo: !c.undoneAt && !c.undoneByOwner,
  }));
}

/** The metrics row: the goal's target and what the records say, in code. `have` is the record count for the metric's
 * name when the caller maps it, so a page never asks a model to count. */
export function metricRows(goal, have = {}, {now = Date.now()} = {}) {
  return (goal?.metrics || []).map(m => {
    const n = Number(have?.[m.name] ?? 0);
    return {...m, have: Number.isFinite(n) ? n : 0, of: m.target ? `${Number.isFinite(n) ? n : 0} of ${m.target}${m.unit ? ` ${m.unit}` : ''}` : `${Number.isFinite(n) ? n : 0}${m.unit ? ` ${m.unit}` : ''}`};
  });
}

/** Each ceiling as a row the page can show and edit. A ceiling with a backstop names it, so the owner sees the limit. */
export function ceilingRows(goal) {
  const c = ceilingsOf(goal);
  // A `minutes` ceiling's value and its backstop are both shown in minutes, so the page never mixes milliseconds with them.
  const scale = name => (name === 'minGapMs' ? 1 / 60000 : 1);
  const row = (name, label, kind, hint = '') => ({name, label, value: c[name], kind, hint, editable: true,
    ...(CEILING_BACKSTOP[name] !== undefined ? {max: Math.round(CEILING_BACKSTOP[name] * scale(name))} : {}),
    ...(name === 'bots' ? {max: MAX_GOAL_BOTS} : {}),
    // The value as the page shows it, so a caller never has to know a field is in milliseconds.
    ...(kind === 'minutes' ? {shown: Math.round(Number(c[name]) / 60000)} : {})});
  return [
    row('bots', 'Bots', 'number', 'How many bots may work this goal.'),
    row('modelRunsPerDay', 'Model runs a day', 'number', 'Every model call counts.'),
    row('tokensPerDay', 'Tokens a day', 'number', ''),
    row('actionsPerLanePerDay', 'Actions a lane a day', 'number', 'A send, a post or a connector write.'),
    row('minGapMs', 'Shortest gap in a lane', 'minutes', 'A lane never sends faster than this.'),
    row('quietHours', 'Quiet hours', 'quiet', 'Nothing goes out inside this window.'),
    row('sendWithoutAsking', 'Send without asking', 'switch', 'Off by default, whatever Hands-off says.'),
    row('signedInPagesAsImages', 'Signed-in pages as images', 'switch', 'Off by default: a screenshot sends private data to the model provider.'),
  ];
}

/** The outbox, in the order the items were made: each with its status in words, its lane, and what the page may offer.
 * An `unknown` item is the owner's to check, never to approve again (spec §8.2). */
export function outboxRows(view, {now = Date.now()} = {}) {
  return (view?.items || []).map(item => {
    const lane = item.lane ? laneSettings(view.goal, item.lane) : null;
    const who = lane?.account || lane?.channel || item.lane || '';
    const open = ['draft', 'approved', 'scheduled'].includes(item.status);
    return {
      id: item.id,
      title: item.title || 'An action',
      lane: who,
      status: item.status,
      words: STATUS_WORDS[item.status] || item.status,
      when: item.fireAt ? inWords(Date.parse(item.fireAt), now) : '',
      canApprove: item.status === 'draft',
      canSendNow: ['approved', 'scheduled'].includes(item.status),
      canEdit: item.status === 'draft',
      canDrop: open,
      ...(item.status === 'unknown' ? {warning: item.unknownReason || 'It may have gone out; check before sending it again.'} : {}),
      ...(item.error && item.status === 'failed' ? {warning: item.error} : {}),
      ...(item.result?.url ? {link: item.result.url} : {}),
    };
  });
}

/** The goal's daily stand-up: on while its schedule waits (when, in which zone, how soon), off otherwise. The group
 * chat's stand-up line and the goal page both read it, so they never disagree. */
export function standupState(state, goalId, now = Date.now()) {
  const task = (state?.tasks || []).find(t => t.payload?.standupGoal === goalId && ['queued', 'paused'].includes(t.status)) || null;
  return task ? {on: true, time: task.payload?.at || '', tz: task.payload?.tz || 'UTC', next: inWords(Date.parse(task.runAt || task.payload?.nextAt || ''), now)} : {on: false};
}

/** The stand-up in words: "Stand-up daily at 09:00 UTC, next in 3 h", or that it is off. */
export const standupWords = st => (st?.on ? `Stand-up daily at ${st.time || '09:00'} ${st.tz || 'UTC'}${st.next ? `, next ${st.next}` : ''}` : 'The daily stand-up is off');

/** The batch card one lane would show: "3 drafts for sales@studio.test", with each item's own answers. */
export const outboxCard = (view, {lane = null} = {}) => {
  const items = batchOf(view?.items || [], {lane});
  if (!items.length) return null;
  const who = [...new Set(items.map(i => laneSettings(view.goal, i.lane).account || laneSettings(view.goal, i.lane).channel || i.lane).filter(Boolean))];
  return {kind: 'outbox-batch', lane, title: `${items.length} draft${items.length === 1 ? '' : 's'} for ${who.join(', ') || 'this goal'}`, items: items.map(i => ({id: i.id, title: i.title, lane: i.lane})), answers: ['approve', 'edit', 'drop'], approveAll: true};
};

/** A goal's timers: a countdown, the account it will act in, and its three controls. A timer due now says so. */
export function timerRows(state, goalId, {now = Date.now()} = {}) {
  const goal = (state?.goals || []).find(g => g.id === goalId) || null;
  return (state?.tasks || [])
    .filter(t => t.kind === 'timer' && t.payload?.goalId === goalId && ['queued', 'paused'].includes(t.status))
    .sort((a, b) => Date.parse(a.runAt || 0) - Date.parse(b.runAt || 0))
    .map(t => {
      const at = Number(t.payload?.timer?.at) || Date.parse(t.runAt || '') || null;
      const itemId = t.payload?.timer?.then?.outbox || null;
      const item = itemId ? (state.outboxItems || []).find(i => i.id === itemId) : null;
      const lane = item?.lane && goal ? laneSettings(goal, item.lane) : null;
      return {
        id: t.id,
        label: t.payload?.timer?.label || 'A timer',
        at,
        countdown: t.status === 'paused' ? 'held by the kill switch' : inWords(at, now),
        account: lane?.account || lane?.channel || '',
        itemId,
        actions: ['now', 'cancel', 'edit'],
      };
    });
}

/** One collection's rows, with each row's marked fields named so the page never shows an outside value as the owner's. */
export function recordRows(view, collection) {
  const rows = view?.records?.[collection] || [];
  return (Array.isArray(rows) ? rows : []).map(row => ({...row, marked: isMarked(row) ? markedFields(row) : []}));
}

/** The collections a goal keeps, notes last: what the Records tab lists. */
export function recordCollections(view) {
  return [...Object.keys(view?.records || {}).filter(k => k !== NOTES), ...(view?.records?.[NOTES] ? [NOTES] : [])];
}

/** The goal templates the install sheet offers: the four built-ins, each with its blanks, so one card installs it
 * (spec §10.3). A caller passes what `GET /api/goal-templates` returned. */
export function templateRows(templates) {
  return (templates?.builtIn || []).map(t => ({
    name: t.name,
    title: t.title,
    about: t.about,
    blanks: t.blanks || [],
    powers: t.powers || [],
  }));
}

/** The blueprint's kept versions, newest first, each restorable in one tap (spec §13.1, §10.2 step 6). */
export function versionRows(view) {
  const versions = Array.isArray(view?.goal?.versions) ? view.goal.versions : [];
  return versions.slice(-50).reverse().map(v => ({
    version: v.version,
    at: v.at,
    words: `Version ${v.version}`,
    restore: true,
  }));
}

/** A goal's lanes, each with the Pause control the spec names on the outbox line (spec §8.3). */
export function laneRows(view) {
  return Object.entries(view?.lanes || {}).map(([key, lane]) => ({
    key,
    account: lane.account || lane.channel || key,
    paused: lane.paused === true,
    words: lane.paused ? 'Paused' : 'Running',
    action: lane.paused ? 'resume' : 'pause',
  }));
}

/** The controls a goal's own page offers: the stand-up's on/off and where it lives, in the spec's words. */
export const GOAL_CONTROLS = {
  standup: 'You can move it or turn it off.',
  pauseLane: 'Pause lane',
  resumeLane: 'Start lane again',
};

/** The goal's status line: its own words, never a model's arithmetic. */
export function goalStatusLine(view) {
  if (!view) return '';
  const {goal, budget} = view;
  const state = goal.status === 'active' ? 'running' : goal.status;
  const left = budget.out ? 'its budget is spent' : `${budget.modelRuns} model runs left today`;
  return `${goal.title}: ${state}, ${left}.`;
}

/* The blueprint change card lives in `shared/blueprints.js`, beside the sorting it reads, so the lead's block can build
 * one without this module and without a cycle. It is re-exported here for callers that already import the goal page. */
export {blueprintCard} from './blueprints.js?v=19b9c7228d';
