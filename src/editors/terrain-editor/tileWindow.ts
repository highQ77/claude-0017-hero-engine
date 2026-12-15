/**
 * 大地圖（切成區塊）只載入一部分來編輯：
 * - tileSlots：區塊清單排成 n × n 的格子（第 i 欄、第 j 列）
 * - tileFingerprint：一塊的內容的指紋（存檔時只寫回和載入時不一樣的區塊）
 * - stitchTiles：視窗邊上的區塊改了之後，相鄰（沒載入的）區塊共用的那一排格點跟著改，兩邊的 edges 也重算，接縫接得上
 */
import type { ChannelMap } from '../../terrain/brushes';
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
