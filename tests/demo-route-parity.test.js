// The Pages demo answers the same routes as the server (spec §13.2), or says "this needs the server". A route the UI calls
// that the demo silently 404s is a broken button in the published build, which no server-only test would catch.
//
// The check compares *shapes*: `/api/goals/${x}/outbox` and `/api/goals/:goal/outbox` and the demo's `/^\/api\/goals\/([\w-]+)\/outbox$/`
// are one shape. Only a call with no matching branch anywhere is a failure.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

/** A path as a shape: every `${…}`, every `:param` and every regex group becomes `*`. A regex source arrives with its
 * slashes escaped (`\\/api\\/...`), so they are unescaped first. */
const shape = value => String(value)
  .replace(/\\\//g, '/')
  .replace(/\$\{[^}]*\}/g, '*')
  .replace(/\/:[A-Za-z0-9_]+/g, '/*')
  .replace(/\(([a-z]+\|[a-z|]+)\)/g, '$1')
  .replace(/\/\(\[[^\]]*\][^)]*\)\?/g, '/*')
  .replace(/\/\(\[[^\]]*\][^)]*\)/g, '/*')
  .replace(/\/\[[^\]]*\]\+/g, '/*')
  .replace(/\?.*$/, '')
  .replace(/^\^/, '')
  .replace(/\$$/, '')
  .replace(/\/$/, '');

const UI = ['shared/ui-conversation.js', 'shared/ui-actions.js', 'shared/ui-profile.js', 'shared/ui-settings.js', 'shared/ui-connect.js', 'shared/ui-admin.js', 'shared/ui-goal.js', 'shared/app.js']
  .filter(f => fs.existsSync(path.join(root, f)));
const calls = new Set();
for (const file of UI) for (const m of read(file).matchAll(/api\(`(\/api\/[^`]+)`/g)) {
  const raw = m[1];
  // A ternary in the path (`${paused ? 'resume-all' : 'pause-all'}`) names two routes: add both.
  const ternary = /\$\{[^}]*\?\s*'([a-z-]+)'\s*:\s*'([a-z-]+)'[^}]*\}/.exec(raw);
  if (ternary) { calls.add(shape(raw.replace(ternary[0], ternary[1]))); calls.add(shape(raw.replace(ternary[0], ternary[2]))); }
  else calls.add(shape(raw.replace(/\?.*$/, '')));
}

const demo = read('shared/local-api.js');
/** Every path the demo answers, as a shape. `shape()` normalises `${…}`, `:param` and `([a-z0-9-]+)` to one segment, so a
 * regex source and a template literal compare equal. */
const served = new Set();
// A literal branch: `path === '/api/goals'`, `live === '/api/browser-accounts'`, or a `path.match` alternative list.
for (const m of demo.matchAll(/['"`](\/api\/[^'"`\s]*)['"`]/g)) served.add(shape(m[1]));
// A regex branch: `path.match(/^\/api\/asks\/([a-z0-9-]+)$/)` — read the source between the delimiters as raw text.
// A branch may be `path.match(/…/)` or `/…/.test(path)`: both carry the same source between their delimiters.
const REGEX_BRANCHES = [/path\.match\(\s*\/(\^[^\n]*?)\/[a-z]*\s*\)/g, /\/(\^\\\/api[^\n]*?)\/[a-z]*\.test\(/g];
for (const branch of REGEX_BRANCHES) for (const m of demo.matchAll(branch)) {
  // A `.test(path)` source arrives with its slashes escaped; `shape()` unescapes them either way.
  const source = m[1];
  const alt = /\(([a-z]+(?:\|[a-z]+)+)\)/.exec(source);
  if (alt) for (const word of alt[1].split('|')) served.add(shape(source.replace(alt[0], word)));
  else served.add(shape(source));
}

/** Is this call's shape covered by a served shape (same segments, each either literal or `*`)? */
function covered(call) {
  const want = call.split('/').filter(Boolean);
  for (const have of served) {
    const got = have.split('/').filter(Boolean);
    if (got.length !== want.length) continue;
    if (got.every((seg, i) => seg === want[i] || seg === '*' || want[i] === '*')) return true;
  }
  return false;
}

test('every route the UI calls is answered by the demo, or is one it refuses on purpose', () => {
  // The routes the demo does not serve are the ones that need a real server, and the demo's own fallback says so with a 404
  // and a sentence. Each is named here, so a *new* unserved route fails this test instead of hiding among them.
  const REFUSED_ON_PURPOSE = [
    '/api/agents/*', '/api/agents/local/mcp/*', '/api/ai/bots/*', '/api/ai/providers/*', '/api/ai/providers/*/models', '/api/ai/providers/*/test',
    '/api/browser-accounts/*', '/api/browser-live/*/input', '/api/browser-live/*/takeover',
    '/api/browser-requests/*/approve', '/api/browser-requests/*/deny',
    '/api/connectors/*', '/api/connectors/*/refresh', '/api/credentials/*', '/api/credentials/*/reveal',
    '/api/sessions/*', '/api/users/*',
  ];
  const missing = [...calls].filter(call => !covered(call) && !REFUSED_ON_PURPOSE.includes(call)).sort();
  assert.deepEqual(missing, [], `the demo has no branch for: ${missing.join(', ')}`);
  // Every route it does refuse is still a 404 with a sentence, never an empty answer.
  assert.match(demo, /Not available in the browser-local demo/);
});

test('the demo says "this needs the server" rather than answering nothing', () => {
  assert.match(demo, /Not available in the browser-local demo/);
  assert.match(demo, /status: 404/);
});
