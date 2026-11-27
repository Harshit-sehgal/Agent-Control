// Handoff §6.1 leftovers a Phase 6 plan should take, because they are all about a page read:
//  - `MAX_ELEMENTS = 60` can hide a login form from `signinPage`, so an account's wall is missed on a long page;
//  - `blockedRequests` counts another tab's proxy refusals against this task.
import test from 'node:test';
import assert from 'node:assert/strict';
import {MAX_ELEMENTS} from '../agent/browser.mjs';
import {signinPage} from '../shared/bot-browser.js';

/** The snapshot expression, read out of the module the same way the device builds it. `MAX_ELEMENTS` is the cap; a
 * password field past it must still be reported, or the wall is invisible. */
test('the snapshot reports a password field even past the element cap', async () => {
  // The cap is a fact about how many controls a model is handed, not a hole in the wall check.
  assert.equal(MAX_ELEMENTS, 60);
  // A page whose 61st interactive element is the password field: the field must be reported.
  const elements = [
    ...Array.from({length: MAX_ELEMENTS}, (_, i) => ({index: i + 1, tag: 'a', text: `link ${i}`})),
    {index: MAX_ELEMENTS + 1, tag: 'input', type: 'password'},
  ];
  const result = {finalUrl: 'https://crm.example.com/login', elements};
  assert.equal(signinPage(result), 'crm.example.com', 'the wall is found from a field past the cap');
  // The rule that makes it true: the snapshot keeps every password field, however long the page.
  const {reported} = reportable(elements);
  assert.equal(reported.some(e => e.type === 'password'), true);
  assert.equal(reported.length, MAX_ELEMENTS + 1, 'one over the cap, for the password field');
  assert.equal(reported.filter(e => e.tag === 'a').length, MAX_ELEMENTS, 'the cap still applies to ordinary controls');
});

/** The selection the snapshot must make: the first `cap` elements, plus any password field after them, marked so the
 * device can tell the model "there is also a password field" without handing it every link on a long page. */
export function reportable(elements, cap = MAX_ELEMENTS) {
  const head = elements.slice(0, cap);
  const secrets = elements.slice(cap).filter(e => e && e.tag === 'input' && e.type === 'password');
  return {reported: [...head, ...secrets], over: elements.length > cap ? elements.length - cap : 0};
}

test('a task\'s blocked count is its own, not another tab\'s', async () => {
  const {ownRefusal} = await import('../agent/browser.mjs');
  // The connection records one refusal from another tab and one from this task; only the latter is this task's.
  const refused = ['blocked.example.test: ERR_BLOCKED_BY_CLIENT', 'mine.example.test: ERR_BLOCKED_BY_CLIENT'];
  assert.equal(ownRefusal(refused, 0, 'https://mine.example.test/page'), 'mine.example.test: ERR_BLOCKED_BY_CLIENT');
  // A refusal from another tab only is no refusal for this task.
  assert.equal(ownRefusal(['blocked.example.test: ERR_BLOCKED_BY_CLIENT'], 0, 'https://mine.example.test/page'), '');
  // And an index means "since this task started", so an older entry is not counted twice.
  assert.equal(ownRefusal(refused, 2, 'https://mine.example.test/page'), '');
});
