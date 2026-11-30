/** Where a model call's tokens go.
 *
 * src/ai.js reports every finished call through `noteUsage`. A bot turn runs inside `meterTurn`, which is how a
 * call deep in a turn (a sub-agent, a teammate's answer, a fallback) is counted without passing a callback through
 * every layer: Node's AsyncLocalStorage carries the turn's sink to wherever the call is made. A call outside a turn
 * (a connectivity test, memory upkeep) is not counted.
 *
 * The sink writes two places: the bot's total for the day (`state.usage`, shared/usage.js) and, for a group run,
 * the run's own total (`run.usage`), each with the money only when the owner typed a price for that model.
 */
import {AsyncLocalStorage} from 'node:async_hooks';
import {addUsage, recordDay, costOf, priceFor} from '../shared/usage.js';
import {ceilingsOf} from '../shared/goals.js';

/** Why a goal may make no more model calls today, or null: its "Model runs a day" or "Tokens a day" ceiling is
 * reached. The sentence names the ceiling and where the owner raises it. */
export function goalBudgetRefusal(goal, used) {
  const ceilings = ceilingsOf(goal);
  if ((Number(used?.modelRuns) || 0) >= ceilings.modelRunsPerDay) return `The goal "${goal.title}" has used its ${ceilings.modelRunsPerDay} model runs for today, so this turn stopped before its next model call. Raise "Model runs a day" under Ceilings on the goal's page, or it goes on tomorrow.`;
  if ((Number(used?.tokens) || 0) >= ceilings.tokensPerDay) return `The goal "${goal.title}" has used its ${ceilings.tokensPerDay} tokens for today, so this turn stopped before its next model call. Raise "Tokens a day" under Ceilings on the goal's page, or it goes on tomorrow.`;
  return null;
}

/** Throw the goal's budget refusal when its day is spent (`code: goal-budget`, permanent). Not a provider failure:
 * `fallsBack` and `coolOffMs` read no such code, so no fallback model is asked and nothing rests. */
function goalBudgetCheck(store, goalId) {
  const goal = ((typeof store.readonly === 'function' ? store.readonly() : store.read())?.goals || []).find(g => g.id === goalId);
  const refusal = goal ? goalBudgetRefusal(goal, usageOfGoal(goal, new Date().toISOString())) : null;
  if (refusal) throw Object.assign(new Error(refusal), {code: 'goal-budget', permanent: true});
}

/** Before every model call of a turn (src/ai.js `callModel`): a goal's run stops at the call that would pass its
 * "Model runs a day" or "Tokens a day" ceiling, not only at the next turn. A no-op outside a goal's turn. */
export function checkBudget() {
  scope.getStore()?.budget?.();
}

// One turn's scope: `sink` counts calls, `bots` holds each bot's note (see `turnNote`).
const scope = new AsyncLocalStorage();

/** What this turn knows about one bot's model calls, or null outside a turn. One mutable note per bot, made on first
 * use: `acted` is true once any model call for that bot has returned in this turn (that text is its reply, tool
 * blocks and all, so a later failure must not be replayed on another model); `answeredBy` is the place in the bot's
 * list of models (0 is its own) that answered, and the turn's later calls start there, so a turn never changes
 * models halfway; `why` is the words for why its own model was left; `kept` is how many chat lines the handoff prompt held, which `search_chat` leaves out. */
export function turnNote(botId) {
  const bots = scope.getStore()?.bots;
  if (!bots) return null;
  const key = botId || '';
  if (!bots.has(key)) bots.set(key, {acted: false, answeredBy: 0, kept: null, why: null});
  return bots.get(key);
}

/** Report one finished call. Never throws: a bookkeeping failure must not cost the owner their answer. */
export async function noteUsage(call) {
  const sink = scope.getStore()?.sink;
  if (!sink) return;
  try { await sink(call); } catch (error) { console.error('Usage was not recorded:', error.message); }
}

/** The price the owner set for this call's model on its provider, or null. */
function priceOf(state, call) {
  if (call.subscription || !call.providerId) return null;
  const provider = (state.ai?.providers || []).find(p => p.id === call.providerId);
  return priceFor(provider?.prices, call.model);
}

/** Today's usage of one goal, `{modelRuns, tokens}`, from the counts every call of its bots made. The day is the UTC day
 * of `now`, the same day `recordDay` uses, so a goal's budget and the Usage screen never disagree. */
export function usageOfGoal(goal, now = new Date().toISOString()) {
  const days = goal?.byDay && typeof goal.byDay === 'object' ? goal.byDay : {};
  const day = days[String(now).slice(0, 10)] || {};
  const runs = Number(day.modelRuns ?? 0);
  const tokens = Number(day.tokens ?? 0);
  return {modelRuns: Number.isFinite(runs) ? runs : 0, tokens: Number.isFinite(tokens) ? tokens : 0};
}

/** Run `fn` (one bot turn) and count every model call inside it. Returns `{value, calls, total}`: `calls` are the
 * records as made (each with its cost, or none), so the caller can note on the trace which model answered.
 *
 * With a `goalId`, every call of the turn is also counted under that goal for the day, which is how a goal's budget is
 * exact (spec §9.3): the count is code-computed from the same calls the bot's own total comes from. */
export async function meterTurn(store, {runId = null, goalId = null} = {}, fn) {
  // A goal's day is spent when its model runs or its tokens reach the ceiling (spec §9.3): the turn does not start, and
  // every model call inside it is checked again (`checkBudget` in `callModel`), so the turn stops at the call that would
  // pass it. The run stops with the sentence that says which ceiling and where it is raised. Not a provider failure, so
  // no fallback model is tried for it and nothing rests.
  const budget = goalId ? () => goalBudgetCheck(store, goalId) : null;
  budget?.();
  const calls = [];
  const sink = async call => {
    const at = new Date().toISOString();
    await store.update(s => {
      const cost = costOf(call, priceOf(s, call));
      const row = {...call, ...(cost === null ? {} : {cost}), at};
      calls.push(row);
      recordDay(s, row, at);
      const run = runId ? (s.groupRuns || []).find(r => r.id === runId) : null;
      if (run) run.usage = addUsage(run.usage, row);
      // A goal's day: the same call, counted under the goal its bot works (spec §9.3). Only the owner's own goal record
      // is touched, and only by numbers, so a budget can never be widened by anything a model wrote.
      const goal = goalId ? (s.goals || []).find(g => g.id === goalId) : null;
      if (goal) {
        const day = String(at).slice(0, 10);
        goal.byDay ??= {};
        // The day's totals must be stored back on the record: a fresh object here would be counted and then dropped.
        const totals = (goal.byDay[day] ??= {modelRuns: 0, tokens: 0});
        totals.modelRuns += 1;
        // The wire's own field names: `input`/`output` (shared/usage.js FIELDS), not the model API's names.
        totals.tokens += (Number(row.input) || 0) + (Number(row.output) || 0);
        // The month is bounded like the workspace's own usage: a goal's record does not grow for ever.
        const days = Object.keys(goal.byDay).sort();
        for (const old of days.slice(0, Math.max(0, days.length - 62))) delete goal.byDay[old];
      }
    });
  };
  const value = await scope.run({sink, bots: new Map(), budget}, fn);
  return {value, calls, total: calls.reduce((t, c) => addUsage(t, c), null)};
}

/** What a turn's calls say about fallbacks: one entry per bot and move (own model to the model that answered). A turn
 * that moved keeps its later calls on that model, each carrying `fallbackFrom`, but the owner is told once. */
export function fallbacksOf(calls) {
  const seen = new Map();
  for (const c of calls) {
    if (!c.fallbackFrom) continue;
    const key = [c.botId || '', c.fallbackFrom.model, c.model || ''].join('|');
    if (!seen.has(key)) seen.set(key, {botId: c.botId || null, from: c.fallbackFrom.model, why: c.fallbackFrom.why, to: c.model || ''});
  }
  return [...seen.values()];
}
