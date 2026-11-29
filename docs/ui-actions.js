/** What the UI can do, as three lookup tables keyed by `data-action`, form id and
 * control id. app.js owns the DOM events and dispatches here; handlers throw on
 * failure and the dispatcher turns that into one toast. */
import {store, api, sync, setTyping, conversation, findGroup, teamKey, recentRuns, chatKeyOf, go} from './ui-store.js?v=8b1bcac376';
import {groupSettings} from './bot-settings.js?v=8b1bcac376';
import {toast, closeSheet} from './ui-dialogs.js?v=8b1bcac376';
import {sendChat, streamGroupRun, rerun} from './ui-chat.js?v=8b1bcac376';
import {runWithTyping} from './run-follow.js?v=8b1bcac376';
import {whoosh, react} from './ui-fx.js?v=8b1bcac376';
import {shellActions} from './ui-shell.js?v=8b1bcac376';
import {conversationActions, conversationForms, conversationChanges} from './ui-conversation.js?v=8b1bcac376';
import {attachBusy, takeAttachments} from './ui-attach.js?v=8b1bcac376';
import {profileActions, profileForms, profileChanges, lookChanged, nameTyped, adoptFirstMessage} from './ui-profile.js?v=8b1bcac376';
import {settingsActions, settingsChanges, reloadAdminPage} from './ui-settings.js?v=8b1bcac376';
import {changePasswordSheet} from './ui-sheets.js?v=8b1bcac376';
import {adminActions, adminForms, adminChanges, modelSearchInput, modelSearchKey} from './ui-admin.js?v=8b1bcac376';
import {takeoverActions, takeoverForms} from './ui-takeover.js?v=8b1bcac376';
import {computerActions, computerForms} from './ui-computer-view.js?v=8b1bcac376';
import {catalogSearch} from './ui-connect.js?v=8b1bcac376';
import {templateActions, templateForms} from './ui-templates.js?v=8b1bcac376';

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

/** Submit handlers by form id. */
/** Intake: one sentence becomes a goal. The route drafts it and checks it against the real services and ceilings; this creates
 * the goal from the draft and applies its blueprint through the ordinary owner routes, so the same rules decide as always. */
async function intakeGoal(form, values) {
  const out = await api('/api/goals/intake', 'POST', {sentence: values.sentence});
  if (!out?.ok) throw new Error(out?.problems?.[0] || 'That sentence could not be drafted.');
  // A goal needs a group. The first plain group is used when the workspace has one; otherwise the primary's.
  const state = store.state;
  const group = (state.groups || []).find(g => !(state.goals || []).some(x => x.groupId === g.id)) || (state.groups || [])[0];
  if (!group) throw new Error('There is no group to hold the goal yet.');
  const made = await api('/api/goals', 'POST', {groupId: group.id, title: out.restated.replace(/\.$/, ''), brief: out.restated, ceilings: out.ceilings});
  const goalId = made?.goal?.id;
  if (goalId) {
    const check = await api(`/api/goals/${encodeURIComponent(goalId)}/blueprint/check`, 'POST', {blueprint: out.blueprint});
    if (check?.ok) await api(`/api/goals/${encodeURIComponent(goalId)}/apply`, 'POST', {blueprint: out.blueprint, hash: check.hash});
  }
  await sync();
  closeSheet();
  if (goalId) go({goal: goalId});
  toast(`Goal created. ${out.assumed.length} default${out.assumed.length === 1 ? '' : 's'} assumed; nothing sends without you.`);
}

export const forms = {
  'intake-form': (form, values) => intakeGoal(form, values),
  // Installing a goal template (spec §10.3): its blanks are filled, its blueprint is checked, and the same Apply takes it.
  'template-install-form': async (form, values) => {
    const name = form.dataset.template;
    const filled = await api(`/api/goal-templates/${encodeURIComponent(name)}/fill`, 'POST', {values});
    if (!filled?.blueprint) throw new Error(filled?.problems?.[0] || 'That template could not be filled.');
    const state = store.state;
    const group = (state.groups || []).find(g => !(state.goals || []).some(x => x.groupId === g.id)) || (state.groups || [])[0];
    if (!group) throw new Error('There is no group to hold the goal yet.');
    const made = await api('/api/goals', 'POST', {groupId: group.id, title: filled.title || name, brief: `Installed from the ${name} template.`});
    const goalId = made?.goal?.id;
    if (goalId) {
      const check = await api(`/api/goals/${encodeURIComponent(goalId)}/blueprint/check`, 'POST', {blueprint: filled.blueprint});
      if (check?.ok) await api(`/api/goals/${encodeURIComponent(goalId)}/apply`, 'POST', {blueprint: filled.blueprint, hash: check.hash});
    }
    await sync();
    closeSheet();
    if (goalId) go({goal: goalId});
    toast('Template installed. Nothing sends without you.');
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
