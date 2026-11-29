// Every route the server registers is named by a test. The inventory over files proves each *file* is reached; this proves
// each *route* is. It found three nothing named: `/api/automation/resume-all`, `/api/limits` and
// `/api/sessions/revoke-all` — a security control with no test at all.
//
// The check is deliberately weak: a test that names the route's path (or its literal prefix, for a route with parameters)
// counts. That is the point — it catches a route nobody thought about, not whether the test is thorough, which the
// per-route tests themselves answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** Every route as `{method, path, file}`, read from the `router.add(...)` calls. */
function routes() {
  const out = [];
  for (const file of fs.readdirSync(path.join(root, 'src')).filter(f => f.startsWith('routes-') && f.endsWith('.js'))) {
    const text = fs.readFileSync(path.join(root, 'src', file), 'utf8');
    for (const m of text.matchAll(/router\.add\(\s*'(GET|POST|PATCH|DELETE|PUT)',\s*'([^']+)'/g)) out.push({method: m[1], path: m[2], file});
  }
  return out;
}

const tests = () => fs.readdirSync(path.join(root, 'tests'))
  .filter(f => /\.(test\.js|py)$/.test(f))
  .map(f => [f, fs.readFileSync(path.join(root, 'tests', f), 'utf8')]);

test('every route the server registers is named by at least one test', () => {
  const all = routes();
  assert.ok(all.length > 150, `expected the whole route table, saw ${all.length}`);
  const bodies = tests();
  const missing = [];
  for (const route of all) {
    // A route with a parameter is named by its literal prefix (`/api/goals/:goal/outbox` -> `/api/goals/`); a route
    // without one by its whole path.
    const needle = route.path.includes('/:') ? route.path.split('/:')[0] : route.path;
    const tail = route.path.replace(/\/:[^/]+/g, '').replace(/^\//, '');
    const named = bodies.some(([, text]) => text.includes(needle) || (tail && text.includes(tail)));
    if (!named) missing.push(`${route.method} ${route.path}  (${route.file})`);
  }
  assert.deepEqual(missing.sort(), [], 'a route nothing tests is a route nobody has thought about');
});

test('the route table is read from every routes file, so a new area is not skipped', () => {
  const files = fs.readdirSync(path.join(root, 'src')).filter(f => f.startsWith('routes-') && f.endsWith('.js'));
  const seen = new Set(routes().map(r => r.file));
  for (const file of files) {
    const text = fs.readFileSync(path.join(root, 'src', file), 'utf8');
    // A routes file with a `router.add` must have produced at least one route: a different quoting style would silently
    // hide a whole area from the check above.
    if (text.includes('router.add') && !seen.has(file)) assert.fail(`${file} registers routes in a form this check does not read`);
  }
});

test('every owner-facing route has a control in the app, and the rest are named as not-for-the-UI', () => {
  // The file inventory reached every route through a *test*; this asks the harder question: can the owner reach it? The
  // routes with no UI control are the agent protocol (a paired computer calls them), the OAuth redirects (the browser
  // navigates to them), and two the device or the transport sends. Each is named here, so a *new* route with no control
  // fails instead of hiding among them.
  const NOT_UI = new Set([
    'POST /api/agent/frames', 'POST /api/agent/heartbeat', 'POST /api/agent/live', 'POST /api/agent/pair',
    'POST /api/agent/tasks/:id/result',
    'GET /api/auth/google/start', 'GET /api/connectors/google/start', 'GET /api/connectors/mcp/start',
    'POST /api/connectors/google/setup', 'POST /api/events/:workspace/:trigger', 'POST /api/memory/consolidate',
    'POST /api/tasks/zone',
    // The kill switch is called through a template (`/api/automation/${paused ? ... }`), which a literal scan cannot read.
    'POST /api/automation/pause-all', 'POST /api/automation/resume-all',
    // `/api/me` is what the sign-in screen asks before there is a snapshot; once signed in, the same three fields arrive in
    // the snapshot (`extra.me`), so the app never needs it twice.
    'GET /api/me',
    // A task queued on a paired computer: the server's own modules queue these, never the UI (the route refuses anything
    // but a plain browser task, and its own comment says a connector call or a model run never comes through it).
    'POST /api/agents/:id/tasks',
    // A goal's records are on its page from the snapshot now, so the query route is for a report or a script, not a tap.
    'GET /api/goals/:goal/records/:collection', 'POST /api/goals/:goal/records/:collection',
  ]);
  const uiText = fs.readdirSync(path.join(root, 'shared'))
    .filter(f => /^ui-.*\.js$|^app\.js$/.test(f))
    .map(f => fs.readFileSync(path.join(root, 'shared', f), 'utf8')).join('\n');
  // Every path the UI names, however it names it: an `api(...)` call, a `fetch('/api/...')`, or a literal in a template.
  const called = [...uiText.matchAll(/[`'"](\/api\/[^`'"\s]*)/g)].map(m => m[1]);
  /** A route and a call as the same shape: every `${…}`, `:param` and template segment is `*`, and a path that stops at a
   * literal segment covers the routes beneath it (`/api/attachments/${id}` is one segment after the prefix). Comparing
   * whole shapes is what this check needs — a prefix match let `/api/goals/x/records` hide behind any `/api/goals/…`. */
  const shape = value => String(value)
    .replace(/\$\{[^}]*\}/g, '*')
    .replace(/\/:[A-Za-z0-9_]+/g, '/*')
    .replace(/\?.*$/, '')
    .replace(/\/$/, '');
  const calledShapes = called.map(shape);
  const missing = [];
  for (const route of routes()) {
    const key = `${route.method} ${route.path}`;
    if (NOT_UI.has(key)) continue;
    const want = shape(route.path).split('/').filter(Boolean);
    const hit = calledShapes.some(call => {
      const got = call.split('/').filter(Boolean);
      // The call must reach at least as deep as the route, and agree on every segment it names.
      if (got.length < want.length) return false;
      return want.every((seg, i) => seg === got[i] || seg === '*' || got[i] === '*');
    });
    if (!hit) missing.push(key);
  }
  assert.deepEqual(missing.sort(), [], 'a route the owner cannot reach is a feature with no door');
});
