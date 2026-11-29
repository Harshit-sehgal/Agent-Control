// Spec §9.1: "one notebook per goal every team role may append to and read". The `note` block is how a role appends one
// line; the owner's own form and the stand-up read the same notebook.
import test from 'node:test';
import assert from 'node:assert/strict';
import {notesToKeep, parseNoteBlocks, stripNoteBlocks, MAX_NOTE_CHARS, MAX_NOTES_PER_REPLY, NOTE_RULE} from '../shared/notebook.js';

test('a `note` block becomes one line, and a malformed one keeps its own words', () => {
  assert.deepEqual(parseNoteBlocks('```note\n{"text":"Supplier A quotes 12% less than B."}\n```'), ['Supplier A quotes 12% less than B.']);
  // A block that is not JSON is still a line the bot wrote: it is kept as it stands, not dropped silently.
  assert.deepEqual(parseNoteBlocks('```note\nQuotes came back 12% apart.\n```'), ['Quotes came back 12% apart.']);
  // A block with no usable text is skipped rather than writing an empty line.
  assert.deepEqual(parseNoteBlocks('```note\n{"text":"   "}\n```'), []);
  assert.deepEqual(parseNoteBlocks('no block here'), []);
});

test('a line is cut to what a notebook keeps, and one reply keeps at most three', () => {
  const long = parseNoteBlocks(`\`\`\`note\n${JSON.stringify({text: 'x'.repeat(5000)})}\n\`\`\``);
  assert.equal(long[0].length, MAX_NOTE_CHARS);
  // Three is the cap, and repeats are dropped: a reply that dumps its working is not a notebook.
  const many = [1, 2, 3, 4].map(n => `\`\`\`note\n{"text":"line ${n}"}\n\`\`\``).join('\n');
  assert.deepEqual(notesToKeep(many), ['line 1', 'line 2', 'line 3']);
  assert.deepEqual(notesToKeep('```note\n{"text":"same"}\n```\n```note\n{"text":"same"}\n```'), ['same']);
  assert.equal(MAX_NOTES_PER_REPLY, 3);
});

test('the block leaves the chat text, and a reply with none is unchanged', () => {
  assert.equal(stripNoteBlocks('Done.\n```note\n{"text":"Kept."}\n```'), 'Done.');
  assert.equal(stripNoteBlocks('Just a sentence.'), 'Just a sentence.');
  // A note block is a control fence like every other, so the shared strip path removes it too.
  assert.match(NOTE_RULE, /```note/);
});
