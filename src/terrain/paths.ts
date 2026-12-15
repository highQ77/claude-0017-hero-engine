/**
 * 路與河：在地形上點出一條曲線（控制點，Catmull-Rom 曲線穿過每一點），套用到地形：
 * - 路：沿著曲線把地面壓平（高度沿著路平順地變化）、畫上路面的貼圖層、清掉路上的植被
 * - 河：挖出河道（橫切面是碗形，河床從第一點往最後一點一直往下，不會往上流）、清掉河裡的植被，
 *   遊戲裡顯示一條會流動的水（createRiverMesh，Terrain 依地形檔案的 paths 自動建立）
 *
 * 套用是直接改高度、貼圖混合、植被密度（可以復原）；曲線存在地形檔案的 paths，之後還可以改、再套用一次。
 * 橋（bridge）不改地面（只清掉橋下的植被）；路面、橋、隧道口的網格在 roads.ts。河很陡的地方是瀑布（白色、流得快）。
 */
import * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { tsl } from '../render/tsl';
import { brushWeight, type ChannelMap, writeWeights } from './brushes';
import type { GridRect, Heightmap } from './heightmap';
import type { TerrainPathDef } from './terrainFile';

/** 曲線上的一點 */
export interface PathSample {
  /** 地形座標的 x（公尺） */
  x: number;
  /** 地形座標的 z（公尺） */
  z: number;
  /** 從起點算的距離（公尺） */
  s: number;
}

/**
 * 控制點 → 曲線上一點一點的位置（Catmull-Rom，穿過每一個控制點）
 * @param points 控制點 [x, z]
 * @param step 大約每幾公尺一點
 */
export function samplePath(points: readonly (readonly [number, number])[], step = 1): PathSample[] {
  if (points.length === 0) return [];
  if (points.length === 1) return [{ x: points[0][0], z: points[0][1], s: 0 }];
  const out: PathSample[] = [];
  const p = (i: number) => points[Math.max(0, Math.min(points.length - 1, i))];
  let s = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = p(i - 1);
    const p1 = p(i);
    const p2 = p(i + 1);
    const p3 = p(i + 2);
    const len = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    const n = Math.max(1, Math.ceil(len / step));
    for (let k = i === 0 ? 0 : 1; k <= n; k++) {
      const t = k / n;
      const t2 = t * t;
      const t3 = t2 * t;
      const cr = (a: number, b: number, c: number, d: number) =>
        0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      const x = cr(p0[0], p1[0], p2[0], p3[0]);
      const z = cr(p0[1], p1[1], p2[1], p3[1]);
      const prev = out[out.length - 1];
      if (prev) s += Math.hypot(x - prev.x, z - prev.z);
      out.push({ x, z, s });
    }
  }
  return out;
}

/** 曲線附近每一格：離曲線的距離與最近點的位置（沿著曲線的距離） */
interface PathField {
  rect: GridRect;
  /** 每一格離曲線的距離（公尺；太遠的是 Infinity） */
  dist: Float32Array;
  /** 最近點在曲線上的位置（公尺） */
  along: Float32Array;
}

/**
 * 算出曲線附近（reach 公尺以內）每一格的距離與最近點
 * @param cols 格點數
 * @param rows 格點數
 * @param xOf 第幾行的 x
 * @param zOf 第幾列的 z
 * @param colOf x 換成行
 * @param rowOf z 換成列
 * @param line 曲線
 * @param reach 範圍
 */
function pathField(
  cols: number,
  rows: number,
  xOf: (c: number) => number,
  zOf: (r: number) => number,
  colOf: (x: number) => number,
  rowOf: (z: number) => number,
  line: PathSample[],
  reach: number,
): PathField | null {
  let minX = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (const p of line) {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minZ = Math.min(minZ, p.z);
    maxZ = Math.max(maxZ, p.z);
  }
  const rect = {
    c0: Math.max(0, Math.floor(colOf(minX - reach))),
    c1: Math.min(cols - 1, Math.ceil(colOf(maxX + reach))),
    r0: Math.max(0, Math.floor(rowOf(minZ - reach))),
    r1: Math.min(rows - 1, Math.ceil(rowOf(maxZ + reach))),
  };
  if (rect.c0 > rect.c1 || rect.r0 > rect.r1) return null;
  const w = rect.c1 - rect.c0 + 1;
  const h = rect.r1 - rect.r0 + 1;
  const dist = new Float32Array(w * h).fill(Number.POSITIVE_INFINITY);
  const along = new Float32Array(w * h);
  // 每一段只看它附近的格子
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i];
    const b = line[i + 1];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len2 = dx * dx + dz * dz;
    const c0 = Math.max(rect.c0, Math.floor(colOf(Math.min(a.x, b.x) - reach)));
    const c1 = Math.min(rect.c1, Math.ceil(colOf(Math.max(a.x, b.x) + reach)));
    const r0 = Math.max(rect.r0, Math.floor(rowOf(Math.min(a.z, b.z) - reach)));
    const r1 = Math.min(rect.r1, Math.ceil(rowOf(Math.max(a.z, b.z) + reach)));
    for (let r = r0; r <= r1; r++) {
      const z = zOf(r);
      for (let c = c0; c <= c1; c++) {
        const x = xOf(c);
        const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / len2)) : 0;
        const d = Math.hypot(x - (a.x + dx * t), z - (a.z + dz * t));
        const k = (r - rect.r0) * w + (c - rect.c0);
        if (d < dist[k]) {
          dist[k] = d;
          along[k] = a.s + (b.s - a.s) * t;
        }
      }
    }
  }
  return { rect, dist, along };
}

/**
 * 沿著曲線的目標高度（每隔 1 公尺一個值）：
 * 路是原本地面的高度平滑過（坡度不會忽高忽低），河是兩岸的高度減去深度、而且一直往下
 * @param hm 高度圖
 * @param line 曲線
 * @param path 路或河
 */
export function pathProfile(hm: Heightmap, line: PathSample[], path: TerrainPathDef): Float32Array {
  const total = line.length ? line[line.length - 1].s : 0;
  const n = Math.max(2, Math.ceil(total) + 1);
  const raw = new Float32Array(n);
  let j = 0;
  for (let i = 0; i < n; i++) {
    const s = (i / (n - 1)) * total;
    while (j < line.length - 2 && line[j + 1].s < s) j++;
    const a = line[j];
    const b = line[Math.min(line.length - 1, j + 1)];
    const t = b.s > a.s ? (s - a.s) / (b.s - a.s) : 0;
    raw[i] = hm.sample(a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t);
  }
  // 平滑：視窗大約是寬度的兩倍（最少 6 公尺）
  const win = Math.max(3, Math.round(Math.max(6, path.width * 2)));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let count = 0;
    for (let k = Math.max(0, i - win); k <= Math.min(n - 1, i + win); k++) {
      const w = 1 - Math.abs(k - i) / (win + 1);
      sum += raw[k] * w;
      count += w;
    }
    out[i] = sum / count;
  }
  if (path.kind === 'river') {
    // 河床：一直往下（第一點是上游）
    const depth = path.depth ?? 2;
    let low = Number.POSITIVE_INFINITY;
    for (let i = 0; i < n; i++) {
      low = Math.min(low, out[i] - depth);
      out[i] = low;
    }
  }
  return out;
}

/** 河的水面比河床高多少（深度的幾成） */
export const RIVER_FILL = 0.75;

/**
 * 把路或河套用到地形：改高度、畫路面的貼圖層、清掉植被
 * @param target 高度圖、貼圖混合、植被密度（直接改）
 * @param path 路或河
 * @returns 改到的高度範圍（點太少時 null）
 * @example
 * const rect = applyPath(data, { name: '小路', kind: 'road', points: [[0, 0], [20, 5], [40, 0]], width: 4 });
 * terrainPlugin.controller.refresh(ground, rect);
 */
export function applyPath(
  target: {
    /** 高度圖 */
    heights: Heightmap;
    /** 第 1～4 層的貼圖混合（畫路面） */
    splat?: ChannelMap | null;
    /** 第 5～8 層的貼圖混合 */
    splat2?: ChannelMap | null;
    /** 第 1～4 種植被的密度（清掉路上的植被） */
    foliage?: ChannelMap | null;
    /** 第 5～8 種植被的密度 */
    foliage2?: ChannelMap | null;
  },
  path: TerrainPathDef,
): GridRect | null {
  if (path.points.length < 2) return null;
  const hm = target.heights;
  const step = Math.max(0.25, Math.min(1, Math.min(hm.cellX, hm.cellZ)));
  const line = samplePath(path.points, step);
  if (path.kind === 'road' && path.bridge) {
    // 橋：地面不變，只清掉橋下的植被
    if (path.clearFoliage !== false)
      for (const map of [target.foliage, target.foliage2]) if (map) clearAlong(map, line, path.width / 2 + 0.5);
    return null;
  }
  const half = Math.max(0.1, path.width / 2);
  const edge = Math.max(0, path.falloff ?? half);
  const profile = pathProfile(hm, line, path);
  const total = line[line.length - 1].s;
  const along = (s: number) => {
    const f = total > 0 ? (s / total) * (profile.length - 1) : 0;
    const i = Math.min(profile.length - 2, Math.floor(f));
    return profile[i] + (profile[i + 1] - profile[i]) * (f - i);
  };
  const field = pathField(
    hm.cols,
    hm.rows,
    (c) => hm.xOf(c),
    (r) => hm.zOf(r),
    (x) => hm.colOf(x),
    (z) => hm.rowOf(z),
    line,
    half + edge,
  );
  if (!field) return null;
  const { rect, dist, along: al } = field;
  const w = rect.c1 - rect.c0 + 1;
  const river = path.kind === 'river';
  const depth = path.depth ?? 2;
  for (let r = rect.r0; r <= rect.r1; r++)
    for (let c = rect.c0; c <= rect.c1; c++) {
      const k = (r - rect.r0) * w + (c - rect.c0);
      const d = dist[k];
      if (!Number.isFinite(d) || d > half + edge) continue;
      const i = r * hm.cols + c;
      const base = along(al[k]);
      let want: number;
      if (river) {
        // 碗形的橫切面：中間最深，到岸邊回到河床 + 深度
        const t = Math.min(1, d / half);
        want = base + depth * t * t;
      } else want = base;
      // 路面、河道裡完全照目標；外面的軟邊漸變回原本的地面
      const blend = d <= half ? 1 : brushWeight(d - half, edge, 1);
      if (river && d > half) {
        // 河岸：只往下挖（不把旁邊的地墊高）
        const bank = base + depth;
        if (hm.data[i] > bank) hm.data[i] += (bank - hm.data[i]) * blend * 0.5;
      } else hm.data[i] += (want - hm.data[i]) * blend;
    }
  // 路面的貼圖層、河床的貼圖層
  if (target.splat && path.layer !== undefined && path.layer >= 0)
    paintAlong(target.splat, target.splat2 ?? null, line, half, Math.min(edge, half), path.layer);
  // 清掉路上、河裡的植被（邊緣多留 0.5 公尺）
  if (path.clearFoliage !== false)
    for (const map of [target.foliage, target.foliage2]) if (map) clearAlong(map, line, half + 0.5);
  return rect;
}

function mapField(map: ChannelMap, line: PathSample[], reach: number) {
  return pathField(
    map.width,
    map.height,
    (x) => map.xOf(x),
    (y) => map.zOf(y),
    (x) => map.pxOf(x),
    (z) => map.pyOf(z),
    line,
    reach,
  );
}

function paintAlong(
  splat: ChannelMap,
  splat2: ChannelMap | null,
  line: PathSample[],
  half: number,
  edge: number,
  layer: number,
): void {
  const field = mapField(splat, line, half + edge);
  if (!field) return;
  const { rect, dist } = field;
  const w = rect.c1 - rect.c0 + 1;
  const weights = new Array<number>(8).fill(0);
  const a = splat.data;
  const b = splat2?.data ?? new Uint8Array(a.length);
  for (let y = rect.r0; y <= rect.r1; y++)
    for (let x = rect.c0; x <= rect.c1; x++) {
      const d = dist[(y - rect.r0) * w + (x - rect.c0)];
      if (!Number.isFinite(d) || d > half + edge) continue;
      const k = d <= half ? 1 : brushWeight(d - half, Math.max(1e-3, edge), 1);
      const i = (y * splat.width + x) * 4;
      for (let n = 0; n < 4; n++) {
        weights[n] = a[i + n];
        weights[n + 4] = b[i + n];
      }
      const next = weights[layer] + (255 - weights[layer]) * k;
      let others = 0;
      for (let n = 0; n < 8; n++) if (n !== layer) others += weights[n];
      for (let n = 0; n < 8; n++) if (n !== layer) weights[n] = others > 0 ? (weights[n] / others) * (255 - next) : 0;
      weights[layer] = next;
      writeWeights(a, b, i, weights, layer);
    }
}

function clearAlong(map: ChannelMap, line: PathSample[], reach: number): void {
  const field = mapField(map, line, reach);
  if (!field) return;
  const { rect, dist } = field;
  const w = rect.c1 - rect.c0 + 1;
  for (let y = rect.r0; y <= rect.r1; y++)
    for (let x = rect.c0; x <= rect.c1; x++) {
      if (dist[(y - rect.r0) * w + (x - rect.c0)] > reach) continue;
      const i = (y * map.width + x) * 4;
      map.data[i] = map.data[i + 1] = map.data[i + 2] = map.data[i + 3] = 0;
    }
}

/** 河的水面沿著河每隔幾公尺取一點 */
function riverStep(path: TerrainPathDef): number {
  return Math.max(0.5, Math.min(2, path.width / 4));
}

/**
 * 河的水面高度（沿著河每個取樣點一個）：河床 ＋ 深度，往下游不會變高
 * @param path 河
 * @param hm 高度圖（河道已經挖好的）
 */
export function riverSurface(path: TerrainPathDef, hm: Pick<Heightmap, 'sample'>): number[] {
  const fill = (path.depth ?? 2) * RIVER_FILL;
  const surface: number[] = [];
  let low = Number.POSITIVE_INFINITY;
  for (const p of samplePath(path.points, riverStep(path))) {
    low = Math.min(low, hm.sample(p.x, p.z) + fill);
    surface.push(low);
  }
  return surface;
}

/**
 * 河的水面：沿著曲線的一條帶子，高度是河床（套用後的地面）加上深度的 RIVER_FILL，水往最後一點流
 * （波紋沿著河往下游移動）。曲線沒套用到地形時，水面跟著現在的地面
 * @param path 河
 * @param hm 高度圖（河床的高度從這裡讀）
 */
export function createRiverMesh(path: TerrainPathDef, hm: Heightmap): THREE.Mesh | null {
  if (path.points.length < 2) return null;
  const line = samplePath(path.points, riverStep(path));
  if (line.length < 2) return null;
  const half = path.width / 2;
  // 水面的高度：切成區塊時存好的（整張地圖算的）；沒有時用這張高度圖算
  const surface = path.surface?.length === line.length ? path.surface : riverSurface(path, hm);
  const clip = path.clip;
  const across = 6;
  const pos: number[] = [];
  const uv: number[] = [];
  const fall: number[] = [];
  const index: number[] = [];
  for (let i = 0; i < line.length; i++) {
    // 瀑布：水面往下的坡度（每公尺掉多少）超過 0.35 開始變白，1 以上完全是瀑布
    const i0 = Math.max(0, i - 1);
    const i1 = Math.min(line.length - 1, i + 1);
    const run = Math.max(1e-3, line[i1].s - line[i0].s);
    const drop = (surface[i0] - surface[i1]) / run;
    const f = path.waterfall === false ? 0 : Math.max(0, Math.min(1, (drop - 0.35) / 0.65));
    const a = line[Math.max(0, i - 1)];
    const b = line[Math.min(line.length - 1, i + 1)];
    let tx = b.x - a.x;
    let tz = b.z - a.z;
    const len = Math.hypot(tx, tz) || 1;
    tx /= len;
    tz /= len;
    // 往左的方向
    const nx = -tz;
    const nz = tx;
    for (let k = 0; k <= across; k++) {
      const v = (k / across) * 2 - 1;
      pos.push(line[i].x + nx * v * half, surface[i], line[i].z + nz * v * half);
      uv.push(line[i].s, v);
      fall.push(f);
    }
    if (i > 0)
      for (let k = 0; k < across; k++) {
        const a0 = (i - 1) * (across + 1) + k;
        const b0 = i * (across + 1) + k;
        // 只畫範圍裡的（四邊形的中心在範圍裡；相鄰的區塊剛好接起來，不重疊）
        if (clip) {
          const cx = (pos[a0 * 3] + pos[a0 * 3 + 3] + pos[b0 * 3] + pos[b0 * 3 + 3]) / 4;
          const cz = (pos[a0 * 3 + 2] + pos[a0 * 3 + 5] + pos[b0 * 3 + 2] + pos[b0 * 3 + 5]) / 4;
          if (cx < clip[0] || cx >= clip[2] || cz < clip[1] || cz >= clip[3]) continue;
        }
        // 朝上（從上面看是逆時針）：k 從右岸往左岸，i 往下游
        index.push(a0, a0 + 1, b0, a0 + 1, b0 + 1, b0);
      }
  }
  if (!index.length) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('fall', new THREE.Float32BufferAttribute(fall, 1));
  g.setIndex(index);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  const mesh = new THREE.Mesh(g, riverMaterial(path));
  mesh.name = 'river';
  mesh.renderOrder = 1;
  return mesh;
}

/** 河的材質：顏色、兩岸淡出、沿著河往下游流動的波紋 */
function riverMaterial(path: TerrainPathDef): THREE.Material {
  const {
    uv,
    time,
    float,
    vec3,
    sin,
    cos,
    abs,
    clamp,
    smoothstep,
    normalize,
    transformNormalToView,
    mix,
    uniform,
    attribute,
  } = tsl;
  // 瀑布的程度（0～1，每個頂點一個）
  const fall = attribute('fall', 'float');
  const speed = path.flow ?? 1.2;
  const u = uv().x;
  const v = uv().y;
  // 波紋：沿著河的方向往下游移動（幾組不同波長），法線用斜率
  let du = float(0);
  let dv = float(0);
  for (const [ku, kv, sp, a] of [
    [0.9, 2.1, 1, 0.08],
    [1.7, -3.3, 1.3, 0.05],
    [3.1, 1.2, 1.7, 0.03],
  ]) {
    const phase = u
      .mul(ku)
      .add(v.mul(kv))
      .sub(time.mul(speed * sp * ku));
    const k = cos(phase).mul(a);
    du = du.add(k.mul(ku));
    dv = dv.add(k.mul(kv));
  }
  const color = uniform(new THREE.Color(path.color ?? '#3a8fa0'));
  // 兩岸：顏色淺一點、透明一點；中間有流動的白色水紋
  const edge = smoothstep(0.6, 1, abs(v));
  const streak = clamp(
    sin(
      u
        .mul(0.8)
        .sub(time.mul(speed * 0.8))
        .add(v.mul(3)),
    )
      .mul(0.5)
      .add(0.5),
    0,
    1,
  )
    .pow(8)
    .mul(0.25);
  // 瀑布：白色的水花，條紋往下流得很快
  const foam = clamp(
    sin(
      u
        .mul(2.2)
        .sub(time.mul(speed * 6))
        .add(v.mul(5)),
    )
      .mul(0.5)
      .add(0.5),
    0,
    1,
  )
    .mul(0.35)
    .add(0.65)
    .mul(fall);
  const m = new MeshStandardNodeMaterial({ transparent: true, depthWrite: false, roughness: 0.08, metalness: 0 });
  m.colorNode = mix(mix(color, vec3(0.85, 0.92, 0.95), edge.mul(0.35).add(streak)), vec3(0.95, 0.97, 1), foam);
  m.opacityNode = clamp(float(0.85).sub(edge.mul(0.75)).add(fall.mul(0.15)), 0, 1);
  // 帶子是平的（y 朝上），法線在區域座標 x、z 上傾斜（近似：沿著帶子的方向）
  m.normalNode = transformNormalToView(normalize(vec3(du.negate().mul(0.5), 1, dv.negate().mul(0.5))));
  m.name = 'river';
  return m;
}
