/** View models for the bot profile, the New bot page, Settings, the Company chart
 * and Activity. Pure functions from the stored snapshot: no DOM, no globals, so
 * Node tests import them directly (tests/ui-profile-model.test.js). The markup
 * lives in ui-profile.js and ui-settings.js.
 *
 * A bot's manager is settings.reportsTo (company.js); "manager" is simply a bot
 * with reports, so any bot can become one by receiving a report. */
import {companyBots, primaryOf, managerOf, reportsOf, teamOf} from './company.js?v=19b9c7228d';
import {firstUnusedTint} from './bot-create.js?v=19b9c7228d';
import {TINT_COUNT, dayLabel} from './ui-kit.js?v=19b9c7228d';
import {jobOf} from './ui-company.js?v=19b9c7228d';
import {ACTIVITY_CHIPS} from './activity-log.js?v=19b9c7228d';
import {grantRows} from './ui-asks.js?v=19b9c7228d';
import {cleanEffort, effortLabel, EFFORT_LEVELS} from './ai-presets.js?v=19b9c7228d';
import {scheduleRows} from './schedules.js?v=19b9c7228d';
import {WATCH_EVERY} from './watches.js?v=19b9c7228d';

/** What a bot made without a job holds until the owner's first chat message
 * replaces it (the profile, the list and the chat all treat it as "no job yet"). */
export const NO_JOB = 'Waiting for its job from the owner.';
export const MAX_NAME = 40;
export const MAX_JOB = 3000;
const DEFAULT_SHAPE = 'rounded';

export const hasJob = bot => { const text = String(bot?.instructions ?? '').trim(); return Boolean(text) && text !== NO_JOB; };
/** A bot's job as one line for its profile header: the first sentence that says what it does, without a
 * "You are Atlas," lead-in, cut at a word near 90 characters. The full instructions open from View instructions. */
export function roleLine(bot) {
  if (!hasJob(bot)) return '';
  const name = String(bot?.name ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sentences = String(bot.instructions).trim().split(/(?<=[.!?])\s+/)
    .map(x => x.replace(new RegExp(`^you are\\s+${name || '\\S+'}\\s*[,.:-]?\\s*`, 'i'), '').replace(/[.!?]+$/, '').trim()).filter(Boolean);
  // "You are Atlas, the primary bot." says only what the header already says: take the next sentence.
  const pick = sentences.length > 1 && /^\s*you are\b/i.test(bot.instructions) && sentences[0].length < 25 ? sentences[1] : sentences[0] || '';
  const line = pick.charAt(0).toUpperCase() + pick.slice(1);
  if (line.length <= 90) return line;
  const cut = line.slice(0, 90);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 40 ? cut.lastIndexOf(' ') : 90).replace(/[\s,;:-]+$/, '')}…`;
}
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const botOf = (state, id) => companyBots(state).find(b => b.id === id) || null;

/** The manager shown for a bot: null when it is Solo or reports to the primary. */
function bossOf(state, botId) {
  const boss = managerOf(state, botId), primary = primaryOf(state);
  return boss && boss.id !== primary?.id ? boss : null;
}
/** Everyone one step below a bot. The primary's are the managers and the Solo bots. */
export function directReports(state, botId) {
  const primary = primaryOf(state);
  if (primary?.id !== botId) return reportsOf(state, botId);
  return companyBots(state).filter(b => b.id !== botId && !bossOf(state, b.id));
}

export function roleOf(state, botId) {
  if (primaryOf(state)?.id === botId) return 'Primary';
  return reportsOf(state, botId).length ? 'Manager' : 'Bot';
}
export function teamLine(state, botId) {
  const role = roleOf(state, botId);
  if (role === 'Primary') return role;
  const boss = bossOf(state, botId);
  return `${role} · ${boss ? `${boss.name}'s team` : `reports to ${primaryOf(state)?.name || 'Atlas'}`}`;
}

/* ---------- who a bot may report to ---------- */

const kindOf = (state, bot) => (reportsOf(state, bot.id).length ? 'manager' : 'bot');
/** Every bot that may become `botId`'s manager: not itself, not anyone below it (that
 * would close a loop), not the primary (Solo is that). Managers first. */
export function managerOptions(state, botId = null) {
  const primary = primaryOf(state), below = new Set(botId ? teamOf(state, botId).map(b => b.id) : []);
  return companyBots(state)
    .filter(b => b.id !== botId && b.id !== primary?.id && !below.has(b.id))
    .map((b, i) => ({id: b.id, label: b.name, kind: kindOf(state, b), i}))
    .sort((a, b) => (a.kind === b.kind ? a.i - b.i : a.kind === 'manager' ? -1 : 1))
    .map(({id, label, kind}) => ({id, label, kind}));
}
/** The Move to… choices: the manager options without the current one, then Solo
 * when the bot has a manager other than the primary. Nothing for the primary. */
export function moveTargets(state, botId) {
  if (primaryOf(state)?.id === botId) return [];
  const boss = bossOf(state, botId);
  const list = managerOptions(state, botId).filter(t => t.id !== boss?.id);
  return boss ? [...list, {id: null, label: `Solo (reports to ${primaryOf(state)?.name || 'Atlas'})`, kind: 'solo'}] : list;
}

/** The ⋯ menu. Atlas is never hidden, moved or deleted. */
export function menuItems(state, botId, {pinned = false} = {}) {
  const bot = botOf(state, botId);
  if (!bot) return [];
  const items = [{id: 'message', label: `Message ${bot.name}`}, {id: 'pin', label: pinned ? 'Unpin' : 'Pin'}];
  if (primaryOf(state)?.id === botId) return items;
  const targets = moveTargets(state, botId);
  if (targets.length) items.push({id: 'move', label: 'Move to…', targets});
  items.push({id: 'hide', label: 'Hide'}, {id: 'delete', label: 'Delete…', danger: true});
  return items;
}
/** The confirm dialog for deleting a bot: what goes, that it is final, where its reports go. */
export function deleteCopy(state, botId) {
  const bot = botOf(state, botId), reports = reportsOf(state, botId).length;
  const goes = reports ? ` Its ${reports} ${reports === 1 ? 'report moves' : 'reports move'} to Solo.` : '';
  return {title: `Delete ${bot?.name || 'this bot'}?`, detail: `Its job, memory and permissions are deleted. This can't be undone.${goes} Its threads stay.`};
}

/* ---------- the profile ---------- */

const bookOf = (state, botId) => state?.memory?.rulebooks?.[`bot:${botId}`] || null;
/** A bot's own memory notes (rules), from the snapshot. */
/** `outside`: a tidy-up pass wrote it from something the bot read on a page or in an app, so its sends ask first. */
export const memoryNotes = (state, botId) => (bookOf(state, botId)?.rules || []).map(r => ({id: r.id, text: r.text, source: r.source || 'user', createdAt: r.createdAt || '', ...(r.outside === true && r.enabled !== false ? {outside: true} : {})}));
/** The line under a note written from outside text. */
export const OUTSIDE_NOTE = 'Learned from a page or app it read, so its sends ask you first. Forget it to stop that.';

/** One line for the Model row: the bot's own override, else the workspace default. */
export function modelLine(state, botId) {
  const ai = state?.ai || {}, own = ai.bots?.[botId] || {};
  const provider = (ai.providers || []).find(p => p.id === (own.providerId || ai.defaultProviderId));
  const cliDefault = provider?.kind === 'local-cli' ? provider.model || 'default model' : 'auto';
  const model = own.model || (own.providerId && own.providerId !== ai.defaultProviderId ? '' : ai.defaultModel) || (provider ? cliDefault : state?.aiModel || '');
  const level = cleanEffort(own.effort) || cleanEffort(ai.defaultEffort);
  const effort = level ? ` · ${effortLabel(level)}` : '';
  if (provider) return `${provider.label || 'Saved provider'} · ${model}${effort}`;
  return model || 'Built-in demo';
}

/** The chip in a bot chat's header: the model in a word or two (the model id, or the provider when it runs on
 * its default) and the effort when one is set. It opens the bot's Model page. Null with no saved provider. */
export function modelChip(state, botId) {
  const ai = state?.ai || {}, own = ai.bots?.[botId] || {};
  const provider = (ai.providers || []).find(p => p.id === (own.providerId || ai.defaultProviderId));
  if (!provider) return null;
  const line = modelLine(state, botId), parts = line.split(' · ');
  const model = parts[1] && !['default model', 'auto'].includes(parts[1]) ? parts[1] : provider.label || 'Model';
  const level = EFFORT_LEVELS.find(l => l.id === (cleanEffort(own.effort) || cleanEffort(ai.defaultEffort)));
  return {text: level ? `${model} · ${level.label}` : model, title: `Model: ${line}. Change it`};
}

/** `activityCount` is the log's own total for this bot (GET /api/activity), which is not in the snapshot. */
function scheduleValue(timers, watched) {
  if (!watched) return timers.length === 1 ? timers[0].when : timers.length ? plural(timers.length, 'task') : 'None';
  return [timers.length ? plural(timers.length, 'task') : '', plural(watched, 'page watched', 'pages watched')].filter(Boolean).join(' · ');
}

/** How long ago, in the short words a row has room for. */
function since(value, now) {
  const ms = now - Date.parse(value);
  if (!Number.isFinite(ms)) return '';
  if (ms < 60000) return 'just now';
  if (ms < 3600000) return `${Math.floor(ms / 60000)} min ago`;
  if (ms < 86400000) return `${Math.floor(ms / 3600000)} h ago`;
  return `${Math.floor(ms / 86400000)} d ago`;
}

/** A bot's watched pages, oldest first, as its Schedule page lists them: what (the page, or the words on it), when
 * (how often, last checked, last changed) and any problem. Pure; `state.watches` is the snapshot's `publicWatch`. */
export function watchRows(state, botId, now = Date.now()) {
  return (state?.watches || []).filter(w => w.botId === botId)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map(w => {
      let page = String(w.url || '');
      try { const u = new URL(page); page = (u.host + u.pathname + u.search).replace(/\/$/, ''); } catch { /* keep as typed */ }
      const checking = Boolean(w.requestId);
      const when = [w.on === false ? 'Paused' : '', WATCH_EVERY.find(e => e.id === w.every)?.label || w.everyLabel || '',
        checking ? 'checking now' : w.lastCheckedAt ? `checked ${since(w.lastCheckedAt, now)}` : 'not checked yet',
        w.lastChangedAt ? `changed ${since(w.lastChangedAt, now)}` : ''].filter(Boolean).join(' · ');
      return {id: w.id, url: w.url, what: w.words ? `"${w.words}" on ${page}` : page, when, on: w.on !== false, checking, problem: String(w.problem || '')};
    });
}

export function profileRows(state, botId, {activityCount = 0, canPickModel = true} = {}) {
  const bot = botOf(state, botId);
  if (!bot) return [];
  const notes = memoryNotes(state, botId).length, acts = Number(activityCount) || 0;
  const rules = grantRows(state, botId).length, team = directReports(state, botId).length, timers = scheduleRows(state, botId);
  const rows = [
    {key: 'memory', label: 'Memory', value: notes ? plural(notes, 'note') : 'Empty'},
    {key: 'activity', label: 'Activity', value: acts ? String(acts) : ''},
    // One schedule reads its when ("every day at 08:00"); more read as a count.
    // Watched pages count beside the timers ("1 task · 2 pages watched").
    {key: 'schedule', label: 'Schedule', value: scheduleValue(timers, watchRows(state, botId).length)},
    {key: 'permissions', label: 'Permissions', value: rules ? plural(rules, 'rule') : 'None'},
    // With nothing to pick (the demo has no model) the row is only a value, not a door to an empty page.
    {key: 'model', label: 'Model', value: modelLine(state, botId), ...(canPickModel ? {} : {plain: true})},
  ];
  rows.push({key: 'computer', label: 'Computer', value: 'Idle'});
  if (team) rows.push({key: 'team', label: 'Team', value: plural(team, 'bot')});
  return rows;
}

/** Back from a profile: the thread it was opened from, else the bot's own chat. */
export const profileBackRoute = (botId, fromThread = null) => (fromThread ? {thread: fromThread} : {bot: botId});

/** Where Esc or a close button leaves a page. Pages opened from Settings or the
 * list pop the history entry that opened them; a profile never goes to the Company
 * page: a sub-page goes to its profile, a profile to its thread or bot chat. */
export function closeTarget(route, fromThread = null) {
  if (route?.profile) return route.sub ? {route: {profile: route.profile}, pop: false} : {route: profileBackRoute(route.profile, fromThread), pop: false};
  return {route: {home: true}, pop: Boolean(route?.newBot || route?.company || route?.activity || typeof route?.settings === 'string')};
}

/** What a bot looks like now: its shape, colour index and manager, with the role
 * and position defaults filled in, for the Edit page's starting values. */
export function lookOf(state, botId) {
  const bots = companyBots(state), bot = botOf(state, botId), s = bot?.settings || {};
  const role = roleOf(state, botId);
  return {
    name: bot?.name || '',
    reportsTo: bossOf(state, botId)?.id || null,
    shape: s.shape || (role === 'Primary' ? 'circle' : role === 'Manager' ? 'hexagon' : DEFAULT_SHAPE),
    tint: Number.isInteger(s.tint) ? s.tint : Math.max(0, bots.indexOf(bot)) % TINT_COUNT,
  };
}

/* ---------- new bot and edit ---------- */

export const newBotDefaults = state => ({tint: firstUnusedTint(companyBots(state), TINT_COUNT), shape: DEFAULT_SHAPE});
export const canCreate = ({name} = {}) => String(name ?? '').trim().length > 0;
/** The POST body. A job is optional (it comes from the first chat message); shape
 * is only stored when it is not the plain default, so the bot keeps its role shape. */
export function newBotPayload({name, job = '', tint = 0, shape = DEFAULT_SHAPE, reportsTo = ''} = {}) {
  const settings = {tint: Number(tint) || 0};
  if (shape && shape !== DEFAULT_SHAPE) settings.shape = shape;
  if (reportsTo) settings.reportsTo = reportsTo;
  return {name: String(name ?? '').trim().slice(0, MAX_NAME), instructions: String(job ?? '').trim().slice(0, MAX_JOB) || NO_JOB, settings};
}
/** The PATCH body for an Edit save, with only what changed (null when nothing did). */
export function editChanges(was, now) {
  const out = {}, settings = {};
  const name = String(now.name ?? '').trim().slice(0, MAX_NAME);
  if (name && name !== was.name) out.name = name;
  const boss = now.reportsTo || null;
  if (boss !== (was.reportsTo || null)) settings.reportsTo = boss;
  if (now.shape && now.shape !== was.shape) settings.shape = now.shape;
  if (Number.isInteger(Number(now.tint)) && now.tint !== '' && Number(now.tint) !== was.tint) settings.tint = Number(now.tint);
  // The Computer row is the owner's, so it is sent only when the form had one and it changed (undefined: no row).
  if (now.device !== undefined && (now.device || null) !== (was.device || null)) settings.device = now.device || null;
  // The Signs in as row is the owner's too: no row, no field, nothing sent (any `browserAccount` from a member is a 403).
  if (now.browserAccount !== undefined && (now.browserAccount || null) !== (was.browserAccount || null)) settings.browserAccount = now.browserAccount || null;
  if (Object.keys(settings).length) out.settings = settings;
  return Object.keys(out).length ? out : null;
}

/** The Runs on choice on Edit: Any computer, then each paired computer, labelled by its name, in the order given; a pin on one that is gone shows last.
 * Empty when no computer is paired and nothing is pinned, so the row is not drawn; a pin always shows, so the owner can clear it. `agents` is GET /api/agents; `current` the bot's pin. */
export function deviceOptions(agents, current) {
  const live = (agents || []).filter(a => a.status !== 'revoked');
  const pin = current || '';
  if (!live.length && !pin) return [];
  const list = [{id: '', label: 'Any computer', selected: !pin}, ...live.map(a => ({id: a.id, label: a.name, selected: a.id === pin}))];
  if (pin && !live.some(a => a.id === pin)) list.push({id: pin, label: 'A computer that is no longer paired', selected: true});
  return list;
}

const ACCOUNT_WORD = {'signed-in': ['Signed in', 'good'], 'signed-out': ['Not signed in', 'warn'], unknown: ['Not checked yet', 'warn']};
const NOT_PAIRED = 'Its computer is not paired. Move it to another.';
const LOST_NOTE = 'This site keeps its sign-in outside cookies, so sign in again after the computer restarts.';

/** The browser accounts under Settings → Local agents: each one's name, site, computer by name, whether it is signed in, and
 * a note when its computer is gone or its site keeps the sign-in outside cookies. `agents` is GET /api/agents; a computer
 * that is not in it, or is revoked, is not paired. A state nobody reported reads Not signed in. */
export function accountRows(accounts, agents) {
  const live = (agents || []).filter(a => a.status !== 'revoked');
  return (accounts || []).map(a => {
    const computer = live.find(x => x.id === a.deviceId);
    const [word, tone] = ACCOUNT_WORD[a.state] || ACCOUNT_WORD['signed-out'];
    return {id: a.id, name: a.name, site: a.site, computer: computer?.name || '', word, tone, note: !computer ? NOT_PAIRED : a.lost === true ? LOST_NOTE : ''};
  });
}

/** The computers a browser account can live on: paired, not revoked, and running an app that has the feature
 * (`browser-accounts-v1`). An account put on an older computer would be refused there, so offering it would be a dead end
 * (handoff §6.2 #25). `feature` is the name the computer must report. */
export function accountComputers(agents, feature = 'browser-accounts-v1') {
  return (agents || []).filter(a => a.status !== 'revoked')
    .filter(a => !Array.isArray(a.features) || a.features.length === 0 || a.features.includes(feature));
}

/** The Signs in as choice on Edit: the computer's own browser, then each account as `name · site`; an account that was
 * deleted still shows last, so the owner can clear it. Empty when there is no account and none is named, so the row is
 * not drawn. `accounts` is GET /api/browser-accounts; `current` the bot's `browserAccount`. */
export function accountOptions(accounts, current) {
  const list = accounts || [], pick = current || '';
  if (!list.length && !pick) return [];
  const out = [{id: '', label: "The computer's own browser", selected: !pick}, ...list.map(a => ({id: a.id, label: `${a.name} · ${a.site}`, selected: a.id === pick}))];
  if (pick && !list.some(a => a.id === pick)) out.push({id: pick, label: 'An account that no longer exists', selected: true});
  return out;
}

/* ---------- activity ---------- */

/** The four filter chips, default first, as [filter, label] (shared/activity-log.js is the one list). */
export const ACTIVITY_FILTERS = ACTIVITY_CHIPS.map(c => [c.filter, c.label]);
/** The request for a page of the log: a chip, an optional bot (one profile's own section), a page size and the cursor. */
export function activityUrl({filter = 'all', botId = null, limit = 50, before = null} = {}) {
  const q = [`filter=${encodeURIComponent(filter)}`, `limit=${Math.floor(Number(limit)) || 50}`];
  if (botId) q.push(`bot=${encodeURIComponent(botId)}`);
  if (before) q.push(`before=${encodeURIComponent(before)}`);
  return `/api/activity?${q.join('&')}`;
}
/** Where tapping an entry goes: its thread (the log stores the chat key, a bot id or team-<thread>), else nowhere. */
export function activityTarget(entry) {
  const key = String(entry?.threadId || '');
  if (!key) return null;
  return key.startsWith('team-') ? {thread: key.slice(5)} : {bot: key};
}
/** Entries (newest first) grouped under Today, Yesterday, then dates. */
export function activityDays(rows, now = Date.now()) {
  const days = [];
  for (const row of rows) {
    const label = dayLabel(row.at, new Date(now)), last = days[days.length - 1];
    if (last?.label === label) last.rows.push(row); else days.push({label, rows: [row]});
  }
  return days;
}

/* ---------- the company chart ---------- */

/** Atlas at the top, managers under it, then their teams; Solo bots hang from Atlas.
 * A loop (which the server refuses to store) cannot recurse forever. */
export function companyTree(state) {
  const seen = new Set();
  const node = bot => {
    seen.add(bot.id);
    return {id: bot.id, name: bot.name, role: roleOf(state, bot.id), job: jobOf(bot),
      children: directReports(state, bot.id).filter(b => !seen.has(b.id)).map(node)};
  };
  const primary = primaryOf(state) || companyBots(state)[0];
  return primary ? node(primary) : null;
}

/* ---------- settings ---------- */

const WEEK = 7 * 86400000;
/** Who did the work this week: each bot's turns in the runs of the last seven days.
 * Real counts from the run log, not a share of a subscription limit (that needs a
 * connected subscription). */
export function weekUsage(state, now = Date.now()) {
  const counts = new Map(), names = new Map(companyBots(state).map(b => [b.id, b.name]));
  for (const run of state?.groupRuns || []) {
    if (!(Date.parse(run.createdAt || '') >= now - WEEK)) continue;
    for (const step of run.trace || []) if (step.kind !== 'ask' && names.has(step.botId)) counts.set(step.botId, (counts.get(step.botId) || 0) + 1);
  }
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  const rows = [...counts].map(([botId, count]) => ({botId, name: names.get(botId), count, pct: Math.round(count / total * 100)})).sort((a, b) => b.count - a.count);
  return {total, rows};
}

const SECTIONS = [['general', 'General'], ['look', 'Appearance'], ['models', 'Models and keys'], ['conn', 'Connectors'], ['perm', 'Permissions'], ['usage', 'Usage']];
/** The six sections, then the pages a live server adds (reached from General):
 * notifications and workspaces for anyone, team, agents and data for an admin, About always. */
export function settingsSections({admin = false, demo = true} = {}) {
  const extra = [];
  if (!demo) extra.push(['notifications', 'Notifications'], ['workspaces', 'Workspaces']);
  if (admin && !demo) extra.push(['team', 'Team and access'], ['agents', 'Local agents'], ['data', 'Data and security']);
  extra.push(['about', 'About this build']);
  return [...SECTIONS.map(([key, label]) => ({key, label})), ...extra.map(([key, label]) => ({key, label, extra: true}))];
}
const ALIASES = {ai: 'models', you: 'general', '': 'general'};
/** A section name may carry one argument after its first slash: `perm/<bot id>` is
 * Permissions for that bot. */
const splitSection = name => { const text = String(name ?? ''), at = text.indexOf('/'); return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)]; };
/** The section a route names, or General when it is unknown or not allowed here. */
export function resolveSection(name, sections) {
  const head = splitSection(name)[0], key = ALIASES[head] ?? head;
  return sections.some(s => s.key === key) ? key : 'general';
}
/** The argument after the slash in a section name ('' when there is none). */
export const sectionArg = name => splitSection(name)[1];

/** The first-run checklist on the Chats home: what a new workspace still needs, each step ticked from what is
 * really there and linked to the place that does it. `agents` is how many local agents are paired (GET /api/agents;
 * unknown counts as none), `seen` whether this person has opened Settings → Permissions, `demo` drops the two
 * steps the Pages demo cannot do. The card hides once `complete` or dismissed (a per-person choice, `ac-setup`). */
export function setupChecklist(state, {agents = 0, seen = false, demo = false} = {}) {
  const providers = state?.ai?.providers || [], bots = companyBots(state), primary = primaryOf(state) || bots[0];
  const sent = Object.values(state?.chats || {}).some(list => Array.isArray(list) && list.some(m => m?.role === 'user'))
    || (state?.groupRuns || []).length > 0 || bots.length > 1;
  const all = [
    {id: 'model', label: 'Add a model key or a subscription', done: Boolean(state?.aiEnabled) || providers.length > 0, go: {settings: 'models'}},
    {id: 'agent', label: 'Pair this computer so bots can open pages', done: Number(agents) > 0 || providers.some(p => p?.kind === 'local-cli'), go: {settings: 'agents'}},
    {id: 'task', label: `Send ${primary?.name || 'a bot'} a first task, or make a bot`, done: sent, go: primary ? {bot: primary.id} : {newBot: true}},
    {id: 'connect', label: 'Connect an app', done: (state?.connectors || []).length > 0, go: {settings: 'conn'}},
    {id: 'perm', label: 'Choose what bots may do without asking', done: Boolean(seen) || (state?.grants || []).length > 0 || Boolean(state?.askBasics) || state?.handsOff === true || state?.handsOffOutside === true, go: {settings: 'perm'}},
  ];
  const items = demo ? all.filter(i => i.id !== 'model' && i.id !== 'agent') : all;
  const done = items.filter(i => i.done).length;
  return {items, done, total: items.length, complete: done === items.length};
}

/* ---------- goals ---------- */

/** Every goal control (Start a goal, the goal page's buttons) calls an owner-only route, so it is drawn only for the
 * owner; a member would get a refusal for each tap. The Pages demo has no accounts and is its own owner. */
export const ownsGoals = (state, {demo = false} = {}) => Boolean(demo) || state?.me?.role === 'owner';

/** A goal's own group is named after the goal (a group name holds 80 characters). */
export function goalGroupName(title) {
  const name = String(title ?? '').replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '');
  return (name || 'New goal').slice(0, 80);
}

// The name a role's bot will have (`roleToBot`): its own name, else its key, so the card names what Apply makes.
const roleName = role => String(role?.name || role?.key || '').trim().slice(0, 60) || 'A bot';

const STEP_KINDS = ['go', 'find', 'click', 'type', 'read', 'save'];

/** A service skill drafted in Settings, one step a line: `go /inbox/{thread}`, `find Order number -> order` (saves what
 * it finds), `type Message box -> body` (types the item's `body` parameter), `click Send`. The server's `cleanSkill` is
 * what checks it and keeps it a draft until the owner trusts it; this only turns the lines into steps and names the ones
 * it cannot read. */
export function skillDraft(service, {action = '', steps = '', check = ''} = {}) {
  const problems = [], out = [];
  String(steps ?? '').split(/\r?\n/).forEach((raw, at) => {
    const line = raw.trim();
    if (!line) return;
    const [, kind, rest = ''] = /^(\S+)\s*(.*)$/.exec(line) || [];
    if (!STEP_KINDS.includes(String(kind).toLowerCase())) { problems.push(`Line ${at + 1}: start a step with go, find, click, type, read or save.`); return; }
    const [what, name] = rest.split(/\s*->\s*/);
    const step = {[kind.toLowerCase()]: what.trim()};
    if (name && kind.toLowerCase() === 'type') step.with = name.trim();
    else if (name) step.save = name.trim();
    out.push(step);
  });
  if (!out.length && !problems.length) problems.push('Write at least one step.');
  return {skill: {service: String(service || ''), action: String(action || '').trim(), check: String(check || '').trim(), steps: out}, problems};
}

/** How long a retention window keeps things: a whole number of days, 0 (never prune) to 1825, as the server allows. */
export function retentionDays(raw) {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text) || Number(text) > 1825) return {ok: false, problem: 'Choose a whole number of days from 0 (keep for ever) to 1825.'};
  return {ok: true, days: Number(text)};
}

/** The Apply card intake answers with (spec §4.1): the goal in the owner's words, each service it names with its rules,
 * any site no service profile covers, the team it would make, and the defaults it assumed. Nothing is made until the
 * owner applies it, and a draft the server refused says why and offers no Apply. */
export function intakeCard(out) {
  const roles = out?.blueprint?.roles || [];
  const byKey = new Map(roles.map(r => [r.key, roleName(r)]));
  const problems = (out?.problems || []).map(String);
  return {
    title: String(out?.restated || ''),
    services: (out?.services || []).map(s => ({name: String(s.service || ''), rules: String(s.rules || ''), confirmed: s.rulesConfirmed === true})),
    unknownSites: (out?.unknownSites || []).map(String),
    team: roles.map(r => ({name: roleName(r), job: String(r.job || ''), reportsTo: r.reportsTo ? byKey.get(r.reportsTo) || null : null})),
    assumed: (out?.assumed || []).map(a => ({what: String(a.what || ''), value: String(a.value || '')})),
    problems,
    canApply: out?.ok === true && !problems.length && Boolean(out?.blueprint),
  };
}
