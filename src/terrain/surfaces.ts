/**
 * 程式產生的地表貼圖（不需要圖檔）：草地、乾草、泥土、碎石、岩石、沙、苔蘚、雪、泥巴、林地、卵石。
 * 每一張都可以無縫重複（週期性的雜訊），RGB 是顏色、A 是表面的高度（石頭凸、縫隙凹）：
 * 地形材質用高度決定交界（高的先冒出來：石頭從草縫裡露出、草從泥土裡長出來），看起來像真的地面，
 * 不是平平地淡入淡出。和業界的做法一樣（Terrain3D、Unreal 的 height blend）。
 */
import * as THREE from 'three';

/** 地表的種類 */
export type SurfaceKind =
  | 'grass'
  | 'dryGrass'
  | 'dirt'
  | 'gravel'
  | 'rock'
  | 'sand'
  | 'moss'
  | 'snow'
  | 'mud'
  | 'forest'
  | 'pebbles';

/** 只用顏色的層：灰階的細節雜訊（顏色乘上去，不是平平的一塊顏色） */
export type SurfacePixelsKind = SurfaceKind | 'plain';

/**
 * 從層的名稱猜地表的種類（舊地形只有顏色時，換成對應的地表；猜不到是 undefined）
 * @param name 層的名稱（草、岩石、沙、雪、grass…）
 */
export function surfaceFromName(name: string): SurfaceKind | undefined {
  const n = name.toLowerCase();
  const rules: [RegExp, SurfaceKind][] = [
    [/乾草|枯草|dry/, 'dryGrass'],
    [/苔|moss/, 'moss'],
    [/林|落葉|forest|leaf|leaves/, 'forest'],
    [/草|grass/, 'grass'],
    [/碎石|gravel/, 'gravel'],
    [/卵石|鵝卵|pebble/, 'pebbles'],
    [/岩|石|rock|stone|cliff/, 'rock'],
    [/沙|砂|sand|beach/, 'sand'],
    [/雪|冰|snow|ice/, 'snow'],
    [/泥巴|爛泥|mud/, 'mud'],
    [/泥|土|dirt|soil|earth/, 'dirt'],
  ];
  return rules.find(([re]) => re.test(n))?.[1];
}

/** 名稱與預設的重複次數（每 100 公尺幾次） */
export const SURFACES: Record<SurfaceKind, { label: string; tile: number }> = {
  grass: { label: '草地', tile: 18 },
  dryGrass: { label: '乾草', tile: 18 },
  dirt: { label: '泥土', tile: 14 },
  gravel: { label: '碎石', tile: 22 },
  rock: { label: '岩石', tile: 8 },
  sand: { label: '沙', tile: 14 },
  moss: { label: '苔蘚', tile: 16 },
  snow: { label: '雪', tile: 10 },
  mud: { label: '泥巴', tile: 12 },
  forest: { label: '林地', tile: 16 },
  pebbles: { label: '卵石', tile: 18 },
};

/** 所有種類（貼圖庫的順序） */
export const SURFACE_KINDS = Object.keys(SURFACES) as SurfaceKind[];

/** 貼圖的大小（像素） */
const SIZE = 256;

// ───────── 週期性的雜訊（貼圖可以無縫重複） ─────────

function hash2(x: number, y: number, seed: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed + 7, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** 數值雜訊（0～1）：每 period 格重複一次 */
function vnoise(x: number, y: number, period: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const u = fx * fx * (3 - 2 * fx);
  const v = fy * fy * (3 - 2 * fy);
  const w = (a: number) => ((a % period) + period) % period;
  const a = hash2(w(ix), w(iy), seed);
  const b = hash2(w(ix + 1), w(iy), seed);
  const c = hash2(w(ix), w(iy + 1), seed);
  const d = hash2(w(ix + 1), w(iy + 1), seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

/** 碎形雜訊（0～1）：x、y 是 0～1 的貼圖座標，base 是最粗的一層有幾格 */
function fbm(x: number, y: number, base: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let p = base;
  for (let o = 0; o < octaves; o++) {
    sum += vnoise(x * p, y * p, p, seed + o * 31) * amp;
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

/** 細胞雜訊（石頭）：到最近的點的距離 f1、第二近 f2（貼圖座標，cells 格，週期性） */
function worley(x: number, y: number, cells: number, seed: number): [number, number, number] {
  const gx = x * cells;
  const gy = y * cells;
  const ix = Math.floor(gx);
  const iy = Math.floor(gy);
  let f1 = 9;
  let f2 = 9;
  let id = 0;
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) {
      const cx = ix + dx;
      const cy = iy + dy;
      const wx = ((cx % cells) + cells) % cells;
      const wy = ((cy % cells) + cells) % cells;
      const px = cx + hash2(wx, wy, seed);
      const py = cy + hash2(wx, wy, seed + 1);
      const d = Math.hypot(gx - px, gy - py);
      if (d < f1) {
        f2 = f1;
        f1 = d;
        id = hash2(wx, wy, seed + 2);
      } else if (d < f2) f2 = d;
    }
  return [f1, f2, id];
}

type RGB = [number, number, number];
const hex = (h: string): RGB => {
  const c = new THREE.Color(h);
  return [c.r, c.g, c.b];
};
const mix = (a: RGB, b: RGB, t: number): RGB => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];
const mul = (a: RGB, k: number): RGB => [a[0] * k, a[1] * k, a[2] * k];
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/** 一些短線（草葉、松針、乾草）：在這個像素上的濃度 0～1 與亮度 */
function strokes(x: number, y: number, cells: number, perCell: number, len: number, seed: number): [number, number] {
  const gx = x * cells;
  const gy = y * cells;
  const ix = Math.floor(gx);
  const iy = Math.floor(gy);
  let best = 0;
  let light = 0;
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) {
      const cx = ix + dx;
      const cy = iy + dy;
      const wx = ((cx % cells) + cells) % cells;
      const wy = ((cy % cells) + cells) % cells;
      for (let k = 0; k < perCell; k++) {
        const s = seed + k * 13;
        const px = cx + hash2(wx, wy, s);
        const py = cy + hash2(wx, wy, s + 1);
        const a = hash2(wx, wy, s + 2) * Math.PI;
        const ux = Math.cos(a);
        const uy = Math.sin(a);
        const rx = gx - px;
        const ry = gy - py;
        const along = rx * ux + ry * uy;
        const across = Math.abs(-rx * uy + ry * ux);
        if (Math.abs(along) > len) continue;
        const w = 0.06 * (1 - Math.abs(along) / len);
        if (across > w) continue;
        const v = 1 - across / w;
        if (v > best) {
          best = v;
          light = 0.75 + hash2(wx, wy, s + 3) * 0.5;
        }
      }
    }
  return [best, light];
}

/** 一個像素：顏色與高度（0～1） */
function pixel(kind: SurfacePixelsKind, x: number, y: number, seed: number): [RGB, number] {
  switch (kind) {
    case 'plain': {
      // 大小斑塊＋細顆粒：亮度 0.72～1，高度跟著亮度
      const n = fbm(x, y, 4, 6, seed);
      const grain = hash2(Math.floor(x * SIZE), Math.floor(y * SIZE), seed + 5);
      const v = 0.72 + n * 0.24 + grain * 0.04;
      return [[v, v, v], clamp01(n)];
    }
    case 'grass': {
      const n = fbm(x, y, 6, 5, seed);
      const patches = fbm(x, y, 3, 3, seed + 5);
      let c = mix(hex('#3f6b23'), hex('#6f9a35'), n);
      c = mix(c, hex('#8a9a3a'), clamp01((patches - 0.55) * 2.5) * 0.5);
      const [s, l] = strokes(x, y, 22, 3, 0.55, seed + 9);
      c = mix(c, mul(hex('#7faa45'), l), s * 0.85);
      return [c, clamp01(0.35 + s * 0.5 + n * 0.2)];
    }
    case 'dryGrass': {
      const n = fbm(x, y, 5, 5, seed);
      let c = mix(hex('#8a7442'), hex('#c4a865'), n);
      const [s, l] = strokes(x, y, 18, 3, 0.75, seed + 9);
      c = mix(c, mul(hex('#d8c184'), l), s * 0.8);
      const soil = clamp01((0.42 - fbm(x, y, 4, 3, seed + 3)) * 4);
      c = mix(c, hex('#6b5235'), soil * 0.6);
      return [c, clamp01(0.4 + s * 0.45 - soil * 0.2)];
    }
    case 'dirt': {
      const n = fbm(x, y, 5, 6, seed);
      let c = mix(hex('#5b4130'), hex('#8c6a4c'), n);
      const [f1, , id] = worley(x, y, 40, seed + 4);
      const pebble = clamp01((0.28 - f1) * 6);
      c = mix(c, mul(hex('#9a8a78'), 0.8 + id * 0.4), pebble * 0.7);
      return [c, clamp01(n * 0.6 + pebble * 0.5)];
    }
    case 'gravel': {
      const [f1, f2, id] = worley(x, y, 26, seed);
      const edge = clamp01((f2 - f1) * 4);
      const stone = mul(mix(hex('#6e6a63'), hex('#b3aa9c'), id), 0.75 + 0.35 * edge);
      const gap = hex('#3b342d');
      const n = fbm(x, y, 8, 3, seed + 3);
      const c = mix(gap, mul(stone, 0.9 + n * 0.2), clamp01(edge * 3));
      return [c, clamp01(edge * 0.9 + n * 0.1)];
    }
    case 'rock': {
      const n = fbm(x, y, 4, 6, seed);
      const ridge = 1 - Math.abs(fbm(x, y, 3, 5, seed + 3) * 2 - 1);
      const crack = clamp01((ridge - 0.86) * 8);
      let c = mix(hex('#5d5a55'), hex('#9a958c'), n);
      c = mix(c, hex('#33302c'), crack * 0.8);
      const lichen = clamp01((fbm(x, y, 6, 3, seed + 8) - 0.68) * 5);
      c = mix(c, hex('#8a8a5a'), lichen * 0.35);
      return [c, clamp01(0.55 + n * 0.5 - crack * 0.5)];
    }
    case 'sand': {
      const n = fbm(x, y, 10, 5, seed);
      const ripple = 0.5 + 0.5 * Math.sin((y * 24 + fbm(x, y, 3, 3, seed + 4) * 3) * Math.PI * 2);
      const c = mix(hex('#b49a6c'), hex('#dcc79a'), n * 0.7 + ripple * 0.3);
      return [c, clamp01(0.3 + ripple * 0.25 + n * 0.2)];
    }
    case 'moss': {
      const n = fbm(x, y, 7, 6, seed);
      const clump = clamp01((fbm(x, y, 5, 4, seed + 4) - 0.4) * 3);
      const c = mix(mix(hex('#2d4a1e'), hex('#5c7d2c'), n), hex('#7d9a3c'), clump * 0.4);
      return [c, clamp01(0.4 + clump * 0.45 + n * 0.15)];
    }
    case 'snow': {
      const n = fbm(x, y, 4, 5, seed);
      const sparkle = hash2(Math.floor(x * SIZE), Math.floor(y * SIZE), seed) > 0.996 ? 0.15 : 0;
      const c = mix(hex('#c9d4e2'), hex('#f4f7fb'), n);
      return [[c[0] + sparkle, c[1] + sparkle, c[2] + sparkle], clamp01(0.45 + n * 0.3)];
    }
    case 'mud': {
      const n = fbm(x, y, 4, 6, seed);
      const wet = clamp01((0.45 - fbm(x, y, 3, 4, seed + 4)) * 4);
      const c = mix(mix(hex('#3d2c20'), hex('#6a4d36'), n), hex('#2a211b'), wet * 0.6);
      return [c, clamp01(0.35 + n * 0.4 - wet * 0.3)];
    }
    case 'forest': {
      const n = fbm(x, y, 5, 5, seed);
      let c = mix(hex('#4a3626'), hex('#7a5a3c'), n);
      const [s, l] = strokes(x, y, 30, 4, 0.6, seed + 9);
      c = mix(c, mul(hex('#9a6b3a'), l), s * 0.8);
      const [f1, , id] = worley(x, y, 12, seed + 5);
      const leaf = clamp01((0.32 - f1) * 5);
      c = mix(c, mul(hex('#8a5a2a'), 0.8 + id * 0.5), leaf * 0.55);
      return [c, clamp01(0.35 + s * 0.35 + leaf * 0.3)];
    }
    case 'pebbles': {
      const [f1, f2, id] = worley(x, y, 12, seed);
      const edge = clamp01((f2 - f1) * 3);
      const round = clamp01(1 - f1 * 1.6);
      const stone = mul(mix(hex('#77726a'), hex('#c4bcae'), id), 0.65 + 0.45 * round);
      const c = mix(hex('#4b4238'), stone, clamp01(edge * 4));
      return [c, clamp01(round * 0.8 * clamp01(edge * 4) + 0.1)];
    }
  }
}

/** 貼圖的大小（像素）：surfaceTexture.ts 用 */
export const SURFACE_SIZE = SIZE;

/**
 * 地表貼圖的像素（RGBA，A 是高度）：縮圖、測試用
 * @param kind 種類
 * @param seed 種子
 * @param size 大小（像素）
 */
export function surfacePixels(kind: SurfacePixelsKind, seed = 1, size = SIZE): Uint8Array {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const [c, h] = pixel(kind, (x + 0.5) / size, (y + 0.5) / size, seed);
      const o = (y * size + x) * 4;
      data[o] = Math.round(clamp01(c[0]) * 255);
      data[o + 1] = Math.round(clamp01(c[1]) * 255);
      data[o + 2] = Math.round(clamp01(c[2]) * 255);
      data[o + 3] = Math.round(clamp01(h) * 255);
    }
  return data;
}

const averages = new Map<string, { hex: string; linear: [number, number, number] }>();

/**
 * 地表貼圖的平均顏色：層的顏色預設是它；換成別的顏色時，貼圖的明暗細節保留、整體換成那個顏色
 * （著色器：貼圖 × 顏色 ÷ 平均）
 * @param kind 種類
 * @param seed 種子
 */
export function surfaceAverage(kind: SurfaceKind, seed = 1): { hex: string; linear: [number, number, number] } {
  const key = `${kind}:${seed}`;
  const hit = averages.get(key);
  if (hit) return hit;
  const px = surfacePixels(kind, seed, 32);
  const toLin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const sum = [0, 0, 0];
  for (let i = 0; i < px.length; i += 4) for (let k = 0; k < 3; k++) sum[k] += toLin(px[i + k] / 255);
  const n = px.length / 4;
  const linear = sum.map((v) => v / n) as [number, number, number];
  const hex = `#${new THREE.Color().setRGB(linear[0], linear[1], linear[2], THREE.LinearSRGBColorSpace).getHexString()}`;
  const out = { hex, linear };
  averages.set(key, out);
  return out;
}
