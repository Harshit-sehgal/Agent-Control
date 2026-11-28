// Handoff §6.2 #43: `BROWSER_STATUS.signin` was a dead label. A page held for an account's sign-in is not `pending`, so the
// feed's quiet filter hid its card and the label was never rendered — the owner saw a page wait with no explanation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

test('#43: the sign-in label is reachable: the feed keeps a signin request card, and the entry can render it', () => {
  // The feed must not hide a held page the way it hides a finished one.
  const feed = read('shared/ui-feed.js');
  assert.match(feed, /\['pending', 'signin'\]\.includes/, 'a signin request is kept on screen');
  // The entry has the label, and it is not left out of the table.
  const conv = read('shared/ui-conversation.js');
  const table = /const BROWSER_STATUS = \{([^}]*)\}/.exec(conv)[1];
  assert.match(table, /signin: \['Waiting for you to sign in', 'warn'\]/);
  // A held page waits on its own card, so this one offers no Allow button of its own.
  assert.match(conv, /request\.status === 'signin' \? ''/, 'a held page has no acts of its own');
});
