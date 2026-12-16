#!/usr/bin/env node
/**
 * 產生天空的 HDR 全景圖（public/textures/sky.hdr）：天頂藍、地平線霧白、太陽（很亮，車漆和玻璃上看得到反光）、
 * 太陽周圍的暖色光暈、地平線以下偏暗的地面色。遊戲把它當背景，也當環境貼圖（反射、環境光）。
 *
 *   node projects/hero-racing/scripts/make-sky.mjs
 *
 * 太陽方向要和 src/main.ts 的 SUN_DIR 一樣（陰影的方向才對得上）。
 * 全景圖的座標和 three.js 一樣：u = atan2(z, x) / 2π + 0.5，v 由上（天頂）往下。
 */
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const W = 1024;
const H = 512;
/** 太陽方向（指向太陽，單位向量）：仰角約 38°；public/scenes/main.xml 的 environment hour="15.79" azimuth="167.66" 是同一個方向（改這裡時一起改） */
const SUN = normalize([0.55, 0.62, -0.56]);

function normalize(v) {
  const l = Math.hypot(...v);
  return v.map((n) => n / l);
}
const mix = (a, b, t) => a.map((x, i) => x + (b[i] - x) * t);
const smooth = (e0, e1, x) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

const ZENITH = [0.07, 0.2, 0.55];
const HORIZON = [0.42, 0.55, 0.72];
const GROUND = [0.16, 0.17, 0.14];

function sky(dir) {
  const y = dir[1];
  let c;
  if (y >= 0) {
    // 天空：地平線附近霧白，往上漸漸變深藍
    c = mix(HORIZON, ZENITH, smooth(0, 0.35, y) ** 0.6);
  } else {
    // 地平線以下：很快變成地面色（遠處有一點霧）
    c = mix(HORIZON, GROUND, smooth(0, 0.12, -y));
  }
  const cos = dir[0] * SUN[0] + dir[1] * SUN[1] + dir[2] * SUN[2];
  // 太陽周圍的暖色光暈（大範圍、淡）與亮的內圈
  const halo = Math.max(0, cos) ** 12 * 0.5 + Math.max(0, cos) ** 200 * 3;
  c = c.map((x, i) => x + halo * [1.0, 0.82, 0.6][i]);
  // 太陽本體：視直徑約 1°，非常亮（HDR）
  const disk = smooth(Math.cos((0.6 * Math.PI) / 180), Math.cos((0.45 * Math.PI) / 180), cos);
  c = c.map((x, i) => x + disk * 80 * [1.0, 0.95, 0.86][i]);
  return c;
}

// ───────── RGBE 編碼（和 tools/exr-to-hdr.mjs 一樣） ─────────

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

function rleChannel(src, out) {
  const n = src.length;
  let i = 0;
  while (i < n) {
    let runStart = i;
    let runLen = 0;
    while (runStart < n) {
      runLen = 1;
      while (runStart + runLen < n && runLen < 127 && src[runStart + runLen] === src[runStart]) runLen++;
      if (runLen >= 4) break;
      runStart += runLen;
    }
    if (runLen < 4) runStart = n;
    while (i < runStart) {
      const len = Math.min(128, runStart - i);
      out.push(len);
      for (let k = 0; k < len; k++) out.push(src[i + k]);
      i += len;
    }
    if (runStart < n) {
      out.push(128 + runLen, src[runStart]);
      i = runStart + runLen;
    }
  }
}

const header = Buffer.from(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${H} +X ${W}\n`, 'ascii');
const body = [];
const rgbe = new Uint8Array(W * 4);
const ch = [0, 1, 2, 3].map(() => new Uint8Array(W));
for (let row = 0; row < H; row++) {
  const el = (0.5 - (row + 0.5) / H) * Math.PI; // 第一列是天頂
  for (let x = 0; x < W; x++) {
    const az = ((x + 0.5) / W - 0.5) * Math.PI * 2;
    const dir = [Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az)];
    const [r, g, b] = sky(dir);
    toRGBE(r, g, b, rgbe, x * 4);
    for (let c = 0; c < 4; c++) ch[c][x] = rgbe[x * 4 + c];
  }
  body.push(2, 2, W >> 8, W & 255);
  for (let c = 0; c < 4; c++) rleChannel(ch[c], body);
}
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'textures', 'sky.hdr');
writeFileSync(out, Buffer.concat([header, Buffer.from(body)]));
console.log(`✓ ${out}（${W}×${H}）`);
