// Spec §7.4: `look` returns a JPEG at most 1280 wide, `images` lists up to 12 main images, at most 4 images a turn go to
// a model, and a signed-in account's page is off unless a goal's ceiling allows it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mainImages, maySee, lookImage, imagesForHandoff, MAX_IMAGES_LISTED, MAX_IMAGES_A_TURN, LOOK_MAX_WIDTH} from '../agent/page-fetch.mjs';

const page = `
  <img src="/logo.png" alt="Logo">
  <img srcset="/small.jpg 320w, /large.jpg 1280w" src="/placeholder.gif" alt="Hero">
  <img data-src="https://cdn.good.test/photo.png" alt="Photo">
  <img src="data:image/gif;base64,AAAA" alt="inline">
  <img src="/logo.png" alt="Logo again">`;

test('the main images are absolute, in order, de-duplicated, and skip inline data', () => {
  const images = mainImages(page, 'https://good.test/a');
  assert.deepEqual(images.map(i => i.url), ['https://good.test/logo.png', 'https://good.test/large.jpg', 'https://cdn.good.test/photo.png']);
  assert.equal(images[1].alt, 'Hero');
  assert.equal(images[1].url, 'https://good.test/large.jpg', 'the largest srcset entry wins over its placeholder');
  assert.equal(MAX_IMAGES_LISTED, 12);
  // A page with more than twelve images lists twelve.
  const many = Array.from({length: 20}, (_, i) => `<img src="/p${i}.png">`).join('');
  assert.equal(mainImages(many, 'https://good.test').length, 12);
});

test('a signed-in account\'s page is not seen unless the goal\'s ceiling allows it', () => {
  assert.deepEqual(maySee({look: true}, {}), {look: true, images: false});
  const refused = maySee({look: true, images: true}, {account: 'a1'});
  assert.equal(refused.look, false);
  assert.equal(refused.images, false);
  assert.match(refused.refused, /private data/);
  // The ceiling is the one thing that turns it on.
  assert.deepEqual(maySee({look: true}, {account: 'a1', allowSignedIn: true}), {look: true, images: false});
  // Asking for neither costs nothing.
  assert.deepEqual(maySee({}, {account: 'a1'}), {look: false, images: false});
});

test('a look image is a JPEG at most 1280 wide, and one over 5 MB is named not sent', () => {
  assert.equal(LOOK_MAX_WIDTH, 1280);
  const out = lookImage({data: 'AAAA', width: 4000});
  assert.equal(out.type, 'image/jpeg');
  assert.equal(out.width, 1280, 'scaled to the widest a model is given');
  assert.equal(out.tooBig, undefined);
  const big = lookImage({data: Buffer.alloc(6 * 1024 * 1024)});
  assert.equal(big.tooBig, true);
  assert.match(big.note, /larger than 5 MB/);
  // A PNG stays a PNG.
  assert.equal(lookImage({data: 'AAAA', type: 'image/png'}).type, 'image/png');
});

test('at most four images go on a handoff, within the turn\'s byte budget', () => {
  assert.equal(MAX_IMAGES_A_TURN, 4);
  const one = {size: 1024};
  assert.equal(imagesForHandoff([one, one, one, one, one]).length, 4, 'four, not five');
  // Bytes in all are bounded, and one image over 5 MB is skipped rather than breaking the budget.
  const huge = {size: 6 * 1024 * 1024};
  const within = imagesForHandoff([one, huge, one]);
  assert.equal(within.length, 2);
  const twoBig = [{size: 8 * 1024 * 1024}, {size: 8 * 1024 * 1024}];
  assert.deepEqual(imagesForHandoff(twoBig), [], 'two that would pass 15 MB in all are left out');
});

test('the three new read fields survive the request validator, and nothing else does', async () => {
  const {validateBrowserRequest} = await import('../shared/bot-browser.js');
  const out = validateBrowserRequest({url: 'https://good.test/a', look: true, images: true, render: true, account: 'a1', device: 'pc-1'});
  assert.equal(out.look, true);
  assert.equal(out.images, true);
  assert.equal(out.render, true);
  // A model's block can never name an account or a device: those come from the bot record.
  assert.equal(out.account, undefined);
  assert.equal(out.device, undefined);
  // And a non-true value is not a request to see anything.
  assert.equal(validateBrowserRequest({url: 'https://good.test/a', look: 'yes'}).look, undefined);
});
