/**
 * 選取範圍：複製一塊地形（高度、貼圖混合、植被密度），旋轉、鏡像之後貼到別的地方，或存成印章。
 * 物件、一棵一棵擺放的植被、路與河（整條在範圍裡的）也可以一起搬（copyItems、pasteItems）。
 * 都在地形座標（公尺）裡算：高度圖、貼圖、植被的解析度不一樣也可以。
 */
import type { BrushStamp, ChannelMap } from '../../terrain/brushes';
import type { Heightmap } from '../../terrain/heightmap';
import type { TerrainFile, TerrainDecalDef, TerrainPathDef, TerrainPropDef } from '../../terrain/terrainFile';

/** 地形座標的長方形（x0 < x1、z0 < z1） */
export interface WorldRect {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
}

/** 複製下來的一個通道 */
interface ClipGrid<T extends Float32Array | Uint8Array> {
  cols: number;
  rows: number;
  /** 每個格點幾個值（高度 1、貼圖與植被 4） */
  comps: number;
  data: T;
}

/** 複製下來的一塊 */
export interface RegionClip {
  /** 大小（公尺） */
  sizeX: number;
  sizeZ: number;
  heights: ClipGrid<Float32Array> | null;
  splat: ClipGrid<Uint8Array> | null;
  splat2: ClipGrid<Uint8Array> | null;
  foliage: ClipGrid<Uint8Array> | null;
  foliage2: ClipGrid<Uint8Array> | null;
  /** 四周的平均高度（相對高度貼上時對齊用） */
  edge: number;
}

/** 貼上時的轉向：轉幾個 90°（逆時針，從上往下看），左右、前後鏡像（轉之前） */
export interface ClipTransform {
  turns: number;
  flipX: boolean;
  flipZ: boolean;
}

/** 要複製、貼上哪些 */
export interface ClipParts {
  heights: boolean;
  splat: boolean;
  foliage: boolean;
  /** 物件、一棵一棵擺放的植被、路與河（舊的設定沒有：當成要） */
  objects?: boolean;
}

/** 地形資料（選取範圍用到的部分） */
export interface ClipTerrain {
  heights: Heightmap;
  splat: ChannelMap;
  splat2?: ChannelMap | null;
  foliage?: ChannelMap | null;
  foliage2?: ChannelMap | null;
}

/** 格點的範圍（含兩端） */
export interface ClipCells {
  c0: number;
  r0: number;
  c1: number;
  r1: number;
}

/** 貼上改到的範圍（每個通道；給畫面更新） */
export interface PasteResult {
  heights: ClipCells | null;
  splat: ClipCells | null;
  foliage: ClipCells | null;
}

/**
 * 長方形：兩個角的點排好順序，裁到地形裡面
 * @param a 一個角
 * @param b 對角
 * @param sizeX 地形的大小
 * @param sizeZ 地形的大小
 */
export function rectFrom(
  a: { x: number; z: number },
  b: { x: number; z: number },
  sizeX: number,
  sizeZ: number,
): WorldRect {
  const cx = (v: number) => Math.max(-sizeX / 2, Math.min(sizeX / 2, v));
  const cz = (v: number) => Math.max(-sizeZ / 2, Math.min(sizeZ / 2, v));
  return {
    x0: cx(Math.min(a.x, b.x)),
    z0: cz(Math.min(a.z, b.z)),
    x1: cx(Math.max(a.x, b.x)),
    z1: cz(Math.max(a.z, b.z)),
  };
}

/** 格點：第 i 個在 x 的位置（高度圖與通道圖共用的換算） */
interface Grid {
  cols: number;
  rows: number;
  x(c: number): number;
  z(r: number): number;
  c(x: number): number;
  r(z: number): number;
}

function gridOfHeights(h: Heightmap): Grid {
  return {
    cols: h.cols,
    rows: h.rows,
    x: (c) => h.xOf(c),
    z: (r) => h.zOf(r),
    c: (x) => h.colOf(x),
    r: (z) => h.rowOf(z),
  };
}

function gridOfMap(m: ChannelMap): Grid {
  return {
    cols: m.width,
    rows: m.height,
    x: (c) => m.xOf(c),
    z: (r) => m.zOf(r),
    c: (x) => m.pxOf(x),
    r: (z) => m.pyOf(z),
  };
}

/** 長方形裡面的格點 */
function cellsIn(g: Grid, rect: WorldRect): ClipCells | null {
  const c0 = Math.max(0, Math.ceil(g.c(rect.x0) - 1e-6));
  const c1 = Math.min(g.cols - 1, Math.floor(g.c(rect.x1) + 1e-6));
  const r0 = Math.max(0, Math.ceil(g.r(rect.z0) - 1e-6));
  const r1 = Math.min(g.rows - 1, Math.floor(g.r(rect.z1) + 1e-6));
  return c1 >= c0 && r1 >= r0 ? { c0, r0, c1, r1 } : null;
}

/** 複製一個通道：長方形裡面的格點，重新取樣成跟範圍對齊的格子（兩端剛好在長方形的邊上） */
function copyGrid<T extends Float32Array | Uint8Array>(
  g: Grid,
  src: T,
  comps: number,
  rect: WorldRect,
  make: (n: number) => T,
): ClipGrid<T> | null {
  const cells = cellsIn(g, rect);
  if (!cells) return null;
  // 每公尺的格數和原本一樣
  const spanX = g.x(1) - g.x(0);
  const spanZ = g.z(1) - g.z(0);
  const cols = Math.max(2, Math.round((rect.x1 - rect.x0) / spanX) + 1);
  const rows = Math.max(2, Math.round((rect.z1 - rect.z0) / spanZ) + 1);
  const data = make(cols * rows * comps);
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const x = rect.x0 + ((rect.x1 - rect.x0) * c) / (cols - 1);
      const z = rect.z0 + ((rect.z1 - rect.z0) * r) / (rows - 1);
      for (let k = 0; k < comps; k++) data[(r * cols + c) * comps + k] = sampleGrid(g, src, comps, k, g.c(x), g.r(z));
    }
  return { cols, rows, comps, data };
}

/** 雙線性取樣（格點座標） */
function sampleGrid(g: Grid, src: ArrayLike<number>, comps: number, k: number, fc: number, fr: number): number {
  const c = Math.max(0, Math.min(g.cols - 1, fc));
  const r = Math.max(0, Math.min(g.rows - 1, fr));
  const c0 = Math.min(g.cols - 2, Math.floor(c));
  const r0 = Math.min(g.rows - 2, Math.floor(r));
  const tx = c - c0;
  const tz = r - r0;
  const at = (cc: number, rr: number) => src[(rr * g.cols + cc) * comps + k];
  const top = at(c0, r0) * (1 - tx) + at(c0 + 1, r0) * tx;
  const bottom = at(c0, r0 + 1) * (1 - tx) + at(c0 + 1, r0 + 1) * tx;
  return top * (1 - tz) + bottom * tz;
}

/** 複製下來的格子取樣（0～1 的位置） */
function sampleClip(g: ClipGrid<Float32Array | Uint8Array>, u: number, v: number, k: number): number {
  const grid: Grid = {
    cols: g.cols,
    rows: g.rows,
    x: (c) => c,
    z: (r) => r,
    c: (x) => x,
    r: (z) => z,
  };
  return sampleGrid(grid, g.data, g.comps, k, u * (g.cols - 1), v * (g.rows - 1));
}

/**
 * 複製一塊
 * @param d 地形資料
 * @param rect 範圍（地形座標）
 * @param parts 要哪些
 */
export function copyRegion(d: ClipTerrain, rect: WorldRect, parts: ClipParts): RegionClip | null {
  if (rect.x1 - rect.x0 < 0.01 || rect.z1 - rect.z0 < 0.01) return null;
  const hg = gridOfHeights(d.heights);
  const heights = parts.heights ? copyGrid(hg, d.heights.data, 1, rect, (n) => new Float32Array(n)) : null;
  const map = (m: ChannelMap | null | undefined, want: boolean) =>
    m && want ? copyGrid(gridOfMap(m), m.data, 4, rect, (n) => new Uint8Array(n)) : null;
  // 四周的平均高度
  let edge = 0;
  let n = 0;
  const steps = 32;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = rect.x0 + (rect.x1 - rect.x0) * t;
    const z = rect.z0 + (rect.z1 - rect.z0) * t;
    edge +=
      d.heights.sample(x, rect.z0) +
      d.heights.sample(x, rect.z1) +
      d.heights.sample(rect.x0, z) +
      d.heights.sample(rect.x1, z);
    n += 4;
  }
  return {
    sizeX: rect.x1 - rect.x0,
    sizeZ: rect.z1 - rect.z0,
    heights,
    splat: map(d.splat, parts.splat),
    splat2: map(d.splat2, parts.splat),
    foliage: map(d.foliage, parts.foliage),
    foliage2: map(d.foliage2, parts.foliage),
    edge: edge / n,
  };
}

/**
 * 轉向之後的大小（轉 90° 時寬、深對調）
 * @param clip 複製下來的
 * @param t 轉向
 */
export function clipSize(clip: RegionClip, t: ClipTransform): [number, number] {
  return t.turns % 2 ? [clip.sizeZ, clip.sizeX] : [clip.sizeX, clip.sizeZ];
}

/**
 * 貼上的範圍（中心在 cx、cz）
 * @param clip 複製下來的
 * @param t 轉向
 * @param cx 中心
 * @param cz 中心
 */
export function pasteRect(clip: RegionClip, t: ClipTransform, cx: number, cz: number): WorldRect {
  const [sx, sz] = clipSize(clip, t);
  return { x0: cx - sx / 2, z0: cz - sz / 2, x1: cx + sx / 2, z1: cz + sz / 2 };
}

/**
 * 貼上的範圍裡的一點（0～1）對應到複製下來的哪一點（0～1）
 * @param u 貼上範圍裡的位置（x 方向）
 * @param v 貼上範圍裡的位置（z 方向）
 * @param t 轉向
 */
export function sourceUv(u: number, v: number, t: ClipTransform): [number, number] {
  // 先倒著轉回去，再倒著鏡像
  let a = u;
  let b = v;
  const turns = ((t.turns % 4) + 4) % 4;
  for (let i = 0; i < turns; i++) {
    // 逆時針轉 90°（從上往下看，x 往右、z 往前）：(u, v) ← (v, 1 − u) 的反向
    const na = 1 - b;
    const nb = a;
    a = na;
    b = nb;
  }
  if (t.flipX) a = 1 - a;
  if (t.flipZ) b = 1 - b;
  return [a, b];
}

/** 邊緣淡出：0（邊上）～1（裡面） */
function featherAt(u: number, v: number, feather: number): number {
  if (feather <= 0) return 1;
  const d = Math.min(u, 1 - u, v, 1 - v);
  const t = Math.max(0, Math.min(1, d / feather));
  return t * t * (3 - 2 * t);
}

/**
 * 貼上：中心放在 cx、cz
 * @param d 地形資料（直接改）
 * @param clip 複製下來的
 * @param t 轉向
 * @param cx 中心
 * @param cz 中心
 * @param opts relative：高度跟著新位置四周的高度（不是原本的高度）；feather：邊緣淡出佔寬度的比例（0～0.5）
 */
export function pasteRegion(
  d: ClipTerrain,
  clip: RegionClip,
  t: ClipTransform,
  cx: number,
  cz: number,
  opts: { relative?: boolean; feather?: number } = {},
): PasteResult {
  const rect = pasteRect(clip, t, cx, cz);
  const feather = Math.max(0, Math.min(0.5, opts.feather ?? 0.15));
  const result: PasteResult = { heights: null, splat: null, foliage: null };
  const uvOf = (x: number, z: number): [number, number] => [
    (x - rect.x0) / (rect.x1 - rect.x0),
    (z - rect.z0) / (rect.z1 - rect.z0),
  ];

  if (clip.heights) {
    const h = d.heights;
    const g = gridOfHeights(h);
    const cells = cellsIn(g, rect);
    if (cells) {
      // 相對高度：複製下來的四周對齊新位置的四周
      let offset = 0;
      if (opts.relative !== false) {
        let edge = 0;
        let n = 0;
        for (let i = 0; i <= 32; i++) {
          const k = i / 32;
          const x = rect.x0 + (rect.x1 - rect.x0) * k;
          const z = rect.z0 + (rect.z1 - rect.z0) * k;
          edge += h.sample(x, rect.z0) + h.sample(x, rect.z1) + h.sample(rect.x0, z) + h.sample(rect.x1, z);
          n += 4;
        }
        offset = edge / n - clip.edge;
      }
      for (let r = cells.r0; r <= cells.r1; r++)
        for (let c = cells.c0; c <= cells.c1; c++) {
          const [u, v] = uvOf(g.x(c), g.z(r));
          const w = featherAt(u, v, feather);
          if (w <= 0) continue;
          const [su, sv] = sourceUv(u, v, t);
          const i = r * h.cols + c;
          h.data[i] += (sampleClip(clip.heights, su, sv, 0) + offset - h.data[i]) * w;
        }
      result.heights = cells;
    }
  }

  // 通道圖：依淡出混合；貼圖混合混完重新正規化
  const pasteMap = (m: ChannelMap | null | undefined, src: ClipGrid<Uint8Array> | null): ClipCells | null => {
    if (!m || !src) return null;
    const g = gridOfMap(m);
    const cells = cellsIn(g, rect);
    if (!cells) return null;
    for (let r = cells.r0; r <= cells.r1; r++)
      for (let c = cells.c0; c <= cells.c1; c++) {
        const [u, v] = uvOf(g.x(c), g.z(r));
        const w = featherAt(u, v, feather);
        if (w <= 0) continue;
        const [su, sv] = sourceUv(u, v, t);
        const p = (r * m.width + c) * 4;
        for (let k = 0; k < 4; k++)
          m.data[p + k] = Math.round(m.data[p + k] + (sampleClip(src, su, sv, k) - m.data[p + k]) * w);
      }
    return cells;
  };
  const s1 = pasteMap(d.splat, clip.splat);
  const s2 = pasteMap(d.splat2, clip.splat2);
  if (s1 || s2) {
    result.splat = s1 ?? s2;
    normalizeSplatArea(d.splat, d.splat2 ?? null, (s1 ?? s2)!);
  }
  const f1 = pasteMap(d.foliage, clip.foliage);
  const f2 = pasteMap(d.foliage2, clip.foliage2);
  result.foliage = f1 ?? f2;
  return result;
}

/** 貼圖混合：範圍裡每一點 8 層加起來 255 */
function normalizeSplatArea(a: ChannelMap, b: ChannelMap | null, cells: ClipCells): void {
  for (let r = cells.r0; r <= cells.r1; r++)
    for (let c = cells.c0; c <= cells.c1; c++) {
      const p = (r * a.width + c) * 4;
      let total = 0;
      for (let k = 0; k < 4; k++) total += a.data[p + k] + (b ? b.data[p + k] : 0);
      if (total === 255) continue;
      if (total === 0) {
        a.data[p] = 255;
        continue;
      }
      const w: number[] = [];
      for (let k = 0; k < 4; k++) w.push(a.data[p + k], b ? b.data[p + k] : 0);
      let sum = 0;
      let big = 0;
      for (let k = 0; k < 8; k++) {
        w[k] = Math.round((w[k] / total) * 255);
        sum += w[k];
        if (w[k] > w[big]) big = k;
      }
      w[big] += 255 - sum;
      for (let k = 0; k < 4; k++) {
        a.data[p + k] = w[k * 2];
        if (b) b.data[p + k] = w[k * 2 + 1];
      }
    }
}

/**
 * 複製下來的高度存成印章（正方形，0～1：最低是 0、最高是 1；長方形放在中間，旁邊是 0）
 * @param clip 複製下來的（要有高度）
 * @param t 轉向
 * @param size 印章的解析度
 */
export function clipToStamp(clip: RegionClip, t: ClipTransform, size = 128): BrushStamp | null {
  const h = clip.heights;
  if (!h) return null;
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const v of h.data) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  const range = hi - lo || 1;
  const [sx, sz] = clipSize(clip, t);
  const side = Math.max(sx, sz);
  const data = new Float32Array(size * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      // 印章的格子：中間是長方形
      const wx = ((x + 0.5) / size - 0.5) * side;
      const wz = ((y + 0.5) / size - 0.5) * side;
      const u = wx / sx + 0.5;
      const v = wz / sz + 0.5;
      if (u < 0 || u > 1 || v < 0 || v > 1) continue;
      const [su, sv] = sourceUv(u, v, t);
      data[y * size + x] = (sampleClip(h, su, sv, 0) - lo) / range;
    }
  return { size, data };
}

/**
 * 搬走之後原本的地方：高度變成四周的平均（邊緣淡出），植被清掉；貼圖不動
 * @param d 地形資料（直接改）
 * @param rect 範圍
 * @param parts 搬了哪些
 * @param feather 邊緣淡出佔寬度的比例
 */
export function clearRegion(d: ClipTerrain, rect: WorldRect, parts: ClipParts, feather = 0.15): PasteResult {
  const flat = copyRegion(d, rect, { heights: parts.heights, splat: false, foliage: parts.foliage });
  if (!flat) return { heights: null, splat: null, foliage: null };
  if (flat.heights) flat.heights.data.fill(flat.edge);
  for (const g of [flat.foliage, flat.foliage2]) g?.data.fill(0);
  return pasteRegion(
    d,
    flat,
    { turns: 0, flipX: false, flipZ: false },
    (rect.x0 + rect.x1) / 2,
    (rect.z0 + rect.z1) / 2,
    {
      relative: false,
      feather,
    },
  );
}

/** 範圍裡的物件、擺放的植被、路與河、貼花（位置是相對範圍中心的） */
export interface ClipItems {
  /** 物件 */
  props: TerrainPropDef[];
  /** 貼花（舊的剪貼簿沒有） */
  decals?: TerrainDecalDef[];
  /** [第幾種植被, [x, z, 轉向, 大小]] */
  placed: [number, [number, number, number, number]][];
  /** 整條在範圍裡的路與河 */
  paths: TerrainPathDef[];
}

const inRect = (r: WorldRect, x: number, z: number) => x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1;

/**
 * 複製範圍裡的物件、擺放的植被、路與河（整條的控制點都在範圍裡的）
 * @param file 地形檔案
 * @param rect 範圍
 */
export function copyItems(file: TerrainFile, rect: WorldRect): ClipItems {
  const cx = (rect.x0 + rect.x1) / 2;
  const cz = (rect.z0 + rect.z1) / 2;
  return {
    props: (file.props ?? [])
      .filter((p) => inRect(rect, p.x, p.z))
      .map((p) => ({ ...structuredClone(p), x: p.x - cx, z: p.z - cz })),
    decals: (file.decals ?? [])
      .filter((d) => inRect(rect, d.x, d.z))
      .map((d) => ({ ...structuredClone(d), x: d.x - cx, z: d.z - cz })),
    placed: file.foliage.flatMap((f, k) =>
      (f.placed ?? [])
        .filter(([x, z]) => inRect(rect, x, z))
        .map(([x, z, a, sc]) => [k, [x - cx, z - cz, a, sc]] as [number, [number, number, number, number]]),
    ),
    paths: (file.paths ?? [])
      .filter((p) => p.points.length && p.points.every(([x, z]) => inRect(rect, x, z)))
      .map((p) => {
        const out = structuredClone(p);
        out.points = p.points.map(([x, z]) => [x - cx, z - cz] as [number, number]);
        delete out.surface;
        delete out.clip;
        return out;
      }),
  };
}

/**
 * 刪掉範圍裡的物件、擺放的植被、路與河（搬移時原本的地方；和 copyItems 同樣的條件）
 * @param file 地形檔案（直接改）
 * @param rect 範圍
 */
export function removeItems(file: TerrainFile, rect: WorldRect): void {
  if (file.props) {
    file.props = file.props.filter((p) => !inRect(rect, p.x, p.z));
    if (!file.props.length) delete file.props;
  }
  if (file.decals) {
    file.decals = file.decals.filter((d) => !inRect(rect, d.x, d.z));
    if (!file.decals.length) delete file.decals;
  }
  for (const f of file.foliage) {
    if (!f.placed) continue;
    f.placed = f.placed.filter(([x, z]) => !inRect(rect, x, z));
    if (!f.placed.length) delete f.placed;
  }
  if (file.paths) {
    file.paths = file.paths.filter((p) => !(p.points.length && p.points.every(([x, z]) => inRect(rect, x, z))));
    if (!file.paths.length) delete file.paths;
  }
}

/**
 * 相對中心的位置照轉向換過去（和 sourceUv 相反：先鏡像、再轉）；回傳新的位置與轉向要加的角度（度）
 * @param x 相對中心的位置
 * @param z 相對中心的位置
 * @param t 轉向
 */
export function transformPoint(
  x: number,
  z: number,
  t: ClipTransform,
): { x: number; z: number; mirror: boolean; turn: number } {
  let a = t.flipX ? -x : x;
  let b = t.flipZ ? -z : z;
  const turns = ((t.turns % 4) + 4) % 4;
  for (let i = 0; i < turns; i++) {
    // 逆時針轉 90°（從上往下看）：(x, z) → (z, −x)
    const na = b;
    const nb = -a;
    a = na;
    b = nb;
  }
  return { x: a, z: b, mirror: t.flipX !== t.flipZ, turn: turns * 90 };
}

/** 角度（度）照轉向換：鏡像時反過來，再加上轉的角度 */
function transformAngle(deg: number, t: ClipTransform): number {
  let a = deg;
  if (t.flipX) a = -a;
  if (t.flipZ) a = 180 - a;
  a += (((t.turns % 4) + 4) % 4) * 90;
  return Math.round((((a % 360) + 360) % 360) * 100) / 100;
}

/**
 * 貼上物件、擺放的植被、路與河：中心放在 cx、cz（超出地形的不要）。路與河的名稱重複時加上編號
 * @param file 地形檔案（直接改）
 * @param items 複製下來的
 * @param t 轉向
 * @param cx 中心
 * @param cz 中心
 * @returns 貼上了幾個
 */
export function pasteItems(file: TerrainFile, items: ClipItems, t: ClipTransform, cx: number, cz: number): number {
  const hx = file.size[0] / 2;
  const hz = file.size[1] / 2;
  const inside = (x: number, z: number) => Math.abs(x) <= hx && Math.abs(z) <= hz;
  const r2 = (v: number) => Math.round(v * 100) / 100;
  let n = 0;
  for (const p of items.props) {
    const q = transformPoint(p.x, p.z, t);
    if (!inside(cx + q.x, cz + q.z)) continue;
    const out: TerrainPropDef = { ...structuredClone(p), x: r2(cx + q.x), z: r2(cz + q.z) };
    const rot = transformAngle(p.rot ?? 0, t);
    if (rot) out.rot = rot;
    else delete out.rot;
    file.props = [...(file.props ?? []), out];
    n++;
  }
  for (const d of items.decals ?? []) {
    const q = transformPoint(d.x, d.z, t);
    if (!inside(cx + q.x, cz + q.z)) continue;
    const out: TerrainDecalDef = { ...structuredClone(d), x: r2(cx + q.x), z: r2(cz + q.z) };
    const rot = transformAngle(d.rot ?? 0, t);
    if (rot) out.rot = rot;
    else delete out.rot;
    file.decals = [...(file.decals ?? []), out];
    n++;
  }
  for (const [k, [x, z, a, sc]] of items.placed) {
    const f = file.foliage[k];
    const q = transformPoint(x, z, t);
    if (!f || !inside(cx + q.x, cz + q.z)) continue;
    f.placed = [...(f.placed ?? []), [r2(cx + q.x), r2(cz + q.z), transformAngle(a, t), sc]];
    n++;
  }
  const names = new Set((file.paths ?? []).map((p) => p.name));
  for (const p of items.paths) {
    const pts = p.points.map(([x, z]) => {
      const q = transformPoint(x, z, t);
      return [r2(cx + q.x), r2(cz + q.z)] as [number, number];
    });
    if (!pts.every(([x, z]) => inside(x, z))) continue;
    let name = p.name;
    for (let i = 2; names.has(name); i++) name = `${p.name} ${i}`;
    names.add(name);
    file.paths = [...(file.paths ?? []), { ...structuredClone(p), name, points: pts }];
    n++;
  }
  return n;
}
