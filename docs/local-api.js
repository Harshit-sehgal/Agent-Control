/* Agent Control browser-local transport (used by the static GitHub Pages build).
 *
 * All data stays inside this browser via localStorage. The lifecycle rules are
 * not reimplemented here: they come from the same `workflow.js` + `core.js`
 * modules the Node server uses, so the demo and the real dashboard cannot drift.
 */
import {briefingMessage} from './briefing.js?v=bbe810f3a5';
import {laneSettings, batchCard, answerItem, editItem} from './outbox.js?v=bbe810f3a5';
import {emptyBlueprint, validateBlueprint, blueprintDiff, sortDiff, blueprintHash} from './blueprints.js?v=bbe810f3a5';
import {ceilingsOf, refuseCeiling, ceilingChanges, standupKey, refuseMove, goalFull} from './goals.js?v=bbe810f3a5';
import {intake} from './intake.js?v=bbe810f3a5';
import {BUILT_IN_GOAL_TEMPLATES, fillTemplate} from './goal-templates.js?v=bbe810f3a5';
import {publicProfile, cleanSkill} from './services.js?v=bbe810f3a5';
import {addTemplate, removeTemplate} from './templates.js?v=bbe810f3a5';
import {initialState, cleanText} from './core.js?v=bbe810f3a5';
import {migrate, addGroup, addBot, updateBot, updateGroup, removeBot, removeGroup, updateRetention} from './workflow.js?v=bbe810f3a5';
import {RETENTION_DEFAULTS} from './retention.js?v=bbe810f3a5';
import {enqueueTask, retryTask, cancelTask, fillScheduleZones} from './tasks.js?v=bbe810f3a5';
import {addChatMessages, clearChat, markLearned} from './chats.js?v=bbe810f3a5';
import {searchMessages, MAX_SEARCH_QUERY, SEARCH_RESULTS} from './message-search.js?v=bbe810f3a5';
import {publicMemory, rememberFromOwner, addRules, editRule, removeRule, bookKeyOfRule, forgetChat, forgetRulebook, botKey, COMPANY_KEY, setRuleEnabled, feedbackOn} from './memory.js?v=bbe810f3a5';
import {summonableGuests, chatKeyFor, chatIsBusy} from './coordination.js?v=bbe810f3a5';
import {createThread, titleFrom} from './threads.js?v=bbe810f3a5';
import {pauseAll, resumeGuard, noteBotWork, paused as botsPaused} from './runaway.js?v=bbe810f3a5';
import {simulateGroup} from './group-simulator.js?v=bbe810f3a5';
import {BUSY_STATUSES} from './run-state.js?v=bbe810f3a5';
import {botSettings} from './bot-settings.js?v=bbe810f3a5';
import {denyBrowserRequest} from './bot-browser.js?v=bbe810f3a5';
import {answerAsk, expireAsks, orphanAsks, setGrant, setAskBasics, setHandsOffOutside, restorePermissions} from './asks.js?v=bbe810f3a5';
import {applyPreset} from './presets.js?v=bbe810f3a5';
import {setLimits} from './limits.js?v=bbe810f3a5';
import {activityPage} from './activity-log.js?v=bbe810f3a5';
import {withLocalLock} from './locks.js?v=bbe810f3a5';
import {addWatch, setWatchOn, removeWatch, publicWatch} from './watches.js?v=bbe810f3a5';
import {base64Bytes, sniffType, cleanFileName, DEMO_MAX_FILE_BYTES, DEMO_MAX_STORED, MAX_FILE_BYTES} from './attachments.js?v=bbe810f3a5';
import {undoFreeChange, FREE_REFUSALS} from './free-changes.js?v=bbe810f3a5';

const KEY = 'agent-control-ghpages-v1';
const now = () => new Date().toISOString();
let dueDepth = 0;

async function read() {
  try {
    const value = localStorage.getItem(KEY);
    if (value) {
      const state = JSON.parse(value);
      // Always migrate: a stored version equal to SCHEMA_VERSION can still be
      // missing a field added later in the same version, and a legacy shape must
      // gain every collection the UI indexes into.
      if (state && typeof state === 'object' && Array.isArray(state.groups)) return migrate(state);
    }
  } catch { throw new Error('Browser storage is unavailable. Enable local storage to use this demo.'); }
  return migrate(initialState());
}
function save(state) {
  try { localStorage.setItem(KEY, JSON.stringify(state)); }
  catch { throw new Error('Unable to save browser-local data. Check available storage and private browsing settings.'); }
}
/** A due scheduled bot task runs through the same offline engine as a chat, so
 * both store the run, its lines and its record in the same places. */
async function runBotTask(state, t) {
  const {groupId, botId, message, label} = t.payload;
  const group = state.groups.find(g => g.id === groupId), bot = botId ? group?.bots.find(b => b.id === botId) : null;
  if (!group || (botId && !bot)) { t.status = 'cancelled'; t.lastError = 'That bot or group no longer exists.'; return; }
  const chatKey = botId || `team-${groupId}`;
  if (bot && !botSettings(bot).enabled) {
    addChatMessages(state, chatKey, [{role: 'system', text: `Scheduled task "${label}" skipped: ${bot.name} is switched off.`}], {trusted: true});
    return;
  }
  // A busy group is a delay, not a skipped task: refuse before writing the
  // "Scheduled task" line, so a wait does not read as work that happened.
  if (chatIsBusy(state.groupRuns, group, chatKey)) {
    throw Object.assign(new Error('A group run is already active. Wait or retry later.'), {status: 409});
  }
  // A timer is bot-initiated work: counted against the runaway guard, and skipped while bots are paused.
  if (noteBotWork(state, 'run').paused) {
    addChatMessages(state, chatKey, [{role: 'system', text: `Scheduled task "${label}" skipped: bots are paused.`}], {trusted: true});
    return;
  }
  addChatMessages(state, chatKey, [{role: 'system', text: `Scheduled task: ${message}`}], {trusted: true});
  try {
    // `started` skips the plan gate. Scheduling the task was the approval.
    // The daily briefing is given the workspace's facts as they are now, as on the server.
    const said = t.payload.brief === 'daily' ? briefingMessage(message, state) : message;
    await localRun(state, groupId, {message: said, directBotId: botId, chatKey, started: true});
  } catch (error) {
    addChatMessages(state, chatKey, [{role: 'system', text: `Scheduled task "${label}" did not run: ${error.message}`}], {trusted: true});
    throw error;
  }
}

/** First id a run mints is the id it was given, so starting a shown plan or
 * resuming a pause updates that record instead of forking a second one. */
function idFactory(preferred) {
  let used = false;
  return () => (!used && preferred ? (used = true, preferred) : crypto.randomUUID());
}

/** The API the offline simulator is allowed to call mid-run. It answers against
 * the in-memory state directly, never back through `localApi`: the state lock is
 * already held by the request that started the run, and a nested lock would
 * deadlock. Same reason the server runs its steps inside one store update. */
function runApi(state) {
  return async (url, method = 'POST', body = {}) => {
    let m;
    if ((m = url.match(/^\/api\/groups\/([a-z0-9-]+)\/bots\/([a-z0-9-]+)$/)) && method === 'PATCH') return updateBot(state, m[1], m[2], body);
    throw new Error(`Not available to a browser-local run: ${method} ${url}`);
  };
}

/** Store one run's emitted lines where the server stores them: the conversation
 * (`chats`) is what a reader sees, `groupMessages` is the run log the streaming
 * read returns. Only bot lines go in the log; a user line is already there. */
function storeRunLines(state, run, entries) {
  const key = run.chatKey || `team-${run.groupId}`;
  const log = (state.groupMessages[run.groupId] ??= []);
  for (const entry of entries) {
    const line = {id: entry.id || crypto.randomUUID(), runId: run.id, role: entry.role, senderId: entry.senderId, senderName: entry.senderName, toBotId: entry.toBotId, text: entry.text, at: entry.at || now(),
      // The cards a conversation draws (out of job, a hire, a limit, a setup change) carry their kind;
      // a plain reply's `handoff` kind is only the run log's.
      ...(entry.kind && entry.kind !== 'handoff' ? {kind: entry.kind} : {}), ...(entry.request ? {request: entry.request} : {}), ...(entry.botId ? {botId: entry.botId} : {}), ...(entry.mode ? {mode: entry.mode} : {}), ...(entry.setup ? {setup: entry.setup} : {}), ...(entry.askId ? {askId: entry.askId} : {})};
    if (line.role === 'bot') log.push({...line, kind: entry.kind});
    try { addChatMessages(state, key, [line], {trusted: true}); } catch { /* The conversation was removed mid-run. */ }
  }
  state.groupMessages[run.groupId] = log.slice(-300);
}

function upsertRun(state, run) {
  const i = state.groupRuns.findIndex(r => r.id === run.id);
  if (i === -1) state.groupRuns.unshift(run); else state.groupRuns[i] = run;
  state.groupRuns = state.groupRuns.slice(0, 100);
}

/** End the runs a chat is waiting on when that chat, bot or group goes away. */
function cancelRunsForChat(state, key, reason) {
  for (const run of state.groupRuns) {
    if (!BUSY_STATUSES.includes(run.status) || (run.chatKey || `team-${run.groupId}`) !== key) continue;
    run.status = 'cancelled'; run.completedAt = now(); run.checkpoint = null; run.error = reason;
    orphanAsks(state, ask => ask.runId === run.id);
  }
}

/** A run parked on an ask whose answer has come (or lapsed). The offline engine cannot open a page or
 * take a model turn, so the run ends here instead of resuming: a decline says what was declined, and an
 * allow says the demo cannot do it. The answer and any grant are recorded either way, like the server's. */
const DEMO_ALLOWED = {
  send: 'Allowed. This demo has no mail account, so nothing was sent; in the full app it goes out now.',
  post: 'Allowed. This demo has no browser, so nothing was posted; in the full app it is posted now.',
  spend: 'Allowed. This demo cannot pay, so no money moved; in the full app the payment goes ahead now.',
};
function settleParkedRun(state, runId, ask) {
  const run = state.groupRuns.find(r => r.id === runId);
  if (!run || run.status !== 'awaiting_ask') return;
  run.status = 'cancelled'; run.completedAt = now(); run.checkpoint = null; run.askIds = [];
  storeRunLines(state, run, [{id: crypto.randomUUID(), role: 'system', text: ask.status === 'declined'
    ? `The owner declined: ${ask.detail || ask.action}.`
    : DEMO_ALLOWED[ask.action] || 'This offline demo cannot open pages, so the run stopped here.'}]);
}

/** A goal as the app reads it: `publicGoal` in `src/routes-goals.js`, field for field, so a demo page and a server page
 * cannot disagree about what a goal has. The demo keeps its notebook on the goal itself, so `notes` reads the same way. */
function publicGoalHere(state, goal) {
  const group = (state.groups || []).find(g => g.id === goal.groupId) || null;
  const notes = Array.isArray(goal.notes) ? goal.notes : [];
  const items = (state.outboxItems || []).filter(i => i.goalId === goal.id);
  return {
    ...goal,
    ceilings: ceilingsOf(goal),
    bots: (group?.bots || []).map(b => ({id: b.id, name: b.name})),
    standupKey: standupKey(goal.id),
    notes: notes.slice(-40).reverse(),
    counts: {
      records: 0,
      notes: notes.length,
      outbox: items.length,
      drafts: items.filter(i => i.status === 'draft').length,
    },
  };
}

/** One answer to an ask, the same rules and the same reply shape as the server's `POST /api/asks/:id`. */
function answerAskLocal(state, askId, answer, until = null) {
  const out = answerAsk(state, askId, answer, undefined, {until});
  // A page the owner turned down is never opened.
  const request = (state.browserRequests || []).find(r => r.id === out.ask.requestId);
  if (answer === 'decline' && request?.status === 'pending') denyBrowserRequest(state, request.id);
  if (out.resumeRunId) settleParkedRun(state, out.resumeRunId, out.ask);
  return {ask: out.ask, resumed: Boolean(out.resumeRunId), ...(out.undo ? {undo: out.undo} : {})};
}

/** One offline coordination run, behind the routes the Node orchestrator serves.
 *
 * The demo used to run this in the UI and keep the run in localStorage, so the
 * only way to continue, start or stop it was a branch on `isStaticDemo()`. Now
 * the run is created, run and stored here, and the UI reaches it only through
 * `POST/GET /api/groups/:group/chat` and the `runs/:run/*` routes — the same
 * paths the server answers — so nothing above the transport asks which backend
 * it is talking to. */
async function localRun(state, groupId, {message = '', directBotId = null, checkpoints = false, chatKey = null, runId = null, resume = false, started = false, approve = null, anyway = false} = {}) {
  const group = state.groups.find(g => g.id === groupId);
  if (!group) throw Object.assign(new Error('Group not found.'), {status: 404});
  const prior = runId ? state.groupRuns.find(r => r.id === runId) : null;
  if (runId && (!prior || prior.groupId !== groupId)) throw Object.assign(new Error('Run not found.'), {status: 404});
  // Declining a shown plan is a cancel, and is answered even on an old record.
  if (approve === false) {
    prior.status = 'cancelled'; prior.completedAt = now(); prior.checkpoint = null;
    storeRunLines(state, prior, [{id: crypto.randomUUID(), role: 'system', text: 'Plan cancelled. Nothing ran.'}]);
    return {runId, status: 'cancelled'};
  }
  if (resume && prior.status !== 'awaiting_checkpoint' && prior.status !== 'awaiting_limit') throw Object.assign(new Error('Only a run paused at a checkpoint can be continued.'), {status: 409});
  // A run parked by the runaway guard goes on once bots are resumed, not before.
  if (resume && prior.status === 'awaiting_limit' && botsPaused(state)) throw Object.assign(new Error('Bots are paused. Resume them first.'), {status: 409});
  // One live run per chat (per group, for every group but the company). Any other
  // busy run blocks the start; a Start or Continue of a run that is itself busy
  // is the way through, same as the server.
  if (chatIsBusy(state.groupRuns.filter(r => r.id !== runId), group, chatKeyFor(group, {chatKey: chatKey || prior?.chatKey || null, directBotId}))) {
    throw Object.assign(new Error('A group run is already active. Wait or retry later.'), {status: 409});
  }
  const guests = summonableGuests(state.groups, groupId, {includeOff: true});
  const entries = [];
  const run = await simulateGroup({
    group, message: resume ? prior.input : message, directBotId, guests, state, api: runApi(state),
    makeId: idFactory(runId), emit: e => entries.push(e),
    chatKey: chatKey || prior?.chatKey || null,
    started: started || resume, resume: resume ? prior : null,
    checkpoints, anyway,
  });
  upsertRun(state, run);
  storeRunLines(state, run, entries);
  return {runId: run.id, status: run.status};
}

async function due(state) {
  const time = Date.now();
  let changed = false;
  for (const t of state.tasks) {
    if (t.kind !== 'bot-task' || t.status !== 'queued' || !(Date.parse(t.runAt) <= time)) continue;
    changed = true;
    let failed = false;
    try { await runBotTask(state, t); if (t.status === 'queued') t.lastError = null; }
    catch (error) {
      failed = true;
      t.lastError = String(error?.message || error).slice(0, 400);
      // A busy group is a delay, same as the server queue. Anything else did
      // not run: a one-off is a failure, an interval waits for its next window.
      const busy = error?.status === 409 && /already active/i.test(t.lastError);
      if (busy) t.runAt = new Date(time + 15000).toISOString();
      else if (t.payload.kind === 'once') { t.status = 'failed'; t.completedAt = new Date(time).toISOString(); }
      else t.runAt = new Date(time + t.intervalMinutes * 60000).toISOString();
    }
    if (failed || t.status !== 'queued') continue;
    if (t.payload.kind === 'once') { t.status = 'done'; t.completedAt = new Date(time).toISOString(); }
    else t.runAt = new Date(time + t.intervalMinutes * 60000).toISOString();
  }
  if (changed) save(state);
}
/** The demo's copy of an attached file: the same type check as the server, a
 * smaller cap, and only the newest few kept, as data URLs in the snapshot. */
function attachLocal(state, body) {
  const bytes = base64Bytes(body?.data), name = cleanFileName(body?.name);
  if (!bytes?.length) throw Object.assign(new Error('That file is empty.'), {status: 400});
  if (bytes.length > DEMO_MAX_FILE_BYTES) throw Object.assign(new Error(`The demo keeps files up to 512 KB. The Node build takes up to ${MAX_FILE_BYTES / 1048576} MB.`), {status: 413});
  const type = sniffType(bytes, name);
  if (!type) throw Object.assign(new Error('Attach an image (PNG, JPEG, WebP or GIF) or a text file (.txt, .md, .csv, .json).'), {status: 415});
  const ref = {id: crypto.randomUUID(), name, type, size: bytes.length};
  state.attachments = Object.fromEntries([...Object.entries(state.attachments || {}), [ref.id, {...ref, url: `data:${type};base64,${String(body.data).replace(/^data:[^,]*,/, '')}`}]].slice(-DEMO_MAX_STORED));
  return ref;
}

async function localApi(path, method = 'GET', body = {}) {
  return withLocalLock('state', () => localApiUnlocked(path, method, body));
}

async function localApiUnlocked(path, method = 'GET', body = {}) {
  if (path === '/api/login' || path === '/api/logout') return {ok: true};
  const state = await read();
  dueDepth++;
  try {
    if (dueDepth === 1) await due(state);
  } finally { dueDepth--; }
  // An ask from an unattended run lapses after 24 hours, as on the server; nothing else runs a timer here.
  const lapsed = expireAsks(state);
  if (lapsed.expired.length) {
    for (const runId of lapsed.resumeRunIds) settleParkedRun(state, runId, lapsed.expired.find(a => a.runId === runId));
    save(state);
  }
  // The log is paged through /api/activity, not carried in the snapshot (same as the server).
  // Each goal goes out as `GET /api/goals` gives it (its newest notebook lines and its counts), as the server's snapshot does.
  if (path === '/api/state' && method === 'GET') {
    const {activity: _log, ...snapshot} = state;
    if (Array.isArray(state.goals)) snapshot.goals = state.goals.map(g => publicGoalHere(state, g));
    return {...snapshot, aiEnabled: false, serverTime: now()};
  }
  if (path.split('?')[0] === '/api/activity' && method === 'GET') {
    const q = new URLSearchParams(path.split('?')[1] || '');
    const limit = q.has('limit') ? Number(q.get('limit')) : undefined;
    if (q.has('limit') && !Number.isFinite(limit)) throw Object.assign(new Error('Limit must be a number.'), {status: 400});
    return activityPage(state, {filter: q.get('filter') || undefined, before: q.get('before') || null, limit, botId: q.get('bot') || null});
  }

  let m;
  // The demo has no browser to watch: the Computer view reads this and says so, the way it would say "no device" on a server.
  const live = path.split('?')[0];
  if (live === '/api/browser-live' && method === 'GET') return [];
  if ((m = live.match(/^\/api\/browser-live\/([a-z0-9-]+)$/)) && method === 'GET') return {botId: m[1], agent: false, demo: true, seq: 0, changed: false, state: 'idle', url: null, title: null, site: null};
  if (/^\/api\/browser-live\/[a-z0-9-]+\/(takeover|handback|input)$/.test(live) && method === 'POST') throw Object.assign(new Error('The demo has no browser to take over. Run the full app with the local agent to use one.'), {status: 409});

  // The demo has no connectors, no model provider and no paired agent: Settings reads `demo` and says it needs the server.
  if (live === '/api/connectors' && method === 'GET') return {connectors: [], google: null, demo: true};
  if (live === '/api/ai' && method === 'GET') return {providers: [], defaultProviderId: null, defaultModel: null, bots: {}, demo: true};
  if (live === '/api/agents' && method === 'GET') return {agents: [], actions: [], demo: true};
  // Browser accounts live on a paired computer, and the demo has none.
  if (live === '/api/browser-accounts' && method === 'GET') return {accounts: [], demo: true};
  // Stdio MCP servers live on the paired computer's own config, which a page-only demo has not. Answering `[]` keeps the
  // Connectors page from logging a 404 for a panel that is simply empty here.
  if (live === '/api/agents/local/mcp' && method === 'GET') return {servers: [], demo: true};
  if (/^\/api\/browser-accounts(\/[a-z0-9-]+)?$/.test(live) && ['POST', 'PATCH', 'DELETE'].includes(method)) throw Object.assign(new Error('The demo has no computer to keep browser accounts on. Run the full app with the local agent to use them.'), {status: 409});

  // A thread: a new chat run by the primary bot, started in one call like the server's.
  if (path === '/api/threads' && method === 'POST') {
    const message = cleanText(body.message, 4000);
    if (!message) throw Object.assign(new Error('Say what the thread is about.'), {status: 400});
    const thread = createThread(state, {title: cleanText(body.title, 80) || titleFrom(message)});
    state.groups.push(thread);
    addChatMessages(state, `team-${thread.id}`, [{role: 'user', text: message}], {trusted: true});
    const run = await localRun(state, thread.id, {message});
    save(state); return {thread, run};
  }
  // Pause all bots and Keep going, like the server's /api/guard. Stop also cancels
  // whatever the guard parked, though the demo's offline engine parks nothing yet.
  if (path === '/api/guard' && method === 'POST') {
    if (typeof body.paused !== 'boolean') throw Object.assign(new Error('Say whether bots are paused: {"paused": true} or {"paused": false}.'), {status: 400});
    if (body.paused) { pauseAll(state); save(state); return {guard: state.guard, resumed: 0, cancelled: 0}; }
    resumeGuard(state);
    const parked = state.groupRuns.filter(r => r.status === 'awaiting_limit' && r.limit?.kind === 'guard');
    // Keep going starts each parked run again where it waited; Stop cancels it.
    for (const run of parked) {
      if (body.stop === true) { run.status = 'cancelled'; run.completedAt = now(); run.checkpoint = null; storeRunLines(state, run, [{id: crypto.randomUUID(), role: 'system', text: 'Stopped. Bots were paused and nothing else ran.'}]); }
      else await localRun(state, run.groupId, {runId: run.id, resume: true});
    }
    save(state); return {guard: state.guard, resumed: body.stop === true ? 0 : parked.length, cancelled: body.stop === true ? parked.length : 0};
  }
  if (path === '/api/groups' && method === 'POST') { const g = addGroup(state, body); save(state); return g; }
  if ((m = path.match(/^\/api\/groups\/([a-z0-9-]+)\/bots$/)) && method === 'POST') { const full = goalFull(state, m[1]); if (full) throw Object.assign(new Error(full), {status: 409}); const b = addBot(state, m[1], body); save(state); return b; }
  // Keep lasting bot profile edits in the store so they survive a reload, exactly
  // like the Node backend, instead of living only in browser-local UI state.
  if ((m = path.match(/^\/api\/groups\/([a-z0-9-]+)\/bots\/([a-z0-9-]+)$/)) && method === 'PATCH') { const b = updateBot(state, m[1], m[2], body); save(state); return b; }
  if ((m = path.match(/^\/api\/groups\/([a-z0-9-]+)\/bots\/([a-z0-9-]+)$/)) && method === 'DELETE') { const r = removeBot(state, m[1], m[2]); cancelRunsForChat(state, m[2], 'Bot removed.'); save(state); return r; }
  if ((m = path.match(/^\/api\/groups\/([a-z0-9-]+)$/)) && method === 'PATCH') { const g = updateGroup(state, m[1], body); save(state); return g; }
  if ((m = path.match(/^\/api\/groups\/([a-z0-9-]+)$/)) && method === 'DELETE') { const r = removeGroup(state, m[1]); cancelRunsForChat(state, `team-${m[1]}`, 'Group removed.'); save(state); return r; }
  // Durable group coordination: the same paths and shapes the Node orchestrator
  // serves, so the UI drives the demo and the server identically.
  if ((m = path.match(/^\/api\/groups\/([a-z0-9-]+)\/chat$/)) && method === 'GET') {
    if (!state.groups.some(g => g.id === m[1])) throw Object.assign(new Error('Group not found.'), {status: 404});
    return {messages: (state.groupMessages[m[1]] || []).slice(-300), runs: state.groupRuns.filter(r => r.groupId === m[1]).slice(0, 50)};
  }
  if ((m = path.match(/^\/api\/groups\/([a-z0-9-]+)\/chat$/)) && method === 'POST') {
    const r = await localRun(state, m[1], {message: body.message, directBotId: body.directBotId || null, checkpoints: body.checkpoints === true, chatKey: typeof body.chatKey === 'string' ? body.chatKey : null, anyway: body.anyway === true});
    // What the owner asked every bot to remember is kept, as on the server.
    rememberFromOwner(state, body.message);
    save(state); return r;
  }
  if ((m = path.match(/^\/api\/groups\/([a-z0-9-]+)\/runs\/([a-z0-9-]+)\/continue$/)) && method === 'POST') {
    // A run parked at a limit asks which way to go: more and unlimited carry on (when
    // bots are not paused), stop ends the task.
    const parked = state.groupRuns.find(r => r.id === m[2] && r.groupId === m[1]);
    if (parked?.status === 'awaiting_limit') {
      if (!['more', 'unlimited', 'stop'].includes(body?.choice)) throw Object.assign(new Error('Choose more, unlimited or stop.'), {status: 400});
      if (body.choice === 'stop') {
        parked.status = 'cancelled'; parked.completedAt = now(); parked.checkpoint = null; delete parked.limit;
        storeRunLines(state, parked, [{id: crypto.randomUUID(), role: 'system', text: 'Stopped. Bots were paused and nothing else ran.'}]);
        save(state); return {runId: parked.id, status: 'cancelled'};
      }
    }
    const r = await localRun(state, m[1], {runId: m[2], resume: true}); save(state); return r;
  }
  if ((m = path.match(/^\/api\/groups\/([a-z0-9-]+)\/runs\/([a-z0-9-]+)\/plan$/)) && method === 'POST') { const r = await localRun(state, m[1], {runId: m[2], started: body?.approve !== false, approve: body?.approve}); save(state); return r; }
  if ((m = path.match(/^\/api\/groups\/([a-z0-9-]+)\/runs\/([a-z0-9-]+)\/cancel$/)) && method === 'POST') {
    const run = state.groupRuns.find(r => r.id === m[2] && r.groupId === m[1]);
    if (!run) throw Object.assign(new Error('Run not found.'), {status: 404});
    if (BUSY_STATUSES.includes(run.status)) {
      run.status = 'cancelled'; run.completedAt = now(); run.checkpoint = null;
      storeRunLines(state, run, [{id: crypto.randomUUID(), role: 'system', text: 'Stopped. Nothing after this runs.'}]);
    }
    save(state); return {runId: run.id, status: run.status};
  }
  // The owner answers an ask, and sets what a bot may do without asking.
  if ((m = path.match(/^\/api\/asks\/([a-z0-9-]+)$/)) && method === 'POST') { const r = answerAskLocal(state, m[1], body?.answer, body?.until ?? null); save(state); return r; }
  if (path === '/api/permissions/basics' && method === 'POST') { const r = setAskBasics(state, body?.ask); save(state); return r; }
  if (path === '/api/permissions/hands-off-outside' && method === 'POST') { const r = setHandsOffOutside(state, body?.on); save(state); return r; }
  if (path === '/api/permissions/preset' && method === 'POST') { const r = applyPreset(state, body?.preset); save(state); return r; }
  if (path === '/api/permissions/restore' && method === 'POST') { const r = restorePermissions(state, body); save(state); return r; }
  if (path === '/api/limits' && method === 'POST') { const r = setLimits(state, body); save(state); return r; }
  if (path === '/api/grants' && method === 'POST') { const g = setGrant(state, String(body?.botId ?? ''), String(body?.action ?? ''), body?.scope ?? '', body?.choice, undefined, {until: body?.until ?? null}); save(state); return g; }
  if (path === '/api/bots/run') throw new Error('Running AI bots requires the separate Node backend, not GitHub Pages.');
  // The old approve and deny routes answer the request's ask (Allow, Decline) for one phase; a request with no ask cannot be opened here.
  if ((m = path.match(/^\/api\/browser-requests\/([a-z0-9-]+)\/(approve|deny)$/)) && method === 'POST') {
    const request = (state.browserRequests || []).find(r => r.id === m[1]);
    if (request?.askId) { answerAskLocal(state, request.askId, m[2] === 'approve' ? 'allow' : 'decline'); save(state); return (state.browserRequests || []).find(r => r.id === m[1]); }
    if (m[2] === 'approve') throw Object.assign(new Error('Browser requests run on your own device through a paired local agent, which needs the Node build. This demo cannot open pages.'), {status: 409});
    const r = denyBrowserRequest(state, m[1]); save(state); return r;
  }
  // Saved task templates, as on the server (shared/templates.js).
  if (path === '/api/templates' && method === 'POST') { const r = addTemplate(state, {title: body.title, text: body.text}); save(state); return r; }
  if ((m = path.match(/^\/api\/templates\/([a-z0-9-]+)$/)) && method === 'DELETE') { const r = removeTemplate(state, m[1]); save(state); return r; }
  // Watched pages: kept and listed the same way as on the server, but this demo has no browser to check them with.
  if (path === '/api/watches' && method === 'GET') return {watches: (state.watches || []).map(publicWatch)};
  if (path === '/api/watches' && method === 'POST') { const w = addWatch(state, {botId: body.botId, url: body.url, every: body.every, words: body.words}); save(state); return publicWatch(w); }
  if ((m = path.match(/^\/api\/watches\/([A-Za-z0-9-]+)$/)) && method === 'PATCH') { const w = setWatchOn(state, m[1], body.on === true); save(state); return publicWatch(w); }
  if ((m = path.match(/^\/api\/watches\/([A-Za-z0-9-]+)$/)) && method === 'DELETE') { removeWatch(state, m[1]); save(state); return {ok: true}; }
  if ((m = path.match(/^\/api\/watches\/([A-Za-z0-9-]+)\/check$/)) && method === 'POST') throw Object.assign(new Error('This demo has no browser, so it cannot check pages. Run the full app to watch a page.'), {status: 409});
  // Structured task endpoints, identical to the Node server's queue surface.
  if (path === '/api/tasks' && method === 'POST') {
    // Delivery tasks are created by the server from a user's own preferences.
    // Taken from a request, one would send to any stored webhook.
    if (body.kind === 'notification') throw Object.assign(new Error('Notification deliveries are queued by the server, not by request.'), {status: 403});
    const t = enqueueTask(state, body); save(state); return t.task;
  }
  if (path === '/api/tasks/zone' && method === 'POST') { const r = {filled: fillScheduleZones(state, body.tz)}; save(state); return r; }
  if ((m = path.match(/^\/api\/tasks\/([a-f0-9-]+)\/retry$/)) && method === 'POST') { const r = retryTask(state, m[1]); save(state); return r; }
  if ((m = path.match(/^\/api\/tasks\/([a-f0-9-]+)$/)) && method === 'DELETE') { const r = cancelTask(state, m[1]); save(state); return r; }
  // Conversation history, stored with the rest of the browser-local state.
  if (path === '/api/attachments' && method === 'POST') { const r = attachLocal(state, body); save(state); return r; }
  // Reading a chat's history before the snapshot's window: the same window the server keeps.
  // The page sends `?limit=…&before=…`, so the route is matched on the path without its query.
  if ((m = path.split('?')[0].match(/^\/api\/chats\/([a-z0-9-]+)\/messages$/)) && method === 'GET') {
    const q = new URLSearchParams(path.split('?')[1] || '');
    const list = (state.chats || {})[m[1]] || [];
    const limit = Math.min(Math.max(Number(q.get('limit')) || 100, 1), 300);
    const before = q.get('before');
    const at = before ? list.findIndex(x => x.id === before) : -1;
    const end = at >= 0 ? at : list.length;
    return {messages: list.slice(Math.max(0, end - limit), end), total: list.length};
  }
  // Message search, as the server answers it. The demo keeps every message in this state, so it searches all of them.
  if (path.split('?')[0] === '/api/search/messages' && method === 'GET') {
    const q = String(new URLSearchParams(path.split('?')[1] || '').get('q') || '').slice(0, MAX_SEARCH_QUERY);
    return {q, hits: searchMessages(state, q, {limit: SEARCH_RESULTS})};
  }
  if ((m = path.match(/^\/api\/chats\/([a-z0-9-]+)\/messages$/)) && method === 'POST') { const r = addChatMessages(state, m[1], Array.isArray(body.messages) ? body.messages : [body]); save(state); return r; }
  if ((m = path.match(/^\/api\/chats\/([a-z0-9-]+)$/)) && method === 'DELETE') { const r = clearChat(state, m[1]); cancelRunsForChat(state, m[1], 'Chat cleared.'); save(state); return r; }
  // Durable memory: the rulebook and chat recap are part of local state, so a
  // person can delete a rule here too. A model-written pass needs the Node build.
  if (path === '/api/retention' && method === 'PATCH') { updateRetention(state, body); save(state); return {...RETENTION_DEFAULTS, ...state.settings.retention}; }
  // A book is named by `bot` (an id, or `company`) or, for an older client, `model`.
  const memoryPath = path.split('?')[0], memoryQuery = new URLSearchParams(path.split('?')[1] || '');
  const bookOf = from => { const bot = from?.bot || memoryQuery.get('bot'), model = from?.model || memoryQuery.get('model'); return bot ? (bot === COMPANY_KEY ? COMPANY_KEY : botKey(bot)) : model || null; };
  if (memoryPath === '/api/memory' && method === 'GET') { const bot = memoryQuery.get('bot'); return publicMemory(state, {bot: bot && bot !== COMPANY_KEY ? bot : null}); }
  // Switching a rule off and editing one: the same rules `PATCH /api/memory/rules/:id` applies on the server.
  if ((m = path.match(/^\/api\/memory\/rules\/([A-Za-z0-9_-]+)$/)) && (method === 'PATCH' || method === 'DELETE')) {
    const book = bookOf(body);
    if (!book) throw Object.assign(new Error('Which bot keeps this rule?'), {status: 400});
    if (method === 'DELETE') { removeRule(state, book, m[1]); save(state); return {ok: true}; }
    // The same two cases the server's PATCH has: `{enabled}` turns a rule off or on, `{text}` edits it.
    if (typeof body.enabled === 'boolean' && body.text === undefined) {
      const rule = setRuleEnabled(state, book, m[1], body.enabled);
      if (!rule) throw Object.assign(new Error('Rule not found.'), {status: 404});
      save(state);
      return {ok: true, rule: {id: rule.id, text: rule.text, source: rule.source, enabled: rule.enabled !== false}};
    }
    const rule = editRule(state, book, m[1], cleanText(body.text, 240));
    if (!rule) throw Object.assign(new Error('That bot already keeps that line.'), {status: 409});
    save(state);
    return {ok: true, rule: {id: rule.id, text: rule.text, source: rule.source}};
  }
  if (path === '/api/memory/rules' && method === 'POST') {
    const book = bookOf(body);
    if (!book) throw Object.assign(new Error('Which bot should keep this rule?'), {status: 400});
    const r = addRules(state, book, [body.text], {source: 'user', label: body.label});
    save(state);
    return {ok: true, model: book, rules: r.book.rules.map(rule => ({id: rule.id, text: rule.text, source: rule.source}))};
  }
  if ((m = memoryPath.match(/^\/api\/memory\/rules\/([a-z0-9-]+)$/)) && method === 'PATCH' && typeof body.enabled === 'boolean' && body.text === undefined) {
    const rule = setRuleEnabled(state, bookOf(body) || bookKeyOfRule(state, m[1]) || '', m[1], body.enabled);
    markLearned(state, m[1], !body.enabled);
    save(state); return {ok: true, rule: {id: rule.id, text: rule.text, source: rule.source, enabled: rule.enabled !== false}};
  }
  // 👍 / 👎 from the reply popover: kept like the server keeps it. The demo has no model, so no pass follows.
  if (path === '/api/memory/feedback' && method === 'POST') { feedbackOn(state, {botId: body.bot, chat: body.chat, messageId: body.message, kind: body.kind, note: body.note}); save(state); return {ok: true}; }
  if ((m = memoryPath.match(/^\/api\/memory\/rules\/([a-z0-9-]+)$/)) && method === 'PATCH') {
    const rule = editRule(state, bookOf(body) || bookKeyOfRule(state, m[1]) || '', m[1], body.text);
    if (!rule) throw Object.assign(new Error('That bot already keeps that line.'), {status: 409});
    save(state); return {ok: true, rule: {id: rule.id, text: rule.text, source: rule.source}};
  }
  if ((m = memoryPath.match(/^\/api\/memory\/rules\/([a-z0-9-]+)$/)) && method === 'DELETE') {
    const r = removeRule(state, bookOf(null) || bookKeyOfRule(state, m[1]) || '', m[1]); save(state); return r;
  }
  if (path === '/api/memory/forget' && method === 'POST') {
    if (bookOf(body)) forgetRulebook(state, bookOf(body));
    if (body.chat) forgetChat(state, body.chat);
    save(state);
    return {ok: true, model: body.model || null, chat: body.chat || null};
  }
  if (path === '/api/memory/consolidate' && method === 'POST') throw Object.assign(new Error('Updating memory needs the Node build and an AI provider. Rules you add by hand still work here.'), {status: 409});
  // A goal's page and the outbox run on the same pure rules here (spec §13.2). A send shows as "sent (demo)" and nothing
  // leaves the page; a timer runs on this page's clock while it is open; a blueprint is checked, diffed and sorted exactly
  // as the server does, and its Apply changes the demo's own state. Devices, accounts and sign-in need the server.
  // The same shape `publicGoal` serves: a goal page reads `ceilings`, `standupKey`, `notes` and `counts`, so a demo that
  // spread the raw record showed no ceilings and an empty notebook where the server had both.
  if (path === '/api/goals' && method === 'GET') return {goals: (state.goals || []).map(g => publicGoalHere(state, g))};
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/outbox$/)) && method === 'GET') {
    const goal = (state.goals || []).find(g => g.id === m[1]);
    if (!goal) throw Object.assign(new Error('Goal not found.'), {status: 404});
    const items = (state.outboxItems || []).filter(i => i.goalId === goal.id);
    return {items, lanes: Object.keys(goal.lanes || {}).map(k => ({key: k, ...laneSettings(goal, k)})), card: batchCard(goal, items)};
  }
  // Approve all, in one call like the server's: every named draft is approved (the demo has no timers to arm).
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/outbox\/approve-all$/)) && method === 'POST') {
    const goal = (state.goals || []).find(g => g.id === m[1]);
    if (!goal) throw Object.assign(new Error('Goal not found.'), {status: 404});
    const wanted = Array.isArray(body.ids) ? new Set(body.ids.map(String)) : null;
    const approved = [], refused = [];
    for (const item of (state.outboxItems || []).filter(i => i.goalId === goal.id && i.status === 'draft' && (!wanted || wanted.has(i.id)))) {
      const out = answerItem(item, 'approve');
      if (out.refusal) { refused.push({id: item.id, reason: out.refusal}); continue; }
      Object.assign(item, out, {updatedAt: new Date().toISOString()});
      approved.push(item.id);
    }
    save(state);
    return {approved: approved.length, scheduled: 0, refused, card: batchCard(goal, (state.outboxItems || []).filter(i => i.goalId === goal.id))};
  }
  // A timer's Edit, on the demo's own tasks: the same bounds as the server (a minute to 30 days ahead).
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/timers\/([A-Za-z0-9_-]+)\/at$/)) && method === 'POST') {
    const task = (state.tasks || []).find(t => t.id === m[2] && t.kind === 'timer' && t.payload?.goalId === m[1] && ['queued', 'paused'].includes(t.status));
    if (!task) throw Object.assign(new Error('That timer is not waiting any more.'), {status: 404});
    const at = Date.parse(String(body.at ?? ''));
    if (!Number.isFinite(at) || at < Date.now() + 60000 || at > Date.now() + 30 * 86400000) throw Object.assign(new Error('Choose a time between a minute from now and 30 days ahead.'), {status: 400});
    task.runAt = new Date(at).toISOString();
    task.payload = {...task.payload, nextAt: task.runAt, timer: {...task.payload.timer, at}};
    const item = (state.outboxItems || []).find(i => i.id === task.payload.timer?.then?.outbox);
    if (item) item.fireAt = task.runAt;
    save(state);
    return {ok: true, at: task.runAt};
  }
  // One answer on an item, on the demo's own state.
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/outbox\/([A-Za-z0-9_-]+)$/)) && method === 'POST') {
    const goal = (state.goals || []).find(g => g.id === m[1]);
    const item = (state.outboxItems || []).find(i => i.id === m[2] && (!goal || i.goalId === goal.id));
    if (!item) throw Object.assign(new Error('That draft was not found.'), {status: 404});
    const out = answerItem(item, String(body.answer || ''));
    if (out.refusal) throw Object.assign(new Error(out.refusal), {status: 409});
    // An edit with changes saves the item's own fields back, by the server's rule (shared/outbox.js `editItem`).
    const edited = body.answer === 'edit' && body.changes && typeof body.changes === 'object' ? editItem(item, body.changes) : null;
    if (edited?.refusal) throw Object.assign(new Error(edited.refusal), {status: 400});
    Object.assign(item, edited || {}, out, {updatedAt: new Date().toISOString()}, body.answer === 'edit' ? {approval: null, fireAt: null, scheduledAt: null} : {});
    save(state);
    return {item, card: goal ? batchCard(goal, (state.outboxItems || []).filter(i => i.goalId === goal.id)) : null};
  }
  // Send now: in the demo a send never leaves the page, so it is marked sent with a demo result and says so.
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/outbox\/([A-Za-z0-9_-]+)\/send$/)) && method === 'POST') {
    const item = (state.outboxItems || []).find(i => i.id === m[2]);
    if (!item) throw Object.assign(new Error('That draft was not found.'), {status: 404});
    if (!['approved', 'scheduled'].includes(item.status)) throw Object.assign(new Error('That one is not approved to send.'), {status: 409});
    Object.assign(item, {status: 'sent', sentAt: new Date().toISOString(), result: {url: null, externalId: 'demo', text: 'sent (demo)'}});
    save(state);
    return {ok: true, status: 'sent', item, note: 'sent (demo)'};
  }
  // A blueprint: same check, same diff, same sorting, and an Apply that changes only the demo's state.
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/blueprint\/check$/)) && method === 'POST') {
    const goal = (state.goals || []).find(g => g.id === m[1]);
    if (!goal) throw Object.assign(new Error('Goal not found.'), {status: 404});
    const next = body.blueprint || null;
    const checked = validateBlueprint(next, {goal, ceilings: ceilingsOf(goal), accounts: state.browserAccounts || [], connectors: state.connectors || []});
    const changes = sortDiff(blueprintDiff(goal.blueprint || emptyBlueprint(), next));
    return {ok: checked.ok, problems: checked.problems, changes, hash: blueprintHash(goal.blueprint || emptyBlueprint(), changes), note: 'This checks the document and its references. It is not a full rehearsal: the steps themselves run when the team works.'};
  }
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/apply$/)) && method === 'POST') {
    const goal = (state.goals || []).find(g => g.id === m[1]);
    if (!goal) throw Object.assign(new Error('Goal not found.'), {status: 404});
    const next = body.blueprint || null;
    const checked = validateBlueprint(next, {goal, ceilings: ceilingsOf(goal), accounts: state.browserAccounts || [], connectors: state.connectors || []});
    if (!checked.ok) throw Object.assign(new Error(checked.problems[0] || 'That blueprint is not valid.'), {status: 400});
    // The diff the card and the line show is what the apply changed — computed before the record moves, or it
    // would compare the new blueprint with itself and always say "nothing".
    const changes = sortDiff(blueprintDiff(goal.blueprint || emptyBlueprint(), next));
    // No table here, so the whole document rides on the record; the page reads `{version, at}` either way.
    goal.versions = [...(goal.versions || []), {version: (goal.blueprintVersion || 0) + 1, at: new Date().toISOString(), blueprint: goal.blueprint || emptyBlueprint()}].slice(-50);
    goal.blueprint = next;
    goal.blueprintVersion = (goal.blueprintVersion || 0) + 1;
    save(state);
    return {applied: [], version: goal.blueprintVersion, changes};
  }
  // Intake and the templates run here too: both are pure, so one sentence becomes the same card.
  if (path === '/api/goals/intake' && method === 'POST') return intake(body.sentence, {services: state.services || [], values: body.values || {}, site: body.site, times: body.times, approval: body.approval});
  if (path === '/api/goal-templates' && method === 'GET') return {builtIn: BUILT_IN_GOAL_TEMPLATES.map(t => ({name: t.name, title: t.title, about: t.about, blanks: t.blanks, powers: t.powers})), saved: state.goalTemplates || []};
  if (path === '/api/services' && method === 'GET') return {services: (state.services || []).map(publicProfile)};
  // A service's rules summary confirmed, and a template installed: both pure, both the demo's own state.
  if ((m = path.match(/^\/api\/services\/([A-Za-z0-9_-]+)\/confirm$/)) && method === 'POST') {
    const found = (state.services || []).find(x => x.service === m[1]);
    if (!found) throw Object.assign(new Error('That service is not defined.'), {status: 404});
    found.rules = {...found.rules, confirmedByOwner: true, confirmedAt: new Date().toISOString()};
    save(state);
    return {service: publicProfile(found)};
  }
  // A goal's own status (and its title or brief): the same fields the server's PATCH reads, so Pause and Archive work here.
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)$/)) && method === 'PATCH') {
    const goal = (state.goals || []).find(g => g.id === m[1]);
    if (!goal) throw Object.assign(new Error('Goal not found.'), {status: 404});
    if (body.status !== undefined && !['active', 'paused', 'archived'].includes(body.status)) throw Object.assign(new Error('That is not a goal status.'), {status: 400});
    for (const field of ['title', 'brief', 'status']) if (body[field] !== undefined) goal[field] = cleanText(body[field], field === 'title' ? 200 : 4000);
    goal.updatedAt = new Date().toISOString();
    save(state);
    return {goal};
  }
  // Deleting a goal's data: the goal, its bots and its blueprint stay; every record and notebook line goes.
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/data$/)) && method === 'DELETE') {
    const goal = (state.goals || []).find(g => g.id === m[1]);
    if (!goal) throw Object.assign(new Error('Goal not found.'), {status: 404});
    const removed = (goal.notes || []).length;
    delete goal.notes;
    save(state);
    return {removed};
  }
  // Moving a bot into a goal: the same `refuseMove` the server calls, so one goal at a time holds here too.
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/move-bot$/)) && method === 'POST') {
    const goal = (state.goals || []).find(g => g.id === m[1]);
    if (!goal) throw Object.assign(new Error('Goal not found.'), {status: 404});
    const botId = String(body.botId || '');
    const refusal = refuseMove(state, botId, goal.groupId);
    if (refusal) throw Object.assign(new Error(refusal), {status: 409});
    const target = (state.groups || []).find(g => g.id === goal.groupId);
    for (const group of state.groups || []) {
      const at = (group.bots || []).findIndex(b => b.id === botId);
      if (at >= 0 && group.id !== goal.groupId) group.bots.splice(at, 1);
    }
    const moving = (state.groups || []).flatMap(g => g.bots || []).find(b => b.id === botId);
    if (moving) target.bots = [...(target.bots || []), moving];
    delete goal.leadBotId;
    save(state);
    return {ok: true, groupId: goal.groupId};
  }
  // A goal's notebook: the demo keeps its lines in the snapshot, so the page and the stand-up read the same thing here.
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/notes$/)) && (method === 'GET' || method === 'POST')) {
    const goal = (state.goals || []).find(g => g.id === m[1]);
    if (!goal) throw Object.assign(new Error('Goal not found.'), {status: 404});
    goal.notes = Array.isArray(goal.notes) ? goal.notes : [];
    if (method === 'GET') return {collection: '_notes', rows: goal.notes};
    const text = cleanText(body.text, 500);
    if (!text) throw Object.assign(new Error('Write a line first.'), {status: 400});
    const line = {id: crypto.randomUUID(), text, at: new Date().toISOString(), createdAt: new Date().toISOString()};
    // The oldest are dropped past the cap, the same rule `addNote` applies.
    goal.notes = [...goal.notes, line].slice(-2000);
    save(state);
    return {line};
  }
  // A goal's ceilings, the stand-up and a free change's Undo: the same pure rules, the demo's own state.
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/ceilings$/)) && method === 'POST') {
    const goal = (state.goals || []).find(g => g.id === m[1]);
    if (!goal) throw Object.assign(new Error('Goal not found.'), {status: 404});
    // The same two checks the server's route makes, in the same order: each value through `refuseCeiling`, then the
    // changed set through `ceilingChanges` (which logs what moved).
    for (const [name, value] of Object.entries(body || {})) {
      const refusal = refuseCeiling(name, value);
      if (refusal) throw Object.assign(new Error(refusal), {status: 409});
    }
    const changed = ceilingChanges(goal, body || {});
    if (changed.length) { goal.ceilings = {...ceilingsOf(goal), ...body}; goal.updatedAt = new Date().toISOString(); save(state); }
    return {ceilings: ceilingsOf(goal), changed};
  }
  // Moving the stand-up or turning it off: the demo has no daily timer, so it keeps the choice on the goal and says so.
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/standup\/schedule$/)) && method === 'POST') {
    const goal = (state.goals || []).find(g => g.id === m[1]);
    if (!goal) throw Object.assign(new Error('Goal not found.'), {status: 404});
    if (body.at !== undefined && !/^\d{2}:\d{2}$/.test(String(body.at))) throw Object.assign(new Error('Say the time as HH:MM, such as 09:00.'), {status: 400});
    goal.standupAt = body.off === true ? null : String(body.at || '09:00');
    save(state);
    return {standup: goal.standupAt ? {at: goal.standupAt, on: true} : {on: false}, demo: true};
  }
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/standup$/)) && method === 'POST') {
    const goal = (state.goals || []).find(g => g.id === m[1]);
    if (!goal) throw Object.assign(new Error('Goal not found.'), {status: 404});
    // The demo has no timer, so it writes the same one line the server's stand-up writes and says so.
    return {line: `The stand-up for "${goal.title}" ran. This demo has no model, so no facts were gathered.`, demo: true};
  }
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/free-changes\/([A-Za-z0-9_-]+)\/undo$/)) && method === 'POST') {
    const goal = (state.goals || []).find(g => g.id === m[1]);
    if (!goal) throw Object.assign(new Error('Goal not found.'), {status: 404});
    // The same rule the server reads: the part must still be what the free change left, and it goes back once.
    const out = undoFreeChange(goal, m[2]);
    if (!out.ok) throw Object.assign(new Error(out.reason === 'applied' ? 'That change has already been put back.' : FREE_REFUSALS[out.reason] || 'That free change is no longer kept.'), {status: out.reason === 'gone' ? 404 : 409});
    if (out.blueprint) {
      goal.versions = [...(goal.versions || []), {version: (goal.blueprintVersion || 0) + 1, at: new Date().toISOString(), blueprint: goal.blueprint || emptyBlueprint()}].slice(-50);
      goal.blueprint = out.blueprint;
      goal.blueprintVersion = (goal.blueprintVersion || 0) + 1;
    }
    save(state);
    return {ok: true, change: out.change};
  }
  // A service's acting paths: a navigation to one of them always asks, whatever the profile's `update` says.
  if ((m = path.match(/^\/api\/services\/([A-Za-z0-9_-]+)\/action-paths$/)) && method === 'POST') {
    const found = (state.services || []).find(x => x.service === m[1]);
    if (!found) throw Object.assign(new Error('That service is not defined.'), {status: 404});
    if (!Array.isArray(body.paths)) throw Object.assign(new Error('Send the paths as a list.'), {status: 400});
    found.actionPaths = body.paths.map(p => String(p || '').trim()).filter(p => p.startsWith('/') && p.length <= 200).slice(0, 50);
    save(state);
    return {service: publicProfile(found)};
  }
  // Drafting a skill: the same check the server runs, and it is saved a draft, a new version for an action it replaces.
  if ((m = path.match(/^\/api\/services\/([A-Za-z0-9_-]+)\/skills$/)) && method === 'POST') {
    const found = (state.services || []).find(x => x.service === m[1]);
    if (!found) throw Object.assign(new Error('That service is not defined.'), {status: 404});
    const checked = cleanSkill(body.skill || {}, {profile: found});
    if (!checked.ok) throw Object.assign(new Error(checked.problems[0]), {status: 400});
    const before = (found.skills || []).find(k => k.action === checked.skill.action);
    const skill = {...checked.skill, version: before ? (before.version || 1) + 1 : 1, status: 'draft'};
    found.skills = [...(found.skills || []).filter(k => k.action !== skill.action), skill];
    save(state);
    return {skill};
  }
  // Trusting a skill: the demo keeps the same `status` the server does, so an untrusted draft stays unrunnable here too.
  if ((m = path.match(/^\/api\/services\/([A-Za-z0-9_-]+)\/skills\/([A-Za-z0-9_-]+)\/trust$/)) && method === 'POST') {
    const found = (state.services || []).find(x => x.service === m[1]);
    if (!found) throw Object.assign(new Error('That service is not defined.'), {status: 404});
    const skill = (found.skills || []).find(k => k.action === m[2]);
    if (!skill) throw Object.assign(new Error('That skill is not waiting to be trusted.'), {status: 409});
    if (Number.isInteger(body.version) && body.version !== skill.version) throw Object.assign(new Error('That skill is not waiting to be trusted.'), {status: 409});
    skill.status = 'trusted';
    save(state);
    return {skill};
  }
  if ((m = path.match(/^\/api\/goal-templates\/([A-Za-z0-9_-]+)\/fill$/)) && method === 'POST') {
    const template = BUILT_IN_GOAL_TEMPLATES.find(t => t.name === m[1]) || (state.goalTemplates || []).find(t => t.name === m[1]);
    if (!template) throw Object.assign(new Error('That template is not one this app has.'), {status: 404});
    const filled = fillTemplate(template, body.values || {});
    if (!filled.ok) throw Object.assign(new Error(filled.problems[0]), {status: 400});
    return {blueprint: filled.blueprint, powers: template.powers || [], title: template.title};
  }
  // Event triggers need a signed webhook and a vault secret, so the demo says so rather than pretending: the panel shows its
  // list empty, and a write answers with the one sentence.
  // Written as two flat branches, so a reader (and the route-parity test) sees each path it answers.
  if ((m = path.match(/^\/api\/triggers$/)) || (m = path.match(/^\/api\/triggers\/[A-Za-z0-9_-]+$/)) || (m = path.match(/^\/api\/triggers\/[A-Za-z0-9_-]+\/rotate$/))) {
    if (method === 'GET') return {triggers: []};
    throw Object.assign(new Error('Event triggers need the server: their secret has to be signed on the other side.'), {status: 409});
  }
  // The kill switch, the same two routes the server serves: every waiting schedule pauses, or only what it paused resumes.
  if ((path === '/api/automation/pause-all' || path === '/api/automation/resume-all') && method === 'POST') {
    const paused = path.endsWith('pause-all');
    state.schedulesPaused = paused;
    for (const task of state.tasks || []) {
      if (task.kind !== 'bot-task') continue;
      if (paused && task.status === 'queued') { task.status = 'paused'; task.payload = {...task.payload, pausedBy: 'switch'}; }
      else if (!paused && task.status === 'paused' && task.payload?.pausedBy === 'switch') { task.status = 'queued'; task.payload = {...task.payload, pausedBy: null}; }
    }
    save(state);
    return {schedulesPaused: paused};
  }
  // A goal's lane pause, and a blueprint version restored: both pure rules, both the demo's own state (spec §13.2).
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/lanes\/([A-Za-z0-9_-]+)\/pause$/)) && method === 'POST') {
    const goal = (state.goals || []).find(g => g.id === m[1]);
    if (!goal) throw Object.assign(new Error('Goal not found.'), {status: 404});
    const paused = Boolean(body.paused);
    if (Array.isArray(goal.lanes)) { const lane = goal.lanes.find(l => (l.key || l.name) === m[2]); if (!lane) throw Object.assign(new Error('That lane is not one this goal has.'), {status: 404}); lane.paused = paused; }
    else if (goal.lanes?.[m[2]]) goal.lanes[m[2]].paused = paused;
    else throw Object.assign(new Error('That lane is not one this goal has.'), {status: 404});
    save(state);
    return {lane: {key: m[2], ...laneSettings(goal, m[2])}};
  }
  if ((m = path.match(/^\/api\/goals\/([A-Za-z0-9_-]+)\/blueprint\/restore\/(\d+)$/)) && method === 'POST') {
    const goal = (state.goals || []).find(g => g.id === m[1]);
    if (!goal) throw Object.assign(new Error('Goal not found.'), {status: 404});
    const found = (goal.versions || []).find(v => v.version === Number(m[2]));
    if (!found) throw Object.assign(new Error('That version is not kept any more.'), {status: 404});
    return {blueprint: found.blueprint};
  }
  // A timer's own pause and resume, and a task cancelled: the demo keeps its tasks in the snapshot too.
  if ((m = path.match(/^\/api\/tasks\/([A-Za-z0-9_-]+)\/(pause|resume)$/)) && method === 'POST') {
    const task = (state.tasks || []).find(t => t.id === m[1]);
    if (!task) throw Object.assign(new Error('Task not found.'), {status: 404});
    task.status = m[2] === 'pause' ? 'paused' : 'queued';
    save(state);
    return task;
  }
  // Undo an activity entry that carries one: the same rule as the server's (an entry with `undoUntil` past is refused).
  if ((m = path.match(/^\/api\/activity\/([A-Za-z0-9_-]+)\/undo$/)) && method === 'POST') {
    const entry = (state.activity || []).find(a => a.id === m[1]);
    if (!entry) throw Object.assign(new Error('That entry is not in the activity log.'), {status: 404});
    if (!entry.undoUntil || Date.parse(entry.undoUntil) <= Date.now()) throw Object.assign(new Error('The window to undo that has ended.'), {status: 409});
    entry.undoneAt = new Date().toISOString();
    save(state);
    return {undone: true};
  }
  // First boot of the demo: start from the same workspace the server seeds.
  if (path === '/api/reset-workspace' && method === 'POST') { const fresh = migrate(initialState()); save(fresh); return {state: fresh}; }
  throw Object.assign(new Error(`Not available in the browser-local demo: ${method} ${path}`), {status: 404});
}

window.AGENT_LOCAL_API = localApi;
window.AGENT_PAGES_DEMO = localApi; // Backwards-compatible alias used by the test suite.
