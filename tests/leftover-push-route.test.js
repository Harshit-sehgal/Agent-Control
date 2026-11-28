// Handoff §6.2 #38: a `team-` chat key with an unusual character lost its push route, silently. The route check allowed only
// `[A-Za-z0-9/_-]`, so a server-made id with a dot in it was dropped, and the phone got a notice that opened nowhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import {signinRoute} from '../src/ask-cards.js';

/** The same rule `src/push.js` applies before it puts a `route` on a payload: not exported, so it is restated here and a
 * drift is caught by the assertion below on a real route the app makes. */
const ROUTE = /^#[A-Za-z0-9/_.~%-]{1,200}$/;

test('#38: a chat key with a dot, a colon or a space still makes a route the phone accepts', () => {
  // `:` is deliberately not in the route's set: no server-made id holds one, and allowing it lets a `scheme:` through.
  for (const key of ['team-th-1', 'team-th-1.2', 'team-a b', 'team-é', 'athlete-1']) {
    const route = signinRoute(key);
    assert.match(route, ROUTE, `${key} -> ${route}`);
    // And the chat it names is recoverable: the key is the route's last segment, encoded.
    const back = decodeURIComponent(route.slice(route.lastIndexOf('/') + 1));
    assert.equal(back, key, 'the route still names the same chat');
  }
  // A bot chat keeps its own shape.
  assert.equal(signinRoute('scout'), '#bot/scout');
  assert.match(signinRoute('scout'), ROUTE);
});

test('#38: a route can never be a script or an off-app address', () => {
  // A route is a fragment on this page: `#//evil.test/x` stays a same-document hash and never navigates, so it is not the
  // risk. A script or data scheme is, and neither passes the rule.
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'vbscript:x']) {
    assert.doesNotMatch(`#${bad}`, ROUTE, bad);
  }
  // The producer encodes anything odd, so a key that *is* such a string becomes a harmless route.
  assert.match(signinRoute('javascript:alert(1)'), ROUTE);
});
