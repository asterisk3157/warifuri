// The movements of a phone. Their lengths and curves are the --t-… and --e-… of phone.css, and
// nowhere else. Only place, size and opacity move, which costs little to draw, and what is
// pressed takes effect at once: nothing waits for a movement to end.

import { phone } from './ui.js';

const calm = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
export const moves = () => phone() && !calm?.matches;

const token = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const run = (el, frames, time, curve, more) => el.animate(frames, { duration: parseFloat(token(time)), easing: token(curve), ...more });

// Where the parts of the menu are now, even halfway through a movement, so that the ones drawn
// in their place can go on from there.
const parts = (nav) => [...nav.querySelectorAll('.wf-tabs > *, .wf-round')].map((el) => [el.classList.contains('wf-tabs-mark') ? 'mark' : el.classList.contains('wf-round-top') ? 'top' : el.pathname, el]);
export function seats(nav) {
  return new Map(parts(nav).map(([key, el]) => {
    const r = el.getBoundingClientRect();
    // Pressed, it is drawn smaller around its middle: its own left edge is worked out from there.
    return [key, { left: r.left + (r.width - el.offsetWidth) / 2, seen: r.width > 0, scale: getComputedStyle(el).scale, open: el.hasAttribute('aria-current') }];
  }));
}

export function slideMenu(nav, was) {
  // Read all, then move: a movement begun in between would make the browser lay out again.
  const now = parts(nav).map(([key, el]) => [el, was.get(key), el.getBoundingClientRect()]);
  for (const [el, old, r] of now) {
    if (!old || !r.width) continue;
    if (!old.seen) run(el, [{ opacity: 0 }, { opacity: 1 }], '--t-tab', '--e-fade');
    else if (Math.abs(old.left - r.left) > 0.5) run(el, [{ transform: `translateX(${old.left - r.left}px)` }, { transform: 'none' }], '--t-tab', '--e-in');
    if (old.scale !== 'none' && old.scale !== '1') run(el, [{ scale: old.scale }, { scale: '1' }], '--t-press', '--e-in');
    const name = el.matches('.wf-tabs > [aria-current]') && !old.open && el.querySelector('span');
    if (name) run(name, [{ opacity: 0 }, { opacity: 1 }], '--t-screen', '--e-fade');
  }
}

// Where a screen comes from: the side of its tab, デスク from below, 設定 from the left.
const ORDER = ['calendar', 'tasks', 'server'];
export function comesFrom(from, to) {
  if (to === 'desk') return [0, 1];
  if (from === 'desk') return [0, -1];
  if (to === 'settings') return [-1, 0];
  if (from === 'settings') return [1, 0];
  return [Math.sign(ORDER.indexOf(to) - ORDER.indexOf(from)), 0];
}

let coming = [];
export function stopScreen() {
  for (const a of coming) a.cancel();
  coming = [];
}
export function bringScreen(main, from, to) {
  stopScreen();
  if (!moves()) return;
  const [x, y] = comesFrom(from, to).map((n) => `${n * 18}px`);
  coming = [
    run(main, [{ transform: `translate(${x}, ${y})` }, { transform: 'none' }], '--t-screen', '--e-in'),
    run(main, [{ opacity: 0.45 }, { opacity: 1 }], '--t-screen-fade', '--e-fade'),
  ];
}

// Takes what is closed out of the page and lets it leave on its own, from where it is now: the
// page under it is drawn again, and can be pressed, at once.
function sendOff(el, to, time) {
  if (!el || !moves()) return;
  const { transform, opacity } = getComputedStyle(el);
  const top = el.scrollTop;
  el.inert = true;
  el.classList.add('wf-leaving');
  document.body.append(el);
  el.scrollTop = top;
  const leaving = run(el, [{ transform, opacity }, { transform, opacity, ...to }], time, '--e-out', { fill: 'forwards' });
  leaving.onfinish = leaving.oncancel = () => el.remove();
}
export function sendSheet() {
  sendOff(document.querySelector('#wf-main .wf-tk-veil'), { opacity: 0 }, '--t-sheet-out');
  sendOff(document.querySelector('#wf-main :is(.wf-sheet, .wf-tk-panel)'), { transform: 'translateY(100%)' }, '--t-sheet-out');
}
export const sendDialog = (layer) => sendOff(layer.firstElementChild, { opacity: 0 }, '--t-dialog-out');
