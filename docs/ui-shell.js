/** The frame around every screen: the desktop sidebar, the phone chrome (avatar,
 * Bots | Threads indicator, +, search and New thread), the phone home, search and
 * its shortcuts.
 *
 * Home is the Chats layout only. On a phone it is two sections, Bots and Threads,
 * switched by swiping; on a laptop the sidebar holds both and the chat opens on the
 * right. The lists come from ui-company.js (pure); this file is markup and events. */
import {botRows, threadRows} from './ui-company.js?v=bbe810f3a5';
import {face} from './ui-face.js?v=bbe810f3a5';
import {esc, icon, stamp} from './ui-kit.js?v=bbe810f3a5';
import {pauseBanner} from './ui-asks.js?v=bbe810f3a5';
import {fold, snippetHtml} from './message-search.js?v=bbe810f3a5';
import {store, go, back, groups, findBot, canWrite, isAdmin, loadLocal, saveLocal, isStaticDemo, seenChats, api} from './ui-store.js?v=bbe810f3a5';
import {setupChecklist, ownsGoals} from './ui-profile-model.js?v=bbe810f3a5';
import {shortcutRows} from './ui-model.js?v=bbe810f3a5';
import {openSheet, sheetOpen} from './ui-dialogs.js?v=bbe810f3a5';

const el = id => document.getElementById(id);
const DESK = '(min-width:1024px)';
export const isDesk = () => matchMedia(DESK).matches;
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const SECTIONS = ['bots', 'threads'];
// Start a goal calls owner-only routes, and the Pages demo cannot create a goal, so only a signed-in owner sees it.
const canStartGoal = () => !isStaticDemo() && ownsGoals(store.state);

const BOOK = '<path d="M6 3.5h9.5A2.5 2.5 0 0 1 18 6v12.5a2 2 0 0 1-2 2H6z"/><path d="M6 3.5v17M9.5 8h5M9.5 11.5h3"/><path d="m20.5 9.5-6.2 6.2-2.3.6.6-2.3 6.2-6.2a1.2 1.2 0 0 1 1.7 1.7z"/>';
const svg = (inner, size = 20) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const newThreadIcon = size => svg(BOOK, size);

/** Initials for the round owner button: the name or the part of the email before
 * the @; "You" when the workspace does not say. */
export function initials(state = store.state) {
  const label = state?.me?.name || String(state?.me?.email || '').split('@')[0] || 'You';
  return label.split(/[\s._-]+/).filter(Boolean).map(w => w[0]).slice(0, 2).join('').toUpperCase() || 'Y';
}
const ownerName = () => store.state?.me?.name || String(store.state?.me?.email || '').split('@')[0] || 'You';

/* ---------- rows ---------- */

const bots = () => groups().find(g => g.id === 'home')?.bots || [];
/** The bots in the pinned row. Atlas starts pinned for everyone; a person's own
 * pins and order, once they make any, are saved under this key (see ui-gestures). */
export const PINS_KEY = 'ac-pins';
/** The order the person arranged their list in (ids, a bot's place among the bots on its team); see ui-gestures. */
export const ORDER_KEY = 'ac-order';
/** Bots the person hid from their list (the profile menu's Hide); a link under the list brings them back. */
export const HIDDEN_KEY = 'ac-hidden';
const hiddenBots = () => { const list = loadLocal(HIDDEN_KEY, []); return Array.isArray(list) ? list.filter(id => bots().some(b => b.id === id && b.settings?.lead !== true)) : []; };
function chatRows(query = '') {
  const saved = loadLocal(PINS_KEY, null), primary = bots().find(b => b.settings?.lead === true);
  const order = loadLocal(ORDER_KEY, []);
  return botRows(store.state, {query, pins: Array.isArray(saved) ? saved : primary ? [primary.id] : [], order: Array.isArray(order) ? order : [], hidden: hiddenBots(), seen: seenChats()});
}
const hiddenLink = () => { const n = hiddenBots().length; return n ? `<button type="button" class="link hv-hidden" data-action="show-hidden">Show ${n} hidden</button>` : ''; };
const bigFace = (row, size) => { const bot = findBot(row.id); return bot ? face(bot, {size, state: row.status, primary: row.isPrimary, manager: row.isManager, index: bots().indexOf(bot)}) : ''; };

function botRow(row) {
  const current = store.route.bot === row.id;
  const prev = row.status === 'working' ? '<span class="crow-prev live">working<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span></span>'
    : row.needs ? '<span class="crow-prev wt">Waiting on you</span>'
    : `<span class="crow-prev">${row.stopped ? '<span class="wt stop">Stopped · </span>' : ''}${esc(row.preview || row.job)}</span>`;
  const mark = shownMark(row.mark, current);
  return `<button type="button" class="crow${current ? ' on' : ''}${row.unread && !current && !row.needs ? ' new' : ''}" data-action="open-bot" data-id="${esc(row.id)}" data-team="${esc(row.team ?? '')}"${row.isManager ? ' data-manager="true"' : ''}${current ? ' aria-current="page"' : ''}>${withMark(row.face, mark)}<span class="crow-w"><span class="crow-top"><b>${esc(row.name)}</b><time>${esc(stamp(row.at))}</time></span>${prev}</span>${row.needs ? `<span class="badge" aria-hidden="true">${row.needs}</span>` : ''}${markText(mark, row.needs)}</button>`;
}
function pinnedRow(row, size) {
  const current = store.route.bot === row.id, mark = shownMark(row.mark, current);
  return `<button type="button" class="pin${current ? ' on' : ''}" data-action="open-bot" data-id="${esc(row.id)}"${current ? ' aria-current="page"' : ''}>${withMark(bigFace(row, size), mark)}<span>${esc(row.name)}</span>${row.needs ? `<span class="badge" aria-hidden="true">${row.needs}</span>` : ''}${markText(mark, row.needs)}</button>`;
}
/* The one mark at a row's face (ui-company's rowMark): a violet dot when it needs you, a small spinning ring while it
 * works, a check that fades when a run has just finished, and the green unread dot. The open chat drops its unread. */
const CHECK = '<svg viewBox="0 0 12 12" width="8" height="8" aria-hidden="true"><path d="M2.6 6.3 5 8.6l4.4-5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const shownMark = (mark, current) => {
  if (!mark || !current) return mark || {kind: ''};
  if (mark.kind === 'unread') return {kind: '', label: ''};
  return mark.kind === 'done' ? {...mark, then: ''} : mark;
};
// <i>, not <span>: a row's first span is its name (the pinned row's label styles and its tests read it).
function withMark(faceHtml, mark) {
  const kind = mark?.kind;
  if (!kind) return `<i class="rface">${faceHtml}</i>`;
  // A check already some way through its fade carries on from there: a repaint never restarts it.
  const age = kind === 'done' ? ` style="--age:-${Math.max(0, Math.round(mark.age || 0))}ms"` : '';
  const dot = kind === 'done' ? `<i class="rmark done"${age} aria-hidden="true">${CHECK}</i>${mark.then === 'unread' ? `<i class="rmark unread late"${age} aria-hidden="true"></i>` : ''}`
    : `<i class="rmark ${kind}" aria-hidden="true"></i>`;
  return `<i class="rface" data-mark="${kind}">${faceHtml}${dot}</i>`;
}
// What the mark means, in words a screen reader reads with the row; with a count when something waits on you.
const markText = (mark, needs = 0) => (mark?.label ? `<span class="sr-only">, ${mark.kind === 'needs' && needs ? `${needs} waiting on you` : esc(mark.label)}</span>` : '');
function threadRow(row) {
  const current = store.route.thread === row.id, unread = row.unread && !current, mark = shownMark(row.mark, current);
  // At work: what it is doing now, the way the open thread's live line says it. Waiting: that it needs you.
  const line = row.working ? `<small class="live">${esc(row.activity)}<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span></small>`
    : `<small>${row.waiting ? '<span class="wt">Waiting on you · </span>' : row.stopped ? '<span class="wt stop">Stopped · </span>' : ''}${esc(row.preview || 'No replies yet')}</small>`;
  return `<button type="button" class="trow${current ? ' on' : ''}${unread ? ' new' : ''}" data-action="open-thread" data-id="${esc(row.id)}"${current ? ' aria-current="page"' : ''}>${withMark(row.face, mark)}<span class="trow-w"><b>${esc(row.title)}</b>${line}</span><span class="trow-end"><time>${esc(stamp(row.at))}</time></span>${markText(mark, row.needs)}</button>`;
}
const GROUPS = [['waiting', 'Waiting on you'], ['today', 'Today'], ['earlier', 'Earlier']];
/** Threads matching `query`, under Waiting on you, Today and Earlier headings, or
 * as one flat list (the sidebar has a Threads heading of its own). */
function threadGroups(query = '', {headings = true} = {}) {
  const q = query.trim().toLowerCase(), rows = threadRows(store.state, {seen: seenChats()});
  const keep = list => list.filter(r => !q || `${r.title} ${r.preview}`.toLowerCase().includes(q));
  if (!headings) return GROUPS.flatMap(([key]) => keep(rows[key])).map(threadRow).join('');
  return GROUPS.map(([key, label]) => [label, keep(rows[key])]).filter(([, list]) => list.length)
    .map(([label, list]) => `<div class="tgrp"><h4>${label}</h4>${list.map(threadRow).join('')}</div>`).join('');
}
const waitingThreads = () => threadRows(store.state).waiting.length;

/** Message search runs where every message is kept: `GET /api/search/messages` (the server's stored chats, or the demo's
 * whole state), since the snapshot carries only each chat's newest messages. A paint asks once per query and snapshot,
 * a little after the typing stops; until the answer comes, the last answer's hits that still hold every word are shown.
 * A late answer to an older query is dropped. */
const SEARCH_WAIT_MS = 150;
let searched = {q: '', state: null, hits: []}, asking = null, searchTimer = null;
function messageHits(q) {
  if (searched.q === q && searched.state === store.state) return searched.hits;
  if (asking?.q !== q || asking?.state !== store.state) {
    const ask = asking = {q, state: store.state};
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => api(`/api/search/messages?q=${encodeURIComponent(q)}`)
      .then(out => { if (asking === ask) { searched = {q, state: ask.state, hits: Array.isArray(out?.hits) ? out.hits : []}; asking = null; renderRail(); if (searchOpen()) openSearch(); } })
      .catch(() => { if (asking === ask) asking = null; }), SEARCH_WAIT_MS);
  }
  const words = fold(q).split(/\s+/).filter(Boolean);
  return searched.hits.filter(hit => words.every(w => fold(hit.text).includes(w)));
}

/** What was said that matches: one row per message, with the chat's name, the line with the words marked and when.
 * A tap opens the chat at that message. */
function messageRows(query = '') {
  const q = query.trim(); if (!q) return '';
  const primary = bots().find(b => b.settings?.lead === true);
  return messageHits(q).map(hit => {
    const who = hit.kind === 'bot' ? findBot(hit.id) : primary;
    const faceHtml = who ? face(who, {size: 36, state: 'awake', primary: who === primary, index: Math.max(0, bots().indexOf(who))}) : '';
    return `<button type="button" class="trow mrow" data-action="open-message" data-kind="${hit.kind}" data-id="${esc(hit.id)}" data-m="${esc(hit.messageId)}"><i class="rface">${faceHtml}</i><span class="trow-w"><b>${esc(hit.name)}</b><small>${hit.role === 'user' ? 'You: ' : ''}${snippetHtml(hit.text, q)}</small></span><span class="trow-end"><time>${esc(stamp(hit.at))}</time></span></button>`;
  }).join('');
}

/* ---------- the first-run checklist ---------- */

/** Per-person choices, never sent to the server: the checklist was hidden, and Settings → Permissions was opened. */
export const SETUP_HIDDEN = 'ac-setup', PERM_SEEN = 'ac-perm-seen';
let pairedAgents; // undefined until GET /api/agents answers once
function loadAgents() {
  if (pairedAgents !== undefined || isStaticDemo()) return;
  pairedAgents = 0;
  api('/api/agents').then(r => {
    pairedAgents = Array.isArray(r?.agents) ? r.agents.length : 0;
    document.querySelectorAll('[data-setup]').forEach(node => { node.innerHTML = setupCardBody(); });
  }).catch(() => { /* The pairing step stays unticked; the rest of the card works. */ });
}
/** The checklist card (setupChecklist): for whoever can do its steps, until every step is done or it is hidden. */
export function setupCardHtml() {
  if (!store.state || loadLocal(SETUP_HIDDEN, false) || !(isAdmin() || isStaticDemo())) return '';
  loadAgents();
  const body = setupCardBody();
  return body ? `<div data-setup>${body}</div>` : '';
}
function setupCardBody() {
  const list = setupChecklist(store.state, {agents: pairedAgents, seen: loadLocal(PERM_SEEN, false), demo: isStaticDemo()});
  if (list.complete) return '';
  const items = list.items.map(i => `<li><button type="button" class="su-i${i.done ? ' done' : ''}" data-action="setup-go" data-go="${esc(JSON.stringify(i.go))}"><i class="su-c" aria-hidden="true">${i.done ? icon('check', 14) : ''}</i><span>${esc(i.label)}</span>${i.done ? '<span class="sr-only">, done</span>' : icon('chevron', 16)}</button></li>`).join('');
  return `<section class="su" aria-label="Get set up"><div class="su-head"><b>Get set up</b><span>${list.done} of ${list.total}</span><button type="button" class="su-x" data-action="setup-dismiss" aria-label="Hide this checklist">${icon('x', 16)}</button></div><ol>${items}</ol></section>`;
}

/* ---------- phone home ---------- */

/** The phone home for the current section: Bots (pinned row, then the chat rows)
 * or Threads (waiting on you, today, earlier). */
export function homeView() {
  if (store.section === 'threads') {
    const list = threadGroups();
    return `<div class="hv" data-section="threads"><div class="hv-in">${list || '<p class="hv-empty"><strong>No threads yet</strong>Start one with the New thread button.</p>'}</div></div>`;
  }
  const rows = chatRows(), pinned = rows.filter(r => r.pinned), rest = rows.filter(r => !r.pinned);
  const shelf = pinned.length ? `<div class="shelf" aria-label="Pinned bots">${pinned.map(r => pinnedRow(r, 76)).join('')}</div>` : '';
  const list = rest.length ? `<div class="crows">${rest.map(botRow).join('')}</div>` : (pinned.length === rows.length && rows.length < 2 ? '<p class="hv-empty"><strong>Atlas is your only bot</strong>Make another with the + button.</p>' : '');
  return `<div class="hv" data-section="bots"><div class="hv-in">${setupCardHtml()}${shelf}${list}${hiddenLink()}</div></div>`;
}

/** Switch the phone home between Bots and Threads. The page slides a short way,
 * or just switches under reduced motion. */
export function switchSection(next, dir = 0) {
  if (!SECTIONS.includes(next) || store.section === next || !store.route.home || isDesk()) return;
  store.section = next;
  const main = el('main');
  main.innerHTML = homeView();
  renderChrome();
  const view = main.querySelector('.hv');
  if (view && dir && !calm()) view.animate([{transform: `translateX(${dir * 32}px)`, opacity: .35}, {transform: 'none', opacity: 1}], {duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)'});
}

/* ---------- desktop sidebar ---------- */

/** Painted once at boot: search, + New bot, the list body and the owner row. */
export function mountRail() {
  el('sidebar').innerHTML = `
    <div class="rail-seg" id="rail-seg" role="tablist" aria-label="Show bots or threads" data-on="bots"><span class="thumb" aria-hidden="true"></span>${SECTIONS.map(s => `<button type="button" role="tab" data-action="rail-section" data-section="${s}">${s === 'bots' ? 'Bots' : 'Threads'}</button>`).join('')}</div>
    <div class="rail-top">
      <label class="rail-find">${icon('search', 17)}<input id="rail-q" type="search" placeholder="Search everything" aria-label="Search bots, threads and messages" autocomplete="off"></label>
      ${canWrite() ? `<button type="button" class="rail-btn" data-action="new-bot" aria-label="New bot" title="New bot: add a bot to your company">${icon('plus', 18)}</button>` : ''}
      ${canStartGoal() ? `<button type="button" class="rail-btn" data-action="new-goal" aria-label="Start a goal" title="Start a goal: one sentence becomes a team with its own chat">${icon('target', 18)}</button>` : ''}
    </div>
    <div class="rail-list" id="rail-body"></div>
    <div class="rail-foot">
      <button type="button" class="rail-me" data-action="open-settings" aria-label="Your account and settings"><span class="ini" id="rail-ini"></span><span id="rail-name"></span></button>
      ${canWrite() ? `<button type="button" class="rail-btn rail-new" data-action="new-thread" title="Start a new thread run by your primary bot">${newThreadIcon(18)}<span class="rail-new-l">New thread</span><span id="rail-badge"></span></button>` : ''}
    </div>`;
}

/** Refill the sidebar list from the snapshot. Typing in the search box is never
 * disturbed: only #rail-body is replaced. */
let lastRailRoute = '';
export function renderRail() {
  const body = el('rail-body'); if (!body || !store.state) return;
  // Hidden on a phone: leave it empty rather than draw every face twice.
  if (!isDesk()) { body.innerHTML = ''; return; }
  const query = store.listQuery.trim(), rows = chatRows(query);
  const hasRows = rows.length;
  const pinned = rows.filter(r => r.pinned), rest = rows.filter(r => !r.pinned), threads = threadGroups(query, {headings: false}), said = messageRows(query);
  const demo = isStaticDemo() ? '<p class="rail-demo">Browser-only demo · data stays in this browser</p>' : '';
  // Bots | Threads at the top picks the list, as the phone's sections do. A search looks through both.
  // Opening a thread or a bot turns the switch to its side, so the open chat is in the list.
  const routeKey = store.route?.thread ? `t:${store.route.thread}` : store.route?.bot ? `b:${store.route.bot}` : '';
  if (routeKey && routeKey !== lastRailRoute) store.section = routeKey[0] === 't' ? 'threads' : 'bots';
  lastRailRoute = routeKey;
  const seg = el('rail-seg');
  if (seg) {
    seg.dataset.on = store.section;
    seg.querySelectorAll('[role="tab"]').forEach(tab => tab.setAttribute('aria-selected', String(tab.dataset.section === store.section)));
  }
  if (!query && store.section === 'threads') {
    body.innerHTML = threadGroups() || '<p class="hv-empty"><strong>No threads yet</strong>Start one with the New thread button.</p>';
  } else body.innerHTML = `${query ? '' : demo}
    ${pinned.length ? `<div class="shelf">${pinned.map(r => pinnedRow(r, 72)).join('')}</div>` : ''}
    <div class="crows">${rest.map(botRow).join('')}</div>${query ? '' : hiddenLink()}
    ${query && threads ? `<div class="rail-h">Threads</div>${threads}` : ''}
    ${query && said ? `<div class="rail-h">Messages</div>${said}` : ''}
    ${query && !hasRows && !threads && !said ? '<p class="hv-empty"><strong>No match</strong>No bot, thread or message has that.</p>' : ''}`;
  el('rail-ini').textContent = initials(); el('rail-name').textContent = ownerName();
  const waiting = waitingThreads(); el('rail-badge').innerHTML = waiting ? `<span class="badge" aria-label="${waiting} waiting on you">${waiting}</span>` : '';
}

/* ---------- phone chrome ---------- */

/** Painted once at boot, shown only on the phone home. */
export function mountChrome() {
  const write = canWrite();
  el('chrome').innerHTML = `
    <button type="button" class="ch-me" data-action="open-settings" aria-label="Your account and settings"><span class="ini" id="ch-ini"></span></button>
    <div class="ch-ind" id="ch-ind" data-on="bots" role="tablist" aria-label="Show bots or threads"><span class="thumb" aria-hidden="true"></span>${SECTIONS.map(s => `<button type="button" role="tab" data-action="home-section" data-section="${s}">${s === 'bots' ? 'Bots' : 'Threads'}</button>`).join('')}</div>
    ${write ? `<button type="button" class="ch-new" data-action="new-bot" aria-label="New bot" title="New bot">${icon('plus', 20)}</button>` : ''}
    <div class="ch-bar">
      <div class="ch-res" id="ch-res" hidden></div>
      ${write ? `<button type="button" class="ch-thread" data-action="new-thread" aria-label="New thread" title="New thread">${newThreadIcon(21)}<span id="ch-badge"></span></button>` : ''}
      ${canStartGoal() ? `<button type="button" class="ch-thread" data-action="new-goal" aria-label="Start a goal" title="Start a goal">${icon('target', 21)}</button>` : ''}
      <label class="ch-find">${icon('search', 20)}<input id="sq" type="search" placeholder="Search" aria-label="Search bots, threads and messages" autocomplete="off"></label>
    </div>`;
}

/** Show or hide the chrome and bring its indicator and badge up to date. */
export function renderChrome() {
  const chrome = el('chrome'); if (!chrome || !store.state) return;
  const show = Boolean(store.route.home) && !isDesk();
  chrome.hidden = !show;
  if (!show) return closeSearch();
  el('ch-ini').textContent = initials();
  const ind = el('ch-ind');
  ind.dataset.on = store.section;
  for (const tab of ind.querySelectorAll('[role="tab"]')) tab.setAttribute('aria-selected', String(tab.dataset.section === store.section));
  const waiting = waitingThreads(), badge = el('ch-badge');
  if (badge) badge.innerHTML = waiting ? `<span class="badge" aria-label="${waiting} waiting on you">${waiting}</span>` : '';
}

/* ---------- the pause banner ---------- */

const PAUSE_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1.4"/><rect x="14" y="5" width="4" height="14" rx="1.4"/></svg>';
/** While everything bots start is paused, a bar across the top says so and offers Resume. It lives outside the
 * screens, so it is there on every one; body[data-paused] makes room for it. */
export function renderPause() {
  const node = el('pause'); if (!node) return;
  const banner = store.state ? pauseBanner(store.state, {canResume: isAdmin() || isStaticDemo()}) : null;
  document.body.toggleAttribute('data-paused', Boolean(banner));
  node.hidden = !banner;
  if (!banner) { node.innerHTML = ''; return; }
  const html = `<span class="pause-i">${PAUSE_ICON}</span><span class="pause-t">${esc(banner.text)}</span>${banner.resume ? '<button type="button" class="pause-go" data-action="guard-resume">Resume</button>' : ''}`;
  if (node.innerHTML !== html) node.innerHTML = html;
}

/* ---------- search ---------- */

/** The phone results: bots whose name or job match (nothing until you type), then
 * threads (all of them while the box is empty). */
export function searchHtml(query = '') {
  const q = query.trim(), matched = q ? chatRows(q) : [];
  const found = matched.length ? `<div class="tgrp"><h4>Bots</h4><div class="res-bots">${matched.map(r => `<button type="button" data-action="open-bot" data-id="${esc(r.id)}">${bigFace(r, 44)}<span>${esc(r.name)}</span></button>`).join('')}</div></div>` : '';
  const threads = threadGroups(q), said = messageRows(q);
  const messages = said ? `<div class="tgrp"><h4>Messages</h4>${said}</div>` : '';
  return found + threads + messages || '<p class="hv-empty"><strong>No match</strong>No bot, thread or message has that.</p>';
}
export function openSearch() {
  const box = el('ch-res'), input = el('sq'); if (!box || !input) return;
  box.innerHTML = searchHtml(input.value); box.hidden = false;
}
export function closeSearch() { const box = el('ch-res'); if (box) box.hidden = true; }
const searchOpen = () => { const box = el('ch-res'); return Boolean(box && !box.hidden); };

/** Put the cursor in the search that is on screen: the sidebar's, or the phone's
 * bottom bar (which only shows on home, so a chat goes home first). */
export function focusSearch() {
  if (isDesk()) { const input = el('rail-q'); input?.focus(); input?.select(); return; }
  if (!store.route.home) go({home: true});
  setTimeout(() => el('sq')?.focus(), 0);
}

const typing = target => target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName || '');

/** The keyboard shortcuts, in a sheet (rows from ui-model.js, ⌘ on a Mac). */
export function showShortcuts() {
  const mac = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform || globalThis.navigator?.userAgent || '');
  const rows = shortcutRows(mac).map(r => `<div class="rw kb-row"><span class="w">${esc(r.what)}</span><span class="kb-keys">${r.keys.map(k => `<kbd>${esc(k)}</kbd>`).join('<span aria-hidden="true">+</span>')}</span></div>`).join('');
  openSheet(`<div class="cd kb-list">${rows}</div>`, {title: 'Keyboard shortcuts', label: 'Keyboard shortcuts'});
}

/** Document-level wiring: shortcuts, the search boxes, swipes. Called once. */
export function wireShell() {
  document.addEventListener('keydown', ev => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') { ev.preventDefault(); return focusSearch(); }
    if (ev.altKey || ev.ctrlKey || ev.metaKey || typing(ev.target) || !store.state) return;
    if (ev.key === 't' || ev.key === 'T' || ev.key === '/') { ev.preventDefault(); return focusSearch(); }
    // A sheet already open (a confirm, an ask, this one) keeps the keyboard: no second sheet over it, no page change under it.
    if ((ev.key === '?' || ev.key === ',') && sheetOpen()) return;
    if (ev.key === '?') { ev.preventDefault(); return showShortcuts(); }
    if (ev.key === ',') { ev.preventDefault(); return go({settings: 'general'}); }
    // No swipe on a keyboard: the arrows switch the phone home between its two halves.
    if (store.route.home && !isDesk() && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) switchSection(ev.key === 'ArrowLeft' ? 'bots' : 'threads', ev.key === 'ArrowLeft' ? -1 : 1);
  });
  document.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape') return;
    if (searchOpen()) { ev.preventDefault(); closeSearch(); el('sq')?.blur(); }
    else if (ev.target?.id === 'rail-q' || ev.target?.id === 'sq') { ev.target.value = ''; store.listQuery = ''; renderRail(); ev.target.blur(); }
  });
  document.addEventListener('input', ev => {
    if (ev.target.id === 'rail-q') { store.listQuery = ev.target.value; renderRail(); }
    else if (ev.target.id === 'sq') openSearch();
  });
  // A hop is one-off: the class that plays it comes off when it ends, so the face goes back to swaying.
  document.addEventListener('animationend', ev => { if (ev.animationName === 'hop') ev.target.classList.remove('face--hop'); });
  document.addEventListener('focusin', ev => { if (ev.target.id === 'sq') openSearch(); });
  document.addEventListener('click', ev => { if (searchOpen() && !ev.target.closest('.ch-bar')) closeSearch(); });
  // Swipe left on Bots for Threads, right on Threads for Bots. A swipe that starts
  // on the pinned row scrolls that row instead.
  let start = null;
  const main = el('main');
  main.addEventListener('pointerdown', ev => { start = store.route.home && !isDesk() && !ev.target.closest('.shelf') ? {x: ev.clientX, y: ev.clientY} : null; });
  main.addEventListener('pointercancel', () => { start = null; });
  main.addEventListener('pointerup', ev => {
    // A bot being dragged sideways is not a swipe between Bots and Threads.
    if (!start || document.body.dataset.dragging) { start = null; return; }
    const dx = ev.clientX - start.x, dy = ev.clientY - start.y; start = null;
    if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    if (dx < 0 && store.section === 'bots') switchSection('threads', 1);
    else if (dx > 0 && store.section === 'threads') switchSection('bots', -1);
  });
}

export const shellActions = {
  'open-bot': b => go({bot: b.dataset.id}),
  'open-thread': b => go({thread: b.dataset.id}),
  // A message search hit: open its chat, and the conversation scrolls to that line once it paints.
  'open-message': b => {
    const route = b.dataset.kind === 'thread' ? {thread: b.dataset.id} : {bot: b.dataset.id};
    store.focusMessage = {key: b.dataset.kind === 'thread' ? `team-${b.dataset.id}` : b.dataset.id, id: b.dataset.m};
    closeSearch();
    go(route);
  },
  'open-settings': () => go({settings: ''}),
  'new-bot': () => go({newBot: true}),
  'new-thread': () => go({newThread: true}),
  // A goal from one sentence (spec §4.1): intake drafts it, and the Apply card it returns names the services, their rules
  // and the team; only that card's Apply makes the goal, its own group and its team. The form is one field, because
  // intake is what asks the rest.
  'new-goal': () => openSheet(`<form id="intake-form"><label class="fld"><span class="fld-l">What should the team do?</span><input name="sentence" maxlength="4000" placeholder="find 20 qualified leads a week on crm.example.com" required></label>
    <p class="fld-hint">One sentence. You will see a card naming the services, their rules and the team before anything is made.</p>
    <button type="submit" class="btn primary">Draft it</button></form>`, {title: 'Start a goal', label: 'Start a goal'}),
  'back-to-list': () => back({home: true}),
  'home-section': b => switchSection(b.dataset.section, b.dataset.section === 'threads' ? 1 : -1),
  'rail-section': b => { if (SECTIONS.includes(b.dataset.section)) { store.section = b.dataset.section; renderRail(); } },
  'setup-go': b => go(JSON.parse(b.dataset.go)),
  'setup-dismiss': () => { saveLocal(SETUP_HIDDEN, true); document.querySelectorAll('[data-setup]').forEach(node => node.remove()); },
};

