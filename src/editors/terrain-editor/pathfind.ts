/**
 * 尋路預覽（地形編輯器「量測」模式勾「尋路」）：在地形上鋪一張格子，用 A* 找從起點到終點走得過去的路線。
 * 和試玩、「能不能走」疊加一樣的規則：比最大坡度陡的地方、水深的地方、洞、植被的碰撞體（樹幹、石頭）走不過去；
 * 坡越陡走起來越貴（AI 會繞一點走緩坡）。
 */

/** 地形的資料（尋路只需要這些） */
export interface PathfindTerrain {
  /** 寬、深（公尺；地形的中心在原點） */
  sizeX: number;
  sizeZ: number;
  /** 地面高度（洞的地方 NaN） */
  height(x: number, z: number): number;
  /** 水位（沒有水時 null） */
  water?(x: number, z: number): number | null;
}

/** 尋路的設定 */
export interface PathfindOptions {
  /** 走得上去的最大坡度（度） */
  maxSlope: number;
  /** 格子的間距（公尺；預設讓每邊最多 256 格） */
  cell?: number;
  /** 水深超過幾公尺走不過去（預設 0.8） */
  maxWaterDepth?: number;
  /** 走不過去的圓（例如樹幹：x、z、半徑） */
  obstacles?: readonly { x: number; z: number; r: number }[];
  /** 角色的半徑（離障礙物至少這麼遠，預設 0.4） */
  radius?: number;
}

/** 尋路的結果 */
export interface PathfindResult {
  /** 路線（起點到終點，地形座標）；找不到路時 null */
  points: { x: number; z: number }[] | null;
  /** 路線的長度（公尺，沿著地面） */
  length: number;
  /** 找過幾格 */
  visited: number;
}

/**
 * 找從 a 走到 b 的路線
 * @param t 地形
 * @param a 起點
 * @param b 終點
 * @param o 設定
 * @example
 * const r = findPath({ sizeX: 100, sizeZ: 100, height: (x, z) => hm.sample(x, z) }, a, b, { maxSlope: 35 });
 */
export function findPath(
  t: PathfindTerrain,
  a: { x: number; z: number },
  b: { x: number; z: number },
  o: PathfindOptions,
): PathfindResult {
  const cell = Math.max(0.1, o.cell ?? Math.max(t.sizeX, t.sizeZ) / 256);
  const cols = Math.max(2, Math.floor(t.sizeX / cell) + 1);
  const rows = Math.max(2, Math.floor(t.sizeZ / cell) + 1);
  const xOf = (c: number) => -t.sizeX / 2 + (c / (cols - 1)) * t.sizeX;
  const zOf = (r: number) => -t.sizeZ / 2 + (r / (rows - 1)) * t.sizeZ;
  const colOf = (x: number) => Math.round(((x + t.sizeX / 2) / t.sizeX) * (cols - 1));
  const rowOf = (z: number) => Math.round(((z + t.sizeZ / 2) / t.sizeZ) * (rows - 1));
  const n = cols * rows;
  const h = new Float32Array(n);
  const blocked = new Uint8Array(n);
  const deep = o.maxWaterDepth ?? 0.8;
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      const x = xOf(c);
      const z = zOf(r);
      const y = t.height(x, z);
      h[i] = y;
      const w = t.water?.(x, z) ?? null;
      if (!Number.isFinite(y) || (w !== null && w - y > deep)) blocked[i] = 1;
    }
  const pad = o.radius ?? 0.4;
  for (const ob of o.obstacles ?? []) {
    const rr = ob.r + pad;
    for (let r = Math.max(0, rowOf(ob.z - rr)); r <= Math.min(rows - 1, rowOf(ob.z + rr)); r++)
      for (let c = Math.max(0, colOf(ob.x - rr)); c <= Math.min(cols - 1, colOf(ob.x + rr)); c++)
        if (Math.hypot(xOf(c) - ob.x, zOf(r) - ob.z) <= rr) blocked[r * cols + c] = 1;
  }
  const clampC = (c: number) => Math.max(0, Math.min(cols - 1, c));
  const clampR = (r: number) => Math.max(0, Math.min(rows - 1, r));
  const start = clampR(rowOf(a.z)) * cols + clampC(colOf(a.x));
  const goal = clampR(rowOf(b.z)) * cols + clampC(colOf(b.x));
  if (blocked[start] || blocked[goal]) return { points: null, length: 0, visited: 0 };
  const tanMax = Math.tan((Math.min(89, Math.max(1, o.maxSlope)) * Math.PI) / 180);
  const g = new Float32Array(n).fill(Number.POSITIVE_INFINITY);
  const from = new Int32Array(n).fill(-1);
  const closed = new Uint8Array(n);
  const gc = goal % cols;
  const gr = Math.floor(goal / cols);
  const heur = (i: number) => Math.hypot((i % cols) - gc, Math.floor(i / cols) - gr) * cell;
  // 二元堆積（f 值最小的先拿）
  const heap: number[] = [];
  const f = new Float32Array(n);
  const push = (i: number) => {
    heap.push(i);
    let k = heap.length - 1;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (f[heap[p]] <= f[heap[k]]) break;
      [heap[p], heap[k]] = [heap[k], heap[p]];
      k = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let k = 0;
      for (;;) {
        const l = k * 2 + 1;
        const r = l + 1;
        let m = k;
        if (l < heap.length && f[heap[l]] < f[heap[m]]) m = l;
        if (r < heap.length && f[heap[r]] < f[heap[m]]) m = r;
        if (m === k) break;
        [heap[m], heap[k]] = [heap[k], heap[m]];
        k = m;
      }
    }
    return top;
  };
  g[start] = 0;
  f[start] = heur(start);
  push(start);
  let visited = 0;
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ];
  while (heap.length) {
    const i = pop();
    if (closed[i]) continue;
    closed[i] = 1;
    visited++;
    if (i === goal) break;
    const c = i % cols;
    const r = Math.floor(i / cols);
    for (const [dc, dr] of dirs) {
      const nc = c + dc;
      const nr = r + dr;
      if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
      const j = nr * cols + nc;
      if (closed[j] || blocked[j]) continue;
      // 斜著走時兩邊不能都擋住（不能從兩棵樹中間的縫穿過去）
      if (dc && dr && (blocked[r * cols + nc] || blocked[nr * cols + c])) continue;
      const run = (dc && dr ? Math.SQRT2 : 1) * cell;
      const rise = h[j] - h[i];
      // 往上太陡走不上去；往下一定可以（和試玩一樣）
      if (rise > 0 && rise / run > tanMax) continue;
      const slope = Math.abs(rise) / run / tanMax;
      const cost = Math.hypot(run, rise) * (1 + slope * slope);
      const ng = g[i] + cost;
      if (ng >= g[j]) continue;
      g[j] = ng;
      from[j] = i;
      f[j] = ng + heur(j);
      push(j);
    }
  }
  if (from[goal] < 0 && goal !== start) return { points: null, length: 0, visited };
  const cells: number[] = [];
  for (let k = goal; k >= 0; k = from[k]) cells.push(k);
  cells.reverse();
  const points = cells.map((k) => ({ x: xOf(k % cols), z: zOf(Math.floor(k / cols)) }));
  points[0] = { x: a.x, z: a.z };
  points[points.length - 1] = { x: b.x, z: b.z };
  let length = 0;
  for (let k = 1; k < points.length; k++) {
    const p = points[k - 1];
    const q = points[k];
    length += Math.hypot(q.x - p.x, q.z - p.z, t.height(q.x, q.z) - t.height(p.x, p.z) || 0);
  }
  return { points: simplify(points), length, visited };
}

/** 拿掉一直線上多餘的點（轉彎的地方留著） */
function simplify(pts: { x: number; z: number }[]): { x: number; z: number }[] {
  if (pts.length < 3) return pts;
  const out = [pts[0]];
  for (let k = 1; k < pts.length - 1; k++) {
    const p = out[out.length - 1];
    const q = pts[k];
    const r = pts[k + 1];
    const cross = (q.x - p.x) * (r.z - q.z) - (q.z - p.z) * (r.x - q.x);
    if (Math.abs(cross) > 1e-6) out.push(q);
  }
  out.push(pts[pts.length - 1]);
  return out;
}
