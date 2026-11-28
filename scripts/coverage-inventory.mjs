#!/usr/bin/env node
// A file-by-file inventory of the source tree: every file under shared/, src/, agent/ and scripts/ mapped to the tests that
// import or read it. A file with no owning test is listed as UNCOVERED so it cannot be missed by a claim; a file that cannot
// be unit-tested says why in REASONS below.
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
  'scripts/reset-password.mjs': 'Operator script: run by hand to reset the owner password',
  // The device process's own entry point.
  'agent/agent.mjs': 'Device entry point: reads argv and a config on disk; the work it drives is tested through agent/*.mjs',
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

// The exit code is the check: a CI run or a person can tell at a glance.
process.exitCode = uncovered.length ? 1 : 0;
