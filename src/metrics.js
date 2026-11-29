/** What the server is actually spending its time on (spec: observability).
 *
 * Nothing measured the request path, so "which route is slow" could only be guessed at. This keeps a small, fixed-size
 * record per route shape — count, total time, slowest, and how many were errors — and answers it on `/api/health`. It is
 * in memory only and bounded: a route's numbers are its own, and the map never grows past `MAX_ROUTES`.
 *
 * A route *shape*, not a path: `/api/groups/h-1/bots` is counted with its siblings as `/api/groups/:x/bots`, so a hundred
 * group ids do not make a hundred entries.
 */

/** How many route shapes the map keeps. Past this, a new shape is counted in the `other` row, so the record is bounded. */
export const MAX_ROUTES = 200;

/** A request slower than this is logged once with its route and duration, so a regression is visible without a profiler. */
export const SLOW_MS = 1000;

/** A path as its shape: every id-looking segment becomes `:x`. Kept deliberately simple — the point is which *kind* of
 * request is slow, not an exact template match. */
export function routeShape(path) {
  // A fixed segment that names an API area is kept; everything after it that looks like an id is folded. The list is the
  // path's own vocabulary (`/api/<area>/<id>/<verb>`), so a new area is one word here, not a rewrite.
  const AREAS = new Set(['groups', 'bots', 'goals', 'tasks', 'chats', 'agents', 'users', 'sessions', 'workspaces', 'watches',
    'connectors', 'credentials', 'attachments', 'browser-live', 'browser-sessions', 'browser-requests', 'browser-accounts',
    'ai', 'memory', 'notifications', 'activity', 'automation', 'events', 'triggers', 'templates', 'services', 'goal-templates',
    'asks', 'grants', 'health', 'login', 'logout', 'me', 'state', 'limits', 'retention', 'push', 'pair', 'heartbeat', 'intake',
    'records', 'notes', 'blueprint', 'apply', 'check', 'restore', 'outbox', 'lanes', 'pause', 'standup', 'free-changes', 'undo',
    'send', 'schedule', 'move-bot', 'data', 'do', 'new', 'resume', 'cancel', 'continue', 'plan', 'messages', 'approve', 'deny', 'retry', 'zone', 'switch',
    'current', 'rename', 'rotate', 'fill', 'install', 'rounds', 'trace', 'stream', 'live', 'frames', 'result', 'google', 'start',
    'input', 'takeover', 'handback', 'close', 'refresh', 'models', 'test', 'reveal', 'local', 'mcp', 'confirm', 'paths', 'trust']);
  return String(path || '')
    .replace(/\?.*$/, '')
    .split('/')
    .filter(Boolean)
    .map((segment, i) => (i < 2 || AREAS.has(segment) ? segment : ':x'))
    .join('/')
    .replace(/^/, '/');
}

/** The numbers a request adds to. `ms` is wall time; `status` is what the client got. */
export function recordRequest(into, shape, {ms, status}, now = Date.now()) {
  if (!into || typeof into !== 'object') return;
  const key = into.size >= MAX_ROUTES && !into.routes[shape] ? 'other' : shape;
  const row = (into.routes[key] ??= {count: 0, ms: 0, slowest: 0, errors: 0});
  row.count += 1;
  row.ms += Math.max(0, Number(ms) || 0);
  row.slowest = Math.max(row.slowest, Math.max(0, Number(ms) || 0));
  if (Number(status) >= 500) row.errors += 1;
  into.size = Object.keys(into.routes).length;
  into.at = now;
  return row;
}

/** The record as a caller reads it: per route, the average and the slowest, worst first, so the answer to "what is slow"
 * is the first line. Counts are exact; times are rounded to a tenth of a millisecond. */
export function slowRoutes(into, {limit = 12} = {}) {
  const routes = Object.entries(into?.routes || {}).map(([shape, r]) => ({
    route: shape,
    count: r.count,
    avgMs: r.count ? Math.round((r.ms / r.count) * 10) / 10 : 0,
    slowestMs: Math.round(r.slowest * 10) / 10,
    errors: r.errors,
  }));
  return routes.sort((a, b) => b.slowestMs - a.slowestMs || b.count - a.count).slice(0, Math.max(1, limit));
}

/** The smallest possible summary for a health line: how many requests, and the slowest one. */
export function requestSummary(into) {
  const all = Object.values(into?.routes || {});
  if (!all.length) return null;
  const count = all.reduce((n, r) => n + r.count, 0);
  const ms = all.reduce((n, r) => n + r.ms, 0);
  return {count, avgMs: Math.round((ms / count) * 10) / 10, slowest: slowRoutes(into, {limit: 1})[0] || null};
}
