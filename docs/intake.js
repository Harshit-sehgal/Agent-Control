/** Intake: one sentence becomes one Apply card (spec §4.1).
 *
 * The steps, in order: restate the goal in the owner's terms; fill the gaps with defaults and **list them**, so nothing is
 * hidden; ask at most three questions on one card; pick a pattern from §12; check each service named; draft the blueprint
 * and the ceilings. Nothing here applies anything: the card's Apply is the only way its accounts, lanes and ceilings take
 * effect.
 *
 * Pure and browser-safe, so the Pages demo runs the same intake (spec §13.2).
 */
import {DEFAULT_CEILINGS} from './goals.js?v=d1a4e65c10';
import {emptyBlueprint} from './blueprints.js?v=d1a4e65c10';

/** The spec's patterns (§12), by the shape of work rather than a platform. */
export const PATTERNS = ['monitor', 'digest', 'outreach', 'triage', 'upkeep', 'research', 'booking', 'reporting', 'custom'];
/** The most questions one intake card may carry. */
export const MAX_QUESTIONS = 3;

/** The questions intake may ask, in the order it asks them. Each is a choice or a free answer, so one card can hold them. */
export const INTAKE_QUESTIONS = [
  {key: 'site', ask: 'Which site or app should it work in?', free: true, placeholder: 'crm.example.com'},
  {key: 'times', ask: 'When should it look each day?', options: ['08:00', '09:00', '12:00', '18:00']},
  {key: 'approval', ask: 'Should anything it writes wait for your approval?', options: ['Yes, every send', 'Yes, and I will review batches']},
];

/** The defaults intake fills in when the owner does not say, each one listed on the card. A default never grants. */
export function assumedDefaults(values = {}) {
  const out = [
    {what: 'Sending', value: 'Every send waits for your approval'},
    {what: 'Budget', value: `${DEFAULT_CEILINGS.modelRunsPerDay} model runs a day`},
    {what: 'Gap between sends', value: `${Math.round(DEFAULT_CEILINGS.minGapMs / 60000)} minutes`},
    {what: 'The team', value: 'One lead and one worker bot'},
  ];
  if (!values?.times) out.push({what: 'Time zone', value: 'this computer\'s clock'});
  return out;
}

/** The goal in the owner's own words, tidied: one sentence, no trailing punctuation doubling, no shouting. */
export function restate(sentence) {
  const text = String(sentence ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!text) return '';
  const first = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?]$/.test(first) ? first : `${first}.`;
}

/** The pattern a sentence names, or `custom` when it names none. Regexes only: no model decides a pattern, and an
 * unrecognised sentence is never guessed at. */
export function matchPattern(sentence) {
  const text = String(sentence ?? '').toLowerCase();
  if (/\b(price|watch|monitor|stock|track|alert)\b/.test(text)) return 'monitor';
  if (/\b(digest|roundup|summar|briefing|every morning|inbox)\b/.test(text)) return 'digest';
  if (/\b(triage|support|ticket|inbox zero|sort)\b/.test(text)) return 'triage';
  if (/\b(leads?|prospect|outreach|reach out|contact|cold)\b/.test(text)) return 'outreach';
  if (/\b(repo|repository|pull request|issues?|upkeep|maintenance)\b/.test(text)) return 'upkeep';
  if (/\b(research|compare|find out|investigate)\b/.test(text)) return 'research';
  if (/\b(book|booking|appointment|schedule a)\b/.test(text)) return 'booking';
  if (/\b(report|dashboard|metrics|weekly numbers)\b/.test(text)) return 'reporting';
  return 'custom';
}

/** The host a sentence names, if it names one: the first token that looks like a domain. */
export function siteIn(sentence) {
  const m = /(?:https?:\/\/)?\b((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,})\b/i.exec(String(sentence ?? ''));
  return m ? m[1].toLowerCase() : '';
}

/** A blueprint for one pattern: roles, a playbook and a collection, with the owner's sentence as the brief. It carries no
 * permission, no account and no connection, so the Apply is what makes any of it real. */
function draftFor(pattern, sentence, {site = ''} = {}) {
  const where = site || 'the service';
  const brief = restate(sentence);
  const roles = [
    {key: 'lead', job: `Plan the work and keep it honest. ${brief}`, model: 'strong', reportsTo: null},
    {key: 'worker', job: `Do the work: ${brief}`, model: 'standard', reportsTo: 'lead'},
  ];
  const blueprint = {...emptyBlueprint(), goal: {title: brief.replace(/\.$/, ''), metrics: [{name: 'done', target: 20, per: 'week'}]}, roles};
  if (pattern === 'monitor') {
    blueprint.roles = [{key: 'watcher', job: `Read ${where} and note what changed. ${brief}`, model: 'cheap', reportsTo: null}];
    blueprint.playbooks = [{key: 'watch', on: {daily: '08:00'}, steps: [{role: 'watcher', say: 'Check it and record what changed.'}]}];
    blueprint.collections = [{name: 'changes', key: 'day', fields: {day: 'text', note: 'text'}}];
  } else if (pattern === 'digest') {
    blueprint.playbooks = [{key: 'digest', on: {daily: '08:00'}, steps: [{role: 'worker', say: 'Gather it and write the digest.'}]}];
    blueprint.collections = [{name: 'items', key: 'id', fields: {id: 'text', summary: 'text', seen: 'yes/no'}}];
  } else if (pattern === 'triage') {
    blueprint.playbooks = [{key: 'triage', on: {daily: '09:00'}, steps: [{role: 'worker', say: 'Sort it and draft a reply to each question.'}]}];
    blueprint.collections = [{name: 'tickets', key: 'thread', fields: {thread: 'text', pile: {enum: ['question', 'bug', 'other']}, status: {enum: ['new', 'drafted', 'answered']}}}];
    blueprint.lanes = [{key: 'mail', gap: {min: '5m', max: '15m'}, dailyCap: 20, startAfter: 'approval'}];
  } else if (pattern === 'outreach' || pattern === 'booking' || pattern === 'research' || pattern === 'reporting' || pattern === 'upkeep') {
    blueprint.playbooks = [{key: 'work', on: {daily: '09:00'}, steps: [{role: 'worker', say: 'Do today\'s part of the goal.'}]}];
    blueprint.collections = [{name: 'items', key: 'id', fields: {id: 'text', note: 'text', status: {enum: ['new', 'done']}}}];
    if (pattern === 'outreach') blueprint.lanes = [{key: 'mail', gap: {min: '5m', max: '15m'}, dailyCap: 10, startAfter: 'approval'}];
  } else {
    blueprint.playbooks = [{key: 'work', on: {daily: '09:00'}, steps: [{role: 'worker', say: 'Start with one small, reversible step and note it.'}]}];
  }
  return blueprint;
}

/** One intake: `{ok, restated, pattern, assumed, questions, services, unknownSites, blueprint, ceilings, applied, note}`. */
export function intake(sentence, {services = [], values = {}, site = '', times = '', approval = ''} = {}) {
  const text = String(sentence ?? '').replace(/\s+/g, ' ').trim().slice(0, 2000);
  if (!text) return {ok: false, problems: ['Say what the goal should do.'], restated: '', pattern: 'custom', assumed: [], questions: [], services: [], unknownSites: [], blueprint: null, ceilings: null, applied: false};
  const pattern = matchPattern(text);
  // A caller may pass the answers at the top level or in `values`; both are the owner's own words.
  const answers = {site: site || values.site || siteIn(text), times: times || values.times || '', approval: approval || values.approval || ''};
  const where = answers.site;
  // The questions this sentence still leaves open, at most three.
  const questions = INTAKE_QUESTIONS.filter(q => !answers[q.key]).slice(0, MAX_QUESTIONS);
  // Each service the sentence names, with whether its rules were confirmed. A site no profile covers is said, not assumed.
  const named = [...new Set([where, ...(values.services || [])].filter(Boolean))];
  const used = [], unknownSites = [];
  for (const host of named) {
    const profile = (services || []).find(s => (s.domains || []).some(d => host === d || host.endsWith(`.${d}`)));
    if (!profile) { unknownSites.push(host); continue; }
    used.push({service: profile.service, domains: profile.domains, rulesConfirmed: profile.rules?.confirmedByOwner === true, rules: profile.rules?.summary || 'No rules summary yet, so an action there asks every time.'});
  }
  const blueprint = draftFor(pattern, text, {site: where});
  return {
    ok: true,
    problems: [],
    restated: restate(text),
    pattern,
    assumed: assumedDefaults(answers),
    questions,
    services: used,
    unknownSites,
    blueprint,
    ceilings: {...DEFAULT_CEILINGS},
    // Nothing here applies anything: the card's Apply is the only way any of it takes effect.
    applied: false,
    note: 'This is one card: apply it to make the team, the ceilings and the lanes real. Nothing it names is granted until you do.',
  };
}
