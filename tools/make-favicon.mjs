// Builds shared/favicon-32.png from the same geometry as shared/favicon.svg.
// Run: node tools/make-favicon.mjs
//
// The SVG is the primary icon. The PNG is the fallback for a browser or a
// context that does not read SVG icons. No dependencies: the PNG is written
// by hand with zlib from Node.

import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SIZE = 32;
const SCALE = SIZE / 16; // geometry is drawn in a 16 unit box
const SUBSAMPLES = 4;

const PLATE = [91, 91, 91];
const MARK = [246, 246, 246];
const RADIUS = 3.5;

const STROKE = 0.85; // half of the 1.7 stroke width in the SVG
const BOTTOM = 12.1;
const TOP = 8.2;
const ARCH = 2.2;

const stems = [
  [3.6, TOP, 3.6, BOTTOM],
  [8.0, TOP, 8.0, BOTTOM],
  [12.4, TOP, 12.4, BOTTOM],
];
const arches = [
  [5.8, TOP, ARCH],
  [10.2, TOP, ARCH],
];

function inRoundedRect(x, y) {
  const r = RADIUS;
  if (x < 0 || y < 0 || x > 16 || y > 16) return false;
  const cx = Math.min(Math.max(x, r), 16 - r);
  const cy = Math.min(Math.max(y, r), 16 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function nearSegment(px, py, x1, y1, x2, y2, half) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = dx * dx + dy * dy;
  let t = length === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / length;
  t = Math.min(1, Math.max(0, t));
  const nx = x1 + t * dx;
  const ny = y1 + t * dy;
  return (px - nx) ** 2 + (py - ny) ** 2 <= half * half;
}

function inMark(x, y) {
  for (const [x1, y1, x2, y2] of stems) {
    if (nearSegment(x, y, x1, y1, x2, y2, STROKE)) return true;
  }
  for (const [cx, cy, r] of arches) {
    if (y > cy) continue;
    const d = Math.hypot(x - cx, y - cy);
    if (Math.abs(d - r) <= STROKE) return true;
  }
  return false;
}

function sample(x, y) {
  if (!inRoundedRect(x, y)) return null;
  return inMark(x, y) ? MARK : PLATE;
}

const rgba = Buffer.alloc(SIZE * SIZE * 4);
const step = 1 / SUBSAMPLES;

for (let py = 0; py < SIZE; py++) {
  for (let px = 0; px < SIZE; px++) {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;
    for (let sy = 0; sy < SUBSAMPLES; sy++) {
      for (let sx = 0; sx < SUBSAMPLES; sx++) {
        const x = (px + (sx + 0.5) * step) / SCALE;
        const y = (py + (sy + 0.5) * step) / SCALE;
        const colour = sample(x, y);
        if (!colour) continue;
        r += colour[0];
        g += colour[1];
        b += colour[2];
        a += 255;
      }
    }
    const total = SUBSAMPLES * SUBSAMPLES;
    const i = (py * SIZE + px) * 4;
    if (a === 0) {
      rgba[i] = 0;
      rgba[i + 1] = 0;
      rgba[i + 2] = 0;
      rgba[i + 3] = 0;
    } else {
      const covered = a / 255;
      rgba[i] = Math.round(r / covered);
      rgba[i + 1] = Math.round(g / covered);
      rgba[i + 2] = Math.round(b / covered);
      rgba[i + 3] = Math.round((a / total) * 1);
    }
  }
}

/* ---------- PNG writer ---------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
for (let y = 0; y < SIZE; y++) {
  const rowStart = y * (SIZE * 4 + 1);
  raw[rowStart] = 0; // filter: none
  rgba.copy(raw, rowStart + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
}

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);

const target = fileURLToPath(new URL("../shared/favicon-32.png", import.meta.url));
writeFileSync(target, png);
console.log(`favicon-32.png written: ${SIZE}x${SIZE}, ${png.length} bytes`);
