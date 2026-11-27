// Spec §8.4: a typed answer decoded strictly (a mismatch runs once more, a second fails), conditions evaluated by code
// with no functions and no arithmetic (an unknown name or a type mismatch fails), and outside text quoted so it cannot
// close its own fence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {decodeAnswer, answerProblemLine, evalWhen, skippedLine, outsideQuote, ANSWER_TYPES, MAX_ANSWER_FIELDS, MAX_LIST_ITEMS} from '../shared/playbook-rules.js';

const step = {answer: {priority: {enum: ['low', 'high']}, count: 'integer', note: 'text', ok: 'yes/no', tags: {list: 'text'}}};
const good = '{"priority":"high","count":3,"note":"call them","ok":"yes","tags":["a","b"]}';

test('a well-typed answer decodes to its values', () => {
  const out = decodeAnswer(step, good);
  assert.equal(out.ok, true);
  assert.deepEqual(out.values, {priority: 'high', count: 3, note: 'call them', ok: 'yes', tags: ['a', 'b']});
  assert.deepEqual(out.problems, []);
  // A fenced reply with a sentence before it is still one object.
  const fenced = decodeAnswer(step, `Here you go.\n\`\`\`json\n${good}\n\`\`\``);
  assert.equal(fenced.ok, true);
  // A step with no declared fields accepts anything and reads nothing.
  assert.deepEqual(decodeAnswer({}, 'anything'), {ok: true, values: {}, problems: []});
});

test('a missing field, an extra field, a wrong type or an undeclared label is a problem, not a guess', () => {
  const missing = decodeAnswer(step, '{"priority":"high","count":3,"ok":"yes","tags":[]}');
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.problems, ['`note` is missing']);
  const extra = decodeAnswer(step, `${good.slice(0, -1)},"sneaky":1}`);
  assert.equal(extra.ok, false);
  assert.match(extra.problems[0], /`sneaky` is not one of the answer's fields/);
  const wrong = decodeAnswer(step, '{"priority":"high","count":"3","note":"x","ok":"yes","tags":[]}');
  assert.equal(wrong.ok, false);
  assert.match(wrong.problems[0], /`count` must be a whole number/);
  const label = decodeAnswer(step, '{"priority":"urgent","count":3,"note":"x","ok":"yes","tags":[]}');
  assert.equal(label.ok, false);
  assert.match(label.problems[0], /`priority` must be one of `low`, `high`/);
  const yesno = decodeAnswer(step, '{"priority":"high","count":3,"note":"x","ok":"maybe","tags":[]}');
  assert.match(yesno.problems[0], /`ok` must be yes or no/);
  // No object at all, or a broken one, is a mismatch.
  for (const text of ['', 'no object here', '{"priority":', '[]', 'null']) {
    const out = decodeAnswer(step, text);
    assert.equal(out.ok, false, JSON.stringify(text));
  }
});

test('a list checks its items, and an answer over the field cap is refused', () => {
  const list = {answer: {tags: {list: 'integer'}}};
  assert.equal(decodeAnswer(list, '{"tags":[1,2,3]}').ok, true);
  const bad = decodeAnswer(list, '{"tags":[1,"two"]}');
  assert.equal(bad.ok, false);
  assert.match(bad.problems[0], /`tags\[1\]` must be a whole number/);
  assert.equal(decodeAnswer(list, '{"tags":"one"}').ok, false);
  const many = {answer: Object.fromEntries(Array.from({length: MAX_ANSWER_FIELDS + 1}, (_, i) => [`f${i}`, 'text']))};
  assert.equal(decodeAnswer(many, '{}').ok, false);
  assert.equal(MAX_LIST_ITEMS, 100);
});

test('the problem line names the fields, and only five are listed', () => {
  assert.equal(answerProblemLine([]), '');
  assert.equal(answerProblemLine(['`count` must be a number']), 'The answer did not fit: `count` must be a number.');
  const many = Array.from({length: 7}, (_, i) => `problem ${i}`);
  assert.match(answerProblemLine(many), /and 2 more/);
  assert.equal(ANSWER_TYPES.length, 6);
});

test('a condition reads values, compares, and combines with and/or/not and brackets', () => {
  const values = {priority: 'high', count: 3, ok: true, name: 'Acme'};
  const yes = expr => assert.equal(evalWhen(expr, values).value, true, expr);
  const no = expr => assert.equal(evalWhen(expr, values).value, false, expr);
  yes("priority = 'high'");
  no("priority = 'low'");
  yes('count > 2');
  yes('count >= 3');
  no('count < 3');
  yes("priority = 'high' and count > 2");
  no("priority = 'low' or count > 99");
  yes("not priority = 'low'");
  yes("ok and count = 3");
  yes("(priority = 'high' or priority = 'low') and count >= 3");
  yes("name = 'Acme'");
  yes('ok = yes');
  no('ok = no');
});

test('a condition with an unknown name, a type mismatch or text ordering fails instead of quietly reading false', () => {
  const values = {priority: 'high', count: 3, ok: true};
  const bad = (expr, pattern) => { const out = evalWhen(expr, values); assert.equal(out.ok, false, expr); assert.match(out.error, pattern, expr); };
  bad('missing = 1', /`missing` is not a value/);
  bad("count = 'three'", /different types/);
  bad("priority < 'z'", /compares text/);
  bad('count', /not yes\/no/);
  bad('count + 1 > 2', /is not part of a condition/);
  bad('max(count) > 1', /`max` is not a value/);
  bad('(count = 3', /bracket is not closed/);
  bad('', /empty/);
  // `yes` is a value, not an identifier.
  assert.deepEqual(evalWhen('yes', {}), {ok: true, value: true});
  assert.deepEqual(evalWhen('no', {}), {ok: true, value: false});
});

test('a false condition leaves the skip line, and nothing else', () => {
  assert.equal(skippedLine('qualify'), 'skipped: `qualify` was not true');
});

test('outside text is quoted in a fence longer than any run inside it', () => {
  const plain = outsideQuote('hello');
  assert.match(plain, /^```outside data\nhello\n```$/);
  const tricky = outsideQuote('a ``` b ```` c');
  const fence = /^`+/.exec(tricky)[0];
  assert.equal(fence.length, 5, 'one longer than the longest run of four');
  assert.match(tricky, /`````outside data/);
  assert.ok(tricky.endsWith('`````'));
  // The value itself is untouched, so the model reads exactly what was there.
  assert.match(tricky, /a ``` b ```` c/);
  assert.match(outsideQuote('x', {label: 'a page'}), /^```a page/);
});
