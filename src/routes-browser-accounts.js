/** Browser accounts over HTTP (shared/browser-accounts.js): a named sign-in whose cookies live on one paired computer.
 * The owner alone lists, adds, renames, moves and deletes them: a record decides which cookies a bot acts with.
 * Records live in kv `browser_accounts`; the sign-in state is what the account's computer last reported
 * (src/agent.js `readAccountReports`). A jar's cookies never reach the server. */
import crypto from 'node:crypto';
import {addAccount, updateAccount, removeAccount} from '../shared/browser-accounts.js';
import {readAccountReports} from './agent.js';
import {fail} from './http.js';
import {isSigninAsk} from '../shared/asks.js';
import {releaseSignin} from './signin-wait.js';
import {carryOn} from './ask-runs.js';
import {reply} from './router.js';

/** An account as the owner's page reads it: the record, and what its computer last reported of it (signed out when
 * nothing has been, as after a restore). The one place that state is filled in. */
const publicAccount = (store, record) => {
  const report = readAccountReports(store, record.deviceId).find(r => r.id === record.id);
  return {...record, state: report?.state || 'signed-out', lost: report?.lost === true, checkedAt: report?.checkedAt ?? null};
};

/** The computer must be paired in this workspace and not revoked. A body with no `deviceId` is not asked. */
function assertPaired(c, body) {
  const id = body?.deviceId;
  if (id === undefined || typeof id !== 'string') return; // a wrong type is the shape check's refusal, in cleanAccount
  // An unpaired computer is a 400 here by long-standing contract (a PATCH naming one is a bad body, not a missing page), and
  // the existing route tests pin it. The sentence is what a client shows, and it says exactly what to do.
  if (!c.store.get('SELECT id FROM agents WHERE id=? AND workspace_id=? AND revoked_at IS NULL', id, c.actor.workspaceId)) fail('That computer is not paired. Choose one in Settings → Local agents.');
}

export function browserAccountRoutes(router) {
  router.add('GET', '/api/browser-accounts', 'owner', c => ({accounts: (c.store.readonly().browserAccounts || []).map(a => publicAccount(c.store, a))}));
  router.add('POST', '/api/browser-accounts', 'owner', async c => {
    const b = await c.body();
    assertPaired(c, b);
    return reply(201, publicAccount(c.store, await c.store.update(s => addAccount(s, b, {makeId: () => crypto.randomUUID()}))));
  });
  router.add('PATCH', '/api/browser-accounts/:id', 'owner', async c => {
    const b = await c.body();
    assertPaired(c, b);
    return publicAccount(c.store, await c.store.update(s => updateAccount(s, c.params.id, b)));
  });
  // A deleted account has no one left to sign in as it: its open card is closed like Not now, so its runs go on.
  router.add('DELETE', '/api/browser-accounts/:id', 'owner', async c => {
    // The account and its open sign-in card are removed in one store update, so a failure cannot leave a card pointing at an
    // account that is gone — or an account gone with a card still open on it (handoff §6.2 #45). `releaseSignin` is pure over
    // the state, so it runs inside the same write; a card that lapsed meanwhile is simply not pending any more.
    const out = await c.store.update(s => {
      const card = (s.asks || []).find(a => a.id === s.signinPending?.[c.params.id] && isSigninAsk(a) && a.status === 'pending') || null;
      const released = card ? releaseSignin(s, card.id, {signedIn: false, byBotId: null}) : null;
      removeAccount(s, c.params.id);
      return {ok: true, card: card?.id || null, runIds: released?.runIds || [], openIds: released?.openIds || []};
    });
    // Whatever waited on that card goes on, through the same release path an answer takes: each run is resumed and each
    // chat's page sent again, a failure is logged and the rest still go on. A failure does not undo the delete, which is
    // already committed, and a run whose resume write fails is retried by the ask sweep (`orphanedRuns`).
    await carryOn(c.store, out, {actor: c.actor.email});
    return {ok: true};
  });
}
