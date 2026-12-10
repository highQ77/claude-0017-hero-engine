/**
 * 植被的葉片圖集（程式產生，不需要圖檔）：一張 512×512 的灰階＋透明度貼圖，分四格
 *   左上：闊葉的一叢葉子    右上：松針
 *   左下：草葉              右下：花朵（花瓣＋花心）
 * 右下角另外有一小塊不透明的白色：樹幹、石頭這些實心的零件用它（顏色全部來自頂點顏色）。
 * 貼圖是灰階：顏色由頂點顏色乘上去（植被的顏色參數改了不用重新產生貼圖）。
 * 業界的做法一樣：樹葉、草是貼了葉片圖的四邊形（葉片卡），透明的地方挖掉（alphaTest）。
 */
import * as THREE from 'three';

/** 圖集的大小（像素） */
const SIZE = 512;
const HALF = SIZE / 2;

/** 每一格的 UV 範圍 [u0, v0, u1, v1] */
export const ATLAS = {
  leaf: [0, 0.5, 0.5, 1],
  needle: [0.5, 0.5, 1, 1],
  grass: [0, 0, 0.5, 0.5],
  flower: [0.5, 0, 1, 0.5],
} as const;

/** 實心零件用的 UV（右下角的白色） */
export const ATLAS_SOLID: [number, number] = [0.985, 0.015];

/** 一格裡的形狀：在 (x, y)（0～1，y 向上）的不透明度與亮度 */
type Painter = (x: number, y: number) => [alpha: number, light: number];

/** 固定的亂數 */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 平滑的邊（距離 d：負的在裡面） */
const edge = (d: number, px: number) => Math.min(1, Math.max(0, 0.5 - d / px));

/** 一片葉子（橢圓，中間一條葉脈）：中心、方向、長、寬 */
function leaf(cx: number, cy: number, angle: number, len: number, wid: number) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return (x: number, y: number): [number, number] | null => {
    const dx = x - cx;
    const dy = y - cy;
    const u = dx * c + dy * s; // 沿著葉子
    const v = -dx * s + dy * c;
    // 葉尖比較尖：寬度隨位置變
    const t = u / len;
    if (t < -1 || t > 1) return null;
    const w = wid * Math.sqrt(Math.max(0, 1 - t * t)) * (1 - 0.35 * Math.max(0, t));
    const d = Math.abs(v) - w;
    const a = edge(d, 0.004);
    if (a <= 0) return null;
    const vein = Math.abs(v) < wid * 0.08 ? 0.82 : 1;
    const light = (0.72 + 0.28 * (1 - Math.abs(v) / Math.max(1e-4, w))) * vein * (0.9 + 0.1 * t);
    return [a, light];
  };
}

/** 一條有寬度的線段（樹枝、松針、草葉）：起點、終點、起點寬、終點寬 */
function stroke(x0: number, y0: number, x1: number, y1: number, w0: number, w1: number) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len2 = dx * dx + dy * dy || 1e-9;
  return (x: number, y: number): [number, number] | null => {
    const t = Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / len2));
    const px = x0 + dx * t;
    const py = y0 + dy * t;
    const w = w0 + (w1 - w0) * t;
    const d = Math.hypot(x - px, y - py) - w;
    const a = edge(d, 0.003);
    return a > 0 ? [a, 0.75 + 0.25 * t] : null;
  };
}

/** 幾個形狀疊起來（後面的蓋前面的） */
function layered(shapes: ((x: number, y: number) => [number, number] | null)[]): Painter {
  return (x, y) => {
    let alpha = 0;
    let light = 0;
    for (const s of shapes) {
      const r = s(x, y);
      if (!r) continue;
      light = light * (1 - r[0]) + r[1] * r[0];
      alpha = alpha + r[0] * (1 - alpha);
    }
    return [alpha, alpha > 0 ? light / Math.max(alpha, 1e-4) : 0];
  };
}

function leafCluster(): Painter {
  const r = rng(11);
  const shapes = [stroke(0.5, 0.02, 0.5, 0.55, 0.012, 0.006)];
  for (let k = 0; k < 16; k++) {
    const a = r() * Math.PI * 2;
    const d = 0.08 + r() * 0.24;
    const cx = 0.5 + Math.cos(a) * d * 0.9;
    const cy = 0.55 + Math.sin(a) * d;
    shapes.push(leaf(cx, cy, a + (r() - 0.5) * 0.8, 0.12 + r() * 0.05, 0.05 + r() * 0.02));
  }
  return layered(shapes);
}

function needleCluster(): Painter {
  const r = rng(23);
  const shapes = [stroke(0.5, 0.05, 0.5, 0.95, 0.01, 0.004)];
  for (let k = 0; k < 70; k++) {
    const t = 0.08 + r() * 0.85;
    const y = 0.05 + t * 0.9;
    const side = r() < 0.5 ? -1 : 1;
    const len = 0.22 * (1 - t * 0.6) + r() * 0.05;
    const a = side * (0.6 + r() * 0.5);
    shapes.push(stroke(0.5, y, 0.5 + Math.sin(a) * len, y + Math.cos(a) * len * 0.6, 0.006, 0.002));
  }
  return layered(shapes);
}

function grassBlades(): Painter {
  const r = rng(37);
  const shapes = [];
  for (let k = 0; k < 14; k++) {
    const x0 = 0.12 + r() * 0.76;
    const h = 0.55 + r() * 0.42;
    const lean = (r() - 0.5) * 0.35;
    shapes.push(stroke(x0, 0, x0 + lean, h, 0.022 + r() * 0.01, 0.002));
  }
  return layered(shapes);
}

function flowerHead(): Painter {
  const shapes = [];
  const petals = 7;
  for (let k = 0; k < petals; k++) {
    const a = (k / petals) * Math.PI * 2;
    shapes.push(leaf(0.5 + Math.cos(a) * 0.2, 0.5 + Math.sin(a) * 0.2, a, 0.2, 0.1));
  }
  // 花心：暗一點（頂點顏色乘上去時看得出來）
  shapes.push((x: number, y: number): [number, number] | null => {
    const d = Math.hypot(x - 0.5, y - 0.5) - 0.09;
    const a = edge(d, 0.004);
    return a > 0 ? [a, 0.45] : null;
  });
  return layered(shapes);
}

let atlas: THREE.DataTexture | null = null;

/** 葉片圖集（第一次用到時產生，之後共用） */
export function foliageAtlas(): THREE.DataTexture {
  if (atlas) return atlas;
  const data = new Uint8Array(SIZE * SIZE * 4);
  const cells: [Painter, number, number][] = [
    [leafCluster(), 0, HALF],
    [needleCluster(), HALF, HALF],
    [grassBlades(), 0, 0],
    [flowerHead(), HALF, 0],
  ];
  for (const [paint, ox, oy] of cells)
    for (let y = 0; y < HALF; y++)
      for (let x = 0; x < HALF; x++) {
        const [a, l] = paint((x + 0.5) / HALF, (y + 0.5) / HALF);
        const o = ((oy + y) * SIZE + ox + x) * 4;
        // 透明的地方也填顏色（縮小時邊緣才不會混到黑色）
        const v = Math.round(Math.min(1, l || 0.8) * 255);
        data[o] = data[o + 1] = data[o + 2] = v;
        data[o + 3] = Math.round(a * 255);
      }
  // 右下角的白色（實心零件）
  for (let y = 0; y < 16; y++)
    for (let x = SIZE - 16; x < SIZE; x++) {
      const o = (y * SIZE + x) * 4;
      data[o] = data[o + 1] = data[o + 2] = data[o + 3] = 255;
    }
  atlas = new THREE.DataTexture(data, SIZE, SIZE, THREE.RGBAFormat, THREE.UnsignedByteType);
  atlas.colorSpace = THREE.SRGBColorSpace;
  atlas.magFilter = THREE.LinearFilter;
  atlas.minFilter = THREE.LinearMipmapLinearFilter;
  atlas.generateMipmaps = true;
  atlas.flipY = false;
  atlas.needsUpdate = true;
  return atlas;
}
