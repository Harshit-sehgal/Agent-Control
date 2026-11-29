// A test that asserts wall-clock timing fails on a loaded machine while a correct implementation passes. Three of them did,
// and were written off as "flaky" — they were not, and the suite now proves the class is gone.
//
// The rule: a deadline below a second is only allowed where the distinction it draws is itself sub-second *and* it is
// listed here with why. Anything else should be a hang detector (seconds) or an ordering assertion (a held release).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** The sub-second deadlines that are genuinely about sub-second behaviour, each with the reason it is safe. */
const ALLOWED = {
  'browser-live.test.js': 'a wake-up is immediate and a poll is LIVE_WAIT_MS (20 s); one second tells them apart',
};

test('no test asserts a sub-second deadline without saying why', () => {
  const tight = [];
  for (const file of fs.readdirSync(path.join(root, 'tests')).filter(f => f.endsWith('.test.js'))) {
    const lines = fs.readFileSync(path.join(root, 'tests', file), 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const m of line.matchAll(/(Date\.now\(\)\s*-[^;]*?<\s*)(\d+)/g)) if (Number(m[2]) < 1000) tight.push({file, line: i + 1, bound: Number(m[2])});
      for (const m of line.matchAll(/within\([^,]+,\s*(\d+)/g)) if (Number(m[1]) < 1000) tight.push({file, line: i + 1, bound: Number(m[1])});
    });
  }
  const unexplained = tight.filter(x => !ALLOWED[x.file]).map(x => `${x.file}:${x.line} asserts ${x.bound} ms`);
  assert.deepEqual(unexplained, [], 'a sub-second deadline fails a busy machine; use a hang detector or say why here');
  // And the allowance must name a real file, or it silently permits nothing.
  for (const file of Object.keys(ALLOWED)) assert.ok(fs.existsSync(path.join(root, 'tests', file)), `ALLOWED names ${file}, which is gone`);
});

test('the three that failed on a loaded machine are hang detectors now', () => {
  const read = file => fs.readFileSync(path.join(root, 'tests', file), 'utf8');
  // Each was a tight deadline; each is now generous, so only a real hang fails it.
  assert.match(read('cli-model.test.js'), /Date\.now\(\) - started < 30000/, 'the CLI hang detector is 30 s');
  assert.match(read('shared-browser-takeover.test.js'), /10\d\d\d, 'input waited on B'/, 'the ordering bound is 10 s');
  assert.match(read('shared-browser-takeover.test.js'), /const idleMs = \d{3,}/, 'the idle timer is hundreds of ms, not 60');
});
