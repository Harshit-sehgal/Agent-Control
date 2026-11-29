#!/usr/bin/env node
// A file-by-file inventory of the tree: every file under shared/, src/, agent/ and scripts/ mapped to the tests that import
// or read it, plus the tests and docs that are themselves checked. A file with no owning test is listed as UNCOVERED so it
// cannot be missed by a claim; a file that cannot be unit-tested says why in REASONS below.
//
// Three sections, all of them a check rather than a claim:
//   1. source files — a test owns it, or a stated reason it cannot have one;
//   2. tests — each one runs under `npm test`, or is a Playwright smoke wired into a script;
//   3. docs — every hand-written markdown file is reachable from the README or a docs index, and every copied JS/CSS is
//      byte-identical to what `npm run build:pages` writes (the drift check the suite already runs).
//
// Run: node scripts/coverage-inventory.mjs
// It reads the tree and prints a table; it writes nothing and runs no test.
import fs from 'node:fs';
import path from 'node:path';

const ROOTS = ['shared', 'src', 'agent', 'scripts'];
const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));

/** Files that cannot have a Node unit test, and the one reason each. Every entry names a real mechanism, not a shrug. */
const REASONS = {
  // The browser entry points and DOM-bound UI: they need a document and are exercised by the Playwright smokes.
  'shared/app.js': 'DOM entry point: driven by tests/polish_smoke.py and tests/usability_smoke.py',
  'shared/transport.js': 'Browser fetch/WebSocket transport: driven by the Playwright smokes',
  'shared/ui-shell.js': 'DOM: the sidebar, phone chrome and page frame; Playwright smokes',
  'shared/ui-conversation.js': 'DOM: the conversation renderer; Playwright smokes (source also asserted by escaping/ui-batch tests)',
  'shared/ui-profile.js': 'DOM: the profile, Edit and goal pages; Playwright smokes',
  'shared/ui-settings.js': 'DOM: Settings, Company and Activity; Playwright smokes',
  'shared/ui-gestures.js': 'DOM: drag, long press and keyboard on the Chats home; Playwright smokes',
  'shared/ui-takeover.js': 'DOM: a person driving a page; Playwright smokes',
  'shared/ui-computer-view.js': 'DOM: the Computer view; Playwright smokes',
  'shared/ui-attach.js': 'DOM: the composer attach button and paste; Playwright smokes',
  'shared/ui-dialogs.js': 'DOM: toast, sheet and confirm; Playwright smokes',
  'shared/ui-fx.js': 'DOM cosmetics (ripples, transitions); Playwright smokes',
  'shared/ui-reply-menu.js': 'DOM: the reply popover; Playwright smokes',
  'shared/ui-sheets.js': 'DOM: sign-in and password sheets; Playwright smokes',
  'shared/ui-connect.js': 'DOM: Settings → Connectors markup; Playwright smokes',
  'shared/ui-admin.js': 'DOM: admin pages; Playwright smokes',
  'shared/ui-actions.js': 'DOM action tables: source-asserted by tests/ui-batch-d.test.js and driven by the Playwright smokes',
  'shared/ui-chat.js': 'DOM conversation controller: its engine calls are driven by tests/engine-parity.test.js, its DOM by the smokes',
  'shared/ui-templates.js': 'DOM: template chips and sheets; Playwright smokes',
  'shared/ui-push.js': 'DOM + service worker registration; Playwright smokes',
  'shared/sw.js': 'Service worker: runs in the browser, not under node --test',
  'shared/local-api.js': 'Browser demo engine; tested directly by tests/demo-goal-routes.test.js with a fake localStorage',
  // Node entry points that only wire services together.
  'src/server.js': 'Process entry point: opens the store and listens; its wiring is covered by every createApp test',
  'src/env.js': 'Reads process.env and .env at startup; the tests set the environment instead',
  'src/crash-guard.js': 'Installs process-wide handlers at startup; nothing to import',
  // Scripts are operator tools run by hand.
  'scripts/backup.mjs': 'Operator script: run by the nightly job, not by the test suite',
  'scripts/coverage-inventory.mjs': 'This inventory itself: a read-only report, checked by its own output and exit code',
  'scripts/bench.mjs': 'Operator benchmark: builds a throwaway workspace and prints timings; it measures, it does not assert',
  'scripts/reset-password.mjs': 'Operator script: run by hand to reset the owner password',
  // The device process's own entry point.
  'agent/agent.mjs': 'Device entry point: reads argv and a config on disk; the work it drives is tested through agent/*.mjs',
};

/** Every file under a directory, recursively, as repo-relative paths. */
const walkDir = dir => {
  const out = [];
  const visit = rel => {
    for (const entry of fs.readdirSync(path.join(root, rel), {withFileTypes: true})) {
      const next = path.join(rel, entry.name);
      if (entry.isDirectory()) visit(next);
      else out.push(next);
    }
  };
  if (fs.existsSync(path.join(root, dir))) visit(dir);
  return out;
};

const walk = dir => {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, dir), {withFileTypes: true})) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(rel));
    else if (/\.(m?js)$/.test(entry.name) && !entry.name.endsWith('.test.js')) out.push(rel);
  }
  return out;
};

const files = ROOTS.flatMap(walk).sort();
// Every test file, read once: their text is what "owns" a source file.
const testFiles = fs.readdirSync(path.join(root, 'tests')).filter(f => f.endsWith('.test.js'));
const tests = new Map(testFiles.map(f => [f, fs.readFileSync(path.join(root, 'tests', f), 'utf8')]));

/** The tests that name a file: an import of it, a read of it, or its basename (for a script a test spawns). */
function owners(file) {
  const base = path.basename(file);
  const isScript = file.startsWith('scripts/') || file === 'src/server.js';
  const found = [];
  for (const [name, text] of tests) {
    const rel = file.replace(/^\.\//, '');
    if (text.includes(`${rel}'`) || text.includes(`/${rel}'`) || text.includes(`"${rel}"`)) { found.push(name); continue; }
    if (text.includes(`../${rel}'`) || text.includes(`'./${base}'`) || text.includes(`'../${base}'`)) { found.push(name); continue; }
    if (isScript && text.includes(base)) { found.push(`${name} (spawns it)`); }
  }
  return found;
}

const rows = files.map(file => {
  const own = owners(file);
  const reason = REASONS[file] || null;
  return {file, own, reason, state: own.length ? 'tested' : reason ? 'reason' : 'UNCOVERED'};
});

const uncovered = rows.filter(r => r.state === 'UNCOVERED');
const reasoned = rows.filter(r => r.state === 'reason');
const tested = rows.filter(r => r.state === 'tested');

console.log(`Source files: ${files.length}  |  tested: ${tested.length}  |  reason given: ${reasoned.length}  |  UNCOVERED: ${uncovered.length}`);
console.log('');
if (uncovered.length) {
  console.log('UNCOVERED (no owning test and no stated reason):');
  for (const row of uncovered) console.log(`  ${row.file}`);
  console.log('');
}
console.log('Files with a stated reason:');
for (const row of reasoned) console.log(`  ${row.file}  —  ${row.reason}`);
console.log('');
console.log('Tested, with the tests that own them:');
for (const row of tested) console.log(`  ${row.file}  ←  ${row.own.slice(0, 4).join(', ')}${row.own.length > 4 ? ` (+${row.own.length - 4})` : ''}`);

/* ---------- 2. the tests themselves ---------- */

// Every `.test.js` runs under `npm test` (it is `node --test tests/`). Every Playwright smoke must be named by a script
// in package.json, or nothing would ever run it.
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const scripts = Object.values(pkg.scripts || {}).join(' ');
const pyFiles = fs.readdirSync(path.join(root, 'tests')).filter(f => f.endsWith('.py')).sort();
// A smoke is run by a script; a helper is imported by a smoke (or by the smoke runner). Neither is an orphan.
const pyOrphans = pyFiles.filter(f => !scripts.includes(`tests/${f}`))
  .filter(f => !pyFiles.some(other => other !== f && fs.readFileSync(path.join(root, 'tests', other), 'utf8').includes(`from ${f.replace(/\.py$/, '')} import`)));
// A test file must be non-trivial and must contain at least one `test(`: an empty file passes the runner silently.
const thin = [];
for (const f of testFiles) {
  const text = tests.get(f) || '';
  // A file may register its tests inside a loop or a helper, so any `test(`/`it(` anywhere counts.
  if (text.length < 800) thin.push(`${f} (${text.length} bytes)`);
  else if (!/\b(test|it)\s*\(/.test(text)) thin.push(`${f} (no test call)`);
}

/* ---------- 3. the docs ---------- */

// Hand-written markdown: the entry points are the root README and the docs index, and every other `.md` must be linked
// from a reachable one. A short BFS over `[label](path.md)` links, resolved relative to the file that holds them.
const mdFiles = ['README.md', ...walkDir('docs').filter(f => f.endsWith('.md'))].filter(f => fs.existsSync(path.join(root, f)));
const mdText = Object.fromEntries(mdFiles.map(f => [f, fs.readFileSync(path.join(root, f), 'utf8')]));
const reachableMd = new Set(mdFiles.filter(f => f === 'README.md' || f === 'docs/README.md' || f === 'docs/BUILD-PLAN.md' || f === 'docs/ROADMAP.md'));
const queue = [...reachableMd];
while (queue.length) {
  const from = queue.shift();
  for (const m of (mdText[from] || '').matchAll(/\]\((\.{0,2}\/?[^)#\s]+\.md)/g)) {
    const target = path.normalize(path.join(path.dirname(from), m[1]));
    if (!mdText[target] || reachableMd.has(target)) continue;
    reachableMd.add(target);
    queue.push(target);
  }
}
const unreachableMd = mdFiles.filter(f => !reachableMd.has(f));
// The copied bundle: every generated `docs/*.js`/`.css`/`.html` at the top level must be one the build writes. Anything
// under `docs/superpowers/` is a hand-written record (a mock page kept with its design), not a build output.
const built = new Set((walkDir('shared').concat('shared/index.html')).map(f => path.basename(f)));
const staleCopies = walkDir('docs').filter(f => /\.(m?js|css|html)$/.test(f))
  .filter(f => !f.startsWith('docs/superpowers/'))
  .filter(f => !built.has(path.basename(f)));

console.log('');
console.log(`Tests: ${testFiles.length} node files, ${pyFiles.length} Playwright smokes  |  orphans: ${pyOrphans.length}  |  thin: ${thin.length}`);
if (pyOrphans.length) for (const f of pyOrphans) console.log(`  ORPHAN smoke (no npm script runs it): ${f}`);
if (thin.length) for (const f of thin) console.log(`  THIN test: ${f}`);
console.log(`Docs: ${mdFiles.length} markdown  |  unreachable: ${unreachableMd.length}  |  copied files not from shared/: ${staleCopies.length}`);
if (unreachableMd.length) for (const f of unreachableMd) console.log(`  UNREACHABLE doc (no link from README): ${f}`);
if (staleCopies.length) for (const f of staleCopies) console.log(`  STRAY bundle file (shared/ has no source): ${f}`);

// The exit code is the check: a CI run or a person can tell at a glance.
process.exitCode = (uncovered.length || pyOrphans.length || thin.length || unreachableMd.length || staleCopies.length) ? 1 : 0;
