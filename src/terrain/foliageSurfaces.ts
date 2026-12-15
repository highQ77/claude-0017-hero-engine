/**
 * 內建植被形狀的物理材質（PBR，金屬度／粗糙度流程）用的表面貼圖：程式產生、可以無縫重複，不需要圖檔。
 *
 * 每一種表面一張 256×256 的貼圖（線性色彩），四個通道：
 *   R、G：切線空間的法線 x、y（0～1 存 −1～1；z 由 x、y 算），由高度的斜率算出來
 *   B：高度（0 凹、1 凸）：顏色在凹的地方暗一點、也當作縫隙的遮蔽（AO）
 *   A：粗糙度（0 光滑～1 粗糙）
 *
 * 表面：
 *   bark 樹皮：沿著枝幹方向拉長的樹皮塊（細胞雜訊）與裂縫，加上縱向的纖維
 *   rock 岩石：多層雜訊的起伏，加上細胞雜訊的裂縫
 *   wood 木頭切面：細的纖維與放射狀的乾裂
 *   soft 柔軟的（蘑菇、莖、花瓣）：很淡的起伏，比較光滑
 *
 * 貼的方式：圓管（樹幹、樹枝、菇柄…）照圓管的 UV（u 繞一圈、v 沿著長度），紋路順著枝幹；
 * 其他實心零件（石頭、切面、菇傘）用三向投影（triplanar：照法線混合 x、y、z 三個方向的投影）。
 */
import * as THREE from 'three';
import type { FoliageShapeKind } from './foliageShapes';

/** 表面的種類 */
export type FoliageSurface = 'bark' | 'rock' | 'wood' | 'soft';

/** 每一種形狀的圓管零件、其他實心零件用哪一種表面（沒有：只有頂點顏色）；葉片卡不用 */
export const SHAPE_SURFACES: Record<FoliageShapeKind, { tube?: FoliageSurface; solid?: FoliageSurface }> = {
  tree: { tube: 'bark' },
  pine: { tube: 'bark' },
  bush: { tube: 'bark' },
  grass: {},
  flower: { tube: 'soft', solid: 'soft' },
  rock: { solid: 'rock' },
  mushroom: { tube: 'soft', solid: 'soft' },
  stump: { tube: 'bark', solid: 'wood' },
  log: { tube: 'bark', solid: 'wood' },
  crystal: {},
};

/** 每一種表面：法線的強度、三向投影每公尺重複幾次、顏色在凹處乘多少 */
export const SURFACE_STYLE: Record<FoliageSurface, { normal: number; scale: number; cavity: number }> = {
  bark: { normal: 0.8, scale: 1, cavity: 0.5 },
  rock: { normal: 0.8, scale: 1.2, cavity: 0.6 },
  wood: { normal: 0.6, scale: 3, cavity: 0.7 },
  soft: { normal: 0.35, scale: 4, cavity: 0.85 },
};

/** 圓管 UV：繞一圈約幾公尺重複一次（實際取整數次，接縫才對得起來） */
export const BARK_TILE = 0.32;

const SIZE = 256;

/** 固定的雜湊（0～1） */
function hash2(x: number, y: number, seed: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const mod = (a: number, p: number) => ((a % p) + p) % p;
const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);

/** 可重複的梯度雜訊：x、y 每 px、py 重複（-1～1 左右） */
function tileNoise(x: number, y: number, px: number, py: number, seed: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const g = (ix: number, iy: number, dx: number, dy: number) => {
    const a = hash2(mod(ix, px), mod(iy, py), seed) * Math.PI * 2;
    return Math.cos(a) * dx + Math.sin(a) * dy;
  };
  const u = fade(fx);
  const v = fade(fy);
  const a = g(x0, y0, fx, fy) + (g(x0 + 1, y0, fx - 1, fy) - g(x0, y0, fx, fy)) * u;
  const b = g(x0, y0 + 1, fx, fy - 1) + (g(x0 + 1, y0 + 1, fx - 1, fy - 1) - g(x0, y0 + 1, fx, fy - 1)) * u;
  return (a + (b - a) * v) * 1.4;
}

/** 可重複的多層雜訊（每層頻率加倍） */
function tileFbm(x: number, y: number, px: number, py: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    const f = 2 ** o;
    sum += amp * tileNoise(x * f, y * f, px * f, py * f, seed + o * 31);
    norm += amp;
    amp *= 0.5;
  }
  return sum / norm;
}

/** 可重複的細胞雜訊：到最近、第二近的點的距離（F1、F2） */
function tileCells(x: number, y: number, px: number, py: number, seed: number): [number, number] {
  const cx = Math.floor(x);
  const cy = Math.floor(y);
  let f1 = 9;
  let f2 = 9;
  for (let j = -1; j <= 1; j++)
    for (let i = -1; i <= 1; i++) {
      const ix = cx + i;
      const iy = cy + j;
      const ox = hash2(mod(ix, px), mod(iy, py), seed);
      const oy = hash2(mod(ix, px), mod(iy, py), seed + 7);
      const d = Math.hypot(ix + 0.15 + ox * 0.7 - x, iy + 0.15 + oy * 0.7 - y);
      if (d < f1) {
        f2 = f1;
        f1 = d;
      } else if (d < f2) f2 = d;
    }
  return [f1, f2];
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const smooth = (a: number, b: number, v: number) => {
  const t = clamp01((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/** 一種表面在 (u, v)（0～1，可重複）的高度與粗糙度 */
function sample(kind: FoliageSurface, u: number, v: number): [height: number, roughness: number] {
  switch (kind) {
    case 'bark': {
      // 縱向的裂溝網：沿著枝幹拉長的雜訊（橫的方向變化快、縱的方向慢），扭曲過；雜訊接近 0 的地方是裂溝
      const warp = tileFbm(u * 4, v * 2, 4, 2, 2, 5) * 0.35;
      // 重複的週期要是整數（貼圖的上下、左右才接得起來）
      const n1 = tileFbm(u * 9 + warp, v * 2, 9, 2, 3, 11);
      const n2 = tileFbm(u * 14 - warp, v * 3, 14, 3, 2, 13);
      const ridge = smooth(0.02, 0.3, Math.abs(n1)) * 0.7 + smooth(0.02, 0.25, Math.abs(n2)) * 0.3;
      // 細的纖維與小凹凸
      const fiber = tileFbm(u * 40, v * 4, 40, 4, 2, 23) * 0.5 + 0.5;
      const bumps = tileFbm(u * 10, v * 10, 10, 10, 2, 37) * 0.5 + 0.5;
      const h = clamp01(ridge * 0.72 + fiber * 0.13 + bumps * 0.15);
      return [h, clamp01(0.95 - h * 0.12)];
    }
    case 'rock': {
      // 起伏（扭曲過的多層雜訊）＋顆粒；裂縫只留一部分（細胞的邊，用雜訊挑掉大部分），不會像一塊一塊的地磚
      const wu = u + tileFbm(u * 2, v * 2, 2, 2, 2, 3) * 0.15;
      const wv = v + tileFbm(u * 2, v * 2, 2, 2, 2, 4) * 0.15;
      const base = tileFbm(wu * 3, wv * 3, 3, 3, 6, 51) * 0.5 + 0.5;
      const [f1, f2] = tileCells(wu * 3, wv * 3, 3, 3, 61);
      const keep = smooth(0.1, 0.35, tileFbm(u * 2, v * 2, 2, 2, 2, 67));
      const crack = (1 - smooth(0, 0.035, f2 - f1)) * keep;
      const grain = tileFbm(u * 48, v * 48, 48, 48, 2, 71) * 0.5 + 0.5;
      const h = clamp01(base * 0.8 + grain * 0.2 - crack * 0.35);
      // 凸起的地方被磨得比較光滑
      return [h, clamp01(0.92 - base * 0.28 + grain * 0.06)];
    }
    case 'wood': {
      const fiber = tileFbm(u * 32, v * 4, 32, 4, 3, 81) * 0.5 + 0.5;
      const [f1, f2] = tileCells(u * 3, v * 3, 3, 3, 91);
      const check = smooth(0, 0.04, f2 - f1);
      const h = clamp01(fiber * 0.35 + check * 0.65);
      return [h, clamp01(0.85 - fiber * 0.1)];
    }
    case 'soft': {
      const h = tileFbm(u * 3, v * 3, 3, 3, 3, 101) * 0.5 + 0.5;
      return [h, clamp01(0.55 + (1 - h) * 0.1)];
    }
  }
}

/** 產生一種表面的貼圖資料（RGBA，見檔案開頭）；測試、工具也可以直接用 */
export function surfacePixels(kind: FoliageSurface, size = SIZE): Uint8Array {
  const hs = new Float32Array(size * size);
  const rs = new Float32Array(size * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const [h, r] = sample(kind, (x + 0.5) / size, (y + 0.5) / size);
      hs[y * size + x] = h;
      rs[y * size + x] = r;
    }
  const out = new Uint8Array(size * size * 4);
  // 法線：高度的斜率（左右、上下相鄰的像素，邊緣繞回去，貼圖才能重複）；強度照像素大小換算
  const k = size / 48;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const at = (xx: number, yy: number) => hs[mod(yy, size) * size + mod(xx, size)];
      const dx = (at(x + 1, y) - at(x - 1, y)) * k;
      const dy = (at(x, y + 1) - at(x, y - 1)) * k;
      const len = Math.hypot(dx, dy, 1);
      const o = (y * size + x) * 4;
      out[o] = Math.round((-dx / len) * 127.5 + 127.5);
      out[o + 1] = Math.round((-dy / len) * 127.5 + 127.5);
      out[o + 2] = Math.round(hs[y * size + x] * 255);
      out[o + 3] = Math.round(rs[y * size + x] * 255);
    }
  return out;
}

const textures = new Map<FoliageSurface, THREE.DataTexture>();

/**
 * 一種表面的貼圖（第一次用到時產生，之後共用）
 * @param kind 表面
 */
export function foliageSurfaceTexture(kind: FoliageSurface): THREE.DataTexture {
  let t = textures.get(kind);
  if (t) return t;
  t = new THREE.DataTexture(surfacePixels(kind), SIZE, SIZE, THREE.RGBAFormat, THREE.UnsignedByteType);
  // 法線、高度、粗糙度是資料，不是顏色：不做 sRGB 轉換
  t.colorSpace = THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 4;
  t.needsUpdate = true;
  textures.set(kind, t);
  return t;
}
