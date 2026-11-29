/** The server-owned browser runtime: one Chromium, one page at a time, started
 * on demand and closed after an idle spell. These tests inject the launch, so
 * they run without a browser installed; the last one uses a real browser. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {findBrowser} from '../agent/browser.mjs';
import {browserAllowlist, createBrowserRuntime, runtimeMode} from '../src/browser-runtime.js';

const env = extra => ({AGENT_BROWSER_ALLOWLIST: 'example.com', ...extra});
const never = async () => assert.fail('a browser must not be launched here');

/** A fake session, and the launches that produced it. `open` is a takeover: it
 * returns a handle whose page survives between calls, unlike `capture`. */
function harness({fail = null, idleMs = '30', ...extra} = {}) {
  const launches = [], log = [];
  const start = async options => {
    launches.push(options);
    return {
      capture: async (url, opts) => {
        if (fail) throw fail;
        log.push(['capture', url, opts.allow]);
        return {url, text: `page: ${url}`};
      },
      open: async (url, opts) => {
        if (fail) throw fail;
        log.push(['open', url, opts.allow]);
        let page = {url, title: 'Takeover', text: `page: ${url}`, elements: [{index: 1, tag: 'button', text: 'Sign in'}], elementCount: 1, blockedRequests: 0, image: 'data:image/jpeg;base64,AAAA'};
        return {
          act: async step => ({ok: true, reason: '', ...(step?.op === 'page' ? {} : {readText: null}), ...(step?.url ? {url: step.url} : {})}),
          view: async () => page,
          page: async () => (page = {url, title: 'Takeover', text: `page: ${url}`, elements: [], elementCount: 0, blockedRequests: 0}),
          snapshot: async () => page,
          close: async () => { log.push(['live-close', url]); },
        };
      },
      close: async () => { log.push(['close']); },
    };
  };
  const runtime = createBrowserRuntime({env: env({BROWSER_IDLE_MS: idleMs, ...extra}), start, find: () => '/usr/bin/chrome'});
  return {runtime, launches, log};
}

test('BROWSER_RUNTIME and the allowlist are read leniently, and spelled one way', () => {
  assert.equal(runtimeMode({}), 'auto');
  assert.equal(runtimeMode({BROWSER_RUNTIME: ' SERVER '}), 'server');
  assert.equal(runtimeMode({BROWSER_RUNTIME: 'nonsense'}), 'auto', 'An unknown value is not a guess.');
  assert.deepEqual(browserAllowlist({AGENT_BROWSER_ALLOWLIST: ' X.com. , docs.example.com:8443 ,, '}), ['x.com', 'docs.example.com']);
  assert.deepEqual(browserAllowlist({}), []);
  // `*` is one entry meaning any public host, and it is what makes the server
  // runtime available without naming every site.
  assert.deepEqual(browserAllowlist({AGENT_BROWSER_ALLOWLIST: ' * '}), ['*']);
});

test('a `*` allowlist makes the server runtime available and reaches the capture', async () => {
  const seen = [];
  const runtime = createBrowserRuntime({
    env: env({AGENT_BROWSER_ALLOWLIST: '*', BROWSER_IDLE_MS: '50'}),
    find: () => '/usr/bin/chrome',
    start: async () => ({capture: async (url, opts) => { seen.push(opts.allow); return {url}; }, close: async () => {}}),
  });
  assert.equal(runtime.available(), true, 'One entry is enough to run; it does not have to name every site.');
  await runtime.run({url: 'https://anything.test/a'});
  assert.deepEqual(seen, [['*']], 'The capture gets the entry, so the same rule decides the page.');
  await runtime.close();
});

test('with no browser, or no allowlist, the request is refused rather than attempted', async () => {
  const noBrowser = createBrowserRuntime({env: env({}), start: never, find: () => null});
  assert.equal(noBrowser.available(), false);
  await assert.rejects(noBrowser.run({url: 'https://example.com/a'}), error => error.status === 503 && /No browser is available/.test(error.message));
  await noBrowser.close();

  const serverMode = createBrowserRuntime({env: {BROWSER_RUNTIME: 'server'}, start: never, find: () => '/usr/bin/chrome'});
  assert.equal(serverMode.available(), false);
  await assert.rejects(serverMode.run({url: 'https://example.com/a'}), error => error.status === 503 && /no browser or allowlist is configured/.test(error.message));
  await serverMode.close();
});

test('mode agent never starts a browser of its own', async () => {
  const {runtime, launches} = harness({BROWSER_RUNTIME: 'agent'});
  assert.equal(runtime.mode, 'agent');
  assert.equal(runtime.available(), false);
  await assert.rejects(runtime.run({url: 'https://example.com/a'}), error => error.status === 503);
  assert.deepEqual(launches, [], 'A device-only install does not launch Chromium.');
  await runtime.close();
});

test('one browser serves every request and is closed after the idle spell', async () => {
  const {runtime, launches, log} = harness();
  assert.equal(runtime.available(), true);
  assert.equal((await runtime.run({url: 'https://example.com/a'})).text, 'page: https://example.com/a');
  assert.equal((await runtime.run({url: 'https://example.com/b'})).text, 'page: https://example.com/b');
  assert.equal(launches.length, 1, 'The launch cost is paid once per burst, not per page.');
  assert.equal(runtime.open, true);
  assert.deepEqual(log.map(entry => entry[0]), ['capture', 'capture'], 'Nothing was closed between pages.');
  assert.deepEqual(log[0][2], ['example.com'], 'The parsed allowlist reaches the capture.');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(runtime.open, false, 'An idle runtime releases the browser.');
  assert.deepEqual(log.at(-1), ['close']);
  await runtime.close();
});

const A = 'w\u0000bot-a', B = 'w\u0000bot-b';
const within = (promise, ms, message) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))]);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('one bot\'s requests are serial, and two bots\' pages overlap', async () => {
  const order = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const runtime = createBrowserRuntime({
    env: env({}),
    find: () => '/usr/bin/chrome',
    start: async () => ({
      capture: async url => { order.push(`start ${url}`); if (url.endsWith('/a')) await gate; order.push(`end ${url}`); return {url}; },
      close: async () => {},
    }),
  });
  const a1 = runtime.run({url: 'https://example.com/a', lane: A}), a2 = runtime.run({url: 'https://example.com/a-next', lane: A});
  // Give the first request every chance to be in flight before the others.
  await pause(20);
  assert.equal((await within(runtime.run({url: 'https://example.com/b', lane: B}), 1000, 'B waited for A')).url, 'https://example.com/b');
  release(); await Promise.all([a1, a2]);
  assert.deepEqual(order.filter(x => x.includes('/a')), ['start https://example.com/a', 'end https://example.com/a', 'start https://example.com/a-next', 'end https://example.com/a-next']);
  await runtime.close();
});

test('requests with no lane share one queue', async () => {
  const order = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const runtime = createBrowserRuntime({
    env: env({}),
    find: () => '/usr/bin/chrome',
    start: async () => ({capture: async url => { order.push(`start ${url}`); if (url.endsWith('/a')) await gate; order.push(`end ${url}`); return {url}; }, close: async () => {}}),
  });
  const first = runtime.run({url: 'https://example.com/a'});
  await pause(20);
  const second = runtime.run({url: 'https://example.com/b'});
  await pause(20);
  assert.deepEqual(order, ['start https://example.com/a'], 'The second request waits for the first.');
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['start https://example.com/a', 'end https://example.com/a', 'start https://example.com/b', 'end https://example.com/b']);
  await runtime.close();
});

test('a page that fails for one bot does not close the browser under another bot\'s page', async () => {
  let closes = 0;
  const runtime = createBrowserRuntime({
    env: env({BROWSER_IDLE_MS: '5000'}),
    find: () => '/usr/bin/chrome',
    start: async () => ({
      capture: async url => {
        if (url.endsWith('/bad')) throw new Error('That page failed.');
        await pause(60);
        return {url};
      },
      close: async () => { closes += 1; },
      dead: false,
    }),
  });
  const slow = runtime.run({url: 'https://example.com/slow', lane: A});
  await pause(10);
  await assert.rejects(runtime.run({url: 'https://example.com/bad', lane: B}), /That page failed/);
  assert.equal(closes, 0, 'Another bot\'s page is still open, so the browser stays.');
  assert.equal((await slow).url, 'https://example.com/slow');
  assert.equal(runtime.open, true);
  await runtime.close();
});

test('a dead browser is dropped even while another page is in flight', async () => {
  let closes = 0, launches = 0;
  const runtime = createBrowserRuntime({
    env: env({BROWSER_IDLE_MS: '5000'}),
    find: () => '/usr/bin/chrome',
    start: async () => {
      launches += 1;
      const session = {
        dead: false,
        capture: async url => {
          if (url.endsWith('/bad')) { session.dead = true; throw new Error('The browser died.'); }
          await pause(60);
          return {url};
        },
        close: async () => { closes += 1; },
      };
      return session;
    },
  });
  const slow = runtime.run({url: 'https://example.com/slow', lane: A});
  await pause(10);
  await assert.rejects(runtime.run({url: 'https://example.com/bad', lane: B}), /died/);
  assert.equal(closes, 1, 'A dead process cannot serve anyone, so it is dropped at once.');
  assert.equal(runtime.open, false);
  await slow;
  assert.equal(closes, 1, 'The late page does not close the next browser.');
  assert.equal((await runtime.run({url: 'https://example.com/next', lane: B})).url, 'https://example.com/next');
  assert.equal(launches, 2);
  await runtime.close();
});

test('the idle clock starts only once no bot has a page open', async () => {
  let closes = 0;
  const runtime = createBrowserRuntime({
    env: env({BROWSER_IDLE_MS: '120'}),
    find: () => '/usr/bin/chrome',
    start: async () => ({
      capture: async url => { await pause(url.endsWith('/a') ? 360 : 20); return {url}; },
      close: async () => { closes += 1; },
    }),
  });
  const a = runtime.run({url: 'https://example.com/a', lane: A});
  await pause(20);
  await runtime.run({url: 'https://example.com/b', lane: B});
  await pause(200);
  assert.equal(closes, 0, 'B ended, but A still has a page open.');
  await a;
  await pause(300);
  assert.equal(closes, 1, 'Once A ends too, the idle clock closes the browser.');
  await runtime.close();
});

test('an open takeover keeps the idle clock from closing the browser', async () => {
  const {runtime, log} = harness({BROWSER_IDLE_MS: '20'});
  const live = await runtime.beginLive({url: 'https://example.com/a', lane: A});
  await runtime.run({url: 'https://example.com/b', lane: B});
  await pause(60);
  assert.equal(runtime.open, true, 'A person is still on a page.');
  assert.equal(log.some(entry => entry[0] === 'close'), false);
  await runtime.endLive(live.id);
  await pause(60);
  assert.equal(runtime.open, false, 'The clock starts when the takeover ends.');
  await runtime.close();
});

test('close waits for every lane', async () => {
  const done = [];
  const runtime = createBrowserRuntime({
    env: env({}),
    find: () => '/usr/bin/chrome',
    start: async () => ({capture: async url => { await pause(url.endsWith('/a') ? 60 : 30); done.push(url); return {url}; }, close: async () => {}}),
  });
  const a = runtime.run({url: 'https://example.com/a', lane: A}), b = runtime.run({url: 'https://example.com/b', lane: B});
  await pause(10);
  await runtime.close();
  assert.deepEqual(done.sort(), ['https://example.com/a', 'https://example.com/b'], 'A drain does not kill a page on any lane.');
  await Promise.all([a, b]);
});

test('a capture that fails relaunches the browser for the next request', async () => {
  const launch = {count: 0};
  const runtime = createBrowserRuntime({
    env: env({}),
    find: () => '/usr/bin/chrome',
    start: async () => {
      launch.count += 1;
      const dying = launch.count === 1;
      return {capture: async url => { if (dying) throw new Error('The browser died.'); return {url}; }, close: async () => {}};
    },
  });
  await assert.rejects(runtime.run({url: 'https://example.com/a'}), /died/);
  assert.equal(runtime.open, false, 'A failed session is dropped, not reused.');
  assert.equal((await runtime.run({url: 'https://example.com/b'})).url, 'https://example.com/b');
  assert.equal(launch.count, 2);
  await runtime.close();
});

test('a page that takes longer than the idle window is not cut off', async () => {
  const closedAt = [];
  const runtime = createBrowserRuntime({
    env: env({BROWSER_IDLE_MS: '30'}),
    find: () => '/usr/bin/chrome',
    start: async () => ({
      capture: async url => { await new Promise(resolve => setTimeout(resolve, 60)); return {url}; },
      close: async () => { closedAt.push(Date.now()); },
    }),
  });
  // The first request arms the idle clock; the second starts before it fires and
  // runs longer than it. Neither may lose its browser, and the process stays up
  // until both are done.
  assert.equal((await runtime.run({url: 'https://example.com/first'})).url, 'https://example.com/first');
  assert.equal((await runtime.run({url: 'https://example.com/slow'})).url, 'https://example.com/slow');
  assert.equal(closedAt.length, 0, 'Nothing closed the process while a page was open.');
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(closedAt.length, 1, 'The idle clock only starts once no request is left.');
  await runtime.close();
});

test('closing the runtime stops accepting work and finishes the open browser', async () => {
  const {runtime, log} = harness();
  await runtime.run({url: 'https://example.com/a'});
  await runtime.close();
  assert.equal(runtime.open, false);
  assert.deepEqual(log.at(-1), ['close']);
  await assert.rejects(runtime.run({url: 'https://example.com/a'}), error => error.status === 503);
});

test('closing the runtime waits for the request already in flight', async () => {
  let finished = false;
  const runtime = createBrowserRuntime({
    env: env({}),
    find: () => '/usr/bin/chrome',
    start: async () => ({
      capture: async url => { await new Promise(resolve => setTimeout(resolve, 60)); finished = true; return {url}; },
      close: async () => {},
    }),
  });
  const inFlight = runtime.run({url: 'https://example.com/a'});
  await new Promise(resolve => setTimeout(resolve, 20));
  await runtime.close();
  assert.equal(finished, true, 'A drain does not kill a page it is still serving.');
  assert.equal((await inFlight).url, 'https://example.com/a');
});

test('a takeover opens one page, keeps it, and refuses a second', async () => {
  const {runtime, launches, log} = harness({BROWSER_LIVE_MS: '5000'});
  const live = await runtime.beginLive({url: 'https://example.com/login', requestId: 'req-1'});
  assert.match(live.id, /^takeover-/, 'The person gets an id to act on.');
  assert.equal(live.title, 'Takeover');
  assert.match(live.image || '', /^data:image\/jpeg;base64,/, 'The reply carries the picture the person sees.');
  assert.deepEqual(live.elements.map(e => e.text), ['Sign in']);
  assert.equal(launches.length, 1, 'The takeover reuses the same browser process.');
  // A second takeover would fight the first for the same process.
  await assert.rejects(runtime.beginLive({url: 'https://example.com/other'}), error => error.status === 409 && /already open/.test(error.message));
  // Acting keeps the same page: no second open, no launch.
  const acted = await runtime.liveAct(live.id, {op: 'click', index: 1});
  assert.equal(acted.ok, true);
  assert.equal(launches.length, 1, 'An action is not a new page.');
  const back = await runtime.endLive(live.id);
  assert.equal(back.requestId, 'req-1', 'Handing back says which request the page belongs to.');
  assert.equal(back.page.url, 'https://example.com/login', 'Handing back returns the page the person left.');
  assert.deepEqual(log.filter(entry => entry[0] === 'live-close'), [['live-close', 'https://example.com/login']]);
  assert.equal(runtime.liveIds().length, 0);
  await runtime.close();
});

test('a takeover refuses only the bot whose page is held', async () => {
  const {runtime} = harness({BROWSER_LIVE_MS: '5000'});
  const live = await runtime.beginLive({url: 'https://example.com/a', lane: A});
  await assert.rejects(runtime.run({url: 'https://example.com/b', lane: A}), e => e.status === 409 && /A person is using the browser/.test(e.message));
  assert.equal((await runtime.run({url: 'https://example.com/b', lane: B})).url, 'https://example.com/b');
  await runtime.endLive(live.id);
  // With the takeover closed the bot may run again.
  assert.equal((await runtime.run({url: 'https://example.com/b', lane: A})).url, 'https://example.com/b');
  await runtime.close();
});

test('a request with no lane is refused by a takeover with no lane', async () => {
  const {runtime} = harness({BROWSER_LIVE_MS: '5000'});
  const live = await runtime.beginLive({url: 'https://example.com/a'});
  await assert.rejects(runtime.run({url: 'https://example.com/b'}), e => e.status === 409 && /A person is using the browser/.test(e.message));
  await runtime.endLive(live.id);
  await runtime.close();
});

test('two takeovers on different bots at once leave exactly one open', async () => {
  const opened = [];
  const runtime = createBrowserRuntime({
    env: env({BROWSER_LIVE_MS: '5000'}),
    find: () => '/usr/bin/chrome',
    start: async () => ({
      open: async url => { opened.push(url); await pause(20); return {view: async () => ({url, title: 'T', text: '', elements: []}), page: async () => ({url}), close: async () => {}}; },
      close: async () => {},
    }),
  });
  const results = await Promise.allSettled([runtime.beginLive({url: 'https://example.com/a', lane: A}), runtime.beginLive({url: 'https://example.com/b', lane: B})]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  const refused = results.find(r => r.status === 'rejected').reason;
  assert.equal(refused.status, 409);
  assert.match(refused.message, /A takeover is already open/);
  assert.equal(opened.length, 1, 'Only one context was opened.');
  assert.equal(runtime.liveIds().length, 1);
  // The slot is free again once the person hands back, and a failed open does not keep it.
  await runtime.endLive(runtime.liveIds()[0]);
  assert.equal((await runtime.beginLive({url: 'https://example.com/c', lane: B})).title, 'T');
  await runtime.close();
});

test('a browser that died on its own is not handed to the next page', async () => {
  let launches = 0;
  const sessions = [];
  const runtime = createBrowserRuntime({
    env: env({BROWSER_IDLE_MS: '5000'}),
    find: () => '/usr/bin/chrome',
    start: async () => { launches += 1; const session = {dead: false, capture: async url => ({url, n: launches}), close: async () => {}}; sessions.push(session); return session; },
  });
  await runtime.run({url: 'https://example.com/a', lane: A});
  sessions[0].dead = true;
  assert.equal((await runtime.run({url: 'https://example.com/b', lane: B})).n, 2, 'A dead process is replaced before it is used.');
  assert.equal(launches, 2);
  await runtime.close();
});

test('a takeover on one bot is looked at and acted on without waiting for another bot\'s page', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const runtime = createBrowserRuntime({
    env: env({BROWSER_LIVE_MS: '5000'}),
    find: () => '/usr/bin/chrome',
    start: async () => ({
      capture: async url => { await gate; return {url}; },
      open: async url => ({act: async () => ({ok: true}), view: async () => ({url, title: 'T', text: '', elements: []}), page: async () => ({url}), close: async () => {}}),
      close: async () => {},
    }),
  });
  const live = await runtime.beginLive({url: 'https://example.com/a', lane: A});
  const busy = runtime.run({url: 'https://example.com/b', lane: B});
  await pause(20);
  // A hang detector: B's step is not released until after these, so a real wait never resolves at all. Generous, because
  // a tight bound here only fails a loaded machine (`release()` below is what makes it finish).
  assert.equal((await within(runtime.liveView(live.id), 10000, 'the look waited for B')).title, 'T');
  assert.equal((await within(runtime.liveAct(live.id, {op: 'click', index: 1}), 10000, 'the action waited for B')).ok, true);
  release();
  await busy;
  await runtime.endLive(live.id);
  await runtime.close();
});

test('a takeover ends itself when the person walks away, and again at the hard cap', async () => {
  const {runtime, log} = harness({BROWSER_LIVE_MS: '40', BROWSER_LIVE_MAX_MS: '100000'});
  const live = await runtime.beginLive({url: 'https://example.com/a'});
  assert.equal(runtime.liveIds().length, 1);
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(runtime.liveIds().length, 0, 'A forgotten tab does not keep a signed-in context alive.');
  assert.deepEqual(log.filter(entry => entry[0] === 'live-close'), [['live-close', 'https://example.com/a']]);
  await assert.rejects(runtime.liveView(live.id), error => error.status === 404);

  // The hard cap ends a takeover that stays busy, so a loop of looks cannot hold
  // one open forever.
  const capped = harness({BROWSER_LIVE_MS: '5000', BROWSER_LIVE_MAX_MS: '40'});
  const busy = await capped.runtime.beginLive({url: 'https://example.com/a'});
  await new Promise(resolve => setTimeout(resolve, 60));
  await assert.rejects(capped.runtime.liveAct(busy.id, {op: 'click', index: 1}), error => error.status === 409 && /open too long/.test(error.message));
  assert.equal(capped.runtime.liveIds().length, 0);
  await capped.runtime.close();
  await runtime.close();
});

test('every takeover is closed when the runtime drains', async () => {
  const {runtime, log} = harness({BROWSER_LIVE_MS: '5000'});
  await runtime.beginLive({url: 'https://example.com/a'});
  await runtime.close();
  assert.equal(runtime.liveIds().length, 0);
  assert.ok(log.some(entry => entry[0] === 'live-close'), 'A drain disposes the signed-in context, not only the process.');
  await assert.rejects(runtime.beginLive({url: 'https://example.com/a'}), error => error.status === 503);
});

test('a takeover belongs to the workspace that opened it', async () => {
  const {runtime} = harness({BROWSER_LIVE_MS: '5000'});
  const live = await runtime.beginLive({url: 'https://example.com/a', requestId: 'req-a', openedBy: 'ada@a', workspaceId: 'ws-a'});
  assert.match(live.id, /^takeover-[0-9a-f-]{36}$/, 'The id is unguessable, not a counter.');
  assert.deepEqual(runtime.liveList({workspaceId: 'ws-b'}), [], 'Another workspace does not see the takeover.');
  assert.deepEqual(runtime.liveList({workspaceId: 'ws-a'}).map(entry => entry.id), [live.id]);
  // Another workspace cannot look at, act on or end it, and learns only "not found".
  assert.throws(() => runtime.assertLive(live.id, 'ws-b'), error => error.status === 404);
  await assert.rejects(runtime.liveView(live.id, {workspaceId: 'ws-b'}), error => error.status === 404);
  await assert.rejects(runtime.liveAct(live.id, {op: 'click', index: 1}, {workspaceId: 'ws-b'}), error => error.status === 404);
  await assert.rejects(runtime.endLive(live.id, {workspaceId: 'ws-b'}), error => error.status === 404);
  assert.equal(runtime.liveIds().length, 1, 'A refused end leaves the takeover open.');
  runtime.assertLive(live.id, 'ws-a');
  assert.equal((await runtime.liveView(live.id, {workspaceId: 'ws-a'})).title, 'Takeover');
  assert.equal((await runtime.endLive(live.id, {workspaceId: 'ws-a'})).requestId, 'req-a');
  await runtime.close();
});

test('the runtime reads a real page through a real browser', {skip: !findBrowser() && 'no browser installed', timeout: 60000}, async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html'});
    res.end('<title>Runtime</title><button id="go">Press me</button><p id="body">body text</p>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  // A loopback page on purpose, in a test: the default policy would refuse it.
  const before = process.env.AGENT_ALLOW_PRIVATE;
  process.env.AGENT_ALLOW_PRIVATE = '1';
  const runtime = createBrowserRuntime({env: {AGENT_BROWSER_ALLOWLIST: '127.0.0.1', BROWSER_IDLE_MS: '200'}, find: () => findBrowser()});
  try {
    assert.equal(runtime.available(), true);
    const page = await runtime.run({url});
    assert.equal(page.title, 'Runtime');
    assert.match(page.text, /body text/);
    assert.ok(page.elements.some(e => e.text === 'Press me'), `the controls came back: ${JSON.stringify(page.elements)}`);
    // The allowlist is checked before the browser is handed a URL.
    await assert.rejects(runtime.run({url: 'https://example.com/'}), /not in AGENT_BROWSER_ALLOWLIST/);
    // One process serves both pages, and each still gets a fresh context.
    const second = await runtime.run({url, steps: [{op: 'read', selector: '#body'}]});
    assert.equal(runtime.open, true, 'The warm process is reused.');
    assert.equal(second.actions[0].text, 'body text');
  } finally {
    await runtime.close();
    if (before === undefined) delete process.env.AGENT_ALLOW_PRIVATE;
    else process.env.AGENT_ALLOW_PRIVATE = before;
    server.close();
  }
});

test('by default a takeover has no clock: it stays open until the person hands back', async () => {
  const {runtime} = harness({});
  const live = await runtime.beginLive({url: 'https://example.com/a'});
  const entry = runtime.liveIds();
  assert.equal(entry.length, 1);
  assert.equal(runtime.liveTimed?.(live.id), false, 'no idle timer and no hard cap unless BROWSER_LIVE_MS or BROWSER_LIVE_MAX_MS is set');
  await runtime.endLive(live.id);
  await runtime.close();
});

test('a takeover whose first view fails closes its page and frees the slot', async () => {
  const closed = [];
  let opened = 0;
  const runtime = createBrowserRuntime({
    env: env({BROWSER_LIVE_MS: '5000'}),
    find: () => '/usr/bin/chrome',
    start: async () => ({
      open: async url => {
        const n = (opened += 1);
        const page = {url, title: 'T', text: 't', elements: [], elementCount: 0, blockedRequests: 0};
        return {
          view: async () => { if (n === 1) throw new Error('The page went away.'); return page; },
          act: async () => ({ok: true}),
          page: async () => page,
          close: async () => { closed.push(n); if (n === 1) throw new Error('already gone'); },
        };
      },
      close: async () => {},
    }),
  });
  await assert.rejects(runtime.beginLive({url: 'https://example.com/a', lane: A}), /went away/);
  assert.deepEqual(closed, [1], 'the half-open page is closed (and a close that throws changes nothing)');
  assert.deepEqual(runtime.liveIds(), [], 'it is not left in the list of open takeovers');
  const next = await runtime.beginLive({url: 'https://example.com/b', lane: B});
  assert.match(next.id, /^takeover-/, 'a second takeover is not refused for the first one\'s leaked slot');
  await runtime.endLive(next.id);
  await runtime.close();
});
