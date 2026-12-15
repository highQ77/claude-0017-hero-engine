/**
 * 大地圖（切成區塊）只載入一部分來編輯：
 * - tileSlots：區塊清單排成 n × n 的格子（第 i 欄、第 j 列）
 * - tileFingerprint：一塊的內容的指紋（存檔時只寫回和載入時不一樣的區塊）
 * - stitchTiles：視窗邊上的區塊改了之後，相鄰（沒載入的）區塊共用的那一排格點跟著改，兩邊的 edges 也重算，接縫接得上
 * - remapTile：只載入一部分時增減了貼圖層、植被種類：沒載入的區塊照編號換成新的排列
 */
import { ChannelMap } from '../../terrain/brushes';
import type { TerrainFoliageDef, TerrainLayerDef } from '../../terrain/terrainFile';
import type { TerrainData } from '../../terrain/terrainData';
import type { TerrainTiles } from '../../terrain/tiles';

/** 一塊區塊在格子裡的位置 */
export interface TileSlot {
  /** 第幾欄（x 方向） */
  i: number;
  /** 第幾列（z 方向） */
  j: number;
  /** 檔名（island_0_0.terrain.json） */
  file: string;
  /** 中心（世界座標） */
  x: number;
  z: number;
}

/**
 * 區塊清單排成 n × n 的格子
 * @param manifest 區塊清單（<名稱>.tiles.json）
 */
export function tileSlots(manifest: TerrainTiles): { n: number; slots: TileSlot[] } {
  const xs = [...new Set(manifest.tiles.map((t) => t.x))].sort((a, b) => a - b);
  const zs = [...new Set(manifest.tiles.map((t) => t.z))].sort((a, b) => a - b);
  const n = xs.length;
  if (zs.length !== n || manifest.tiles.length !== n * n)
    throw new Error(`區塊要排成完整的 N×N（現在是 ${xs.length}×${zs.length}，${manifest.tiles.length} 塊）`);
  return {
    n,
    slots: manifest.tiles.map((t) => ({
      i: xs.indexOf(t.x),
      j: zs.indexOf(t.z),
      file: t.file.replace(/^.*\//, ''),
      x: t.x,
      z: t.z,
    })),
  };
}

/** FNV-1a（32 位元）接著算下去 */
function fnv(h: number, bytes: Uint8Array): number {
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619);
  return h >>> 0;
}

/**
 * 一塊區塊的指紋：高度、貼圖混合、植被、洞與設定（不含存檔用的高度範圍、河的水面高度）
 * @param d 區塊的資料
 */
export function tileFingerprint(d: TerrainData): string {
  let h = 2166136261;
  const bytes = (a: ArrayBufferView | null | undefined) =>
    a ? new Uint8Array(a.buffer, a.byteOffset, a.byteLength) : new Uint8Array(0);
  h = fnv(h, bytes(d.heights.data));
  for (const m of [d.splat, d.splat2, d.foliage, d.foliage2, d.holes]) h = fnv(h, bytes(m?.data));
  const file = { ...d.file, height: undefined, paths: d.file.paths?.map((p) => ({ ...p, surface: undefined })) };
  h = fnv(h, new TextEncoder().encode(JSON.stringify(file)));
  return `${h.toString(16)}:${d.heights.cols}x${d.heights.rows}`;
}

/** 四捨五入到 0.001（和切成區塊時存的 edges 一樣） */
const round = (v: number) => Math.round(v * 1000) / 1000;

/**
 * 相鄰的兩塊接起來：src 共用的那一排格點（高度、貼圖、植被、洞）抄到 dst，兩邊邊外面一格的高度（edges）重算
 * @param src 改過的那一塊
 * @param dst 相鄰的那一塊
 * @param side dst 在 src 的哪一邊
 * @returns dst 有沒有改
 */
export function stitchTiles(src: TerrainData, dst: TerrainData, side: 'left' | 'right' | 'top' | 'bottom'): boolean {
  const a = src.heights;
  const b = dst.heights;
  if (a.cols !== b.cols || a.rows !== b.rows) throw new Error('相鄰的區塊大小不一樣');
  const cols = a.cols;
  const rows = a.rows;
  const horizontal = side === 'left' || side === 'right';
  const len = horizontal ? rows : cols;
  // 共用的那一排：src 的哪一行（列）＝ dst 的哪一行（列）；dst 邊外面一格＝src 往裡一格，反過來也一樣
  const srcLine = side === 'right' ? cols - 1 : side === 'bottom' ? rows - 1 : 0;
  const dstLine = side === 'right' || side === 'bottom' ? 0 : horizontal ? cols - 1 : rows - 1;
  const srcIn = side === 'right' ? cols - 2 : side === 'bottom' ? rows - 2 : 1;
  const dstIn = side === 'right' || side === 'bottom' ? 1 : horizontal ? cols - 2 : rows - 2;
  const idx = (line: number, k: number) => (horizontal ? k * cols + line : line * cols + k);
  let changed = false;
  for (let k = 0; k < len; k++) {
    const v = a.data[idx(srcLine, k)];
    if (b.data[idx(dstLine, k)] !== v) {
      b.data[idx(dstLine, k)] = v;
      changed = true;
    }
  }
  const copyMap = (ma: ChannelMap | null | undefined, mb: ChannelMap | null | undefined) => {
    if (!ma || !mb || ma.width !== cols || mb.width !== cols) return;
    for (let k = 0; k < len; k++)
      for (let c = 0; c < 4; c++) {
        const v = ma.data[idx(srcLine, k) * 4 + c];
        if (mb.data[idx(dstLine, k) * 4 + c] !== v) {
          mb.data[idx(dstLine, k) * 4 + c] = v;
          changed = true;
        }
      }
  };
  copyMap(src.splat, dst.splat);
  copyMap(src.splat2, dst.splat2);
  copyMap(src.foliage, dst.foliage);
  copyMap(src.foliage2, dst.foliage2);
  copyMap(src.holes, dst.holes);
  // 邊外面一格的高度
  const outside = (d: TerrainData, line: number) =>
    Array.from({ length: len }, (_, k) => round(d.heights.data[idx(line, k)]));
  const opposite = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' } as const;
  src.file.edges = { ...src.file.edges, [side]: outside(dst, dstIn) };
  const want = outside(src, srcIn);
  const had = dst.file.edges?.[opposite[side]];
  if (!had || had.length !== want.length || had.some((v, k) => v !== want[k])) {
    dst.file.edges = { ...dst.file.edges, [opposite[side]]: want };
    changed = true;
  }
  return changed;
}

/** 區塊的貼圖層、植被種類的排列：每一層（每一種）的編號（新增的有新的編號，刪掉的不見） */
export interface TileLayout {
  /** 每一層貼圖的編號 */
  layers: number[];
  /** 每一種植被的編號 */
  foliage: number[];
}

/** 兩個排列一不一樣 */
export function sameLayout(a: TileLayout, b: TileLayout): boolean {
  return a.layers.join() === b.layers.join() && a.foliage.join() === b.foliage.join();
}

/**
 * 區塊換成新的排列（貼圖層、植被種類增減了）：
 * 貼圖混合照編號搬到新的位置，刪掉的層的權重給第一層；植被密度照編號搬，刪掉的不要；
 * 地形檔案的 layers、foliage 換成新的設定（一棵一棵擺放的植被跟著它的種類）
 * @param d 區塊（直接改）
 * @param from 區塊現在的排列
 * @param to 新的排列
 * @param layers 新的貼圖層設定
 * @param foliage 新的植被設定（placed 不用；用區塊自己的）
 */
export function remapTile(
  d: TerrainData,
  from: TileLayout,
  to: TileLayout,
  layers: readonly TerrainLayerDef[],
  foliage: readonly TerrainFoliageDef[],
): void {
  const [sx, sz] = d.file.size;
  // 貼圖混合（最多 8 層，兩張）
  const w = d.splat.width;
  const h = d.splat.height;
  const oldW = [d.splat, d.splat2 ?? null];
  const splat = new ChannelMap(w, h, sx, sz);
  const splat2 = to.layers.length > 4 ? new ChannelMap(w, h, sx, sz) : null;
  const src = (maps: (ChannelMap | null)[], k: number, p: number) => maps[k >> 2]?.data[p * 4 + (k & 3)] ?? 0;
  const put = (a: ChannelMap, b: ChannelMap | null, k: number, p: number, v: number) => {
    const m = k < 4 ? a : b;
    if (m) m.data[p * 4 + (k & 3)] = Math.min(255, v);
  };
  const where = to.layers.map((id) => from.layers.indexOf(id));
  const gone = from.layers.map((id, k) => (to.layers.includes(id) ? -1 : k)).filter((k) => k >= 0);
  for (let p = 0; p < w * h; p++) {
    let lost = 0;
    for (const k of gone) lost += src(oldW, k, p);
    where.forEach((k, j) => put(splat, splat2, j, p, (k >= 0 ? src(oldW, k, p) : 0) + (j === 0 ? lost : 0)));
  }
  d.splat = splat;
  d.splat2 = splat2;
  // 植被密度
  const oldF = [d.foliage ?? null, d.foliage2 ?? null];
  const fw = d.foliage?.width ?? w;
  const fh = d.foliage?.height ?? h;
  const fWhere = to.foliage.map((id) => from.foliage.indexOf(id));
  const any = d.foliage && fWhere.some((k) => k >= 0);
  if (any) {
    const f1 = new ChannelMap(fw, fh, sx, sz);
    const f2 = to.foliage.length > 4 ? new ChannelMap(fw, fh, sx, sz) : null;
    for (let p = 0; p < fw * fh; p++) fWhere.forEach((k, j) => put(f1, f2, j, p, k >= 0 ? src(oldF, k, p) : 0));
    d.foliage = f1;
    d.foliage2 = f2;
  } else {
    d.foliage = null;
    d.foliage2 = null;
  }
  // 設定：換成新的；一棵一棵擺放的跟著種類
  const placed = d.file.foliage.map((f) => f.placed);
  d.file.layers = structuredClone(layers) as TerrainLayerDef[];
  d.file.foliage = foliage.map((def, j) => {
    const out = { ...structuredClone(def) } as TerrainFoliageDef;
    delete out.placed;
    const k = fWhere[j];
    const pl = k >= 0 ? placed[k] : undefined;
    if (pl?.length) out.placed = pl;
    return out;
  });
}
