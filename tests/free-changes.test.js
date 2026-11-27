// Spec §10.2's second step: a change that grants nothing new applies by itself, but only from the stand-up's own run, at
// most 5 a day, each with one-tap Undo. Everything else is a card, and a change the owner applied is never undone by itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import {freeChangeAllowed, FREE_LIMIT, freeCountToday, recordFreeChange, undoFreeChange, FREE_REFUSALS} from '../shared/free-changes.js';
import {sortChange} from '../shared/blueprints.js';

const NOW = Date.parse('2026-11-27T10:00:00.000Z');
const goal = () => ({id: 'g1', title: 'Leads', status: 'active', freeChanges: {}});

test('a free change applies by itself only from the stand-up\'s own run', () => {
  const g = goal();
  assert.equal(freeChangeAllowed({goal: g, sort: 'free', run: {standupGoal: 'g1', outsideInput: false, tainted: false, outsideRead: false, outsideMemory: false}}, {now: NOW}).ok, true);
  // The same change in the group chat is a card.
  const group = freeChangeAllowed({goal: g, sort: 'free', run: {standupGoal: null}}, {now: NOW});
  assert.equal(group.ok, false);
  assert.equal(group.reason, 'not-standup');
  assert.match(FREE_REFUSALS['not-standup'], /stand-up/);
  // A power or never change is a card whatever its run.
  assert.equal(freeChangeAllowed({goal: g, sort: 'power', run: {standupGoal: 'g1'}}, {now: NOW}).ok, false);
  assert.equal(freeChangeAllowed({goal: g, sort: 'never', run: {standupGoal: 'g1'}}, {now: NOW}).ok, false);
});

test('a marked run\'s free change is a card, even from the stand-up', () => {
  const g = goal();
  for (const mark of ['outsideInput', 'tainted', 'outsideRead', 'outsideMemory']) {
    const out = freeChangeAllowed({goal: g, sort: 'free', run: {standupGoal: 'g1', [mark]: true}}, {now: NOW});
    assert.equal(out.ok, false, mark);
    assert.equal(out.reason, 'marked');
    assert.match(FREE_REFUSALS.marked, /read outside|outside/);
  }
});

test('at most 5 free changes a day, and the sixth is a card', () => {
  const g = goal();
  assert.equal(FREE_LIMIT, 5);
  for (let i = 0; i < FREE_LIMIT; i++) {
    const out = freeChangeAllowed({goal: g, sort: 'free', run: {standupGoal: 'g1'}}, {now: NOW});
    assert.equal(out.ok, true, `change ${i + 1}`);
    recordFreeChange(g, {path: `roles.bot${i}.job`, before: {job: 'a'}, after: {job: 'b'}}, {now: NOW});
  }
  const sixth = freeChangeAllowed({goal: g, sort: 'free', run: {standupGoal: 'g1'}}, {now: NOW});
  assert.equal(sixth.ok, false);
  assert.equal(sixth.reason, 'limit');
  assert.match(FREE_REFUSALS.limit, /5/);
  // Tomorrow is a new count.
  assert.equal(freeChangeAllowed({goal: g, sort: 'free', run: {standupGoal: 'g1'}}, {now: NOW + 86400000}).ok, true);
});

test('a free change is logged with its reason, and Undo puts it back', () => {
  const g = goal();
  const entry = recordFreeChange(g, {path: 'roles.scout.job', before: {job: 'Finds leads.'}, after: {job: 'Finds qualified leads.'}, reason: 'Two rows had no company.'}, {now: NOW});
  assert.equal(entry.kind, 'free');
  assert.match(entry.reason, /Two rows/);
  assert.equal(freeCountToday(g, {now: NOW}), 1);
  // Undo returns the change to apply backwards, and marks it undone so it cannot be undone twice.
  const undo = undoFreeChange(g, entry.id);
  assert.equal(undo.ok, true);
  assert.deepEqual(undo.change, {path: 'roles.scout.job', before: {job: 'Finds qualified leads.'}, after: {job: 'Finds leads.'}});
  assert.equal(undoFreeChange(g, entry.id).ok, false, 'a change undoes once');
});

test('a change the owner applied is never undone by itself', () => {
  const g = goal();
  const entry = recordFreeChange(g, {path: 'roles.scout.job', before: {job: 'a'}, after: {job: 'b'}}, {now: NOW});
  // The owner then applies a change to the same field: its own record sits above the free one.
  g.appliedChanges = [{path: 'roles.scout.job', at: new Date(NOW + 1000).toISOString(), byOwner: true}];
  const out = undoFreeChange(g, entry.id);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'owner-later');
  assert.match(FREE_REFUSALS['owner-later'], /you applied|owner/i);
});

test('the sorting and the gate agree: only a free change can pass, and only from the stand-up', () => {
  const g = goal();
  assert.equal(sortChange({path: 'roles.scout.job'}), 'free');
  assert.equal(sortChange({path: 'playbooks.find.on'}), 'power');
  assert.equal(freeChangeAllowed({goal: g, sort: sortChange({path: 'roles.scout.job'}), run: {standupGoal: 'g1'}}, {now: NOW}).ok, true);
  assert.equal(freeChangeAllowed({goal: g, sort: sortChange({path: 'playbooks.find.on'}), run: {standupGoal: 'g1'}}, {now: NOW}).ok, false);
});
