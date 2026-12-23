// Draws the app icons (a cricket ball on the pitch) and writes them as PNG.
// Run after changing the drawing: node web/make-icons.mjs
import { deflateSync, crc32 } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const GREEN = [15, 91, 58];
const PITCH = [201, 178, 128];
const RED = [179, 32, 31];
const CREAM = [255, 250, 240];
const SAMPLES = 4;

/** Colour at a point, in units where the icon is 1x1 and centred on 0,0. null is transparent. */
function paint(x, y, { ball, badge, corner }) {
  const r = Math.hypot(x, y);
  if (r <= ball) {
    // The seam: two arcs with stitches between them, tilted.
    const a = -0.6;
    const u = (x * Math.cos(a) - y * Math.sin(a)) / ball;
    const v = (x * Math.sin(a) + y * Math.cos(a)) / ball;
    const bend = u - 0.16 * v * v;
    const seam = Math.abs(Math.abs(bend) - 0.13) < 0.035;
    const stitch = Math.abs(bend) > 0.2 && Math.abs(bend) < 0.34 && Math.abs((((v * 7) % 1) + 1) % 1 - 0.5) < 0.17 && Math.abs(v) < 0.86;
    if (badge) return seam || stitch ? null : CREAM;
    return seam || stitch ? CREAM : RED;
  }
  if (badge) return null;
  const inset = 0.5 - corner;
  const dx = Math.max(Math.abs(x) - inset, 0);
  const dy = Math.max(Math.abs(y) - inset, 0);
  if (Math.hypot(dx, dy) > corner) return null;
  return Math.abs(x) < 0.17 ? PITCH : GREEN;
}

function png(size, look) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const sum = [0, 0, 0];
      let hits = 0;
      for (let s = 0; s < SAMPLES * SAMPLES; s++) {
        const x = (px + ((s % SAMPLES) + 0.5) / SAMPLES) / size - 0.5;
        const y = (py + (Math.floor(s / SAMPLES) + 0.5) / SAMPLES) / size - 0.5;
        const c = paint(x, y, look);
        if (!c) continue;
        hits++;
        for (let i = 0; i < 3; i++) sum[i] += c[i];
      }
      const at = py * (size * 4 + 1) + 1 + px * 4;
      if (hits) for (let i = 0; i < 3; i++) raw[at + i] = Math.round(sum[i] / hits);
      raw[at + 3] = Math.round((255 * hits) / (SAMPLES * SAMPLES));
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const dir = fileURLToPath(new URL('./public/icons/', import.meta.url));
mkdirSync(dir, { recursive: true });
const icons = {
  'icon-192.png': [192, { ball: 0.34, corner: 0.18 }],
  'icon-512.png': [512, { ball: 0.34, corner: 0.18 }],
  // Maskable and Apple icons are cropped by the system: full bleed, ball inside the safe circle.
  'maskable-512.png': [512, { ball: 0.28, corner: 0 }],
  'apple-touch-icon.png': [180, { ball: 0.32, corner: 0 }],
  // Android draws the notification badge from alpha only.
  'badge-96.png': [96, { ball: 0.46, corner: 0, badge: true }],
};
for (const [name, [size, look]] of Object.entries(icons)) writeFileSync(dir + name, png(size, look));
