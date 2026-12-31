// The Web screens on a phone: the page takes the whole screen, the script and the stylesheet
// agree on what a phone is, and no field is under 16px (Safari zooms the page in on those).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PHONE } from '../src/web/ui.js';
import { pageCsp } from '../src/server/web.mjs';

const read = (name) => fs.readFileSync(new URL(`../src/web/${name}`, import.meta.url), 'utf8');

test('the page loads phone.css after app.css and reaches the edges of the screen', () => {
  const html = read('app.html');
  assert.ok(html.indexOf('/web/app.css') < html.indexOf('/web/phone.css'));
  assert.match(html, /viewport-fit=cover/);
});

test('opened from the Home Screen, every screen is inside the app and begins below the haze', () => {
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.scope, '/', 'a tab outside it opens with the bars of a browser');
  assert.equal(manifest.display, 'standalone');
  assert.match(read('app.html'), /<link rel="manifest" href="\/web\/manifest\.webmanifest" crossorigin="use-credentials">/);
  assert.match(pageCsp(), /manifest-src 'self'/);
  assert.match(read('phone.css'), /@media \(display-mode: standalone\) and \(orientation: portrait\) \{\s*:root \{ --top: calc\(env\(safe-area-inset-top, 0px\) \+ 20px\); \}/);
});

test('phone.css and ui.js use the same condition', () => {
  assert.ok(read('phone.css').includes(`@media ${PHONE} {`));
});

test('fields are 16px on a phone', () => {
  assert.match(read('phone.css'), /input, textarea, select \{ font-size: 16px !important; \}/);
});

test('on a phone the dots behind and the glass of the menu are off, as they are slow to draw', () => {
  const css = read('phone.css');
  assert.match(css, /\.wf-dots \{ display: none; \}/);
  assert.match(css, /#wf-nav \{[^}]*backdrop-filter: none;/);
  assert.ok(!css.includes('blur('));
});

test('what scrolls on a phone ends above the tabs that float over it', () => {
  const css = read('phone.css');
  for (const cls of ['wf-page-scroll', 'wf-tk-main', 'wf-agenda', 'wf-grid-scroll', 'wf-set-main', 'wf-kn-main']) {
    assert.match(css, new RegExp(`\\.${cls} \\{[^}]*padding[^;}]*var\\(--under\\)`), cls);
  }
});

test('the screens that change places without a load name no fixed path of their own', () => {
  const swift = JSON.parse(/const SWIFT = (\[[^\]]*\])/.exec(read('app.js'))[1].replaceAll("'", '"'));
  assert.deepEqual(swift, ['calendar', 'tasks', 'server', 'desk', 'logins', 'settings']);
  // Read once as the script loads, the path would stay that of the first screen.
  for (const name of swift) assert.doesNotMatch(read(`pages/${name}.js`), /^const \w+ = location\./m, name);
});

test('a tab without its name in sight keeps it for a screen reader', () => {
  // Clipped, not display: none, which would take the name from a screen reader too.
  assert.match(read('phone.css'), /\.wf-tabs > \.wf-nav-item:not\(\[aria-current\]\) > span:not\(\[class\]\) \{ position: absolute;[^}]*clip-path: inset\(50%\)/);
});

test('the lengths and curves of the movements are written once, in phone.css', () => {
  const css = read('phone.css');
  const js = read('motion.js');
  const used = new Set([...js.matchAll(/'(--[te]-[a-z-]+)'/g), ...css.matchAll(/var\((--[te]-[a-z-]+)\)/g)].map((m) => m[1]));
  assert.ok(used.size >= 8);
  for (const name of used) assert.equal(css.split(`${name}: `).length - 1, 1, name);
  assert.doesNotMatch(js, /cubic-bezier|\d+ ?ms|duration: \d/);
});

test('nothing moves when the device asks for less motion', () => {
  assert.match(read('app.css'), /prefers-reduced-motion: reduce\) \{ \*, \*::before, \*::after \{ animation: none !important; transition: none !important; \} \}/);
  const js = read('motion.js');
  assert.match(js, /prefers-reduced-motion: reduce/);
  for (const fn of ['bringScreen', 'sendOff']) assert.match(js, new RegExp(`function ${fn}\\([^)]*\\) \\{[^}]*?!moves\\(\\)\\) return;`), fn);
  assert.match(read('app.js'), /small && moves\(\) \? seats/);
});
