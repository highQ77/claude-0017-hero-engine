#!/usr/bin/env node
/**
 * 產生塔樓內部的環境貼圖（public/textures/interior.hdr，HDR 全景圖）：
 * 頭頂很亮的天窗、四周暖色的灰泥牆（中間有一圈暖色燈光）、腳下深色的地板。
 * 遊戲把它當環境貼圖：黃銅扶手、壓條、畫框、金色雕塑才有反光；陰影裡也有柔和的補光（不會死黑）。
 *
 *   node projects/hero-museum/scripts/make-env.mjs
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const W = 512;
const H = 256;
const smooth = (e0, e1, x) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

const SKY = [7.5, 7.6, 8]; // 天窗（很亮）
const CEILING = [0.55, 0.52, 0.47];
const WALL = [0.62, 0.55, 0.45]; // 暖色灰泥
const LAMP = [1.4, 1.1, 0.75]; // 牆上一圈暖色燈光
const FLOOR = [0.07, 0.06, 0.05];

function color(y, az) {
  // y：-1（正下方）～ 1（正上方）
  let c;
  if (y > 0.55) c = mix(CEILING, SKY, smooth(0.82, 0.9, y)); // 天花板 → 天窗
  else if (y > -0.45) c = mix(WALL, CEILING, smooth(0.35, 0.55, y));
  else c = mix(FLOOR, WALL, smooth(-0.75, -0.45, y));
  // 牆上的燈光：略高於視線的一圈，亮度沿著方向起伏（一盞一盞的燈）
  const band = Math.exp(-(((y - 0.18) / 0.08) ** 2)) * (0.55 + 0.45 * Math.cos(az * 6));
  return c.map((v, i) => v + band * LAMP[i] * 0.6);
}

// RGBE 編碼（和 tools/exr-to-hdr.mjs 一樣，這裡不壓縮：檔案很小）
function toRGBE(r, g, b, out, o) {
  const v = Math.max(r, g, b);
  if (v < 1e-32) {
    out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0;
    return;
  }
  const e = Math.ceil(Math.log2(v + 1e-30) + 1e-9);
  let scale = 256 / 2 ** e;
  if (v * scale >= 256) scale /= 2;
  const ee = v * scale >= 256 ? e + 1 : e;
  out[o] = Math.min(255, Math.floor(r * scale));
  out[o + 1] = Math.min(255, Math.floor(g * scale));
  out[o + 2] = Math.min(255, Math.floor(b * scale));
  out[o + 3] = ee + 128;
}

const header = Buffer.from(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${H} +X ${W}\n`, 'ascii');
const body = new Uint8Array(W * H * 4);
for (let row = 0; row < H; row++) {
  const y = Math.sin((0.5 - (row + 0.5) / H) * Math.PI); // 第一列是正上方
  for (let x = 0; x < W; x++) {
    const az = ((x + 0.5) / W) * Math.PI * 2;
    const [r, g, b] = color(y, az);
    toRGBE(r, g, b, body, (row * W + x) * 4);
  }
}
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'textures', 'interior.hdr');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, Buffer.concat([header, Buffer.from(body)]));
console.log(`✓ ${out}（${W}×${H}）`);
