/** One ask mechanism, and the grants an answer can leave behind.
 *
 * A bot never answers "I don't have permission". When it needs something that
 * leaves the app, it asks the owner, and the owner answers Decline, Allow, or
 * Always allow for this bot. Always allow is a grant, and a grant belongs to one
 * bot, one action and, where it means something, one origin (a browser) or one
 * account (a connector). Bots never inherit their creator's grants.
 *
 * Two lists live in the workspace state:
 *   state.asks   [{id, botId, runId, chatKey, action, target, detail, body?, argsHash?, grantScope,
 *                  status 'pending'|'allowed'|'declined', scope 'once'|'always'|null,
 *                  createdAt, answeredAt?, expiresAt?, expired?, requestId?, implies?, covers?}]
 *   state.grants [{botId, action, scope, choice 'always'|'ask'|'deny', at, until?}]
 *
 * An Always allow may end (`until`, an ISO time): after it the grant is no answer at all, so the bot asks
 * again, and the next load sweeps it. `state.handsOff` is the owner's Hands-off switch (presets.js): with it,
 * a send, a post or a connector write that has no rule goes without asking, on every site, in a run that read
 * nothing from outside; `state.handsOffOutside` extends it to runs that did. A rule the owner set (Ask each time,
 * Deny) still wins, above a goal's Send without asking too, and a payment or a delete still asks.
 *
 * The basic kit (ask a bot, make a bot, set a schedule) is never asked about;
 * its limits are checkpoints and the runaway guard. Basic access (open a web page, read a connected app) is
 * allowed until the owner sets Ask each time or Deny for that site or account. Payments (`spend`) ask
 * every time unless the owner sets Always allow for one bot on one site; a payment Deny with no site
 * covers every site.
 *
 * Pure and browser-safe, like the other shared modules: the server and the
 * Pages demo share every rule here.
 */
import {fail} from './errors.js?v=a6de95e422';
import {cleanText} from './core.js?v=a6de95e422';
import {logActivity} from './activity-log.js?v=a6de95e422';
import {MAX_CONTEXT_MESSAGES} from './bot-settings.js?v=a6de95e422';
import {botKey} from './memory.js?v=a6de95e422';

/** What every bot may do without a grant. */
export const BASIC_KIT = ['bot.ask', 'bot.create', 'schedule.set'];
/** The actions that ask. Connector actions are `connector.<name>.read` and `connector.<name>.write.<tool>`; a bare
 * `connector.<name>.write` is the connector-wide grant from before writes were per tool (only its Deny still counts). */
export const ASK_ACTIONS = ['browser.use', 'send', 'post', 'delete', 'spend'];
const CONNECTOR = /^connector\.([a-z0-9_-]+)\.(read|write)(?:\.([A-Za-z0-9_.:-]{1,128}))?$/;
const valid = match => Boolean(match) && !(match[2] === 'read' && match[3]);
const connectorOf = action => { const match = CONNECTOR.exec(String(action ?? '')); return valid(match) ? match : null; };
const isConnector = action => Boolean(connectorOf(action));
/** The connector-wide write grant a per-tool write falls under. */
const umbrellaOf = action => { const match = connectorOf(action); return match?.[3] ? `connector.${match[1]}.write` : null; };

export const isAskAction = action => ASK_ACTIONS.includes(action) || isConnector(action);
export const isBasicKit = action => BASIC_KIT.includes(action);
/** What every bot may do with no grant: open a web page, and read a connected app. A click that sends, posts,
 * deletes or pays on that page is its own action and still asks; so does every connector write. */
export const BASIC_ACCESS = ['browser.use', 'connector read'];
export const isBasicAccess = action => action === 'browser.use' || connectorOf(action)?.[2] === 'read';

export const ASK_ANSWERS = ['decline', 'allow', 'always'];
export const GRANT_CHOICES = ['always', 'ask', 'deny'];
/** The words on the ask card's buttons and the grant picker, verbatim. */
export const ASK_ANSWER_LABELS = {decline: "Don't allow", allow: 'Allow once', always: 'Always allow'};
export const GRANT_LABELS = {always: 'Always allow', ask: 'Ask each time', deny: "Don't allow"};
/** An ask that covers more than one site is only Decline or Allow: a grant is for one site, so no single
 * Always allow can mean what it shows. A payment with no site has no Always allow either. */
export const askChoices = (action, {acrossSites = false, site = true} = {}) => (acrossSites || (action === 'spend' && !site) ? ['decline', 'allow'] : [...ASK_ANSWERS]);
/** Does this ask cover more than one site? `covers` is every (action, scope) pair one ask stands for. */
export const acrossSites = ask => new Set([ask?.grantScope, ...(ask?.covers || []).map(c => c?.scope)].filter(Boolean)).size > 1;
/** A payment rule with no site is Ask each time or Deny: an Always allow is for one site. */
export const grantChoices = (action, {site = true} = {}) => (action === 'spend' && !site ? ['ask', 'deny'] : [...GRANT_CHOICES]);

export const ASK_EXPIRY_MS = 24 * 3600000;
/** Settled asks kept in state; a pending one is never dropped. */
export const MAX_SETTLED_ASKS = 500;

const iso = () => new Date().toISOString();
export const botIds = state => new Set((state.groups || []).flatMap(g => (g.bots || []).map(b => b.id)));

/** The actions whose grant is for one site: a page, and a Send, Post or Delete click on it. */
const PER_ORIGIN = ['browser.use', 'send', 'post', 'delete'];
const SITE_WORD = {'browser.use': 'browser', send: 'send', post: 'post', delete: 'delete', spend: 'payment Always allow'};
/** A payment's grant is for one site, or (Ask each time or Deny only) for every site. */
const originOf = target => { try { const url = new URL(String(target ?? '')); return /^https?:$/.test(url.protocol) ? url.origin.toLowerCase() : ''; } catch { return ''; } };

/** Where a grant applies: the origin for a browser page or a click on one, the account for a connector,
 * the site for a payment (Ask each time or Deny may also be for every site, with no scope). */
export function scopeOf({action, target} = {}) {
  if (PER_ORIGIN.includes(action) || action === 'spend') return originOf(target);
  if (isConnector(action)) return cleanText(String(target ?? ''), 200).toLowerCase();
  return '';
}

const botNameOf = (state, id) => (state.groups || []).flatMap(g => g.bots || []).find(b => b.id === id)?.name || 'A bot';
/** What a grant lets a bot do, as the end of a sentence. */
function verbOf(action, scope) {
  if (action === 'browser.use') return `open ${scope.replace(/^https?:\/\//, '')}`;
  if (action === 'spend') return scope ? `pay on ${scope.replace(/^https?:\/\//, '')}` : 'spend money';
  const connector = connectorOf(action);
  if (connector) return `${connector[2]} ${connector[1]}${connector[3] ? ` with ${connector[3]}` : ''}${scope ? ` (${scope})` : ''}`;
  return scope ? `${action} on ${scope.replace(/^https?:\/\//, '')}` : action;
}
/** The log's sentence for a grant change. */
const grantSentence = (name, action, scope, choice) => {
  const verb = verbOf(action, scope);
  return choice === 'always' ? `${name} is always allowed to ${verb}.` : choice === 'deny' ? `${name} is not allowed to ${verb}.` : `${name} will ask you each time to ${verb}.`;
};

const sameGrant = (g, botId, action, scope) => g?.botId === botId && g.action === action && g.scope === scope;

/** Has this grant's end passed? A grant with no end never ends. */
export const grantEnded = (grant, now = iso()) => Boolean(grant?.until) && !(Date.parse(grant.until) > Date.parse(now));

/** What the owner has said about this bot doing this: 'always', 'ask', 'deny', or null for nothing yet
 * (or for an Always allow whose end has passed). A payment Always allow with no site is refused here too
 * (a doctored backup could carry one). */
export function grantFor(state, botId, action, scope = '', now = iso()) {
  if (!botIds(state).has(botId)) return null;
  const grant = (state.grants || []).find(g => sameGrant(g, botId, action, scope || ''));
  if (!grant || !GRANT_CHOICES.includes(grant.choice) || grantEnded(grant, now)) return null;
  if (action === 'spend' && grant.choice === 'always' && !grant.scope) return 'ask';
  return grant.choice;
}

export const grantsOf = (state, botId) => (state.grants || []).filter(g => g?.botId === botId);

const YEAR_MS = 366 * 86400000;
/** An Always allow's end: null for none, else an ISO time in the future and within a year. */
export function cleanUntil(until, now = iso()) {
  if (until === undefined || until === null || until === '') return null;
  const at = Date.parse(String(until));
  if (!Number.isFinite(at)) fail('Say when it ends as a time.');
  if (at <= Date.parse(now)) fail('An end must be in the future.');
  if (at - Date.parse(now) > YEAR_MS) fail('An end must be within a year.');
  return new Date(at).toISOString();
}
/** The ends the ask card offers. `untilFor` turns one into a time: '1h' an hour from now, 'today' the end of this
 * local day (the browser's clock, so "today" is the owner's), anything else no end. */
export const UNTIL_CHOICES = [['always', 'Always'], ['1h', 'For 1 hour'], ['today', 'For today']];
export function untilFor(choice, now = new Date()) {
  const at = new Date(now);
  if (choice === '1h') return new Date(at.getTime() + 3600000).toISOString();
  if (choice === 'today') { at.setHours(23, 59, 59, 999); return at.toISOString(); }
  return null;
}

/** Set one grant, replacing the same key. Refuses a payment Always allow with no site, an action that is
 * not asked about, a browser grant with no site and a connector grant with no account. */
export function setGrant(state, botId, action, scope, choice, now = iso(), {log = true, threadId = null, until = null} = {}) {
  if (!isAskAction(action)) fail(`"${String(action ?? '').slice(0, 60)}" is not something a bot asks about.`);
  if (!GRANT_CHOICES.includes(choice)) fail('Choose always, ask or deny.');
  if (!botIds(state).has(botId)) fail('Bot not found.', 404);
  const where = PER_ORIGIN.includes(action) || isConnector(action) || action === 'spend' ? scopeOf({action, target: scope}) : '';
  if ((PER_ORIGIN.includes(action) || (action === 'spend' && choice === 'always')) && !where) fail(`A ${SITE_WORD[action]} grant is for one site. Say which.`);
  if (isConnector(action) && !where) fail('A connector grant is for one account. Say which.');
  // Only an Always allow ends; Ask each time and Deny stand until the owner changes them.
  const end = choice === 'always' ? cleanUntil(until, now) : null;
  state.grants ??= [];
  let found = state.grants.find(g => sameGrant(g, botId, action, where));
  if (found) Object.assign(found, {choice, at: now});
  else state.grants.push(found = {botId, action, scope: where, choice, at: now});
  if (end) found.until = end; else delete found.until;
  if (log) logActivity(state, {botId, kind: 'perm', text: grantSentence(botNameOf(state, botId), action, where, choice) + (end ? ` Until ${end.slice(0, 16).replace('T', ' ')} UTC.` : ''), threadId, now});
  return found;
}

/** A grant as Undo needs it: what it was, or `choice: null` when there was none. */
const priorOf = (state, botId, action, scope) => {
  const g = (state.grants || []).find(x => sameGrant(x, botId, action, scope));
  return g ? {botId, action, scope, choice: g.choice, ...(g.until ? {until: g.until} : {})} : {botId, action, scope, choice: null};
};
export const grantPrior = priorOf;

/** The owner's Hands-off switch: true lets every bot send, post and change connected apps with no rule, on every
 * site. Payments and deletes still ask; a rule the owner set still wins. Logged like a grant change. */
export function setHandsOff(state, on, now = iso()) {
  if (typeof on !== 'boolean') fail('Say true or false.');
  state.handsOff = on;
  logActivity(state, {kind: 'perm', text: on ? 'Bots now send, post and change connected apps without asking. Payments and deletes still ask.' : 'Bots now ask before sending, posting or changing a connected app.', now});
  return {handsOff: on};
}

/** The owner's second Hands-off switch, "Also after a bot has read outside content": with it and Hands-off both on,
 * Hands-off also covers a run that read a page, a connector result, an outside event, or marked chat or memory. Off
 * by default; a rule the owner set still wins, and payments and deletes still ask. Logged like a grant change. */
export function setHandsOffOutside(state, on, now = iso()) {
  if (typeof on !== 'boolean') fail('Say true or false.');
  state.handsOffOutside = on;
  logActivity(state, {kind: 'perm', text: on ? 'Hands-off now also covers bots that have read a web page, an app or an outside message.' : 'Bots that have read a web page, an app or an outside message ask again before sending, posting or changing a connected app.', now});
  return {handsOffOutside: on};
}

/** Put a goal's Send without asking where an Undo says it was. The owner's alone (the routes that reach it are), and
 * logged as a goal change like the ceilings route. */
export function setGoalSendWithoutAsking(state, goalId, on, now = iso()) {
  const goal = (state.goals || []).find(g => g?.id === goalId);
  if (!goal || (goal.ceilings?.sendWithoutAsking === true) === on) return false;
  goal.ceilings = {...(goal.ceilings || {}), sendWithoutAsking: on};
  goal.updatedAt = now;
  logActivity(state, {kind: 'goal', text: `${goal.title ? `"${cleanText(goal.title, 80)}"` : 'A goal'}: Send without asking is ${on ? 'on' : 'off'}.`, now});
  return true;
}

/** Put permissions back the way an Undo snapshot says: `{askBasics?, handsOff?, handsOffOutside?, goals?: [{goalId,
 * sendWithoutAsking}], grants?: [{botId, action, scope, choice|null, until?}]}`. A null choice removes the rule. Each grant goes through setGrant, so a restore can never
 * hold what a grant cannot (an every-site payment Always allow); an end already past removes the rule. */
export function restorePermissions(state, undo, now = iso()) {
  if (!undo || typeof undo !== 'object') fail('Send what to put back.');
  if ('grants' in undo && !Array.isArray(undo.grants)) fail('Grants must be a list.');
  if ('goals' in undo && !Array.isArray(undo.goals)) fail('Goals must be a list.');
  for (const key of ['askBasics', 'handsOff', 'handsOffOutside']) if (key in undo && typeof undo[key] !== 'boolean') fail('Say true or false.');
  const goals = (undo.goals || []).slice(0, 200);
  if (goals.some(g => typeof g?.sendWithoutAsking !== 'boolean')) fail('Say true or false.');
  if ('askBasics' in undo && Boolean(state.askBasics) !== undo.askBasics) setAskBasics(state, undo.askBasics, now);
  if ('handsOff' in undo && Boolean(state.handsOff) !== undo.handsOff) setHandsOff(state, undo.handsOff, now);
  if ('handsOffOutside' in undo && Boolean(state.handsOffOutside) !== undo.handsOffOutside) setHandsOffOutside(state, undo.handsOffOutside, now);
  for (const g of goals) setGoalSendWithoutAsking(state, String(g.goalId ?? ''), g.sendWithoutAsking, now);
  for (const g of (undo.grants || []).slice(0, 500)) {
    const botId = String(g?.botId ?? ''), action = String(g?.action ?? ''), scope = String(g?.scope ?? '');
    const gone = g?.choice === null || g?.choice === undefined || (g.until && grantEnded(g, now));
    if (!gone) { setGrant(state, botId, action, scope, g.choice, now, {until: g.until || null}); continue; }
    const before = (state.grants || []).length;
    state.grants = (state.grants || []).filter(x => !sameGrant(x, botId, action, scope));
    if (state.grants.length !== before) logActivity(state, {botId, kind: 'perm', text: `${botNameOf(state, botId)}'s rule to ${verbOf(action, scope)} was removed.`, now});
  }
  return {askBasics: Boolean(state.askBasics), handsOff: Boolean(state.handsOff), handsOffOutside: state.handsOffOutside === true};
}

/** The owner's switch: `ask` true makes every bot ask before it opens a page or reads a connected app, as
 * it does for everything else; false (the default) lets them. Logged like a grant change. */
export function setAskBasics(state, ask, now = iso()) {
  if (typeof ask !== 'boolean') fail('Say true or false.');
  state.askBasics = ask;
  logActivity(state, {kind: 'perm', text: ask ? 'Bots now ask before opening a web page or reading a connected app.' : 'Bots now open web pages and read connected apps without asking.', now});
  return {askBasics: ask};
}

const settled = ask => ask.status !== 'pending';

/** The gate for one action: allowed, refused with a place to change it, or an ask is needed.
 * Only an explicit grant allows. The old permission checkbox and "run without asking" are settings a
 * member can change, so they read as Ask each time. */
/** What Hands-off lets through with no rule: a send, a post, a connector write. Never a payment or a delete. */
export const handsOffCovers = action => action === 'send' || action === 'post' || connectorOf(action)?.[2] === 'write';

/** A goal's own answer on sending without asking (spec §8.2). A goal sends only if its ceilings say so, whatever the
 * workspace's Hands-off switch says; the default is off. A Deny is unaffected, and a payment or a delete always asks.
 * Returns `allow`, `ask`, or null when a goal says nothing about this action. */
function goalCeiling(state, goalId, action) {
  if (!goalId) return null;
  const goal = (state?.goals || []).find(g => g.id === goalId);
  if (!goal) return null;
  if (!handsOffCovers(action)) return null;
  return goal.ceilings?.sendWithoutAsking === true ? 'allow' : 'ask';
}

export function verdict(state, bot, action, target = '', {readPrivate = false, outside = false, tainted = false, goalId = null, now = iso()} = {}) {
  if (isBasicKit(action)) return {verdict: 'allow', scope: ''};
  if (!isAskAction(action)) return {verdict: 'deny', scope: '', message: `${bot?.name || 'This bot'} cannot do that.`};
  // `target` may be the page URL or the origin itself; a connector's is its account.
  const scope = scopeOf({action, target});
  const umbrella = umbrellaOf(action);
  // A Deny on the connector-wide write (from before writes were per tool) still covers every write tool.
  // A payment Deny with no site covers every site; otherwise the site's own grant, then the every-site one.
  const everywhere = action === 'spend' && scope ? grantFor(state, bot?.id, action, '', now) : null;
  const choice = (umbrella && grantFor(state, bot?.id, umbrella, scope, now) === 'deny') || everywhere === 'deny' ? 'deny' : grantFor(state, bot?.id, action, scope, now) ?? everywhere;
  // A goal's ceilings decide sending without asking, above a chat Always allow and above Hands-off. Its Send without
  // asking is the owner's choice, so it covers a run that read outside text too. A rule the owner set for this site
  // (Deny, Ask each time) still wins, and a payment or a delete is not something a ceiling covers.
  const goalSay = goalCeiling(state, goalId, action);
  if (goalSay && choice !== 'deny' && choice !== 'ask') return {verdict: goalSay, scope};
  if (choice === 'always') return {verdict: 'allow', scope};
  if (choice === 'deny') {
    const name = bot?.name || 'this bot';
    return {verdict: 'deny', scope, message: `${name} is set to Don't allow for this. Change it on ${name}'s profile → Permissions.`};
  }
  // The basics need no answer. But once this run has read private data, a page on a site the bot has no grant
  // for, or a read on a connector that did not supply that data, asks: an address or a query is enough to carry
  // what was read off. The caller says which basics the guard is for (`readPrivate`, per need in `decide`).
  // `askBasics` is the owner's switch to have even these asked (Settings → Permissions).
  if (choice === null && !state?.askBasics && isBasicAccess(action) && !readPrivate) return {verdict: 'allow', scope};
  // Hands-off: the owner chose to let sends, posts and connector writes go with no rule (Settings → Permissions).
  // A run an outside event started (`outside`) read text no owner wrote, so by default Hands-off does not cover it: it
  // asks. `tainted`: the run has read something from outside (a connector result, a page, an outside event). Its text
  // may have been written by someone else, so a send or write asks even with Hands-off on. `readPrivate`: it read the
  // owner's private data, which a write elsewhere could carry off. The owner may lift all three with "Also after a bot
  // has read outside content" (`handsOffOutside`): automated publishing is the owner's choice.
  const clean = !outside && !readPrivate && !tainted;
  if (choice === null && state?.handsOff === true && (clean || state?.handsOffOutside === true) && handsOffCovers(action)) return {verdict: 'allow', scope};
  return {verdict: 'ask', scope};
}

/** Whether a run has read anything from outside: an outside event's body, or any web page it opened (`browserRequests`
 * done for that run, or for the chat when there is no run). Connector reads are tracked on the run itself.
 *
 * A run is also handed the recent replies in its chat (`threadContext`), so a reply written by another run that read
 * outside content carries that text in: it counts too. The scan covers the last `MAX_CONTEXT_MESSAGES` lines, a
 * superset of what `threadContext` sends. The notes a bot turn is handed (its chat recap, its own rules) count when a
 * tidy-up pass wrote them from outside text (`memoryCarriesOutside`). A prior run that retention has removed is no
 * longer known and counts as clean (SECURITY.md, Known limitations). */
export function outsideRead(state, {runId = null, chatKey = null, botId = null, outsideInput = false} = {}) {
  if (outsideInput) return true;
  const run = runId && Array.isArray(state?.groupRuns) ? state.groupRuns.find(r => r?.id === runId) : null;
  const memoryChat = chatKey || run?.chatKey || (run?.groupId ? `team-${run.groupId}` : null);
  if (memoryCarriesOutside(state, {botId, chatKey: memoryChat})) return true;
  // The run's own marks: what it read, and marked memory any of its turns was handed (`outsideMemory`).
  if (runReadOutside(state, run)) return true;
  if (!runId && !chatKey) return false;
  const ours = r => runId ? r.runId === runId : !r.runId && r.chatKey === chatKey;
  if ((state?.browserRequests || []).some(r => r?.status === 'done' && ours(r))) return true;
  return Boolean(runId) && threadCarriesOutside(state, runId);
}

/** What makes a run's own replies outside text: the same marks the page and connector guards read. */
function runReadOutside(state, run) {
  if (!run) return false;
  if (run.outsideInput === true || run.readPrivate === true || run.connectorPage) return true;
  if (Array.isArray(run.readFrom) && run.readFrom.length) return true;
  if (run.readPages === true || run.outsideMemory === true) return true;
  // A bot on a fallback model searched this chat's older lines and a hit was outside text (`search_chat`).
  if (run.readOldChat === true) return true;
  return (state?.browserRequests || []).some(r => r?.status === 'done' && r.runId === run.id);
}

/** Keep what pruned records said about outside text on what remains. A finished page request about to be dropped
 * marks its run (`readPages`); a run about to be dropped marks its replies in the chat and the group log
 * (`outside`), which are never pruned and stay in the window a later run is handed. */
export function keepOutsideMarks(state, {requests = [], runs = []} = {}) {
  const groupRuns = Array.isArray(state?.groupRuns) ? state.groupRuns : [];
  for (const request of requests) {
    if (request?.status !== 'done' || !request.runId) continue;
    const run = groupRuns.find(r => r?.id === request.runId);
    if (run) run.readPages = true;
  }
  for (const run of runs) {
    if (!run?.id || !runReadOutside(state, run)) continue;
    const logs = [state?.chats?.[run.chatKey || `team-${run.groupId}`], run.groupId ? state?.groupMessages?.[run.groupId] : null];
    for (const log of logs) for (const message of Array.isArray(log) ? log : []) {
      if (message?.role === 'bot' && message.runId === run.id) message.outside = true;
    }
  }
}

/** Does any bot reply among `messages` come from a run that read outside content? */
export function messagesCarryOutside(state, messages, {except = null} = {}) {
  const runs = Array.isArray(state?.groupRuns) ? state.groupRuns : [];
  const replies = (Array.isArray(messages) ? messages : []).filter(m => m?.role === 'bot' && !(except && m.runId === except));
  if (replies.some(m => m.outside === true)) return true;
  const ids = new Set(replies.filter(m => m.runId).map(m => m.runId));
  for (const id of ids) if (runReadOutside(state, runs.find(r => r?.id === id))) return true;
  return false;
}

/** Do the notes a bot turn is handed carry outside text? A chat recap or an enabled rule a tidy-up pass wrote from a
 * conversation that held some is marked `outside` (`mergeConsolidation`); a recap still built from the stored lines
 * quotes the chat's last two replies, so those are checked as they stand. The bot's own summary carries the mark of
 * the pass that wrote it (`summaryOutside`). The company notebook is the owner's own. */
export function memoryCarriesOutside(state, {botId = null, chatKey = null} = {}) {
  const memory = state?.memory;
  if (!memory || typeof memory !== 'object') return false;
  const chat = chatKey ? memory.chats?.[chatKey] : null;
  if (chat?.outside === true) return true;
  if (chat && !chat.summarizedAt) {
    const replies = (state?.chats?.[chatKey] || []).filter(m => m?.role === 'bot' && m.text && !m.step).slice(-2);
    if (messagesCarryOutside(state, replies)) return true;
  }
  const book = botId ? memory.rulebooks?.[botKey(botId)] : null;
  if (book?.summaryOutside === true && book.summary) return true;
  return Boolean(book?.rules?.some(rule => rule?.outside === true && rule.enabled !== false));
}

/** Will a tidy-up pass over this book and chat read outside text? It is sent the chat's recent lines, its recap and
 * the book's rules, so any of them carrying some makes what the pass writes outside text too. */
export function consolidationReadsOutside(state, {key, chatKey = null, messages = []} = {}) {
  const recent = (Array.isArray(messages) ? messages : []).filter(m => m && ['user', 'bot'].includes(m.role)).slice(-MAX_CONTEXT_MESSAGES);
  if (messagesCarryOutside(state, recent)) return true;
  const memory = state?.memory;
  if (chatKey && memory?.chats?.[chatKey]?.outside === true) return true;
  return Boolean(memory?.rulebooks?.[key]?.rules?.some(rule => rule?.outside === true));
}

function threadCarriesOutside(state, runId) {
  const runs = Array.isArray(state?.groupRuns) ? state.groupRuns : [];
  const run = runs.find(r => r?.id === runId);
  if (!run) return false;
  const chat = state?.chats?.[run.chatKey || `team-${run.groupId}`];
  if (!Array.isArray(chat)) return false;
  return messagesCarryOutside(state, chat.filter(m => m && ['user', 'bot'].includes(m.role)).slice(-MAX_CONTEXT_MESSAGES), {except: runId});
}

/** The need the owner already declined in this task, or null. `declined` is the run's [{action, scope}]: only that
 * action on that site or account stays closed; everything else asks or goes as usual. */
export const declinedNeed = (declined, needs) => (Array.isArray(declined) && declined.length
  ? needs.find(n => declined.some(d => d?.action === n.action && (d.scope || '') === scopeOf(n))) || null : null);

/** One action after another, riskiest first: any Deny stops it, otherwise the first one that is not
 * yet Always allow is what the owner is asked about. `needs` is [{action, target, detail}]. */
export function decide(state, bot, needs, guard = {}) {
  let ask = null;
  const rest = [];
  for (const need of needs) {
    // `guard.readPrivate` may be a test of one need: the guard is per page or per connector, not per request.
    const v = verdict(state, bot, need.action, need.target, typeof guard.readPrivate === 'function' ? {...guard, readPrivate: Boolean(guard.readPrivate(need))} : guard);
    if (v.verdict === 'deny') return {verdict: 'deny', need, message: v.message};
    if (v.verdict === 'ask' && !ask) ask = {...need, scope: v.scope};
    else if (v.verdict === 'ask') rest.push({...need, scope: v.scope});
  }
  if (!ask) return {verdict: 'allow'};
  // `asked`: everything one ask must stand for, riskiest first. Always allow on the riskiest ask also
  // covers the rest of what the same request needs on that site.
  return {verdict: 'ask', need: ask, asked: [ask, ...rest], implies: rest.filter(n => n.scope === ask.scope).map(n => ({action: n.action, scope: n.scope}))};
}

/** Create a pending ask. An ask from an unattended run (nobody typed in it) lapses after 24 hours. */
export function createAsk(state, {botId, runId = null, chatKey = null, action, target = '', detail = '', body = '', argsHash = '', unattended = false, requestId = null, implies = [], covers = [], now = iso(), makeId = () => crypto.randomUUID()} = {}) {
  if (!isAskAction(action)) fail(`"${String(action ?? '').slice(0, 60)}" is not something a bot asks about.`);
  if (!botId) fail('An ask needs the bot that is asking.');
  const ask = {
    id: makeId(), botId, runId, chatKey, action,
    target: cleanText(String(target ?? ''), 2000), detail: cleanText(String(detail ?? ''), 4000),
    // The whole text a write would carry (an email body), for the card to show in full; and the fingerprint of the arguments shown.
    ...(typeof body === 'string' && body ? {body: body.slice(0, 20000)} : {}),
    ...(typeof argsHash === 'string' && argsHash ? {argsHash: argsHash.slice(0, 64)} : {}),
    grantScope: scopeOf({action, target}), status: 'pending', scope: null, createdAt: now,
    ...(unattended ? {expiresAt: new Date(Date.parse(now) + ASK_EXPIRY_MS).toISOString()} : {}),
    ...(requestId ? {requestId} : {}),
    ...(implies.length ? {implies} : {}),
    ...(covers.length > 1 ? {covers: covers.map(c => ({action: c.action, scope: c.scope || ''}))} : {}),
  };
  return pushAsk(state, ask);
}

/** Add an ask to the state. Settled history is bounded; an ask nobody has answered never is. */
function pushAsk(state, ask) {
  state.asks ??= [];
  state.asks.push(ask);
  const open = state.asks.filter(a => !settled(a));
  const done = state.asks.filter(settled);
  if (done.length > MAX_SETTLED_ASKS) state.asks = [...done.slice(-MAX_SETTLED_ASKS), ...open].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return ask;
}

/** The sign-in ask: a card that asks the owner to sign a browser account in from the phone (Take control, sign in,
 * Hand back). It is not a permission: `'signin'` is not in ASK_ACTIONS, so no grant, rule card or backup row can name
 * it, and Allow and Always allow are refused. */
export const SIGNIN_ASK = 'signin';
export const isSigninAsk = ask => ask?.kind === SIGNIN_ASK && ask?.action === SIGNIN_ASK;
export const SIGNIN_REFUSAL = 'This card is answered by signing in: tap Take control, sign in, then Hand back.';

/** Create the pending sign-in ask for one browser account and remember it as the account's open card
 * (`state.signinPending[accountId]`). It always lapses after 24 hours, attended or not. */
export function createSigninAsk(state, {botId, runId = null, chatKey = null, account, now = iso(), makeId = () => crypto.randomUUID()} = {}) {
  if (!botId) fail('An ask needs the bot that is asking.');
  if (!account?.id || !account.site) fail('A sign-in ask needs a browser account with a site.');
  const name = cleanText(String(account.name ?? ''), 200);
  const ask = {
    id: makeId(), kind: SIGNIN_ASK, action: SIGNIN_ASK, botId, runId, chatKey,
    accountId: account.id, accountName: name, site: account.site, url: `https://${account.site}/`,
    detail: `signing in to ${account.site} as ${name}`, target: '', grantScope: '',
    status: 'pending', scope: null, createdAt: now, expiresAt: new Date(Date.parse(now) + ASK_EXPIRY_MS).toISOString(),
  };
  pushAsk(state, ask);
  (state.signinPending ??= {})[account.id] = ask.id;
  return ask;
}

/** The account's open sign-in card, or null. An entry whose ask is gone or settled, or whose bot left the roster, is
 * dropped from the map here, so a stale one never blocks a new card. */
/** The bot that signs in as an account, if any: the first in roster order whose owner-only `browserAccount` names it. */
function signsInAs(state, accountId) {
  for (const group of state.groups || []) for (const bot of group.bots || []) if (bot.settings?.browserAccount === accountId) return bot;
  return null;
}

/** The account's open sign-in card, or null.
 *
 * A card belongs to its account, not to the bot that happened to make it: when that bot is deleted, another bot that
 * signs in as the same account takes it over, so the pages held on the card still find it and Hand back still answers
 * it. Only when no bot signs in as the account any more is the card dropped (and `signin_pending` cleaned up). */
export function openSigninAsk(state, accountId) {
  const map = state.signinPending;
  if (!map || typeof map !== 'object' || !(accountId in map)) return null;
  const ask = (state.asks || []).find(a => a.id === map[accountId]);
  if (ask && isSigninAsk(ask) && ask.status === 'pending') {
    if (botIds(state).has(ask.botId)) return ask;
    // The bot that made it is gone: hand the card to another bot that still signs in as this account.
    const next = signsInAs(state, accountId);
    if (next) { ask.botId = next.id; return ask; }
  }
  delete map[accountId];
  return null;
}

/** Did this run say Not now to the account's sign-in card (or let it lapse)? `resumeAfterAsks` keeps that decline per
 * account in `run.declinedAsks` (`{action: 'signin', scope: accountId}`), and nothing in the run asks for that sign-in
 * again: no hold, no second card, no notice. */
export const signinDeclined = (run, accountId) => Boolean(accountId) && (run?.declinedAsks || []).some(d => d?.action === SIGNIN_ASK && d.scope === accountId);

/** True when another pending ask still holds this run. */
const holds = (state, ask) => (state.asks || []).some(a => a.runId === ask.runId && a.id !== ask.id && a.status === 'pending');
const parked = (state, runId) => runId ? (state.groupRuns || []).find(r => r.id === runId && r.status === 'awaiting_ask') || null : null;

/** The owner's answer. Always allow also stores the grant for this bot, this action and this origin or
 * account (and for the rest of what the same request needed). Returns the ask and the run to resume:
 * only when that run is still waiting on asks and this was the last one. An answer to an ask whose run
 * was cancelled or deleted is recorded, its grant stands, and nothing resumes. */
export function answerAsk(state, askId, answer, now = iso(), {until = null} = {}) {
  if (!ASK_ANSWERS.includes(answer)) fail('Answer decline, allow or always.');
  const ask = (state.asks || []).find(a => a.id === askId);
  if (!ask) fail('Ask not found.', 404);
  // A sign-in card is answered by signing in, never by a grant. Declining it only closes it: the server fans the
  // run's held requests out (src), since this rule has no run to resume.
  if (isSigninAsk(ask) && answer !== 'decline') fail(SIGNIN_REFUSAL, 409);
  if (answer === 'always' && ask.action === 'spend' && !ask.grantScope) fail("This payment has no site to remember. Choose Allow once or Don't allow.");
  if (answer === 'always' && acrossSites(ask)) fail("This ask covers more than one site, and a grant is for one. Choose Allow once or Don't allow.");
  if (ask.status !== 'pending') fail('This ask was already answered.', 409);
  const end = answer === 'always' ? cleanUntil(until, now) : null;
  ask.status = answer === 'decline' ? 'declined' : 'allowed';
  ask.scope = answer === 'always' ? 'always' : answer === 'allow' ? 'once' : null;
  ask.answeredAt = now;
  delete ask.expiresAt;
  // What the rules were before, so the owner's Undo can put them back (restorePermissions).
  const undo = {grants: []};
  if (answer === 'always' && botIds(state).has(ask.botId)) {
    const keys = [[ask.action, ask.grantScope], ...(ask.implies || []).filter(x => x.scope === ask.grantScope).map(x => [x.action, x.scope])];
    for (const [action, scope] of keys) undo.grants.push(priorOf(state, ask.botId, action, scopeOf({action, target: scope})));
    // One entry for the answer, in the chat it was asked in; what the same request also covered is not a second event.
    setGrant(state, ask.botId, ask.action, ask.grantScope, 'always', now, {threadId: ask.chatKey, until: end});
    for (const extra of ask.implies || []) if (extra.scope === ask.grantScope) setGrant(state, ask.botId, extra.action, extra.scope, 'always', now, {log: false, until: end});
  }
  if (isSigninAsk(ask)) {
    if (state.signinPending?.[ask.accountId] === ask.id) delete state.signinPending[ask.accountId];
    return {ask, resumeRunId: null};
  }
  const run = parked(state, ask.runId);
  return {ask, resumeRunId: run && !holds(state, ask) ? run.id : null, ...(undo.grants.length ? {undo} : {})};
}

/** Decline every ask whose 24 hours are up. Returns them and the runs that may now go on. */
export function expireAsks(state, now = iso()) {
  const expired = [];
  for (const ask of state.asks || []) {
    if (ask.status !== 'pending' || !ask.expiresAt || Date.parse(ask.expiresAt) > Date.parse(now)) continue;
    Object.assign(ask, {status: 'declined', scope: null, answeredAt: now, expired: true});
    delete ask.expiresAt;
    expired.push(ask);
  }
  const resumeRunIds = [...new Set(expired.map(a => parked(state, a.runId) && !holds(state, a) ? a.runId : null).filter(Boolean))];
  return {expired, resumeRunIds};
}

/** A run ended (or a bot went away) with asks still open: they stay answerable for a day, then lapse. */
export function orphanAsks(state, match, now = iso()) {
  for (const ask of state.asks || []) {
    if (ask.status === 'pending' && !ask.expiresAt && match(ask)) ask.expiresAt = new Date(Date.parse(now) + ASK_EXPIRY_MS).toISOString();
  }
}

/** An ask whose run is no longer parked on it (stopped, deleted, cut by a restore) cannot resume anything:
 * give it the 24 hours every orphan gets. Run on every load, so a restored backup cannot leave an ask in
 * Needs you for ever. */
export function lapseOrphans(state, now = iso()) {
  const parkedIds = new Set((state.groupRuns || []).filter(r => r.status === 'awaiting_ask').map(r => r.id));
  orphanAsks(state, ask => ask.runId && !parkedIds.has(ask.runId), now);
}

/** Runs parked on questions that are all answered, or that no longer exist. A run reaches `awaiting_ask` with its asks
 * in the same store write; if the write that should carry it on afterwards fails, the status stays and nothing else
 * looks at it: `markInterrupted` skips `awaiting_ask` and `orphanAsks` only walks the asks. The ask sweep retries these,
 * so a failed resume is a delay, not a run parked for ever (handoff §6.2). */
export function orphanedRuns(state) {
  return (state.groupRuns || []).filter(run => {
    if (run.status !== 'awaiting_ask') return false;
    return !(run.askIds || []).some(id => (state.asks || []).some(ask => ask.id === id && ask.status === 'pending'));
  });
}

/** Every ask still waiting on the owner, newest first: the "Needs you" list. */
export const pendingAsks = state => (state.asks || []).filter(a => a.status === 'pending').reverse();

/** Drop grants that cannot be honoured: a bot that is gone, an action nobody asks about, a choice
 * that is not one, a payment set to Always with no site, a per-site grant with no site (a Send, Post or Delete
 * grant stored before those were per site). A connector-wide write Always allow (from before writes
 * were per tool) becomes Ask each time. Idempotent; run on every load and restore. */
export function sweepGrants(state, now = iso()) {
  const ids = botIds(state);
  for (const g of Array.isArray(state.grants) ? state.grants : []) {
    if (g && g.choice === 'always' && /^connector\.[a-z0-9_-]+\.write$/.test(String(g.action))) g.choice = 'ask';
  }
  state.grants = (Array.isArray(state.grants) ? state.grants : []).filter(g => g && typeof g === 'object'
    && ids.has(g.botId) && isAskAction(g.action) && typeof g.scope === 'string'
    && GRANT_CHOICES.includes(g.choice) && !(g.action === 'spend' && g.choice === 'always' && !g.scope)
    && !(PER_ORIGIN.includes(g.action) && !g.scope) && !grantEnded(g, now));
  return state;
}

/** A bot is gone: its grants go with it and its open asks lapse. */
export function forgetBotAsks(state, botId, now = iso()) {
  state.grants = (state.grants || []).filter(g => g?.botId !== botId);
  orphanAsks(state, ask => ask.botId === botId, now);
}

/** The card's one sentence. */
export const askText = (ask, botName = 'A bot') => (isSigninAsk(ask) ? `${botName} needs you to sign in to ${ask.site} as ${ask.accountName}.` : `${botName} wants to ${ask.detail || (ask.action === 'browser.use' ? `open ${ask.target}` : `do this: ${ask.action}`)}.`);

/** What an answered card collapses to. */
export function answeredText(ask) {
  if (ask.status === 'pending') return 'Waiting for you';
  if (isSigninAsk(ask)) return ask.status === 'allowed' ? 'You signed in' : ask.expired ? 'No sign-in in 24 hours, so the task went on without it' : 'You chose not now';
  if (ask.expired) return 'No answer in 24 hours, so it was declined';
  if (ask.status === 'declined') return 'You declined it';
  return ask.scope === 'always' ? 'You always allow it for this bot' : 'You allowed it once';
}
