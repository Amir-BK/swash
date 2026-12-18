#!/usr/bin/env node
/**
 * Median colour of boxes in a picture, as the look targets in docs/notes/look-targets.md use it.
 *
 *   node tools/measure.mjs shot.jpg x0,y0,x1,y1 [more boxes]
 *
 * Prints sRGB, linear luminance Y and the linear red to blue ratio of every box, and the
 * luminance of each box relative to the first one. Needs ffmpeg.
 */
import { execFileSync } from 'node:child_process';

const [file, ...boxes] = process.argv.slice(2);
const toLinear = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
let first;
for (const box of boxes) {
  const [x0, y0, x1, y1] = box.split(',').map(Number);
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `crop=${x1 - x0}:${y1 - y0}:${x0}:${y0}`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 28 });
  const rgb = [0, 1, 2].map((c) => {
    const bins = new Uint32Array(256);
    for (let i = c; i < raw.length; i += 3) bins[raw[i]]++;
    let n = raw.length / 6;
    let v = 0;
    while ((n -= bins[v]) > 0) v++;
    return v;
  });
  const [r, g, b] = rgb.map(toLinear);
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  first ??= y;
  console.log(box.padEnd(22), rgb.join(' ').padEnd(12), `Y ${y.toFixed(3)}  r/b ${(r / b).toFixed(2)}  rel ${(y / first).toFixed(2)}`);
}
