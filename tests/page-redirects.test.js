// Spec §7.3: redirects are followed up to 5 hops, and each hop is checked against the allowlist and the private-address
// guard. A redirect never reaches a private address or a host off the allowlist, and a chain longer than 5 is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import {followRedirect, MAX_REDIRECTS, RedirectRefused} from '../agent/page-fetch.mjs';

/** A fake fetcher: `routes` maps a URL to `{status, location}` or a body, and every request is recorded. */
function fetcher(routes) {
  const seen = [];
  const get = async url => {
    seen.push(url);
    const hit = routes[url];
    if (!hit) return {status: 404, headers: {}, body: 'not found'};
    return {status: hit.status ?? 200, headers: hit.location ? {location: hit.location} : {}, body: hit.body ?? ''};
  };
  return {get, seen};
}
const allow = host => ['good.test', 'cdn.good.test'].includes(host);
const publicAddress = async url => ({address: '203.0.113.10', host: new URL(url).hostname});

test('a redirect is followed, and the final address is reported', async () => {
  const {get, seen} = fetcher({
    'https://good.test/a': {status: 302, location: '/b'},
    'https://good.test/b': {status: 200, body: 'the page'},
  });
  const out = await followRedirect(get, 'https://good.test/a', {allow, resolve: publicAddress});
  assert.equal(out.finalUrl, 'https://good.test/b');
  assert.equal(out.res.status, 200);
  assert.deepEqual(seen, ['https://good.test/a', 'https://good.test/b']);
});

test('a redirect to a host off the allowlist is refused at that hop', async () => {
  const {get, seen} = fetcher({
    'https://good.test/a': {status: 302, location: 'https://evil.test/steal'},
  });
  const error = await followRedirect(get, 'https://good.test/a', {allow, resolve: publicAddress}).then(() => null, e => e);
  assert.ok(error instanceof RedirectRefused, 'it is a refusal, not a page');
  assert.match(error.message, /evil\.test/);
  assert.match(error.message, /not in AGENT_BROWSER_ALLOWLIST|allowlist/i);
  assert.deepEqual(seen, ['https://good.test/a'], 'the refused hop is never requested');
});

test('a redirect to a private address is refused at that hop, even on an allowed host', async () => {
  const {get, seen} = fetcher({
    'https://good.test/a': {status: 302, location: 'https://good.test/metadata'},
  });
  // The resolver answers with a link-local address for the second hop, as a DNS rebind would.
  const resolve = async url => ({address: url.endsWith('/metadata') ? '169.254.169.254' : '203.0.113.10', host: new URL(url).hostname});
  const error = await followRedirect(get, 'https://good.test/a', {allow, resolve}).then(() => null, e => e);
  assert.ok(error instanceof RedirectRefused);
  assert.match(error.message, /private|link-local|169\.254/);
  assert.deepEqual(seen, ['https://good.test/a'], 'the private hop is never requested');
});

test('a chain longer than five hops is refused, and exactly five is followed', async () => {
  assert.equal(MAX_REDIRECTS, 5);
  const routes = {};
  for (let i = 0; i < 5; i++) routes[`https://good.test/${i}`] = {status: 302, location: `/${i + 1}`};
  routes['https://good.test/5'] = {status: 200, body: 'done'};
  const five = await followRedirect(fetcher(routes).get, 'https://good.test/0', {allow, resolve: publicAddress});
  assert.equal(five.finalUrl, 'https://good.test/5');
  // A sixth hop is refused.
  routes['https://good.test/5'] = {status: 302, location: '/6'};
  const error = await followRedirect(fetcher(routes).get, 'https://good.test/0', {allow, resolve: publicAddress}).then(() => null, e => e);
  assert.ok(error instanceof RedirectRefused);
  assert.match(error.message, /more than 5|5 redirects/i);
});

test('a redirect with no Location, or to a non-http address, is refused', async () => {
  for (const location of [undefined, 'mailto:x@good.test', 'file:///etc/passwd']) {
    const {get} = fetcher({'https://good.test/a': {status: 302, location}});
    const error = await followRedirect(get, 'https://good.test/a', {allow, resolve: publicAddress}).then(() => null, e => e);
    assert.ok(error instanceof RedirectRefused, String(location));
  }
});
