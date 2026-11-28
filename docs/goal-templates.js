/** Goal templates: a blueprint with blanks, installed through the same single Apply card (spec §10.3).
 *
 * A template grants nothing. Filling it produces a blueprint, and the owner's Apply is what makes it real. The built-ins
 * follow the spec's patterns (§12) and never invent a service: a site, an account or a topic is a blank the owner fills.
 */
import {emptyBlueprint} from './blueprints.js?v=9c729268da';

/** The most goal templates one workspace may keep. */
export const MAX_GOAL_TEMPLATES = 30;
/** The built-ins, in the order the install sheet lists them. */
export const TEMPLATE_NAMES = ['lead-finding', 'support-triage', 'price-watch', 'repo-upkeep'];

/** The built-in goal templates. Each names its blanks, and each follows its §12 pattern's "approval-first or out" rule:
 * a price watch may notify and a purchase still asks every time. */
export const BUILT_IN_GOAL_TEMPLATES = [
  {
    name: 'lead-finding', title: 'Find leads', kind: 'goal',
    about: 'A scout finds prospects that match a brief, keeps them in one collection, and a writer drafts the first note. Nothing sends without you.',
    blanks: [
      {key: 'site', label: 'Where the leads are', placeholder: 'crm.example.com', hint: 'The site or account the scout reads. Leave a blank if it uses connected apps only.'},
      {key: 'topic', label: 'Who to find', placeholder: 'design studios in Leeds with 5 to 20 staff'},
      {key: 'times', label: 'When it looks', placeholder: '09:00'},
    ],
    blueprint: {
      goal: {title: 'Find leads: {{topic}}', metrics: [{name: 'leads', target: 50, per: 'week'}]},
      roles: [
        {key: 'lead', job: 'Plan the search, keep the collection tidy, and report progress. The brief: {{topic}}.', model: 'strong', reportsTo: null},
        {key: 'scout', job: 'Find prospects matching "{{topic}}" on {{site}} and add each one to `leads` with what you found.', model: 'cheap', reportsTo: 'lead'},
        {key: 'writer', job: 'Draft a short first note to each new lead in `leads`. Every draft goes to the outbox.', model: 'standard', reportsTo: 'lead'},
      ],
      playbooks: [
        {key: 'find', on: {daily: '{{times}}'}, steps: [{role: 'scout', say: 'Find ten studios that match the brief and add them to leads.'}, {role: 'writer', say: 'Draft a first note to each new lead.'}]},
      ],
      lanes: [{key: 'mail', gap: {min: '5m', max: '15m'}, dailyCap: 10, startAfter: 'approval'}],
      collections: [{name: 'leads', key: 'site', fields: {name: 'text', site: 'text', contact: 'text', why: 'text', status: {enum: ['new', 'drafted', 'sent', 'replied']}}}],
    },
    powers: ['Reads {{site}} in the browser', 'Drafts mail that waits for your approval'],
  },
  {
    name: 'support-triage', title: 'Triage support mail', kind: 'goal',
    about: 'A reader sorts the inbox into three piles and drafts a reply to each question it can answer. It never sends.',
    blanks: [
      {key: 'site', label: 'The mailbox', placeholder: 'studio-mail'},
      {key: 'topic', label: 'What the product is', placeholder: 'a booking app for yoga studios'},
      {key: 'times', label: 'When it reads', placeholder: '09:00'},
    ],
    blueprint: {
      goal: {title: 'Triage support for {{topic}}', metrics: [{name: 'replied', target: 20, per: 'day'}]},
      roles: [
        {key: 'lead', job: 'Keep the triage honest: a reply only goes when it answers the question. The product: {{topic}}.', model: 'strong', reportsTo: null},
        {key: 'reader', job: 'Read new mail in {{site}} and add each thread to `tickets` with its pile: question, bug or other.', model: 'cheap', reportsTo: 'lead'},
        {key: 'writer', job: 'Draft a reply to every question in `tickets`. Each draft goes to the outbox.', model: 'standard', reportsTo: 'lead'},
      ],
      playbooks: [{key: 'triage', on: {daily: '{{times}}'}, steps: [{role: 'reader', say: 'Read the new mail and sort it.'}, {role: 'writer', say: 'Draft a reply to each question.'}]}],
      lanes: [{key: 'mail', gap: {min: '5m', max: '15m'}, dailyCap: 20, startAfter: 'approval'}],
      collections: [{name: 'tickets', key: 'thread', fields: {thread: 'text', subject: 'text', pile: {enum: ['question', 'bug', 'other']}, status: {enum: ['new', 'drafted', 'answered']}}}],
    },
    powers: ['Reads {{site}} through a connector', 'Drafts replies that wait for your approval'],
  },
  {
    name: 'price-watch', title: 'Watch a price', kind: 'goal',
    about: 'A watcher reads one page on a schedule and tells you when the price changes. It never buys: a purchase asks every time.',
    blanks: [
      {key: 'site', label: 'The shop', placeholder: 'shop.example.com'},
      {key: 'topic', label: 'What to watch', placeholder: 'the blue reading chair'},
      {key: 'times', label: 'When it looks', placeholder: '08:00'},
    ],
    blueprint: {
      goal: {title: 'Watch the price of {{topic}} on {{site}}', metrics: [{name: 'checks', target: 30, per: 'month'}]},
      roles: [
        {key: 'watcher', job: 'Read the page for "{{topic}}" on {{site}} and note its price in `prices`. Tell the owner when it moves.', model: 'cheap', reportsTo: null},
      ],
      playbooks: [{key: 'watch', on: {daily: '{{times}}'}, steps: [{role: 'watcher', say: 'Check the price and add it to prices.'}]}],
      lanes: [],
      collections: [{name: 'prices', key: 'day', fields: {day: 'text', price: 'number', note: 'text'}}],
    },
    // A purchase always asks, so this template does not list it as a power.
    powers: ['Reads {{site}} in the browser', 'Notifies you; a purchase still asks every time'],
  },
  {
    name: 'repo-upkeep', title: 'Keep a repository tidy', kind: 'goal',
    about: 'A reader checks the open issues and pull requests on a schedule and writes a short list of what needs a person. It never pushes.',
    blanks: [
      {key: 'topic', label: 'The repository', placeholder: 'owner/repo'},
      {key: 'times', label: 'When it looks', placeholder: '08:00'},
    ],
    blueprint: {
      goal: {title: 'Keep {{topic}} tidy', metrics: [{name: 'open', target: 20, per: 'week'}]},
      roles: [
        {key: 'reader', job: 'Read the open issues and pull requests of {{topic}} and list what needs a person in `needs-you`.', model: 'standard', reportsTo: null},
      ],
      playbooks: [{key: 'tidy', on: {daily: '{{times}}'}, steps: [{role: 'reader', say: 'List what needs a person this morning.'}]}],
      lanes: [],
      collections: [{name: 'needs-you', key: 'number', fields: {number: 'number', title: 'text', why: 'text'}}],
    },
    powers: ['Reads {{topic}} through a connector'],
  },
];

/** A template's blanks, in the order the sheet asks for them. */
export const blanksOf = template => (template?.blanks || []).map(b => ({key: b.key, label: b.label, placeholder: b.placeholder || '', hint: b.hint || ''}));

/** Replace every `{{blank}}` in a template with the owner's answer. A blank left empty refuses the whole install: a
 * template installs nothing half-done. Returns `{ok, problems, missing, blueprint}`. */
export function fillTemplate(template, values = {}) {
  const blanks = blanksOf(template);
  const missing = [], problems = [];
  const answers = {};
  for (const blank of blanks) {
    const value = values?.[blank.key];
    if (typeof value !== 'string' || !value.trim()) { missing.push(blank.key); problems.push(`Fill in "${blank.label}" (${blank.key}).`); continue; }
    answers[blank.key] = value.trim().slice(0, 400);
  }
  if (missing.length) return {ok: false, problems, missing, blueprint: null};
  const substitute = value => {
    if (typeof value === 'string') return value.replace(/\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g, (whole, name) => (answers[name] !== undefined ? answers[name] : whole));
    if (Array.isArray(value)) return value.map(substitute);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v)]));
    return value;
  };
  const blueprint = substitute(JSON.parse(JSON.stringify(template?.blueprint || emptyBlueprint())));
  // A blank nobody declared is left in the document: that is a bug in the template, and it is refused rather than shipped.
  if (JSON.stringify(blueprint).includes('{{')) return {ok: false, problems: ['The template has a blank it did not declare.'], missing: [], blueprint: null};
  return {ok: true, problems: [], missing: [], blueprint};
}

/** What installing would need, before the owner's Apply: the blueprint, the powers the card lists, and a refusal when the
 * goal's ceilings forbid one of them. Nothing is written here. */
export function installPlan(template, blueprint, {ceilings = null} = {}) {
  const problems = [];
  const powers = [...(template?.powers || [])];
  // A template with roles needs at least one bot, and its lanes need the cap a lane may use.
  const roles = Array.isArray(blueprint?.roles) ? blueprint.roles.length : 0;
  if (ceilings && Number.isFinite(ceilings.bots) && roles > ceilings.bots) problems.push(`This template needs ${roles} bots and the goal's ceilings allow ${ceilings.bots}.`);
  for (const lane of blueprint?.lanes || []) {
    if (ceilings && Number.isFinite(ceilings.actionsPerLanePerDay) && Number(lane.dailyCap || 0) > ceilings.actionsPerLanePerDay) problems.push(`Its lane "${lane.key}" sends ${lane.dailyCap} a day and the ceilings allow ${ceilings.actionsPerLanePerDay}.`);
  }
  return {ok: problems.length === 0, problems, powers, blueprint};
}

/** A goal template's own kind, kept separate from the message templates. Saving a team's working blueprint as a template
 * strips every account id, connection and secret: those are the owner's choices, not a template's. */
export function goalTemplate({name, title, blueprint, blanks = [], about = ''} = {}) {
  const stripped = JSON.parse(JSON.stringify(blueprint || emptyBlueprint()));
  for (const role of stripped.roles || []) {
    delete role.browserAccount;
    delete role.connections;
    delete role.permissions;
  }
  delete stripped.grants;
  return {
    kind: 'goal',
    name: String(name || 'A goal').slice(0, 60),
    title: String(title || '').slice(0, 120),
    about: String(about).slice(0, 500),
    blanks: (Array.isArray(blanks) ? blanks : []).slice(0, 10).map(b => ({key: String(b.key || '').slice(0, 40), label: String(b.label || '').slice(0, 80), placeholder: String(b.placeholder || '').slice(0, 120), hint: String(b.hint || '').slice(0, 200)})),
    blueprint: stripped,
    note: 'Account and connection choices are left out: you set them when you apply the template.',
  };
}
