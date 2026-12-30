// A computer's screen under the person's fingers: what part of it is in sight, what the fingers
// press (touch.js says what they mean), and what the phone's keyboard writes. The same for the
// Mac (page.js) and the Linux work machine (src/web/linux.js); how each of them is told is theirs.
//
// screen.rect(z)                  where the picture lies in the page while enlarged by z, or null
// screen.mouse(type, at, more, z) a mouse event at a point of the picture (0 to 1 each way)
// screen.key(name)                a letter, or esc, tab, left, up, right, down, back, enter

import { createTouch, keepIn, moved } from './touch.js';

const $ = (id) => document.getElementById(id);

export function createHands(screen) {
  const frames = (n, then) => { if (n) requestAnimationFrame(() => frames(n - 1, then)); else then(); };

  let live = false; // the screen is on the page
  const box = $('screen');
  const picture = $('picture');
  let view = { z: 1, x: 0, y: 0 };
  let wide = 0;
  let middle = { z: 1, at: { x: 0.5, y: 0.5 } }; // what is in the middle; the picture is gone by the time a cut is told

  // The picture as it lies in #screen when not enlarged.
  function pic() {
    const c = screen.rect(view.z);
    const p = picture.getBoundingClientRect();
    if (!c || !c.width) return { x: 0, y: 0, w: box.clientWidth, h: box.clientHeight };
    return { x: (c.left - p.left) / view.z, y: (c.top - p.top) / view.z, w: c.width / view.z, h: c.height / view.z };
  }
  function look(next) {
    view = keepIn(next, pic(), { w: box.clientWidth, h: box.clientHeight });
    picture.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.z})`;
    $('zoom').setAttribute('aria-pressed', String(view.z > 1.01));
    if (!live || !screen.rect(view.z)?.width) return;
    const p = pic();
    middle = { z: view.z, at: { x: ((box.clientWidth / 2 - view.x) / view.z - p.x) / p.w, y: ((box.clientHeight / 2 - view.y) / view.z - p.y) / p.h } };
  }
  // noVNC fits the screen into #picture. That stays as it is while the keyboard comes and
  // goes, and is made anew when the phone is turned.
  function layout() {
    const other = !typing() && view.z === 1 && picture.offsetHeight !== box.clientHeight;
    if (box.clientWidth !== wide || other || !live) {
      wide = box.clientWidth;
      view = { z: 1, x: 0, y: 0 };
      picture.style.transform = 'none';
      picture.style.width = `${wide}px`;
      picture.style.height = `${box.clientHeight}px`;
      requestAnimationFrame(() => requestAnimationFrame(() => look(view)));
      return;
    }
    look(view);
    if (pressed && document.body.classList.contains('typing')) show(pressed);
  }
  new ResizeObserver(layout).observe(box);

  // 拡大: as high as the window, around what was pressed last.
  $('zoom').addEventListener('click', () => {
    const p = pic();
    if (view.z > 1.01) return look({ z: 1, x: 0, y: 0 });
    look({ ...view, z: Math.max(2, box.clientHeight / p.h) });
    return show(pressed ?? { x: 0.5, y: 0.5 });
  });

  // Brings a point of the screen (0 to 1 each way) to the middle, as far as the edges allow.
  function show(at) {
    const p = pic();
    look({ z: view.z, x: box.clientWidth / 2 - (p.x + at.x * p.w) * view.z, y: box.clientHeight / 2 - (p.y + at.y * p.h) * view.z });
  }

  // ---- fingers ----

  let pressed = null; // where on the screen the last press was

  // Where on the picture (0 to 1 each way) a point of the page is. Null beside the picture.
  function place(p, edge = false) {
    const c = screen.rect(view.z);
    if (!c?.width) return null;
    let x = (p.x - c.left) / c.width;
    let y = (p.y - c.top) / c.height;
    if (!edge && (x < 0 || y < 0 || x > 1 || y > 1)) return null;
    x = Math.min(0.9999, Math.max(0, x));
    y = Math.min(0.9999, Math.max(0, y));
    return { x, y };
  }
  const mouse = (type, at, more) => screen.mouse(type, at, more, view.z);
  function press(p, buttons) {
    const at = place(p);
    if (!at) return;
    pressed = { x: at.x, y: at.y };
    mark(p, 'on');
    mouse('mousemove', at, { buttons: 0 });
    mouse('mousedown', at, { button: buttons === 2 ? 2 : 0, buttons });
    mouse('mouseup', at, { button: buttons === 2 ? 2 : 0, buttons: 0 });
  }
  function mark(p, how) {
    const spot = $('spot');
    const b = box.getBoundingClientRect();
    spot.style.left = `${p.x - b.left}px`;
    spot.style.top = `${p.y - b.top}px`;
    spot.className = '';
    void spot.offsetWidth; // so that the same mark starts again
    spot.className = how;
  }

  let dragging = false;
  const touch = createTouch({
    tap: (p) => press(p, 1),
    menu: (p) => press(p, 2),
    rest: (p) => mark(p, 'rest'),
    scroll: (p, dx, dy) => {
      const at = place(p);
      if (at) mouse('wheel', at, { deltaX: -dx, deltaY: -dy });
    },
    drag: (what, p) => {
      const at = place(p, true);
      if (!at) return;
      if (what === 'start') {
        dragging = Boolean(place(p));
        if (dragging) mouse('mousedown', at, { buttons: 1 });
      } else if (dragging) mouse(what === 'move' ? 'mousemove' : 'mouseup', at, { buttons: what === 'move' ? 1 : 0 });
      if (what === 'end') {
        dragging = false;
        $('spot').className = '';
      } else mark(p, 'rest');
    },
    view: (center, factor, dx, dy) => {
      const b = box.getBoundingClientRect();
      look(moved(view, { x: center.x - b.left, y: center.y - b.top }, factor, dx, dy));
    },
  });
  // Taken before noVNC, which would send a pinch on.
  const points = (e) => [...e.touches].map((t) => ({ x: t.clientX, y: t.clientY }));
  for (const [name, does] of Object.entries({
    touchstart: (e) => touch.start(points(e)), touchmove: (e) => touch.move(points(e)), touchend: (e) => touch.end(points(e)), touchcancel: () => touch.cancel(),
  })) {
    box.addEventListener(name, (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (live) does(e);
    }, { capture: true, passive: false });
  }
  // Safari's own pinch, which would enlarge the whole page.
  for (const name of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(name, (e) => e.preventDefault(), { passive: false });

  // ---- キーボード ----

  // What the phone's keyboard writes into a hidden field, sent letter by letter. Words made from
  // kana go once they are chosen.
  const typed = $('typed');
  const send = (text) => {
    for (const ch of text) screen.key(ch === '\n' ? 'enter' : ch);
  };
  // One letter stands in the field, so that the phone has something to delete.
  const reset = () => { typed.value = ' '; };
  const typing = () => document.activeElement === typed;
  $('keys').addEventListener('click', () => {
    if (typing()) return typed.blur();
    reset();
    return typed.focus({ preventScroll: true });
  });
  // The buttons leave the keyboard up.
  for (const b of [$('keys'), ...$('extra').children]) b.addEventListener('mousedown', (e) => e.preventDefault());
  for (const b of $('extra').children) b.addEventListener('click', () => screen.key(b.dataset.key));
  for (const name of ['focus', 'blur']) {
    typed.addEventListener(name, () => {
      const on = name === 'focus';
      typed.value = on ? ' ' : '';
      $('extra').hidden = !on;
      $('keys').setAttribute('aria-pressed', String(on));
      document.body.classList.toggle('typing', on);
    });
  }
  typed.addEventListener('input', (e) => {
    if (e.isComposing) return;
    if (e.inputType?.startsWith('delete')) screen.key('back');
    else send(typed.value.slice(1));
    reset();
  });
  typed.addEventListener('compositionend', () => {
    send(typed.value.slice(1));
    reset();
  });
  // The phone's keyboard lies over the page: the page is as high as what is left.
  const seen = window.visualViewport;
  const fit = () => {
    const covered = window.innerHeight - seen.height > 80;
    document.body.style.height = covered ? `${seen.height}px` : '';
    document.body.style.top = covered ? `${seen.offsetTop}px` : '';
  };
  seen?.addEventListener('resize', fit);
  seen?.addEventListener('scroll', fit);

  return {
    layout,
    look: () => look(view),
    // The screen came, or went.
    live(on) {
      live = on;
      $('zoom').disabled = $('keys').disabled = !on;
      if (!on) typed.blur();
    },
    // What is in sight, and to show it again after another connection. The screen is first fitted
    // into the page, and measured as it is drawn: enlarged by then, it would come out enlarged twice.
    where: () => ({ ...middle, pressed }),
    back(was) {
      pressed = was.pressed;
      frames(6, () => {
        if (!live) return;
        look({ ...view, z: was.z });
        if (was.z > 1) show(was.at);
      });
    },
  };
}
