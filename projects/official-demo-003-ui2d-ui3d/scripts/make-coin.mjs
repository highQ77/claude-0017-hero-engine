/**
 * 產生轉動的金幣影格：public/ui/coin-spin/coin-00.png … coin-11.png（64×64）。
 * 圖集設定 public/atlases/ui.atlas.json 用 "ui/coin-spin/*.png" 建立動畫 coin-spin，
 * 介面寫 <UIImage anim="coin-spin"/>。開發時一格一張圖；node hero build 時打包成一張圖集。
 *
 * 執行：node projects/official-demo-003-ui2d-ui3d/scripts/make-coin.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng } from '../../../tools/png.ts';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '../public/ui/coin-spin');
mkdirSync(out, { recursive: true });

const SIZE = 64;
const FRAMES = 12;
const R = 27; // 半徑
const T = 4.5; // 厚度
const SS = 4; // 超取樣

const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const clamp = (v) => Math.max(0, Math.min(1, v));

/** 五角星（正面中央的浮雕）：點 (u,v) 在單位圓裡的座標 */
function inStar(u, v) {
  const a = Math.atan2(v, u) + Math.PI / 2;
  const r = Math.hypot(u, v);
  const k = (a / ((2 * Math.PI) / 5)) % 1;
  const t = Math.abs(k - 0.5) * 2; // 0 在尖端之間、1 在尖端
  const edge = 0.2 + (0.46 - 0.2) * t ** 1.6;
  return r < edge;
}

function frame(i) {
  const theta = (i / FRAMES) * Math.PI * 2;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const a = Math.max(0.02, Math.abs(c)) * R; // 正面的半寬
  const e = T * s; // 邊緣往哪邊、多厚
  const cx = SIZE / 2;
  const cy = SIZE / 2;
  const data = new Uint8Array(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) {
      let acc = [0, 0, 0];
      let cover = 0;
      for (let sy = 0; sy < SS; sy++)
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) / SS;
          const py = y + (sy + 0.5) / SS;
          const v = (py - cy) / R;
          if (Math.abs(v) > 1) continue;
          const half = a * Math.sqrt(1 - v * v);
          const fx = cx - e / 2; // 正面的中心
          const dx = px - fx;
          let col;
          if (Math.abs(dx) <= half) {
            // 正面
            const u = dx / a;
            const rr = Math.hypot(u, v);
            const base = [1.0, 0.8, 0.25];
            const dark = [0.72, 0.45, 0.08];
            let shade = mix(base, dark, clamp(rr * 0.9));
            if (rr > 0.8 && rr < 0.88) shade = mix(shade, dark, 0.6); // 內圈
            if (rr >= 0.88) shade = mix(shade, [1, 0.9, 0.5], 0.35); // 外圈
            if (inStar(c >= 0 ? u : -u, v)) shade = mix(shade, [1, 0.95, 0.65], 0.55);
            // 轉到側面時暗一點，掃過的高光
            const light = 0.55 + 0.45 * Math.abs(c);
            const spec = Math.exp(-(((u + v * 0.6 - s * 0.9) * 2.4) ** 2)) * 0.45 * Math.abs(c);
            col = shade.map((ch) => clamp(ch * light + spec));
          } else {
            // 邊緣：正面與背面之間
            const lo = Math.min(0, e) - half;
            const hi = Math.max(0, e) + half;
            const ex = px - fx;
            if (ex < lo || ex > hi) continue;
            const stripe = Math.floor((py - cy + R) / 2.2) % 2 ? 0.85 : 1;
            col = [0.78 * stripe, 0.52 * stripe, 0.12 * stripe];
          }
          acc = acc.map((v2, k) => v2 + col[k]);
          cover++;
        }
      const o = (y * SIZE + x) * 4;
      if (!cover) continue;
      data[o] = Math.round((acc[0] / cover) * 255);
      data[o + 1] = Math.round((acc[1] / cover) * 255);
      data[o + 2] = Math.round((acc[2] / cover) * 255);
      data[o + 3] = Math.round((cover / (SS * SS)) * 255);
    }
  return { width: SIZE, height: SIZE, data };
}

for (let i = 0; i < FRAMES; i++) {
  const file = join(out, `coin-${String(i).padStart(2, '0')}.png`);
  writeFileSync(file, encodePng(frame(i)));
}
console.log(`寫了 ${FRAMES} 張到 ${out}`);
