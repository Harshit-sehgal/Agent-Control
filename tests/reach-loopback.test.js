// This machine is allowed for a saved provider or MCP server (a local model), in every spelling of loopback: the
// IPv4-mapped form too, which `URL` normalises to hex (`[::ffff:127.0.0.1]` becomes `[::ffff:7f00:1]`).
import test from 'node:test';
import assert from 'node:assert/strict';
import {assertLocalOrPublic} from '../src/reach-guard.js';

test('IPv4-mapped loopback counts as this machine, in its normalised form; a mapped private address does not', async t => {
  const before = process.env.AGENT_ALLOW_PRIVATE;
  delete process.env.AGENT_ALLOW_PRIVATE;
  t.after(() => { if (before === undefined) delete process.env.AGENT_ALLOW_PRIVATE; else process.env.AGENT_ALLOW_PRIVATE = before; });
  assert.equal(new URL('http://[::ffff:127.0.0.1]:11434/').hostname, '[::ffff:7f00:1]', 'the spelling the guard is handed');
  for (const url of ['http://127.0.0.1:11434/', 'http://[::1]:11434/', 'http://[::ffff:127.0.0.1]:11434/', 'http://[::ffff:7f00:1]/', 'http://[0:0:0:0:0:ffff:7f00:2]/'])
    await assert.doesNotReject(assertLocalOrPublic(url), url);
  for (const url of ['http://[::ffff:10.0.0.1]/', 'http://[::ffff:a9fe:a9fe]/', 'http://10.0.0.1/', 'http://[fe80::1]/'])
    await assert.rejects(assertLocalOrPublic(url), /private or local network/, url);
});
