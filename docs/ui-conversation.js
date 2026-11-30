/** A bot's own chat and a thread: header, the feed, the composer, and the cards
 * that wait on the owner (an ask, a checkpoint, out-of-job, a page request). What the feed
 * holds is decided by ui-feed.js; this file turns those entries into markup and
 * keeps the open chat's DOM current.
 *
 * The frame (header, log, composer) is painted once per opened chat and only the
 * log and the status line are repainted after that, so a background refresh can
 * never wipe what is being typed. The log is only replaced when its markup
 * changed, which keeps a scrolled-up reader where they are. */
import {OFFJOB_CHOICES} from './off-job.js?v=19b9c7228d';
import {LIMIT_CHOICES, limitText} from './ask-limits.js?v=19b9c7228d';
import {requestOfMessage} from './bot-browser.js?v=19b9c7228d';
import {validHttpUrl} from './core.js?v=19b9c7228d';
import {MAX_CHAT_MESSAGES} from './chats.js?v=19b9c7228d';
import {timeline, threadLineActions, retryTarget, waitingOnYou, totalWaitingOnYou} from './ui-model.js?v=19b9c7228d';
import {hintFor, hintHtml, pinsOf, pinsStripHtml, HINT_KEY, PINS_MSG_KEY} from './reply-menu.js?v=19b9c7228d';
import {botStatus, botIsManager, chatStatus, threadCrew} from './ui-company.js?v=19b9c7228d';
import {isPrimary} from './company.js?v=19b9c7228d';
import {hasJob, modelChip} from './ui-profile-model.js?v=19b9c7228d';
import {scheduleTaskBody} from './schedules.js?v=19b9c7228d';
import {briefingTaskBody} from './briefing.js?v=19b9c7228d';
import {feed, fileStrip} from './ui-feed.js?v=19b9c7228d';
import {standupWords} from './ui-goal.js?v=19b9c7228d';
import {attachButton, chipsSlot, wireAttach} from './ui-attach.js?v=19b9c7228d';
import {setupCardOf, setupButton, setupDetail, setupConfirm} from './setup.js?v=19b9c7228d';
import {askCard} from './ui-asks.js?v=19b9c7228d';
import {UNTIL_CHOICES, untilFor, answeredText} from './asks.js?v=19b9c7228d';
import {undoToast} from './ui-settings.js?v=19b9c7228d';
import {face, botColor, botAccent, accentStyle} from './ui-face.js?v=19b9c7228d';
import {esc, icon, btn, dayLabel, tag, md, plain} from './ui-kit.js?v=19b9c7228d';
import {store, conversation, findBot, groups, groupOfBot, isStaticDemo, isLive, canWrite, isAdmin, recentRuns, go, api, sync, markSeen, loadLocal, saveLocal, changed} from './ui-store.js?v=19b9c7228d';
import {runAnyway, startThread, answerLimit, rerun} from './ui-chat.js?v=19b9c7228d';
import {toast, confirmSheet, askSheet, openSheet, closeSheet} from './ui-dialogs.js?v=19b9c7228d';
import {editFields, editChanges} from './outbox.js?v=19b9c7228d';
import {siteChip, thumbSlot} from './ui-computer-view.js?v=19b9c7228d';
import {cliChoice} from './ui-connect-model.js?v=19b9c7228d';
import {connectAppNow} from './ui-connect.js?v=19b9c7228d';
import {appById} from './app-catalog.js?v=19b9c7228d';
import {templateChipsHtml, templateButton} from './ui-templates.js?v=19b9c7228d';
import {usageWords} from './usage.js?v=19b9c7228d';

const el = id => document.getElementById(id);
/** esc() only makes a value markup-safe: a `javascript:` URL comes out of it
 * unchanged, so an href always goes through validHttpUrl. */
const safeHref = value => validHttpUrl(value) || '#';
const NEW_THREAD_CHIPS = ['What can you do?', 'Make a bot that sums up my inbox each morning'];

/* ---------- faces and names ---------- */

/** An open chat's bot is up, so an idle one is drawn awake and not asleep. */
const awake = id => { const state = botStatus(store.state, id); return state === 'asleep' ? 'awake' : state; };
const company = () => groups().find(g => g.id === 'home')?.bots || [];
/** A bot's face at `size`. A bot that is gone still gets a neutral one, by name. */
function botFace(bot, name, size, opts = {}) {
  const bots = company(), index = Math.max(0, bots.indexOf(bot)), stored = bot || {id: '', name, settings: {}};
  return face(stored, {size, index, manager: bot ? botIsManager(store.state, bot.id) : false, ...opts});
}
const tintOf = (bot, name) => botColor(bot || {name, settings: {}}, Math.max(0, company().indexOf(bot)));
/** The bot a chat is talking to: the bot itself, or Atlas for a thread. */
const askerOf = conv => conv.bot || findBot(conv.group.settings?.ownerId) || company().find(b => b.settings?.lead === true) || null;

/* ---------- the frame ---------- */

/** Paint the header, an empty log and the composer for a newly opened chat. */
export function conversationShell(conv) {
  const write = canWrite(), thread = conv.isTeam, bot = conv.bot;
  const label = store.section === 'threads' ? 'Threads' : 'Bots';
  const who = bot ? `<button type="button" class="cv-who" data-action="open-profile" data-id="${esc(bot.id)}" data-state="${awake(bot.id)}" aria-label="${esc(bot.name)}'s profile">${botFace(bot, bot.name, 36, {state: awake(bot.id), hop: true})}</button>` : '';
  const hint = write ? (thread ? 'Reply to Atlas' : `Message ${conv.name}`) : 'Viewers cannot send messages';
  // A bot chat is drawn in that bot's accent (send, its name, the focus ring, the live line); a thread keeps the app's.
  const accent = bot ? ` data-accent="${esc(bot.id)}" style="${esc(accentStyle(botAccent(bot, Math.max(0, company().indexOf(bot)))))}"` : '';
  el('main').innerHTML = `<section class="cv"${accent} aria-label="${esc(conv.name)}">
    <header class="cv-head">
      <button type="button" class="rbtn" data-action="back-to-list" aria-label="Back to ${label}">${icon('back', 20)}</button>
      ${who}
      <div class="cv-title"><h1>${esc(conv.name)}</h1><span id="cv-line"></span></div>
      ${bot ? `${thumbSlot(bot.id)}<span id="cv-model">${modelChipHtml(bot)}</span>` : ''}
      ${teamGoalLink(conv)}
    </header>
    <div id="cv-pins"></div>
    <div class="cv-scroll" id="cv-scroll"><div class="cv-col" id="cv-log" role="log" aria-live="off" aria-label="Conversation"></div></div>
    <form id="chat-form" class="cv-composer" autocomplete="off">${chipsSlot}<div class="cv-box">
      ${attachButton(write)}${templateButton()}
      <textarea name="message" rows="1" placeholder="${esc(hint)}" aria-label="${esc(hint)}" maxlength="4000" required${write ? '' : ' disabled'}></textarea>
      <button type="submit" class="cv-send" aria-label="Send message"${write ? '' : ' disabled'}>${icon('send', 20)}</button>
    </div></form>
  </section>`;
  lastHtml = null; born.conv = null; pillSeen.clear();
  wireAttach(el('chat-form'));
}

/** A group chat whose group has a goal is that goal's home, so its header carries the one link to the goal's page
 * (spec §9.2: the goal's page sits on its group's profile). A group with no goal has no link. */
function teamGoalLink(conv) {
  if (!conv?.isTeam || !store.state) return '';
  const groupId = String(conv.id || '').startsWith('team-') ? String(conv.id).slice(5) : '';
  const goal = (store.state.goals || []).find(g => g.groupId === groupId && g.status !== 'archived') || null;
  if (!goal) return '';
  return `<button type="button" class="cv-goal" data-action="open-goal" data-id="${esc(goal.id)}" title="The goal's page">${icon('target', 16)}<span>${esc(goal.title)}</span></button>`;
}

/** Which model a bot chat runs on, one tap from its Model page. Nothing in the static demo or with no model. */
function modelChipHtml(bot) {
  const chip = !isStaticDemo() && canWrite() ? modelChip(store.state, bot.id) : null;
  return chip ? `<button type="button" class="cv-model" data-action="profile-sub" data-id="${esc(bot.id)}" data-sub="model" title="${esc(chip.title)}" aria-label="${esc(chip.title)}">${icon('chip', 13)}<span>${esc(chip.text)}</span></button>` : '';
}

/** The line under the title: what the chat is doing right now, else what it is. */
function statusLine(conv) {
  const {state} = store, runs = recentRuns(conv.group.id).filter(r => !r.chatKey || r.chatKey === conv.id);
  const waiting = totalWaitingOnYou(waitingOnYou(state, conv.id)) > 0 || runs.some(r => String(r.status).startsWith('awaiting'));
  if (waiting) return {text: 'Waiting on you', waiting: true};
  const live = runs.find(r => r.status === 'running' || r.status === 'queued');
  if (live || store.typing.has(conv.id)) {
    const name = askerOf(conv)?.name || conv.name;
    return {text: `${name} working`, waiting: false};
  }
  if (!conv.isTeam) return {text: chatStatus(state, conv.bot.id), waiting: false};
  // Who has worked here, so a thread says which bots it brought in.
  const crew = threadCrew(state, conv.group.id);
  return {text: crew.includes(' and ') ? crew : 'Atlas runs this thread', waiting: false};
}

/* ---------- entries ---------- */

const BROWSER_STATUS = {pending: ['Waiting on you', 'warn'], dispatched: ['Running', 'warn'], done: ['Done', 'good'], failed: ['Failed', 'bad'], denied: ['Not allowed', ''], signin: ['Waiting for you to sign in', 'warn']};
/** A bot's request to open a page. It says where it runs (this server or a paired
 * device), so "nothing happened" has an obvious cause. */
function browserEntry(m, conv) {
  const request = requestOfMessage(store.state, m.id);
  if (!request) return `<div class="cv-note"><span>${esc(m.text)}</span></div>`;
  const [label, tone] = BROWSER_STATUS[request.status] || [request.status, ''];
  const where = ['pending', 'signin'].includes(request.status) ? '' : ` · ${request.via === 'server' ? 'this server' : 'your device'}`;
  const steps = request.steps?.length ? `<ol class="cv-steps">${request.steps.map(s => `<li>${esc(s.op)} ${esc(s.url || (s.index ? `#${s.index}` : s.selector) || '')}${s.text ? ` · "${esc(String(s.text).slice(0, 60))}"` : ''}</li>`).join('')}</ol>` : '';
  const decline = btn("Don't allow", 'deny-browser', {id: request.id, small: true});
  // A page behind a sign-in: an admin can drive it (the routes are admin's). Only the Node build has a server browser.
  const takeover = isAdmin() && !isStaticDemo() && request.status === 'pending' ? btn('Take over', 'takeover-browser', {id: request.id, small: true}) : '';
  // A held page waits for the account's sign-in card, not for an Allow: its own card carries the Take control button, so this
  // one offers nothing (handoff §6.2 #43).
  const acts = !canWrite() || request.status === 'signin' ? '' : request.status === 'pending' ? `<div class="acts">${btn('Allow once', 'approve-browser', {id: request.id, small: true, kind: 'primary'})}${takeover}${decline}</div>`
    : request.status === 'dispatched' ? `<div class="acts">${decline}</div>` : '';
  const bot = findBot(request.botId) || askerOf(conv);
  const waiting = request.status === 'pending' ? `<div class="cv-wait">${botFace(bot, request.botName || 'A bot', 30, {state: 'waiting'})}<span>${esc(request.botName || bot?.name || 'A bot')} is waiting on you<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span></span></div>` : '';
  return `${waiting}<div class="cv-card${request.status === 'pending' ? '' : ' flat'}"><p>${esc(m.text)} ${tag(`${label}${where}`, tone)}</p><a href="${esc(safeHref(request.url))}" target="_blank" rel="noopener noreferrer">${esc(request.url)}</a>${steps}${request.error ? `<small>${esc(request.error)}</small>` : ''}${acts}</div>`;
}

/** An ask: a bot needs the owner's yes before it goes on. Open, it keeps the asking bot's waiting face above one
 * question ("Let Atlas open example.com?") and its buttons (Allow once, Always allow, Don't allow; Always allow on a
 * payment is confirmed first). Only a button answers it: Escape or leaving the chat decides nothing. Answered, it leaves the chat;
 * collapses to one muted line. Its status is read from state.asks, so the line itself never changes. */
/** How long the owner chose for an open card's Always allow, by ask id, so a repaint (the poll) keeps it. In memory
 * only: a reload starts again at Always. Forgotten once the ask is answered. */
const lastsPicked = new Map();
function askEntry({message: m}, conv) {
  const card = askCard(store.state, m);
  if (!card.open) lastsPicked.delete(m.askId);
  if (!card.open) return `<div class="cv-note cv-asked" data-ask="${esc(m.askId)}"><span>${esc(card.text)}</span></div>`;
  const bot = findBot(card.botId) || askerOf(conv), name = card.botName;
  // Take control is the sign-in card's one yes: it opens the bot's browser, and signing in there answers the card.
  const choose = ({id, label, primary}) => id === 'signin'
    ? btn(label, 'signin-take-control', {id: card.askId, small: true, kind: 'primary'})
    : btn(label, 'ask-answer', {id: card.askId, small: true, kind: primary ? 'primary' : 'quiet', data: {choice: id}});
  // How long an Always allow lasts: no end by default, or an hour, or the rest of today (asks.js untilFor).
  const picked = lastsPicked.get(card.askId) || 'always';
  const lasts = card.choices.some(c => c.id === 'always') ? `<select class="ask-for" data-action="ask-for" data-for="${esc(card.askId)}" aria-label="How long Always allow lasts">${UNTIL_CHOICES.map(([id, label]) => `<option value="${id}"${id === picked ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select>` : '';
  // Answering an ask is an admin's (POST /api/asks/:id), so a member sees who can, not buttons that would refuse.
  const acts = isAdmin() || isStaticDemo() ? `<div class="acts">${card.choices.map(choose).join('')}${lasts}</div>` : '<small>Only an admin or the owner can answer.</small>';
  const target = card.target ? `<a href="${esc(safeHref(card.target))}" target="_blank" rel="noopener noreferrer">${esc(card.target)}</a>` : '';
  // The whole message a send or draft would carry, folded under the sentence so the owner can read every word before saying yes.
  const body = card.body ? `<details class="cv-ask-body"><summary>Full message${icon('chevron', 13)}</summary><pre>${esc(card.body)}</pre></details>` : '';
  return `<div class="cv-wait">${botFace(bot, name, 36, {state: 'waiting'})}<span>${esc(name)} is waiting on you<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span></span></div><div class="cv-card cv-ask" data-ask="${esc(m.askId)}" role="group" aria-label="${esc(card.question)}"><p>${esc(card.question)}</p>${target}${body}${card.note ? `<small>${esc(card.note)}</small>` : ''}${acts}</div>`;
}

/** A system line. The newest note of a run also carries what the run offers. */
function noteEntry(entry, conv) {
  const {message: m, run} = entry, write = canWrite();
  const runs = recentRuns(conv.group.id), flags = threadLineActions({status: run?.status, live: !isStaticDemo(), note: Boolean(run), latest: Boolean(run) && runs[0]?.id === run.id});
  const group = {id: conv.group.id, small: true};
  const parts = run && write ? [
    flags.plan && btn('Start', 'approve-plan', {...group, kind: 'primary', data: {run: run.id}}) + btn('Cancel', 'cancel-plan', {...group, data: {run: run.id}}),
    flags.checkpoint && btn('Approve next step', 'continue-run', {...group, kind: 'primary', data: {run: run.id}}),
    flags.retry && btn('Retry', 'retry-run', {...group, data: {run: run.id, message: run.input || '', ...retryTarget(conv.group, run)}}),
    flags.stop && btn('Stop', 'cancel-run', {...group, data: {run: run.id}}),
  ] : [];
  return `<div class="cv-note"><span>${esc(m.text)}</span>${parts.filter(Boolean).join('')}</div>`;
}

/** A run's one line: live while bots work ("Checking with Scout", "Doing some reading"), then quiet with its latest
 * hop ("Ranker messaged Atlas"). Either way a tap opens the hops, who wrote to whom and what they said. */
const openRuns = new Set();
const pillSeen = new Map();
function hopLog(hops, nameOf, run) {
  // What the run used, last: tokens always, the cost when the owner set a price, "included" for a subscription.
  const used = usageWords(run?.usage);
  return `<ol class="cv-plog">${hops.map(h => `<li><span class="who"><b>${esc(nameOf(h.from))}</b><span>to ${esc(nameOf(h.to))}</span></span><div class="md">${md(h.text)}</div></li>`).join('')}${used ? `<li class="cv-use">${esc(`Used ${used}`)}</li>` : ''}</ol>`;
}
function pillEntry({run, pill, handoffs: hops}, conv) {
  const bots = company(), nameOf = id => bots.find(b => b.id === id)?.name || 'A bot';
  const open = openRuns.has(run.id) ? ' open' : '', count = `<span class="sr-only">, ${hops.length} message${hops.length === 1 ? '' : 's'}</span>`;
  if (pill.done) return `<details class="cv-prog cv-done" data-pid="${esc(run.id)}"${open}><summary><span>${esc(pill.text)}</span>${count}${icon('chevron', 13)}</summary>${hopLog(hops, nameOf, run)}</details>`;
  const bot = bots.find(b => b.id === pill.botId) || askerOf(conv), waiting = String(run.status).startsWith('awaiting');
  // While a bot browses the pill carries the site, which opens the live view; while you hold the browser it says so.
  const chip = siteChip({runId: run.id, botId: pill.botId}), text = chip?.driving ? 'You are driving' : pill.text;
  const faceHtml = botFace(bot, nameOf(pill.botId), 22, {state: waiting ? 'waiting' : 'working'});
  const dots = waiting ? '' : '<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>';
  // The site chip is a button of its own, so a line carrying one is not also a disclosure.
  if (!hops.length || chip) return `<div class="cv-prog"><div class="cv-live" data-run="${esc(run.id)}">${faceHtml}<span class="cv-cur" data-text="${esc(text)}">${esc(text)}</span>${chip?.html || dots}</div></div>`;
  return `<details class="cv-prog cv-done cv-going" data-pid="${esc(run.id)}"${open}><summary class="cv-live" data-run="${esc(run.id)}">${faceHtml}<span class="cv-cur" data-text="${esc(text)}">${esc(text)}</span>${dots}${count}${icon('chevron', 13)}</summary>${hopLog(hops, nameOf, run)}</details>`;
}

/** What the runaway guard asks, in one card wherever it is shown: Keep going or Stop, for everything bots started. */
const guardCard = text => `<div class="cv-card flat"><p>${esc(text)}</p>${canWrite() ? `<div class="acts">${btn('Keep going', 'guard-resume', {kind: 'primary'})}${btn('Stop', 'guard-stop')}</div>` : ''}</div>`;

/** The card a paused run leaves: what happened in one sentence, then the choices.
 * A limit on bot-to-bot asks offers its three (answered on the run); the runaway
 * guard's is the guard card (answered for every run the guard parked). */
function limitEntry({run}, conv) {
  const bot = askerOf(conv), name = bot?.name || 'A bot';
  const wait = `<div class="cv-wait">${botFace(bot, name, 30, {state: 'waiting'})}<span>${esc(name)} is waiting on you<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span></span></div>`;
  if (run.limit?.kind === 'guard') return wait + guardCard('Bots are paused. This task goes on when you resume them.');
  const choice = ({choice: id, label}) => btn(label, 'limit-choice', {kind: id === 'more' ? 'primary' : 'quiet', data: {choice: id, group: run.groupId || conv.group.id, run: run.id}});
  return `${wait}<div class="cv-card"><p>${esc(limitText(run))}</p>${canWrite() ? `<div class="acts">${LIMIT_CHOICES.map(choice).join('')}</div>` : ''}</div>`;
}

/** The primary's own line when the guard paused everything. Once answered it is a quiet note. */
function guardEntry({message: m, open}) {
  // Paused by hand: one Resume button. Paused by the runaway guard: Keep going or Stop what it parked.
  if (open && m.manual) return `<div class="cv-card flat cv-guard"><p>${esc(m.text)}</p>${canWrite() ? `<div class="acts">${btn('Resume', 'guard-resume', {kind: 'primary'})}</div>` : ''}</div>`;
  return open ? guardCard(m.text) : `<div class="cv-note"><span>${esc(m.text)}</span></div>`;
}

/** What a connector read or did, and on which account. A send held for Undo is a card with the button while its window
 * runs; after that, or once undone, it is one muted line like the rest. */
function connectorEntry({message: m, line}) {
  const acct = line.account ? `<em class="cn-acct">${esc(line.account)}</em>` : '';
  if (line.undo?.open && canWrite()) {
    return `<div class="cv-card flat cv-held" data-m="${esc(m.id)}"><p>${esc(line.text)}</p>${acct ? `<small>On ${acct}</small>` : ''}<div class="acts">${btn('Undo', 'undo-send', {id: line.undo.activityId, kind: 'primary', small: true})}</div></div>`;
  }
  return `<div class="cv-note cv-conn${line.tone === 'error' ? ' bad' : ''}" data-m="${esc(m.id)}"><span>${icon('plug', 13)}${esc(line.text)}</span>${acct}</div>`;
}

/** A usage limit: the server's sentence and, until the bot already uses it, a button to the provider it named. */
function modelLimitEntry({message: m, line}) {
  if (!line.open || !canWrite()) return `<div class="cv-note cv-conn" data-m="${esc(m.id)}"><span>${icon('chip', 13)}${esc(line.text)}</span></div>`;
  return `<div class="cv-card flat" data-m="${esc(m.id)}"><p>${esc(line.text)}</p><div class="acts">${btn(`Switch to ${line.switchTo.label}`, 'switch-model', {id: line.botId, kind: 'primary', small: true, data: {provider: line.switchTo.id, name: line.switchTo.label, run: m.runId || ''}})}</div></div>`;
}

/** A change a bot proposed: one tap applies it with the owner's own session. Once in place it is a done line. */
function setupEntry({message: m, card, done}) {
  if (!card || !canWrite()) return `<div class="cv-note" data-m="${esc(m.id)}"><span>${esc(m.text)}</span></div>`;
  if (done) return `<div class="cv-note cv-conn" data-m="${esc(m.id)}"><span>${icon('check', 13)}${esc(m.text)} · done</span></div>`;
  // A line that shortens what Apply sets (a long job) shows all of it, folded, like an ask card's Full message.
  const detail = setupDetail(card);
  const full = detail ? `<details class="cv-ask-body"><summary>Full job${icon('chevron', 13)}</summary><pre>${esc(detail)}</pre></details>` : '';
  return `<div class="cv-card flat" data-m="${esc(m.id)}"><p>${esc(m.text)}</p>${full}<div class="acts">${btn(setupButton(card), 'apply-setup', {kind: 'primary', small: true, data: {message: m.id}})}</div></div>`;
}

function noModelEntry({message: m}) {
  // Once a model is connected the card has done its job: a quiet line, no buttons.
  if (isLive()) return `<div class="cv-note cv-conn" data-m="${esc(m.id)}"><span>${icon('check', 13)}A model is connected now.</span></div>`;
  // A sign-in on this computer needs no key, so it is the first button; the page is the fallback.
  const open = canWrite() && !isStaticDemo() ? `<div class="acts">${btn("Use this computer's sign-in", 'use-cli', {kind: 'primary', small: true, data: {message: m.id}})}${btn('Open Models and keys', 'open-models', {small: true})}</div>` : '';
  return `<div class="cv-card flat" data-m="${esc(m.id)}"><p>${esc(m.text)}</p>${open}</div>`;
}

function offlineEntry({message: m, retry}) {
  const again = retry && canWrite() ? `<div class="acts">${btn('Retry', 'resend-chat', {kind: 'primary', small: true, data: {text: retry}})}</div>` : '';
  return `<div class="cv-card flat" data-m="${esc(m.id)}"><p>${esc(m.text)}</p>${again}</div>`;
}

/** What a bot learned from a correction: one quiet line, with Undo while the rule is on. */
function learnedEntry({message: m}) {
  const act = m.off ? '<span class="cv-learned-off">Switched off</span>' : canWrite() && m.ruleId ? btn('Undo', 'learned-undo', {small: true, kind: 'quiet', data: {rule: m.ruleId}}) : '';
  return `<div class="cv-note cv-learned" data-m="${esc(m.id)}"><span>Learned: ${esc(m.text)}</span>${act}</div>`;
}

function offjobEntry({message: m, open}, conv) {
  const bot = findBot(m.botId || m.senderId), name = bot?.name || m.senderName || conv.name;
  const choices = open && canWrite() ? `<div class="cv-card"><p>This is not ${esc(name)}'s job. What should happen to it?</p><div class="acts">${OFFJOB_CHOICES.map(c => btn(c.label, `offjob-${c.id}`, {kind: c.id === 'anyway' ? 'primary' : 'quiet', data: {message: m.id}})).join('')}</div></div>` : '';
  return `${botEntry(m, conv)}${choices}`;
}

function botEntry(m, conv) {
  const bot = m.senderId ? findBot(m.senderId) : conv.bot, name = bot?.name || m.senderName || conv.name;
  // The name says who is talking in a thread; its job is on its profile, not on every reply.
  const own = !conv.isTeam && bot && bot === conv.bot ? ' own' : '';
  // Holding the reply (right-click, or the menu key when it has focus) opens its popover: shared/ui-reply-menu.js.
  const tip = m.id === hintId ? hintHtml() : '';
  return `<div class="cv-bot${own}" data-m="${esc(m.id)}" tabindex="0" aria-haspopup="menu" style="--t:${tintOf(bot, name)}">${botFace(bot, name, 36)}<div class="cv-body"><div class="cv-name">${esc(name)}</div><div class="md">${md(m.text)}</div>${tip}</div></div>`;
}

/** The reply that shows the one-time "hold a reply" tip in this paint, if any. */
let hintId = null;

/** Where an attached file is read from: the server route, or the demo's own copy. */
const fileSrc = ref => isStaticDemo() ? store.state?.attachments?.[ref.id]?.url || '' : `/api/attachments/${ref.id}`;
/** The owner's line, with its files above the words. A line of files alone is named by them, so the name is not repeated. */
function meEntry(m) {
  const files = fileStrip(m.attachments, fileSrc);
  const at = ` data-m="${esc(m.id)}"`;
  if (!files) return `<div class="cv-me md"${at}>${md(m.text)}</div>`;
  const named = m.text === (m.attachments || []).map(a => a.name).join(', ');
  return `<div class="cv-me-files"${at}>${files}${named ? '' : `<div class="cv-me md">${md(m.text)}</div>`}</div>`;
}

function entryHtml(entry, conv) {
  switch (entry.kind) {
    case 'day': return `<div class="cv-day">${esc(dayLabel(entry.at))}</div>`;
    case 'me': return meEntry(entry.message);
    case 'bot': return botEntry(entry.message, conv);
    case 'offjob': return offjobEntry(entry, conv);
    case 'browser': return browserEntry(entry.message, conv);
    case 'ask': return askEntry(entry, conv);
    case 'note': return noteEntry(entry, conv);
    case 'pill': return pillEntry(entry, conv);
    case 'limit': return limitEntry(entry, conv);
    case 'guard': return guardEntry(entry);
    case 'connector': return connectorEntry(entry);
    case 'model-limit': return modelLimitEntry(entry);
    case 'setup': return setupEntry(entry);
    case 'no-model': return noModelEntry(entry);
    case 'offline': return offlineEntry(entry);
    case 'learned': return learnedEntry(entry);
    case 'outbox': return outboxEntry(entry, conv);
    case 'timer': return timerEntry(entry, conv);
    case 'standup': return standupEntry(entry);
    case 'blueprint': return blueprintEntry(entry);
    default: return '';
  }
}

function welcome(conv) {
  const bot = conv.bot, server = !isStaticDemo();
  const about = conv.isTeam ? 'Atlas plans it and hands each part to the bot whose job it is.'
    : bot && isPrimary(store.state, bot.id) ? 'Your primary bot. Ask it anything: it answers, hands work to the bot whose job it is, and sets the app up for you.'
    : (hasJob(bot) ? bot.instructions : 'New, no job yet. Tell it what it should do.');
  const mode = isLive() ? 'Answers come from your AI provider. If a call fails, the chat says why.'
    : server ? 'Connect a model first, in Settings → Models and keys. A Claude or ChatGPT sign-in on this computer needs no key.'
      : 'This is an offline demo: replies are built in, not from a live AI model.';
  // A bot chat starts with the same starters as a new thread; a tap sends it to this bot.
  const chips = bot && canWrite() ? `<div class="nv-chips cv-starters">${NEW_THREAD_CHIPS.map(text => `<button type="button" data-action="quick-chat" data-text="${esc(text)}">${esc(text)}</button>`).join('')}</div>` : '';
  return `<div class="cv-empty"><button type="button" class="hello" data-action="hop" aria-label="Say hi to ${esc(conv.name)}">${bot ? botFace(bot, bot.name, 84, {state: awake(bot.id)}) : ''}</button><h2>${esc(conv.name)}</h2><p>${esc(about)}</p><p class="sub">${esc(mode)}</p>${!isLive() && server && canWrite() ? btn('Open Models and keys', 'open-models', {kind: 'primary', small: true}) : ''}${chips}${bot ? templateChipsHtml() : ''}</div>`;
}

/* ---------- painting ---------- */

// Only NEW things animate: lines present when a chat opens are not "fresh", so
// the first reply after opening is the one that hops.
const born = {conv: null, seen: new Set()};
let lastHtml = null, spoken = null;

/** The log is rebuilt on every refresh, so it is not a live region itself: only a
 * genuinely new reply is spoken, through the hidden #announce node. */
function announce(conv, entries) {
  const last = [...entries].reverse().find(e => e.kind === 'bot' || e.kind === 'offjob')?.message, node = el('announce');
  if (!node) return;
  // A chat that opens with no reply yet is still "seen", so its first reply is spoken.
  const key = `${conv.id}:${last?.id || ''}`, first = spoken === null || !spoken.startsWith(`${conv.id}:`);
  if (last && key !== spoken && !first) node.textContent = `${last.senderName || conv.name}: ${plain(last.text).slice(0, 300)}`;
  spoken = key;
}

/** Add the one-off moments after a paint: a first reply hops, and a step of the
 * live pill pops its bot in. Classes are added to the DOM and never to the markup,
 * so an identical repaint is skipped and the animation is not restarted. */
function moments(entries) {
  const log = el('cv-log'); if (!log) return;
  for (const e of entries) {
    if (e.kind === 'bot' && !born.seen.has(e.message.id)) {
      born.seen.add(e.message.id);
      if (born.fresh) log.querySelector(`.cv-bot[data-m="${CSS.escape(e.message.id)}"] .face`)?.classList.add('face--hop');
    }
    if (e.kind === 'pill' && !e.pill.done) {
      const node = log.querySelector(`.cv-live[data-run="${CSS.escape(e.run.id)}"]`);
      if (node && pillSeen.get(e.run.id) !== e.pill.text) {
        if (pillSeen.has(e.run.id)) { node.querySelector('.cv-cur')?.classList.add('enter'); node.querySelector('.face')?.classList.add('face--hop'); }
        pillSeen.set(e.run.id, e.pill.text);
      }
    }
  }
  born.fresh = true;
}

/** A held send's Undo button must go when its window ends even if nothing else repaints the chat. */
let undoTimer = null;
function watchUndo(entries) {
  clearTimeout(undoTimer);
  const ends = entries.filter(e => e.kind === 'connector' && e.line.undo?.open).map(e => e.line.undo.until);
  if (!ends.length) return;
  undoTimer = setTimeout(renderConversation, Math.min(Math.max(Math.min(...ends) - Date.now(), 0) + 60, 60000));
}

/** Refresh the open chat's status line and log without touching the composer. */
export function renderConversation() {
  const conv = conversation(), log = el('cv-log'); if (!conv || !log) return;
  markSeen(conv.id);
  // Scrolling to the top reads the messages before the snapshot's window. One listener on the shell, which stays put
  // across repaints; the handler reads the live `conversation()` rather than closing over this one.
  const scrollBox = el('cv-scroll');
  if (scrollBox && !scrollBox.dataset.scrollBack) {
    scrollBox.dataset.scrollBack = '1';
    scrollBox.addEventListener('scroll', () => { const now = conversation(); if (now) loadOlder(now); }, {passive: true});
  }
  const line = statusLine(conv), node = el('cv-line');
  if (node) { node.textContent = line.text; node.classList.toggle('wt', line.waiting); }
  // A setup card applied in this chat can change the model; keep the chip honest.
  const modelNode = el('cv-model');
  if (modelNode && conv.bot) { const html = modelChipHtml(conv.bot); if (modelNode.innerHTML !== html) modelNode.innerHTML = html; }
  // A bot recoloured from its chat ("make it blue") takes its new accent at once.
  const section = document.querySelector('.cv[data-accent]');
  if (section && conv.bot) { const style = accentStyle(botAccent(conv.bot, Math.max(0, company().indexOf(conv.bot)))); if (section.getAttribute('style') !== style) section.setAttribute('style', style); }
  const who = document.querySelector('.cv-who');
  if (who && conv.bot && who.dataset.state !== awake(conv.bot.id)) { who.dataset.state = awake(conv.bot.id); who.innerHTML = botFace(conv.bot, conv.name, 36, {state: who.dataset.state}); }
  if (born.conv !== conv.id) { born.conv = conv.id; born.seen = new Set(); born.fresh = false; }
  const entries = feed({items: timeline({conv, state: store.state, messages: store.messages}), state: store.state, key: conv.id, now: Date.now(), declined: new Set(loadLocal('ac-blueprint-declined', []))});
  hintId = hintFor(entries, Boolean(loadLocal(HINT_KEY, false)));
  paintPins(conv, entries);
  announce(conv, entries);
  watchUndo(entries);
  const asker = askerOf(conv), live = entries.some(e => e.kind === 'pill' && !e.pill.done) || entries.some(e => e.kind === 'limit');
  const chip = store.typing.has(conv.id) && !live ? siteChip({botId: asker?.id}) : null;
  const working = store.typing.has(conv.id) && !live
    ? `<div class="cv-working">${botFace(asker, asker?.name || conv.name, 30, {state: 'working'})}<span>${chip?.driving ? 'You are driving' : 'Thinking it through'}</span>${chip?.html || ''}</div>` : '';
  // The primary's own guard line already asks Keep going or Stop: a parked run's copy of that card would ask it twice.
  const guardOpen = entries.some(e => e.kind === 'guard' && e.open);
  const shown = guardOpen ? entries.filter(e => !(e.kind === 'limit' && e.run.limit?.kind === 'guard')) : entries;
  const html = (shown.length ? shown.map(e => entryHtml(e, conv)).join('') : welcome(conv)) + working;
  if (html === lastHtml) return;
  lastHtml = html;
  const scroller = el('cv-scroll'), pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80, opened = log.dataset.conv !== conv.id;
  log.innerHTML = html;
  moments(entries);
  if (pinned || opened) scroller.scrollTop = scroller.scrollHeight;
  log.dataset.conv = conv.id;
  showHit(conv);
}

/** The snapshot carries the newest `SNAPSHOT_CHAT_MESSAGES` of each chat; older ones are read on demand. When the reader
 * scrolls to the top, the page before the oldest message it has is fetched and prepended, and the reader is put back
 * where they were looking — the same scroll position, not the new top. One request at a time, and never for a chat whose
 * whole history is already here. What was loaded stays through later polls until the reader leaves the chat (`adopt` in
 * chats.js keeps it for the open chat).
 *
 * With `target` (a search hit older than what is on screen), pages are read back until that message arrives, at most the
 * whole kept history, and `showHit` then scrolls to it. A target that never arrives (it was deleted) is let go, so the
 * next paint does not look again. */
const loadingOlder = new Set();
const PAGE = 100;
async function loadOlder(conv, {target = null} = {}) {
  const scroller = el('cv-scroll');
  if (!scroller || (!target && scroller.scrollTop > 80) || loadingOlder.has(conv.id)) return;
  // No messages at all means nothing to anchor to; a full window with no older ones left ends here too.
  if (!(store.messages[conv.id] || [])[0]) return;
  loadingOlder.add(conv.id);
  let found = false, grew = false;
  try {
    for (let page = 0; page <= Math.ceil(MAX_CHAT_MESSAGES / PAGE); page++) {
      const list = store.messages[conv.id] || [];
      const first = list[0];
      if (!first) break;
      const out = await api(`/api/chats/${encodeURIComponent(conv.id)}/messages?limit=${PAGE}&before=${encodeURIComponent(first.id)}`);
      const older = (out?.messages || []).filter(m => m?.id && !list.some(have => have.id === m.id));
      if (!older.length) break;
      const before = el('cv-scroll')?.scrollHeight || 0;
      store.messages[conv.id] = [...older, ...list];
      grew = true;
      if (!target) {
        // Prepended, and the reader kept at the same message: the height the older block added is how far to scroll down.
        renderConversation();
        const scroller2 = el('cv-scroll');
        if (scroller2) scroller2.scrollTop += scroller2.scrollHeight - before;
        return;
      }
      if (older.some(m => m.id === target)) { found = true; break; }
    }
  } catch { /* A failed read leaves the reader where they are; the next scroll tries again. */ }
  finally { loadingOlder.delete(conv.id); }
  if (!target) return;
  if (!found && store.focusMessage?.id === target) store.focusMessage = null;
  if (grew) renderConversation();
}

/** The pinned-replies strip under the header (per person, on this device), kept open while it is redrawn. */
function paintPins(conv, entries) {
  const slot = el('cv-pins'); if (!slot) return;
  const shown = new Map(entries.filter(e => e.kind === 'bot').map(e => [e.message.id, e.message]));
  const html = pinsStripHtml(pinsOf(loadLocal(PINS_MSG_KEY, {}), conv.id, [...shown.keys()]).map(id => shown.get(id)));
  if (slot.dataset.html === html) return;
  const open = slot.querySelector('.cv-pins-head')?.getAttribute('aria-expanded') === 'true';
  slot.dataset.html = html; slot.innerHTML = html;
  if (open) { slot.querySelector('.cv-pins-head')?.setAttribute('aria-expanded', 'true'); slot.querySelector('.cv-pins-list')?.removeAttribute('hidden'); }
}

/** A message search hit opened this chat: bring that line into view and light it up once. It waits while the line
 * has not painted yet, and is dropped once another chat is open. */
function showHit(conv) {
  const hit = store.focusMessage;
  if (!hit) return;
  if (hit.key !== conv.id) { store.focusMessage = null; return; }
  const node = el('cv-log')?.querySelector(`[data-m="${CSS.escape(hit.id)}"]`);
  if (!node) {
    // Search reads every stored message, the chat only its newest: a hit older than what is here is read back to first.
    if (!(store.messages[conv.id] || []).some(m => m.id === hit.id)) loadOlder(conv, {target: hit.id});
    return;
  }
  store.focusMessage = null;
  node.scrollIntoView({block: 'center'});
  node.classList.add('cv-hit');
  setTimeout(() => node.classList.remove('cv-hit'), 2400);
}

/** Remember which handoff cards are open: `toggle` does not bubble, so app.js
 * listens for it in the capture phase. */
export function trackOpen(ev) {
  const pid = ev.target?.dataset?.pid; if (!pid || !ev.target.matches('details')) return;
  if (ev.target.open) openRuns.add(pid); else openRuns.delete(pid);
}

/** The new thread page: Atlas awake, everyone else asleep, one box. */
export function newThreadView() {
  const write = canWrite(), bots = company(), primary = bots.find(b => b.settings?.lead === true), others = bots.filter(b => b !== primary).slice(0, 12);
  const line = [primary, ...others].filter(Boolean).map(b => `<div>${botFace(b, b.name, b === primary ? 64 : 44, {state: b === primary ? 'awake' : 'asleep'})}<span>${esc(b.name)}</span></div>`).join('');
  const label = store.section === 'threads' ? 'Threads' : 'Bots';
  return `<section class="nv" aria-label="New thread">
    <header class="cv-head"><button type="button" class="rbtn" data-action="back-to-list" aria-label="Back to ${label}">${icon('back', 20)}</button></header>
    <div class="nv-in">
      <div class="nv-line" aria-hidden="true">${line}</div>
      <h2>What should the company get done?</h2>
      <p>Atlas plans it and hands each part to the bot whose job it is.</p>
      <form id="new-thread-form" class="cv-box" autocomplete="off">
        <textarea name="message" rows="1" placeholder="What should get done?" aria-label="What should get done?" maxlength="4000" required autofocus${write ? '' : ' disabled'}></textarea>
        <button type="submit" class="cv-send" aria-label="Start thread"${write ? '' : ' disabled'}>${icon('send', 20)}</button>
      </form>
      ${write ? `<div class="nv-chips">${NEW_THREAD_CHIPS.map(text => `<button type="button" data-action="quick-thread" data-text="${esc(text)}">${esc(text)}</button>`).join('')}</div>` : '<p>Viewers can read chats. A member can send.</p>'}
      ${templateChipsHtml()}
    </div>
  </section>`;
}

/* ---------- what the buttons do ---------- */

/** The out-of-job reply a button belongs to, looked up by id: its request is the
 * owner's own text, kept on the line by the server. */
const offjobOf = button => {
  const m = (store.messages[store.route.bot] || []).find(x => x.id === button.dataset.message);
  if (!m?.request || !m.botId) throw new Error('That request is no longer here. Say it again in the chat.');
  return m;
};
const hop = node => { const f = node?.querySelector('.face'); if (f) { f.classList.remove('face--hop'); void f.getBoundingClientRect(); f.classList.add('face--hop'); } };

/** The owner signs in by hand in the shared browser: take the bot's tab, send it to the site, show it. The setup
 * card's Sign in and a sign-in ask card's Take control both come here. */
async function takeControl(botId, url) {
  if (isStaticDemo()) return toast('Signing in needs the app running on your computer.');
  go({profile: botId, sub: 'computer'});
  await api(`/api/browser-live/${encodeURIComponent(botId)}/takeover`, 'POST', {});
  await api(`/api/browser-live/${encodeURIComponent(botId)}/input`, 'POST', {type: 'navigate', url});
  toast('You are in control. Sign in, then tap Hand back control.');
}

/** The owner's answer to an ask card. The run that was parked on it carries on from the server, so the poll
 * (and the pill) follow it from here. */
async function answerAsk(id, answer) {
  // Always allow on a payment lets the bot pay on that site without asking again: confirm it first.
  const card = askCard(store.state, {askId: id});
  if (answer === 'always' && card.confirmAlways && !(await confirmSheet('Always allow payments here?', {confirm: 'Always allow', danger: true, detail: card.confirmAlways}))) return;
  const lasts = answer === 'always' ? lastsPicked.get(id) || 'always' : 'always';
  const until = untilFor(lasts);
  const {ask, undo} = await api(`/api/asks/${encodeURIComponent(id)}`, 'POST', {answer, ...(until ? {until} : {})});
  lastsPicked.delete(id);
  await sync();
  // An answered ask leaves the feed, so a sign-in card's Not now says what its card would collapse to.
  if (answer !== 'always') { toast(ask?.kind === 'signin' ? answeredText(ask) : answer === 'decline' ? 'Not allowed.' : 'Allowed once.'); return; }
  const name = findBot(ask?.botId)?.name || 'The bot';
  undoToast(lasts === '1h' ? `${name} may do this for the next hour.` : lasts === 'today' ? `${name} may do this until the end of today.` : `${name} may always do this.`, undo);
}

/** `change` events: the ask card's "how long" select, remembered until the card is answered. */
export const conversationChanges = {
  'ask-for': control => { lastsPicked.set(control.dataset.for, control.value); },
};

/** The outbox card in the goal's chat: each draft with its own Approve, Edit or Drop, and Approve all (spec §8.2). */
function outboxEntry(entry, conv) {
  const items = entry.items || [];
  if (!items.length) return '';
  return `<div class="cv-card ob-card" data-outbox="${esc(entry.goalId || '')}">
    <div class="cv-card-top">${esc(entry.title)}</div>
    <ul class="ob-list">${items.map(i => `<li class="ob-item" data-item="${esc(i.id)}"><span class="ob-title">${esc(i.title || 'An action')}</span>
      <span class="ob-where">${esc([i.does, i.account ? `as ${i.account}` : '', i.lane ? `lane ${i.lane}` : ''].filter(Boolean).join(' · '))}</span>
      <span class="ob-acts"><button class="mini" data-action="outbox-approve" data-id="${esc(i.id)}">Approve</button><button class="mini" data-action="outbox-edit" data-id="${esc(i.id)}">Edit</button><button class="mini" data-action="outbox-drop" data-id="${esc(i.id)}">Drop</button></span></li>`).join('')}</ul>
    <button class="prim" data-action="outbox-approve-all">Approve all</button>
  </div>`;
}

/** A blueprint change card: only the diff, with Apply, Edit and Decline (spec §10.2). Every change is shown with its sort,
 * so the owner sees which of them change what the team may do. */
function blueprintEntry(entry) {
  const card = entry.card;
  if (!card) return '';
  return `<div class="cv-card bp-card" data-blueprint="${esc(card.hash || '')}" data-blueprint-goal="${esc(card.goalId || '')}">
    <div class="cv-card-top">${esc(card.title)}</div>
    <ul class="bp-list">${card.items.map(i => `<li class="bp-item bp-${esc(i.sort)}"><span class="bp-label">${esc(i.label)}</span><span class="bp-sort">${esc(i.sort)}</span></li>`).join('')}</ul>
    ${card.warning ? `<p class="bp-warn">${esc(card.warning)}</p>` : ''}
    <p class="bp-note">${esc(card.note)}</p>
    <span class="cv-card-acts"><button class="prim" data-action="blueprint-apply" data-id="${esc(entry.message?.id || '')}">Apply</button><button class="mini" data-action="blueprint-edit">Edit</button><button class="mini" data-action="blueprint-decline" data-id="${esc(entry.message?.id || '')}">Decline</button></span>
  </div>`;
}

/** A timer's line in the chat: a countdown, the account it will act in, and Do it now, Cancel and Edit (spec §8.1). */
function timerEntry(entry) {
  const t = entry.timer || {};
  return `<div class="cv-line cv-timer" data-timer="${esc(t.id || '')}">
    <span class="cv-timer-label">${esc(t.label || 'A timer')}</span>
    <span class="cv-timer-when">${esc(t.countdown || '')}</span>
    ${t.account ? `<span class="cv-timer-account">${esc(t.account)}</span>` : ''}
    <span class="cv-timer-acts"><button class="mini" data-action="timer-now" data-id="${esc(t.id || '')}">Do it now</button><button class="mini" data-action="timer-cancel" data-id="${esc(t.id || '')}">Cancel</button><button class="mini" data-action="timer-edit" data-id="${esc(t.id || '')}">Edit</button></span>
  </div>`;
}

/** The goal's stand-up line in its group chat: when it runs each day, with Move or turn off (or Turn on when it is off). */
function standupEntry(entry) {
  const st = entry.standup || {};
  const words = standupWords(st);
  return `<div class="cv-line cv-timer cv-standup" data-standup="${esc(entry.goalId || '')}">
    <span class="cv-timer-label">${esc(words)}</span>
    <span class="cv-timer-acts"><button class="mini" data-action="goal-standup-move" data-goal="${esc(entry.goalId || '')}">${st.on ? 'Move or turn off' : 'Turn on'}</button></span>
  </div>`;
}

/** Answer one outbox item; every repaint reads the new status from the snapshot. Each answer says what it did: an Edit
 * puts the item back to `draft` for the team to change it, so the owner is told that rather than left wondering why the
 * card came back. */
async function answerOutbox(id, answer) {
  const item = (store.state?.outboxItems || []).find(i => i.id === id);
  if (!item) throw new Error('That draft is no longer waiting.');
  await api(`/api/goals/${encodeURIComponent(item.goalId)}/outbox/${encodeURIComponent(id)}`, 'POST', {answer});
  await sync();
  changed();
  // An approval schedules the item unless its goal or lane is paused (or the goal has no room for another timer): then
  // it waits, approved, and the toast says so rather than promising a slot.
  const now = (store.state?.outboxItems || []).find(i => i.id === id);
  if (answer === 'approve' && now?.status === 'approved') { toast('Approved. It waits until its goal and lane can schedule it.'); return; }
  const words = {approve: 'Approved. It goes out in its lane\'s own slot.', drop: 'Dropped. It will not go out.'};
  if (words[answer]) toast(words[answer]);
}

/** The item an open Edit sheet is changing: its fields were read from the goal's outbox, so the form is read back in
 * their own types. */
let editing = null;

/** Edit opens the item's own fields (spec §8.2): its title, its preview and its call's arguments. Saving sends it back as
 * a draft, and the approval covers the new payload. */
async function editOutbox(id) {
  const mirror = (store.state?.outboxItems || []).find(i => i.id === id);
  if (!mirror) throw new Error('That draft is no longer waiting.');
  const out = await api(`/api/goals/${encodeURIComponent(mirror.goalId)}/outbox`);
  const item = (out?.items || []).find(i => i.id === id);
  if (!item) throw new Error('That draft is no longer waiting.');
  editing = item;
  const long = f => f.type === 'string' && (f.name === 'preview' || f.value.length > 60 || f.value.includes('\n'));
  const field = f => `<label class="fld"><span class="fld-l">${esc(f.label)}</span>${long(f)
    ? `<textarea class="input" name="${esc(f.name)}" rows="3">${esc(f.value)}</textarea>`
    : `<input class="input" name="${esc(f.name)}" value="${esc(f.value)}"${f.type === 'number' ? ' inputmode="decimal"' : ''}>`}</label>`;
  openSheet(`<form id="outbox-edit-form">${editFields(item).map(field).join('')}<p class="fld-hint">Saving keeps it as a draft: nothing goes out until you approve it again.</p><div class="sheet-actions">${btn('Save as draft', null, {kind: 'primary', type: 'submit', wide: true})}</div></form>`, {title: 'Edit before it goes', sub: item.title || '', label: 'Edit an outbox item'});
}

export const conversationActions = {
  'ask-answer': b => answerAsk(b.dataset.id, b.dataset.choice),
  // A group chat's goal link opens the goal's own page.
  'open-goal': b => go({goal: b.dataset.id}),
  // A goal page's lane control: Pause lane, or start it again (spec §8.3).
  'lane-toggle': async b => {
    await api(`/api/goals/${encodeURIComponent(b.dataset.goal)}/lanes/${encodeURIComponent(b.dataset.id)}/pause`, 'POST', {paused: b.dataset.verb === 'pause'});
    await sync();
    changed();
  },
  // Restoring a kept blueprint version: it comes back as a blueprint, and the same owner-only Apply takes it.
  'blueprint-restore': async b => {
    const goalId = b.dataset.goal;
    const found = await api(`/api/goals/${encodeURIComponent(goalId)}/blueprint/restore/${encodeURIComponent(b.dataset.id)}`, 'POST', {});
    const check = await api(`/api/goals/${encodeURIComponent(goalId)}/blueprint/check`, 'POST', {blueprint: found.blueprint});
    if (!check.ok) throw new Error(check.problems?.[0] || 'That version is not valid any more.');
    await api(`/api/goals/${encodeURIComponent(goalId)}/apply`, 'POST', {blueprint: found.blueprint, hash: check.hash});
    await sync();
    changed();
  },
  // A blueprint card's Apply: the diff it showed, bound to its hash, through the owner-only route.
  'blueprint-apply': async b => {
    const line = (store.state?.chats?.[store.route?.thread ? `team-${store.route.thread}` : ''] || []).find(m => m.id === b.dataset.id) || null;
    const card = line?.card || null;
    if (!card) throw new Error('That card is no longer here.');
    await api(`/api/goals/${encodeURIComponent(card.goalId)}/apply`, 'POST', {blueprint: card.blueprint || null, hash: card.hash});
    await sync();
    changed();
  },
  // Editing a proposed change: the goal page is where a team is edited, so Edit opens it. Nothing the card showed is applied
  // until the owner's own Apply.
  'blueprint-edit': b => {
    const goalId = b.closest('.bp-card')?.dataset?.blueprintGoal || null;
    if (goalId) return go({goal: goalId});
    toast('Open the goal\'s page to edit the team.');
  },
  // Declining a proposed change: nothing was applied, so nothing is undone. The card is remembered as declined on this
  // device, so it stops asking, and the reply it came with stays in the chat.
  'blueprint-decline': b => {
    const declined = new Set(loadLocal('ac-blueprint-declined', []));
    if (b.dataset.id) declined.add(b.dataset.id);
    saveLocal('ac-blueprint-declined', [...declined].slice(-200));
    toast('Declined. Nothing changed.');
    changed();
  },
  'outbox-approve': b => answerOutbox(b.dataset.id, 'approve'),
  'outbox-edit': b => editOutbox(b.dataset.id),
  'outbox-drop': b => answerOutbox(b.dataset.id, 'drop'),
  // Approve all is one server call: every draft on the card is approved and each lane is scheduled once, so the
  // pacer spaces the whole batch instead of racing itself, and the owner hears one toast.
  'outbox-approve-all': async b => {
    const card = b.closest('.ob-card');
    const goalId = card?.dataset?.outbox;
    const ids = [...(card?.querySelectorAll('.ob-item') || [])].map(li => li.dataset.item);
    if (!goalId || !ids.length) return;
    const out = await api(`/api/goals/${encodeURIComponent(goalId)}/outbox/approve-all`, 'POST', {ids});
    await sync();
    changed();
    const approved = Number(out?.approved) || 0;
    const scheduled = Number(out?.scheduled) || 0;
    const refused = out?.refused?.length || 0;
    const waiting = Math.max(0, approved - scheduled);
    const parts = [`${approved} approved`];
    if (scheduled) parts.push(`${scheduled} scheduled in ${scheduled === 1 ? 'its' : 'their'} lane's own slot`);
    if (waiting) parts.push(`${waiting} waiting until the goal and lane can schedule ${waiting === 1 ? 'it' : 'them'}`);
    if (refused) parts.push(`${refused} not approved (${out.refused[0].reason || 'refused'})`);
    toast(`${parts.join(', ')}.`);
  },
  // A timer's own controls: send its item now, or cancel it.
  'timer-now': async b => {
    const timer = (store.state?.tasks || []).find(t => t.id === b.dataset.id);
    const itemId = timer?.payload?.timer?.then?.outbox;
    if (!itemId) throw new Error('That timer has nothing to send.');
    const item = (store.state?.outboxItems || []).find(i => i.id === itemId);
    if (!item) throw new Error('That timer\'s item is gone.');
    await api(`/api/goals/${encodeURIComponent(item.goalId)}/outbox/${encodeURIComponent(itemId)}/send`, 'POST', {});
    await sync();
    changed();
  },
  // The stand-up's daily time, or off (UI #5): a button with `data-goal` on the goal page opens this. The server keeps one
  // daily schedule per goal and moves it, so a second tap never makes a second stand-up.
  'goal-standup-move': async b => {
    const goalId = b.dataset.goal;
    if (!goalId) return;
    const typed = await askSheet('When should the stand-up run each day?', {sub: 'A time like 09:00, in the goal\'s own time zone. Type off to turn it off.', placeholder: '09:00', submit: 'Save'});
    if (typed === null || typed === undefined || !String(typed).trim()) return;
    const text = String(typed).trim().toLowerCase();
    const off = text === 'off';
    if (!off && !/^\d{2}:\d{2}$/.test(text)) throw new Error('Say the time as HH:MM, such as 09:00, or off.');
    await api(`/api/goals/${encodeURIComponent(goalId)}/standup/schedule`, 'POST', off ? {off: true} : {at: text});
    await sync();
    changed();
    toast(off ? 'The stand-up is off. Run it now still works.' : `The stand-up runs daily at ${text}.`);
  },
  // A timer's Edit: a new time, as minutes from now or a date and time in UTC. The server checks it against the timer limits.
  'timer-edit': async b => {
    const timer = (store.state?.tasks || []).find(t => t.id === b.dataset.id);
    const goalId = timer?.payload?.goalId;
    if (!goalId) throw new Error('That timer is no longer waiting.');
    const typed = await askSheet('When should it go?', {sub: 'Minutes from now (like 30), or a date and time in UTC (like 2026-12-01 09:30).', placeholder: '30', submit: 'Move'});
    if (typed === null || typed === undefined || !String(typed).trim()) return;
    const text = String(typed).trim();
    const at = /^\d+$/.test(text) ? Date.now() + Number(text) * 60_000 : Date.parse(text.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? '' : 'Z'));
    if (!Number.isFinite(at)) throw new Error('That time was not understood.');
    await api(`/api/goals/${encodeURIComponent(goalId)}/timers/${encodeURIComponent(timer.id)}/at`, 'POST', {at: new Date(at).toISOString()});
    await sync();
    changed();
    toast('Moved.');
  },
  'timer-cancel': async b => {
    // The task route is `DELETE /api/tasks/:id` (cancelTask); there is no `/cancel`.
    await api(`/api/tasks/${encodeURIComponent(b.dataset.id)}`, 'DELETE', {});
    await sync();
    changed();
  },
  // The sign-in card's Take control: the ask's own bot and address, read from the state, not from the page.
  'signin-take-control': b => {
    const ask = (store.state?.asks || []).find(a => a.id === b.dataset.id);
    if (!ask || ask.kind !== 'signin' || ask.status !== 'pending') throw new Error('That sign-in is no longer waiting.');
    return takeControl(ask.botId, ask.url);
  },
  // The pinned-replies strip: open or close its list, or bring one pinned reply into view.
  'pins-toggle': b => {
    const open = b.getAttribute('aria-expanded') !== 'true';
    b.setAttribute('aria-expanded', String(open));
    b.nextElementSibling?.toggleAttribute('hidden', !open);
  },
  'pin-jump': b => {
    const node = el('cv-log')?.querySelector(`.cv-bot[data-m="${CSS.escape(b.dataset.m)}"]`);
    if (!node) return;
    node.scrollIntoView({block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'});
    node.classList.add('cv-hit');
    setTimeout(() => node.classList.remove('cv-hit'), 2400);
  },
  'hint-close': () => { saveLocal(HINT_KEY, true); changed('thread'); },
  // Switch off a rule a bot learned; a rule already deleted on the profile just reads as switched off.
  'learned-undo': async b => {
    b.disabled = true;
    try { await api(`/api/memory/rules/${encodeURIComponent(b.dataset.rule)}`, 'PATCH', {enabled: false}); }
    catch (error) { if (error?.status !== 404) { b.disabled = false; throw error; } }
    b.replaceWith(Object.assign(document.createElement('span'), {className: 'cv-learned-off', textContent: 'Switched off'}));
    await sync();
  },
  'open-profile': b => go({profile: b.dataset.id}),
  hop: b => hop(b),
  'offjob-anyway': b => { const m = offjobOf(b); return runAnyway(m.botId, m.request); },
  'offjob-atlas': b => startThread(offjobOf(b).request),
  'offjob-new-bot': b => go({newBot: true, job: offjobOf(b).request}),
  'limit-choice': async b => { await answerLimit(b.dataset.group, b.dataset.run, b.dataset.choice); if (b.dataset.choice === 'stop') toast('Stopped. The bot reports what it has.'); },
  'quick-thread': b => startThread(b.dataset.text),
  // A starter in a bot chat: the composer sends it, exactly as if it were typed.
  'quick-chat': b => { const form = el('chat-form'), box = form?.elements.message; if (!box) return; box.value = b.dataset.text; form.requestSubmit(); },
  // A send held for Undo: the server cancels it while its window is open (409 once it has gone out, which the toast says).
  'undo-send': async b => {
    try { await api(`/api/activity/${encodeURIComponent(b.dataset.id)}/undo`, 'POST', {}); toast('Undone. The email was not sent.'); }
    finally { await sync(); }
  },
  // The bot that hit a usage limit moves to the provider the server named; '' clears the model that would not fit it.
  // Apply what a bot proposed, through the same routes the settings pages use.
  'open-models': () => go({settings: 'models'}),
  // No model yet: use the Claude or ChatGPT sign-in this computer already has, make it everyone's default,
  // and ask the owner's last message again. Nothing is typed, and no key is involved.
  'use-cli': async b => {
    const conv = conversation(); if (!conv) return;
    const [agents, ai] = await Promise.all([api('/api/agents').catch(() => null), api('/api/ai').catch(() => null)]);
    const pick = cliChoice(agents?.agents, ai?.providers);
    if (pick.error) { toast(pick.error); return; }
    const providerId = pick.providerId || (await api('/api/ai/providers', 'POST', {label: pick.label, kind: 'local-cli', engine: pick.engine}))?.id;
    await api('/api/ai', 'PATCH', {providerId, model: ''});
    await sync();
    toast(`Using ${pick.label}. Asking again.`);
    const lines = store.messages[conv.id] || store.state?.chats?.[conv.id] || [];
    const at = lines.findIndex(x => x?.id === b.dataset.message);
    const asked = lines.slice(0, at < 0 ? lines.length : at).reverse().find(x => x?.role === 'user')?.text;
    if (asked) await rerun(conv.group.id, {message: asked, direct: conv.isTeam ? '' : conv.bot.id, chat: conv.id});
  },
  'apply-setup': async b => {
    const message = Object.values(store.state?.chats || {}).flat().find(x => x?.id === b.dataset.message);
    const card = message && message.origin !== 'browser' ? setupCardOf(message) : null;
    if (!card) throw new Error('That suggestion is no longer here.');
    // Always allow on payments is confirmed first, with the ask card's own words.
    const confirm = setupConfirm(card, findBot(card.botId)?.name);
    if (confirm && !(await confirmSheet('Always allow payments here?', {confirm: 'Always allow', danger: true, detail: confirm}))) return;
    if (card.action === 'open') return go({settings: card.section});
    if (card.action === 'signin') return takeControl(card.botId, card.url);
    // A connector to check again or sign in to again, a catalogue app, a new thread: the same taps as their own pages.
    if (card.action === 'reconnect' && card.app) return void window.location.assign(`/api/connectors/mcp/start?app=${encodeURIComponent(card.app)}`);
    if (card.action === 'connect') {
      const app = appById(card.app);
      if (!app) throw new Error('That app is no longer in the catalogue.');
      if (isStaticDemo()) return toast('Connecting apps needs the app running on your computer.');
      if (!(await connectAppNow(app))) return;
    }
    if (card.action === 'thread' && card.create) return void await startThread(card.message, {title: card.name});
    if (card.action === 'reconnect') {
      const result = await api(`/api/connectors/${encodeURIComponent(card.connectorId)}/refresh`, 'POST', {});
      await sync();
      return toast(result?.status && result.status !== 'ready' ? `${result.name || 'The connector'} is still not ready. ${result.statusMessage || ''}`.trim() : `${result?.name || 'The connector'} is ready.`);
    }
    if (card.action === 'connect') { /* connected above */ }
    else if (card.action === 'memory') await (card.remove ? api(`/api/memory/rules/${encodeURIComponent(card.ruleId)}?bot=${encodeURIComponent(card.bot)}`, 'DELETE') : api(`/api/memory/rules/${encodeURIComponent(card.ruleId)}`, 'PATCH', {bot: card.bot, text: card.newText}));
    else if (card.action === 'schedule' && card.replaces) {
      // The new timing goes in first, so a refused one leaves the old schedule running.
      await api('/api/tasks', 'POST', scheduleTaskBody(card));
      await api(`/api/tasks/${encodeURIComponent(card.replaces)}`, 'DELETE');
    }
    else if (card.action === 'team') await api(`/api/groups/${encodeURIComponent(card.groupId)}`, 'PATCH', {settings: card.settings});
    else if (card.action === 'pause') await api('/api/guard', 'POST', {paused: true});
    else if (card.action === 'limits') await api('/api/limits', 'POST', card.limits);
    else if (card.action === 'basics') await api('/api/permissions/basics', 'POST', {ask: card.ask});
    else if (card.action === 'forget') await api('/api/memory/forget', 'POST', {bot: card.botId});
    else if (card.action === 'disconnect') await api(`/api/connectors/${encodeURIComponent(card.connectorId)}`, 'DELETE');
    else if (card.action === 'thread') {
      // Deleting the thread you are reading leaves it first, so the page does not paint a chat that is gone.
      if (card.remove && conversation()?.group?.id === card.groupId) go({home: true}, {replace: true});
      await (card.remove ? api(`/api/groups/${encodeURIComponent(card.groupId)}`, 'DELETE') : api(`/api/groups/${encodeURIComponent(card.groupId)}`, 'PATCH', {name: card.name}));
    }
    else if (card.action === 'schedule') await (card.stop ? api(`/api/tasks/${encodeURIComponent(card.taskId)}`, 'DELETE') : api('/api/tasks', 'POST', scheduleTaskBody(card)));
    else if (card.action === 'remove') {
      const group = groupOfBot(card.botId);
      if (!group) throw new Error('That bot is already gone.');
      await api(`/api/groups/${group.id}/bots/${card.botId}`, 'DELETE', {});
    }
    else if (card.action === 'template') await (card.remove ? api(`/api/templates/${encodeURIComponent(card.templateId)}`, 'DELETE') : api('/api/templates', 'POST', {title: card.title, text: card.templateText}));
    else if (card.action === 'preset') {
      // Like the Settings preset, the switch comes with Undo: the route returns what was there before.
      const out = await api('/api/permissions/preset', 'POST', {preset: card.preset});
      await sync();
      return void undoToast(`${card.text.match(/^Switch to ([^:]+)/)?.[1] || 'The preset'} is on.`, out?.undo);
    }
    else if (card.action === 'briefing') {
      // Moving it is stop then start, so there is never two briefings.
      if (card.replaces) await api(`/api/tasks/${encodeURIComponent(card.replaces)}`, 'DELETE');
      await (card.stop ? api(`/api/tasks/${encodeURIComponent(card.taskId)}`, 'DELETE') : api('/api/tasks', 'POST', briefingTaskBody(store.state, {at: card.at})));
    }
    else if (card.action === 'rule') await api('/api/grants', 'POST', {botId: card.botId, action: card.act, ...(card.scope ? {scope: card.scope} : {}), choice: card.choice});
    else if (['job', 'rename', 'settings'].includes(card.action)) {
      const group = groupOfBot(card.botId);
      if (!group) throw new Error('That bot is no longer in the company.');
      const body = card.action === 'job' ? {instructions: card.job} : card.action === 'rename' ? {name: card.name} : {settings: card.settings};
      await api(`/api/groups/${group.id}/bots/${card.botId}`, 'PATCH', body);
    } else {
      // A model card may carry a model, an effort, or both; send only what it changes.
      const body = {...(card.providerId !== undefined ? {providerId: card.providerId, model: card.model || ''} : {}), ...(card.effort !== undefined ? {effort: card.effort} : {})};
      await api(card.botId ? `/api/ai/bots/${encodeURIComponent(card.botId)}` : '/api/ai', 'PATCH', body);
    }
    await sync();
    toast('Done.');
  },
  'switch-model': async b => {
    await api(`/api/ai/bots/${encodeURIComponent(b.dataset.id)}`, 'PATCH', {providerId: b.dataset.provider, model: ''});
    await sync();
    // The message that hit the limit is asked again on the new model, so the owner does not type it twice.
    const run = (store.state?.groupRuns || []).find(r => r.id === b.dataset.run);
    if (!run?.input) return toast(`Switched to ${b.dataset.name}.`);
    toast(`Switched to ${b.dataset.name}. Asking again.`);
    await rerun(run.groupId, {message: run.input, ...retryTarget(groups().find(g => g.id === run.groupId), run)});
  },
  // Keep going or Stop after the runaway guard paused what bots started: one switch for all of it.
  'guard-resume': async () => { await api('/api/guard', 'POST', {paused: false}); await sync(); toast('Bots are running again.'); },
  'guard-stop': async () => { await api('/api/guard', 'POST', {paused: false, stop: true}); await sync(); toast('Stopped what bots had started.'); },
};
export const conversationForms = {
  'new-thread-form': (form, f) => startThread(f.message),
  'outbox-edit-form': async (form, f) => {
    const item = editing;
    if (!item) throw new Error('That draft is no longer waiting.');
    const changes = editChanges(item, f);
    if (changes.refusal) throw new Error(changes.refusal);
    await api(`/api/goals/${encodeURIComponent(item.goalId)}/outbox/${encodeURIComponent(item.id)}`, 'POST', {answer: 'edit', changes});
    editing = null;
    closeSheet();
    await sync();
    changed();
    toast('Saved as a draft. Approve it again to send it.');
  },
};
