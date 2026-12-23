/**
 * 城市街道生成器（city）：
 *
 *   1. 道路：主幹道是歪一點的格子（每個路口加亂數），部分街區中間加一條小路
 *   2. 街區：道路圍出的四邊形 → 內縮出人行道 → 一直對半切成地塊（沿最長邊）
 *   3. 地塊：沒有臨路的、或抽到的變公園；其他蓋建築（越靠近市中心越高）
 *   4. 細節：路燈、公園的樹、斑馬線、主幹道的分隔線
 *   5. 道路圖（路口、路段）：給 AI 開車或行人走（RoadGraph.route 找路）
 *
 * 地面是一整片柏油（道路不用另外做網格）；人行道、地塊、建築疊在上面。網格依區塊（chunk）分開，看不到的可以剔除。
 */
import type { Random } from '../math/Random';
import type { SceneFileEntity } from '../scene/SceneFile';
import { type Draw2DOptions, type GeneratorDef, type ProcgenIssue, forkRandom } from './generator';
import { circlePoints, MeshBuilder, type P2, rgb, shade, signedArea } from './meshBuilder';
import type { ParamSpec, ParamValues } from './params';
import { materialSpec, styleMaterial } from './params';

/** 地塊的用途 */
export type LotKind = 'building' | 'park' | 'plaza';

/** 一個地塊 */
export interface CityLot {
  /** 編號（pins 的鍵是 lot:<編號>） */
  id: number;
  /** 多邊形（凸的） */
  poly: [number, number][];
  /** 用途 */
  kind: LotKind;
  /** 建築的底面（kind 是 building 時） */
  footprint?: [number, number][];
  /** 建築高度 */
  height?: number;
  /** 樓層數 */
  floors?: number;
  /** 外牆顏色的編號 */
  color?: number;
  /** 有沒有臨路 */
  frontage: boolean;
}

/** 道路圖：路口與路段 */
export interface RoadGraphData {
  /** 固定是 "hero-roads" */
  format: 'hero-roads';
  /** 檔案版本（目前是 1） */
  version: number;
  /** 路口 [x, z] */
  nodes: [number, number][];
  /** 路段 [路口 a, 路口 b, 寬度, 種類（0 主幹道、1 小路）] */
  edges: [number, number, number, number][];
}

/** 城市的配置 */
export interface CityLayout {
  /** 城市的邊長 */
  size: number;
  /** 道路圖 */
  roads: RoadGraphData;
  /** 街區（人行道的外框） */
  blocks: [number, number][][];
  /** 地塊 */
  lots: CityLot[];
  /** 路燈 [x, z, 朝向（弧度）] */
  lights: [number, number, number][];
  /** 公園的樹 [x, z, 大小] */
  trees: [number, number, number][];
  /** 市中心 */
  center: [number, number];
}

const CITY_PARAMS: ParamSpec[] = [
  {
    key: 'size',
    label: '城市邊長（公尺）',
    kind: 'number',
    default: 400,
    min: 100,
    max: 3000,
    step: 10,
    group: '道路',
  },
  {
    key: 'block',
    label: '街區大小',
    kind: 'number',
    default: 90,
    min: 30,
    max: 300,
    step: 1,
    group: '道路',
    hint: '主幹道的間距',
  },
  { key: 'jitter', label: '歪斜', kind: 'number', default: 0.18, min: 0, max: 0.35, step: 0.01, group: '道路' },
  {
    key: 'minorRoads',
    label: '小路',
    kind: 'number',
    default: 0.5,
    min: 0,
    max: 1,
    step: 0.01,
    group: '道路',
    hint: '街區中間加一條小路的機率',
  },
  { key: 'mainWidth', label: '主幹道寬', kind: 'number', default: 12, min: 4, max: 40, step: 0.5, group: '道路' },
  { key: 'minorWidth', label: '小路寬', kind: 'number', default: 7, min: 3, max: 20, step: 0.5, group: '道路' },
  { key: 'sidewalk', label: '人行道寬', kind: 'number', default: 3, min: 0.5, max: 10, step: 0.1, group: '道路' },
  {
    key: 'lotSize',
    label: '地塊大小（平方公尺）',
    kind: 'number',
    default: 600,
    min: 80,
    max: 5000,
    step: 10,
    group: '地塊',
  },
  { key: 'parks', label: '公園比例', kind: 'number', default: 0.1, min: 0, max: 1, step: 0.01, group: '地塊' },
  { key: 'setback', label: '建築退縮', kind: 'number', default: 1.5, min: 0, max: 10, step: 0.1, group: '地塊' },
  { key: 'heightMin', label: '最矮（公尺）', kind: 'number', default: 6, min: 3, max: 100, step: 0.5, group: '建築' },
  { key: 'heightMax', label: '最高（公尺）', kind: 'number', default: 70, min: 3, max: 400, step: 1, group: '建築' },
  {
    key: 'falloff',
    label: '往外變矮',
    kind: 'number',
    default: 0.6,
    min: 0,
    max: 1,
    step: 0.01,
    group: '建築',
    hint: '0：高度和位置無關，1：只有市中心有高樓',
  },
  { key: 'floorHeight', label: '樓高', kind: 'number', default: 3.2, min: 2, max: 6, step: 0.1, group: '建築' },
  { key: 'windows', label: '窗戶', kind: 'bool', default: true, group: '建築' },
  { key: 'streetLights', label: '路燈', kind: 'bool', default: true, group: '細節' },
  { key: 'lightSpacing', label: '路燈間距', kind: 'number', default: 30, min: 8, max: 200, step: 1, group: '細節' },
  {
    key: 'trees',
    label: '公園的樹（每 100 平方公尺）',
    kind: 'number',
    default: 1.2,
    min: 0,
    max: 6,
    step: 0.1,
    group: '細節',
  },
  { key: 'crosswalks', label: '斑馬線', kind: 'bool', default: true, group: '細節' },
  {
    key: 'chunk',
    label: '區塊大小',
    kind: 'number',
    default: 200,
    min: 50,
    max: 2000,
    step: 10,
    group: '輸出',
    hint: '網格依區塊分開（看不到的區塊不畫）',
  },
  { key: 'colliders', label: '建築碰撞體', kind: 'bool', default: true, group: '輸出' },
];

const CITY_STYLE: ParamSpec[] = [
  { key: 'roadColor', label: '柏油', kind: 'color', default: '#3b3e44', group: '外觀' },
  { key: 'sidewalkColor', label: '人行道', kind: 'color', default: '#a39e96', group: '外觀' },
  { key: 'parkColor', label: '公園', kind: 'color', default: '#5d8c46', group: '外觀' },
  { key: 'plazaColor', label: '廣場', kind: 'color', default: '#c2b8a6', group: '外觀' },
  {
    key: 'buildingColors',
    label: '建築的顏色',
    kind: 'text',
    default: '#cbbba5,#a9b4c2,#ddd6c8,#8e9aa8,#b9a088,#d9c9b0',
    group: '外觀',
    hint: '用逗號分開',
  },
  { key: 'roofColor', label: '屋頂', kind: 'color', default: '#5f6268', group: '外觀' },
  { key: 'windowColor', label: '窗戶', kind: 'color', default: '#26313f', group: '外觀' },
  { key: 'markingColor', label: '標線', kind: 'color', default: '#e9e4d4', group: '外觀' },
  { key: 'groundColor', label: '城外地面', kind: 'color', default: '#6f8f55', group: '外觀' },
  materialSpec('roadMaterial', '柏油'),
  materialSpec('sidewalkMaterial', '人行道'),
  materialSpec(
    'lotMaterial',
    '公園與廣場',
    '貼圖座標的單位是公尺；公園、廣場的顏色在頂點顏色裡，要保留就打開材質檔的「頂點顏色」',
  ),
  materialSpec(
    'buildingMaterial',
    '建築',
    '貼圖座標的單位是公尺；每棟的顏色在頂點顏色裡，要保留就打開材質檔的「頂點顏色」',
  ),
  materialSpec('windowMaterial', '窗戶'),
  materialSpec('groundMaterial', '城外地面'),
];

type CityParams = {
  size: number;
  block: number;
  jitter: number;
  minorRoads: number;
  mainWidth: number;
  minorWidth: number;
  sidewalk: number;
  lotSize: number;
  parks: number;
  setback: number;
  heightMin: number;
  heightMax: number;
  falloff: number;
  floorHeight: number;
  windows: boolean;
  streetLights: boolean;
  lightSpacing: number;
  trees: number;
  crosswalks: boolean;
  chunk: number;
  colliders: boolean;
};

// ───────── 多邊形工具（凸多邊形） ─────────

type Pt = [number, number];
/** 多邊形的點＋從這個點出發的邊是不是臨路 */
type FlagPoly = { p: Pt; road: boolean }[];

const lerp = (a: P2, b: P2, t: number): Pt => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const area = (poly: readonly P2[]) => Math.abs(signedArea(poly));

/** 兩條線的交點（p + t·d、q + s·e）；平行時 null */
function intersect(p: P2, d: P2, q: P2, e: P2): Pt | null {
  const den = d[0] * e[1] - d[1] * e[0];
  if (Math.abs(den) < 1e-9) return null;
  const t = ((q[0] - p[0]) * e[1] - (q[1] - p[1]) * e[0]) / den;
  return [p[0] + d[0] * t, p[1] + d[1] * t];
}

/**
 * 凸多邊形往內縮（每條邊可以縮不同的距離）；縮到沒有了時回傳 null
 * @param poly 凸多邊形的點 [x, z]
 * @param dist 每條邊（從第 i 個點出發的邊）往內縮的距離
 */
export function insetPolygon(poly: readonly P2[], dist: number | readonly number[]): Pt[] | null {
  const n = poly.length;
  if (n < 3) return null;
  const sign = signedArea(poly) > 0 ? 1 : -1;
  const lines: { p: Pt; d: Pt }[] = [];
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz) || 1;
    const k = typeof dist === 'number' ? dist : dist[i];
    // 往內的法線：(−dz, dx) × sign
    const nx = (-dz / len) * sign;
    const nz = (dx / len) * sign;
    lines.push({ p: [a[0] + nx * k, a[1] + nz * k], d: [dx, dz] });
  }
  const out: Pt[] = [];
  for (let i = 0; i < n; i++) {
    const prev = lines[(i - 1 + n) % n];
    const cur = lines[i];
    out.push(intersect(prev.p, prev.d, cur.p, cur.d) ?? cur.p);
  }
  // 邊的方向反過來（縮過頭）就是沒有了
  for (let i = 0; i < n; i++) {
    const a = out[i];
    const b = out[(i + 1) % n];
    const d = lines[i].d;
    if ((b[0] - a[0]) * d[0] + (b[1] - a[1]) * d[1] <= 0) return null;
  }
  if (Math.sign(signedArea(out)) !== sign) return null;
  return out;
}

/** 用一條線（o + t·d）把凸多邊形切成兩塊；切出來的新邊不臨路 */
function splitPoly(poly: FlagPoly, o: P2, d: P2): [FlagPoly, FlagPoly] {
  const side = (p: P2) => d[0] * (p[1] - o[1]) - d[1] * (p[0] - o[0]);
  const left: FlagPoly = [];
  const right: FlagPoly = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const sa = side(a.p);
    const sb = side(b.p);
    (sa >= 0 ? left : right).push({ p: a.p, road: a.road });
    if (sa >= 0 !== sb >= 0) {
      const t = sa / (sa - sb);
      const at = lerp(a.p, b.p, t);
      if (sa >= 0) {
        left.push({ p: at, road: false });
        right.push({ p: at, road: a.road });
      } else {
        right.push({ p: at, road: false });
        left.push({ p: at, road: a.road });
      }
    }
  }
  return [left, right];
}

/** 點在凸多邊形裡面 */
function inside(poly: readonly P2[], x: number, z: number): boolean {
  let sign = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const c = (b[0] - a[0]) * (z - a[1]) - (b[1] - a[1]) * (x - a[0]);
    if (Math.abs(c) < 1e-9) continue;
    const s = Math.sign(c);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

const centroid = (poly: readonly P2[]): Pt => {
  let x = 0;
  let z = 0;
  for (const p of poly) {
    x += p[0];
    z += p[1];
  }
  return [x / poly.length, z / poly.length];
};

const r2 = (v: number) => Math.round(v * 100) / 100;
const rp = (p: P2): Pt => [r2(p[0]), r2(p[1])];

// ───────── 配置 ─────────

function cityLayout(rng: Random, values: ParamValues, pins: Readonly<Record<string, string>>): CityLayout {
  const p = values as unknown as CityParams;
  const n = Math.max(1, Math.round(p.size / p.block));
  const spacing = p.size / n;
  const half = p.size / 2;
  // 路口（外圈的只沿著邊移動，城市的外框保持直的）
  const jr = forkRandom(rng, 'grid');
  const grid: Pt[][] = [];
  for (let i = 0; i <= n; i++) {
    grid.push([]);
    for (let j = 0; j <= n; j++) {
      let x = -half + i * spacing;
      let z = -half + j * spacing;
      const jx = (jr.next() - 0.5) * 2 * p.jitter * spacing;
      const jz = (jr.next() - 0.5) * 2 * p.jitter * spacing;
      if (i > 0 && i < n) x += jx;
      if (j > 0 && j < n) z += jz;
      grid[i].push([r2(x), r2(z)]);
    }
  }
  // 道路圖
  const nodes: Pt[] = [];
  const nodeKey = new Map<string, number>();
  const node = (pt: P2) => {
    const key = `${Math.round(pt[0] * 10)},${Math.round(pt[1] * 10)}`;
    let id = nodeKey.get(key);
    if (id === undefined) {
      id = nodes.length;
      nodes.push(rp(pt));
      nodeKey.set(key, id);
    }
    return id;
  };
  /** 主幹道路段上加的小路路口（路段的鍵 → 位置 t） */
  const splits = new Map<string, { t: number; pt: Pt }[]>();
  const mainKey = (a: [number, number], b: [number, number]) => {
    const ka = `${a[0]},${a[1]}`;
    const kb = `${b[0]},${b[1]}`;
    return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
  };
  const addSplit = (a: [number, number], b: [number, number], t: number, pt: Pt) => {
    const key = mainKey(a, b);
    const ka = `${a[0]},${a[1]}`;
    const forward = key.startsWith(`${ka}|`);
    const list = splits.get(key) ?? [];
    list.push({ t: forward ? t : 1 - t, pt });
    splits.set(key, list);
  };
  const edges: [number, number, number, number][] = [];

  // 街區：每格一個四邊形，可能被小路切成兩塊
  const mr = forkRandom(rng, 'minor');
  type Block = { poly: Pt[]; widths: number[] };
  const blocks: Block[] = [];
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      const ids: [number, number][] = [
        [i, j],
        [i + 1, j],
        [i + 1, j + 1],
        [i, j + 1],
      ];
      const c = ids.map(([a, b]) => grid[a][b]);
      const W = p.mainWidth;
      const len = (a: P2, b: P2) => Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (p.minorRoads > 0 && mr.chance(p.minorRoads)) {
        const t = 0.5 + (mr.next() - 0.5) * 0.3;
        // 沿著比較長的方向切（切線和短邊平行）
        const wide = len(c[0], c[1]) + len(c[3], c[2]) > len(c[1], c[2]) + len(c[0], c[3]);
        if (wide) {
          const A = lerp(c[0], c[1], t);
          const B = lerp(c[3], c[2], t);
          addSplit(ids[0], ids[1], t, A);
          addSplit(ids[3], ids[2], t, B);
          edges.push([node(A), node(B), p.minorWidth, 1]);
          blocks.push({ poly: [c[0], A, B, c[3]], widths: [W, p.minorWidth, W, W] });
          blocks.push({ poly: [A, c[1], c[2], B], widths: [W, W, W, p.minorWidth] });
        } else {
          const A = lerp(c[1], c[2], t);
          const B = lerp(c[0], c[3], t);
          addSplit(ids[1], ids[2], t, A);
          addSplit(ids[0], ids[3], t, B);
          edges.push([node(A), node(B), p.minorWidth, 1]);
          blocks.push({ poly: [c[0], c[1], A, B], widths: [W, W, p.minorWidth, W] });
          blocks.push({ poly: [B, A, c[2], c[3]], widths: [p.minorWidth, W, W, W] });
        }
      } else blocks.push({ poly: c, widths: [W, W, W, W] });
    }
  // 主幹道（有小路路口的路段切開）
  const addMain = (a: [number, number], b: [number, number]) => {
    const pa = grid[a[0]][a[1]];
    const pb = grid[b[0]][b[1]];
    const key = mainKey(a, b);
    const ka = `${a[0]},${a[1]}`;
    const forward = key.startsWith(`${ka}|`);
    const list = [...(splits.get(key) ?? [])]
      .map((s) => ({ t: forward ? s.t : 1 - s.t, pt: s.pt }))
      .sort((x, y) => x.t - y.t);
    let prev = node(pa);
    for (const s of list) {
      const id = node(s.pt);
      if (id !== prev) edges.push([prev, id, p.mainWidth, 0]);
      prev = id;
    }
    const last = node(pb);
    if (last !== prev) edges.push([prev, last, p.mainWidth, 0]);
  };
  for (let i = 0; i <= n; i++)
    for (let j = 0; j <= n; j++) {
      if (i < n) addMain([i, j], [i + 1, j]);
      if (j < n) addMain([i, j], [i, j + 1]);
    }

  // 市中心（稍微偏一點）
  const cr = forkRandom(rng, 'center');
  const center: Pt = [r2((cr.next() - 0.5) * p.size * 0.3), r2((cr.next() - 0.5) * p.size * 0.3)];
  // 地塊
  const lr = forkRandom(rng, 'lots');
  const palette = 6;
  const lots: CityLot[] = [];
  const sidewalks: Pt[][] = [];
  for (const block of blocks) {
    const walk = insetPolygon(
      block.poly,
      block.widths.map((w) => w / 2),
    );
    if (!walk) continue;
    const inner = insetPolygon(
      block.poly,
      block.widths.map((w) => w / 2 + p.sidewalk),
    );
    sidewalks.push(walk.map(rp));
    if (!inner || area(inner) < 20) continue;
    const pieces: FlagPoly[] = [];
    const split = (poly: FlagPoly, depth: number) => {
      const pts = poly.map((v) => v.p);
      if (area(pts) <= p.lotSize * (0.7 + lr.next() * 0.6) || depth > 10) {
        pieces.push(poly);
        return;
      }
      // 垂直最長的邊切；切出來的兩塊都要臨路，不行就換下一條邊，都不行就不切
      const hasRoad = (poly: FlagPoly) =>
        poly.some((v, i) => {
          const b = poly[(i + 1) % poly.length].p;
          return v.road && Math.hypot(b[0] - v.p[0], b[1] - v.p[1]) > 4;
        });
      const order = pts
        .map((a, i) => ({
          i,
          len: Math.hypot(pts[(i + 1) % pts.length][0] - a[0], pts[(i + 1) % pts.length][1] - a[1]),
        }))
        .sort((x, y) => y.len - x.len);
      const t = 0.5 + (lr.next() - 0.5) * 0.3;
      let parts: [FlagPoly, FlagPoly] | null = null;
      for (const { i } of order) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        const m = lerp(a, b, t);
        const cut = splitPoly(poly, m, [-(b[1] - a[1]), b[0] - a[0]]);
        if (cut[0].length >= 3 && cut[1].length >= 3 && hasRoad(cut[0]) && hasRoad(cut[1])) {
          parts = cut;
          break;
        }
      }
      if (!parts) {
        pieces.push(poly);
        return;
      }
      const [l, r] = parts;
      split(l, depth + 1);
      split(r, depth + 1);
    };
    split(
      inner.map((pt) => ({ p: pt, road: true })),
      0,
    );
    for (const piece of pieces) {
      const poly = piece.map((v) => rp(v.p));
      const frontage = piece.some((v, i) => {
        const b = piece[(i + 1) % piece.length].p;
        return v.road && Math.hypot(b[0] - v.p[0], b[1] - v.p[1]) > 4;
      });
      const id = lots.length;
      let kind: LotKind = !frontage || lr.chance(p.parks) ? 'park' : 'building';
      const pin = pins[`lot:${id}`];
      if (pin === 'park' || pin === 'building' || pin === 'plaza') kind = pin;
      const lot: CityLot = { id, poly, kind, frontage };
      if (kind === 'building') {
        const foot = insetPolygon(poly, p.setback);
        if (!foot || area(foot) < 25) lot.kind = 'plaza';
        else {
          const [cx, cz] = centroid(foot);
          const d = Math.min(1, Math.hypot(cx - center[0], cz - center[1]) / (half * 1.1));
          const t = (1 - d) ** (0.4 + p.falloff * 2.5);
          const lo = Math.min(p.heightMin, p.heightMax);
          const hi = Math.max(p.heightMin, p.heightMax);
          const target = lo + (hi - lo) * (p.falloff * t + (1 - p.falloff) * lr.next()) * (0.65 + lr.next() * 0.7);
          const floors = Math.max(1, Math.round(Math.min(hi, Math.max(lo, target)) / p.floorHeight));
          lot.footprint = (signedArea(foot) > 0 ? foot : [...foot].reverse()).map(rp);
          lot.floors = floors;
          lot.height = r2(floors * p.floorHeight);
          lot.color = lr.int(0, palette - 1);
        }
      }
      lots.push(lot);
    }
  }

  // 路燈：路段兩側，離路口一段距離開始
  const lights: [number, number, number][] = [];
  if (p.streetLights) {
    for (const [a, b, w] of edges) {
      const pa = nodes[a];
      const pb = nodes[b];
      const len = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]);
      const ux = (pb[0] - pa[0]) / len;
      const uz = (pb[1] - pa[1]) / len;
      const start = p.mainWidth / 2 + p.sidewalk + 3;
      const count = Math.floor((len - start * 2) / p.lightSpacing);
      if (count < 0) continue;
      const gap = (len - start * 2) / Math.max(1, count);
      const off = w / 2 + p.sidewalk * 0.35;
      for (let k = 0; k <= count; k++) {
        const s = start + k * gap;
        for (const side of [1, -1]) {
          // 兩側錯開半格
          const ss = side > 0 ? s : Math.min(len - start, s + gap / 2);
          if (side < 0 && k === count && count > 0) continue;
          const x = pa[0] + ux * ss - uz * off * side;
          const z = pa[1] + uz * ss + ux * off * side;
          // 燈臂朝向路中間
          lights.push([r2(x), r2(z), r2(Math.atan2(uz * side, -ux * side))]);
        }
      }
    }
  }
  // 公園的樹
  const trees: [number, number, number][] = [];
  const tr = forkRandom(rng, 'trees');
  for (const lot of lots) {
    if (lot.kind !== 'park') continue;
    const count = Math.round((area(lot.poly) / 100) * p.trees);
    const xs = lot.poly.map((q) => q[0]);
    const zs = lot.poly.map((q) => q[1]);
    const inner = insetPolygon(lot.poly, 1.5);
    if (!inner) continue;
    for (let k = 0, tries = 0; k < count && tries < count * 10; tries++) {
      const x = tr.range(Math.min(...xs), Math.max(...xs));
      const z = tr.range(Math.min(...zs), Math.max(...zs));
      if (!inside(inner, x, z)) continue;
      trees.push([r2(x), r2(z), r2(0.8 + tr.next() * 0.7)]);
      k++;
    }
  }
  return {
    size: p.size,
    roads: { format: 'hero-roads', version: 1, nodes, edges },
    blocks: sidewalks,
    lots,
    lights,
    trees,
    center,
  };
}

function cityValidate(l: CityLayout): ProcgenIssue[] {
  const out: ProcgenIssue[] = [];
  // 道路圖連通
  const g = new RoadGraph(l.roads);
  const seen = new Set<number>([0]);
  const stack = [0];
  while (stack.length) {
    const a = stack.pop()!;
    for (const [b] of g.neighbors(a))
      if (!seen.has(b)) {
        seen.add(b);
        stack.push(b);
      }
  }
  if (l.roads.nodes.length && seen.size < l.roads.nodes.length)
    out.push({ level: 'error', message: `道路沒有全部接起來（${l.roads.nodes.length - seen.size} 個路口走不到）` });
  const noFront = l.lots.filter((lot) => !lot.frontage).length;
  if (noFront) out.push({ level: 'warn', message: `${noFront} 個地塊沒有臨路（變成公園）` });
  if (!l.lots.some((lot) => lot.kind === 'building'))
    out.push({ level: 'warn', message: '沒有建築：街區太小或人行道太寬' });
  return out;
}

// ───────── 建造 ─────────

function cityBuild(l: CityLayout, values: ParamValues, style: ParamValues) {
  const p = values as unknown as CityParams;
  const s = style as Record<string, string>;
  const palette = s.buildingColors
    .split(',')
    .map((c) => c.trim())
    .filter((c) => /^#[0-9a-fA-F]{6}$/.test(c))
    .map(rgb);
  if (!palette.length) palette.push(rgb('#cbbba5'));
  const roof = rgb(s.roofColor);
  const windowColor = rgb(s.windowColor);
  const marking = rgb(s.markingColor);
  const half = l.size / 2;
  const chunkOf = (x: number, z: number) => `${Math.floor((x + half) / p.chunk)}_${Math.floor((z + half) / p.chunk)}`;
  /** 每個區塊的網格：種類 → MeshBuilder */
  const chunks = new Map<string, Map<string, MeshBuilder>>();
  const builder = (
    chunk: string,
    kind: string,
    options: { colors?: boolean; uvs?: 'world' | false } = { colors: true },
  ) => {
    let m = chunks.get(chunk);
    if (!m) chunks.set(chunk, (m = new Map()));
    let b = m.get(kind);
    if (!b) m.set(kind, (b = new MeshBuilder(options)));
    return b;
  };
  /** 選了材質檔才輸出貼圖座標（沒選時網格和以前一樣） */
  const worldUvs = (material: string) => (material ? ('world' as const) : false);
  const CURB = 0.15;
  // 人行道
  for (const walk of l.blocks) {
    const [cx, cz] = centroid(walk);
    const b = builder(chunkOf(cx, cz), 'sidewalks', { uvs: worldUvs(s.sidewalkMaterial) });
    b.extrude(walk, 0, CURB);
  }
  // 地塊
  for (const lot of l.lots) {
    const [cx, cz] = centroid(lot.poly);
    const chunk = chunkOf(cx, cz);
    if (lot.kind === 'park' || lot.kind === 'plaza') {
      const b = builder(chunk, 'ground', { colors: true, uvs: worldUvs(s.lotMaterial) });
      b.color = rgb(lot.kind === 'park' ? s.parkColor : s.plazaColor);
      b.polygon(lot.poly, CURB + 0.01);
      continue;
    }
    if (!lot.footprint || !lot.height) continue;
    const b = builder(chunk, 'buildings', { colors: true, uvs: worldUvs(s.buildingMaterial) });
    const base = palette[(lot.color ?? 0) % palette.length];
    const top = CURB + lot.height;
    b.color = base;
    b.extrude(lot.footprint, CURB, top, { top: false });
    b.color = roof;
    b.polygon(lot.footprint, top);
    // 屋頂邊緣（女兒牆）
    const rim = insetPolygon(lot.footprint, 0.4);
    if (rim) {
      b.color = shade(base, 0.85);
      for (let i = 0; i < lot.footprint.length; i++) {
        const a = lot.footprint[i];
        const c = lot.footprint[(i + 1) % lot.footprint.length];
        const ia = rim[i];
        const ic = rim[(i + 1) % rim.length];
        const up = top + 0.6;
        // 外側、頂面、內側
        quadOut(b, a, c, top, up);
        b.quad([a[0], up, a[1]], [ia[0], up, ia[1]], [ic[0], up, ic[1]], [c[0], up, c[1]]);
        quadOut(b, ic, ia, top, up);
      }
    }
    // 窗戶：每層一條深色的帶子（稍微凸出牆面）
    if (p.windows && lot.floors) {
      const w = builder(chunk, 'windows', { colors: true, uvs: worldUvs(s.windowMaterial) });
      w.color = windowColor;
      const poly = signedArea(lot.footprint) > 0 ? lot.footprint : [...lot.footprint].reverse();
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i];
        const c = poly[(i + 1) % poly.length];
        const len = Math.hypot(c[0] - a[0], c[1] - a[1]);
        if (len < 2.5) continue;
        const ux = (c[0] - a[0]) / len;
        const uz = (c[1] - a[1]) / len;
        // 往外的法線 (uz, -ux)
        const ox = uz * 0.04;
        const oz = -ux * 0.04;
        const pa: P2 = [a[0] + ux * 0.8 + ox, a[1] + uz * 0.8 + oz];
        const pc: P2 = [c[0] - ux * 0.8 + ox, c[1] - uz * 0.8 + oz];
        for (let f = 0; f < lot.floors; f++) {
          const y0 = CURB + f * p.floorHeight + p.floorHeight * 0.3;
          const y1 = CURB + (f + 1) * p.floorHeight - p.floorHeight * 0.2;
          quadOut(w, pa, pc, y0, y1);
        }
      }
    }
  }
  // 路燈：柱子＋燈臂＋燈罩
  const lampColor = rgb('#3a3f47');
  for (const [x, z, yaw] of l.lights) {
    const b = builder(chunkOf(x, z), 'details');
    b.color = lampColor;
    b.cone(x, CURB, z, 0.12, 6, 6, 0.09);
    const ax = Math.sin(yaw);
    const az = Math.cos(yaw);
    b.box(x + ax * 0.9, CURB + 6, z + az * 0.9, 0.12, 0.12, 1.8, yaw);
    b.color = rgb('#fff2c2');
    b.box(x + ax * 1.7, CURB + 5.9, z + az * 1.7, 0.5, 0.15, 0.3, yaw);
  }
  // 樹
  const trunk = rgb('#6b4a2e');
  const leaves = ['#2f7d3a', '#3b8f45', '#4a9a4a'].map(rgb);
  for (const [x, z, k] of l.trees) {
    const b = builder(chunkOf(x, z), 'details');
    b.color = trunk;
    b.cone(x, CURB, z, 0.25 * k, 2.2 * k, 6, 0.18 * k);
    b.color = leaves[Math.floor(((x * 7 + z * 13) % 3) + 3) % 3];
    b.cone(x, CURB + 1.6 * k, z, 1.8 * k, 3.6 * k, 7);
  }
  // 標線：主幹道的中線（虛線）、路口的斑馬線
  const { nodes, edges } = l.roads;
  const degree = new Array<number>(nodes.length).fill(0);
  const maxWidth = new Array<number>(nodes.length).fill(0);
  for (const [a, b, w] of edges) {
    degree[a]++;
    degree[b]++;
    maxWidth[a] = Math.max(maxWidth[a], w);
    maxWidth[b] = Math.max(maxWidth[b], w);
  }
  for (const [a, b, w, kind] of edges) {
    const pa = nodes[a];
    const pb = nodes[b];
    const len = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]);
    const ux = (pb[0] - pa[0]) / len;
    const uz = (pb[1] - pa[1]) / len;
    const m = builder(chunkOf((pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2), 'markings');
    m.color = marking;
    const strip = (s0: number, s1: number, l0: number, l1: number) => {
      const P = (s: number, lat: number): [number, number, number] => [
        pa[0] + ux * s - uz * lat,
        0.02,
        pa[1] + uz * s + ux * lat,
      ];
      m.quad(P(s0, l0), P(s0, l1), P(s1, l1), P(s1, l0));
    };
    const fa = maxWidth[a] / 2 + p.sidewalk;
    const fb = maxWidth[b] / 2 + p.sidewalk;
    if (kind === 0) for (let s = fa + 4; s + 3 < len - fb - 4; s += 6) strip(s, s + 3, -0.08, 0.08);
    if (p.crosswalks) {
      const zebra = (s0: number) => {
        for (let lat = -w / 2 + 0.6; lat + 0.5 <= w / 2 - 0.4; lat += 1) strip(s0, s0 + 3, lat, lat + 0.5);
      };
      if (degree[a] >= 3 && len > fa + fb + 8) zebra(fa - 1.5);
      if (degree[b] >= 3 && len > fa + fb + 8) zebra(len - fb - 1.5);
    }
  }

  // 實體
  const meshes: Record<string, ReturnType<MeshBuilder['build']>> = {};
  const entities: SceneFileEntity[] = [];
  const mat = (o: Record<string, unknown>) => ({ standard: o });
  const materials: Record<string, Record<string, unknown>> = {
    sidewalks: styleMaterial(s.sidewalkMaterial, mat({ color: s.sidewalkColor, roughness: 0.95 })),
    ground: styleMaterial(s.lotMaterial, mat({ roughness: 1, vertexColors: true })),
    buildings: styleMaterial(s.buildingMaterial, mat({ roughness: 0.85, vertexColors: true })),
    windows: styleMaterial(s.windowMaterial, mat({ roughness: 0.25, metalness: 0.3, vertexColors: true })),
    details: mat({ roughness: 0.8, vertexColors: true }),
    markings: mat({ roughness: 0.8, vertexColors: true }),
  };
  const NAMES: Record<string, string> = {
    sidewalks: '人行道',
    ground: '公園與廣場',
    buildings: '建築',
    windows: '窗戶',
    details: '路燈與樹',
    markings: '標線',
  };
  // 選了材質檔的大片地面：用貼圖座標是公尺的網格（平面、圓形幾何的貼圖座標是整片 0~1）
  const flat = (key: string, poly: readonly P2[]) => {
    const m = new MeshBuilder({ uvs: 'world' });
    m.polygon(poly, 0);
    meshes[key] = m.build();
    return { mesh: `@${key}` };
  };
  const side = (l.size + p.mainWidth) / 2;
  entities.push({
    id: 'asphalt',
    name: '柏油路面',
    components: {
      Transform: {},
      MeshRenderer: {
        geometry: s.roadMaterial
          ? flat('asphalt', [
              [-side, -side],
              [side, -side],
              [side, side],
              [-side, side],
            ])
          : { plane: [l.size + p.mainWidth, l.size + p.mainWidth], rotation: [-Math.PI / 2, 0, 0] },
        material: styleMaterial(s.roadMaterial, mat({ color: s.roadColor, roughness: 0.92 })),
        receiveShadow: true,
      },
    },
  });
  entities.push({
    id: 'outskirts',
    name: '城外地面',
    components: {
      Transform: { position: [0, -0.03, 0] },
      MeshRenderer: {
        geometry: s.groundMaterial
          ? flat('outskirts', circlePoints(Math.round(l.size * 1.5)))
          : { circle: [Math.round(l.size * 1.5), 64], rotation: [-Math.PI / 2, 0, 0] },
        material: styleMaterial(s.groundMaterial, mat({ color: s.groundColor, roughness: 1 })),
        receiveShadow: true,
      },
    },
  });
  const order = ['sidewalks', 'ground', 'markings', 'buildings', 'windows', 'details'];
  for (const chunk of [...chunks.keys()].sort()) {
    const kinds = chunks.get(chunk)!;
    const group = `chunk-${chunk}`;
    entities.push({ id: group, name: `區塊 ${chunk.replace('_', ', ')}`, components: { Transform: {} } });
    for (const kind of order) {
      const b = kinds.get(kind);
      if (!b?.triangleCount) continue;
      const key = `${kind}-${chunk}`;
      meshes[key] = b.build();
      entities.push({
        id: key,
        name: NAMES[kind],
        parent: group,
        components: {
          Transform: {},
          MeshRenderer: {
            geometry: { mesh: `@${key}` },
            material: materials[kind],
            ...(kind === 'buildings' || kind === 'details' ? { castShadow: true } : {}),
            receiveShadow: true,
          },
        },
      });
    }
  }
  if (p.colliders) {
    entities.push({ id: 'colliders', name: '建築碰撞', components: { Transform: {} } });
    for (const lot of l.lots) {
      if (!lot.footprint || !lot.height) continue;
      const box = orientedBox(lot.footprint);
      entities.push({
        id: `collider-${lot.id}`,
        parent: 'colliders',
        components: {
          Transform: {
            position: [r2(box.x), r2(CURB + lot.height / 2), r2(box.z)],
            rotation: [0, r2((box.yaw * 180) / Math.PI), 0],
          },
          Collider: { halfExtents: [r2(box.hx), r2(lot.height / 2), r2(box.hz)] },
        },
      });
    }
  }
  return { entities, meshes, data: { roads: l.roads } };
}

/** 往外的直立四邊形：從 a 到 b 的牆（外面在 a→b 的左手邊…依多邊形方向；用法線自動判斷） */
function quadOut(b: MeshBuilder, a: P2, c: P2, y0: number, y1: number): void {
  b.quad([c[0], y0, c[1]], [a[0], y0, a[1]], [a[0], y1, a[1]], [c[0], y1, c[1]]);
}

/** 凸多邊形的方向框（沿著最長邊） */
function orientedBox(poly: readonly P2[]): { x: number; z: number; hx: number; hz: number; yaw: number } {
  let best = 0;
  let bestLen = -1;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l > bestLen) {
      bestLen = l;
      best = i;
    }
  }
  const a = poly[best];
  const b = poly[(best + 1) % poly.length];
  const ux = (b[0] - a[0]) / bestLen;
  const uz = (b[1] - a[1]) / bestLen;
  // 本地 x 軸 = (ux, uz)、本地 z 軸 = (−uz, ux)
  let u0 = Infinity;
  let u1 = -Infinity;
  let v0 = Infinity;
  let v1 = -Infinity;
  for (const q of poly) {
    const u = q[0] * ux + q[1] * uz;
    const v = -q[0] * uz + q[1] * ux;
    u0 = Math.min(u0, u);
    u1 = Math.max(u1, u);
    v0 = Math.min(v0, v);
    v1 = Math.max(v1, v);
  }
  const mu = (u0 + u1) / 2;
  const mv = (v0 + v1) / 2;
  return { x: mu * ux - mv * uz, z: mu * uz + mv * ux, hx: (u1 - u0) / 2, hz: (v1 - v0) / 2, yaw: Math.atan2(-uz, ux) };
}

// ───────── 道路圖（執行時找路） ─────────

/**
 * 城市的道路圖：找兩點之間沿著道路的路線（給 AI 開車、行人走；搭配 PathFollower）
 * @example
 * const roads = await loadRoadGraph('procgen/downtown/roads.json');
 * const route = roads.route(0, 0, 120, -80); // [[x, z], …]
 */
export class RoadGraph {
  /** 路口 [x, z] */
  readonly nodes: readonly [number, number][];
  /** 路段 [a, b, 寬度, 種類] */
  readonly edges: readonly [number, number, number, number][];
  private readonly adj: [number, number][][];

  /**
   * @param data 道路圖（roads.json 的內容）
   */
  constructor(data: RoadGraphData) {
    if (data?.format !== 'hero-roads') throw new Error('不是道路圖（format 要是 "hero-roads"）');
    this.nodes = data.nodes;
    this.edges = data.edges;
    this.adj = data.nodes.map(() => []);
    for (const [a, b] of data.edges) {
      const len = Math.hypot(data.nodes[a][0] - data.nodes[b][0], data.nodes[a][1] - data.nodes[b][1]);
      this.adj[a].push([b, len]);
      this.adj[b].push([a, len]);
    }
  }

  /**
   * 某個路口的鄰居 [路口, 距離]
   * @param node 路口編號
   */
  neighbors(node: number): readonly [number, number][] {
    return this.adj[node] ?? [];
  }

  /**
   * 離某個位置最近的路口
   * @param x 位置 x
   * @param z 位置 z
   */
  nearestNode(x: number, z: number): number {
    let best = -1;
    let bestD = Infinity;
    this.nodes.forEach(([nx, nz], i) => {
      const d = (nx - x) ** 2 + (nz - z) ** 2;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  }

  /**
   * 兩點之間沿著道路的路線（最近的路口之間的最短路，Dijkstra）；走不到時 null
   * @param fromX 起點 x
   * @param fromZ 起點 z
   * @param toX 終點 x
   * @param toZ 終點 z
   * @returns 路線上的點 [x, z]（包含起點與終點）
   */
  route(fromX: number, fromZ: number, toX: number, toZ: number): [number, number][] | null {
    const a = this.nearestNode(fromX, fromZ);
    const b = this.nearestNode(toX, toZ);
    if (a < 0 || b < 0) return null;
    const dist = new Array<number>(this.nodes.length).fill(Infinity);
    const prev = new Array<number>(this.nodes.length).fill(-1);
    const done = new Uint8Array(this.nodes.length);
    dist[a] = 0;
    for (;;) {
      let u = -1;
      for (let i = 0; i < dist.length; i++) if (!done[i] && dist[i] < Infinity && (u < 0 || dist[i] < dist[u])) u = i;
      if (u < 0) break;
      if (u === b) break;
      done[u] = 1;
      for (const [v, len] of this.adj[u])
        if (dist[u] + len < dist[v]) {
          dist[v] = dist[u] + len;
          prev[v] = u;
        }
    }
    if (dist[b] === Infinity) return null;
    const path: [number, number][] = [];
    for (let k = b; k >= 0; k = prev[k]) path.unshift([this.nodes[k][0], this.nodes[k][1]]);
    return [[fromX, fromZ], ...path, [toX, toZ]];
  }
}

/**
 * 下載道路圖（烘焙時寫的 roads.json）
 * @param url 網址，例如 'procgen/downtown/roads.json'
 */
export async function loadRoadGraph(url: string): Promise<RoadGraph> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`下載道路圖 ${url} 失敗（${r.status}）`);
  return new RoadGraph((await r.json()) as RoadGraphData);
}

// ───────── 2D 預覽 ─────────

function cityDraw(ctx: CanvasRenderingContext2D, l: CityLayout, o: Draw2DOptions): void {
  const half = l.size / 2;
  ctx.fillStyle = '#3b3e44';
  ctx.fillRect(-half - 6, -half - 6, l.size + 12, l.size + 12);
  const path = (poly: readonly P2[]) => {
    ctx.beginPath();
    poly.forEach(([x, z], i) => (i ? ctx.lineTo(x, z) : ctx.moveTo(x, z)));
    ctx.closePath();
  };
  ctx.fillStyle = '#9c968d';
  for (const b of l.blocks) {
    path(b);
    ctx.fill();
  }
  let maxH = 1;
  for (const lot of l.lots) maxH = Math.max(maxH, lot.height ?? 0);
  for (const lot of l.lots) {
    const id = `lot:${lot.id}`;
    path(lot.poly);
    ctx.fillStyle = lot.kind === 'park' ? '#5d8c46' : lot.kind === 'plaza' ? '#c2b8a6' : '#b7b1a8';
    ctx.fill();
    if (lot.footprint) {
      path(lot.footprint);
      const t = (lot.height ?? 0) / maxH;
      ctx.fillStyle = `hsl(${Math.round(210 - t * 190)}, 45%, ${Math.round(70 - t * 30)}%)`;
      ctx.fill();
    }
    if (o.hover === id || o.selected === id) {
      path(lot.poly);
      ctx.strokeStyle = o.selected === id ? '#ff7a3d' : '#ffd24a';
      ctx.lineWidth = o.pixel * 3;
      ctx.stroke();
    }
  }
  ctx.fillStyle = '#2f6b2f';
  for (const [x, z, k] of l.trees) {
    ctx.beginPath();
    ctx.arc(x, z, 1.8 * k, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = '#ffe08a';
  for (const [x, z] of l.lights) ctx.fillRect(x - o.pixel * 1.5, z - o.pixel * 1.5, o.pixel * 3, o.pixel * 3);
  // 道路圖
  ctx.strokeStyle = 'rgba(255,255,255,0.35)';
  ctx.lineWidth = o.pixel;
  for (const [a, b] of l.roads.edges) {
    ctx.beginPath();
    ctx.moveTo(...l.roads.nodes[a]);
    ctx.lineTo(...l.roads.nodes[b]);
    ctx.stroke();
  }
  // 市中心
  ctx.strokeStyle = '#ff7a3d';
  ctx.lineWidth = o.pixel * 2;
  ctx.beginPath();
  ctx.arc(l.center[0], l.center[1], o.pixel * 8, 0, Math.PI * 2);
  ctx.stroke();
}

/** 城市街道生成器 */
export const cityGenerator: GeneratorDef<CityLayout> = {
  id: 'city',
  version: 1,
  label: '城市街道',
  description: '道路網、街區、地塊、建築（越靠近市中心越高）、公園、路燈、斑馬線；道路圖給 AI 找路',
  params: CITY_PARAMS,
  style: CITY_STYLE,
  layout: cityLayout,
  validate: cityValidate,
  build: cityBuild,
  bounds: (l) => [-l.size / 2 - 10, -l.size / 2 - 10, l.size / 2 + 10, l.size / 2 + 10],
  draw2d: cityDraw,
  stats(l) {
    const buildings = l.lots.filter((x) => x.kind === 'building');
    return {
      路口: l.roads.nodes.length,
      路段: l.roads.edges.length,
      地塊: l.lots.length,
      建築: buildings.length,
      公園: l.lots.filter((x) => x.kind === 'park').length,
      最高: `${Math.max(0, ...buildings.map((b) => b.height ?? 0)).toFixed(0)} 公尺`,
      路燈: l.lights.length,
    };
  },
  pick(l, x, z) {
    for (const lot of l.lots)
      if (inside(lot.poly, x, z)) {
        const kind =
          lot.kind === 'building'
            ? `建築 ${lot.floors} 層（${lot.height} 公尺）`
            : lot.kind === 'park'
              ? '公園'
              : '廣場';
        return {
          id: `lot:${lot.id}`,
          text: `地塊 ${lot.id}：${kind}，${Math.round(area(lot.poly))} 平方公尺${lot.frontage ? '' : '（沒有臨路）'}`,
          pins: ['building', 'park', 'plaza'],
        };
      }
    return null;
  },
};
