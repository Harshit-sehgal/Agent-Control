// Spec §8.1 lists four things a timer may release. Two of them work (an outbox item, a playbook); waking a role and running
// a device task are not built, so a timer naming either is refused where it is made, with one clear sentence, rather than
// firing and silently doing nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import {enqueueTask} from '../shared/tasks.js';
import {validateBlueprint} from '../shared/blueprints.js';

const state = () => ({tasks: [], events: [], activity: [], groups: [], goals: []});
const timer = then => ({kind: 'timer', payload: {goalId: 'g1', timer: {at: Date.now() + 60000, label: 'Later', then}}});

test('a timer that would wake a role or run a device task is refused when it is made', () => {
  for (const then of [{wake: 'scout'}, {device: 'browser.capture'}, {outbox: 'i1', wake: 'scout'}]) {
    assert.throws(() => enqueueTask(state(), timer(then)), /outbox item or start a playbook/, JSON.stringify(then));
  }
  assert.doesNotThrow(() => enqueueTask(state(), timer({outbox: 'i1'})));
  assert.doesNotThrow(() => enqueueTask(state(), timer({playbook: 'find'})));
});

test('Check refuses a playbook timer step that names anything but an outbox item or a playbook', () => {
  const bp = then => ({roles: [{key: 'scout', job: 'Finds.'}], playbooks: [{key: 'find', on: {daily: '09:00'}, steps: [{timer: {after: '2h', then}}]}], lanes: [], collections: []});
  const refused = validateBlueprint(bp({wake: 'scout'}));
  assert.equal(refused.ok, false);
  assert.match(refused.problems.join(' '), /find.*wake/);
  assert.equal(validateBlueprint(bp({device: 'x'})).ok, false);
  assert.equal(validateBlueprint(bp({playbook: 'find'})).ok, true);
});
