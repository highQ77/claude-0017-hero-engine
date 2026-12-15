/**
 * 區塊清單（<名稱>.tiles.json）的格式：很大的地圖切成一塊一塊的地形（見 tiles.ts）。
 * 這個檔案只有純資料的讀寫（開發伺服器也用得到）。
 */

/** 清單的一塊 */
export interface TerrainTileDef {
  /** 地形檔案（和清單在同一個資料夾，例如 world_0_0.terrain.json） */
  file: string;
  /** 區塊中心的 x（公尺，相對於串流實體） */
  x: number;
  /** 區塊中心的 z（公尺） */
  z: number;
}

/** 區塊清單（<名稱>.tiles.json） */
export interface TerrainTiles {
  /** 固定是 'hero-terrain-tiles' */
  format: 'hero-terrain-tiles';
  /** 格式版本 */
  version: 1;
  /** 每一塊的大小（公尺） */
  tileSize: [number, number];
  /** 每一塊 */
  tiles: TerrainTileDef[];
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * 讀區塊清單（JSON 文字或已經解析的物件）；格式不對時丟出錯誤
 * @param input 內容
 */
export function parseTerrainTiles(input: unknown): TerrainTiles {
  const raw = typeof input === 'string' ? (JSON.parse(input) as unknown) : input;
  if (!raw || typeof raw !== 'object') throw new Error('區塊清單要是物件');
  const d = raw as Record<string, unknown>;
  if (d.format !== 'hero-terrain-tiles') throw new Error('format 要是 "hero-terrain-tiles"');
  if (d.version !== 1) throw new Error(`不支援的版本 ${String(d.version)}`);
  const ts = d.tileSize;
  if (!Array.isArray(ts) || ts.length !== 2 || !ts.every((v) => isNum(v) && v > 0))
    throw new Error('tileSize 要是 [x, z]（公尺）');
  if (!Array.isArray(d.tiles)) throw new Error('tiles 要是陣列');
  const tiles = d.tiles.map((t, i) => {
    const o = t as Record<string, unknown>;
    if (typeof o.file !== 'string' || !/^[A-Za-z0-9_-]+\.terrain\.json$/.test(o.file))
      throw new Error(`第 ${i + 1} 塊的 file 要是 名稱.terrain.json`);
    if (!isNum(o.x) || !isNum(o.z)) throw new Error(`第 ${i + 1} 塊的 x、z 要是數字`);
    return { file: o.file, x: o.x, z: o.z };
  });
  return { format: 'hero-terrain-tiles', version: 1, tileSize: [ts[0] as number, ts[1] as number], tiles };
}

/**
 * 區塊清單 → JSON 文字
 * @param t 清單
 */
export function stringifyTerrainTiles(t: TerrainTiles): string {
  return `${JSON.stringify(t, null, 2)}\n`;
}
