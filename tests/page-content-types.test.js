// Spec §7.2: JSON, plain text, CSV and Markdown come back as text; a PDF is turned to text where `pdftotext` is installed
// (with a 20 MB cap) and named clearly where it is not; an image comes back as an image. Today every body goes through the
// HTML stripper, so a JSON feed returns empty text — the worst of both.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readableBody, contentTypeOf, isPdf, PDF_MAX_BYTES, kindOf} from '../agent/page-fetch.mjs';

const ok = body => ({status: 200, headers: {'content-type': 'text/html; charset=utf-8'}, body});

test('the content type is read from the header, lower-cased and without its parameters', () => {
  assert.equal(contentTypeOf({headers: {'content-type': 'application/json; charset=utf-8'}}), 'application/json');
  assert.equal(contentTypeOf({headers: {'Content-Type': 'TEXT/CSV'}}), 'text/csv');
  assert.equal(contentTypeOf({headers: {}}), '');
  assert.equal(contentTypeOf(null), '');
});

test('a JSON feed comes back as its own text, never stripped as HTML', () => {
  const body = '{"leads":[{"site":"acme.test","score":9}]}';
  const out = readableBody(body, 'https://api.example.test/leads', {headers: {'content-type': 'application/json'}});
  assert.equal(out.kind, 'json');
  assert.equal(out.title, null);
  // The text is the feed's own content, pretty-printed for a model to read: same values, not stripped to nothing.
  assert.deepEqual(JSON.parse(out.text), JSON.parse(body));
  // It is not run through the HTML stripper, which would have returned almost nothing.
  assert.match(out.text, /acme\.test/);
  // Valid JSON is also pretty-printed when it is small enough to read, so a model sees the shape.
  const pretty = readableBody('{"a":1}', 'https://x.test', {headers: {'content-type': 'application/json'}});
  assert.match(pretty.text, /"a": 1/);
});

test('plain text, CSV and Markdown come back unchanged', () => {
  for (const [type, body, kind] of [
    ['text/plain', 'line one\nline two', 'text'],
    ['text/csv', 'site,score\nacme.test,9', 'csv'],
    ['text/markdown', '# Title\n\nSome words.', 'markdown'],
  ]) {
    const out = readableBody(body, 'https://x.test/a', {headers: {'content-type': type}});
    assert.equal(out.kind, kind, type);
    assert.equal(out.text, body);
  }
});

test('HTML is still read as HTML, through the article extractor', () => {
  const out = readableBody('<html><head><title>The page</title></head><body><main><p>Hello there.</p></main></body></html>', 'https://x.test', {headers: {'content-type': 'text/html'}});
  assert.equal(out.kind, 'html');
  assert.equal(out.title, 'The page');
  assert.match(out.text, /Hello there\./);
  // No content type at all is treated as HTML: that is what a server sends when it does not say.
  assert.equal(readableBody('<p>Hi</p>', 'https://x.test', {headers: {}}).kind, 'html');
});

test('a PDF over 20 MB is named, not fetched, and one with no `pdftotext` is named with its pages', () => {
  assert.equal(PDF_MAX_BYTES, 20 * 1024 * 1024);
  assert.equal(isPdf({headers: {'content-type': 'application/pdf'}}), true);
  assert.equal(kindOf({headers: {'content-type': 'application/pdf'}}), 'pdf');
  // An oversized one is refused before any body is read.
  const big = readableBody('', 'https://x.test/big.pdf', {headers: {'content-type': 'application/pdf', 'content-length': String(PDF_MAX_BYTES + 1)}});
  assert.equal(big.kind, 'pdf');
  assert.match(big.text, /more than 20 MB/);
  assert.doesNotMatch(big.text, /<html>/i);
  // Without `pdftotext`, one clear line names the file.
  const noTool = readableBody('%PDF-1.4', 'https://x.test/guide.pdf', {headers: {'content-type': 'application/pdf'}}, {pdftotext: null});
  assert.match(noTool.text, /PDF/);
  assert.match(noTool.text, /guide\.pdf/);
});

test('an image comes back as an image, with its type, never as text', () => {
  const out = readableBody('', 'https://x.test/pic.png', {headers: {'content-type': 'image/png'}});
  assert.equal(out.kind, 'image');
  assert.equal(out.image?.type, 'image/png');
  assert.match(out.text, /image/i);
});
