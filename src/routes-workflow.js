/** The workspace over HTTP: the state snapshot, the task queue and retention. The rules
 * live in `shared/`; a route only reads the request and applies one transition. */
import {cleanText} from '../shared/core.js';
import * as tasks from '../shared/tasks.js';
import * as wf from '../shared/workflow.js';
import {pruneState, RETENTION_DEFAULTS} from '../shared/retention.js';
import * as notifications from './notifications.js';
import {aiModel} from './ai.js';
import {aiAvailable, publicAi} from './ai-providers.js';
import {fail} from './http.js';
import {goalRecords as rowsOf} from './records.js';
import {publicGoal} from './routes-goals.js';
import {BUSY_STATUSES} from '../shared/run-state.js';

/** How many of the newest finished runs ride in the snapshot, on top of every run that is not finished (running, queued,
 * or waiting on a checkpoint, a plan, an ask, a page or a limit), which always does: the owner's Continue and plan cards,
 * the needs-you count and the fast poll all read those. A finished run's trace is read for its handoffs, and only the
 * newest few are ever on screen. `recentRuns` in `shared/ui-store.js` sorts what it gets. */
export const SNAPSHOT_RUNS = 40;

/** The runs the snapshot carries: every unfinished one, plus the newest `SNAPSHOT_RUNS` finished ones, newest first. */
export function snapshotRuns(runs) {
  const newest = runs.slice().sort((a, b) => String(b?.createdAt || '').localeCompare(String(a?.createdAt || '')));
  let finished = 0;
  return newest.filter(run => BUSY_STATUSES.includes(run?.status) || finished++ < SNAPSHOT_RUNS);
}

/** How many messages of each chat ride in the snapshot. The page shows one chat at a time and the rest are read on demand
 * (`GET /api/chats/:key/messages`, and `GET /api/search/messages` for search), so this is what one poll costs;
 * `MAX_CHAT_MESSAGES` is what the server keeps. */
export const SNAPSHOT_CHAT_MESSAGES = 50;
import {searchMessages, MAX_SEARCH_QUERY, SEARCH_RESULTS} from '../shared/message-search.js';
import {activityPage} from '../shared/activity-log.js';
import {addWatch, setWatchOn, removeWatch, publicWatch} from '../shared/watches.js';
import {checkNow} from './watches.js';
import {publicConnectors} from '../shared/connectors.js';
import {reply, allows} from './router.js';
import {peek} from './sqlite-store.js';
import {addTemplate, removeTemplate} from '../shared/templates.js';
import crypto from 'node:crypto';

const retentionSettings = s => ({...RETENTION_DEFAULTS, ...(s.settings?.retention || {})});

/** The poll snapshot leaves out what only the server reads. A captured page
 * (up to tens of KB per browser request) and a run's full step outputs were
 * sent on every poll; the UI shows a 240-character step line and never the
 * page. A short excerpt keeps every field present and truthy. */
const EXCERPT = 200, STEP_TEXT = 600;
const excerpt = (text, max = EXCERPT) => (typeof text === 'string' && text.length > max ? text.slice(0, max) : text);
export function slimRequest(r) {
  if (!r?.result || typeof r.result !== 'object' || typeof r.result.page !== 'string') return r;
  return {...r, result: {...r.result, page: excerpt(r.result.page)}};
}
export function slimRun(r) {
  if (!r || typeof r !== 'object') return r;
  const out = {...r};
  if (Array.isArray(r.trace)) out.trace = r.trace.map(step => (typeof step?.output === 'string' && step.output.length > STEP_TEXT ? {...step, output: step.output.slice(0, STEP_TEXT)} : step));
  if (typeof r.browserPage === 'string') out.browserPage = excerpt(r.browserPage);
  if (typeof r.task?.feedText === 'string') out.task = {...r.task, feedText: excerpt(r.task.feedText)};
  return out;
}
const tagHash = value => crypto.createHash('sha1').update(value).digest('base64url').slice(0, 16);

/** Keys the browser snapshot may carry. An allowlist: a key added to the document later stays server-side until
 * someone decides the browser needs it. Triggers, held sends and the activity log are deliberately absent. */
export const SNAPSHOT_KEYS = ['createdAt', 'ai', 'askBasics', 'asks', 'browserRequests', 'chats', 'connectors', 'events', 'goals', 'grants',
  'goalRecords', 'groupMessages', 'groupRuns', 'groups', 'guard', 'handsOff', 'handsOffOutside', 'limits', 'memory', 'outboxItems', 'runs', 'schedulesPaused', 'settings',
  'tasks', 'templates', 'usage', 'version', 'watches'];
export function snapshotOf(doc) {
  const s = {};
  for (const key of SNAPSHOT_KEYS) if (key in doc) s[key] = doc[key];
  return s;
}

export function workflowRoutes(router, {auth}) {
  router.add('GET', '/api/state', 'viewer', c => {
    // Read-only: the cached document is never mutated here. Every field this
    // route changes is replaced on a shallow copy.
    const doc = peek(c.store), me = c.actor, live = aiAvailable(c.store);
    const s = snapshotOf(doc);
    // The stored provider row holds the vault id and may carry a key inside a
    // pasted base URL. The snapshot the browser receives is metadata only.
    // `publicAi` normalises its argument in place, so it gets its own copy.
    s.ai = publicAi({ai: structuredClone(doc.ai)});
    // A connector record is metadata (its secrets are vault credentials), but the snapshot gets the public view anyway.
    s.connectors = publicConnectors({connectors: structuredClone(doc.connectors)});
    // Each chat ships its newest messages only: the snapshot is polled every few seconds, so 300 messages a chat was 650 KB
    // of every poll. A page that scrolls further back asks `GET /api/chats/:key/messages?before=…` for the rest.
    if (doc.chats && typeof doc.chats === 'object') {
      s.chats = {};
      for (const [key, list] of Object.entries(doc.chats)) if (Array.isArray(list) && list.length) s.chats[key] = list.slice(-SNAPSHOT_CHAT_MESSAGES);
    }
    s.browserRequests = Array.isArray(doc.browserRequests) ? doc.browserRequests.map(slimRequest) : doc.browserRequests;
    // Each goal as `GET /api/goals` gives it: its notebook (newest 40) and its counts come from the records and outbox
    // tables, and the goal page reads both off the goal. A store with no tables (a test double) sends the records as kept.
    if (Array.isArray(doc.goals)) s.goals = doc.goals.map(goal => { try { return publicGoal(c, goal); } catch { return goal; } });
    // Every run that is not finished, and the newest finished ones. The page draws a live line per run and reads a finished
    // one's trace for its handoffs, which is the newest few; 200 finished runs of trace and output was 1.2 MB of every poll.
    // Ordered newest first, as the UI sorts.
    s.groupRuns = Array.isArray(doc.groupRuns) ? snapshotRuns(doc.groupRuns).map(slimRun) : doc.groupRuns;
    // A watch without what it last saw: those page lines are the server's, for comparing, and could be long.
    if (Array.isArray(doc.watches)) s.watches = doc.watches.map(publicWatch);
    // A goal's outbox is its own table, so it is read here rather than from the document: the newest few items per goal,
    // never its records (spec §9.4: counts and the newest few only). An older database without the table reads none.
    try {
      const rows = c.store.all?.("SELECT * FROM outbox_items ORDER BY created_at DESC, rowid DESC LIMIT 200") || [];
      s.outboxItems = rows.map(r => ({
        id: r.id, goalId: r.goal_id, lane: r.lane, account: r.account, status: r.status,
        fireAt: r.fire_at, updatedAt: r.updated_at, createdAt: r.created_at, sentAt: r.sent_at,
        title: (() => { try { return JSON.parse(r.payload || '{}')?.title || ''; } catch { return ''; } })(),
        ...(r.status === 'unknown' && r.error ? {unknownReason: r.error} : {}),
        ...(r.status === 'failed' && r.error ? {error: r.error} : {}),
        ...(r.result ? {result: (() => { try { return JSON.parse(r.result); } catch { return null; } })()} : {}),
      }));
    } catch { s.outboxItems = []; }
    // A goal's records and notebook, newest few per collection: `goalView` reads `state.goalRecords`, and nothing ever set
    // it, so the goal page's Records and Notebook sections were empty on the real server (the demo filled it in). Bounded
    // hard here, because the snapshot is metadata and a collection can hold 20,000 rows: 20 per collection, 200 in all.
    try {
      const cols = c.store.all?.('SELECT goal_id, collection, COUNT(*) AS n FROM records GROUP BY goal_id, collection') || [];
      const goalRecords = {};
      let budget = 200;
      for (const col of cols.sort((a, b) => String(a.goal_id).localeCompare(String(b.goal_id)))) {
        if (budget <= 0) break;
        const take = Math.min(20, budget);
        goalRecords[col.goal_id] ??= {};
        // The newest rows of this collection, through the module that owns their shape.
        goalRecords[col.goal_id][col.collection] = rowsOf(c.store, col.goal_id, col.collection).slice(-take);
        budget -= take;
      }
      s.goalRecords = goalRecords;
    } catch { s.goalRecords = {}; }
    const hasSavedDefault = s.ai?.providers?.some(provider => provider.id === s.ai.defaultProviderId);
    const model = live ? (s.ai?.defaultModel || (hasSavedDefault ? 'auto' : aiModel())) : null;
    const extra = {aiEnabled: live, aiModel: model, me: {email: me.email, role: me.role, hasPassword: auth.hasPassword?.(me.userId) ?? true}, workspaces: auth.listWorkspaces(me.userId).map(w => ({...w, current: w.id === me.workspaceId})), canCreateWorkspace: auth.roleOf(me.userId) === 'owner', retention: retentionSettings(s),
      notifications: notifications.listNotifications(c.store, me.userId, 50), unread: notifications.unreadCount(c.store, me.userId)};
    const body = {...s, ...extra, serverTime: new Date().toISOString()};
    // The document version names everything read from the state document. The goals' notebooks and counts, their records
    // and the outbox come from tables written by direct SQL (`src/records.js`, `src/outbox.js`), which never bump that
    // version, so what the snapshot carries of them is hashed whole with the rest of the answer (who is asking, their
    // workspaces and notifications): a few hundred rows at most, and exact where a row count or a newest time would miss
    // an update. `serverTime` is left out: the UI never reads it. A caller without a request (a test driving the handler)
    // gets the body.
    const version = c.req && typeof c.store.stateTag === 'function' ? c.store.stateTag() : null;
    if (!version) return body;
    const etag = `W/"${version}-${tagHash(JSON.stringify([me.userId, me.workspaceId, extra, s.goals, s.goalRecords, s.outboxItems]))}"`;
    if (c.req.headers?.['if-none-match'] === etag) return reply(304, null, {ETag: etag});
    return reply(200, body, {ETag: etag});
  });
  // Message search over every stored message of every bot chat and thread, not the snapshot's window of each: an old line
  // is found even though no poll carries it. Viewer, like the snapshot, which already shows every chat.
  router.add('GET', '/api/search/messages', 'viewer', c => {
    const q = String(new URL(c.req.url, 'http://local').searchParams.get('q') || '').slice(0, MAX_SEARCH_QUERY);
    return {q, hits: searchMessages(peek(c.store), q, {limit: SEARCH_RESULTS})};
  });
  // The activity log, a page at a time: ?filter=outside|perm|bots|all (default all),
  // ?before=<entry id> for older entries, ?limit= and ?bot=<bot id> for one profile's own section.
  // Read only: nothing edits or deletes an entry.
  router.add('GET', '/api/activity', 'viewer', c => {
    const q = new URL(c.req.url, 'http://local').searchParams;
    const limit = q.has('limit') ? Number(q.get('limit')) : undefined;
    if (q.has('limit') && !Number.isFinite(limit)) fail('Limit must be a number.');
    return activityPage(c.store.read(), {filter: q.get('filter') || undefined, before: q.get('before') || null, limit, botId: q.get('bot') || null});
  });
  // Structured task queue: the same records the internal worker executes.
  router.add('POST', '/api/tasks', 'member', async c => {
    const b = await c.body();
    // Delivery tasks are created by the server from a user's own preferences.
    // Taken from a request, one would send to any stored webhook.
    // Compare what the queue will actually store: `enqueueTask` normalizes the
    // kind with `cleanText`, so `" notification"` passed a raw comparison and
    // became a real delivery task addressed to any stored webhook.
    if (cleanText(b.kind, 64) === 'notification') fail('Notification deliveries are queued by the server, not by request.', 403);
    // A job for a paired device carries an action the device will run in the
    // signed-in browser. Every other browser path (a bot's reply, a feed read)
    // files an approval card first; this one had none, so any member could click
    // and type in the owner's session with no record and no card. Devices are
    // administered by an admin, and so is this.
    if (cleanText(b.kind, 64) === 'agent-job' && !allows(c.actor.role, 'admin')) fail('Only an admin can dispatch a job to a paired device.', 403);
    const result = await c.store.update(s => tasks.enqueueTask(s, b));
    return reply(result.duplicate ? 200 : 201, result.task);
  });
  // Saved task templates (shared/templates.js): one list per workspace, read in the snapshot.
  router.add('POST', '/api/templates', 'member', async c => { const b = await c.body(); return reply(201, await c.store.update(s => addTemplate(s, {title: b.title, text: b.text}))); });
  router.add('DELETE', '/api/templates/:id', 'member', c => c.store.update(s => removeTemplate(s, c.params.id)));
  // The app sends its zone for schedules an older build saved without one (shared/tasks.js fillScheduleZones).
  router.add('POST', '/api/tasks/zone', 'member', async c => { const b = await c.body(); return c.store.update(s => ({filled: tasks.fillScheduleZones(s, b?.tz)})); });
  // Pages bots watch for changes (shared/watches.js, src/watches.js): read in the snapshot without what they last saw.
  router.add('GET', '/api/watches', 'viewer', c => ({watches: (peek(c.store).watches || []).map(publicWatch)}));
  router.add('POST', '/api/watches', 'member', async c => { const b = await c.body(); return reply(201, publicWatch(await c.store.update(s => addWatch(s, {botId: b.botId, url: b.url, every: b.every, words: b.words})))); });
  router.add('PATCH', '/api/watches/:id', 'member', async c => { const b = await c.body(); return publicWatch(await c.store.update(s => setWatchOn(s, c.params.id, b.on === true))); });
  router.add('DELETE', '/api/watches/:id', 'member', c => c.store.update(s => { removeWatch(s, c.params.id); return {ok: true}; }));
  // Check now: due at once, and the sweep starts it within a minute.
  router.add('POST', '/api/watches/:id/check', 'member', c => c.store.update(s => publicWatch(checkNow(s, c.params.id) || fail('Watch not found.', 404))));
  router.add('POST', '/api/tasks/:id/retry', 'member', c => c.store.update(s => tasks.retryTask(s, c.params.id)));
  router.add('DELETE', '/api/tasks/:id', 'member', c => c.store.update(s => tasks.cancelTask(s, c.params.id)));
  // Pause and resume one schedule, and the kill switch that holds every schedule at once (shared/tasks.js).
  router.add('POST', '/api/tasks/:id/pause', 'member', c => c.store.update(s => tasks.pauseTask(s, c.params.id)));
  router.add('POST', '/api/tasks/:id/resume', 'member', c => c.store.update(s => tasks.resumeTask(s, c.params.id)));
  router.add('POST', '/api/automation/pause-all', 'member', c => c.store.update(s => ({paused: tasks.pauseAllSchedules(s)})));
  router.add('POST', '/api/automation/resume-all', 'member', c => c.store.update(s => ({resumed: tasks.resumeAllSchedules(s)})));

  // Retention: preview, then apply the workspace policy.
  router.add('GET', '/api/retention/preview', 'viewer', c => { const state = c.store.read(); return {policy: retentionSettings(state), preview: pruneState(state, {dryRun: true})}; });
  router.add('POST', '/api/retention/prune', 'admin', c => c.store.update(s => pruneState(s)));
  // The retention policy itself. Only the window sizes change; pruning is the route above.
  router.add('PATCH', '/api/retention', 'admin', async c => {
    const body = await c.body();
    return c.store.update(s => { wf.updateRetention(s, body); return retentionSettings(s); });
  });
}
