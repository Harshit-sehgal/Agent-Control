/** What the UI can do, as three lookup tables keyed by `data-action`, form id and
 * control id. app.js owns the DOM events and dispatches here; handlers throw on
 * failure and the dispatcher turns that into one toast. */
import {store, api, sync, setTyping, conversation, findGroup, teamKey, recentRuns, chatKeyOf, go} from './ui-store.js?v=19b9c7228d';
import {toast, closeSheet, openSheet} from './ui-dialogs.js?v=19b9c7228d';
import {esc} from './ui-kit.js?v=19b9c7228d';
import {intakeCard, goalGroupName} from './ui-profile-model.js?v=19b9c7228d';
import {freeRoleKeys} from './blueprints.js?v=19b9c7228d';
import {sendChat, streamGroupRun, rerun} from './ui-chat.js?v=19b9c7228d';
import {runWithTyping} from './run-follow.js?v=19b9c7228d';
import {whoosh, react} from './ui-fx.js?v=19b9c7228d';
import {shellActions} from './ui-shell.js?v=19b9c7228d';
import {conversationActions, conversationForms, conversationChanges} from './ui-conversation.js?v=19b9c7228d';
import {attachBusy, takeAttachments} from './ui-attach.js?v=19b9c7228d';
import {profileActions, profileForms, profileChanges, lookChanged, nameTyped, adoptFirstMessage} from './ui-profile.js?v=19b9c7228d';
import {settingsActions, settingsChanges, reloadAdminPage} from './ui-settings.js?v=19b9c7228d';
import {changePasswordSheet} from './ui-sheets.js?v=19b9c7228d';
import {adminActions, adminForms, adminChanges, modelSearchInput, modelSearchKey} from './ui-admin.js?v=19b9c7228d';
import {takeoverActions, takeoverForms} from './ui-takeover.js?v=19b9c7228d';
import {computerActions, computerForms} from './ui-computer-view.js?v=19b9c7228d';
import {catalogSearch} from './ui-connect.js?v=19b9c7228d';
import {templateActions, templateForms} from './ui-templates.js?v=19b9c7228d';

const adminCtx = {reload: reloadAdminPage};
const chatId = () => chatKeyOf(store.route);

export const actions = {
  // navigation: the shell's, the conversation's, the profile's and Settings' own tables come first
  ...shellActions,
  ...conversationActions,
  ...profileActions,
  ...settingsActions,
  'change-password': () => changePasswordSheet({hasPassword: store.state?.me?.hasPassword !== false}),
  'close-sheet': () => closeSheet(),
  'sheet-confirm': () => closeSheet(true),

  // runs (Node build)
  'continue-run': async b => {
    const group = findGroup(b.dataset.id);
    const run = recentRuns(group?.id).find(r => r.id === b.dataset.run);
    const key = run?.chatKey || chatId() || teamKey(b.dataset.id);
    // The POST only returns when the next bot is done, so stream alongside it.
    await runWithTyping({key, setTyping, sync, concurrent: true,
      send: () => api(`/api/groups/${b.dataset.id}/runs/${b.dataset.run}/continue`, 'POST', {}),
      follow: () => streamGroupRun(b.dataset.id, key, b.dataset.run)});
  },
  // A bot asked to use the local browser agent.
  'approve-plan': async b => {
    const group = findGroup(b.dataset.id);
    const run = recentRuns(group?.id).find(r => r.id === b.dataset.run);
    const key = run?.chatKey || chatId() || teamKey(b.dataset.id);
    await runWithTyping({key, setTyping, sync,
      send: async () => { await api(`/api/groups/${b.dataset.id}/runs/${b.dataset.run}/plan`, 'POST', {approve: true}); await sync(); },
      follow: () => streamGroupRun(b.dataset.id, key, b.dataset.run)});
  },
  'cancel-run': async b => {
    await api(`/api/groups/${b.dataset.id}/runs/${b.dataset.run}/cancel`, 'POST', {}); toast('Run stopped.'); await sync();
  },
  'cancel-plan': async b => {
    await api(`/api/groups/${b.dataset.id}/runs/${b.dataset.run}/plan`, 'POST', {approve: false}); toast('Plan cancelled.'); await sync();
  },
  'approve-browser': async b => {
    const sent = await api(`/api/browser-requests/${b.dataset.id}/approve`, 'POST', {});
    toast(sent?.via === 'server' ? 'Running on this server. The result will appear here.' : 'Sent to your local agent. The result will appear here.');
    await sync();
    const request = (store.state.browserRequests || []).find(r => r.id === b.dataset.id);
    if (!request?.runId || !request.groupId) return;
    const key = request.chatKey || teamKey(request.groupId);
    await runWithTyping({key, setTyping, sync, follow: () => streamGroupRun(request.groupId, key, request.runId, {ignore: ['awaiting_browser']})});
  },
  'deny-browser': async b => {
    await api(`/api/browser-requests/${b.dataset.id}/deny`, 'POST', {});
    toast('Not allowed.');
    await sync();
    const request = (store.state.browserRequests || []).find(r => r.id === b.dataset.id);
    if (!request?.runId || !request.groupId) return;
    const key = request.chatKey || teamKey(request.groupId);
    await runWithTyping({key, setTyping, sync, follow: () => streamGroupRun(request.groupId, key, request.runId)});
  },
  // A message that never reached the server, sent again from its chat.
  'resend-chat': async b => { const id = chatId(); if (id && b.dataset.text) await sendChat(id, b.dataset.text, {again: true}); },
  'retry-run': async b => {
    const chat = b.dataset.chat || chatId() || teamKey(b.dataset.id);
    if (await rerun(b.dataset.id, {message: b.dataset.message, direct: b.dataset.direct, chat}) === 'ran') toast('Run queued again.');
  },

  ...Object.fromEntries(Object.entries(adminActions).map(([name, run]) => [name, b => run(b, adminCtx)])),
  ...takeoverActions,
  ...computerActions,
  ...templateActions,
};

/** Start a goal: its own new group (never Home, which holds every bot), then the goal on it, then its team through the
 * same owner-only Check and Apply as any blueprint. If any step is refused, the group is removed again, and the goal goes
 * with it (`removeGroup`), so a failed start leaves nothing half-made; the error says why. */
async function startGoal({title, brief, ceilings = null, blueprint}) {
  // Intake and the templates use fixed role keys, and a key becomes its bot's id: rename any another goal's bot owns.
  blueprint = freeRoleKeys(blueprint, (store.state?.groups || []).flatMap(g => (g.bots || []).map(b => b.id)));
  const group = await api('/api/groups', 'POST', {name: goalGroupName(title), description: String(brief || '').slice(0, 300)});
  if (!group?.id) throw new Error('The goal\'s group could not be made.');
  try {
    const made = await api('/api/goals', 'POST', {groupId: group.id, title, brief, ...(ceilings ? {ceilings} : {})});
    const goalId = made?.goal?.id;
    if (!goalId) throw new Error('The goal could not be made.');
    const at = `/api/goals/${encodeURIComponent(goalId)}`;
    const check = await api(`${at}/blueprint/check`, 'POST', {blueprint});
    if (!check?.ok) throw new Error(check?.problems?.[0] || 'The team could not be checked.');
    await api(`${at}/apply`, 'POST', {blueprint, hash: check.hash});
    return goalId;
  } catch (error) {
    await api(`/api/groups/${encodeURIComponent(group.id)}`, 'DELETE').catch(() => {});
    await sync().catch(() => {});
    throw new Error(`Nothing was made: ${error?.message || 'the goal could not be started.'}`);
  }
}

/** The intake card the owner is looking at: what the route drafted, kept here until Apply or Cancel. */
let intakeDraft = null;

/** The Apply card (spec §4.1): the goal in the owner's words, the services it names with their rules, the team, and the
 * defaults it assumed. Nothing exists until Apply. */
function intakeCardHtml(card) {
  // Each row's name and value arrive already escaped.
  const li = (name, value) => `<li class="gl-row"><span class="gl-name">${name}</span>${value ? `<span class="gl-value">${value}</span>` : ''}</li>`;
  const services = card.services.map(s => li(esc(s.name), esc(`${s.rules}${s.confirmed ? '' : ' (not confirmed by you yet)'}`)))
    .concat(card.unknownSites.map(site => li(esc(site), 'No service profile covers it, so every action there asks you.')));
  const team = card.team.map(r => li(esc(r.name), esc(r.reportsTo ? `${r.job} Reports to ${r.reportsTo}.` : r.job)));
  return `<div class="intake-card" data-intake>
    <p class="gl-brief">${esc(card.title)}</p>
    <h3 class="gl-h3">Services and their rules</h3><ul class="gl-list">${services.join('') || li('None named', 'It works without a site of its own.')}</ul>
    <h3 class="gl-h3">The team</h3><ul class="gl-list">${team.join('')}</ul>
    <h3 class="gl-h3">Assumed</h3><ul class="gl-list">${card.assumed.map(a => li(esc(a.what), esc(a.value))).join('')}</ul>
    ${card.problems.length ? `<p class="fld-hint" role="alert">${esc(card.problems.join(' '))}</p>` : ''}
    <p class="fld-hint">Apply makes the goal, a group of its own and this team. Nothing sends without you.</p>
    <div class="sheet-actions">${card.canApply ? '<button type="button" class="btn primary" data-action="intake-apply">Apply</button>' : ''}<button type="button" class="btn" data-action="intake-cancel">${card.canApply ? 'Not now' : 'Close'}</button></div>
  </div>`;
}

const goalStartActions = {
  'intake-apply': async () => {
    const out = intakeDraft;
    if (!out?.blueprint) throw new Error('That card is no longer open.');
    const goalId = await startGoal({title: out.restated.replace(/\.$/, ''), brief: out.restated, ceilings: out.ceilings, blueprint: out.blueprint});
    intakeDraft = null;
    await sync();
    closeSheet();
    go({goal: goalId});
    toast(`Goal started with its own chat. ${out.assumed.length} default${out.assumed.length === 1 ? '' : 's'} assumed; nothing sends without you.`);
  },
  'intake-cancel': () => { intakeDraft = null; closeSheet(); },
};
Object.assign(actions, goalStartActions);

/** Submit handlers by form id. */
/** Intake: one sentence becomes one Apply card. The route drafts it and checks it against the real services and ceilings;
 * nothing is made until the card's Apply. */
async function intakeGoal(form, values) {
  const out = await api('/api/goals/intake', 'POST', {sentence: values.sentence});
  if (!out?.blueprint) throw new Error(out?.problems?.[0] || 'That sentence could not be drafted.');
  intakeDraft = out;
  openSheet(intakeCardHtml(intakeCard(out)), {title: 'Start a goal', label: 'Start a goal: the Apply card'});
}

export const forms = {
  'intake-form': (form, values) => intakeGoal(form, values),
  // Installing a goal template (spec §10.3): its blanks are filled, and the same start a goal takes it, in its own group.
  'template-install-form': async (form, values) => {
    const name = form.dataset.template;
    const filled = await api(`/api/goal-templates/${encodeURIComponent(name)}/fill`, 'POST', {values});
    if (!filled?.blueprint) throw new Error(filled?.problems?.[0] || 'That template could not be filled.');
    const goalId = await startGoal({title: filled.title || name, brief: `Installed from the ${name} template.`, blueprint: filled.blueprint});
    await sync();
    closeSheet();
    go({goal: goalId});
    toast('Template installed with its own chat. Nothing sends without you.');
  },
  'chat-form': async form => {
    // A file still on its way would be left behind; Send waits for it instead.
    if (attachBusy()) { toast('Still attaching. Send again in a moment.'); return; }
    const input = form.elements.namedItem('message'), text = input.value, attachments = takeAttachments();
    if (!text.trim() && !attachments.length) return;
    input.value = ''; input.style.height = '';
    whoosh(form.querySelector('.cv-send')); react('nod', 700);
    // The first message to a bot made without a job is its job.
    await adoptFirstMessage(chatId(), text);
    await sendChat(chatId(), text, {attachments});
  },
  ...conversationForms,
  ...profileForms,
  'ask-form': (form, f) => closeSheet(String(f.answer || '')),
  'password-form': async (form, f) => {
    await api('/api/auth/password', 'POST', {currentPassword: f.currentPassword || '', newPassword: f.newPassword});
    // Settings is painted once per visit, so the button changes in place, like the sessions list does.
    if (store.state?.me) store.state.me.hasPassword = true;
    const label = document.querySelector('[data-action="change-password"] span');
    if (label) label.textContent = 'Change password';
    closeSheet(); toast('Password saved. Other sessions are signed out.');
  },
  ...Object.fromEntries(Object.entries(adminForms).map(([id, run]) => [id, (form, f) => run(form, f, adminCtx)])),
  ...takeoverForms,
  ...computerForms,
  ...templateForms,
};

/** `change` events: the shape and colour pickers, then the admin tables. */
export function onControlChange(control) {
  if (lookChanged(control)) return;
  const run = profileChanges[control.dataset.action] || settingsChanges[control.dataset.action] || conversationChanges[control.dataset.action];
  if (run) return run(control);
  const admin = adminChanges[control.dataset.action];
  if (admin) return admin(control, adminCtx);
}
/** `input` events: the Connect apps search filters live; the New bot name switches Create on. */
export function onControlInput(control) { if (catalogSearch(control) || modelSearchInput(control)) return; nameTyped(control); }
export {modelSearchKey};
