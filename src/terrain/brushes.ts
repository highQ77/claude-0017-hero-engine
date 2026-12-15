/**
 * 地形筆刷：改高度（升高、降低、平滑、整平、雜訊、梯田、蓋章、侵蝕、斜面整平、推移、收縮；坡道 applyRamp）
 * 與畫通道圖（貼圖混合、植被密度）。
 * 筆刷可以是圓形或形狀圖（stamp，可旋轉），再乘上遮罩（mask：只畫在某個坡度、高度、貼圖層上；見 brushShapes.ts）。
 * 整塊地形的侵蝕：hydraulicErosion（水力：溝壑與堆積）、thermalErosion（熱：太陡的地方土石滑下）。
 * 編輯器每幀呼叫一次（滑鼠按著時），回傳改到的範圍（網格、貼圖只更新那裡）；遊戲也可以用（例如爆炸挖坑）。
 *
 * 筆刷的位置、半徑是地形座標（公尺）；strength 是每秒的量（高度筆刷：公尺／秒，通道：每秒幾成）。
 */
import type { GridRect, Heightmap } from './heightmap';

/** 筆刷 */
export interface TerrainBrush {
  /** 中心（地形座標） */
  x: number;
  /** 中心（地形座標） */
  z: number;
  /** 半徑（公尺） */
  radius: number;
  /** 強度（高度筆刷：公尺／秒；平滑、整平：每秒接近幾成；通道：每秒加幾成） */
  strength: number;
  /** 軟邊（0：邊緣硬，1：從中心就開始變弱） */
  falloff: number;
  /** 筆刷形狀圖（不給時是圓形；見 brushShapes.ts）：蓋住 2 × radius 的正方形，值是強度 0～1 */
  stamp?: BrushStamp | null;
  /** 形狀圖的旋轉（弧度，從上往下看逆時針） */
  angle?: number;
  /** 遮罩：(x, z) 的強度倍率 0～1（例如只畫在某個坡度、高度、貼圖層上；見 brushMask） */
  mask?: ((x: number, z: number) => number) | null;
  /**
   * 只畫在這些半平面裡（每個是法線 [nx, nz]：nx·x + nz·z 大於 0 的那一邊，剛好在線上時一半；最多 2 個）。
   * 對稱繪製用：原本的筆刷與鏡像的筆刷各畫自己那一邊，蓋到對稱軸時重疊的地方不會畫兩次
   */
  clip?: readonly (readonly [number, number])[] | null;
}

/**
 * 半平面的倍率（TerrainBrush.clip）
 * @param clip 半平面
 * @param x 地形座標的 x
 * @param z 地形座標的 z
 */
export function brushClipAt(clip: TerrainBrush['clip'], x: number, z: number): number {
  if (!clip) return 1;
  let k = 1;
  for (const [nx, nz] of clip) {
    const s = nx * x + nz * z;
    if (s < -1e-6) return 0;
    if (s <= 1e-6) k *= 0.5;
  }
  return k;
}

/** 筆刷形狀圖：size × size 個 0～1 的值（第 y 列第 x 個在 data[y × size + x]） */
export interface BrushStamp {
  /** 每邊幾個像素 */
  size: number;
  /** 強度 */
  data: Float32Array;
}

/**
 * 高度筆刷的種類（terrace：梯田、stamp：蓋章（一次印上形狀圖）、erode：水力侵蝕、
 * plane：斜面整平（整平到 options.plane 的斜面）、smudge：推移（地形跟著游標移動的方向推過去）、
 * pinch：收縮（往筆刷中心收，山脊、稜線變尖））
 */
export type HeightTool =
  | 'raise'
  | 'lower'
  | 'smooth'
  | 'flatten'
  | 'noise'
  | 'terrace'
  | 'stamp'
  | 'erode'
  | 'plane'
  | 'smudge'
  | 'pinch';

/** 斜面：通過 (x0, y0, z0) 與 (x1, y1, z1)，和這兩點的連線垂直的方向是水平的 */
export interface BrushPlane {
  /** 第一點的 x（地形座標，公尺） */
  x0: number;
  /** 第一點的 z */
  z0: number;
  /** 第一點的高度 */
  y0: number;
  /** 第二點的 x */
  x1: number;
  /** 第二點的 z */
  z1: number;
  /** 第二點的高度 */
  y1: number;
}

/**
 * 斜面在 (x, z) 的高度（兩點的連線外面照樣延伸）
 * @param p 斜面
 * @param x 地形座標的 x
 * @param z 地形座標的 z
 */
export function planeHeight(p: BrushPlane, x: number, z: number): number {
  const dx = p.x1 - p.x0;
  const dz = p.z1 - p.z0;
  const len2 = dx * dx + dz * dz;
  if (len2 < 1e-9) return p.y0;
  const t = ((x - p.x0) * dx + (z - p.z0) * dz) / len2;
  return p.y0 + (p.y1 - p.y0) * t;
}

/** 高度筆刷的額外設定 */
export interface HeightToolOptions {
  /** flatten：整平到的高度（公尺；不給時用筆刷中心開始時的高度，由呼叫的程式決定） */
  target?: number;
  /** noise：雜訊的大小（公尺；越大起伏越寬） */
  noiseScale?: number;
  /** noise：種子 */
  seed?: number;
  /** terrace：每一階的高度（公尺，預設 2） */
  step?: number;
  /** terrace：階梯邊緣的銳利度（0：斜坡，1：垂直的階，預設 0.8） */
  sharpness?: number;
  /** stamp：印上去的高度（公尺；負數往下挖）。從 target 開始算，已經比較高（挖的時候比較低）的地方不變 */
  amount?: number;
  /** plane：整平到的斜面 */
  plane?: BrushPlane | null;
  /** smudge：這一下游標移動了多少（地形座標，公尺）；地形往這個方向推 */
  dx?: number;
  /** smudge：這一下游標移動了多少（z） */
  dz?: number;
}

/**
 * 筆刷在距離 d 的強度（0～1）：半徑 × (1 - falloff) 以內是 1，之後平滑地降到半徑處的 0
 * @param d 和中心的距離
 * @param radius 半徑
 * @param falloff 軟邊
 */
export function brushWeight(d: number, radius: number, falloff: number): number {
  if (d >= radius) return 0;
  const inner = radius * (1 - Math.max(0, Math.min(1, falloff)));
  if (d <= inner) return 1;
  const t = (d - inner) / (radius - inner);
  return 1 - t * t * (3 - 2 * t);
}

/**
 * 筆刷在 (x, z) 的強度（0～1）：圓形（brushWeight）或形狀圖（旋轉、雙線性內插），再乘上遮罩
 * @param b 筆刷
 * @param x 地形座標的 x
 * @param z 地形座標的 z
 */
export function brushWeightAt(b: TerrainBrush, x: number, z: number): number {
  const dx = x - b.x;
  const dz = z - b.z;
  let w: number;
  if (b.stamp) {
    const a = b.angle ?? 0;
    const c = Math.cos(a);
    const s = Math.sin(a);
    // 轉回形狀圖的座標（-1～1）
    const u = (dx * c + dz * s) / b.radius;
    const v = (-dx * s + dz * c) / b.radius;
    if (u <= -1 || u >= 1 || v <= -1 || v >= 1) return 0;
    w = sampleStamp(b.stamp, (u + 1) / 2, (v + 1) / 2);
  } else w = brushWeight(Math.hypot(dx, dz), b.radius, b.falloff);
  if (w <= 0) return 0;
  if (b.clip) w *= brushClipAt(b.clip, x, z);
  if (w <= 0) return 0;
  return b.mask ? w * Math.max(0, Math.min(1, b.mask(x, z))) : w;
}

/**
 * 形狀圖在 (u, v) 的值（0～1 的座標，雙線性內插）
 * @param stamp 形狀圖
 * @param u 橫的位置（0～1）
 * @param v 直的位置（0～1）
 */
export function sampleStamp(stamp: BrushStamp, u: number, v: number): number {
  const n = stamp.size;
  const fx = Math.max(0, Math.min(n - 1, u * (n - 1)));
  const fy = Math.max(0, Math.min(n - 1, v * (n - 1)));
  const x0 = Math.min(n - 2, Math.floor(fx));
  const y0 = Math.min(n - 2, Math.floor(fy));
  const tx = fx - x0;
  const ty = fy - y0;
  const d = stamp.data;
  const i = y0 * n + x0;
  const top = d[i] * (1 - tx) + d[i + 1] * tx;
  const bottom = d[i + n] * (1 - tx) + d[i + n + 1] * tx;
  return top * (1 - ty) + bottom * ty;
}

/** 筆刷蓋到的範圍的半徑（形狀圖旋轉時，正方形的角在 √2 × radius） */
function reachOf(b: TerrainBrush): number {
  return b.stamp ? b.radius * Math.SQRT2 : b.radius;
}

/** 筆刷蓋到的格點範圍（裁到地圖內）；完全在外面時回傳 null */
function rectOf(
  b: TerrainBrush,
  cols: number,
  rows: number,
  colOf: (x: number) => number,
  rowOf: (z: number) => number,
): GridRect | null {
  const reach = reachOf(b);
  const c0 = Math.max(0, Math.floor(colOf(b.x - reach)));
  const c1 = Math.min(cols - 1, Math.ceil(colOf(b.x + reach)));
  const r0 = Math.max(0, Math.floor(rowOf(b.z - reach)));
  const r1 = Math.min(rows - 1, Math.ceil(rowOf(b.z + reach)));
  return c0 > c1 || r0 > r1 ? null : { c0, r0, c1, r1 };
}

/**
 * 用高度筆刷改高度圖
 * @param hm 高度圖
 * @param tool 種類
 * @param b 筆刷
 * @param dt 這一次的秒數（滑鼠按著時每幀的時間）
 * @param options 整平的高度、雜訊的大小與種子
 * @returns 改到的格點範圍（沒有改到時 null）
 * @example
 * const rect = applyHeightBrush(hm, 'raise', { x: 0, z: 0, radius: 5, strength: 2, falloff: 0.5 }, 1 / 60);
 */
export function applyHeightBrush(
  hm: Heightmap,
  tool: HeightTool,
  b: TerrainBrush,
  dt: number,
  options: HeightToolOptions = {},
): GridRect | null {
  const rect = rectOf(
    b,
    hm.cols,
    hm.rows,
    (x) => hm.colOf(x),
    (z) => hm.rowOf(z),
  );
  if (!rect) return null;
  if (tool === 'erode') {
    // 在筆刷範圍裡落下水滴（數量依面積與強度），只侵蝕筆刷蓋到的地方
    const area = Math.PI * b.radius * b.radius;
    const drops = Math.max(1, Math.round((area / (hm.cellX * hm.cellZ)) * Math.min(1, b.strength * dt) * 0.5));
    return hydraulicErosion(hm, { droplets: drops, seed: options.seed ?? Math.floor(Math.random() * 1e9), brush: b });
  }
  const { cols, data } = hm;
  // 平滑、推移、收縮要用改之前的值
  const before = tool === 'smooth' || tool === 'smudge' || tool === 'pinch' ? data.slice() : data;
  // 改之前的高度在 (x, z)（雙線性內插）
  const sampleBefore = (x: number, z: number) => {
    const fc = Math.max(0, Math.min(cols - 1, hm.colOf(x)));
    const fr = Math.max(0, Math.min(hm.rows - 1, hm.rowOf(z)));
    const c0 = Math.min(cols - 2, Math.floor(fc));
    const r0 = Math.min(hm.rows - 2, Math.floor(fr));
    const u = fc - c0;
    const v = fr - r0;
    const i = r0 * cols + c0;
    const top = before[i] * (1 - u) + before[i + 1] * u;
    const bottom = before[i + cols] * (1 - u) + before[i + cols + 1] * u;
    return top * (1 - v) + bottom * v;
  };
  const plane = options.plane ?? null;
  const mdx = options.dx ?? 0;
  const mdz = options.dz ?? 0;
  if (tool === 'smudge' && Math.hypot(mdx, mdz) < 1e-6) return null;
  if (tool === 'plane' && !plane) return null;
  const step = Math.max(0.01, options.step ?? 2);
  const sharp = Math.max(0, Math.min(1, options.sharpness ?? 0.8));
  const amount = options.amount ?? 0;
  const at = (c: number, r: number) =>
    before[Math.max(0, Math.min(hm.rows - 1, r)) * cols + Math.max(0, Math.min(cols - 1, c))];
  const target = options.target ?? hm.sample(b.x, b.z);
  const scale = Math.max(0.01, options.noiseScale ?? b.radius);
  const seed = options.seed ?? 0;
  const k = Math.min(1, b.strength * dt);
  for (let r = rect.r0; r <= rect.r1; r++) {
    const z = hm.zOf(r);
    for (let c = rect.c0; c <= rect.c1; c++) {
      const x = hm.xOf(c);
      const w = brushWeightAt(b, x, z);
      if (w <= 0) continue;
      const i = r * cols + c;
      switch (tool) {
        case 'raise':
          data[i] += b.strength * dt * w;
          break;
        case 'lower':
          data[i] -= b.strength * dt * w;
          break;
        case 'smooth': {
          const avg =
            (at(c - 1, r - 1) +
              at(c, r - 1) +
              at(c + 1, r - 1) +
              at(c - 1, r) +
              at(c, r) +
              at(c + 1, r) +
              at(c - 1, r + 1) +
              at(c, r + 1) +
              at(c + 1, r + 1)) /
            9;
          data[i] += (avg - data[i]) * Math.min(1, k * w * 4);
          break;
        }
        case 'flatten':
          data[i] += (target - data[i]) * Math.min(1, k * w * 4);
          break;
        case 'noise':
          data[i] += fbm(x / scale, z / scale, seed) * b.strength * dt * w;
          break;
        case 'terrace':
          data[i] += (terrace(data[i], step, sharp) - data[i]) * Math.min(1, k * w * 4);
          break;
        case 'plane':
          data[i] += (planeHeight(plane!, x, z) - data[i]) * Math.min(1, k * w * 4);
          break;
        case 'smudge': {
          // 推移：這一點換成游標移動前在它後面的那一點的高度（筆刷中心推得最多）
          const f = Math.min(1, Math.max(0, b.strength)) * w;
          data[i] += (sampleBefore(x - mdx * f, z - mdz * f) - data[i]) * f;
          break;
        }
        case 'pinch': {
          // 收縮：從離中心比較遠的地方取高度（地形往中心收，稜線變尖）
          const f = Math.min(0.5, k) * w;
          data[i] = sampleBefore(x + (x - b.x) * f, z + (z - b.z) * f);
          break;
        }
        case 'stamp': {
          // 一次印上去（不看 dt）：比現在高（挖的時候比現在低）才改
          const want = target + amount * w;
          data[i] = amount >= 0 ? Math.max(data[i], want) : Math.min(data[i], want);
          break;
        }
      }
    }
  }
  return rect;
}

/**
 * 梯田：高度換成一階一階的（每階 step 公尺）；sharpness 越大階的邊越陡
 * @param h 高度
 * @param step 每一階的高度
 * @param sharpness 0～1
 */
export function terrace(h: number, step: number, sharpness: number): number {
  const base = Math.floor(h / step) * step;
  const t = (h - base) / step;
  // 每一階的上半部是平的、邊緣往上一階的地方變陡（sharpness 1 時是垂直的）
  const edge = Math.max(1e-3, 1 - sharpness);
  const u = Math.max(0, (t - (1 - edge)) / edge);
  return base + step * u * u * (3 - 2 * u);
}

/** 坡道的端點（地形座標；y 是那裡的高度） */
export interface RampPoint {
  /** 地形座標的 x（公尺） */
  x: number;
  /** 地形座標的 z（公尺） */
  z: number;
  /** 這一端的高度（公尺） */
  y: number;
}

/**
 * 坡道：從 a 到 b 拉出平順的斜坡（寬 width 公尺；兩側依 falloff 漸變到原本的地面）
 * @param hm 高度圖
 * @param a 起點（高度用 a.y）
 * @param b 終點（高度用 b.y）
 * @param width 坡道的寬（公尺）
 * @param falloff 兩側的軟邊（0～1）
 * @param mask 遮罩（可省略）
 * @returns 改到的範圍
 */
export function applyRamp(
  hm: Heightmap,
  a: RampPoint,
  b: RampPoint,
  width: number,
  falloff: number,
  mask?: ((x: number, z: number) => number) | null,
): GridRect | null {
  const half = Math.max(0.01, width / 2);
  const c0 = Math.max(0, Math.floor(hm.colOf(Math.min(a.x, b.x) - half)));
  const c1 = Math.min(hm.cols - 1, Math.ceil(hm.colOf(Math.max(a.x, b.x) + half)));
  const r0 = Math.max(0, Math.floor(hm.rowOf(Math.min(a.z, b.z) - half)));
  const r1 = Math.min(hm.rows - 1, Math.ceil(hm.rowOf(Math.max(a.z, b.z) + half)));
  if (c0 > c1 || r0 > r1) return null;
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len2 = dx * dx + dz * dz;
  for (let r = r0; r <= r1; r++) {
    const z = hm.zOf(r);
    for (let c = c0; c <= c1; c++) {
      const x = hm.xOf(c);
      const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / len2)) : 0;
      const d = Math.hypot(x - (a.x + dx * t), z - (a.z + dz * t));
      let w = brushWeight(d, half, falloff);
      if (w <= 0) continue;
      if (mask) w *= Math.max(0, Math.min(1, mask(x, z)));
      // 兩端也平順（smoothstep 的高度曲線）
      const e = t * t * (3 - 2 * t);
      const want = a.y + (b.y - a.y) * e;
      const i = r * hm.cols + c;
      hm.data[i] += (want - hm.data[i]) * w;
    }
  }
  return { c0, r0, c1, r1 };
}

// ───────── 侵蝕 ─────────

/** 水力侵蝕的設定 */
export interface HydraulicErosionOptions {
  /** 落下幾滴水（越多侵蝕越明顯；整塊地形大約格點數的 0.5～2 倍） */
  droplets: number;
  /** 種子 */
  seed?: number;
  /** 只在這個筆刷範圍裡落下、改高度（不給時整塊地形） */
  brush?: TerrainBrush;
  /** 每一滴最多流幾步（預設 40） */
  maxSteps?: number;
  /** 慣性（0～1，越大水越直直地流，預設 0.05） */
  inertia?: number;
  /** 帶走泥沙的能力（預設 4） */
  capacity?: number;
  /** 侵蝕速度（0～1，預設 0.3） */
  erode?: number;
  /** 沉積速度（0～1，預設 0.3） */
  deposit?: number;
  /** 蒸發（0～1，預設 0.01） */
  evaporate?: number;
  /** 侵蝕的半徑（格，預設 2：溝的寬度） */
  radius?: number;
}

/**
 * 水力侵蝕：水滴從隨機的地方落下、沿著坡往下流，流得快的地方帶走泥沙、慢下來的地方堆積，
 * 山上出現自然的溝壑、山腳出現堆積的扇形地
 * @param hm 高度圖（直接改）
 * @param options 水滴數、種子、範圍…
 * @returns 改到的範圍（沒有改到時 null）
 */
export function hydraulicErosion(hm: Heightmap, options: HydraulicErosionOptions): GridRect | null {
  const {
    droplets,
    maxSteps = 40,
    inertia = 0.05,
    capacity = 4,
    erode = 0.3,
    deposit = 0.3,
    evaporate = 0.01,
    radius = 2,
    brush,
  } = options;
  const { cols, rows, data } = hm;
  // 用「格」當單位算坡度：高度除以格子的大小（大的地形、小的地形侵蝕起來一樣）
  const cell = (hm.cellX + hm.cellZ) / 2;
  const minSlope = 0.01;
  const gravity = 4;
  // 侵蝕的範圍（每一格的權重）
  const offsets: [number, number, number][] = [];
  let wsum = 0;
  for (let dy = -radius; dy <= radius; dy++)
    for (let dx = -radius; dx <= radius; dx++) {
      const d = Math.hypot(dx, dy);
      if (d > radius) continue;
      const w = 1 - d / (radius + 1);
      offsets.push([dx, dy, w]);
      wsum += w;
    }
  for (const o of offsets) o[2] /= wsum;
  let rng = (options.seed ?? 1) >>> 0 || 1;
  const rand = () => {
    rng ^= rng << 13;
    rng ^= rng >>> 17;
    rng ^= rng << 5;
    return (rng >>> 0) / 4294967296;
  };
  const reach = brush ? reachOf(brush) : 0;
  const bx0 = brush ? Math.max(0, hm.colOf(brush.x - reach)) : 0;
  const bx1 = brush ? Math.min(cols - 1, hm.colOf(brush.x + reach)) : cols - 1;
  const by0 = brush ? Math.max(0, hm.rowOf(brush.z - reach)) : 0;
  const by1 = brush ? Math.min(rows - 1, hm.rowOf(brush.z + reach)) : rows - 1;
  if (bx0 > bx1 || by0 > by1) return null;
  let c0 = cols;
  let r0 = rows;
  let c1 = -1;
  let r1 = -1;
  // 高度與坡度（格的單位）
  const heightGrad = (px: number, py: number, out: number[]) => {
    const x = Math.min(cols - 2, Math.floor(px));
    const y = Math.min(rows - 2, Math.floor(py));
    const u = px - x;
    const v = py - y;
    const i = y * cols + x;
    const a = data[i] / cell;
    const b = data[i + 1] / cell;
    const c = data[i + cols] / cell;
    const d = data[i + cols + 1] / cell;
    out[0] = (b - a) * (1 - v) + (d - c) * v;
    out[1] = (c - a) * (1 - u) + (d - b) * u;
    out[2] = a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v;
  };
  const g = [0, 0, 0];
  const g2 = [0, 0, 0];
  // 筆刷的權重（只在筆刷裡改；邊緣漸變）
  const weightAt = (cx: number, cy: number) => (brush ? brushWeightAt(brush, hm.xOf(cx), hm.zOf(cy)) : 1);
  const change = (cx: number, cy: number, dh: number) => {
    if (cx < 0 || cy < 0 || cx >= cols || cy >= rows) return 0;
    const w = weightAt(cx, cy);
    if (w <= 0) return 0;
    data[cy * cols + cx] += dh * w * cell;
    if (cx < c0) c0 = cx;
    if (cx > c1) c1 = cx;
    if (cy < r0) r0 = cy;
    if (cy > r1) r1 = cy;
    return dh * w;
  };
  for (let n = 0; n < droplets; n++) {
    let px = bx0 + rand() * (bx1 - bx0);
    let py = by0 + rand() * (by1 - by0);
    if (brush && weightAt(Math.round(px), Math.round(py)) <= 0) continue;
    let dirX = 0;
    let dirY = 0;
    let speed = 1;
    let water = 1;
    let sediment = 0;
    // 水滴停下或流出地形時，帶著的泥沙放在最後的位置（總量不變）
    let lx = px;
    let ly = py;
    for (let step = 0; step < maxSteps; step++) {
      const ix = Math.floor(px);
      const iy = Math.floor(py);
      const u = px - ix;
      const v = py - iy;
      lx = px;
      ly = py;
      heightGrad(px, py, g);
      dirX = dirX * inertia - g[0] * (1 - inertia);
      dirY = dirY * inertia - g[1] * (1 - inertia);
      const len = Math.hypot(dirX, dirY);
      if (len < 1e-9) break;
      dirX /= len;
      dirY /= len;
      px += dirX;
      py += dirY;
      if (px < 0 || py < 0 || px >= cols - 1 || py >= rows - 1) break;
      heightGrad(px, py, g2);
      const dh = g2[2] - g[2];
      const cap = Math.max(-dh, minSlope) * speed * water * capacity;
      if (sediment > cap || dh > 0) {
        // 往上坡或帶太多：堆積在原本的格子（雙線性分配到四個格點）
        const amount = dh > 0 ? Math.min(dh, sediment) : (sediment - cap) * deposit;
        sediment -= amount;
        let put = 0;
        put += change(ix, iy, amount * (1 - u) * (1 - v));
        put += change(ix + 1, iy, amount * u * (1 - v));
        put += change(ix, iy + 1, amount * (1 - u) * v);
        put += change(ix + 1, iy + 1, amount * u * v);
        sediment += amount - put;
      } else {
        // 侵蝕：最多挖到和下一步一樣低，分散到半徑內的格點
        const amount = Math.min((cap - sediment) * erode, -dh);
        let took = 0;
        for (const [ox, oy, w] of offsets) took -= change(ix + ox, iy + oy, -amount * w);
        sediment += took;
      }
      speed = Math.sqrt(Math.max(0, speed * speed + dh * -gravity));
      water *= 1 - evaporate;
    }
    if (sediment > 0) {
      const ix = Math.min(cols - 2, Math.floor(lx));
      const iy = Math.min(rows - 2, Math.floor(ly));
      const u = lx - ix;
      const v = ly - iy;
      change(ix, iy, sediment * (1 - u) * (1 - v));
      change(ix + 1, iy, sediment * u * (1 - v));
      change(ix, iy + 1, sediment * (1 - u) * v);
      change(ix + 1, iy + 1, sediment * u * v);
    }
  }
  return c1 < 0 ? null : { c0, r0, c1, r1 };
}

/** 熱侵蝕的設定 */
export interface ThermalErosionOptions {
  /** 跑幾次（越多越平順，預設 20） */
  iterations?: number;
  /** 休止角（度）：比這個陡的地方，土石往下滑（預設 35） */
  talus?: number;
  /** 每次滑下的比例（0～0.5，預設 0.4） */
  amount?: number;
  /** 只在這個筆刷範圍裡（不給時整塊地形） */
  brush?: TerrainBrush;
}

/**
 * 熱侵蝕：比休止角陡的地方，土石往低的鄰居滑下去（懸崖邊緣變圓、山腳堆出碎石坡）
 * @param hm 高度圖（直接改）
 * @param options 次數、休止角
 * @returns 改到的範圍
 */
export function thermalErosion(hm: Heightmap, options: ThermalErosionOptions = {}): GridRect | null {
  const { iterations = 20, talus = 35, amount = 0.4, brush } = options;
  const { cols, rows, data } = hm;
  const rect = brush
    ? rectOf(
        brush,
        cols,
        rows,
        (x) => hm.colOf(x),
        (z) => hm.rowOf(z),
      )
    : fullGrid(hm);
  if (!rect) return null;
  const tanT = Math.tan((Math.max(0, Math.min(89, talus)) * Math.PI) / 180);
  const nb: [number, number, number][] = [
    [1, 0, hm.cellX],
    [-1, 0, hm.cellX],
    [0, 1, hm.cellZ],
    [0, -1, hm.cellZ],
  ];
  const k = Math.max(0, Math.min(0.5, amount));
  const w = new Float32Array((rect.c1 - rect.c0 + 1) * (rect.r1 - rect.r0 + 1));
  const rw = rect.c1 - rect.c0 + 1;
  for (let r = rect.r0; r <= rect.r1; r++)
    for (let c = rect.c0; c <= rect.c1; c++)
      w[(r - rect.r0) * rw + (c - rect.c0)] = brush ? brushWeightAt(brush, hm.xOf(c), hm.zOf(r)) : 1;
  const delta = new Float32Array(cols * rows);
  for (let it = 0; it < iterations; it++) {
    delta.fill(0);
    for (let r = rect.r0; r <= rect.r1; r++)
      for (let c = rect.c0; c <= rect.c1; c++) {
        const ww = w[(r - rect.r0) * rw + (c - rect.c0)];
        if (ww <= 0) continue;
        const i = r * cols + c;
        const h = data[i];
        let total = 0;
        let maxDiff = 0;
        const diffs = [0, 0, 0, 0];
        for (let n = 0; n < 4; n++) {
          const [dc, dr, dist] = nb[n];
          const cc = c + dc;
          const rr = r + dr;
          if (cc < 0 || rr < 0 || cc >= cols || rr >= rows) continue;
          const d = h - data[rr * cols + cc] - tanT * dist;
          if (d > 0) {
            diffs[n] = d;
            total += d;
            if (d > maxDiff) maxDiff = d;
          }
        }
        if (total <= 0) continue;
        const move = maxDiff * k * ww;
        delta[i] -= move;
        for (let n = 0; n < 4; n++) {
          if (!diffs[n]) continue;
          const [dc, dr] = nb[n];
          delta[(r + dr) * cols + (c + dc)] += (move * diffs[n]) / total;
        }
      }
    for (let i = 0; i < delta.length; i++) if (delta[i]) data[i] += delta[i];
  }
  return {
    c0: Math.max(0, rect.c0 - 1),
    r0: Math.max(0, rect.r0 - 1),
    c1: Math.min(cols - 1, rect.c1 + 1),
    r1: Math.min(rows - 1, rect.r1 + 1),
  };
}

function fullGrid(hm: { cols: number; rows: number }): GridRect {
  return { c0: 0, r0: 0, c1: hm.cols - 1, r1: hm.rows - 1 };
}

// ───────── 雜訊 ─────────

/** 整數格點的亂數（-1～1） */
function hash(ix: number, iz: number, seed: number): number {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263) ^ Math.imul(seed + 1, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return ((h >>> 0) / 4294967295) * 2 - 1;
}

/** 數值雜訊（value noise，平滑內插），大約 -1～1 */
export function valueNoise(x: number, z: number, seed = 0): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const u = fx * fx * (3 - 2 * fx);
  const v = fz * fz * (3 - 2 * fz);
  const a = hash(ix, iz, seed);
  const b = hash(ix + 1, iz, seed);
  const c = hash(ix, iz + 1, seed);
  const d = hash(ix + 1, iz + 1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

/**
 * 碎形雜訊（好幾層不同大小的雜訊疊在一起），大約 -1～1
 * @param x 座標（除以雜訊的大小）
 * @param z 座標（除以雜訊的大小）
 * @param seed 種子
 * @param octaves 層數
 */
export function fbm(x: number, z: number, seed = 0, octaves = 4): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    sum += valueNoise(x * freq, z * freq, seed + o * 17) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / norm;
}

/** fillNoise 的設定 */
export interface FillNoiseOptions {
  /** 最高的起伏（公尺；結果在 0～height） */
  height: number;
  /** 雜訊的大小（公尺；大約一個山丘多寬） */
  scale: number;
  /** 種子（預設 0） */
  seed?: number;
  /** 疊幾層（預設 5；越多細節越多） */
  octaves?: number;
}

/**
 * 產生雜訊地形（新增地形時用）
 * @param hm 高度圖（直接改）
 * @param options 高度、雜訊的大小、種子、層數
 */
export function fillNoise(hm: Heightmap, options: FillNoiseOptions): void {
  const { height, scale, seed = 0, octaves = 5 } = options;
  for (let r = 0; r < hm.rows; r++)
    for (let c = 0; c < hm.cols; c++)
      hm.data[r * hm.cols + c] = ((fbm(hm.xOf(c) / scale, hm.zOf(r) / scale, seed, octaves) + 1) / 2) * height;
}

// ───────── 通道圖：貼圖混合、植被密度 ─────────

/**
 * 通道圖：每個像素 4 個 0～255 的值（貼圖混合：每個通道一層的權重；植被：每個通道一種植被的密度）。
 * 像素和地形的對應跟高度圖一樣：第 0 個像素在地形的邊上，最後一個在另一邊。
 */
export class ChannelMap {
  /** RGBA，第 y 列第 x 個像素在 data[(y × width + x) × 4] */
  readonly data: Uint8Array;

  /**
   * @param width 寬（像素，至少 2）
   * @param height 高（像素，至少 2）
   * @param sizeX 地形的寬（公尺）
   * @param sizeZ 地形的深（公尺）
   * @param data 內容（長度 width × height × 4；不給時全部是 0）
   */
  constructor(
    readonly width: number,
    readonly height: number,
    readonly sizeX: number,
    readonly sizeZ: number,
    data?: Uint8Array,
  ) {
    if (!(width >= 2 && height >= 2)) throw new Error(`通道圖的大小不對：${width}×${height}（每邊至少 2）`);
    if (data && data.length !== width * height * 4)
      throw new Error(`通道圖的資料長度是 ${data.length}，應該是 ${width * height * 4}`);
    this.data = data ?? new Uint8Array(width * height * 4);
  }

  /** 複製一份（復原用） */
  clone(): ChannelMap {
    return new ChannelMap(this.width, this.height, this.sizeX, this.sizeZ, this.data.slice());
  }

  /**
   * x 座標換成像素（有小數）
   * @param x 地形座標的 x
   */
  pxOf(x: number): number {
    return ((x + this.sizeX / 2) / this.sizeX) * (this.width - 1);
  }
  /**
   * z 座標換成像素列（有小數）
   * @param z 地形座標的 z
   */
  pyOf(z: number): number {
    return ((z + this.sizeZ / 2) / this.sizeZ) * (this.height - 1);
  }
  /**
   * 像素的 x 座標
   * @param px 第幾個像素（可以有小數）
   */
  xOf(px: number): number {
    return -this.sizeX / 2 + (px / (this.width - 1)) * this.sizeX;
  }
  /**
   * 像素列的 z 座標
   * @param py 第幾列（可以有小數）
   */
  zOf(py: number): number {
    return -this.sizeZ / 2 + (py / (this.height - 1)) * this.sizeZ;
  }

  /**
   * (x, z) 某個通道的值（0～1，雙線性內插）
   * @param x 地形座標的 x
   * @param z 地形座標的 z
   * @param channel 第幾個通道（0～3）
   */
  sample(x: number, z: number, channel: number): number {
    const fx = Math.max(0, Math.min(this.width - 1, this.pxOf(x)));
    const fy = Math.max(0, Math.min(this.height - 1, this.pyOf(z)));
    const x0 = Math.min(this.width - 2, Math.floor(fx));
    const y0 = Math.min(this.height - 2, Math.floor(fy));
    const u = fx - x0;
    const v = fy - y0;
    const at = (px: number, py: number) => this.data[(py * this.width + px) * 4 + channel];
    const top = at(x0, y0) * (1 - u) + at(x0 + 1, y0) * u;
    const bottom = at(x0, y0 + 1) * (1 - u) + at(x0 + 1, y0 + 1) * u;
    return (top * (1 - v) + bottom * v) / 255;
  }

  /**
   * 全部填同一個值（四個通道，0～255）
   * @param r 第一個通道
   * @param g 第二個通道
   * @param b 第三個通道
   * @param a 第四個通道
   */
  fill(r: number, g: number, b: number, a: number): void {
    for (let i = 0; i < this.data.length; i += 4) {
      this.data[i] = r;
      this.data[i + 1] = g;
      this.data[i + 2] = b;
      this.data[i + 3] = a;
    }
  }
}

/**
 * 用筆刷畫通道圖
 * - normalize（貼圖混合）：這個通道增加，其他通道等比例減少，四個加起來維持 255
 * - 不 normalize（植被密度）：只改這個通道；strength 是負數時減少（橡皮擦）
 * @param map 通道圖
 * @param channel 第幾個通道（0～3）
 * @param b 筆刷（strength：每秒幾成，例如 2 表示 0.5 秒畫滿）
 * @param dt 這一次的秒數
 * @param normalize 其他通道一起調整，維持總和
 * @param target 畫到多少為止（0～1，預設 1）
 * @returns 改到的像素範圍（沒有改到時 null）
 */
export function paintChannel(
  map: ChannelMap,
  channel: number,
  b: TerrainBrush,
  dt: number,
  normalize: boolean,
  target = 1,
): GridRect | null {
  const rect = rectOf(
    b,
    map.width,
    map.height,
    (x) => map.pxOf(x),
    (z) => map.pyOf(z),
  );
  if (!rect) return null;
  const goal = Math.max(0, Math.min(1, target)) * 255;
  const d = map.data;
  for (let y = rect.r0; y <= rect.r1; y++) {
    const z = map.zOf(y);
    for (let x = rect.c0; x <= rect.c1; x++) {
      const w = brushWeightAt(b, map.xOf(x), z);
      if (w <= 0) continue;
      const i = (y * map.width + x) * 4;
      const cur = d[i + channel];
      const step = Math.abs(b.strength) * dt * w * 255;
      // 往目標移動（strength 負數：往 0 移動）
      const want = b.strength < 0 ? 0 : goal;
      const next = cur < want ? Math.min(want, cur + step) : Math.max(want, cur - step);
      if (!normalize) {
        d[i + channel] = Math.round(next);
        continue;
      }
      // 其他通道依比例分配剩下的量
      const others = d[i] + d[i + 1] + d[i + 2] + d[i + 3] - cur;
      const rest = 255 - next;
      for (let k = 0; k < 4; k++) {
        if (k === channel) continue;
        d[i + k] = others > 0 ? (d[i + k] / others) * rest : 0;
      }
      d[i + channel] = next;
      fixSum(d, i, channel);
    }
  }
  return rect;
}

/** 四個通道四捨五入後總和不是 255 時，差的量加到 channel 上 */
/**
 * 畫貼圖層（最多 8 層：第 0～3 層在 splat、第 4～7 層在 splat2）：這一層往筆刷的強度增加，
 * 其他層依比例分配剩下的，8 層加起來維持 255。沒有 splat2（4 層以內）時和 paintChannel 一樣
 * @param splat 第 0～3 層的貼圖混合
 * @param splat2 第 4～7 層的貼圖混合（大小和 splat 一樣；4 層以內是 null）
 * @param layer 第幾層
 * @param b 筆刷
 * @param dt 這一筆的時間（秒）
 * @returns 改到的範圍（像素）；筆刷在範圍外時 null
 */
export function paintLayer(
  splat: ChannelMap,
  splat2: ChannelMap | null,
  layer: number,
  b: TerrainBrush,
  dt: number,
): GridRect | null {
  if (!splat2) return layer < 4 ? paintChannel(splat, layer, b, dt, true) : null;
  const rect = rectOf(
    b,
    splat.width,
    splat.height,
    (x) => splat.pxOf(x),
    (z) => splat.pyOf(z),
  );
  if (!rect) return null;
  const a = splat.data;
  const c = splat2.data;
  const w = new Array<number>(8);
  for (let y = rect.r0; y <= rect.r1; y++) {
    const z = splat.zOf(y);
    for (let x = rect.c0; x <= rect.c1; x++) {
      const k = brushWeightAt(b, splat.xOf(x), z);
      if (k <= 0) continue;
      const i = (y * splat.width + x) * 4;
      for (let n = 0; n < 4; n++) {
        w[n] = a[i + n];
        w[n + 4] = c[i + n];
      }
      const cur = w[layer];
      const step = Math.abs(b.strength) * dt * k * 255;
      const want = b.strength < 0 ? 0 : 255;
      const next = cur < want ? Math.min(want, cur + step) : Math.max(want, cur - step);
      let others = 0;
      for (let n = 0; n < 8; n++) if (n !== layer) others += w[n];
      const rest = 255 - next;
      for (let n = 0; n < 8; n++) if (n !== layer) w[n] = others > 0 ? (w[n] / others) * rest : 0;
      w[layer] = next;
      writeWeights(a, c, i, w, layer);
    }
  }
  return rect;
}

/**
 * 8 層的權重寫回兩張貼圖混合（四捨五入；誤差補到 prefer 那一層，讓總和是 255）
 * @param a 第 0～3 層
 * @param c 第 4～7 層
 * @param i 像素的位置（× 4）
 * @param w 8 個權重（0～255）
 * @param prefer 誤差補到哪一層
 */
export function writeWeights(a: Uint8Array, c: Uint8Array, i: number, w: readonly number[], prefer: number): void {
  let sum = 0;
  const r = w.map((v) => {
    const q = Math.max(0, Math.min(255, Math.round(v)));
    sum += q;
    return q;
  });
  if (sum !== 255) r[prefer] = Math.max(0, Math.min(255, r[prefer] + 255 - sum));
  for (let n = 0; n < 4; n++) {
    a[i + n] = r[n];
    c[i + n] = r[n + 4];
  }
}

function fixSum(d: Uint8Array, i: number, channel: number): void {
  // Uint8Array 已經捨去小數；補上誤差
  const sum = d[i] + d[i + 1] + d[i + 2] + d[i + 3];
  if (sum !== 255) d[i + channel] = Math.max(0, Math.min(255, d[i + channel] + 255 - sum));
}
