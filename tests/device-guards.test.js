// Two small device-side guards the handoff lists:
//  - `KEEPER` is not a reserved bot id, so a bot named with it would collide with the keeper tab;
//  - `signinPage`'s host fallback must not call a LAN or loopback host a real site's sign-in wall.
import test from 'node:test';
import assert from 'node:assert/strict';
import {runBrowserTask, KEEPER} from '../agent/shared-browser.mjs';
import {signinPage} from '../shared/bot-browser.js';

const task = (botId, url = 'https://docs.example.com/') => ({kind: 'browser.capture', payload: {botId, url}});
const fake = {run: async () => ({text: 'ok'})};

test('a task may not name the keeper\'s own id', async () => {
  assert.equal(KEEPER, '\u0000keeper');
  await assert.rejects(() => runBrowserTask(task(KEEPER), {shared: fake, allow: ['docs.example.com']}), /reserved/i);
  // An ordinary bot id is fine, and so is a missing one (the anonymous tab).
  assert.deepEqual(await runBrowserTask(task('scout'), {shared: fake, allow: ['docs.example.com']}), {text: 'ok'});
  assert.deepEqual(await runBrowserTask(task(undefined), {shared: fake, allow: ['docs.example.com']}), {text: 'ok'});
});

test('a LAN, loopback or single-label host is not a site a browser account may name', async () => {
  const {localHost} = await import('../shared/bot-browser.js');
  for (const host of ['localhost', '127.0.0.1', '10.0.0.5', '192.168.1.4', '172.16.0.9', '169.254.169.254', 'nas.local', 'jellyfin.internal', 'router', 'a.lan', '']) {
    assert.equal(localHost(host), true, host);
  }
  for (const host of ['crm.example.com', 'google.com', 'mail.studio.test', '8.8.8.8']) assert.equal(localHost(host), false, host);
  // A page read still reports its own host, which is what the device tests against a local server.
  assert.equal(signinPage({finalUrl: 'http://127.0.0.1/login', elements: [{tag: 'input', type: 'password'}]}), '127.0.0.1');
  // A real site still reports its wall, and the account's own settings form is still not the wall.
  assert.equal(signinPage({finalUrl: 'https://crm.example.com/login', elements: [{tag: 'input', type: 'password'}]}), 'crm.example.com');
  assert.equal(signinPage({finalUrl: 'https://crm.example.com/settings/password', elements: [{tag: 'input', type: 'password'}]}), null);
});
