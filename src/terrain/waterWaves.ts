/**
 * 水面的海浪與波紋（createWaterMesh 用）：照種子隨機產生，每一片海都不一樣，看不出重複。
 *
 * 海浪（swell）：Gerstner 波（GPU Gems 第 1 章，Tessendorf 的簡化）幾組疊起來。
 *   - 波長照對數分布（長的大、短的小，振幅和波長成正比：每一組的陡度差不多，像真的海況）
 *   - 方向集中在風向附近（短波散得比較開），相位隨機
 *   - 速度照深水的色散關係 ω = √(g·k)：長波跑得快、短波慢，疊起來的形狀一直在變、不會重複
 *   - 水面也前後移動（陡度 Q）：波峰尖、波谷寬
 *
 * 波紋（waves）：程式產生、可以無縫重複的法線貼圖，用隨機方向、整數波數的正弦波疊起來（頻譜：越短越弱）。
 * 水面用兩種大小往不同方向捲動，再用一個很大的尺度當「陣風」：有的地方波紋強、有的地方平靜。
 */
import * as THREE from 'three';

/** 一組 Gerstner 波：方向（單位向量 x、z）、波數 k（2π／波長）、角頻率、振幅、陡度 Q、相位 */
export interface GerstnerWave {
  dirX: number;
  dirZ: number;
  k: number;
  omega: number;
  amplitude: number;
  steepness: number;
  phase: number;
}

/** 固定的亂數（同一個種子同樣的結果） */
function rng(seed: number): () => number {
  let a = (Math.floor(seed) * 2654435761) >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 常態分布的亂數（Box–Muller） */
function gauss(r: () => number): number {
  return Math.sqrt(-2 * Math.log(Math.max(1e-9, r()))) * Math.cos(Math.PI * 2 * r());
}

const GRAVITY = 9.81;

/**
 * 海浪的參數：幾組 Gerstner 波（振幅加起來是 swell）
 * @param swell 海浪的高度（公尺）
 * @param wind 風向（度：0 是往 +x 吹，90 是往 +z）
 * @param seed 種子
 * @param count 幾組（預設 8）
 * @param minLength 最短的波長（公尺；水面網格每 2 公尺一個頂點，太短會鋸齒）
 */
export function gerstnerWaves(swell: number, wind: number, seed: number, count = 8, minLength = 8): GerstnerWave[] {
  if (swell <= 0) return [];
  const r = rng(seed * 31 + 7);
  // 主要的波長：浪越高波長越長（陡度大約 1/20～1/40）
  const longest = Math.max(minLength * 2, Math.min(120, swell * 45));
  const base = (wind * Math.PI) / 180;
  const waves: GerstnerWave[] = [];
  for (let i = 0; i < count; i++) {
    const t = i / Math.max(1, count - 1);
    // 波長從最長到最短，對數分布，再抖動一點
    const length = Math.max(minLength, longest * (minLength / longest) ** t * (0.85 + r() * 0.3));
    // 方向：風向附近，短波散得比較開（約 ±25°～±60°）
    const spread = ((25 + 35 * t) * Math.PI) / 180;
    const angle = base + gauss(r) * spread * 0.6;
    const k = (Math.PI * 2) / length;
    waves.push({
      dirX: Math.cos(angle),
      dirZ: Math.sin(angle),
      k,
      omega: Math.sqrt(GRAVITY * k),
      amplitude: length * (0.7 + r() * 0.6),
      steepness: 0,
      phase: r() * Math.PI * 2,
    });
  }
  // 振幅加起來是 swell
  const total = waves.reduce((s, w) => s + w.amplitude, 0);
  for (const w of waves) {
    w.amplitude *= swell / total;
    // 陡度：全部加起來不超過 0.7（超過會打結：水面自己穿過自己）
    w.steepness = 0.7 / (w.k * w.amplitude * waves.length);
  }
  return waves;
}

/**
 * 在 (x, z)、時間 t 的海浪高度（和著色器一樣的公式，不含水面前後的移動；測試、遊戲裡讓東西浮在水上可以用）
 * @param waves gerstnerWaves 的結果
 */
export function gerstnerHeight(waves: readonly GerstnerWave[], x: number, z: number, t: number): number {
  let y = 0;
  for (const w of waves) y += w.amplitude * Math.sin(w.k * (w.dirX * x + w.dirZ * z) - w.omega * t + w.phase);
  return y;
}

const SIZE = 256;

/**
 * 波紋貼圖的資料（RGBA，可以無縫重複）：R、G 是斜率（0～1 存 −1～1），B 是另一組雜訊（浪花的破碎、陣風），A 是高度
 * @param seed 種子
 * @param size 大小（像素）
 */
export function waterRipplePixels(seed = 1, size = SIZE): Uint8Array {
  const r = rng(seed * 17 + 3);
  // 隨機方向、整數波數的正弦波（整數才接得起來）：波數 2～28，振幅 ∝ 1／波數^1.5
  const make = (n: number, kmin: number, kmax: number) =>
    Array.from({ length: n }, () => {
      const a = r() * Math.PI * 2;
      const len = kmin + (kmax - kmin) * r() ** 1.5;
      const kx = Math.round(Math.cos(a) * len);
      const ky = Math.round(Math.sin(a) * len);
      const k = Math.max(1, Math.hypot(kx, ky));
      return { kx, ky, amp: 1 / k ** 1.5, phase: r() * Math.PI * 2 };
    }).filter((w) => w.kx !== 0 || w.ky !== 0);
  const ripples = make(40, 2, 28);
  const noise = make(28, 3, 20);
  const gx = new Float32Array(size * size);
  const gy = new Float32Array(size * size);
  const hs = new Float32Array(size * size);
  const ns = new Float32Array(size * size);
  let maxG = 1e-6;
  let maxH = 1e-6;
  let maxN = 1e-6;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const v = y / size;
      let h = 0;
      let dx = 0;
      let dy = 0;
      for (const w of ripples) {
        const p = Math.PI * 2 * (w.kx * u + w.ky * v) + w.phase;
        h += w.amp * Math.sin(p);
        const c = w.amp * Math.cos(p) * Math.PI * 2;
        dx += c * w.kx;
        dy += c * w.ky;
      }
      // 另一組：取絕對值（像一條一條的泡沫）
      let n = 0;
      for (const w of noise) n += w.amp * Math.abs(Math.sin(Math.PI * 2 * (w.kx * u + w.ky * v) + w.phase));
      const i = y * size + x;
      gx[i] = dx;
      gy[i] = dy;
      hs[i] = h;
      ns[i] = n;
      maxG = Math.max(maxG, Math.abs(dx), Math.abs(dy));
      maxH = Math.max(maxH, Math.abs(h));
      maxN = Math.max(maxN, n);
    }
  const out = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    out[i * 4] = Math.round((gx[i] / maxG) * 127.5 + 127.5);
    out[i * 4 + 1] = Math.round((gy[i] / maxG) * 127.5 + 127.5);
    out[i * 4 + 2] = Math.round((ns[i] / maxN) * 255);
    out[i * 4 + 3] = Math.round((hs[i] / maxH) * 127.5 + 127.5);
  }
  return out;
}

const textures = new Map<number, THREE.DataTexture>();

/**
 * 波紋貼圖（同一個種子共用一張）
 * @param seed 種子
 */
export function waterRippleTexture(seed = 1): THREE.DataTexture {
  const key = Math.floor(seed);
  let t = textures.get(key);
  if (t) return t;
  t = new THREE.DataTexture(waterRipplePixels(key), SIZE, SIZE, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.colorSpace = THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 8;
  t.needsUpdate = true;
  textures.set(key, t);
  return t;
}
