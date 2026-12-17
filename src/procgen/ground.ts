/**
 * 地面：生成器和地形之間的接點（procgen 不引用 terrain 模組，只用這裡的小介面）。
 *
 *   ProcgenGround：呼叫的人給的地面高度（地形自己的座標：中心在原點），生成器用它決定路面的高度
 *   GroundEdit：生成器要求的整平——沿著一條線把地面壓到指定的高度，兩側慢慢漸變回原本的地面
 *
 * 套用：applyGroundEdit(高度圖, edit) 改高度、clearGroundEdit(植被密度圖, edit) 清掉路上的植被。
 * 高度圖、通道圖只要形狀對（terrain 的 Heightmap、ChannelMap 都可以），不用引用 terrain 模組。
 *
 * @example
 * // 遊戲執行時生成、地形也在執行時讓路
 * const terrain = await loadTerrain('terrain/hills.terrain.json');
 * const level = createProcgenLevel(file, { ground: groundFromHeights(terrain.heights, 'terrain/hills.terrain.json') });
 * if (level.ground) applyGroundEdit(terrain.heights, level.ground);
 */

/** 地面高度（地形檔案的高度圖；生成器的座標要自己換成地形的座標） */
export interface ProcgenGround {
  /**
   * 地形座標 (x, z) 的高度（公尺；超出地形時用最近的邊）
   * @param x 地形座標的 x（地形的中心是 0）
   * @param z 地形座標的 z
   */
  height(x: number, z: number): number;
  /** 地形的寬、深（公尺） */
  readonly size: readonly [number, number];
  /** 地形檔案的路徑（烘焙時用來產生讓路後的副本；省略時不產生） */
  readonly src?: string;
}

/** 整平的要求：沿著一條線（中心線）把地面壓到 py 的高度 */
export interface GroundEdit {
  /** 地形檔案的路徑（原本的，烘焙時不改它，另外寫一份讓路後的） */
  src: string;
  /** 地形實體放在哪裡（生成器的座標 [x, y, z]：地形的中心在這裡） */
  offset: [number, number, number];
  /** 線上每一點的 x（生成器的座標） */
  px: number[];
  /** 線上每一點的 z */
  pz: number[];
  /** 線上每一點的目標高度（生成器的座標，也就是世界座標） */
  py: number[];
  /** 頭尾接起來（賽道） */
  closed: boolean;
  /** 離線這麼近（公尺）的地方完全壓平 */
  flat: number;
  /** 再往外多寬（公尺）慢慢漸變回原本的地面 */
  falloff: number;
  /** 離線這麼近（公尺）的植被清掉 */
  clear: number;
}

/** 高度圖的形狀（terrain 的 Heightmap）：第 c 行在 x = -sizeX/2 + c × sizeX/(cols-1) */
export interface GroundGrid {
  /** 每一列幾個格點（x 方向） */
  readonly cols: number;
  /** 幾列（z 方向） */
  readonly rows: number;
  /** 地形的寬（公尺） */
  readonly sizeX: number;
  /** 地形的深（公尺） */
  readonly sizeZ: number;
  /** 每個格點的高度（公尺），第 row 列第 col 行在 data[row × cols + col] */
  readonly data: Float32Array;
}

/** 通道圖的形狀（terrain 的 ChannelMap）：RGBA，第 x 個像素在 x = -sizeX/2 + x × sizeX/(width-1) */
export interface GroundChannels {
  /** 寬（像素） */
  readonly width: number;
  /** 高（像素） */
  readonly height: number;
  /** 地形的寬（公尺） */
  readonly sizeX: number;
  /** 地形的深（公尺） */
  readonly sizeZ: number;
  /** RGBA，第 y 列第 x 個像素在 data[(y × width + x) × 4] */
  readonly data: Uint8Array;
}

/** 查得到高度的高度圖（terrain 的 Heightmap） */
export interface GroundHeights {
  /**
   * 地形座標 (x, z) 的高度
   * @param x 地形座標的 x
   * @param z 地形座標的 z
   */
  sample(x: number, z: number): number;
  /** 地形的寬（公尺） */
  readonly sizeX: number;
  /** 地形的深（公尺） */
  readonly sizeZ: number;
}

/**
 * 從高度圖做出 ProcgenGround（terrain 的 Heightmap 有 sample；編輯器、遊戲用）
 * @param heights 高度圖（要有 sample(x, z)、sizeX、sizeZ）
 * @param src 地形檔案的路徑
 */
export function groundFromHeights(heights: GroundHeights, src?: string): ProcgenGround {
  return { height: (x, z) => heights.sample(x, z), size: [heights.sizeX, heights.sizeZ], ...(src ? { src } : {}) };
}

/**
 * 整平的權重：離線 d 公尺的地方要壓平多少（1：完全壓平，0：原本的地面）；漸變用 smoothstep，接得很順
 * @param d 離線的距離
 * @param flat 完全壓平的範圍
 * @param falloff 漸變的寬度
 */
export function groundWeight(d: number, flat: number, falloff: number): number {
  if (d <= flat) return 1;
  if (falloff <= 0 || d >= flat + falloff) return 0;
  const t = 1 - (d - flat) / falloff;
  return t * t * (3 - 2 * t);
}

/**
 * 每個格點離線最近的距離與那裡的目標高度（地形座標；超過 reach 的格點是 Infinity）。
 * 只算每一段線附近的格點（不是每個格點都和每一段比），大地形也很快。
 * @param cols 每一列幾個格點
 * @param rows 幾列
 * @param sizeX 地形的寬
 * @param sizeZ 地形的深
 * @param edit 整平的要求
 * @param reach 算到多遠
 */
export function groundField(
  cols: number,
  rows: number,
  sizeX: number,
  sizeZ: number,
  edit: GroundEdit,
  reach: number,
): { dist: Float32Array; y: Float32Array } {
  const dist = new Float32Array(cols * rows).fill(Number.POSITIVE_INFINITY);
  const y = new Float32Array(cols * rows);
  const cellX = sizeX / (cols - 1);
  const cellZ = sizeZ / (rows - 1);
  const [ox, oy, oz] = edit.offset;
  const n = Math.min(edit.px.length, edit.pz.length, edit.py.length);
  if (n === 0) return { dist, y };
  const segs = edit.closed ? n : n - 1;
  // 只有一點：當成長度 0 的線段
  for (let i = 0; i < Math.max(1, segs); i++) {
    const j = (i + 1) % n;
    const ax = edit.px[i] - ox;
    const az = edit.pz[i] - oz;
    const ay = edit.py[i] - oy;
    const bx = segs ? edit.px[j] - ox : ax;
    const bz = segs ? edit.pz[j] - oz : az;
    const by = segs ? edit.py[j] - oy : ay;
    const c0 = Math.max(0, Math.ceil((Math.min(ax, bx) - reach + sizeX / 2) / cellX));
    const c1 = Math.min(cols - 1, Math.floor((Math.max(ax, bx) + reach + sizeX / 2) / cellX));
    const r0 = Math.max(0, Math.ceil((Math.min(az, bz) - reach + sizeZ / 2) / cellZ));
    const r1 = Math.min(rows - 1, Math.floor((Math.max(az, bz) + reach + sizeZ / 2) / cellZ));
    if (c0 > c1 || r0 > r1) continue;
    const sx = bx - ax;
    const sz = bz - az;
    const len2 = sx * sx + sz * sz;
    for (let r = r0; r <= r1; r++) {
      const z = -sizeZ / 2 + r * cellZ;
      for (let c = c0; c <= c1; c++) {
        const x = -sizeX / 2 + c * cellX;
        const t = len2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * sx + (z - az) * sz) / len2)) : 0;
        const dx = x - (ax + sx * t);
        const dz = z - (az + sz * t);
        const d = Math.sqrt(dx * dx + dz * dz);
        const k = r * cols + c;
        if (d < dist[k]) {
          dist[k] = d;
          y[k] = ay + (by - ay) * t;
        }
      }
    }
  }
  return { dist, y };
}

/**
 * 套用整平：沿著線把高度圖壓到目標高度，兩側漸變回原本的地面（直接改 grid.data）
 * @param grid 高度圖（地形座標，高度是地形自己的高度）
 * @param edit 整平的要求
 * @returns 改到的格點數
 */
export function applyGroundEdit(grid: GroundGrid, edit: GroundEdit): number {
  const { dist, y } = groundField(grid.cols, grid.rows, grid.sizeX, grid.sizeZ, edit, edit.flat + edit.falloff);
  let changed = 0;
  for (let k = 0; k < grid.data.length; k++) {
    const w = groundWeight(dist[k], edit.flat, edit.falloff);
    if (w <= 0) continue;
    grid.data[k] += (y[k] - grid.data[k]) * w;
    changed++;
  }
  return changed;
}

/**
 * 清掉線附近的植被（植被密度圖的四個通道都設成 0；直接改 map.data）
 * @param map 植被密度圖（RGBA）
 * @param edit 整平的要求（用 clear 的範圍）
 * @returns 清掉的像素數
 */
export function clearGroundEdit(map: GroundChannels, edit: GroundEdit): number {
  const { dist } = groundField(map.width, map.height, map.sizeX, map.sizeZ, edit, edit.clear);
  let cleared = 0;
  for (let k = 0; k < dist.length; k++) {
    if (!(dist[k] <= edit.clear)) continue;
    map.data.fill(0, k * 4, k * 4 + 4);
    cleared++;
  }
  return cleared;
}

/**
 * 某一點離線多近（生成器的座標；一棵一棵擺的植被、道具要不要拿掉）
 * @param edit 整平的要求
 * @param x 生成器座標的 x
 * @param z 生成器座標的 z
 */
export function groundEditDistance(edit: GroundEdit, x: number, z: number): number {
  const n = Math.min(edit.px.length, edit.pz.length);
  let best = Number.POSITIVE_INFINITY;
  const segs = edit.closed ? n : n - 1;
  for (let i = 0; i < Math.max(1, segs); i++) {
    const j = (i + 1) % n;
    const ax = edit.px[i];
    const az = edit.pz[i];
    const sx = segs ? edit.px[j] - ax : 0;
    const sz = segs ? edit.pz[j] - az : 0;
    const len2 = sx * sx + sz * sz;
    const t = len2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * sx + (z - az) * sz) / len2)) : 0;
    best = Math.min(best, Math.hypot(x - (ax + sx * t), z - (az + sz * t)));
  }
  return best;
}
