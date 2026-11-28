// A sign-in card made inside QUIET_HOURS is pushed once, after the window ends. A card that was already pushed, or one
// made outside the window, is never pushed late. The sweep is the ask-expiry pass, which runs every hour.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as agent from '../src/agent.js';
import {answerSigninFlow, expirePendingAsks} from '../src/ask-runs.js';
import {notifySignin} from '../src/ask-cards.js';
import {createSigninAsk, openSigninAsk} from '../shared/asks.js';
import {BROWSER_ACCOUNTS_V1} from '../shared/device-features.js';
import {company, model} from './run-fixture.js';
import {quiet, at, captureNotify, testClock} from './signin-quiet-harness.js';

const A = '22222222-2222-4222-8222-222222222222';
const SITE = 'crm.example.com';

/** The fixture company with account A on its bots, and a paired computer that holds it. */
async function rig(t) {
  const {store, ids} = await company(t);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'signin-quiet-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  store.run("INSERT OR IGNORE INTO workspaces (id,name,created_at) VALUES ('default','Primary workspace',?)", new Date().toISOString());
  agent.attachVault(store, path.join(dir, 'state.json'));
  const {code} = agent.createPairing(store, 'default', {});
  const device = agent.redeemPairing(store, {code, name: 'Desk', permissions: ['browser.capture']});
  agent.recordAgentFeatures(store, device.agentId, [BROWSER_ACCOUNTS_V1]);
  await store.update(s => {
    s.browserAccounts = [{id: A, name: 'Sales', site: SITE, deviceId: device.agentId, storage: 'cookies'}];
    for (const id of Object.values(ids)) {
      const bot = s.groups.find(g => g.id === 'home').bots.find(b => b.id === id);
      if (bot) bot.settings = {...bot.settings, browserAccount: A};
    }
  });
  const {executor} = model({});
  const make = now => store.update(s => createSigninAsk(s, {botId: ids.scholar, chatKey: null, account: {id: A, name: 'Sales', site: SITE}, now: now.toISOString()}));
  return {store, ids, executor, make};
}

/** What a fresh card's maker does: try to push it once. The sender is told the moment, so a test drives it. */
const pushCard = (store, ask, now) => notifySignin(store, ask, 'Scholar', {now});

test('a card made in quiet hours is pushed once after the window ends, and never again', async t => {
  const rg = await rig(t);
  const clock = testClock(at(23, 30));
  const sent = captureNotify(rg.store, clock);
  const restore = quiet('22:00-07:00');
  t.after(restore);
  // 23:30: inside the window, so the push a new card makes is suppressed, not dropped by the sender.
  const ask = await rg.make(clock());
  assert.equal(pushCard(rg.store, ask, clock()), false, 'no push attempt is made inside quiet hours');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sent.length, 0, 'the card is not pushed at once');
  assert.equal(rg.store.read().asks.find(a => a.id === ask.id).latePushAt, undefined, 'nothing is stamped yet');

  // 06:00 the same night: still quiet, still nothing.
  let out = await expirePendingAsks(rg.store, {now: at(6, 0).toISOString(), executor: rg.executor});
  assert.equal(out.latePushed, 0);
  assert.equal(sent.length, 0, 'still quiet, so still no push');
  assert.equal(rg.store.read().asks.find(a => a.id === ask.id).latePushAt, undefined);

  // 07:01: the window is over, so the one late push goes out.
  clock.set(at(7, 1));
  out = await expirePendingAsks(rg.store, {now: clock.iso(), executor: rg.executor});
  assert.equal(out.latePushed, 1);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sent.length, 1, 'one late push');
  assert.equal(sent[0].kind, 'signin');
  assert.equal(sent[0].urgent, false);
  assert.equal(sent[0].title, `Sign in to ${SITE}`);
  const stamped = rg.store.read().asks.find(a => a.id === ask.id).latePushAt;
  assert.ok(stamped, 'the card is stamped so it never repeats');

  // 08:00 and 09:00: no second push, and the stamp does not move.
  out = await expirePendingAsks(rg.store, {now: at(8, 0).toISOString(), executor: rg.executor});
  assert.equal(out.latePushed, 0);
  await expirePendingAsks(rg.store, {now: at(9, 0).toISOString(), executor: rg.executor});
  assert.equal(sent.length, 1, 'never pushed twice');
  assert.equal(rg.store.read().asks.find(a => a.id === ask.id).latePushAt, stamped, 'the stamp does not move');
});

test('a card made outside quiet hours gets no late push, and neither does one already answered', async t => {
  const rg = await rig(t);
  const clock = testClock(at(12, 0));
  const sent = captureNotify(rg.store, clock);
  const restore = quiet('22:00-07:00');
  t.after(restore);
  // Made at noon: it is pushed at once, so it must not be pushed again the next morning.
  const day = await rg.make(clock());
  assert.equal(pushCard(rg.store, day, clock()), true, 'a card outside the window is pushed at once');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sent.length, 1, 'the card was pushed when it was made');
  clock.set(at(7, 1, 21));
  const out = await expirePendingAsks(rg.store, {now: clock.iso(), executor: rg.executor});
  assert.equal(out.latePushed, 0);
  assert.equal(sent.length, 1, 'no second push');
  assert.equal(rg.store.read().asks.find(a => a.id === day.id).latePushAt, undefined);

  // A card made in quiet hours and answered before the window ends is not pushed later either.
  const other = await rig(t);
  const clock2 = testClock(at(23, 30));
  const sent2 = captureNotify(other.store, clock2);
  const night = await other.make(clock2());
  assert.equal(pushCard(other.store, night, clock2()), false);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sent2.length, 0);
  await answerSigninFlow(other.store, night.id, {signedIn: false, executor: other.executor});
  clock2.set(at(7, 1));
  const out2 = await expirePendingAsks(other.store, {now: clock2.iso(), executor: other.executor});
  assert.equal(out2.latePushed, 0);
  assert.equal(sent2.length, 0, 'an answered card is never pushed');
  assert.equal(other.store.read().asks.find(a => a.id === night.id).latePushAt, undefined);
  assert.equal(openSigninAsk(other.store.read(), A), null);
});

test('no quiet hours at all means no late push, ever', async t => {
  const rg = await rig(t);
  const clock = testClock(at(23, 30));
  const sent = captureNotify(rg.store, clock);
  const restore = quiet(null);
  t.after(restore);
  const ask = await rg.make(clock());
  assert.equal(pushCard(rg.store, ask, clock()), true, 'pushed at once with no window');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sent.length, 1);
  clock.set(at(8, 0));
  const out = await expirePendingAsks(rg.store, {now: clock.iso(), executor: rg.executor});
  assert.equal(out.latePushed, 0);
  assert.equal(sent.length, 1);
  assert.equal(rg.store.read().asks.find(a => a.id === ask.id).latePushAt, undefined);
});
