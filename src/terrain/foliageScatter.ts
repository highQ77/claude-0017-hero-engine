/**
 * 植被的散佈（只用數學，不用繪製：地形載入的 Web Worker 也用這個檔案）。
 *
 * 散佈的方法：把地形切成間距 s 的格子（s 由密度決定），每格用「種子＋格子編號」算出固定的亂數：
 * 格子裡的位置、要不要長（密度圖的值當機率）、轉向、大小。
 * 同一張密度圖、同一個種子結果一樣；改一小塊密度圖只影響那一塊（編輯器只重建那一塊）。
 */
import * as THREE from 'three';
import type { ChannelMap } from './brushes';
import type { Heightmap } from './heightmap';
import type { TerrainFoliageDef, TerrainPathDef, TerrainPropDef } from './terrainFile';

/** 植被區塊的大小（公尺） */
export const FOLIAGE_CHUNK = 32;
/** 每種植被最多幾棵（太多時只長這麼多，並警告） */
export const MAX_FOLIAGE_INSTANCES = 200_000;

/** 地形區域座標的矩形範圍（x0 ≤ x < x1、z0 ≤ z < z1） */
export interface FoliageRect {
  /** 最小的 x（包含） */
  x0: number;
  /** 最小的 z（包含） */
  z0: number;
  /** 最大的 x（不包含） */
  x1: number;
  /** 最大的 z（不包含） */
  z1: number;
}

/** 植被的間距（公尺）：密度是每 100 平方公尺幾棵 */
export function foliageSpacing(density: number): number {
  return density > 0 ? 10 / Math.sqrt(density) : Number.POSITIVE_INFINITY;
}

/** 整數雜湊 → 0～1（同樣的輸入一定一樣） */
function hash(seed: number, i: number, j: number, k: number): number {
  let h = (seed * 374761393 + i * 668265263 + j * 2147483647 + k * 1274126177) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const _up = new THREE.Vector3(0, 1, 0);
const _n = new THREE.Vector3();
const _nArr = [0, 0, 0];
const _q = new THREE.Quaternion();
const _yaw = new THREE.Quaternion();
const _pos = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _m = new THREE.Matrix4();

/** 植被規則要用到的其他資料（跟著貼圖層、避開路、長在別的植被附近；擺放的不用） */
export interface FoliageContext {
  /** 貼圖混合（rules.layer） */
  splat?: ChannelMap | null;
  /** 第 5～8 層的貼圖混合 */
  splat2?: ChannelMap | null;
  /** 路與河（rules.avoidPaths） */
  paths?: readonly TerrainPathDef[] | null;
  /** 擺在地形上的模型（clear：半徑裡不長植被） */
  props?: readonly TerrainPropDef[] | null;
  /** 所有的植被種類與它們的密度圖（rules.near：第幾種植被） */
  foliage?: readonly TerrainFoliageDef[] | null;
  /** 第 1～4 種植被的密度 */
  density?: ChannelMap | null;
  /** 第 5～8 種植被的密度 */
  density2?: ChannelMap | null;
}

/** 路與河的線段（每 4 公尺一格分桶，查距離快） */
interface PathIndex {
  cell: number;
  buckets: Map<string, [number, number, number, number, number][]>;
}

const pathIndexCache = new WeakMap<readonly TerrainPathDef[], PathIndex>();

function pathIndex(paths: readonly TerrainPathDef[]): PathIndex {
  const hit = pathIndexCache.get(paths);
  if (hit) return hit;
  const cell = 4;
  const buckets = new Map<string, [number, number, number, number, number][]>();
  for (const p of paths) {
    const pts = catmull(p.points);
    const half = p.width / 2;
    for (let i = 0; i < pts.length - 1; i++) {
      const [ax, az] = pts[i];
      const [bx, bz] = pts[i + 1];
      const seg: [number, number, number, number, number] = [ax, az, bx, bz, half];
      for (let gx = Math.floor(Math.min(ax, bx) / cell); gx <= Math.floor(Math.max(ax, bx) / cell); gx++)
        for (let gz = Math.floor(Math.min(az, bz) / cell); gz <= Math.floor(Math.max(az, bz) / cell); gz++) {
          const key = `${gx},${gz}`;
          let list = buckets.get(key);
          if (!list) buckets.set(key, (list = []));
          list.push(seg);
        }
    }
  }
  const index = { cell, buckets };
  pathIndexCache.set(paths, index);
  return index;
}

/** 控制點 → 曲線（Catmull-Rom，每 1 公尺左右一點；和 paths.ts 的 samplePath 一樣的曲線） */
function catmull(points: readonly (readonly [number, number])[]): [number, number][] {
  const out: [number, number][] = [];
  const p = (i: number) => points[Math.max(0, Math.min(points.length - 1, i))];
  if (points.length < 2) return points.map((q) => [q[0], q[1]]);
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = p(i - 1);
    const p1 = p(i);
    const p2 = p(i + 1);
    const p3 = p(i + 2);
    const n = Math.max(1, Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1])));
    for (let k = i === 0 ? 0 : 1; k <= n; k++) {
      const t = k / n;
      const t2 = t * t;
      const t3 = t2 * t;
      const cr = (a: number, b: number, c: number, d: number) =>
        0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      out.push([cr(p0[0], p1[0], p2[0], p3[0]), cr(p0[1], p1[1], p2[1], p3[1])]);
    }
  }
  return out;
}

/** (x, z) 離最近的路（河）的邊緣多遠（在路上是負的；附近沒有路時 Infinity） */
function distanceToPaths(index: PathIndex, x: number, z: number, reach: number): number {
  let best = Number.POSITIVE_INFINITY;
  const r = Math.ceil(reach / index.cell) + 1;
  const gx = Math.floor(x / index.cell);
  const gz = Math.floor(z / index.cell);
  for (let i = gx - r; i <= gx + r; i++)
    for (let j = gz - r; j <= gz + r; j++) {
      const list = index.buckets.get(`${i},${j}`);
      if (!list) continue;
      for (const [ax, az, bx, bz, half] of list) {
        const dx = bx - ax;
        const dz = bz - az;
        const len2 = dx * dx + dz * dz;
        const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / len2)) : 0;
        const d = Math.hypot(x - (ax + dx * t), z - (az + dz * t)) - half;
        if (d < best) best = d;
      }
    }
  return best;
}

/**
 * 散佈一種植被：回傳每一棵的矩陣（地形的區域座標，16 個數字一棵）
 * @param def 植被種類
 * @param channel 植被密度圖的第幾個通道（第幾種植被）
 * @param heights 高度圖
 * @param density 植被密度圖
 * @param rect 只要這個範圍裡的（省略時整塊地形）
 * @param limit 最多幾棵
 * @param context 規則要用到的資料（貼圖混合、路、其他植被）；沒有規則時省略
 */
export function scatterFoliage(
  def: TerrainFoliageDef,
  channel: number,
  heights: Heightmap,
  density: ChannelMap,
  rect?: FoliageRect,
  limit = MAX_FOLIAGE_INSTANCES,
  context: FoliageContext = {},
): Float32Array {
  const s = foliageSpacing(def.density);
  const hx = heights.sizeX / 2;
  const hz = heights.sizeZ / 2;
  const r = rect ?? { x0: -hx, z0: -hz, x1: hx, z1: hz };
  const out: number[] = [];
  // 擺放的：位置、轉向、大小照擺的，高度貼著地面
  for (const [x, z, deg, k] of def.placed ?? []) {
    if (x < r.x0 || x >= r.x1 || z < r.z0 || z >= r.z1) continue;
    if (out.length / 16 >= limit) break;
    pushMatrix(out, def, heights, x, z, (deg * Math.PI) / 180, k);
  }
  if (!Number.isFinite(s)) return new Float32Array(out);
  const rules = def.rules;
  // 跟著貼圖層：那一層的權重是機率
  const layer = rules?.layer;
  const layerMap = layer === undefined ? null : layer < 4 ? context.splat : context.splat2;
  const paths = rules?.avoidPaths !== undefined && context.paths?.length ? pathIndex(context.paths) : null;
  const avoid = rules?.avoidPaths ?? 0;
  // 物件附近（clear）不長：只看會碰到這個範圍的
  const clears = (context.props ?? []).filter(
    (p) =>
      (p.clear ?? 0) > 0 &&
      p.x + p.clear! >= r.x0 - s &&
      p.x - p.clear! <= r.x1 + s &&
      p.z + p.clear! >= r.z0 - s &&
      p.z - p.clear! <= r.z1 + s,
  );
  // 長在另一種植被附近：那一種在這個範圍（多算 radius）的位置，分桶查
  let near: Map<string, number[]> | null = null;
  const nr = rules?.near?.radius ?? 0;
  if (rules?.near && context.foliage) {
    const k = rules.near.foliage;
    const other = context.foliage[k];
    const map = k < 4 ? context.density : context.density2;
    near = new Map();
    if (other && map && !other.rules?.near) {
      const m = scatterFoliage(
        other,
        k % 4,
        heights,
        map,
        { x0: r.x0 - nr, z0: r.z0 - nr, x1: r.x1 + nr, z1: r.z1 + nr },
        limit,
        { ...context, foliage: null },
      );
      for (let i = 0; i < m.length; i += 16) {
        const x = m[i + 12];
        const z = m[i + 14];
        const key = `${Math.floor(x / nr)},${Math.floor(z / nr)}`;
        let list = near.get(key);
        if (!list) near.set(key, (list = []));
        list.push(x, z);
      }
    }
  }
  const isNear = (x: number, z: number) => {
    const gx = Math.floor(x / nr);
    const gz = Math.floor(z / nr);
    for (let i = gx - 1; i <= gx + 1; i++)
      for (let j = gz - 1; j <= gz + 1; j++) {
        const list = near!.get(`${i},${j}`);
        if (!list) continue;
        for (let n = 0; n < list.length; n += 2) if (Math.hypot(list[n] - x, list[n + 1] - z) <= nr) return true;
      }
    return false;
  };
  // 格子從地形的角落 (-hx, -hz) 開始編號；位置在格子裡亂數，所以要看範圍外圍一格
  const i0 = Math.max(0, Math.floor((r.x0 + hx) / s));
  const i1 = Math.min(Math.ceil(heights.sizeX / s), Math.ceil((r.x1 + hx) / s));
  const j0 = Math.max(0, Math.floor((r.z0 + hz) / s));
  const j1 = Math.min(Math.ceil(heights.sizeZ / s), Math.ceil((r.z1 + hz) / s));
  const [smin, smax] = def.scale;
  const [hmin, hmax] = def.height ?? [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
  const seed = def.seed * 7919 + channel;
  for (let j = j0; j < j1; j++) {
    for (let i = i0; i < i1; i++) {
      const x = -hx + (i + hash(seed, i, j, 1)) * s;
      const z = -hz + (j + hash(seed, i, j, 2)) * s;
      if (x < r.x0 || x >= r.x1 || z < r.z0 || z >= r.z1) continue;
      if (x > hx || z > hz) continue;
      const chance = layerMap ? layerMap.sample(x, z, layer! % 4) : density.sample(x, z, channel);
      if (hash(seed, i, j, 3) >= chance) continue;
      if (heights.slope(x, z) > def.maxSlope) continue;
      const y = heights.sample(x, z);
      if (y < hmin || y > hmax) continue;
      if (paths && distanceToPaths(paths, x, z, avoid + 8) < avoid) continue;
      if (clears.length && clears.some((p) => (x - p.x) ** 2 + (z - p.z) ** 2 < p.clear! ** 2)) continue;
      if (near && !isNear(x, z)) continue;
      if (out.length / 16 >= limit) return new Float32Array(out);
      const k = smin + (smax - smin) * hash(seed, i, j, 5);
      pushMatrix(out, def, heights, x, z, hash(seed, i, j, 4) * Math.PI * 2, k);
    }
  }
  return new Float32Array(out);
}

/** 一棵的矩陣：先繞上方向轉，再依 align 往地面的法線傾斜；高度貼著地面 */
function pushMatrix(
  out: number[],
  def: TerrainFoliageDef,
  heights: Heightmap,
  x: number,
  z: number,
  yaw: number,
  k: number,
): void {
  _yaw.setFromAxisAngle(_up, yaw);
  if (def.align > 0) {
    heights.normal(x, z, _nArr);
    _n.set(_nArr[0], _nArr[1], _nArr[2])
      .lerp(_up, 1 - def.align)
      .normalize();
    _q.setFromUnitVectors(_up, _n).multiply(_yaw);
  } else _q.copy(_yaw);
  _m.compose(_pos.set(x, heights.sample(x, z), z), _q, _scale.set(k, k, k));
  for (let e = 0; e < 16; e++) out.push(_m.elements[e]);
}

/**
 * 這個範圍裡的植被大約幾棵（密度圖畫滿時；編輯器提醒太多用）
 * @param def 植被種類
 * @param area 面積（平方公尺）
 */
export function foliageEstimate(def: TerrainFoliageDef, area: number): number {
  return Math.round((area * def.density) / 100);
}
