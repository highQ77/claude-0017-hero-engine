/**
 * 筆刷形狀（給 TerrainBrush.stamp）與遮罩（TerrainBrush.mask）。
 *
 * - 內建的形狀是程式產生的（同一個名稱、種子結果一樣）：圓、方形、岩石、山峰、火山口、沙丘、斑點
 * - stampFromImage：灰階圖（例如匯入的 PNG）變成形狀圖，也可以拿來「蓋章」印高度
 * - brushMask：只畫在某個坡度、高度、貼圖層上（例如「只在坡度 30° 以上畫岩石」）
 */
import type { BrushStamp } from './brushes';
import { fbm, valueNoise } from './brushes';
import type { ChannelMap } from './brushes';
import type { Heightmap } from './heightmap';

/** 內建的筆刷形狀 */
export type BrushShapeKind = 'circle' | 'square' | 'rock' | 'mountain' | 'crater' | 'dunes' | 'splatter';

/** 內建形狀的名稱（給人看的） */
export const BRUSH_SHAPES: Record<BrushShapeKind, string> = {
  circle: '圓形',
  square: '方形',
  rock: '岩石',
  mountain: '山峰',
  crater: '火山口',
  dunes: '沙丘',
  splatter: '斑點',
};

/** 內建形狀的種類（順序固定） */
export const BRUSH_SHAPE_KINDS = Object.keys(BRUSH_SHAPES) as BrushShapeKind[];

const cache = new Map<string, BrushStamp>();

/**
 * 內建的筆刷形狀圖（圓形回傳 null：用一般的圓形筆刷，軟邊有作用）
 * @param kind 形狀
 * @param seed 種子（岩石、山峰、斑點用）
 * @param size 每邊幾個像素（預設 128）
 */
export function brushShape(kind: BrushShapeKind, seed = 1, size = 128): BrushStamp | null {
  if (kind === 'circle') return null;
  const key = `${kind}:${seed}:${size}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const data = new Float32Array(size * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      // -1～1
      const u = (x / (size - 1)) * 2 - 1;
      const v = (y / (size - 1)) * 2 - 1;
      data[y * size + x] = Math.max(0, Math.min(1, shapeValue(kind, u, v, seed)));
    }
  const stamp = { size, data };
  cache.set(key, stamp);
  return stamp;
}

function smooth(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

function shapeValue(kind: BrushShapeKind, u: number, v: number, seed: number): number {
  const r = Math.hypot(u, v);
  switch (kind) {
    case 'square': {
      const d = Math.max(Math.abs(u), Math.abs(v));
      return smooth((1 - d) / 0.15);
    }
    case 'rock': {
      // 邊緣不規則的一塊（雜訊推擠邊緣），裡面有裂紋
      const a = Math.atan2(v, u);
      const edge = 0.72 + fbm(Math.cos(a) * 1.6 + seed, Math.sin(a) * 1.6, seed, 3) * 0.35;
      const inside = smooth((edge - r) / 0.12);
      const crack = 0.75 + 0.25 * Math.abs(fbm(u * 3, v * 3, seed + 3, 4));
      return inside * crack;
    }
    case 'mountain': {
      // 山峰：中間高、往外降，加上山脊（ridged noise）
      const base = smooth(1 - r);
      const ridge = 1 - Math.abs(fbm(u * 2.2, v * 2.2, seed + 7, 4));
      return base * base * (0.55 + 0.45 * ridge);
    }
    case 'crater': {
      // 一圈環狀的邊，中間低（拿來印高度時中間比邊低）
      return r > 1 ? 0 : Math.exp(-((r - 0.62) ** 2) / 0.02);
    }
    case 'dunes': {
      // 一條一條平行的沙丘（扭曲的正弦波），邊緣淡出
      const warp = valueNoise(u * 2 + seed, v * 2, seed) * 0.6;
      const w = 0.5 + 0.5 * Math.sin((u + warp) * 9);
      return w * w * smooth((1 - r) / 0.3);
    }
    case 'splatter': {
      // 散開的斑點
      const n = fbm(u * 4, v * 4, seed + 11, 3);
      return smooth((n + 0.05) / 0.15) * smooth((1 - r) / 0.25);
    }
    default:
      return smooth((1 - r) / 0.2);
  }
}

/**
 * 灰階圖變成筆刷形狀圖（白是 1、黑是 0；彩色用亮度；有透明度時乘上透明度），縮放成 size × size
 * @param pixels RGBA（每個像素 4 個 0～255）
 * @param width 寬
 * @param height 高
 * @param size 形狀圖每邊幾個像素（預設 128）
 */
export function stampFromImage(pixels: ArrayLike<number>, width: number, height: number, size = 128): BrushStamp {
  const data = new Float32Array(size * size);
  const at = (x: number, y: number) => {
    const i = (Math.min(height - 1, y) * width + Math.min(width - 1, x)) * 4;
    const lum = (pixels[i] * 0.299 + pixels[i + 1] * 0.587 + pixels[i + 2] * 0.114) / 255;
    return lum * (pixels[i + 3] / 255);
  };
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const fx = (x / (size - 1)) * (width - 1);
      const fy = (y / (size - 1)) * (height - 1);
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const tx = fx - x0;
      const ty = fy - y0;
      const top = at(x0, y0) * (1 - tx) + at(x0 + 1, y0) * tx;
      const bottom = at(x0, y0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1) * tx;
      data[y * size + x] = top * (1 - ty) + bottom * ty;
    }
  return { size, data };
}

/** brushMask 的條件（全部省略時沒有遮罩） */
export interface BrushMaskOptions {
  /** 坡度範圍（度） */
  slope?: [number, number] | null;
  /** 高度範圍（公尺） */
  height?: [number, number] | null;
  /** 只畫在這一層貼圖上（權重越高越強） */
  layer?: {
    /** 第 1～4 層的貼圖混合 */
    splat: ChannelMap;
    /** 第 5～8 層的貼圖混合 */
    splat2?: ChannelMap | null;
    /** 第幾層（0 起算） */
    index: number;
  } | null;
  /** 範圍邊緣的漸變（坡度用度、高度用公尺；預設 2） */
  blend?: number;
}

/**
 * 遮罩函式（給 TerrainBrush.mask）：坡度、高度、貼圖層的條件都符合的地方是 1，邊緣漸變；沒有條件時 null
 * @param hm 高度圖
 * @param options 條件
 * @example
 * // 只在坡度 30° 以上畫岩石
 * const mask = brushMask(data.heights, { slope: [30, 90] });
 * paintLayer(data.splat, null, 1, { x, z, radius: 8, strength: 2, falloff: 0.5, mask }, dt);
 */
export function brushMask(hm: Heightmap, options: BrushMaskOptions): ((x: number, z: number) => number) | null {
  const { slope, height, layer, blend = 2 } = options;
  if (!slope && !height && !layer) return null;
  const range = (v: number, [lo, hi]: [number, number]) => {
    if (blend <= 0) return v >= lo && v <= hi ? 1 : 0;
    return smooth((v - lo) / blend + 0.5) * smooth((hi - v) / blend + 0.5);
  };
  return (x, z) => {
    let w = 1;
    if (slope) w *= range(hm.slope(x, z), slope);
    if (w > 0 && height) w *= range(hm.sample(x, z), height);
    if (w > 0 && layer) {
      const k = layer.index;
      w *= k < 4 ? layer.splat.sample(x, z, k) : (layer.splat2?.sample(x, z, k - 4) ?? 0);
    }
    return w;
  };
}
