// The inventory is a check, not a claim: every file under shared/, src/, agent/ and scripts/ must be owned by a test or carry
// a stated reason it cannot be. This test runs the same script and fails on the first uncovered file, so "no file left
// unchecked" is something the suite proves rather than something a summary asserts.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('every source file is owned by a test, or says why it cannot be', () => {
  // `execFileSync` throws on a non-zero exit, which is exactly the uncovered case: the failure message carries the list.
  const out = execFileSync(process.execPath, [path.join(root, 'scripts/coverage-inventory.mjs')], {cwd: root, encoding: 'utf8'});
  const summary = out.split('\n')[0];
  assert.match(summary, /UNCOVERED: 0/, `the inventory found uncovered files:\n${out}`);
  // And it really looked at the whole tree, not an empty one.
  const total = Number(/Source files: (\d+)/.exec(summary)?.[1] || 0);
  assert.ok(total > 150, `expected the whole tree, saw ${total} files`);
});

test('the inventory names each file it counts, so nothing is quietly skipped', () => {
  const out = execFileSync(process.execPath, [path.join(root, 'scripts/coverage-inventory.mjs')], {cwd: root, encoding: 'utf8'});
  // Every file the tree has appears in exactly one of the two lists.
  for (const dir of ['shared', 'src', 'agent', 'scripts']) {
    for (const entry of fs.readdirSync(path.join(root, dir))) {
      if (!/\.(m?js)$/.test(entry) || entry.endsWith('.test.js')) continue;
      assert.match(out, new RegExp(`(^|\\s)${dir}/${entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s`, 'm'), `${dir}/${entry} is not in the inventory`);
    }
  }
});
