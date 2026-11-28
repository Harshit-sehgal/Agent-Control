/** Reading a page without a browser.
 *
 * When this computer has no Chrome, Chromium or Edge, a page is still read by a
 * plain fetch. The HTML is turned into the shape the browser returns (title,
 * readable text and links) so the bot sees the same thing either way; only
 * clicking and typing need a real browser.
 */
const MAX_TEXT = 60000;
const MAX_LINKS = 40;
const ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…', rupee: '₹'};

const decode = text => String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
  if (code[0] === '#') {
    const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    try { return String.fromCodePoint(n); } catch { return whole; }
  }
  return ENTITIES[code.toLowerCase()] ?? whole;
});
const words = html => decode(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/** A JSON string's text: its \u escapes and \" read back, then any HTML entities. */
const jsonText = text => { try { return decode(JSON.parse(`"${text}"`)); } catch { return decode(text); } };
/** YouTube draws its results from data in a script, so the page's words are empty without a browser.
 * The videos are read from that data: title, channel, views and length, each with its watch link. */
function youtubeVideos(source) {
  const parts = source.split('"videoRenderer":{"videoId":"').slice(1);
  const field = (part, name, inner) => new RegExp(`"${name}":\\{${inner}"((?:[^"\\\\]|\\\\.)*)"`).exec(part)?.[1];
  return parts.slice(0, MAX_LINKS).map(part => {
    const id = /^[\w-]{6,20}/.exec(part)?.[0];
    const title = field(part, 'title', '"runs":\\[\\{"text":');
    if (!id || !title) return null;
    const bits = [field(part, 'longBylineText', '"runs":\\[\\{"text":'), field(part, 'viewCountText', '"simpleText":'), field(part, 'lengthText', '"simpleText":'), field(part, 'publishedTimeText', '"simpleText":')].filter(Boolean).map(jsonText);
    return {title: jsonText(title), url: `https://www.youtube.com/watch?v=${id}`, line: [jsonText(title), ...bits].join(' · ')};
  }).filter(Boolean);
}

/** `html` from `url` as {title, text, links}. The main article when the page marks one, else the body. */
export function readableHtml(html, url) {
  const source = String(html || '');
  const title = words(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(source)?.[1] || '') || null;
  let host = ''; try { host = new URL(url).hostname; } catch {}
  if (/(^|\.)youtube\.com$/.test(host)) {
    const videos = youtubeVideos(source);
    if (videos.length) return {title: title || 'YouTube results', text: videos.map((v, i) => `${i + 1}. ${v.line}`).join('\n').slice(0, MAX_TEXT), links: videos.map(v => ({text: v.title.slice(0, 100), url: v.url}))};
  }
  // Menus, headers, footers and sidebars are not the page's words; leaving them out keeps the text budget for the article.
  const clean = source.replace(/<(script|style|noscript|svg|template|nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(div|ul)\b[^>]*\b(?:role="navigation"|class="[^"]*\b(?:vector-menu|interlanguage|navbox|mw-jump-link)\b[^"]*")[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const main = /<(main|article)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(clean)?.[2];
  const body = /<body\b[^>]*>([\s\S]*?)(?:<\/body>|$)/i.exec(clean)?.[1] ?? clean;
  const chosen = main && words(main).length > 400 ? main : body;
  // Block ends become spaces so words from two paragraphs never run together.
  const text = words(chosen.replace(/<\/(p|div|li|h[1-6]|tr|section|article|br)>|<br\s*\/?>/gi, ' ')).slice(0, MAX_TEXT);
  const links = [], seen = new Set();
  // Links come from the main region whenever the page marks one, as the browser reads them.
  for (const m of (main ?? body).matchAll(/<a\b[^>]*\bhref\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi)) {
    let href; try { href = new URL(decode(m[2]), url).href; } catch { continue; }
    const label = words(m[3]);
    if (!/^https?:/.test(href) || label.length < 4 || seen.has(href)) continue;
    seen.add(href);
    links.push({text: label.slice(0, 100), url: href.slice(0, 300)});
    if (links.length >= MAX_LINKS) break;
  }
  return {title, text, links};
}

/** How a plain read names itself. Sites that turn automated browsers away
 * (Wikimedia among them) ask automated clients to say what they are. */
export const PLAIN_AGENT = 'AgentControl/1.0 (personal assistant reading a page for its owner; local-first)';

/** A page that is the site turning this browser away, not the page asked for. */
const AWAY_TITLE = /^(?:wikimedia error|access denied|403\b|forbidden|too many requests|429\b|request blocked|you have been blocked)/i;
const AWAY_TEXT = /^(?:error\s+)?(?:429\s+)?too many requests\b/i;
export function turnedAway(page) {
  if (!page) return false;
  const title = String(page.title || '').trim(), text = String(page.text || '').trim();
  return AWAY_TITLE.test(title) || (!title && AWAY_TEXT.test(text)) || (/error$/i.test(title) && AWAY_TEXT.test(text));
}

/** The read to keep: the browser's, unless it came back nearly empty (a page drawn by scripts it did not
 * finish, such as YouTube's results) and a plain read found more words without being turned away. */
export function preferRead(seen, plain) {
  const length = page => String(page?.text || '').trim().length;
  if (length(seen) >= 300 || !plain || turnedAway(plain) || length(plain) <= length(seen) * 2) return seen;
  return plain;
}

/** Whether a page the browser answered is read once more by a plain, cookieless fetch: it was turned away, or came
 * back under 300 characters, and the task is a plain read. Never for a task with steps (a plain read only reads), and
 * never for a page read as a browser account: a cookieless read shows the page signed out and would be passed off as
 * the account's, so the browser's own answer stands. */
export function plainFallback(task, seen) {
  const payload = task?.payload;
  if (payload?.account || payload?.steps?.length) return false;
  return turnedAway(seen) || String(seen?.text || '').trim().length < 300;
}

/* ---------- content types (spec §7.2) ---------- */

/** The most a PDF may be before it is named rather than fetched. */
export const PDF_MAX_BYTES = 20 * 1024 * 1024;
/** The most an image may be to be handed to a model. */
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** A response's content type, lower-cased and without its parameters. */
export function contentTypeOf(res) {
  const raw = res?.headers?.['content-type'] ?? res?.headers?.['Content-Type'] ?? '';
  return String(raw).split(';')[0].trim().toLowerCase();
}

export const isPdf = res => contentTypeOf(res) === 'application/pdf';

/** What a body is, from its content type. A server that says nothing is treated as HTML, which is what it usually is. */
export function kindOf(res) {
  const type = contentTypeOf(res);
  if (type === 'application/pdf' || type === 'application/x-pdf') return 'pdf';
  if (type.startsWith('image/')) return 'image';
  if (type === 'application/json' || type.endsWith('+json')) return 'json';
  if (type === 'text/csv' || type === 'application/csv') return 'csv';
  if (type === 'text/markdown' || type === 'text/x-markdown') return 'markdown';
  if (type.startsWith('text/plain') || type === 'application/xml' || type.endsWith('+xml')) return 'text';
  return 'html';
}

/** A body as the shape a browser read returns: `{kind, title, text, links, image?}`.
 *
 * JSON, plain text, CSV and Markdown are handed on as their own text (spec §7.2); a PDF is turned to text where `pdftotext`
 * is installed, and named clearly where it is not; an image comes back as an image for the model. Only HTML goes through
 * the article extractor. `tools.pdftotext` is the resolved binary, or null; `tools.run` runs it.
 */
export function readableBody(body, url, res, {pdftotext = null, run = null} = {}) {
  const kind = kindOf(res);
  const text = typeof body === 'string' ? body : '';
  const bytes = Number(res?.headers?.['content-length'] ?? 0);
  if (kind === 'pdf') {
    if (bytes > PDF_MAX_BYTES) return {kind, title: null, text: `That file is a PDF of more than 20 MB (${Math.round(bytes / 1048576)} MB), so it was not read. Ask the owner for a smaller copy or a link to it.`, links: []};
    const name = (() => { try { return new URL(url).pathname.split('/').pop() || 'the file'; } catch { return 'the file'; } })();
    if (!pdftotext || typeof run !== 'function') return {kind, title: null, text: `That address is a PDF ("${name}"). This computer has no PDF reader installed, so its pages were not read.`, links: []};
    try {
      const out = run({body: text, url});
      const pages = (out.match(/\f/g) || []).length + 1;
      return {kind, title: name, text: String(out).slice(0, MAX_TEXT), links: [], pages};
    } catch {
      return {kind, title: null, text: `That address is a PDF ("${name}"), but its pages could not be read.`, links: []};
    }
  }
  if (kind === 'image') {
    if (bytes > IMAGE_MAX_BYTES) return {kind, title: null, text: `That address is an image larger than 5 MB, so it was not read.`, links: []};
    return {kind, title: null, text: `That address is an image (${contentTypeOf(res)}). It is handed to the model as an image when the app asks for it.`, links: [], image: {type: contentTypeOf(res)}};
  }
  if (kind === 'json') {
    // Pretty-printed when it is valid and small enough to read, so a model sees the shape rather than one long line.
    let shown = text;
    try { const value = JSON.parse(text); if (text.length <= 200000) shown = JSON.stringify(value, null, 2); } catch { /* not valid JSON: hand it on as it came */ }
    return {kind, title: null, text: shown.slice(0, MAX_TEXT), links: []};
  }
  if (kind === 'text' || kind === 'csv' || kind === 'markdown') return {kind, title: null, text: text.slice(0, MAX_TEXT), links: []};
  const page = readableHtml(text, url);
  return {kind: 'html', title: page.title, text: page.text, links: page.links};
}

/* ---------- redirects (spec §7.3) ---------- */

/** The most redirect hops one read follows. */
export const MAX_REDIRECTS = 5;

/** A refusal while following a redirect: a host off the allowlist, a private address, a bad `Location`, or a chain too
 * long. It is thrown rather than returned, so a caller cannot mistake a refusal for a page. */
export class RedirectRefused extends Error {
  constructor(message) { super(message); this.name = 'RedirectRefused'; this.status = 409; }
}

/** The private, loopback, link-local and metadata ranges, so a hop into one is refused before it is requested. Mirrors
 * `agent/net-guard.mjs`'s rule at the point a redirect decides. */
function privateAddress(address) {
  const a = String(address ?? '');
  if (!a) return false;
  if (a.includes(':')) {
    const low = a.toLowerCase();
    return low === '::1' || low.startsWith('fe80') || low.startsWith('fc') || low.startsWith('fd') || low === '::' || low.startsWith('::ffff:');
  }
  const [x, y] = a.split('.').map(Number);
  return x === 0 || x === 10 || x === 127 || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127);
}

/** Follow a redirect chain, checking every hop before it is requested: the host against the allowlist, then the address
 * against the private-network guard (`resolve` answers the checked address, as `resolvePublicAddress` does). Returns
 * `{finalUrl, res, hops}`; throws `RedirectRefused` when a hop is not allowed. `get(url)` performs one request. */
export async function followRedirect(get, url, {allow = () => false, resolve} = {}) {
  let current = url, hops = 0;
  for (;;) {
    const res = await get(current);
    if (!(res.status >= 300 && res.status < 400)) return {finalUrl: current, res, hops};
    // A 3xx with no `Location` is a broken redirect, not a page: following nothing would hand a model an empty result.
    if (!res.headers?.location) throw new RedirectRefused('That address redirected nowhere, so it was not followed.');
    if (hops >= MAX_REDIRECTS) throw new RedirectRefused(`That address redirected more than ${MAX_REDIRECTS} times, so it was not followed.`);
    let next;
    try { next = new URL(res.headers.location, current); } catch { throw new RedirectRefused('That address redirected somewhere that is not an address, so it was not followed.'); }
    if (!/^https?:$/.test(next.protocol)) throw new RedirectRefused(`That address redirected to ${next.protocol}, which is not a web address, so it was not followed.`);
    if (!allow(next.hostname)) throw new RedirectRefused(`${next.hostname} redirected there, but ${next.hostname} is not in AGENT_BROWSER_ALLOWLIST, so it was not followed.`);
    // The same guard a first read gets: one lookup, every address checked, and the connection pinned to the checked one.
    if (typeof resolve === 'function') {
      let checked;
      try { checked = await resolve(next.href); } catch (error) { throw new RedirectRefused(`${next.hostname} redirected to an address that is not public: ${error.message}`); }
      const address = String(checked?.address ?? '');
      if (!address) throw new RedirectRefused(`${next.hostname} redirected to an address that could not be checked, so it was not followed.`);
      if (privateAddress(address)) throw new RedirectRefused(`${next.hostname} redirected to a private or link-local address (${address}), so it was not followed.`);
    }
    current = next.href;
    hops += 1;
  }
}

/* ---------- seeing a page (spec §7.4) ---------- */

/** The most images one `images: true` read lists, and the most a turn may hand a model. */
export const MAX_IMAGES_LISTED = 12;
export const MAX_IMAGES_A_TURN = 4;
/** The widest a `look` screenshot may be: a page picture wider than this is scaled down before a model sees it. */
export const LOOK_MAX_WIDTH = 1280;

/** The addresses of the page's main images, in order, from the raw HTML. Absolute, http(s) only, de-duplicated, and an
 * image-sized `srcset` entry is preferred over the placeholder it usually sits beside. */
export function mainImages(source, url, {limit = MAX_IMAGES_LISTED} = {}) {
  const html = String(source || '');
  const out = [], seen = new Set();
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    const attr = name => new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, 'i').exec(tag)?.[2] ?? null;
    const srcset = attr('srcset');
    // A `srcset` names several widths; the last is usually the largest.
    const fromSet = srcset ? srcset.split(',').map(s => s.trim().split(/\s+/)[0]).filter(Boolean).at(-1) : null;
    const raw = fromSet || attr('src') || attr('data-src') || '';
    if (!raw || /^data:/i.test(raw)) continue;
    let href; try { href = new URL(raw, url).href; } catch { continue; }
    if (!/^https?:/i.test(href) || seen.has(href)) continue;
    seen.add(href);
    out.push({url: href, alt: String(attr('alt') || '').slice(0, 200)});
    if (out.length >= limit) break;
  }
  return out;
}

/** Whether a read asked to see the page: `look` (a picture) or `images` (the main images). A signed-in account's page is
 * off by default, because a screenshot sends private data to the model provider (spec §7.4); `allowSignedIn` is the
 * goal's ceiling, and it is the only thing that turns it on. */
export function maySee({look = false, images = false} = {}, {account = null, allowSignedIn = false} = {}) {
  if (!look && !images) return {look: false, images: false};
  if (account && !allowSignedIn) return {look: false, images: false, refused: 'A picture of a signed-in page would send private data to the model provider, so this goal\'s ceilings keep it off.'};
  return {look: Boolean(look), images: Boolean(images)};
}

/** A `look` screenshot as a model sees it: its bytes and type, with the width it will be shown at. The caller captures
 * the page; this decides the shape and enforces the width. */
export function lookImage({data, type = 'image/jpeg', width = null} = {}, {maxWidth = LOOK_MAX_WIDTH} = {}) {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'base64') : data;
  const size = bytes?.length ?? 0;
  return {
    type: type === 'image/png' ? 'image/png' : 'image/jpeg',
    data: typeof data === 'string' ? data : Buffer.from(bytes ?? []).toString('base64'),
    size,
    width: Number.isFinite(width) ? Math.min(Number(width), maxWidth) : null,
    maxWidth,
    ...(size > IMAGE_MAX_BYTES ? {tooBig: true, note: 'That picture is larger than 5 MB, so it was not handed to the model.'} : {}),
  };
}

/** How many of a turn's images may go on to a handoff: at most 4, and only those that fit the byte budget in all. */
export function imagesForHandoff(images, {limit = MAX_IMAGES_A_TURN, totalBytes = 15 * 1024 * 1024} = {}) {
  const kept = [];
  let bytes = 0;
  for (const image of images || []) {
    if (kept.length >= limit) break;
    const size = Number(image?.size) || 0;
    if (size > IMAGE_MAX_BYTES) continue;
    if (bytes + size > totalBytes) continue;
    bytes += size;
    kept.push(image);
  }
  return kept;
}
