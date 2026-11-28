// Spec §11.1 to §11.4: a service profile whose `allowed` only narrows, one action vocabulary across services, and skills
// whose `go` templates cannot be steered by a parameter.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIONS, ACTION_GROUPS, ALLOWED, SERVICE_REFUSALS, cleanProfile, publicProfile, tighten, mayAct,
  resolveGo, SKILL_STEPS, cleanSkill, publicSkill, skillProblems, actionPathMatches, MAX_SKILLS,
  findSkill, planSkillRun,
} from '../shared/services.js';

const profile = () => ({
  service: 'supplier-a',
  domains: ['supplier-a.example', 'cdn.supplier-a.example'],
  accounts: ['supplier-a'],
  rules: {summary: 'Automated ordering is not allowed; reading prices is.', sources: ['https://supplier-a.example/terms'], checkedAt: '2026-11-26', confirmedByOwner: true},
  actions: {
    read_item: {method: 'browser', skill: 'read_part_price@2', allowed: 'yes'},
    search: {method: 'browser', skill: 'search_parts@1', allowed: 'yes'},
    purchase: {method: 'browser', allowed: 'ask-each', lane: 'supplier-a'},
    message: {method: 'connector:mail', allowed: 'approve-each', lane: 'studio-mail'},
  },
  pacing: {read_item: {perDay: 200}},
  actionPaths: ['/cart/remove'],
  render: false,
});

test('the action vocabulary is one list, in the spec\'s groups', () => {
  const reads = ['read_item', 'read_list', 'search', 'read_metrics', 'export'];
  const own = ['create', 'update', 'upload', 'organise'];
  const people = ['message', 'reply', 'publish', 'comment', 'invite', 'submit', 'book'];
  const money = ['purchase', 'pay', 'delete'];
  const upkeep = ['sign_in_check'];
  assert.deepEqual(Object.keys(ACTION_GROUPS).sort(), ['money', 'own', 'people', 'reads', 'upkeep']);
  assert.deepEqual(ACTION_GROUPS.reads, reads);
  assert.deepEqual(ACTION_GROUPS.own, own);
  assert.deepEqual(ACTION_GROUPS.people, people);
  assert.deepEqual(ACTION_GROUPS.money, money);
  assert.deepEqual(ACTION_GROUPS.upkeep, upkeep);
  assert.deepEqual([...ACTIONS].sort(), [...reads, ...own, ...people, ...money, ...upkeep].sort());
  assert.deepEqual(ALLOWED, ['yes', 'ask-each', 'approve-each', 'never']);
});

test('a profile is bounded and its action vocabulary is checked', () => {
  const bad = cleanProfile({service: 'x', domains: ['not a domain'], actions: {invented: {allowed: 'yes'}, purchase: {allowed: 'sometimes'}}});
  assert.equal(bad.ok, false);
  assert.match(bad.problems.join(' '), /invented/);
  assert.match(bad.problems.join(' '), /sometimes/);
  assert.match(bad.problems.join(' '), /domain/);
  const good = cleanProfile(profile());
  assert.equal(good.ok, true);
  assert.deepEqual(good.profile.domains, ['supplier-a.example', 'cdn.supplier-a.example']);
  assert.equal(good.profile.actions.purchase.allowed, 'ask-each');
  // An unconfirmed rules summary is reported, so a card can ask for the owner's tap.
  const unconfirmed = cleanProfile({...profile(), rules: {summary: 'x', sources: [], checkedAt: '2026-11-26'}});
  assert.equal(unconfirmed.ok, true);
  assert.equal(unconfirmed.profile.rules.confirmedByOwner, false);
});

test('`allowed` only narrows: it can never widen what the asks and grants allow', () => {
  // A grant says never, and the profile says yes: the grant wins.
  assert.equal(mayAct({allowed: 'yes'}, {grant: 'deny'}), 'deny');
  // A grant says allow, and the profile says `never`: the profile wins, because it only narrows.
  assert.equal(mayAct({allowed: 'never'}, {grant: 'allow'}), 'deny');
  // A grant says allow, and the profile says ask or approve-each: it asks even so.
  assert.equal(mayAct({allowed: 'ask-each'}, {grant: 'allow'}), 'ask');
  assert.equal(mayAct({allowed: 'approve-each'}, {grant: 'allow'}), 'ask');
  // A grant says allow and the profile says yes: allowed.
  assert.equal(mayAct({allowed: 'yes'}, {grant: 'allow'}), 'allow');
  // No grant and no profile action: whatever the gate says.
  assert.equal(mayAct(null, {grant: 'ask'}), 'ask');
  assert.equal(mayAct({allowed: 'yes'}, {grant: 'ask'}), 'ask', 'a profile never turns an ask into an allow');
});

test('a loosening is caught, so a bot cannot undo a limit the owner set', () => {
  assert.equal(tighten('never', 'approve-each'), true, 'never to approve-each is a loosening');
  assert.equal(tighten('approve-each', 'yes'), true);
  assert.equal(tighten('yes', 'never'), false, 'tightening is free');
  assert.equal(tighten('ask-each', 'yes'), true, 'asking even where a grant allows is stricter, so moving off it is a loosening');
  assert.equal(tighten(null, 'never'), false, 'a new limit is not a loosening');
  assert.match(SERVICE_REFUSALS.loosen, /owner|card/i);
});

test('an action the rules did not cover defaults to approve-each, never to yes', () => {
  const p = cleanProfile({...profile(), rules: {summary: '', sources: [], checkedAt: null}}).profile;
  assert.equal(p.actions.purchase.allowed, 'ask-each', 'an explicit setting is kept');
  assert.equal(publicProfile(p).rules.confirmedByOwner, false);
  // And a profile with no rule for an action is not treated as `yes`.
  assert.equal(mayAct(null, {grant: null}), 'ask');
});

test('a `go` template keeps each parameter in one place, encoded, and cannot leave the domains', () => {
  const go = 'https://supplier-a.example/part/{sku}?view={view}';
  const ok = resolveGo(go, {sku: 'AB-12', view: 'price'}, {domains: ['supplier-a.example']});
  assert.equal(ok.ok, true);
  assert.equal(ok.url, 'https://supplier-a.example/part/AB-12?view=price');
  // A hostile value is percent-encoded, not interpreted as a path.
  const hostile = resolveGo(go, {sku: '../../admin', view: 'x'}, {domains: ['supplier-a.example']});
  assert.equal(hostile.ok, false);
  assert.match(hostile.problems.join(' '), /path|refused/);
  for (const value of ['a/b', '..', 'a?b', 'a#b', '']) {
    assert.equal(resolveGo(go, {sku: value, view: 'x'}, {domains: ['supplier-a.example']}).ok, false, JSON.stringify(value));
  }
  // A different host is refused even when it looks like the template.
  assert.equal(resolveGo('https://evil.test/part/{sku}', {sku: 'A'}, {domains: ['supplier-a.example']}).ok, false);
  assert.equal(resolveGo('https://cdn.supplier-a.example/part/{sku}', {sku: 'A'}, {domains: ['supplier-a.example']}).ok, true, 'a subdomain is on the service');
  // A parameter in the host is refused: it could move the whole address.
  assert.equal(resolveGo('https://{host}/part', {host: 'evil.test'}, {domains: ['supplier-a.example']}).ok, false);
});

test('a navigation to an action path goes through an ask or the outbox, never a plain open', () => {
  const p = profile();
  assert.equal(actionPathMatches('/cart/remove?sku=A1', p.actionPaths), true);
  assert.equal(actionPathMatches('/cart/remove', p.actionPaths), true);
  assert.equal(actionPathMatches('/part/AB-12', p.actionPaths), false);
  assert.equal(actionPathMatches('/cart/remove/extra', p.actionPaths), false, 'a prefix is not a match');
});

test('a skill names its steps by meaning, in the primitive vocabulary, and every version asks again', () => {
  const skill = {service: 'supplier-a', action: 'read_item', version: 1,
    steps: [{go: 'https://supplier-a.example/part/{sku}'}, {find: 'the price next to Add to basket', save: 'price'}],
    check: 'the page shows {sku}', status: 'draft'};
  const out = cleanSkill(skill, {profile: profile()});
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  assert.equal(out.skill.status, 'draft');
  assert.deepEqual(SKILL_STEPS, ['go', 'find', 'click', 'type', 'read', 'save']);
  // A step outside the vocabulary is refused, and so is one that reaches off the profile.
  assert.equal(cleanSkill({...skill, steps: [{run: 'rm -rf /'}]}, {profile: profile()}).ok, false);
  assert.equal(cleanSkill({...skill, steps: [{go: 'https://evil.test/x'}]}, {profile: profile()}).ok, false);
  // Trusted is reachable only from draft, and only by the owner: the shape never says trusted on its own.
  assert.equal(cleanSkill({...skill, status: 'trusted'}, {profile: profile()}).skill.status, 'draft');
  assert.equal(publicSkill(skill).status, 'draft');
  assert.equal(MAX_SKILLS > 0, true);
});

test('a fixed-query or action-path `go` can never be trusted as a read', () => {
  const base = {service: 'supplier-a', action: 'read_item', version: 1, steps: [], check: 'x'};
  // A `go` with a fixed query string changes something on a plain GET.
  const fixedQuery = {...base, steps: [{go: 'https://supplier-a.example/cart/remove?sku=A1'}]};
  assert.equal(skillProblems(fixedQuery, {profile: profile()}).includes('trusted-read'), true);
  // So does one whose path acts.
  const acting = {...base, steps: [{go: 'https://supplier-a.example/cart/remove/{sku}'}]};
  assert.equal(skillProblems(acting, {profile: profile()}).includes('trusted-read'), true);
  // A plain read path is fine.
  assert.equal(skillProblems({...base, steps: [{go: 'https://supplier-a.example/part/{sku}'}]}, {profile: profile()}).includes('trusted-read'), false);
});

test('findSkill reads an action or a `service:action` id, and never a wrong service', () => {
  const p = profile();
  p.skills = [{action: 'read_item', version: 2, status: 'trusted', steps: [{go: 'https://supplier-a.example/part/A1'}], check: 'x'}];
  const p2 = {service: 'other', domains: ['other.test'], skills: [{action: 'read_item', version: 1, status: 'trusted'}]};
  assert.equal(findSkill([p, p2], {id: 'read_item'}).skill.version, 2, 'the first service that holds it');
  assert.equal(findSkill([p, p2], {id: 'other:read_item'}).skill.version, 1, 'a service-qualified id picks the other');
  assert.equal(findSkill([p, p2], {id: 'read_item', service: 'other'}).profile.service, 'other');
  assert.equal(findSkill([p, p2], {id: 'gone'}).skill, null);
  assert.equal(findSkill([p, p2], {}).skill, null, 'no id names nothing');
});

test('planSkillRun compiles a trusted skill to a browser plan, resolving every parameter', () => {
  const p = profile();
  const skill = {service: 'supplier-a', action: 'read_item', version: 2, status: 'trusted',
    steps: [{go: 'https://supplier-a.example/part/{sku}'}, {find: 'the price next to Add to basket', save: 'price'}],
    check: 'the page shows {sku}'};
  const out = planSkillRun(skill, p, {sku: 'AB-12'});
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  assert.equal(out.url, 'https://supplier-a.example/part/AB-12', 'the first go is the page opened');
  assert.deepEqual(out.steps, [{op: 'find', by: 'the price next to Add to basket', save: 'price'}]);
  assert.equal(out.check, 'the page shows AB-12', 'the check is inlined with the parameter');
});

test('planSkillRun fails closed: an untrusted skill, a missing parameter, an off-domain go, a page-only plan', () => {
  const p = profile();
  const good = {service: 'supplier-a', action: 'read_item', version: 2, status: 'trusted',
    steps: [{go: 'https://supplier-a.example/part/{sku}'}, {find: 'the price next to Add to basket', save: 'price'}],
    check: 'the page shows {sku}'};
  // A skill that is not trusted does not run at all.
  assert.equal(planSkillRun({...good, status: 'draft'}, p, {sku: 'A1'}).ok, false);
  // A parameter the plan needs but the item did not carry.
  assert.equal(planSkillRun(good, p, {}).ok, false, 'a missing parameter is refused, not sent as a placeholder');
  // A `go` steered off the profile's domains (the parameter carries a slash).
  assert.equal(planSkillRun({...good, steps: [{go: 'https://supplier-a.example/x?u={sku}'}, {find: 'a', save: 'b'}]}, p, {sku: 'a.test/e'}).ok, false);
  // A plan that only opens a page is not an outbox action.
  assert.equal(planSkillRun({...good, steps: [{go: 'https://supplier-a.example/part/A1'}], check: 'ok'}, p, {}).ok, false);
  // A type step must name the parameter it types.
  const typing = {service: 'supplier-a', action: 'message', version: 1, status: 'trusted',
    steps: [{go: 'https://supplier-a.example/compose'}, {type: 'the message body'}, {click: 'Send now'}], check: 'sent'};
  assert.equal(planSkillRun(typing, p, {}).ok, false, 'a type step with no `with` is refused');
  const withStep = {...typing, steps: [{go: 'https://supplier-a.example/compose'}, {type: 'the message body', with: 'body'}, {click: 'Send now'}]};
  const out = planSkillRun(withStep, p, {body: 'Hello there.'});
  assert.equal(out.ok, true, JSON.stringify(out.problems));
  assert.deepEqual(out.steps, [{op: 'type', by: 'the message body', text: 'Hello there.'}, {op: 'click', by: 'Send now'}], 'the typed words are the approved parameter');
  // A missing `with` parameter is refused too.
  assert.equal(planSkillRun(withStep, p, {}).ok, false);
});

test('a page on a service the owner defined follows that profile\'s action, and never widens it', async () => {
  const {profileFor, pageAction, mayAct} = await import('../shared/services.js');
  const state = {services: [profile()]};
  assert.equal(profileFor(state, 'https://supplier-a.example/part/AB-12')?.service, 'supplier-a');
  assert.equal(profileFor(state, 'https://cdn.supplier-a.example/x')?.service, 'supplier-a', 'a subdomain is on the service');
  assert.equal(profileFor(state, 'https://other.example/')?.service, undefined, 'an unknown service narrows nothing');
  // Reading a part is `read_list`; an acting path is `update`.
  assert.equal(pageAction(state.services[0], 'https://supplier-a.example/part/AB-12'), 'read_list');
  assert.equal(pageAction(state.services[0], 'https://supplier-a.example/cart/remove?sku=A1'), 'update');
  // A profile that says never refuses even where the gate would allow, and one that says ask asks.
  assert.equal(mayAct({allowed: 'never'}, {grant: 'allow'}), 'deny');
  assert.equal(mayAct({allowed: 'ask-each'}, {grant: 'allow'}), 'ask');
  // A profile that says yes changes nothing: the gate's own answer stands.
  assert.equal(mayAct({allowed: 'yes'}, {grant: 'ask'}), 'ask');
  assert.equal(mayAct({allowed: 'yes'}, {grant: 'deny'}), 'deny');
});

test('an acting path asks even when the profile declares no `update` action, so it is never a plain open', async () => {
  const {isActingPath, mayAct, pageAction} = await import('../shared/services.js');
  const bare = {...profile(), actions: {read_item: {method: 'browser', allowed: 'yes'}}};
  // The path acts, and the profile says nothing about `update`: it must still ask, not open quietly.
  assert.equal(isActingPath(bare, 'https://supplier-a.example/cart/remove?sku=A1'), true);
  assert.equal(pageAction(bare, 'https://supplier-a.example/cart/remove?sku=A1'), 'update');
  assert.equal(bare.actions.update, undefined, 'the profile declares no update action at all');
  // `mayAct` alone would allow it (no action, grant allow), which is exactly why the gate forces `ask` for an acting path.
  assert.equal(mayAct(bare.actions.update, {grant: 'allow'}), 'allow');
  assert.equal(isActingPath(bare, 'https://supplier-a.example/part/AB-12'), false);
  assert.equal(isActingPath(null, 'https://supplier-a.example/cart/remove'), false);
});

test('a skill is a draft until the owner trusts it, and the version it was trusted at is the one that runs', async () => {
  // The trust route had no control at all until this pass, so no skill could ever become trusted. This pins the state
  // machine the route and the send both read.
  const {cleanSkill, planSkillRun} = await import('../shared/services.js');
  const profile = {domains: ['supplier-a.example']};
  const raw = {service: 'supplier-a', action: 'read_item', version: 2, title: 'Read the price', steps: [{go: 'https://supplier-a.example/part/{sku}'}, {find: 'price', save: 'price'}], check: 'An order form is on the page', params: {sku: {example: 'AB-12'}}};
  const {skill: draft} = cleanSkill(raw, {profile});
  assert.equal(draft.status, 'draft', 'a skill never arrives trusted');
  // Planning it is refused by name while it is a draft.
  const refused = planSkillRun(draft, profile, {sku: 'AB-12'});
  assert.equal(refused.ok, false);
  assert.ok(refused.problems.some(p => /trusted/i.test(p)), JSON.stringify(refused.problems));
  // The owner's tap makes it trusted at version 2, and then it plans.
  const trusted = {...draft, status: 'trusted'};
  const plan = planSkillRun(trusted, profile, {sku: 'AB-12'});
  assert.equal(plan.ok, true, JSON.stringify(plan.problems));
  assert.match(plan.url, /AB-12/);
  // A newer draft is a new skill at a new version, so trusting v2 does not cover it.
  const {skill: newer} = cleanSkill({...raw, version: 3}, {profile});
  assert.equal(newer.status, 'draft');
  assert.notEqual(newer.version, trusted.version);
});
