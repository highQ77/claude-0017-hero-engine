/**
 * 湖的形狀：範圍（rect）裡哪些格子有水（mask）。
 * 沒有 mask 的湖是整個長方形；有 mask 的湖只在 mask 的格子裡有水（點一下沿著地形填滿的湖、跨區塊合起來的湖）。
 * mask 是 rect 切成 cols × rows 格，每格一個位元（列優先、base64）。
 */
import type { Heightmap } from './heightmap';
import type { TerrainLakeDef, TerrainLakeMask } from './terrainFile';

type Rect = [number, number, number, number];

/** 位元陣列 → base64 */
function encodeBits(bits: Uint8Array): string {
  const bytes = new Uint8Array(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i++) if (bits[i]) bytes[i >> 3] |= 1 << (i & 7);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** 解開過的 mask（同一個字串只解一次） */
const decoded = new WeakMap<TerrainLakeMask, Uint8Array>();

/** base64 → 每格一個位元組（0、1） */
function decodeMask(mask: TerrainLakeMask): Uint8Array {
  let out = decoded.get(mask);
  if (out) return out;
  const [cols, rows] = mask.size;
  out = new Uint8Array(cols * rows);
  const raw = atob(mask.bits);
  for (let i = 0; i < out.length; i++) out[i] = (raw.charCodeAt(i >> 3) >> (i & 7)) & 1;
  decoded.set(mask, out);
  return out;
}

/**
 * 做一個 mask：rect 切成 cols × rows 格，has(c, r) 回傳那一格有沒有水
 * @param cols 每列幾格
 * @param rows 幾列
 * @param has 那一格有沒有水
 */
export function encodeLakeMask(cols: number, rows: number, has: (c: number, r: number) => boolean): TerrainLakeMask {
  const bits = new Uint8Array(cols * rows);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) bits[r * cols + c] = has(c, r) ? 1 : 0;
  return { size: [cols, rows], bits: encodeBits(bits) };
}

/**
 * 湖的 mask 的一格有沒有水（沒有 mask：整個範圍都有）
 * @param lake 湖
 * @param c 第幾格
 * @param r 第幾列
 */
export function lakeMaskCell(lake: Pick<TerrainLakeDef, 'mask'>, c: number, r: number): boolean {
  if (!lake.mask) return true;
  const [cols, rows] = lake.mask.size;
  if (c < 0 || r < 0 || c >= cols || r >= rows) return false;
  return decodeMask(lake.mask)[r * cols + c] === 1;
}

/**
 * (x, z) 在不在湖裡（範圍裡、mask 那一格有水）
 * @param lake 湖
 * @param x 地形座標的 x
 * @param z 地形座標的 z
 */
export function lakeContains(lake: Pick<TerrainLakeDef, 'rect' | 'mask'>, x: number, z: number): boolean {
  const [x0, z0, x1, z1] = lake.rect;
  if (x < x0 || x > x1 || z < z0 || z > z1) return false;
  if (!lake.mask) return true;
  const [cols, rows] = lake.mask.size;
  const c = Math.min(cols - 1, Math.floor(((x - x0) / (x1 - x0)) * cols));
  const r = Math.min(rows - 1, Math.floor(((z - z0) / (z1 - z0)) * rows));
  return lakeMaskCell(lake, c, r);
}

/**
 * 換一個範圍（裁切、合併）：同樣的格子大小，新的每一格看中心在不在 inside 裡
 * @param rect 新的範圍
 * @param cell 格子的大小 [x, z]（公尺）
 * @param inside 那一點有沒有水
 */
export function resampleLakeMask(
  rect: Rect,
  cell: [number, number],
  inside: (x: number, z: number) => boolean,
): { rect: Rect; mask: TerrainLakeMask } {
  const cols = Math.max(1, Math.round((rect[2] - rect[0]) / cell[0]));
  const rows = Math.max(1, Math.round((rect[3] - rect[1]) / cell[1]));
  const cw = (rect[2] - rect[0]) / cols;
  const ch = (rect[3] - rect[1]) / rows;
  return {
    rect,
    mask: encodeLakeMask(cols, rows, (c, r) => inside(rect[0] + (c + 0.5) * cw, rect[1] + (r + 0.5) * ch)),
  };
}

/**
 * 湖的形狀的一格多大（公尺；沒有 mask 時 null）
 * @param lake 湖
 */
export function lakeCellSize(lake: Pick<TerrainLakeDef, 'rect' | 'mask'>): [number, number] | null {
  if (!lake.mask) return null;
  return [(lake.rect[2] - lake.rect[0]) / lake.mask.size[0], (lake.rect[3] - lake.rect[1]) / lake.mask.size[1]];
}

/**
 * 從一點沿著地形填滿：和這一點相連、比水位低的格點都是湖（8 個方向相連），再往外擴一格（岸邊在格子裡面）。
 * 回傳範圍與 mask（每個格點一格，格子的中心是格點）；這一點不比水位低時 null
 * @param hm 高度圖
 * @param x 從哪一點開始（地形座標）
 * @param z 從哪一點開始
 * @param level 水位
 * @param blocked 不能有水的格點（例如洞）
 */
export function floodLake(
  hm: Heightmap,
  x: number,
  z: number,
  level: number,
  blocked?: (c: number, r: number) => boolean,
): { rect: Rect; mask: TerrainLakeMask; cells: number } | null {
  const cols = hm.cols;
  const rows = hm.rows;
  const sc = Math.max(0, Math.min(cols - 1, Math.round(hm.colOf(x))));
  const sr = Math.max(0, Math.min(rows - 1, Math.round(hm.rowOf(z))));
  const wet = (i: number) => {
    const c = i % cols;
    const r = (i - c) / cols;
    return hm.data[i] < level && !blocked?.(c, r);
  };
  if (!wet(sr * cols + sc)) return null;
  const seen = new Uint8Array(cols * rows);
  const stack = [sr * cols + sc];
  seen[stack[0]] = 1;
  let c0 = sc;
  let c1 = sc;
  let r0 = sr;
  let r1 = sr;
  let cells = 0;
  while (stack.length) {
    const i = stack.pop()!;
    const c = i % cols;
    const r = (i - c) / cols;
    cells++;
    if (c < c0) c0 = c;
    if (c > c1) c1 = c;
    if (r < r0) r0 = r;
    if (r > r1) r1 = r;
    for (let dr = -1; dr <= 1; dr++)
      for (let dc = -1; dc <= 1; dc++) {
        const nc = c + dc;
        const nr = r + dr;
        if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
        const j = nr * cols + nc;
        if (seen[j]) continue;
        if (!wet(j)) continue;
        seen[j] = 1;
        stack.push(j);
      }
  }
  // 往外擴一格：岸邊（水位和地面的交界）落在 mask 裡
  c0 = Math.max(0, c0 - 1);
  r0 = Math.max(0, r0 - 1);
  c1 = Math.min(cols - 1, c1 + 1);
  r1 = Math.min(rows - 1, r1 + 1);
  const has = (c: number, r: number) => {
    for (let dr = -1; dr <= 1; dr++)
      for (let dc = -1; dc <= 1; dc++) {
        const nc = c + dc;
        const nr = r + dr;
        if (nc >= 0 && nr >= 0 && nc < cols && nr < rows && seen[nr * cols + nc]) return true;
      }
    return false;
  };
  const w = c1 - c0 + 1;
  const h = r1 - r0 + 1;
  const half = [hm.cellX / 2, hm.cellZ / 2];
  const rect: Rect = [
    Math.max(-hm.sizeX / 2, hm.xOf(c0) - half[0]),
    Math.max(-hm.sizeZ / 2, hm.zOf(r0) - half[1]),
    Math.min(hm.sizeX / 2, hm.xOf(c1) + half[0]),
    Math.min(hm.sizeZ / 2, hm.zOf(r1) + half[1]),
  ];
  // 範圍裁到地形裡時，格子還是照格點切（最外圈的格子小一點）
  const xs = Array.from({ length: w + 1 }, (_, k) =>
    k === 0 ? rect[0] : k === w ? rect[2] : hm.xOf(c0 + k) - half[0],
  );
  const zs = Array.from({ length: h + 1 }, (_, k) =>
    k === 0 ? rect[1] : k === h ? rect[3] : hm.zOf(r0 + k) - half[1],
  );
  // 裁過的範圍格子不一樣大：重新照一樣大的格子取樣（mask 的格子要一樣大）
  if (
    xs.some((v, k) => k > 0 && Math.abs(v - xs[k - 1] - hm.cellX) > 1e-6) ||
    zs.some((v, k) => k > 0 && Math.abs(v - zs[k - 1] - hm.cellZ) > 1e-6)
  )
    return {
      ...resampleLakeMask(rect, [hm.cellX, hm.cellZ], (px, pz) =>
        has(Math.round(hm.colOf(px)), Math.round(hm.rowOf(pz))),
      ),
      cells,
    };
  return { rect, mask: encodeLakeMask(w, h, (c, r) => has(c0 + c, r0 + r)), cells };
}

/**
 * 改了水位後重新填滿：從湖裡最低的格點開始（沒有 mask 的湖不變）。填不出來（最低點也比水位高）時 null
 * @param hm 高度圖
 * @param lake 湖
 * @param blocked 不能有水的格點
 */
export function refloodLake(
  hm: Heightmap,
  lake: TerrainLakeDef,
  blocked?: (c: number, r: number) => boolean,
): { rect: Rect; mask?: TerrainLakeMask } | null {
  if (!lake.mask) return { rect: lake.rect };
  let best = Number.POSITIVE_INFINITY;
  let bx = 0;
  let bz = 0;
  const [cols, rows] = lake.mask.size;
  const cw = (lake.rect[2] - lake.rect[0]) / cols;
  const ch = (lake.rect[3] - lake.rect[1]) / rows;
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      if (!lakeMaskCell(lake, c, r)) continue;
      const x = lake.rect[0] + (c + 0.5) * cw;
      const z = lake.rect[1] + (r + 0.5) * ch;
      const h = hm.sample(x, z);
      if (h < best) {
        best = h;
        bx = x;
        bz = z;
      }
    }
  const f = floodLake(hm, bx, bz, lake.level, blocked);
  return f ? { rect: f.rect, mask: f.mask } : null;
}

/**
 * 湖的水面網格要畫的格子（地形座標的長方形）：沒有 mask 時整個範圍一塊
 * @param lake 湖
 */
export function lakeQuads(lake: Pick<TerrainLakeDef, 'rect' | 'mask'>): Rect[] {
  if (!lake.mask) return [[...lake.rect]];
  const [cols, rows] = lake.mask.size;
  const cw = (lake.rect[2] - lake.rect[0]) / cols;
  const ch = (lake.rect[3] - lake.rect[1]) / rows;
  const out: Rect[] = [];
  // 每一列相連的格子合成一條（三角形少很多）
  for (let r = 0; r < rows; r++) {
    let start = -1;
    for (let c = 0; c <= cols; c++) {
      const on = c < cols && lakeMaskCell(lake, c, r);
      if (on && start < 0) start = c;
      if (!on && start >= 0) {
        out.push([
          lake.rect[0] + start * cw,
          lake.rect[1] + r * ch,
          lake.rect[0] + c * cw,
          lake.rect[1] + (r + 1) * ch,
        ]);
        start = -1;
      }
    }
  }
  return out;
}
