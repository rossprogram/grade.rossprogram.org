// Regenerate public/favicon.svg: the "g" of Courier Prime Bold (the site-name face) as
// outlines, black with a white outline so it shows on light and dark tabs.
// The PNG and ICO sizes are rendered from it (see the commit that added this).
import { readFileSync, writeFileSync } from 'node:fs';
import opentype from 'opentype.js';

const font = opentype.parse(readFileSync(new URL('../../../node_modules/@fontsource/courier-prime/files/courier-prime-latin-700-normal.woff', import.meta.url)).buffer);
const glyph = font.charToGlyph('g');
const path = glyph.getPath(0, 0, 1000); // 1000 units per em, baseline at y=0
const bb = path.getBoundingBox();
const w = bb.x2 - bb.x1, h = bb.y2 - bb.y1;
const stroke = 0.09 * Math.max(w, h); // white outline, drawn outside the black
const side = Math.max(w, h) + 2 * stroke;
const dx = (side - w) / 2 - bb.x1, dy = (side - h) / 2 - bb.y1;
const d = glyph.getPath(dx, dy, 1000).toPathData(1);
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side.toFixed(0)} ${side.toFixed(0)}">
  <title>grade</title>
  <path d="${d}" fill="#111" stroke="#fff" stroke-width="${(2 * stroke).toFixed(0)}" stroke-linejoin="round" paint-order="stroke"/>
</svg>
`;
writeFileSync(new URL('../public/favicon.svg', import.meta.url), svg);
console.log('glyph box', w.toFixed(0), 'x', h.toFixed(0), '| svg side', side.toFixed(0), '| bytes', svg.length);
