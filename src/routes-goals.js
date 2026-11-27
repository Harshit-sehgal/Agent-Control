/** Goals over HTTP: the goal record, its records and notes, and its ceilings. The rules live in `shared/goals.js` and
 * `shared/records-rules.js`; a route only reads the request and applies one transition.
 *
 * Owner-only: a goal's ceilings decide what its bots may spend and send, so creating one, raising a ceiling, moving a
 * bot and deleting a goal's data are the owner's taps. Reading records is a member's, because a bot works from them.
 */
import crypto from 'node:crypto';
import {fail} from './http.js';
import {logActivity} from '../shared/activity-log.js';
import {
  makeGoal, MAX_GOALS, MAX_VERSIONS, ceilingsOf, ceilingChanges, refuseCeiling, refuseMove, goalOfGroup, goalOfBot,
  MOVE_REFUSALS, standupKey, budgetLeft, CEILING_BACKSTOP_WORDS,
} from '../shared/goals.js';
import {addRecord, upsertRecord, queryRecords, goalRecords, notesOf, addNote, deleteGoalData, recordCount, recordsStats, recordsGroups} from './records.js';
import {collectionShape} from '../shared/records-rules.js';
import {addItem, itemsOf, itemOf, answerItem, rescheduleBatch, sendOne, laneRefusal} from './outbox.js';
import {runStandup} from './standup.js';
import {batchCard, laneSettings, laneKeys} from '../shared/outbox.js';
import {cleanText} from '../shared/core.js';

const goalOf = (c, id) => {
  const goal = (c.store.read().goals || []).find(g => g.id === id);
  if (!goal) fail('Goal not found.', 404);
  return goal;
};
const groupOf = (c, id) => {
  const group = (c.store.read().groups || []).find(g => g.id === id);
  if (!group) fail('Group not found.', 404);
  return group;
};

/** A goal as the UI reads it: its own record, its bots' ids, and the newest counts — never its records or notes, which
 * the goal page asks for by collection (spec §9.4: the snapshot carries only counts and the newest few). */
const publicGoal = (c, goal) => {
  const group = (c.store.read().groups || []).find(g => g.id === goal.groupId);
  // The outbox table arrives in its own migration (v17); until then a goal has none, and the count reads zero.
  let items = [];
  try { items = c.store.all('SELECT status FROM outbox_items WHERE goal_id=?', goal.id) || []; } catch { items = []; }
  return {
    ...goal,
    ceilings: ceilingsOf(goal),
    bots: (group?.bots || []).map(b => ({id: b.id, name: b.name})),
    standupKey: standupKey(goal.id),
    counts: {
      records: recordCount(c.store, goal.id),
      notes: goalRecords(c.store, goal.id, '_notes').length,
      outbox: items.length,
      drafts: items.filter(i => i.status === 'draft').length,
    },
  };
};

export function goalRoutes(router) {
  router.add('GET', '/api/goals', 'member', c => ({goals: (c.store.read().goals || []).map(g => publicGoal(c, g))}));

  // Creating a goal makes its group if the caller names none, so a goal is never half-made: the group is the goal's
  // team, and a group with no goal stays a plain team (spec §9.2).
  router.add('POST', '/api/goals', 'owner', async c => {
    const body = (await c.body()) || {};
    const state = c.store.read();
    if ((state.goals || []).length >= MAX_GOALS) fail(`A workspace may keep at most ${MAX_GOALS} goals.`, 409);
    const groupId = typeof body.groupId === 'string' && body.groupId ? body.groupId : null;
    if (groupId) groupOf(c, groupId);
    else fail('A goal needs a group: create the group first.', 400);
    if (goalOfGroup(state, groupId)) fail('That group already has a goal.', 409);
    const goal = makeGoal({id: crypto.randomUUID(), groupId, title: cleanText(body.title, 200), brief: cleanText(body.brief, 4000), leadBotId: body.leadBotId ?? null, metrics: body.metrics, deadline: body.deadline, ceilings: body.ceilings});
    await c.store.update(s => {
      (s.goals ??= []).push(goal);
      logActivity(s, {kind: 'goal', text: `Goal created: ${goal.title}`, meta: {goalId: goal.id, groupId}});
      return goal.id;
    });
    return {goal: publicGoal(c, c.store.read().goals.find(g => g.id === goal.id))};
  });

  router.add('PATCH', '/api/goals/:goal', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const body = (await c.body()) || {};
    const next = {};
    for (const field of ['title', 'brief']) if (body[field] !== undefined) next[field] = cleanText(body[field], field === 'title' ? 200 : 4000);
    if (Array.isArray(body.metrics)) next.metrics = body.metrics;
    if (typeof body.deadline === 'string' || body.deadline === null) next.deadline = body.deadline;
    if (typeof body.leadBotId === 'string' || body.leadBotId === null) next.leadBotId = body.leadBotId;
    if (typeof body.status === 'string') {
      if (!['active', 'paused', 'archived'].includes(body.status)) fail('That is not a goal status.', 400);
      next.status = body.status;
    }
    await c.store.update(s => {
      const live = s.goals.find(g => g.id === goal.id);
      Object.assign(live, next, {updatedAt: new Date().toISOString()});
      if (next.status) logActivity(s, {kind: 'goal', text: `Goal ${next.status}: ${live.title}`});
      return live.id;
    });
    return {goal: publicGoal(c, c.store.read().goals.find(g => g.id === goal.id))};
  });

  // Raising a ceiling is the owner's, never a bot's, and never past a backstop (spec §9.3).
  router.add('POST', '/api/goals/:goal/ceilings', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const body = (await c.body()) || {};
    for (const [name, value] of Object.entries(body)) {
      const refusal = refuseCeiling(name, value);
      if (refusal) fail(refusal, 409);
    }
    const changed = ceilingChanges(goal, body);
    if (!changed.length) return {goal: publicGoal(c, goal), changed: []};
    await c.store.update(s => {
      const live = s.goals.find(g => g.id === goal.id);
      live.ceilings = {...ceilingsOf(live), ...body};
      live.updatedAt = new Date().toISOString();
      logActivity(s, {kind: 'goal', text: `Ceilings changed: ${changed.map(x => x.name).join(', ')}`});
      return live.id;
    });
    return {goal: publicGoal(c, c.store.read().goals.find(g => g.id === goal.id)), changed};
  });

  // Moving a bot between goals is the owner's, and logged (spec §9.2).
  router.add('POST', '/api/goals/:goal/move-bot', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const botId = String((await c.body())?.botId ?? '');
    const refusal = refuseMove(c.store.read(), botId, goal.groupId);
    if (refusal) fail(refusal, 409);
    await c.store.update(s => {
      // Remove the bot from every other group, then add it to this goal's group, in one write.
      let bot = null;
      for (const group of s.groups) {
        const at = (group.bots || []).findIndex(b => b.id === botId);
        if (at < 0) continue;
        bot = group.bots[at];
        if (group.id !== goal.groupId) group.bots.splice(at, 1);
      }
      const target = s.groups.find(g => g.id === goal.groupId);
      if (bot && !target.bots.some(b => b.id === botId)) target.bots.push(bot);
      logActivity(s, {kind: 'goal', text: `Bot moved into ${goal.title}: ${bot?.name || botId}`});
      return botId;
    });
    return {goal: publicGoal(c, c.store.read().goals.find(g => g.id === goal.id))};
  });

  // The notebook is its own route: a `:collection` param cannot match `_notes`, and the notebook is never a collection a
  // blueprint names.
  router.add('GET', '/api/goals/:goal/notes', 'member', c => {
    const goal = goalOf(c, c.params.goal);
    return {collection: '_notes', rows: notesOf(c.store, goal.id)};
  });

  router.add('GET', '/api/goals/:goal/records/:collection', 'member', c => {
    const goal = goalOf(c, c.params.goal);
    const collection = c.params.collection;
    const blueprint = goal.blueprint || null;
    const shape = collectionShape(blueprint, collection);
    // The query string is read here: the dispatcher passes the path and params, not a parsed query.
    const query = new URL(c.req.url, 'http://local').searchParams;
    const filter = query.get('filter') ? safeJson(query.get('filter')) : null;
    const sort = query.get('by') ? {by: query.get('by'), dir: query.get('dir') === 'desc' ? 'desc' : 'asc'} : null;
    const rows = queryRecords(c.store, goal.id, collection, {filter, sort, limit: Number(query.get('limit')) || 200});
    return {collection, rows, shape: {fields: shape.fields, key: shape.key}, stats: recordsStats(c.store, goal.id, collection, shape.fields)};
  });

  router.add('POST', '/api/goals/:goal/records/:collection', 'member', async c => {
    const goal = goalOf(c, c.params.goal);
    const collection = c.params.collection;
    const fromOutside = c.actor?.outside === true;
    const {row, created} = upsertRecord(c.store, goal.id, collection, (await c.body())?.data ?? {}, {fromOutside});
    return {row, created};
  });

  router.add('POST', '/api/goals/:goal/notes', 'member', async c => {
    const goal = goalOf(c, c.params.goal);
    const line = addNote(c.store, goal.id, String((await c.body())?.text ?? ''), {fromOutside: c.actor?.outside === true});
    return {line};
  });

  // The outbox: drafts are made by a run, approved by the owner, and sent in the lane's own slot.
  router.add('GET', '/api/goals/:goal/outbox', 'member', c => {
    const goal = goalOf(c, c.params.goal);
    return {items: itemsOf(c.store, goal.id), lanes: laneKeys(goal).map(k => ({key: k, ...laneSettings(goal, k)})), card: batchCard(goal, itemsOf(c.store, goal.id))};
  });

  router.add('POST', '/api/goals/:goal/outbox', 'member', async c => {
    const goal = goalOf(c, c.params.goal);
    const body = (await c.body()) || {};
    const item = await addItem(c.store, {goalId: goal.id, ...body});
    return {item};
  });

  // The stand-up: its facts and its one status line, on demand. A schedule runs the same thing daily.
  router.add('POST', '/api/goals/:goal/standup', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const out = await runStandup(c.store, goal.id);
    return {line: out.line, wrote: out.wrote};
  });

  // Send now: skips the timer, never the approval. The item must already be approved or scheduled.
  router.add('POST', '/api/goals/:goal/outbox/:item/send', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const item = itemOf(c.store, c.params.item);
    if (!item || item.goalId !== goal.id) fail('That draft was not found.', 404);
    if (!['approved', 'scheduled'].includes(item.status)) fail('That one is not approved to send.', 409);
    const out = await sendOne(c.store, item.id);
    return {ok: out.ok, status: out.status, item: itemOf(c.store, item.id), ...(out.reason ? {reason: out.reason} : {})};
  });

  // Scheduling a lane: each approved item is chained from the lane's last slot, and a timer is stored for it.
  router.add('POST', '/api/goals/:goal/outbox/schedule', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const body = (await c.body()) || {};
    const refusal = laneRefusal(c.store, goal.id, String(body.lane || ''), {now: Date.now()});
    if (refusal) fail(refusal, 409);
    const items = await rescheduleBatch(c.store, goal.id, String(body.lane || ''));
    return {items};
  });

  // One card per item, or one answer to a batch: each item takes its own Approve, Edit or Drop.
  router.add('POST', '/api/goals/:goal/outbox/:item', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const body = (await c.body()) || {};
    if (!itemOf(c.store, c.params.item) || itemOf(c.store, c.params.item).goalId !== goal.id) fail('That draft was not found.', 404);
    const item = await answerItem(c.store, c.params.item, String(body.answer || ''), {by: c.actor?.email ?? null});
    await c.store.update(s => { logActivity(s, {kind: 'goal', text: `Outbox ${body.answer}: ${item.title || item.id}`}); return true; });
    return {item, card: batchCard(goal, itemsOf(c.store, goal.id))};
  });

  router.add('DELETE', '/api/goals/:goal/data', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const removed = deleteGoalData(c.store, goal.id);
    await c.store.update(s => { logActivity(s, {kind: 'goal', text: `A goal's data was deleted: ${goal.title}`}); return removed; });
    return {removed};
  });
}

const safeJson = text => { try { const v = JSON.parse(text); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; } };
