/** Three safety presets for Settings → Permissions, and which one the workspace is on.
 *
 *   Careful    every bot asks before it opens a page or reads an app (askBasics on), Hands-off and its "Also after
 *              a bot has read outside content" off, every goal's Send without asking off, and every Always allow
 *              rule becomes Ask each time. A Deny stays a Deny.
 *   Balanced   the defaults: browsing and reading go without asking; sending, posting, deleting and paying ask
 *              unless a rule says Always allow for that bot and site. "Also after a bot has read outside content" is
 *              off. Rules and goals are left as they are.
 *   Hands-off  Balanced plus the Hands-off switch (`state.handsOff`, read by verdict in asks.js): a send, a post
 *              or a connector write with no rule goes without asking, on every site. Payments and deletes still
 *              ask. It is one switch, never a grant per bot and site, so it can never be an every-site payment
 *              Always allow (asks.js refuses and sweeps those). "Also after a bot has read outside content"
 *              (`state.handsOffOutside`) is left as it is: the owner turns it on by hand.
 *
 * `applyPreset` changes the state and returns the sentences the confirm sheet lists (run it on a copy to preview)
 * and the Undo snapshot `restorePermissions` in asks.js puts back. Pure and browser-safe: the server route and the
 * Pages demo apply it the same way. */
import {fail} from './errors.js?v=21f1aa7eff';
import {setAskBasics, setHandsOff, setHandsOffOutside, setGoalSendWithoutAsking, setGrant, grantEnded, grantPrior} from './asks.js?v=21f1aa7eff';
import {grantWhat} from './ui-asks.js?v=21f1aa7eff';

export const PRESETS = [
  {id: 'careful', name: 'Careful', text: 'Every bot asks before it opens a page, reads an app, sends, posts or pays.', askBasics: true, handsOff: false, handsOffOutside: false},
  {id: 'balanced', name: 'Balanced', text: 'Bots browse and read on their own. Sending, posting, deleting and paying ask, unless you Always allow a bot on a site.', askBasics: false, handsOff: false, handsOffOutside: false},
  {id: 'handsOff', name: 'Hands-off', text: 'Bots also send, post and change connected apps on their own. Payments and deletes still ask.', askBasics: false, handsOff: true},
];

const iso = () => new Date().toISOString();
const botName = (state, id) => (state.groups || []).flatMap(g => g.bots || []).find(b => b.id === id)?.name || 'A bot';
const liveAlways = (state, now) => (state.grants || []).filter(g => g?.choice === 'always' && !grantEnded(g, now));
/** Goals whose ceilings let their runs send without asking. */
const sendingGoals = state => (state.goals || []).filter(g => g?.ceilings?.sendWithoutAsking === true);

/** The preset the settings match, or 'custom'. */
export function presetOf(state, now = iso()) {
  const ask = Boolean(state?.askBasics), hands = state?.handsOff === true, outside = state?.handsOffOutside === true;
  if (ask && !hands && !outside && !liveAlways(state || {}, now).length && !sendingGoals(state || {}).length) return 'careful';
  if (!ask && !hands && !outside) return 'balanced';
  if (!ask && hands) return 'handsOff';
  return 'custom';
}

const SAY = {
  askBasics: on => (on ? 'Every bot will ask before opening a web page or reading a connected app.' : 'Bots will open web pages and read connected apps without asking.'),
  handsOff: on => (on ? 'Every bot may send, post and change connected apps on any site without asking. Payments still ask every time, and so do deletes.'
    : 'Bots will ask again before sending, posting or changing a connected app, unless a rule says Always allow.'),
  handsOffOutside: () => 'Bots that have read a web page, an app or an outside message will ask before sending, posting or changing a connected app.',
};

/** Apply one preset. Returns {preset, changes: [sentence], undo}. `changes` is empty when it is already on. */
export function applyPreset(state, id, now = iso()) {
  const preset = PRESETS.find(p => p.id === id);
  if (!preset) fail('Choose the Careful, Balanced or Hands-off preset.');
  const undo = {askBasics: Boolean(state.askBasics), handsOff: state.handsOff === true, handsOffOutside: state.handsOffOutside === true, grants: []}, changes = [];
  if (undo.askBasics !== preset.askBasics) { setAskBasics(state, preset.askBasics, now); changes.push(SAY.askBasics(preset.askBasics)); }
  if (undo.handsOff !== preset.handsOff) { setHandsOff(state, preset.handsOff, now); changes.push(SAY.handsOff(preset.handsOff)); }
  // Hands-off leaves "Also after a bot has read outside content" as it is; the other two turn it off.
  if (preset.handsOffOutside === false && undo.handsOffOutside) { setHandsOffOutside(state, false, now); changes.push(SAY.handsOffOutside()); }
  if (id === 'careful') {
    // Every bot asks before it sends: a goal's Send without asking too (Balanced leaves goals alone).
    for (const goal of sendingGoals(state)) {
      (undo.goals ||= []).push({goalId: goal.id, sendWithoutAsking: true});
      setGoalSendWithoutAsking(state, goal.id, false, now);
      changes.push(`Goal "${goal.title || goal.id}": its bots ask before sending, posting or changing a connected app.`);
    }
    for (const g of liveAlways(state, now)) {
      undo.grants.push(grantPrior(state, g.botId, g.action, g.scope));
      setGrant(state, g.botId, g.action, g.scope, 'ask', now);
      changes.push(`${botName(state, g.botId)}: "${grantWhat(g.action, g.scope)}" goes from Always allow to Ask each time.`);
    }
  }
  return {preset: id, changes, undo};
}
