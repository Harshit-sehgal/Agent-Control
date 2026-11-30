// Chrome is driven over --remote-debugging-pipe (DevTools on its fds 3 and 4), not a TCP port: no other local process
// can find and attach to the shared browser, which holds every account's live context.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {browserArgs, startBrowserSession} from '../agent/browser.mjs';

test('the Chrome command line opens DevTools on a pipe and on no port', () => {
  const args = browserArgs({profile: '/tmp/p', proxyPort: 9});
  assert.ok(args.includes('--remote-debugging-pipe'));
  assert.equal(args.some(a => a.startsWith('--remote-debugging-port')), false);
});

/** A stand-in for Chrome that speaks DevTools over fds 3 (commands in) and 4 (replies and events out), each message
 * ended by a NUL byte, as Chrome does. It answers Browser.getVersion, sends an event before a reply split across two
 * writes, and quits on Browser.close. */
const FAKE_CHROME = `#!${process.execPath}
const fs = require('fs');
const input = fs.createReadStream(null, {fd: 3}), out = fs.createWriteStream(null, {fd: 4});
let buf = '';
input.setEncoding('utf8');
input.on('data', chunk => {
  buf += chunk;
  for (let i; (i = buf.indexOf('\\0')) >= 0;) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.method === 'Browser.getVersion') {
      out.write(JSON.stringify({method: 'Target.targetCreated', params: {targetInfo: {targetId: 'T1'}}}) + '\\0');
      const reply = JSON.stringify({id: m.id, result: {product: 'FakeChrome/1'}}) + '\\0';
      out.write(reply.slice(0, 10)); setTimeout(() => out.write(reply.slice(10)), 20);
    } else if (m.method === 'Browser.close') { out.write(JSON.stringify({id: m.id, result: {}}) + '\\0', () => process.exit(0)); }
    else out.write(JSON.stringify({id: m.id, error: {message: 'not in this fake'}}) + '\\0');
  }
});
`;

test('a session talks to its browser over the pipe: replies, events and messages split across reads', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-pipe-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const bin = path.join(dir, 'chrome');
  fs.writeFileSync(bin, FAKE_CHROME, {mode: 0o755});
  const session = await startBrowserSession({binary: bin, profile: path.join(dir, 'profile')});
  try {
    assert.equal(session.dead, false);
    const heard = [];
    session.cdp.on('Target.targetCreated', params => heard.push(params.targetInfo.targetId));
    assert.deepEqual(await session.cdp.send('Browser.getVersion'), {product: 'FakeChrome/1'});
    assert.deepEqual(heard, ['T1'], 'the event before the reply was heard');
    await assert.rejects(session.cdp.send('Page.navigate', {url: 'about:blank'}), /not in this fake/);
  } finally { await session.close(); }
  assert.equal(session.dead, true, 'the pipe closing is the browser going away');
  await assert.rejects(session.cdp.send('Browser.getVersion'), /connection closed/);
});

test('a browser that exits before it answers is a clear error, not a hang', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-pipe-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const bin = path.join(dir, 'chrome');
  fs.writeFileSync(bin, `#!${process.execPath}\nconsole.error('no display');\nprocess.exit(5);\n`, {mode: 0o755});
  await assert.rejects(startBrowserSession({binary: bin, profile: null}), /exited before it was ready \(code 5\)\. no display/);
});
