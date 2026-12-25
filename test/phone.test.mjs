// The Web screens on a phone: the page takes the whole screen, the script and the stylesheet
// agree on what a phone is, and no field is under 16px (Safari zooms the page in on those).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PHONE } from '../src/web/ui.js';

const read = (name) => fs.readFileSync(new URL(`../src/web/${name}`, import.meta.url), 'utf8');

test('the page loads phone.css after app.css and reaches the edges of the screen', () => {
  const html = read('app.html');
  assert.ok(html.indexOf('/web/app.css') < html.indexOf('/web/phone.css'));
  assert.match(html, /viewport-fit=cover/);
});

test('phone.css and ui.js use the same condition', () => {
  assert.ok(read('phone.css').includes(`@media ${PHONE} {`));
});

test('fields are 16px on a phone', () => {
  assert.match(read('phone.css'), /input, textarea, select \{ font-size: 16px !important; \}/);
});
