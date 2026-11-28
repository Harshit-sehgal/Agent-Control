// Spec §8.2, §11.4: a browser item runs a trusted skill. The device reads the skill's `check` on the opened page
// before any step (a page that no longer fits is a broken skill: nothing acts), runs the steps when it fits, and
// reads the same sentence after them as the going-out evidence. Steps that name a control by words and the check
// belong to a skill run only: `runBrowserTask` refuses them on any other task, so an old or hand-made payload
// cannot slip past the numbered-index path a model uses.
import test from 'node:test';
import assert from 'node:assert/strict';
import {startBrowserSession} from '../agent/browser.mjs';
import {createSharedBrowser, runBrowserTask} from '../agent/shared-browser.mjs';
import {fakeCdp} from './fake-cdp.js';

const A = '0a1b2c3d-0000-4000-8000-00000000000a';
const URL_ = 'https://shop.example/order';
const allow = ['shop.example'];
const task = payload => ({kind: 'browser.action', payload});
const memJars = () => ({load: () => null, save() {}, wipe() {}, ids: () => [], retain: () => []});

function rig(t, text) {
  const pages = {[URL_]: () => ({title: 'Order', text, elements: [{index: 1, tag: 'button', text: 'Confirm'}], read: 'total 12.00'})};
  const sb = createSharedBrowser({allow, settleMs: 0, jars: memJars(), start: async () => {
    const fake = fakeCdp({pages});
    return startBrowserSession({connection: fake.connection});
  }});
  t.after(() => sb.close());
  return {sb};
}

test('a skill run whose check fits the page runs its steps and reports the proof', async t => {
  const {sb} = rig(t, 'Order AB-12 now. The page shows AB-12 for you.');
  const r = await sb.run('scout', {url: URL_, account: null, check: 'the page shows AB-12', steps: [
    {op: 'click', by: 'Confirm order'}, {op: 'find', by: 'total', save: 'paid'},
  ]});
  assert.equal(r.checkMismatch, undefined, 'the page fit, so the skill ran');
  assert.equal(r.check.before, true);
  assert.equal(r.check.after, true, 'the same sentence is read after the steps: that is the evidence');
  assert.deepEqual(r.saved, {paid: 'total 12.00'}, 'a find step keeps its text under the name the skill gave');
});

test('a skill run whose check does not fit the page acts on nothing', async t => {
  const {sb} = rig(t, 'This page no longer shows the order.');
  const r = await sb.run('scout', {url: URL_, account: null, check: 'the page shows AB-12', steps: [
    {op: 'click', by: 'Confirm order'}, {op: 'type', by: 'a field', text: 'x'},
  ]});
  assert.equal(r.checkMismatch, true);
  assert.deepEqual(r.check, {before: false, after: false});
  assert.deepEqual(r.actions, [], 'no step ran on a page the skill did not fit');
});

test('a skill run reads its after-proof from the same fold as the before-proof', async t => {
  // The device computes `after` with the very `fits()` used for `before`; the settle matrix (before:true / after:false
  // => unknown) is covered with a crafted result in tests/outbox-send.test.js, since a static fake page reads the same
  // text twice. Here: a matching check that survives the steps reports after:true.
  const {sb} = rig(t, 'Order page: the page shows AB-12 before and after you confirm.');
  const r = await sb.run('scout', {url: URL_, account: null, check: 'shows AB-12', steps: [{op: 'click', by: 'Confirm order'}]});
  assert.equal(r.check.before, true);
  assert.equal(r.check.after, true, 'the sentence is read again after the last step');
});

test('a check and the words-based steps run only in a skill: an ordinary task is refused', async t => {
  const {sb} = rig(t, 'page');
  const env = {AGENT_BROWSER: '1'};
  const run = payload => runBrowserTask(task(payload), {shared: sb, allow, agentId: 'pc1', env});
  // A check with no skill mark, and by/find/save steps with no skill mark, are refused before the browser opens.
  await assert.rejects(run({botId: 'scout', url: URL_, steps: [{op: 'click', index: 1}], check: 'x'}), /check runs only in a saved skill/);
  await assert.rejects(run({botId: 'scout', url: URL_, steps: [{op: 'click', by: 'Confirm'}]}), /name a control by words run only in a saved skill/);
  await assert.rejects(run({botId: 'scout', url: URL_, steps: [{op: 'find', by: 'total', save: 'x'}]}), /name a control by words run only in a saved skill/);
  // With the skill mark, the same task goes through.
  const ok = await run({botId: 'scout', url: URL_, skill: true, steps: [{op: 'click', by: 'Confirm'}]});
  assert.equal(ok.url, URL_, 'the skill run reaches the browser');
});
