// Handoff §6.2 #36: a run-less 1:1 chat with two pages handed page 1 twice. `capturedAll` joined every done peer's page,
// and the current request is one of those peers, so its own page came through the peer list and again as the fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SqliteStore} from '../src/sqlite-store.js';
import * as browser from '../src/bot-browser.js';

const at = () => new Date().toISOString();
// A finished request stores the page in `result.page` (what the join reads) and the same text in `result.text` (what
// `capturePageText` reads for the one whose result has just arrived).
const request = (id, page, over = {}) => ({
  id, status: 'done', kind: 'browser.capture', url: `https://example.test/${id}`, steps: [], botId: 'web', botName: 'Web',
  chatKey: 'web', groupId: 'home', depth: 0, via: 'agent', agentTaskIds: [], result: {page, text: page}, error: null,
  createdAt: at(), updatedAt: at(), ...over,
});

test('#36: two pages in one run-less chat hand page 1 once, not twice', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'twice-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const store = await new SqliteStore(path.join(dir, 'state.db'), path.join(dir, 'state.json')).init();
  await store.update(s => {
    s.groups = [{id: 'home', name: 'Home', description: '', bots: [{id: 'web', name: 'Web', instructions: 'x', settings: {}}]}];
    s.chats = {web: []};
    // Page 1 came back first and is done; page 2 is the one whose result arrives now. Their texts differ, as two real pages
    // do, so a duplicated page is visible.
    s.browserRequests = [request('r1', 'FIRST PAGE BODY'), request('r2', '', {status: 'dispatched'})];
  });
  const handed = [];
  const hooks = {continueRun: async (st, options) => { handed.push(options.page); }};
  // Page 2 comes back. `finishBrowserRequest` writes its page onto `result.page` inside the same update that reads the
  // peers, so by the time `capturedAll` joins the done peers this request is one of them — the duplication the handoff
  // describes. Its `text` is the same page, so the join picks it up a second time.
  const live = store.read().browserRequests.find(r => r.id === 'r2');
  await browser.finishBrowserRequest(store, live, {ok: true, result: {title: 'Two', text: 'SECOND PAGE BODY'}}, hooks);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(handed.length, 1, 'one turn is handed the pages');
  const page = handed[0];
  // Both pages are handed — that is the point of joining them — and each appears exactly once.
  assert.equal((page.match(/FIRST PAGE BODY/g) || []).length, 1, `page one once (got ${page})`);
  assert.equal((page.match(/SECOND PAGE BODY/g) || []).length, 1, `page two once (got ${page})`);
  // The order the owner saw: the page that was already back, then this one.
  assert.ok(page.indexOf('FIRST PAGE BODY') < page.indexOf('SECOND PAGE BODY'), 'the earlier page comes first');
});
