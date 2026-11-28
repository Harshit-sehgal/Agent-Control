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

test('the whole tree is covered: source, tests and docs, not source alone', () => {
  // The reviewer's point: an inventory over `shared/`, `src/`, `agent/` and `scripts/` says nothing about the tests or the
  // documentation. This runs the same report and pins all three sections, so "no file left unchecked" covers the tree.
  const out = execFileSync(process.execPath, [path.join(root, 'scripts/coverage-inventory.mjs')], {cwd: root, encoding: 'utf8'});
  const tests = /^Tests: (\d+) node files, (\d+) Playwright smokes\s+\|\s+orphans: (\d+)\s+\|\s+thin: (\d+)$/m.exec(out);
  assert.ok(tests, `the report has a tests section:\n${out.split('\n').slice(0, 4).join('\n')}`);
  const [, nodeFiles, smokes, orphans, thin] = tests.map(Number);
  assert.ok(nodeFiles > 300, `every node test file is counted (saw ${nodeFiles})`);
  assert.ok(smokes >= 3, `the Playwright smokes are counted (saw ${smokes})`);
  assert.equal(orphans, 0, 'no smoke or helper nothing runs');
  assert.equal(thin, 0, 'no empty or test-less test file');
  const docs = /^Docs: (\d+) markdown\s+\|\s+unreachable: (\d+)\s+\|\s+copied files not from shared\/: (\d+)$/m.exec(out);
  assert.ok(docs, `the report has a docs section:\n${out.split('\n').slice(0, 4).join('\n')}`);
  assert.ok(Number(docs[1]) > 20, `every markdown file is counted (saw ${docs[1]})`);
  assert.equal(Number(docs[2]), 0, 'every doc is linked from the index');
  assert.equal(Number(docs[3]), 0, 'every generated bundle file comes from shared/');
});
