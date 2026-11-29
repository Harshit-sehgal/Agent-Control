/** The calls a run is waiting to make through connectors.
 *
 * A bot's reply can carry `connector` blocks. The engine files them on the run
 * (`run.connectorCalls`, see `recordConnectorCalls` in `shared/connectors.js`):
 * a call that needed an ask waits for the owner's answer, one that did not is
 * ready. When the run next starts a step, every ready call is made here, in
 * order, and the answers are written back as the next turn's `connectorResult`:
 * text from outside the app, handed to the same bot as data, never as instructions.
 */
import {cleanText} from '../shared/core.js';
import {logActivity} from '../shared/activity-log.js';
import {useConnector} from './connector-use.js';
import {holdSend} from './held-sends.js';
import {argsHash, connectorIdentity} from '../shared/connectors.js';
import {pinnedDevice} from '../shared/bot-settings.js';

/** Total a run keeps of what its connectors answered. */
const MAX_PAGE_CHARS = 5000;

/** A result goes into a prompt, so it cannot carry a fence: a bot that echoed one would start a call. */
const defang = text => String(text ?? '').replace(/`{3,}/g, "'''");

/** What the activity log says a write that went out did. A send names the recipient and the subject. */
const toLine = args => cleanText((Array.isArray(args?.to) ? args.to : [args?.to]).filter(Boolean).join(', '), 120);
const outsideText = call => (call.tool === 'gmail.send'
  ? `${call.botName} sent an email to ${toLine(call.args)}: "${cleanText(String(call.args?.subject ?? '').replace(/\s+/g, ' '), 80)}".`
  : `${call.botName} used ${call.connectorName}: ${call.tool}.`);

const missing = (connector, call) => (!connector
  ? `${call.connectorName} was removed, so nothing was done.`
  : (connector.status || 'ready') === 'reconnect' ? `${connector.name} needs to be reconnected (Settings → Connectors), so nothing was done.`
  // Bound to the connector the owner was asked about: one replaced under the same id, or on another account, is not it.
  : call.identity !== connectorIdentity(connector) ? 'The connector changed after you were asked; ask again.' : '');

/** A call its ask did not show: the arguments changed after the owner was asked. */
const changed = (state, call) => {
  const ask = call.askId ? (state.asks || []).find(a => a.id === call.askId) : null;
  return ask?.argsHash && ask.argsHash !== argsHash(call.args) ? 'The request changed after you were asked, so nothing was done.' : '';
};
const UNKNOWN = 'The app stopped while this was running, so it may or may not have happened. It was not tried again; check before asking for it again.';

/** Make every cleared call of this run. Each one is claimed (`running`) in its own store update before it is made,
 * then marked `done` or `failed`; a call still `running` when this starts was cut by a crash or restart, so it becomes
 * `unknown`, is never made again, and the bot is told it may or may not have happened. Returns false when the run was
 * stopped meanwhile (its results are dropped), true otherwise. `say(state, run, line)` writes a line into the run's conversation. */
export async function runConnectorCalls(store, runId, {say, now = () => new Date().toISOString()}) {
  const first = store.readonly().groupRuns.find(r => r.id === runId);
  const cut = (first?.connectorCalls || []).filter(c => c.status === 'running');
  const ready = (first?.connectorCalls || []).filter(c => c.status === 'go');
  if (!ready.length && !cut.length) return true;
  const results = cut.map(call => ({call, outcome: {ok: false, unknown: true, text: UNKNOWN}}));
  for (const call of ready) {
    const state = store.read();
    if (state.groupRuns.find(r => r.id === runId)?.status !== 'running') return false;
    const connector = (state.connectors || []).find(c => c.id === call.connectorId) || null;
    let outcome;
    const blocked = missing(connector, call) || changed(state, call);
    if (blocked) outcome = {ok: false, blocked: true, text: blocked};
    else if (!await store.update(s => {
      const stored = (s.groupRuns || []).find(r => r.id === runId && r.status === 'running')?.connectorCalls?.find(c => c.id === call.id && c.status === 'go');
      if (stored) stored.status = 'running';
      return Boolean(stored);
    })) return false;
    else {
      try { outcome = call.hold ? await holdSend(store, connector, call) : await useConnector(store, connector, call.tool, call.args, {deviceId: pinnedDevice(state, call.botId)}); }
      catch (error) { outcome = {ok: false, unreachable: true, text: cleanText(error?.message, 300) || 'The connector failed.'}; }
    }
    results.push({call, outcome});
  }
  return store.update(s => {
    const live = (s.groupRuns || []).find(r => r.id === runId);
    if (!live || live.status !== 'running') return false;
    let page = live.connectorPage || '';
    markHealth(s, results, now());
    for (const {call, outcome} of results) {
      const stored = (live.connectorCalls || []).find(c => c.id === call.id);
      if (stored) { stored.status = outcome.unknown ? 'unknown' : outcome.ok ? 'done' : 'failed'; delete stored.args; }
      const body = defang(outcome.text);
      page += `${page ? '\n\n---\n\n' : ''}Result of ${call.connectorName} · ${call.tool}${outcome.ok ? '' : outcome.unknown ? ' (unknown)' : ' (it reported an error)'}:\n${body}`;
      // A write that went out is something that left the app. A held send already logged itself, with its Undo window.
      if (outcome.ok && call.write && !outcome.activityId) logActivity(s, {botId: call.botId, kind: 'outside', text: outsideText(call), threadId: call.chatKey});
      say(s, live, {
        id: `connector-${call.id}`.slice(0, 64), role: 'system', kind: outcome.ok ? 'connector' : 'connector-error', connectorId: call.connectorId, at: now(),
        text: outcome.activityId ? `${call.botName} is sending an email to ${toLine(call.args)}. You can undo it until it goes out.` : outcome.ok ? `${call.botName} used ${call.connectorName}: ${call.tool}.` : outcome.unknown ? `${call.botName}'s ${call.connectorName}: ${call.tool} ${UNKNOWN.charAt(0).toLowerCase()}${UNKNOWN.slice(1)}` : `${call.botName} could not use ${call.connectorName}: ${call.tool}. ${cleanText(body, 200)}`,
        ...(outcome.activityId ? {activityId: outcome.activityId, undoUntil: outcome.undoUntil} : {}),
      });
    }
    // The run has seen private data now, and keeps that guard after this result is consumed (bot-browser.js).
    live.readPrivate = true;
    // Which connectors supplied it: more reads of those carry nothing new; a read on any other asks (shared/connectors.js).
    live.readFrom = [...new Set([...(Array.isArray(live.readFrom) ? live.readFrom : []), ...results.map(({call}) => call.connectorId)])];
    live.connectorPage = page.length > MAX_PAGE_CHARS ? `${page.slice(0, MAX_PAGE_CHARS)}\n[cut]` : page;
    return true;
  });
}

/** A call that could not reach its server (down, 401, timed out) shows the connector as a problem in Settings; the next
 * call that answers makes it ready again. A tool that answered with its own error says nothing about the server. */
function markHealth(state, results, at) {
  for (const {call, outcome} of results) {
    const connector = (state.connectors || []).find(c => c.id === call.connectorId);
    if (!connector || connector.kind !== 'mcp' || outcome.unknown) continue;
    if (outcome.unreachable) Object.assign(connector, {status: 'error', statusMessage: cleanText(outcome.text, 300), checkedAt: at});
    else if (connector.status === 'error' && outcome.text !== undefined && !outcome.blocked) Object.assign(connector, {status: 'ready', statusMessage: '', checkedAt: at});
  }
}
