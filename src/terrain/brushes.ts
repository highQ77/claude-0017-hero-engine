/**
 * 地形筆刷：改高度（升高、降低、平滑、整平、雜訊）與畫通道圖（貼圖混合、植被密度）。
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
}

/** 高度筆刷的種類 */
export type HeightTool = 'raise' | 'lower' | 'smooth' | 'flatten' | 'noise';

/** 高度筆刷的額外設定 */
export interface HeightToolOptions {
  /** flatten：整平到的高度（公尺；不給時用筆刷中心開始時的高度，由呼叫的程式決定） */
  target?: number;
  /** noise：雜訊的大小（公尺；越大起伏越寬） */
  noiseScale?: number;
  /** noise：種子 */
  seed?: number;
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

/** 筆刷蓋到的格點範圍（裁到地圖內）；完全在外面時回傳 null */
function rectOf(
  b: TerrainBrush,
  cols: number,
  rows: number,
  colOf: (x: number) => number,
  rowOf: (z: number) => number,
): GridRect | null {
  const c0 = Math.max(0, Math.floor(colOf(b.x - b.radius)));
  const c1 = Math.min(cols - 1, Math.ceil(colOf(b.x + b.radius)));
  const r0 = Math.max(0, Math.floor(rowOf(b.z - b.radius)));
  const r1 = Math.min(rows - 1, Math.ceil(rowOf(b.z + b.radius)));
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
  const { cols, data } = hm;
  // 平滑要用改之前的值
  const before = tool === 'smooth' ? data.slice() : data;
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
      const w = brushWeight(Math.hypot(x - b.x, z - b.z), b.radius, b.falloff);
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
      }
    }
  }
  return rect;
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
      const w = brushWeight(Math.hypot(map.xOf(x) - b.x, z - b.z), b.radius, b.falloff);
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
      const k = brushWeight(Math.hypot(splat.xOf(x) - b.x, z - b.z), b.radius, b.falloff);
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
