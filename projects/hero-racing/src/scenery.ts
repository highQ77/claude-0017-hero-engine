/**
 * 畫面的光影與環境：
 * - 天空與太陽：場景設定的 environment（public/scenes/main.xml；HDR 全景圖當背景與環境貼圖，
 *   太陽的陰影跟著攝影機），引擎處理，這裡沒有程式
 * - 程式產生的貼圖：柏油的顆粒與補丁、草地的深淺變化（畫在畫布上，不需要圖檔）
 * - 遠山：一圈低多邊形的山，被霧淡化，畫面有景深
 */
import { Color } from '@engine/math';
import { type Texture, create } from '@engine/render';
import type { MeshData } from './track';

// ───────── 程式產生的貼圖 ─────────

/** 固定種子的亂數（每次產生的貼圖都一樣） */
function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
}

function canvas(size: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  return [c, c.getContext('2d')!];
}

/** 柏油：細顆粒、深淺不一的補丁、路中間淡淡的輪胎磨痕（白色乘上材質顏色） */
export function asphaltTexture(): Texture {
  const size = 512;
  const [c, g] = canvas(size);
  const rand = random(7);
  g.fillStyle = '#8a8a8a';
  g.fillRect(0, 0, size, size);
  // 大片的深淺補丁
  for (let i = 0; i < 40; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const r = 30 + rand() * 90;
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    const v = rand() < 0.5 ? 0 : 255;
    grad.addColorStop(0, `rgba(${v},${v},${v},${0.05 + rand() * 0.06})`);
    grad.addColorStop(1, `rgba(${v},${v},${v},0)`);
    g.fillStyle = grad;
    g.fillRect(x - r, y - r, r * 2, r * 2);
  }
  // 輪胎磨痕：路面兩條常走的線（u 方向是路寬：0.3、0.7 附近）
  for (const u of [0.3, 0.7]) {
    const grad = g.createLinearGradient((u - 0.12) * size, 0, (u + 0.12) * size, 0);
    grad.addColorStop(0, 'rgba(0,0,0,0)');
    grad.addColorStop(0.5, 'rgba(0,0,0,0.12)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
  }
  // 細顆粒（碎石）
  const img = g.getImageData(0, 0, size, size);
  for (let i = 0; i < img.data.length; i += 4) {
    const n = (rand() - 0.5) * 46 + (rand() < 0.02 ? 50 : 0);
    for (let k = 0; k < 3; k++) img.data[i + k] = Math.max(0, Math.min(255, img.data[i + k] + n));
  }
  g.putImageData(img, 0, 0);
  return create.texture(c, { repeat: [1, 1] });
}

/** 草地：深淺不一的綠、細碎的草葉（白綠乘上材質顏色） */
export function grassTexture(): Texture {
  const size = 512;
  const [c, g] = canvas(size);
  const rand = random(11);
  g.fillStyle = '#7fa860';
  g.fillRect(0, 0, size, size);
  for (let i = 0; i < 60; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const r = 40 + rand() * 120;
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    const tone = rand() < 0.5 ? '40,70,25' : '170,190,110';
    grad.addColorStop(0, `rgba(${tone},${0.05 + rand() * 0.06})`);
    grad.addColorStop(1, `rgba(${tone},0)`);
    g.fillStyle = grad;
    // 補丁畫到邊緣時，另一邊也畫一次：貼圖重複時接縫不明顯
    for (const dx of [-size, 0, size])
      for (const dy of [-size, 0, size]) g.fillRect(x - r + dx, y - r + dy, r * 2, r * 2);
  }
  // 草葉：短的斜線
  for (let i = 0; i < 9000; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const l = 2 + rand() * 4;
    const shade = rand();
    g.strokeStyle = shade < 0.5 ? `rgba(45,80,30,${0.25 + rand() * 0.3})` : `rgba(190,215,130,${0.15 + rand() * 0.25})`;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + (rand() - 0.5) * 2, y - l);
    g.stroke();
  }
  return create.texture(c);
}

// ───────── 遠山 ─────────

/** 一圈低多邊形的遠山（中心在賽道附近），偏藍灰、被霧淡化 */
export function mountainMesh(cx: number, cz: number): MeshData {
  const rand = random(23);
  const vertices: number[] = [];
  const colors: number[] = [];
  const base = new Color('#5f7486');
  const snow = new Color('#dfe8ef');
  for (let i = 0; i < 46; i++) {
    const a = (i / 46) * Math.PI * 2 + rand() * 0.08;
    const dist = 300 + rand() * 90;
    const x = cx + Math.cos(a) * dist;
    const z = cz + Math.sin(a) * dist;
    const h = 35 + rand() * 75;
    const r = 55 + rand() * 50;
    const sides = 6;
    const top = [x + (rand() - 0.5) * 20, h, z + (rand() - 0.5) * 20];
    for (let k = 0; k < sides; k++) {
      const a0 = (k / sides) * Math.PI * 2;
      const a1 = ((k + 1) / sides) * Math.PI * 2;
      const b0 = [x + Math.cos(a0) * r, -2, z + Math.sin(a0) * r];
      const b1 = [x + Math.cos(a1) * r, -2, z + Math.sin(a1) * r];
      vertices.push(...b0, ...top, ...b1);
      // 山頂偏白（積雪），山腳是基本色；每個面深淺不同，打光後更有立體感
      const shade = 0.85 + rand() * 0.3;
      const peak = h > 80 ? snow : base;
      for (const c of [base, peak, base]) colors.push(c.r * shade, c.g * shade, c.b * shade);
    }
  }
  return { vertices, colors };
}
