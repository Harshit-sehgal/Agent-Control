// Handoff §6.2, the two Phase 3 leftovers that are one bug in two places:
//  - a visible password field on the account's OWN site reads as the wall, so a signed-in bot that opens a change-password
//    form is treated as signed out (it fails safe today, but two holds later the run loses its page);
//  - an account whose site is the parent of the identity provider reads signed in after a clicked wall, contradicting
//    `docs/AGENT-PROTOCOL.md` ("the account's state is left as it was").
import test from 'node:test';
import assert from 'node:assert/strict';
import {accountWall, onSite, stepsAct} from '../shared/browser-accounts.js';
import {signinPage, isSigninHost, hostOf} from '../shared/bot-browser.js';

const page = (finalUrl, elements = []) => ({finalUrl, elements});

test('a password field on the site\'s own signed-in page is not the wall: only a sign-in path or an IdP landing is', () => {
  const site = 'crm.example.com';
  // A change-password form: a password field, but the page is not a sign-in path.
  const changePassword = page('https://crm.example.com/settings/password', [{tag: 'input', type: 'password'}]);
  assert.equal(signinPage(changePassword), null, 'a password field alone is not a sign-in page');
  assert.equal(accountWall(site, 'https://crm.example.com/settings', changePassword), false, 'a real account page stays signed in');
  // A genuine sign-in path still is the wall.
  assert.equal(accountWall(site, 'https://crm.example.com/r/1', page('https://crm.example.com/login')), true);
  assert.equal(accountWall(site, 'https://crm.example.com/', page('https://crm.example.com/signin/step-2', [{tag: 'input', type: 'password'}])), true);
  // A two-step login's second page has no path word, only a password field; the *address asked for* is the sign-in path,
  // so the wall is still found.
  assert.equal(accountWall(site, 'https://crm.example.com/login', page('https://crm.example.com/u/next', [{tag: 'input', type: 'password'}])), true);
  // And an IdP landing from the site's own page is the wall.
  assert.equal(accountWall(site, 'https://crm.example.com/', page('https://accounts.google.com/v3/signin/identifier')), true);
  // A page on another site is never this account's wall.
  assert.equal(accountWall(site, 'https://other.example.org/', page('https://other.example.org/login')), false);
  assert.equal(accountWall(site, 'https://crm.example.com/', page('https://crm.example.com/home')), false);
});

test('an IdP the account\'s site is the parent of: a clicked landing says nothing, so the state is left as it was', () => {
  // A signed-out account typed as `google.com` runs a step that lands on `accounts.google.com`.
  const site = 'google.com';
  const landing = page('https://accounts.google.com/v3/signin/identifier');
  assert.equal(onSite('accounts.google.com', site), true, 'the IdP host is on the site');
  assert.equal(accountWall(site, 'https://google.com/', landing, {clicked: true}), false, 'the click is the bot\'s own step');
  // The device must not then read it as signed in just because the IdP host is on the site. This is the branch
  // `noteResult` in agent/shared-browser.mjs takes, and `tests/shared-browser-accounts.test.js` drives it there.
  assert.equal(clickedIdpSaysNothing(site, landing), true);
  // A plain read that the site sends to its IdP is still the wall.
  assert.equal(accountWall(site, 'https://google.com/', landing, {clicked: false}), true);
  // Two separate sites that merely share a suffix are not the same site.
  assert.equal(onSite('notgoogle.com', 'google.com'), false);
  assert.equal(onSite('google.com.evil.test', 'google.com'), false);
});

test('stepsAct still says whether a task clicked or typed', () => {
  assert.equal(stepsAct([{op: 'click', index: 1}]), true);
  assert.equal(stepsAct([{op: 'type', index: 1, text: 'x'}]), true);
  assert.equal(stepsAct([{op: 'navigate', url: 'https://x.test'}]), false);
  assert.equal(stepsAct([]), false);
  assert.equal(stepsAct(undefined), false);
});

/** The rule `noteResult` takes: when a click or a type led to an identity provider, the page says nothing about the
 * account, even if the IdP host is on the account's own site. */
const clickedIdpSaysNothing = (site, result) => isSigninHost(hostOf(result?.finalUrl || result?.url)) && onSite(hostOf(result?.finalUrl || result?.url), site);
