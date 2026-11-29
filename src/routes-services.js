/** Service profiles and skills over HTTP (spec §11).
 *
 * A profile is shared by every goal that uses the service, so it is the owner's to confirm; a skill is the owner's to
 * trust. Bots may propose either - the shape here is what a proposal must look like - but a loosening of `allowed`, a
 * trusted skill or an account choice only lands through the owner's own request.
 */
import {fail} from './http.js';
import {cleanProfile, publicProfile, cleanSkill, publicSkill, tighten, SERVICE_REFUSALS, MAX_SERVICES} from '../shared/services.js';
import {logActivity} from '../shared/activity-log.js';

const services = c => (c.store.readonly().services || []);
const find = (c, name) => services(c).find(s => s.service === name) || null;

export function serviceRoutes(router) {
  router.add('GET', '/api/services', 'member', c => ({services: services(c).map(publicProfile)}));

  // A profile: its rules, its actions and its pacing. Saving one is an owner's tap, because `allowed` is what narrows.
  router.add('POST', '/api/services', 'owner', async c => {
    const body = (await c.body()) || {};
    const checked = cleanProfile(body.profile || body);
    if (!checked.ok) fail(checked.problems[0], 400);
    const before = find(c, checked.profile.service);
    // Tightening is free; loosening anything the owner set needs a card, and only the owner applies it.
    for (const [name, action] of Object.entries(checked.profile.actions)) {
      const was = before?.actions?.[name]?.allowed;
      if (tighten(was, action.allowed) && body.applied !== true) fail(SERVICE_REFUSALS.loosen, 409);
    }
    if (!before && services(c).length >= MAX_SERVICES) fail(`At most ${MAX_SERVICES} services may be kept.`, 409);
    await c.store.update(s => {
      s.services ??= [];
      const at = s.services.findIndex(x => x.service === checked.profile.service);
      if (at >= 0) s.services[at] = checked.profile; else s.services.push(checked.profile);
      logActivity(s, {kind: 'perm', text: `Service profile saved: ${checked.profile.service}`});
      return true;
    });
    return {service: publicProfile(find(c, checked.profile.service))};
  });

  // The owner's confirmation of a rules summary. Only this sets `confirmedByOwner`, so no model can.
  router.add('POST', '/api/services/:service/confirm', 'owner', async c => {
    const found = find(c, c.params.service);
    if (!found) fail('That service is not defined.', 404);
    await c.store.update(s => {
      const live = (s.services || []).find(x => x.service === found.service);
      live.rules = {...live.rules, confirmedByOwner: true, confirmedAt: new Date().toISOString()};
      logActivity(s, {kind: 'perm', text: `Service rules confirmed: ${live.service}`});
      return true;
    });
    return {service: publicProfile(find(c, found.service))};
  });

  // A skill's own paths: `actionPaths` is the owner's Apply, like a loosened `allowed`.
  router.add('POST', '/api/services/:service/action-paths', 'owner', async c => {
    const found = find(c, c.params.service);
    if (!found) fail('That service is not defined.', 404);
    const paths = (await c.body())?.paths;
    if (!Array.isArray(paths)) fail('Send the paths as a list.', 400);
    await c.store.update(s => {
      const live = (s.services || []).find(x => x.service === found.service);
      live.actionPaths = paths.map(p => String(p || '').trim()).filter(p => p.startsWith('/') && p.length <= 200).slice(0, 50);
      logActivity(s, {kind: 'perm', text: `Service action paths set: ${live.service}`});
      return true;
    });
    return {service: publicProfile(find(c, found.service))};
  });

  router.add('GET', '/api/services/:service/skills', 'member', c => {
    const found = find(c, c.params.service);
    if (!found) fail('That service is not defined.', 404);
    return {skills: (found.skills || []).map(publicSkill)};
  });

  // A skill arrives a draft. Only the owner's trust makes it usable, and a new version asks again.
  router.add('POST', '/api/services/:service/skills', 'owner', async c => {
    const found = find(c, c.params.service);
    if (!found) fail('That service is not defined.', 404);
    const checked = cleanSkill((await c.body())?.skill || {}, {profile: found});
    if (!checked.ok) fail(checked.problems[0], 400);
    const skill = {...checked.skill, version: 1, status: 'draft'};
    await c.store.update(s => {
      const live = (s.services || []).find(x => x.service === found.service);
      live.skills ??= [];
      const before = live.skills.find(k => k.action === skill.action);
      if (before) { skill.version = (before.version || 1) + 1; live.skills = live.skills.filter(k => k.action !== skill.action); }
      live.skills.push(skill);
      logActivity(s, {kind: 'perm', text: `Skill saved: ${live.service} ${skill.action} v${skill.version}`});
      return true;
    });
    return {skill: publicSkill(checked.skill)};
  });

  // Trusting one: the owner's tap, and it names the version it trusts, so a newer draft is not trusted by accident.
  router.add('POST', '/api/services/:service/skills/:action/trust', 'owner', async c => {
    const found = find(c, c.params.service);
    if (!found) fail('That service is not defined.', 404);
    const body = (await c.body()) || {};
    let trusted = null;
    await c.store.update(s => {
      const live = (s.services || []).find(x => x.service === found.service);
      const skill = (live.skills || []).find(k => k.action === c.params.action);
      if (!skill) return true;
      // A version named by the tape must match, so trusting an old card cannot trust a newer draft.
      if (Number.isInteger(body.version) && body.version !== skill.version) return true;
      skill.status = 'trusted';
      trusted = skill;
      logActivity(s, {kind: 'perm', text: `Skill trusted: ${live.service} ${skill.action} v${skill.version}`});
      return true;
    });
    if (!trusted) fail('That skill is not waiting to be trusted.', 409);
    return {skill: publicSkill(trusted)};
  });
}
