/**
 * 真實的地形資料：
 * - Terrarium PNG（Mapzen／AWS Terrain Tiles 的編碼：高度 = R × 256 + G + B / 256 − 32768 公尺）
 * - SRTM .hgt（NASA 的數值地形：big-endian 16 位元整數，1201×1201（3 角秒）或 3601×3601（1 角秒），−32768 是沒有資料）
 * 回傳公尺的高度格點，給 elevationToHeightmap 換成地形的高度圖。
 */
import { Heightmap } from './heightmap';
import type { PngImage } from './png';

/** 高度格點（公尺；第 row 列第 col 欄是 data[row * cols + col]，第 0 列在北邊／上面） */
export interface ElevationGrid {
  /** 欄數（東西方向的點數） */
  cols: number;
  /** 列數（南北方向的點數） */
  rows: number;
  /** 高度（公尺） */
  data: Float32Array;
  /** 最低（公尺；沒有資料的點不算） */
  min: number;
  /** 最高（公尺） */
  max: number;
}

function grid(cols: number, rows: number, data: Float32Array): ElevationGrid {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const v of data) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (!Number.isFinite(min)) min = max = 0;
  return { cols, rows, data, min, max };
}

/**
 * 是不是 Terrarium 編碼（8 位元 RGB／RGBA，而且不是灰階）
 * @param img decodePng 讀出來的圖
 */
export function looksLikeTerrarium(img: PngImage): boolean {
  if (img.depth !== 8 || img.channels < 3) return false;
  const n = img.width * img.height;
  const step = Math.max(1, Math.floor(n / 4096));
  for (let i = 0; i < n; i += step) {
    const o = i * img.channels;
    if (img.data[o] !== img.data[o + 1] || img.data[o + 1] !== img.data[o + 2]) return true;
  }
  return false;
}

/**
 * Terrarium PNG → 高度（公尺）
 * @param img decodePng 讀出來的圖（8 位元 RGB 或 RGBA）
 */
export function decodeTerrarium(img: PngImage): ElevationGrid {
  if (img.depth !== 8 || img.channels < 3) throw new Error('Terrarium 的圖要是 8 位元的 RGB');
  const n = img.width * img.height;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * img.channels;
    out[i] = img.data[o] * 256 + img.data[o + 1] + img.data[o + 2] / 256 - 32768;
  }
  return grid(img.width, img.height, out);
}

/**
 * SRTM .hgt → 高度（公尺）。沒有資料的點（−32768）用周圍有資料的點補
 * @param bytes 檔案內容
 */
export function decodeHgt(bytes: Uint8Array): ElevationGrid {
  const count = bytes.length / 2;
  const size = Math.round(Math.sqrt(count));
  if (!Number.isInteger(count) || size * size !== count || size < 2)
    throw new Error(`不是 .hgt 檔（大小 ${bytes.length} 位元組；要是正方形的 16 位元整數，例如 1201×1201、3601×3601）`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(count);
  const missing: number[] = [];
  for (let i = 0; i < count; i++) {
    const v = view.getInt16(i * 2, false);
    if (v === -32768) {
      out[i] = Number.NaN;
      missing.push(i);
    } else out[i] = v;
  }
  fillMissing(out, size, size, missing);
  return grid(size, size, out);
}

/** 沒有資料的點：反覆用四周有資料的點的平均補（最多 64 輪；還補不到的當 0） */
function fillMissing(data: Float32Array, cols: number, rows: number, missing: number[]): void {
  let todo = missing;
  for (let pass = 0; pass < 64 && todo.length; pass++) {
    const next: number[] = [];
    const fills: [number, number][] = [];
    for (const i of todo) {
      const c = i % cols;
      const r = (i - c) / cols;
      let sum = 0;
      let n = 0;
      for (const [dc, dr] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const cc = c + dc;
        const rr = r + dr;
        if (cc < 0 || rr < 0 || cc >= cols || rr >= rows) continue;
        const v = data[rr * cols + cc];
        if (Number.isNaN(v)) continue;
        sum += v;
        n++;
      }
      if (n) fills.push([i, sum / n]);
      else next.push(i);
    }
    for (const [i, v] of fills) data[i] = v;
    todo = next;
  }
  for (const i of todo) data[i] = 0;
}

/**
 * 高度格點 → 地形的高度圖（重新取樣成 cols × rows；雙線性內插）
 * @param e 高度格點
 * @param cols 高度圖的欄數
 * @param rows 高度圖的列數
 * @param sizeX 地形的大小（公尺）
 * @param sizeZ 地形的大小（公尺）
 * @param options 高度的倍數、基準
 */
export function elevationToHeightmap(
  e: ElevationGrid,
  cols: number,
  rows: number,
  sizeX: number,
  sizeZ: number,
  options: {
    /** 高度乘上的倍數（預設 1） */
    verticalScale?: number;
    /** 減掉的高度（公尺；預設 e.min，最低點是 0） */
    base?: number;
  } = {},
): Heightmap {
  const scale = options.verticalScale ?? 1;
  const base = options.base ?? e.min;
  const hm = new Heightmap(cols, rows, sizeX, sizeZ);
  for (let r = 0; r < rows; r++) {
    const fy = rows > 1 ? (r / (rows - 1)) * (e.rows - 1) : 0;
    const y0 = Math.floor(fy);
    const y1 = Math.min(e.rows - 1, y0 + 1);
    const ty = fy - y0;
    for (let c = 0; c < cols; c++) {
      const fx = cols > 1 ? (c / (cols - 1)) * (e.cols - 1) : 0;
      const x0 = Math.floor(fx);
      const x1 = Math.min(e.cols - 1, x0 + 1);
      const tx = fx - x0;
      const a = e.data[y0 * e.cols + x0] * (1 - tx) + e.data[y0 * e.cols + x1] * tx;
      const b = e.data[y1 * e.cols + x0] * (1 - tx) + e.data[y1 * e.cols + x1] * tx;
      hm.data[r * cols + c] = (a * (1 - ty) + b * ty - base) * scale;
    }
  }
  return hm;
}
