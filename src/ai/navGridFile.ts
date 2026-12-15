/**
 * 導航網格的檔案（<名稱>.nav.json）：地形編輯器「量測」的「烘焙導航網格」存的，遊戲裡 NPC 找路直接用，不用每次開始時重算。
 *
 * ```json
 * { "format": "hero-navgrid", "version": 1, "min": [-128, -128], "max": [128, 128], "cellSize": 1,
 *   "walkable": [120, 3, 250, ...], "cost": "base64…" }
 * ```
 * - min、max、cellSize、y、walkable 和場景檔的 navGrid 設定一樣（見 sceneSettings.ts；walkable 是可走、擋住交替的格數）
 * - cost：每格的成本（陡坡走起來比較貴），一格一個位元組，值 ÷ 16 是成本（1～15.9）；省略時都是 1
 */
import type { NavGrid } from './NavGrid';
import { type NavGridFile, navGridFromFile, navGridToFile } from './sceneSettings';

/** 檔案的 format 欄位 */
export const NAV_GRID_FORMAT = 'hero-navgrid';

/** <名稱>.nav.json 的內容 */
export interface NavGridFileData extends NavGridFile {
  /** 固定是 "hero-navgrid" */
  format: typeof NAV_GRID_FORMAT;
  /** 檔案版本（目前是 1） */
  version: number;
  /** 每格的成本（base64，一格一個位元組，值 ÷ 16）；省略時都是 1 */
  cost?: string;
}

/** 讀檔時的設定 */
export interface NavGridLoadOptions {
  /** 整張網格移動多少（地形的實體不在原點時：地形的位置） */
  offset?: { x: number; z: number };
  /** 地面高度（例如地形的高度）：路徑點的 y 用這個 */
  ground?: (x: number, z: number) => number;
}

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * 導航網格 → .nav.json 的文字
 * @param grid 導航網格
 */
export function stringifyNavGridFile(grid: NavGrid): string {
  const out: NavGridFileData = { format: NAV_GRID_FORMAT, version: 1, ...navGridToFile(grid) };
  if (grid.cost.some((c) => c !== 1)) {
    const bytes = new Uint8Array(grid.cost.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.max(16, Math.min(255, Math.round(grid.cost[i] * 16)));
    out.cost = toBase64(bytes);
  }
  return JSON.stringify(out);
}

/**
 * .nav.json 的文字（或已經 JSON.parse 的物件）→ 導航網格（格式錯誤時拋出錯誤）
 * @param input 檔案內容
 * @param options 位移、地面高度
 */
export function parseNavGridFile(input: string | unknown, options: NavGridLoadOptions = {}): NavGrid {
  const v = (typeof input === 'string' ? JSON.parse(input) : input) as Partial<NavGridFileData> | null;
  if (!v || typeof v !== 'object' || v.format !== NAV_GRID_FORMAT)
    throw new Error(`不是導航網格（format 要是 "${NAV_GRID_FORMAT}"）`);
  if (v.version !== 1) throw new Error(`不支援的版本 ${String(v.version)}`);
  const o = options.offset ?? { x: 0, z: 0 };
  const moved =
    o.x || o.z
      ? {
          ...v,
          min: [(v.min?.[0] ?? 0) + o.x, (v.min?.[1] ?? 0) + o.z],
          max: [(v.max?.[0] ?? 0) + o.x, (v.max?.[1] ?? 0) + o.z],
        }
      : v;
  const grid = navGridFromFile(moved);
  if (v.cost !== undefined) {
    if (typeof v.cost !== 'string') throw new Error('cost 要是 base64');
    const bytes = fromBase64(v.cost);
    if (bytes.length !== grid.cost.length)
      throw new Error(`cost 的格數（${bytes.length}）和網格（${grid.cost.length}）不一樣`);
    for (let i = 0; i < bytes.length; i++) grid.cost[i] = bytes[i] / 16;
  }
  if (options.ground) grid.ground = options.ground;
  return grid;
}

/**
 * 讀導航網格的檔案
 * @param url 網址（例如 terrain/island.nav.json）
 * @param options 位移、地面高度
 */
export async function loadNavGrid(url: string, options: NavGridLoadOptions = {}): Promise<NavGrid> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`讀取 ${url} 失敗（${res.status}）`);
  return parseNavGridFile(await res.text(), options);
}
