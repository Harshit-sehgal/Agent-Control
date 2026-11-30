// Spec §8.2, §8.3: the item status chain, approval that covers the exact payload, the pacer that chains a batch
// `max(now, lastScheduledAt) + random(window)`, lanes with a cap and quiet hours, and the restart/restore rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ITEM_STATUSES, OPEN_STATUSES, PACED_STATUSES, ITEM_ANSWERS, MAX_BATCH, DEFAULT_GAP, DEFAULT_CAP, MAX_CAP, MIN_GAP_MS,
  UNDO_WINDOW_MS, laneSettings, laneKeys, nextSlot, sentToday, laneHold, LANE_HOLD_WORDS, laneLine, batchOf, batchCard,
  answerItem, ITEM_REFUSALS, STATUS_WORDS, itemLine, draftItem, failedLine, settleOnStart, settleRestored,
} from '../shared/outbox.js';

const MIN = 60000;
const now = Date.parse('2026-11-27T10:00:00.000Z');
const goal = {
  id: 'g1',
  lanes: {
    'mail-sales': {account: 'sales@studio.test', channel: 'email', gap: {minMs: 5 * MIN, maxMs: 15 * MIN}, cap: 10, startAfter: 'approval'},
    'x-studio': {account: '@studio', channel: 'x', gap: {minMs: 2 * MIN, maxMs: 4 * MIN}, cap: 3, startAfter: 'now'},
  },
};
const item = (over = {}) => ({id: 'ob1', goalId: 'g1', lane: 'mail-sales', status: 'approved', createdAt: '2026-11-27T10:00:00.000Z', ...over});

test('the status chain is the spec\'s, and the open set is what a card may act on', () => {
  assert.deepEqual(ITEM_STATUSES, ['draft', 'approved', 'scheduled', 'sending', 'sent', 'failed', 'unknown', 'cancelled']);
  assert.deepEqual(OPEN_STATUSES, ['draft', 'approved', 'scheduled']);
  assert.deepEqual(PACED_STATUSES, ['approved', 'scheduled']);
  assert.deepEqual(ITEM_ANSWERS, ['approve', 'edit', 'drop']);
});

test('a lane reads its gap, cap, quiet hours and startAfter, in bounds, from a map or a list', () => {
  const lane = laneSettings(goal, 'mail-sales');
  assert.deepEqual(lane.gap, {minMs: 5 * MIN, maxMs: 15 * MIN});
  assert.equal(lane.cap, 10);
  assert.equal(lane.startAfter, 'approval');
  assert.equal(lane.account, 'sales@studio.test');
  assert.equal(lane.channel, 'email');
  assert.equal(lane.paused, false);
  // A lane with nothing set gets the defaults, 5 to 15 minutes and 10 a day.
  const bare = laneSettings({lanes: {plain: {}}}, 'plain');
  assert.deepEqual(bare.gap, DEFAULT_GAP);
  assert.equal(bare.cap, DEFAULT_CAP);
  assert.equal(bare.startAfter, 'approval');
  // A gap below the floor is raised, and a max below its min is raised to the min.
  const tight = laneSettings({lanes: {t: {gap: {minMs: 0, maxMs: 0}, cap: 9999}}}, 't');
  assert.equal(tight.gap.minMs, MIN_GAP_MS);
  assert.equal(tight.gap.maxMs, MIN_GAP_MS);
  assert.equal(tight.cap, MAX_CAP, 'a cap can never pass 200');
  assert.deepEqual(laneKeys({lanes: [{key: 'a'}, {name: 'b'}]}), ['a', 'b']);
  assert.deepEqual(laneKeys({}), []);
});

test('the pacer chains each item from the last scheduled one, with a gap drawn on its own', () => {
  const lane = laneSettings(goal, 'mail-sales');
  // First item: from now, a gap drawn in [5, 15] minutes.
  const first = nextSlot(lane, {now, lastScheduledAt: null, random: () => 0});
  assert.equal(first.gapMs, 5 * MIN);
  assert.equal(first.fireAt, now + 5 * MIN);
  // Second: from the first's slot, not from now, so five approved at once are chained.
  const second = nextSlot(lane, {now, lastScheduledAt: first.fireAt, random: () => 1});
  assert.equal(second.gapMs, 15 * MIN);
  assert.equal(second.fireAt, first.fireAt + 15 * MIN);
  // A slot already in the past never moves backwards.
  const late = nextSlot(lane, {now, lastScheduledAt: now - 60 * MIN, random: () => 0});
  assert.equal(late.fireAt, now + 5 * MIN);
  // A batch of five is always 5 to 15 minutes apart, each gap its own draw.
  let at = null, draws = 0;
  const slots = [];
  for (const r of [0.1, 0.9, 0.5, 0.2, 0.75]) {
    const slot = nextSlot(lane, {now, lastScheduledAt: at, random: () => { draws++; return r; }});
    slots.push(slot.fireAt); at = slot.fireAt;
  }
  assert.equal(draws, 5, 'one draw per item');
  for (let i = 1; i < slots.length; i++) {
    const gap = slots[i] - slots[i - 1];
    assert.ok(gap >= 5 * MIN && gap <= 15 * MIN, `gap ${gap} is inside the window`);
  }
});

test('the daily cap counts what is scheduled or sent in the last 24 hours', () => {
  const items = [
    item({id: 'a', status: 'scheduled', scheduledAt: '2026-11-27T09:00:00.000Z'}),
    item({id: 'b', status: 'sent', sentAt: '2026-11-27T08:00:00.000Z'}),
    item({id: 'c', status: 'sending', scheduledAt: '2026-11-27T09:30:00.000Z'}),
    item({id: 'd', status: 'draft'}),
    item({id: 'e', status: 'cancelled', scheduledAt: '2026-11-27T09:00:00.000Z'}),
    item({id: 'f', status: 'sent', sentAt: '2026-11-25T09:00:00.000Z'}),
    item({id: 'g', lane: 'x-studio', status: 'sent', sentAt: '2026-11-27T09:00:00.000Z'}),
  ];
  assert.equal(sentToday(items, 'mail-sales', {now}), 3, 'scheduled, sent and sending today; not a draft, a drop, yesterday or another lane');
  const lane = laneSettings(goal, 'mail-sales');
  assert.equal(laneHold(lane, items, {now}), null);
  assert.equal(laneHold(lane, items, {now, inQuiet: true}), 'quiet');
  const full = items.concat(Array.from({length: 7}, (_, i) => item({id: `x${i}`, status: 'scheduled', scheduledAt: '2026-11-27T09:00:00.000Z'})));
  assert.equal(laneHold(lane, full, {now}), 'cap');
  assert.equal(laneHold({...lane, paused: true}, [], {now}), 'paused', 'paused comes first');
  assert.match(laneLine(lane, item(), 'cap'), /^This lane has sent all it may today, so nothing went out\./);
  assert.match(laneLine(lane, item(), 'cap'), /sales@studio\.test/);
  assert.match(laneLine(lane, item(), 'quiet'), /quiet hours/);
  assert.match(laneLine(lane, item(), 'paused'), /^This lane is paused/);
  assert.deepEqual(Object.keys(LANE_HOLD_WORDS).sort(), ['cap', 'paused', 'quiet']);
});

test('a batch card lists the open items in order, names the lane and offers each answer plus approve all', () => {
  // Made in this order, a minute apart, so the card shows them in the order they were made whatever their ids are.
  const items = [
    item({id: 'c', status: 'draft', createdAt: '2026-11-27T09:57:00.000Z'}),
    item({id: 'a', status: 'approved', createdAt: '2026-11-27T09:58:00.000Z'}),
    item({id: 'b', status: 'sent', createdAt: '2026-11-27T09:59:00.000Z'}),
    item({id: 'd', status: 'unknown', createdAt: '2026-11-27T09:59:30.000Z'}),
  ];
  const chosen = batchOf(items);
  assert.deepEqual(chosen.map(i => i.id), ['c'], 'drafts only: an approved item had its answer, and sent and unknown are not a batch the owner approves');
  items.push(item({id: 'e', status: 'draft', createdAt: '2026-11-27T09:59:45.000Z', action: {connector: {id: 'google', tool: 'gmail.send', args: {to: ['ada@x.test'], subject: 'Hello'}}}}));
  const card = batchCard(goal, items);
  assert.equal(card.kind, 'outbox-batch');
  assert.equal(card.lane, 'mail-sales');
  assert.equal(card.title, '2 drafts for sales@studio.test');
  assert.deepEqual(card.answers, ['approve', 'edit', 'drop']);
  assert.equal(card.approveAll, true);
  assert.deepEqual(card.items.map(i => i.id), ['c', 'e']);
  // Each item names its account and what it does, not only its title (which the drafter wrote).
  assert.equal(card.items[1].account, 'sales@studio.test');
  assert.match(card.items[1].does, /gmail\.send through google \(to: ada@x\.test; subject: Hello\)/);
  assert.equal(batchCard(goal, []), null);
  assert.equal(MAX_BATCH, 20);
  // A mix of lanes is named by each lane's account.
  const mixed = batchCard(goal, [item({id: 'e', lane: 'x-studio', status: 'draft'}), item({id: 'f', status: 'draft'})]);
  assert.equal(mixed.lane, null);
  assert.match(mixed.title, /@studio/);
  assert.match(mixed.title, /sales@studio\.test/);
});

test('an answer on one item: approve schedules, edit sends it back to draft, drop cancels', () => {
  assert.deepEqual(answerItem(item({status: 'draft'}), 'approve', {now}), {status: 'approved', approvedAt: '2026-11-27T10:00:00.000Z'});
  // Approving again changes nothing: an approved item stays approved and a scheduled one keeps its slot.
  assert.deepEqual(answerItem(item(), 'approve', {now}), {status: 'approved'});
  assert.deepEqual(answerItem(item({status: 'scheduled'}), 'approve', {now}), {status: 'scheduled'});
  assert.deepEqual(answerItem(item(), 'edit', {now}), {status: 'draft', editedAt: '2026-11-27T10:00:00.000Z'});
  assert.deepEqual(answerItem(item(), 'drop', {now}), {status: 'cancelled', cancelledAt: '2026-11-27T10:00:00.000Z'});
  assert.equal(answerItem(item({status: 'sent'}), 'approve').refusal, ITEM_REFUSALS.sent);
  assert.equal(answerItem(item({status: 'unknown'}), 'approve').refusal, ITEM_REFUSALS.unknown);
  assert.equal(answerItem(item({status: 'sending'}), 'drop').refusal, ITEM_REFUSALS.sending);
  assert.equal(answerItem(item({status: 'cancelled'}), 'edit').refusal, ITEM_REFUSALS.cancelled);
  assert.equal(answerItem(item(), 'shrug').refusal, ITEM_REFUSALS.notopen);
  assert.match(ITEM_REFUSALS.unknown, /may have gone out/);
});

test('an item reads in plain words, naming its lane and never claiming a send', () => {
  assert.equal(STATUS_WORDS.unknown, 'May have gone out');
  assert.equal(itemLine(item({title: 'Intro to Acme', status: 'scheduled'}), goal), 'Intro to Acme (sales@studio.test): Scheduled');
  assert.match(itemLine(item({status: 'failed', title: ''}), goal), /an action|An action/i);
  const line = failedLine({title: 'Intro to Acme'}, 'the app said no');
  assert.equal(line, 'Intro to Acme was not sent: the app said no');
  assert.doesNotMatch(line, /sent to|delivered/);
});

test('a new draft has the spec\'s shape and starts as a draft', () => {
  const draft = draftItem({goalId: 'g1', lane: 'mail-sales', account: 'sales@studio.test', action: {connector: {id: 'google', tool: 'gmail.send', args: {}}}, title: 'Intro', now, makeId: () => 'ob9'});
  assert.equal(draft.id, 'ob9');
  assert.equal(draft.status, 'draft');
  assert.equal(draft.fireAt, null);
  assert.equal(draft.scheduledAt, null);
  assert.equal(draft.sentAt, null);
  assert.equal(draft.createdAt, '2026-11-27T10:00:00.000Z');
  assert.equal(draft.updatedAt, draft.createdAt);
  assert.deepEqual(draft.action, {connector: {id: 'google', tool: 'gmail.send', args: {}}});
});

test('a restart settles a sending item as unknown and never resends it; a restore sends scheduled back to approved', () => {
  const items = [item({id: 'a', status: 'sending'}), item({id: 'b', status: 'sent'}), item({id: 'c', status: 'draft'})];
  const settled = settleOnStart(items, {now});
  assert.deepEqual(settled.map(i => i.id), ['a']);
  assert.equal(items[0].status, 'unknown');
  assert.match(items[0].unknownReason, /stopped while/);
  assert.equal(items[1].status, 'sent', 'a finished send is left alone');
  assert.equal(items[2].status, 'draft');

  const restored = [
    item({id: 'x', status: 'sending', timerId: 't1'}),
    item({id: 'y', status: 'scheduled', fireAt: '2026-11-27T11:00:00.000Z', timerId: 't2'}),
    item({id: 'z', status: 'draft'}),
    item({id: 'w', status: 'approved'}),
  ];
  const changed = settleRestored(restored).map(i => i.id);
  assert.deepEqual(changed.sort(), ['x', 'y']);
  assert.equal(restored[0].status, 'unknown');
  assert.equal(restored[1].status, 'approved');
  assert.equal(restored[1].fireAt, null, 'no timer survives the restore');
  assert.equal(restored[1].timerId, null);
  assert.equal(restored[2].status, 'draft', 'a draft stays a draft');
  assert.equal(restored[3].status, 'approved');
});

test('the undo window is the 30 seconds the held send uses today', () => {
  assert.equal(UNDO_WINDOW_MS, 30000);
});
