/**
 * 產生爆炸的序列圖：public/textures/fx/explosion.png（8 × 4 格，每格 64×64，共 32 格）。
 * 圖集設定 public/atlases/fx.atlas.json 把它設成格子圖（sheets），動畫 explosion 用它的每一格；
 * 特效檔 explosion.particle.json 的「火球（序列圖）」寫 "frames": { "anim": "explosion" }，每顆粒子一生播完一次。
 *
 * 執行：node projects/official-demo-010-particles/scripts/make-explosion.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng } from '../../../tools/png.ts';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '../public/textures/fx');
mkdirSync(out, { recursive: true });

const CELL = 64;
const COLS = 8;
const ROWS = 4;
const N = COLS * ROWS;

// 值雜訊＋fBm（固定的種子：每次產生的一樣）
const hash = (x, y, z) => {
  let h = (x * 374761393 + y * 668265263 + z * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
};
const smooth = (t) => t * t * (3 - 2 * t);
function noise(x, y, z) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const zi = Math.floor(z);
  const fx = smooth(x - xi);
  const fy = smooth(y - yi);
  const fz = smooth(z - zi);
  const l = (a, b, t) => a + (b - a) * t;
  const c = (dx, dy, dz) => hash(xi + dx, yi + dy, zi + dz);
  return l(
    l(l(c(0, 0, 0), c(1, 0, 0), fx), l(c(0, 1, 0), c(1, 1, 0), fx), fy),
    l(l(c(0, 0, 1), c(1, 0, 1), fx), l(c(0, 1, 1), c(1, 1, 1), fx), fy),
    fz,
  );
}
const fbm = (x, y, z) => {
  let s = 0;
  let a = 0.5;
  for (let o = 0; o < 5; o++) {
    s += a * noise(x, y, z);
    x *= 2.03;
    y *= 2.03;
    z *= 1.7;
    a *= 0.5;
  }
  return s;
};
const clamp = (v) => Math.max(0, Math.min(1, v));
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

/** 溫度 → 顏色（白熱 → 黃 → 橘 → 暗紅 → 煙） */
function ramp(heat) {
  const stops = [
    [0.0, [0.16, 0.14, 0.13]],
    [0.25, [0.42, 0.12, 0.04]],
    [0.5, [0.95, 0.38, 0.06]],
    [0.75, [1.0, 0.75, 0.25]],
    [1.0, [1.0, 0.97, 0.85]],
  ];
  for (let i = 1; i < stops.length; i++)
    if (heat <= stops[i][0]) return mix(stops[i - 1][1], stops[i][1], (heat - stops[i - 1][0]) / (stops[i][0] - stops[i - 1][0]));
  return stops[stops.length - 1][1];
}

const W = CELL * COLS;
const H = CELL * ROWS;
const data = new Uint8Array(W * H * 4);
for (let f = 0; f < N; f++) {
  const t = f / (N - 1); // 0 → 1
  const ox = (f % COLS) * CELL;
  const oy = Math.floor(f / COLS) * CELL;
  const radius = 0.34 + 0.4 * t ** 0.35; // 火球長大
  const cool = t ** 0.8; // 越來越冷
  for (let y = 0; y < CELL; y++)
    for (let x = 0; x < CELL; x++) {
      const u = ((x + 0.5) / CELL) * 2 - 1;
      const v = ((y + 0.5) / CELL) * 2 - 1;
      const r = Math.hypot(u, v);
      const n = fbm(u * 2.2 + 10, v * 2.2 - t * 1.4 + 10, t * 2.5); // 往上捲
      const edge = radius * (0.72 + 0.5 * n);
      const body = clamp((edge - r) / 0.18); // 形狀（邊緣有雜訊）
      if (body <= 0) continue;
      const core = clamp(1 - r / (radius * 0.9));
      const heat = clamp((core * 1.1 + n * 0.55 - 0.2) * (1 - cool) * 1.25);
      const col = ramp(heat);
      // 前段是火（不透明），後段是煙（越來越淡）
      const smokeFade = clamp(1.5 - t * 1.4);
      const alpha = clamp(body * (0.55 + n * 0.6) * smokeFade) * clamp(t * 12 + 0.4);
      const o = ((oy + y) * W + ox + x) * 4;
      data[o] = Math.round(col[0] * 255);
      data[o + 1] = Math.round(col[1] * 255);
      data[o + 2] = Math.round(col[2] * 255);
      data[o + 3] = Math.round(alpha * 255);
    }
}
writeFileSync(join(out, 'explosion.png'), encodePng({ width: W, height: H, data }));
console.log(`寫了 ${W}×${H}（${COLS} × ${ROWS} 格）到 ${join(out, 'explosion.png')}`);
