// The icons of the 構成図, one for each kind of node. Drawn for warifuri: plain strokes in a box
// of 24, white on the tile of the kind (app.css). None is taken from an icon set.

import { s } from './ui.js';

const DRAWN = {
  internet: ['M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18', 'M3 12h18', 'M12 3c-5 5-5 13 0 18', 'M12 3c5 5 5 13 0 18'],
  router: ['M4 13h16v6H4z', 'M7.5 13V5', 'M16.5 13V5', 'M7.5 16h.01', 'M11 16h5.5'],
  switch: ['M3 8h18v8H3z', 'M6.5 11v2', 'M10 11v2', 'M14 11v2', 'M17.5 11v2'],
  wifi: ['M3.5 10a12.5 12.5 0 0 1 17 0', 'M6.7 13.4a8 8 0 0 1 10.6 0', 'M9.6 16.6a3.8 3.8 0 0 1 4.8 0', 'M12 19.5h.01'],
  server: ['M4 4h16v7H4z', 'M4 13h16v7H4z', 'M7.5 7.5h.01', 'M7.5 16.5h.01', 'M12 7.5h4.5', 'M12 16.5h4.5'],
  vm: ['M3 4h18v12H3z', 'M8 20h8', 'M12 16v4', 'M9 7.5h6v5H9z'],
  container: ['M12 3l8 4.5v9L12 21l-8-4.5v-9z', 'M4 7.5l8 4.5l8-4.5', 'M12 12v9'],
  pc: ['M5 5h14v10H5z', 'M2.5 19h19'],
  phone: ['M7 3h10v18H7z', 'M11 18h2'],
  device: ['M9 3v5', 'M15 3v5', 'M6 8h12v3a6 6 0 0 1-12 0z', 'M12 17v4'],
  service: ['M7 18.5a4.2 4.2 0 0 1-.4-8.4a5.6 5.6 0 0 1 10.8 1.2a3.7 3.7 0 0 1-.4 7.2z'],
};

export const netIcon = (kind) => s('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
  ...(DRAWN[kind] ?? DRAWN.device).map((d) => s('path', { d })));
