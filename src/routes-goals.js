/** Goals over HTTP: the goal record, its records and notes, and its ceilings. The rules live in `shared/goals.js` and
 * `shared/records-rules.js`; a route only reads the request and applies one transition.
 *
 * Owner-only: a goal's ceilings decide what its bots may spend and send, so creating one, raising a ceiling, moving a
 * bot and deleting a goal's data are the owner's taps. Reading records is a member's, because a bot works from them.
 */
import crypto from 'node:crypto';
import {fail} from './http.js';
import {logActivity} from '../shared/activity-log.js';
import {makeGoal, MAX_GOALS, MAX_VERSIONS, ceilingsOf, ceilingChanges, refuseCeiling, refuseMove, goalOfGroup, standupKey} from '../shared/goals.js';
import {upsertRecord, queryRecords, goalRecords, notesOf, addNote, deleteGoalData, recordCount, recordsStats} from './records.js';
import {keepVersion, versionOf, versionIndex} from './goal-versions.js';
import {collectionShape} from '../shared/records-rules.js';
import {addItem, itemsOf, itemOf, answerItem, armLane, armGoal, sendOne, laneRefusal, cancelTimersOf, moveItemSlot} from './outbox.js';
import {runStandup, undoFreeChangeFlow, standupSchedule, setStandup} from './standup.js';
import {freeChangeLines, FREE_REFUSALS} from '../shared/free-changes.js';
import {emptyBlueprint, validateBlueprint, blueprintDiff, sortDiff, blueprintHash, botOps, roleToBot, runtimeParts, BLUEPRINT_REFUSALS} from '../shared/blueprints.js';
import {enqueueTask, cancelTask} from '../shared/tasks.js';
import {MIN_TIMER_MS, MAX_TIMER_MS, nextDailyAt} from '../shared/goals.js';
import {BUILT_IN_GOAL_TEMPLATES, fillTemplate, installPlan, goalTemplate, MAX_GOAL_TEMPLATES} from '../shared/goal-templates.js';
import {intake} from '../shared/intake.js';
import {batchCard, laneSettings, laneKeys} from '../shared/outbox.js';
import {cleanText} from '../shared/core.js';

const goalOf = (c, id) => {
  const goal = (c.store.readonly().goals || []).find(g => g.id === id);
  if (!goal) fail('Goal not found.', 404);
  return goal;
};
const groupOf = (c, id) => {
  const group = (c.store.readonly().groups || []).find(g => g.id === id);
  if (!group) fail('Group not found.', 404);
  return group;
};

/** A goal as the UI reads it: its own record, its bots' ids, the counts and the newest 40 notebook lines — never its
 * records, which the goal page asks for by collection (spec §9.4: the snapshot carries only counts and the newest few).
 * `GET /api/state` sends each goal through this too, so the page reads the same shape from either. */
export const publicGoal = (c, goal) => {
  const group = (c.store.readonly().groups || []).find(g => g.id === goal.groupId);
  // The outbox table arrives in its own migration (v17); until then a goal has none, and the count reads zero.
  let items = [];
  try { items = c.store.all('SELECT status FROM outbox_items WHERE goal_id=?', goal.id) || []; } catch { items = []; }
  return {
    ...goal,
    ceilings: ceilingsOf(goal),
    bots: (group?.bots || []).map(b => ({id: b.id, name: b.name})),
    standupKey: standupKey(goal.id),
    // The notebook itself, newest first, so the goal's page can show it without a second request. A marked line keeps its
    // mark, so the page can say where it came from (spec §9.1).
    notes: notesOf(c.store, goal.id).slice(-40).reverse(),
    counts: {
      records: recordCount(c.store, goal.id),
      notes: goalRecords(c.store, goal.id, '_notes').length,
      outbox: items.length,
      drafts: items.filter(i => i.status === 'draft').length,
    },
  };
};

export function goalRoutes(router) {
  router.add('GET', '/api/goals', 'member', c => ({goals: (c.store.readonly().goals || []).map(g => publicGoal(c, g))}));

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
      // Its daily stand-up starts with it (spec §13.1), as an ordinary schedule the owner can move or turn off.
      enqueueTask(s, standupSchedule(goal, {state: s}));
      logActivity(s, {kind: 'goal', text: `Goal created: ${goal.title}`, meta: {goalId: goal.id, groupId}});
      return goal.id;
    });
    return {goal: publicGoal(c, c.store.readonly().goals.find(g => g.id === goal.id))};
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
    // Running again: what was approved while it was paused, or held back at a slot by the pause, gets its slot now.
    if (next.status === 'active' && goal.status !== 'active') await armGoal(c.store, goal.id);
    return {goal: publicGoal(c, c.store.readonly().goals.find(g => g.id === goal.id))};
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
    return {goal: publicGoal(c, c.store.readonly().goals.find(g => g.id === goal.id)), changed};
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
    return {goal: publicGoal(c, c.store.readonly().goals.find(g => g.id === goal.id))};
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

  // A draft is always made as a draft: only the owner's answer moves it up the chain, so a member (or a run) can
  // never file a self-approved or self-sent item. `status` from the body is ignored on purpose.
  router.add('POST', '/api/goals/:goal/outbox', 'member', async c => {
    const goal = goalOf(c, c.params.goal);
    const body = (await c.body()) || {};
    const item = await addItem(c.store, {goalId: goal.id, lane: body.lane, account: body.account, action: body.action, title: body.title, preview: body.preview, botId: typeof body.botId === 'string' ? body.botId : null}, {fromOutside: c.actor?.outside === true});
    return {item};
  });

  // Intake: one sentence becomes one Apply card (spec §4.1). It reads the workspace's services so a named site is checked,
  // and it never applies anything: the card's Apply is the only way any of it takes effect.
  router.add('POST', '/api/goals/intake', 'owner', async c => {
    const body = (await c.body()) || {};
    const out = intake(body.sentence, {services: c.store.readonly().services || [], values: body.values || {}, site: body.site, times: body.times, approval: body.approval});
    if (!out.ok) fail(out.problems[0] || 'Say what the goal should do.', 400);
    // The drafted blueprint is checked before the owner sees it, so the card cannot offer something that would be refused.
    const checked = validateBlueprint(out.blueprint, {ceilings: out.ceilings, accounts: c.store.readonly().browserAccounts || [], connectors: c.store.readonly().connectors || []});
    return {...out, ok: checked.ok, problems: checked.problems, card: {kind: 'intake', title: out.restated, pattern: out.pattern, assumed: out.assumed, questions: out.questions, services: out.services, unknownSites: out.unknownSites, note: out.note}};
  });

  // Goal templates: the four built-ins, and the owner's own. Installing one fills its blanks and hands back the
  // blueprint, which the ordinary Check and Apply routes take: one Apply card, as spec §10.3 says.
  router.add('GET', '/api/goal-templates', 'member', c => ({
    builtIn: BUILT_IN_GOAL_TEMPLATES.map(t => ({name: t.name, title: t.title, about: t.about, blanks: t.blanks, powers: t.powers})),
    saved: (c.store.readonly().goalTemplates || []).map(t => ({name: t.name, title: t.title, about: t.about, blanks: t.blanks})),
  }));

  router.add('POST', '/api/goal-templates/:name/fill', 'owner', async c => {
    const body = (await c.body()) || {};
    const template = BUILT_IN_GOAL_TEMPLATES.find(t => t.name === c.params.name)
      || (c.store.readonly().goalTemplates || []).find(t => t.name === c.params.name) || null;
    if (!template) fail('That template is not one this app has.', 404);
    const filled = fillTemplate(template, body.values || {});
    if (!filled.ok) fail(filled.problems[0], 400);
    // The card lists the powers the template needs, and a goal whose ceilings forbid one refuses the install here.
    const goal = body.goalId ? goalOf(c, body.goalId) : null;
    const plan = installPlan(template, filled.blueprint, {ceilings: goal ? ceilingsOf(goal) : null});
    if (!plan.ok) fail(plan.problems[0], 409);
    return {blueprint: filled.blueprint, powers: plan.powers, title: template.title, note: 'This is the same Apply card a blueprint gets: nothing takes effect until you apply it.'};
  });

  // Saving a working team as a template: its account and connection choices are left out, and it is a `goal` kind beside
  // the message templates.
  router.add('POST', '/api/goal-templates', 'owner', async c => {
    const body = (await c.body()) || {};
    if (!body.blueprint || !Array.isArray(body.blueprint.roles)) fail('Send the blueprint to save.', 400);
    const made = goalTemplate({name: body.name, title: body.title, about: body.about, blanks: body.blanks, blueprint: body.blueprint});
    await c.store.update(s => {
      s.goalTemplates ??= [];
      s.goalTemplates = s.goalTemplates.filter(t => t.name !== made.name).concat(made).slice(-MAX_GOAL_TEMPLATES);
      logActivity(s, {kind: 'goal', text: `Goal template saved: ${made.name}`});
      return true;
    });
    return {template: {name: made.name, title: made.title}};
  });

  // A blueprint: the goal's team as one document. The lead may propose; only the owner's Apply changes the team.
  router.add('GET', '/api/goals/:goal/blueprint', 'member', c => {
    const goal = goalOf(c, c.params.goal);
    return {blueprint: goal.blueprint || null, version: goal.blueprintVersion || 0, versions: versionIndex(goal.versions)};
  });

  // A dry run: what would change, each change's sort, and the problems. Nothing is written.
  router.add('POST', '/api/goals/:goal/blueprint/check', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const body = (await c.body()) || {};
    const next = body.blueprint || null;
    const ceilings = ceilingsOf(goal);
    const accounts = c.store.readonly().browserAccounts || [];
    const connectors = c.store.readonly().connectors || [];
    const checked = validateBlueprint(next, {goal, ceilings, accounts, connectors});
    const changes = sortDiff(blueprintDiff(goal.blueprint || emptyBlueprint(), next));
    const ops = checked.ok ? botOps(next, {group: groupOf(c, goal.groupId), limits: ceilings, workspace: c.store.readonly()}) : {ok: false, problems: []};
    return {
      ok: checked.ok && ops.ok,
      problems: [...checked.problems, ...(ops.problems || [])],
      changes,
      hash: blueprintHash(goal.blueprint || emptyBlueprint(), changes),
      // The card says this is not a full rehearsal: the simulator covers handoffs, not every step.
      note: 'This checks the document and its references. It is not a full rehearsal: the steps themselves run when the team works.',
    };
  });

  // Apply: the whole diff again, in one store update, logged under `goal`. Bound to the hash the card showed.
  router.add('POST', '/api/goals/:goal/apply', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const body = (await c.body()) || {};
    const next = body.blueprint || null;
    const ceilings = ceilingsOf(goal);
    const accounts = c.store.readonly().browserAccounts || [];
    const connectors = c.store.readonly().connectors || [];
    const checked = validateBlueprint(next, {goal, ceilings, accounts, connectors});
    if (!checked.ok) fail(checked.problems[0] || 'That blueprint is not valid.', 400);
    const changes = sortDiff(blueprintDiff(goal.blueprint || emptyBlueprint(), next));
    // The card is bound to what it showed: a diff that moved since is a fresh card, never a silent apply.
    if (typeof body.hash === 'string' && body.hash !== blueprintHash(goal.blueprint || emptyBlueprint(), changes)) fail(BLUEPRINT_REFUSALS.changed, 409);
    const group = groupOf(c, goal.groupId);
    const ops = botOps(next, {group, limits: ceilings, workspace: c.store.readonly()});
    if (!ops.ok) fail(ops.problems[0], 409);
    // One update: the bots, the goal's blueprint and its versions all land together or not at all.
    const store = c.store;
    const out = await store.update(s => {
      const live = s.goals.find(g => g.id === goal.id);
      const liveGroup = s.groups.find(g => g.id === goal.groupId);
      const idByKey = new Map();
      const applied = [];
      for (const op of ops.ops) {
        if (op.op === 'update') {
          const bot = liveGroup.bots.find(b => b.id === op.botId);
          if (bot) { bot.instructions = String(op.role.job).slice(0, 4000); idByKey.set(op.role.key, bot.id); applied.push({op: 'update', botId: bot.id}); }
        } else if (op.op === 'create') {
          // Checked again inside the update: a bot made elsewhere since the check must not share the new id.
          if (s.groups.some(g => (g.bots || []).some(b => b.id === op.role.key))) throw Object.assign(new Error(`The role \`${op.role.key}\` has the id of a bot that already exists. Give the role another key.`), {status: 409});
          const made = roleToBot(op.role, {idByKey, groupId: liveGroup.id});
          // Only a role's own words and manager: no permission, account or connection comes from a blueprint.
          liveGroup.bots.push({id: made.id, name: made.name, instructions: made.instructions, type: 'custom', settings: made.settings});
          idByKey.set(op.role.key, made.id);
          applied.push({op: 'create', botId: made.id});
        } else if (op.op === 'retire') {
          const at = liveGroup.bots.findIndex(b => b.id === op.botId);
          if (at >= 0) { liveGroup.bots.splice(at, 1); applied.push({op: 'retire', botId: op.botId}); }
        }
      }
      // A create whose manager had not been made yet is fixed in a second pass, so a chain reports correctly.
      // A role is found by the bot it became (`idByKey`), not by a bot whose id happens to be its key: a bot matched by
      // its name keeps its own id and still gets its manager.
      for (const role of next.roles || []) {
        const bot = liveGroup.bots.find(b => b.id === idByKey.get(role.key));
        if (bot && role.reportsTo) bot.settings = {...(bot.settings || {}), reportsTo: idByKey.get(role.reportsTo) || null};
      }
      // The parts the runtime reads, in its own shape: the lanes `laneSettings` paces and the playbooks a step walks.
      const parts = runtimeParts(next, live);
      live.lanes = parts.lanes;
      live.playbooks = parts.playbooks;
      // Each playbook with a daily trigger gets its schedule; one the blueprint dropped stops.
      schedulePlaybooks(s, live);
      // The stand-up's daily schedule, if the goal has none yet (one the owner turned off is not brought back).
      if (!(s.tasks || []).some(t => t.idempotencyKey === `standup:${live.id}`)) enqueueTask(s, standupSchedule(live, {state: s}));
      // The versions: the previous document is kept in its own table (a blueprint each, so keeping them in this document
      // meant re-serialising half a megabyte on every store update), and this record keeps only the number and when.
      const nextVersion = (live.blueprintVersion || 0) + 1;
      keepVersion(store, live.id, {version: nextVersion, blueprint: live.blueprint || emptyBlueprint()});
      live.versions = [...(live.versions || []), {version: nextVersion, at: new Date().toISOString()}].slice(-MAX_VERSIONS);
      live.blueprint = next;
      live.blueprintVersion = (live.blueprintVersion || 0) + 1;
      live.updatedAt = new Date().toISOString();
      logActivity(s, {kind: 'goal', text: `Blueprint applied: ${changes.length} change${changes.length === 1 ? '' : 's'} to ${live.title}`});
      return {applied, version: live.blueprintVersion};
    });
    return {...out, changes};
  });

  // Restoring an old version is one tap, and is itself an Apply: it is validated again like any other.
  router.add('POST', '/api/goals/:goal/blueprint/restore/:version', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const version = Number(c.params.version);
    // The document lives in `goal_versions`; the record only says which numbers exist.
    const found = versionOf(c.store, goal.id, version);
    if (!found) fail('That version is not kept any more.', 404);
    return {blueprint: found.blueprint};
  });

  // A free change's Undo, from the stand-up's own line: one tap. It refuses when the owner has applied a change to the same
  // field since, because a change the owner applied is never undone by itself (spec §10.2 step 6).
  router.add('POST', '/api/goals/:goal/free-changes/:id/undo', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const out = await undoFreeChangeFlow(c.store, goal.id, c.params.id);
    if (!out.ok) fail(FREE_REFUSALS[out.reason] || 'That free change is no longer kept.', out.reason === 'owner-later' ? 409 : 404);
    return {ok: true, change: out.change};
  });

  // The free changes the next stand-up shows, each with its Undo.
  router.add('GET', '/api/goals/:goal/free-changes', 'member', c => {
    const goal = goalOf(c, c.params.goal);
    return {changes: freeChangeLines(goal)};
  });

  // The stand-up: its facts and its one status line, on demand. A schedule runs the same thing daily.
  router.add('POST', '/api/goals/:goal/standup', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const out = await runStandup(c.store, goal.id);
    return {line: out.line, wrote: out.wrote};
  });

  // The daily stand-up's time, or off (the goal page's words: "You can move it or turn it off"). `{at: "08:30"}` moves
  // it; `{off: true}` stops it; `{off: false}` brings it back at its last time.
  router.add('POST', '/api/goals/:goal/standup/schedule', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const body = (await c.body()) || {};
    if (body.at !== undefined && !/^\d{2}:\d{2}$/.test(String(body.at))) fail('Say the time as HH:MM, such as 09:00.', 400);
    const task = await c.store.update(s => setStandup(s, s.goals.find(g => g.id === goal.id), {at: body.at || null, off: body.off === true}));
    return {standup: task ? {id: task.id, at: task.payload?.at || null, nextAt: task.runAt, on: true} : {on: false}};
  });

  // Send now: skips the timer, never the approval. The item must already be approved or scheduled, and its goal and
  // lane must let it go now: a paused goal or lane, a lane at its cap (its own or the goal's "Actions a lane a day")
  // and quiet hours refuse in their own words, and nothing is claimed. Its waiting timer is cancelled.
  router.add('POST', '/api/goals/:goal/outbox/:item/send', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const item = itemOf(c.store, c.params.item);
    if (!item || item.goalId !== goal.id) fail('That draft was not found.', 404);
    if (!['approved', 'scheduled'].includes(item.status)) fail('That one is not approved to send.', 409);
    const held = laneRefusal(c.store, goal.id, item.lane, {now: Date.now(), except: item.id});
    if (held) fail(held === 'its goal is paused' ? 'Its goal is paused, so nothing went out.' : held, 409);
    await cancelTimersOf(c.store, item.id);
    const out = await sendOne(c.store, item.id);
    return {ok: out.ok, status: out.status, item: itemOf(c.store, item.id), ...(out.reason ? {reason: out.reason} : {})};
  });

  // A waiting timer's new time (the timer line's Edit, spec §13.1): the item keeps its approval and moves to the new
  // slot, still inside the timer's bounds; a time in the lane's quiet hours or past its cap is moved on by the pacer's
  // own rules when it fires, never sent early.
  router.add('POST', '/api/goals/:goal/timers/:task/at', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const at = Date.parse(String((await c.body())?.at ?? ''));
    const now = Date.now();
    if (!Number.isFinite(at) || at < now + MIN_TIMER_MS || at > now + MAX_TIMER_MS) fail('Choose a time between a minute from now and 30 days ahead.', 400);
    const moved = await c.store.update(s => {
      const task = (s.tasks || []).find(t => t.id === c.params.task && t.kind === 'timer' && t.payload?.goalId === goal.id);
      if (!task || !['queued', 'paused'].includes(task.status)) return null;
      task.runAt = new Date(at).toISOString();
      task.payload = {...task.payload, nextAt: task.runAt, timer: {...task.payload.timer, at}};
      task.updatedAt = new Date(now).toISOString();
      logActivity(s, {kind: 'goal', text: `Timer moved: ${task.payload.timer.label || 'a timer'} (${goal.title})`});
      return {id: task.id, itemId: task.payload.timer?.then?.outbox || null, runAt: task.runAt};
    });
    if (!moved) fail('That timer is not waiting any more.', 404);
    if (moved.itemId) {
      const item = itemOf(c.store, moved.itemId);
      if (item && item.status === 'scheduled' && item.timerId === moved.id) moveItemSlot(c.store, item, moved.runAt);
    }
    return {timer: moved};
  });

  // Pause a lane, or let it go again (spec §8.3's controls). A paused lane is what `laneHold` reads: nothing goes out
  // through it until the owner unpauses it, and a timer whose lane is paused says so instead of sending. Letting it go
  // again schedules what waited in it.
  router.add('POST', '/api/goals/:goal/lanes/:lane/pause', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const laneKey = c.params.lane;
    const paused = Boolean((await c.body())?.paused);
    await c.store.update(s => {
      const live = s.goals.find(g => g.id === goal.id);
      live.lanes ??= {};
      // A goal's lanes may be a map keyed by lane, or a list of lanes that name themselves: both are read the same way.
      const lane = Array.isArray(live.lanes) ? live.lanes.find(l => (l.key || l.name) === laneKey) : live.lanes[laneKey];
      if (!lane) return null;
      lane.paused = paused;
      logActivity(s, {kind: 'goal', text: `Lane ${paused ? 'paused' : 'resumed'}: ${laneKey} (${live.title})`});
      return true;
    });
    // A lane that is not there is a 404 rather than a silent success: `laneSettings` fills in defaults for any key, so the
    // lane's own record is what says it exists.
    const after = c.store.readonly().goals.find(g => g.id === goal.id);
    const exists = Array.isArray(after.lanes) ? after.lanes.some(l => (l.key || l.name) === laneKey) : Boolean(after.lanes?.[laneKey]);
    if (!exists) fail('That lane is not one this goal has.', 404);
    if (!paused) await armLane(c.store, goal.id, laneKey);
    return {lane: {key: laneKey, ...laneSettings(after, laneKey)}};
  });

  // Scheduling a lane: each approved item is chained from the lane's last slot, and a timer is stored for it. Approving
  // already does this; the route stays for a caller that schedules a lane by hand. A paused goal or lane refuses.
  router.add('POST', '/api/goals/:goal/outbox/schedule', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const body = (await c.body()) || {};
    const items = await armLane(c.store, goal.id, String(body.lane || ''));
    if (!items.length && (items.held === 'paused' || items.held === 'goal-paused')) fail(items.held === 'paused' ? 'This lane is paused, so nothing went out.' : 'Its goal is paused, so nothing went out.', 409);
    return {items: [...items]};
  });

  // Approve all: every draft of the goal (or the ones named) approved, then each lane scheduled once, in one pass, so a
  // batch chains from one slot to the next instead of racing itself.
  router.add('POST', '/api/goals/:goal/outbox/approve-all', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const body = (await c.body()) || {};
    const wanted = Array.isArray(body.ids) ? new Set(body.ids.map(String)) : null;
    const drafts = itemsOf(c.store, goal.id).filter(i => i.status === 'draft' && (!wanted || wanted.has(i.id)));
    const approved = [], refused = [];
    for (const item of drafts) {
      try { approved.push(await answerItem(c.store, item.id, 'approve', {by: c.actor?.email ?? null})); }
      catch (error) { if (error?.status === 409) refused.push({id: item.id, reason: error.message}); else throw error; }
    }
    const scheduled = [];
    for (const lane of [...new Set(approved.map(i => i.lane))]) scheduled.push(...await armLane(c.store, goal.id, lane));
    await c.store.update(s => { logActivity(s, {kind: 'goal', text: `Outbox approve all: ${approved.length} of ${drafts.length} (${goal.title})`}); return true; });
    return {approved: approved.length, scheduled: scheduled.length, refused, card: batchCard(goal, itemsOf(c.store, goal.id))};
  });

  // One card per item, or one answer to a batch: each item takes its own Approve, Edit or Drop. An approved item is
  // scheduled in its lane at once (spec §8.3): "it goes out in its lane's own slot" is true when the card says so.
  router.add('POST', '/api/goals/:goal/outbox/:item', 'owner', async c => {
    const goal = goalOf(c, c.params.goal);
    const body = (await c.body()) || {};
    if (!itemOf(c.store, c.params.item) || itemOf(c.store, c.params.item).goalId !== goal.id) fail('That draft was not found.', 404);
    const answered = await answerItem(c.store, c.params.item, String(body.answer || ''), {by: c.actor?.email ?? null});
    if (body.answer === 'approve' && answered.status === 'approved') await armLane(c.store, goal.id, answered.lane);
    const item = itemOf(c.store, answered.id);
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

/** Each applied playbook with a daily trigger gets one daily `playbook` schedule from its first step (spec §8.4), on
 * the owner's clock; a playbook the blueprint dropped, or one with no daily trigger any more, has its schedule
 * cancelled. The other triggers (a timer, a watch, an event) start a playbook from their own machinery. Mutates `s`. */
function schedulePlaybooks(s, goal) {
  const prefix = `playbook:${goal.id}:`;
  const daily = new Map((goal.playbooks || []).filter(b => typeof b?.on?.daily === 'string').map(b => [`${prefix}${b.key}`, b]));
  for (const task of s.tasks || []) {
    if (task.kind === 'playbook' && String(task.idempotencyKey || '').startsWith(prefix) && ['queued', 'paused'].includes(task.status) && !daily.has(task.idempotencyKey)) cancelTask(s, task.id);
  }
  const tz = goal.tz || (s.tasks || []).find(t => t.kind === 'bot-task' && t.payload?.tz)?.payload?.tz || '';
  for (const [key, book] of daily) {
    const live = (s.tasks || []).find(t => t.idempotencyKey === key);
    const at = /^\d{1,2}:\d{2}$/.test(book.on.daily) ? book.on.daily.padStart(5, '0') : '09:00';
    if (live && ['queued', 'paused', 'running'].includes(live.status) && live.payload?.at === at) continue;
    if (live && ['queued', 'paused'].includes(live.status)) cancelTask(s, live.id);
    enqueueTask(s, {kind: 'playbook', idempotencyKey: key, title: `Playbook: ${book.key}`, payload: {goalId: goal.id, playbook: book.key, step: 0, kind: 'interval', at, ...(tz ? {tz} : {}), nextAt: new Date(nextDailyAt(at, Date.now(), tz || 'UTC')).toISOString()}});
  }
}
