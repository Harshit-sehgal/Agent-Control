// The harness for tests/signin-quiet-push.test.js: a notifier that honours QUIET_HOURS the way the real push sender does,
// a test clock the notifier and the sweep both read, and a real workspace store with a paired account.

/** `QUIET_HOURS` is read from the process environment by the real sender, so a test sets it and must put it back. */
const saved = () => ({hours: process.env.QUIET_HOURS, zone: process.env.QUIET_HOURS_TZ});
export function quiet(window) {
  const was = saved();
  if (window == null) { delete process.env.QUIET_HOURS; delete process.env.QUIET_HOURS_TZ; }
  else { process.env.QUIET_HOURS = window; delete process.env.QUIET_HOURS_TZ; }
  return () => {
    if (was.hours === undefined) delete process.env.QUIET_HOURS; else process.env.QUIET_HOURS = was.hours;
    if (was.zone === undefined) delete process.env.QUIET_HOURS_TZ; else process.env.QUIET_HOURS_TZ = was.zone;
  };
}

/** A Date on a fixed day at `h:m`, so a test window is the same on every machine. */
export function at(h, m = 0, day = 20) { return new Date(2026, 10, day, h, m); }

/** A notifier that follows `QUIET_HOURS` exactly as `src/push.js` does: a non-urgent push inside the window is dropped.
 * `clock` is the moment the delivery happens, so a test drives it instead of the wall clock. */
export function captureNotify(store, clock) {
  const sent = [];
  store.notify = async event => {
    const {parseQuietHours, inQuietHours} = await import('../shared/quiet-hours.js');
    const window = parseQuietHours(process.env.QUIET_HOURS);
    if (event.urgent !== true && inQuietHours(window, clock(), process.env.QUIET_HOURS_TZ || '')) return;
    sent.push(event);
  };
  return sent;
}

/** A clock a test can move: `set(date)` changes the moment both the notifier and the sweep see. */
export function testClock(start) {
  let now = start;
  const clock = () => now;
  clock.set = date => { now = date; };
  clock.iso = () => now.toISOString();
  return clock;
}
