/** A bot appends a line to its goal's notebook (spec §9.1: "one notebook per goal every team role may append to and
 * read"). The `note` primitive is one of the six a reply may carry; the bot names the line it wants kept, and the
 * server writes it through the same `addNote` the owner's form uses.
 *
 * Two rules shape it:
 *  - the line is plain text, cut to a sensible length, so a notebook line is one line and not a document;
 *  - a bot in a run that has read outside content writes an outside-marked line (`fromOutside`), and a marked line can
 *    never approve, grant or auto-apply anything. That is what makes a stranger's words safe to keep.
 *
 * Pure and browser-safe; the block grammar is the shared one in `reply-blocks.js`.
 */
import {cleanText} from './core.js?v=f95e51a2a7';
import {controlFence} from './reply-blocks.js?v=f95e51a2a7';

/** The longest line a notebook keeps. One line the team can scan beats a page nobody reads. */
export const MAX_NOTE_CHARS = 500;

/** What a bot is told about the notebook, so it knows the block exists and what it is for. */
export const NOTE_RULE = 'You can add one line to your goal\'s notebook when it is worth the whole team knowing later: a decision, a number that took work to find, where something stands. Put it in a ```note block as {"text":"..."}, one short line (at most 500 characters). Do not use it for chat, for a question, or to repeat what the owner just said. A line you write after reading outside pages is kept as outside text, so keep opinions about a stranger\'s words out of it.';

/** The lines a reply asks to keep, in order. A block that is not JSON, or carries no usable text, is skipped: a
 * malformed block never writes a half-sentence into the notebook. */
export function parseNoteBlocks(output) {
  const notes = [];
  for (const match of String(output ?? '').matchAll(controlFence('note'))) {
    const raw = String(match[1] ?? '').trim();
    let text = null;
    // Valid JSON is authoritative: `{"text":"   "}` asks for an empty line, which is not a line, and must not fall back to
    // writing the JSON itself into the notebook.
    try {
      const parsed = JSON.parse(raw);
      text = cleanText(parsed?.text ?? parsed?.line ?? '', MAX_NOTE_CHARS).trim();
    } catch { text = null; }
    // A block that is not JSON at all is still one the bot wrote; its own words are the line, cut the same way. That
    // keeps a slightly-off block useful rather than silent.
    if (text === null) text = cleanText(raw, MAX_NOTE_CHARS).trim();
    if (text) notes.push(text);
  }
  return notes;
}

/** The reply without its `note` blocks, so the chat shows the bot's sentence and the block is not printed raw. */
export function stripNoteBlocks(output) {
  return String(output ?? '').replace(controlFence('note'), '').replace(/\n{3,}/g, '\n\n').trim();
}

/** How many lines one reply may keep. A reply that dumps its whole working is not a notebook. */
export const MAX_NOTES_PER_REPLY = 3;

/** The lines this reply may keep, at most `MAX_NOTES_PER_REPLY`, de-duplicated. */
export const notesToKeep = output => [...new Set(parseNoteBlocks(output))].slice(0, MAX_NOTES_PER_REPLY);
