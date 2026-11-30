// Spec §13.1: a goal's batch card and its timer lines appear in the group chat, in time order, and only there. The goal
// page renders its six sections. Both are pure views over the snapshot, so they are tested here rather than in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import {feed, goalEntries} from '../shared/ui-feed.js';
import {goalView, outboxRows, timerRows} from '../shared/ui-goal.js';

const NOW = Date.parse('2026-11-27T10:00:00.000Z');
const at = ms => new Date(ms).toISOString();

function state() {
  return {
    groups: [{id: 'home', name: 'Home', description: '', bots: [{id: 'atlas', name: 'Atlas', instructions: 'x', settings: {lead: true}}]}, {id: 'plain', name: 'Plain', description: '', bots: []}],
    goals: [{id: 'g1', groupId: 'home', title: 'Leads', status: 'active', ceilings: {}, metrics: [{name: 'leads', target: 50, unit: 'rows'}], lanes: {mail: {account: 'sales@studio.test', channel: 'email', gap: {minMs: 300000, maxMs: 900000}, cap: 10}}}],
    outboxItems: [
      {id: 'ob1', goalId: 'g1', lane: 'mail', title: 'Intro to Acme', status: 'draft', createdAt: at(NOW - 60000)},
      {id: 'ob2', goalId: 'g1', lane: 'mail', title: 'Intro to Globex', status: 'draft', createdAt: at(NOW - 55000)},
    ],
    tasks: [{id: 't1', kind: 'timer', status: 'queued', runAt: at(NOW + 60000), createdAt: at(NOW - 30000), payload: {goalId: 'g1', timer: {at: NOW + 300000, label: 'Send 2 of 5', then: {outbox: 'ob2'}}}}],
    chats: {'team-home': [{id: 'm1', role: 'user', text: 'Find leads', at: at(NOW - 120000)}, {id: 'm2', role: 'bot', from: 'Atlas', text: 'On it.', at: at(NOW - 100000)}], 'team-plain': []},
    groupRuns: [],
    asks: [],
    me: {role: 'owner'},
  };
}

test('the group chat gets one batch card and a line per timer; a group with no goal gets neither', () => {
  const s = state();
  const entries = goalEntries(s, 'team-home', NOW);
  assert.deepEqual(entries.map(e => e.kind), ['outbox', 'timer', 'standup']);
  assert.deepEqual(entries[2].standup, {on: false}, 'the stand-up line is there to turn it on, with no schedule waiting');
  assert.equal(entries[0].title, '2 drafts for sales@studio.test', 'the card names the account the lane sends as');
  assert.deepEqual(entries[0].items.map(i => [i.account, i.lane]), [['sales@studio.test', 'mail'], ['sales@studio.test', 'mail']]);
  assert.equal(entries[1].timer.account, 'sales@studio.test', 'a timer line names the account it acts in');
  assert.deepEqual(entries[0].items.map(i => i.id), ['ob1', 'ob2']);
  assert.equal(entries[1].timer.countdown, 'in 5 minutes');
  assert.deepEqual(goalEntries(s, 'team-plain', NOW), []);
  assert.deepEqual(goalEntries(s, 'atlas', NOW), [], 'a bot chat is not the goal\'s group chat');
});

test('the card sits in time order among the chat, not appended after it', () => {
  const s = state();
  const lines = feed({items: (s.chats['team-home'] || []).map(m => ({kind: 'message', message: m})), state: s, key: 'team-home', now: NOW});
  const kinds = lines.map(l => l.kind);
  assert.ok(kinds.includes('outbox'), 'the card is in the feed');
  assert.ok(kinds.includes('timer'), 'so is the timer line');
  // Both goal entries were made after the bot's reply, so they come after it and before nothing else.
  assert.ok(kinds.indexOf('outbox') > kinds.indexOf('bot'), 'the card comes after the messages that predate it');
});

test('the goal page shows all six sections and each ceiling row', async () => {
  const {goalPage} = await import('../shared/ui-profile.js');
  // `goalPage` reads the live store, so drive it the way the app does.
  const {store} = await import('../shared/ui-store.js');
  store.state = state();
  store.route = {goal: 'g1'};
  const html = goalPage({goal: 'g1'});
  for (const heading of ['Brief', 'Metrics', 'The team', 'Ceilings', 'Outbox', 'Timers', 'Records']) {
    assert.match(html, new RegExp(`>${heading}<`), `${heading} has a section`);
  }
  assert.match(html, /Intro to Acme/);
  assert.match(html, /Send 2 of 5/);
  assert.match(html, /data-ceiling="sendWithoutAsking"/);
  assert.match(html, /sales@studio\.test/, 'a lane names its account');
  // A goal that is gone says so rather than rendering an empty page.
  assert.match(goalPage({goal: 'nope'}), /no longer here/);
});

test('an approved or scheduled item has Send now on the goal page, and only the owner sees any goal control', async () => {
  const {goalPage} = await import('../shared/ui-profile.js');
  const {store} = await import('../shared/ui-store.js');
  const s = state();
  s.outboxItems[1] = {...s.outboxItems[1], status: 'scheduled', fireAt: at(NOW + 300000)};
  s.goals[0].groupId = 'plain';
  store.state = s;
  store.route = {goal: 'g1'};
  const owner = goalPage({goal: 'g1'});
  assert.match(owner, /data-action="outbox-send" data-id="ob2"/, 'the scheduled item can be sent now');
  assert.doesNotMatch(owner, /data-action="outbox-send" data-id="ob1"/, 'a draft is never sent before it is approved');
  assert.match(owner, /data-action="open-thread" data-id="plain"/, 'the goal page links to its own chat');
  s.me = {role: 'member'};
  const member = goalPage({goal: 'g1'});
  for (const action of ['outbox-send', 'outbox-approve', 'outbox-drop', 'ceiling-change', 'ceiling-toggle', 'goal-status', 'goal-lead', 'timer-now', 'timer-cancel', 'lane-toggle', 'goal-standup', 'blueprint-restore']) {
    assert.doesNotMatch(member, new RegExp(`data-action="${action}"`), `${action} is the owner's`);
  }
  assert.match(member, /goal-note-form/, 'a member may still add a notebook line');
  assert.match(member, /Intro to Globex/, 'a member still reads the page');
});

test('the goal page offers each outbox row only the answers its flags allow, and the stand-up\'s own controls', async () => {
  const {goalPage} = await import('../shared/ui-profile.js');
  const {store} = await import('../shared/ui-store.js');
  const s = state();
  s.outboxItems = [
    {id: 'd1', goalId: 'g1', lane: 'mail', title: 'A draft', status: 'draft', createdAt: at(NOW - 60000)},
    {id: 'a1', goalId: 'g1', lane: 'mail', title: 'Approved', status: 'approved', createdAt: at(NOW - 50000)},
    {id: 's1', goalId: 'g1', lane: 'mail', title: 'Scheduled', status: 'scheduled', fireAt: at(NOW + 600000), createdAt: at(NOW - 40000)},
    {id: 'x1', goalId: 'g1', lane: 'mail', title: 'Sent', status: 'sent', createdAt: at(NOW - 30000)},
  ];
  store.state = s;
  store.route = {goal: 'g1'};
  const html = goalPage({goal: 'g1'});
  const row = id => html.match(new RegExp(`<li class="gl-row[^"]*" data-item="${id}">[\\s\\S]*?</li>`))[0];
  const acts = id => [...row(id).matchAll(/data-action="(outbox-[a-z]+)"/g)].map(m => m[1]).sort();
  assert.deepEqual(acts('d1'), ['outbox-approve', 'outbox-drop', 'outbox-edit'], 'a draft can be approved, edited or dropped');
  assert.deepEqual(acts('a1'), ['outbox-drop', 'outbox-send'], 'an approved item is never approved or edited again');
  assert.deepEqual(acts('s1'), ['outbox-drop', 'outbox-send']);
  assert.deepEqual(acts('x1'), [], 'a sent item has no answers');
  // No stand-up schedule waits: the page offers Turn on.
  assert.match(html, /data-action="goal-standup-move" data-goal="g1">Turn on</);
  s.tasks.push({id: 'su', kind: 'bot', status: 'queued', runAt: at(NOW + 3600000), payload: {standupGoal: 'g1', at: '09:00', tz: 'UTC'}});
  const on = goalPage({goal: 'g1'});
  assert.match(on, /Stand-up daily at 09:00 UTC/);
  assert.match(on, /data-action="goal-standup-move" data-goal="g1">Move or turn off</);
  s.me = {role: 'member'};
  const member = goalPage({goal: 'g1'});
  assert.doesNotMatch(member, /data-action="(goal-standup-move|outbox-edit)"/, 'the stand-up and Edit are the owner\'s');
});

test('a proposed change the owner declined leaves the log, like an answered ask', async () => {
  const {feed} = await import('../shared/ui-feed.js');
  const goal = {id: 'g1', groupId: 'home', title: 'Leads', status: 'active', blueprint: {goal: {}, roles: [], playbooks: [], lanes: [], collections: []}};
  const line = {id: 'm9', role: 'system', kind: 'blueprint', at: NOW, text: 'Lead proposed 1 change to the team.', card: {kind: 'blueprint-diff', goalId: 'g1', title: '1 change to the team', items: []}};
  const s = {groups: [{id: 'home', name: 'Home', bots: []}], goals: [goal], chats: {'team-home': [line]}, groupRuns: []};
  const items = (s.chats['team-home'] || []).map(m => ({kind: 'message', message: m}));
  // While it waits, the card is shown.
  assert.equal(feed({items, state: s, key: 'team-home', now: NOW}).some(e => e.kind === 'blueprint'), true);
  // Declining it on this device takes it out — and only that id, so another proposal still shows.
  const declined = new Set(['m9']);
  assert.equal(feed({items, state: s, key: 'team-home', now: NOW, declined}).some(e => e.kind === 'blueprint'), false);
  const other = {id: 'm10', role: 'system', kind: 'blueprint', at: NOW, text: 'Another change.', card: {kind: 'blueprint-diff', goalId: 'g1'}};
  const two = [...items, {kind: 'message', message: other}];
  assert.equal(feed({items: two, state: s, key: 'team-home', now: NOW, declined}).filter(e => e.kind === 'blueprint').length, 1);
});
