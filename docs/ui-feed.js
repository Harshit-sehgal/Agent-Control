/** The conversation feed: what a bot chat or a thread shows, in order, as plain
 * entries the renderer turns into markup. Pure functions from the stored
 * snapshot, with no DOM and no globals, so Node tests import them directly
 * (tests/ui-feed.test.js).
 *
 * The chat log holds every line a run wrote, helpers' lines included. The chat
 * shows only what the owner needs: their own lines, each final answer, one line
 * per run that keeps updating ("Checking with Scout", then "Ranker messaged
 * Atlas") and opens the hops, the cards that wait on the owner, and a failure that
 * ended a run. What a bot read, which connector it used, and the lines a page or
 * connector call left on the way are stored but not shown (tests/clean-feed.test.js). */
import {handoffs, hopLine, progressPill} from './ui-company.js?v=1abee1bdb6';
import {isRunNote, runBelongsToChat} from './ui-model.js?v=1abee1bdb6';
import {connectorLine, modelLimitLine} from './ui-connect-model.js?v=1abee1bdb6';
import {setupCardOf, setupDone} from './setup.js?v=1abee1bdb6';
import {requestOfMessage} from './bot-browser.js?v=1abee1bdb6';
import {attachmentRefs, isImage, sizeLabel} from './attachments.js?v=1abee1bdb6';
import {esc, icon} from './ui-kit.js?v=1abee1bdb6';
import {inWords} from './ui-goal.js?v=1abee1bdb6';
import {laneSettings, actionWords} from './outbox.js?v=1abee1bdb6';

const isActive = status => status === 'queued' || status === 'running';
const isAwaiting = status => String(status || '').startsWith('awaiting');
// These carry their own words and buttons (a note, a card), so a pill would repeat them.
const NO_PILL = new Set(['awaiting_ask', 'awaiting_limit', 'awaiting_plan', 'awaiting_checkpoint', 'failed', 'cancelled', 'interrupted']);

/* The lines a page or connector call leaves on its way (shared/bot-browser.js, shared/connectors.js write them
 * with no kind). The bot's answer says what came of it, so the chat does not repeat them. */
const CHATTER = [
  / already has that page, so it was not opened again\.$/,
  / asked for (another|a) web page, but /,
  / asked to use a connector( again)?, but /,
  / asked to use a connector and to open a web page in one reply\./,
  / asked for a connector called "/,
  / has no tool called "/,
  /^Passing this (to the group|through \d+ bot)/,
];
const DONE_NOTE = /^Done in \d+ step\(s\)\.$/;

/** True for a stored line the chat does not show. `declined` is the set of proposed-change ids the owner declined on this
 * device (`ac-blueprint-declined`): passed in, never read here, so this module stays pure. */
function quiet(m, run, state, declined = null) {
  // A bot's working step (it went to fetch pages) is covered by the run's live line; only answers show.
  if (m.role === 'bot') return Boolean(m.step);
  if (m.role !== 'system') return false;
  // A proposed change the owner declined leaves the log, like an answered ask: the proposal was answered, so the card
  // stops asking. `shared/ui-conversation.js` writes the decline on this device, and this is the read that honours it.
  if (m.kind === 'blueprint' && declined?.has?.(String(m.id))) return true;
  // An ask is a card only while it waits; once answered (or gone) it leaves the chat, and the work goes on.
  if (m.kind === 'ask') return (state?.asks || []).find(a => a.id === m.askId)?.status !== 'pending';
  // A page request is a card while it waits on a person: for their Allow, or for the account's sign-in (a held page shows
  // its own `signin` label and says why it is waiting). A bot-to-bot message lives behind the run's line.
  if (m.kind === 'browser') return !['pending', 'signin'].includes(requestOfMessage(state, m.id)?.status);
  if (m.kind === 'browser-result' || m.kind === 'peer') return true;
  // A send held for Undo, and what became of it, are the owner's to see; every other connector line is not.
  if (m.kind === 'connector' || m.kind === 'connector-error') return !(m.undoUntil || m.activityId || String(m.id).startsWith('send-'));
  if (m.kind) return false;
  if (CHATTER.some(re => re.test(String(m.text || '')))) return true;
  if (m.runId && m.id === `${m.runId}-completed`) return DONE_NOTE.test(String(m.text || '')) || run?.status === 'completed';
  // "Waiting for the page to come back" only matters while the run still waits (it carries Stop).
  if (m.runId && m.id === `${m.runId}-awaiting_browser`) return run?.status !== 'awaiting_browser';
  return false;
}

/** The runs that belong to one chat, oldest first. */
export function runsOfChat(state, key) {
  return (state?.groupRuns || []).filter(run => runBelongsToChat(run, key))
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
}

function pillEntry(run, state) {
  // A run that stopped at a card or a failure keeps its hops behind one muted line; the card says the rest.
  const pill = NO_PILL.has(run.status) ? hopLine(run, state) : progressPill(run, state), passed = handoffs(run);
  // A bot that answered in its own chat messaged no one: no line.
  if (pill?.done && !passed.length) return null;
  return pill ? {kind: 'pill', run, pill, handoffs: passed} : null;
}

/** `items` is `timeline()`'s output for the chat; `key` is the chat key (a bot id,
 * or `team-<threadId>`). `now` is the clock a held send's Undo window is read against. `declined` is the proposed-change ids
 * the owner declined on this device, which leave the log like an answered ask. Entries: day, me, bot, offjob, note,
 * browser, ask, guard, pill, limit, connector, model-limit, setup, no-model, offline, blueprint. */
export function feed({items = [], state, key, now = Date.now(), declined = null}) {
  const runs = runsOfChat(state, key), byId = new Map(runs.map(run => [run.id, run]));
  const lastLine = new Map(), lastNote = new Map();
  // What the chat does not show is dropped first, so it can neither take a run's buttons nor be the last line.
  items = items.filter(item => item.kind !== 'message' || !quiet(item.message, byId.get(item.message?.runId), state, declined));
  items.forEach((item, index) => {
    const m = item.message;
    if (item.kind !== 'message' || !m?.runId) return;
    if (m.role === 'bot') lastLine.set(m.runId, index);
    // A browser-written line (`origin: 'browser'`, shared/chats.js) carries no run's buttons, so it is never the note.
    if (isRunNote(m) && m.origin !== 'browser') lastNote.set(m.runId, m.id);
  });
  // The runaway guard speaks once in Atlas's chat; only its newest line still asks.
  const lastGuard = items.map(item => item.message).filter(m => m?.kind === 'guard').at(-1)?.id;
  // Only a run where another bot took a turn has lines to fold away.
  const folded = new Set(runs.filter(run => handoffs(run).length > 0 || new Set(run.recipients).size > 1).map(run => run.id));
  const placed = new Set(), out = [];
  items.forEach((item, index) => {
    if (item.kind === 'day') return out.push({kind: 'day', at: item.at});
    const m = item.message, run = m.runId ? byId.get(m.runId) : null;
    // A bot made for the run is said first; the run's line ("Scout messaged Atlas") comes after it.
    if (run && !placed.has(run.id) && !(m.role === 'system' && m.kind === 'bot-created')) {
      placed.add(run.id);
      const entry = pillEntry(run, state);
      if (entry) out.push(entry);
    }
    if (m.role === 'user') return out.push({kind: 'me', message: m});
    if (m.role === 'system') {
      // Only a line the server (or the Pages engine) wrote paints a card; a browser-written one is a plain note.
      if (m.kind === 'browser') return m.origin === 'browser' ? undefined : out.push({kind: 'browser', message: m});
      // The card reads its status from state.asks, so it needs no pill: it carries the asking bot's waiting face.
      if (m.kind === 'ask') return out.push({kind: 'ask', message: m});
      // The paused run's own card says this, so its note line would say it twice.
      if (m.kind === 'limit') return;
      // What a connector read or did (and a send held for Undo), and the line a usage limit leaves with its Switch button.
      if (m.kind === 'connector' || m.kind === 'connector-error') return out.push({kind: 'connector', message: m, line: connectorLine(m, {state, items, now})});
      // A bot's proposed settings change, with its Apply button; only a server-written line carries one.
      if (m.kind === 'setup') { const card = m.origin === 'browser' ? null : setupCardOf(m); return out.push({kind: 'setup', message: m, card, done: setupDone(state, card)}); }
      // Only opens a Settings page, so a line the browser wrote may carry it.
      if (m.kind === 'no-model') return out.push({kind: 'no-model', message: m});
      // A send that never reached the server: Retry sends the owner's message just before it, until they say more.
      if (m.kind === 'offline') {
        const before = items.slice(0, index).reverse().find(earlier => earlier.kind === 'message' && earlier.message?.role === 'user');
        const later = items.slice(index + 1).some(next => next.kind === 'message' && next.message?.role === 'user');
        return out.push({kind: 'offline', message: m, retry: !later && before ? before.message.text : ''});
      }
      if (m.kind === 'model-limit') return out.push({kind: 'model-limit', message: m, line: modelLimitLine(m, {state})});
      if (m.kind === 'guard') return out.push({kind: 'guard', message: m, open: m.id === lastGuard && Boolean(state?.guard?.paused)});
      // What a memory pass learned from a correction, with its Undo (server-written only: shared/chats.js).
      if (m.kind === 'learned') return out.push({kind: 'learned', message: m});
      // A lead's proposed change to the team: the diff card, with Apply, Edit and Decline (spec §10.2, §13.1).
      if (m.kind === 'blueprint') return out.push({kind: 'blueprint', message: m, card: m.card || null});
      if (!isRunNote(m)) return out.push({kind: 'note', message: m, run: null});
      if (run?.status === 'completed' && m.id === `${run.id}-completed`) return;
      return out.push({kind: 'note', message: m, run: run && lastNote.get(run.id) === m.id ? run : null});
    }
    if (m.kind === 'offjob') {
      // Anything said after it (the owner moved on, or the bot did it anyway) settles it.
      const answered = items.slice(index + 1).some(later => later.kind === 'message' && later.message.role !== 'system');
      return out.push({kind: 'offjob', message: m, open: !answered});
    }
    // A bot's message to another bot waits behind the run's line, whatever became of the run; so does every
    // line of a live run, and every line but the last of a finished one: only the final answer is a bubble.
    if (m.toBotId && m.toBotId !== 'None') return;
    if (run && folded.has(run.id) && (isActive(run.status) || run.status === 'awaiting_browser' || (run.status === 'completed' && index !== lastLine.get(run.id)))) return;
    out.push({kind: 'bot', message: m});
  });
  for (const run of runs) {
    if (placed.has(run.id)) continue;
    const entry = pillEntry(run, state);
    if (entry && (isActive(run.status) || isAwaiting(run.status) || entry.pill.done)) out.push(entry);
  }
  const paused = runs.filter(run => run.status === 'awaiting_limit').at(-1);
  if (paused) out.push({kind: 'limit', run: paused});
  // A goal's outbox card and its timer lines sit in the group chat, in time order (spec §13.1). They are not messages, so
  // they are merged by their own time rather than appended: a countdown that was made an hour ago belongs an hour ago.
  return mergeGoalWork(out, state, key, now);
}

/** A goal's own feed lines for one chat: its batch card for the drafts waiting, and a line per waiting timer. Only the
 * goal's group chat shows them, and only while the group has a goal. */
export function goalEntries(state, key, now = Date.now()) {
  const group = (state?.groups || []).find(g => `team-${g.id}` === key) || null;
  const goal = group ? (state?.goals || []).find(g => g.groupId === group.id && g.status !== 'archived') || null : null;
  if (!goal) return [];
  const items = (state.outboxItems || []).filter(i => i.goalId === goal.id);
  // Only drafts wait for an answer: an approved or scheduled item has had its answer, so the card clears once the last
  // draft is answered (its timer line says when it goes out).
  const drafts = items.filter(i => i.status === 'draft');
  const entries = [];
  // Each item names the account and lane it goes out in, and what it does, not only the title its drafter wrote.
  const whereOf = item => {
    const lane = item?.lane ? laneSettings(goal, item.lane) : null;
    return {lane: item?.lane || '', account: item?.account || lane?.account || lane?.channel || ''};
  };
  if (drafts.length) {
    const names = [...new Set(drafts.map(i => whereOf(i).account || i.lane).filter(Boolean))];
    entries.push({
      kind: 'outbox', at: drafts[0].createdAt || new Date(now).toISOString(), goalId: goal.id,
      title: `${drafts.length} draft${drafts.length === 1 ? '' : 's'} for ${names.join(', ') || 'this goal'}`,
      items: drafts.map(i => ({id: i.id, title: i.title || 'An action', ...whereOf(i), does: actionWords(i.action)})),
    });
  }
  for (const t of state.tasks || []) {
    if (t.kind !== 'timer' || t.payload?.goalId !== goal.id || !['queued', 'paused'].includes(t.status)) continue;
    const item = items.find(i => i.id === t.payload?.timer?.then?.outbox) || null;
    entries.push({kind: 'timer', at: t.createdAt || t.runAt || new Date(now).toISOString(), timer: {id: t.id, label: t.payload?.timer?.label || 'A timer', countdown: inWords(Number(t.payload?.timer?.at), now), at: Number(t.payload?.timer?.at) || null, account: item ? whereOf(item).account : ''}});
  }
  // The stand-up's daily time, with Move or turn off: on when its schedule waits, off otherwise. It sits where the goal
  // began, so it does not jump to the bottom of the chat every day.
  const standup = (state.tasks || []).find(t => t.payload?.standupGoal === goal.id && ['queued', 'paused'].includes(t.status)) || null;
  entries.push({kind: 'standup', at: goal.createdAt || new Date(now).toISOString(), goalId: goal.id,
    standup: standup ? {on: true, time: standup.payload?.at || '', tz: standup.payload?.tz || 'UTC', next: inWords(Date.parse(standup.runAt || standup.payload?.nextAt || ''), now)} : {on: false}});
  return entries;
}

/** Merge a goal's own lines into a feed in time order, so a card does not jump to the bottom of a long chat. */
function mergeGoalWork(entries, state, key, now) {
  const extra = goalEntries(state, key, now);
  if (!extra.length) return entries;
  const at = entry => Date.parse(entry?.at || entry?.message?.at || '') || 0;
  const merged = [];
  let i = 0;
  for (const entry of extra) {
    while (i < entries.length && at(entries[i]) <= at(entry)) merged.push(entries[i++]);
    merged.push(entry);
  }
  while (i < entries.length) merged.push(entries[i++]);
  return merged;
}

/** The files on a message: a thumbnail for each image, a chip for each text
 * file. `srcOf(ref)` is where the file is read from (the server route, or the
 * demo's data URL); a file it cannot find shows its name with no link. Every
 * name is escaped, and only a same-origin path or an image/text data URL is
 * ever used as a link. */
const SAFE_SRC = /^(\/api\/attachments\/[a-z0-9-]+|data:(image\/(png|jpeg|webp|gif)|text\/(plain|markdown|csv)|application\/json);base64,[A-Za-z0-9+/=]+)$/;
export function fileStrip(files, srcOf = () => '') {
  const refs = attachmentRefs(files);
  if (!refs.length) return '';
  const items = refs.map(ref => {
    const raw = String(srcOf(ref) || ''), src = SAFE_SRC.test(raw) ? raw : '', name = esc(ref.name);
    if (isImage(ref.type) && src) return `<a class="cv-thumb" href="${esc(src)}" target="_blank" rel="noopener noreferrer" aria-label="Open ${name}"><img src="${esc(src)}" alt="${name}" loading="lazy" decoding="async"></a>`;
    const label = `${icon(isImage(ref.type) ? 'spark' : 'file', 15)}<span>${name}</span><small>${esc(sizeLabel(ref.size))}</small>`;
    return src ? `<a class="cv-file" href="${esc(src)}" download="${name}">${label}</a>` : `<span class="cv-file gone" title="This file is no longer kept">${label}</span>`;
  });
  return `<div class="cv-files">${items.join('')}</div>`;
}
