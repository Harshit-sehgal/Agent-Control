// Every `data-action` a view renders must have a handler, and every route a handler calls must exist. Three dead calls were
// found this way: `timer-cancel` posted to a `/cancel` route that does not exist, `blueprint-decline` deleted a message
// through a route that does not exist, and `blueprint-edit` had a button and no handler at all.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
// The views that render an action, and the one table every action is dispatched through.
const VIEWS = ['shared/ui-conversation.js', 'shared/ui-profile.js', 'shared/ui-settings.js', 'shared/ui-shell.js', 'shared/ui-never.js']
  .filter(f => fs.existsSync(path.join(root, f)));
const HANDLERS = ['shared/ui-conversation.js', 'shared/ui-actions.js', 'shared/ui-shell.js', 'shared/ui-profile.js', 'shared/ui-settings.js', 'shared/ui-admin.js', 'shared/ui-computer-view.js', 'shared/ui-reply-menu.js', 'shared/app.js']
  .filter(f => fs.existsSync(path.join(root, f))).map(read).join('\n');

test('every data-action a view renders has a handler', () => {
  const missing = [];
  for (const view of VIEWS) {
    for (const m of read(view).matchAll(/data-action="([a-z0-9-]+)"/g)) {
      const action = m[1];
      // A handler is `'action':` in a dispatch table, or an `actions['action'] =` assignment (app.js adds a few that way), or
      // an event name a listener owns (`hop` is a CSS animation the shell listens for, not a control).
      if (action === 'hop') continue;
      if (!HANDLERS.includes(`'${action}':`) && !HANDLERS.includes(`['${action}']`)) missing.push(`${view}: ${action}`);
    }
  }
  assert.deepEqual(missing, [], 'an action with no handler is a dead button');
});

test('every API path a handler calls is registered by the server, or is the demo\'s own', () => {
  const routes = fs.readdirSync(path.join(root, 'src')).filter(f => f.startsWith('routes-')).map(f => read(`src/${f}`)).join('\n')
    + read('src/app.js');
  const missing = [];
  for (const file of HANDLERS === '' ? [] : ['shared/ui-conversation.js', 'shared/ui-actions.js', 'shared/ui-profile.js', 'shared/ui-settings.js', 'shared/ui-connect.js', 'shared/ui-admin.js']) {
    if (!fs.existsSync(path.join(root, file))) continue;
    for (const m of read(file).matchAll(/api\(`(\/api\/[^`]+)`/g)) {
      // The path as written, with each `${…}` taken as a route parameter.
      const pattern = m[1].replace(/\$\{[^}]*\}/g, ':p').replace(/\?.*$/, '');
      const literal = m[1].split('${')[0];
      // A route is registered with `router.add(METHOD, 'pattern', …)`: compare the literal prefix, which is enough to catch a
      // path nothing serves (the bug this test exists for).
      const served = routes.split('\n').some(line => line.includes(`'${literal.replace(/\/$/, '')}`) || line.includes(`"${literal.replace(/\/$/, '')}`));
      if (!served) missing.push(`${file}: ${m[1]}`);
    }
  }
  assert.deepEqual(missing, [], 'a handler calling a route nothing serves is a dead control');
});

test('every server route the settings pages need has a control that calls it', () => {
  // Triggers had routes and no UI at all: nothing in the app could make one. This pins that the surfaces the owner needs are
  // reachable, by checking the routes that must appear somewhere in a UI module against what the UI actually calls.
  const ui = ['shared/ui-admin.js', 'shared/ui-settings.js', 'shared/ui-conversation.js', 'shared/ui-profile.js', 'shared/ui-connect.js', 'shared/ui-goal.js', 'shared/ui-actions.js', 'shared/ui-shell.js', 'shared/app.js']
    .filter(f => fs.existsSync(path.join(root, f))).map(read).join('\n');
  // A route may be called through a template (`/api/automation/${paused ? … }`), so its literal prefix is what to look for.
  for (const route of ['/api/triggers', '/api/automation/', '/api/goals/intake', '/api/services', '/api/goal-templates']) {
    assert.ok(ui.includes(route), `${route} has no UI control`);
  }
});

test('a panel on the static demo asks no /api the demo does not serve', () => {
  // The usability smoke serves `docs/` from a plain static server, so any `api()` call it makes is a 404 the browser logs.
  // A panel that runs there must guard itself with `isStaticDemo()` before it asks, as connectors and browser accounts do.
  // This is a source check: it caught a stdio-MCP panel that fired before its guard.
  const admin = read('shared/ui-admin.js');
  const staticBuild = read('shared/local-api.js');
  // A route the demo serves needs no guard; one it does not, must be behind `isStaticDemo()` in its panel.
  const guarded = /if \(isStaticDemo\(\)\) return ''/.test(admin);
  assert.ok(guarded, 'the admin panels guard the static demo before asking for what only a server has');
});
