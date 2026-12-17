/**
 * 程序生成工具的地形：載入生成設定指定的地形（terrain 參數），給生成器地面的高度；
 * 烘焙時依生成器的整平要求，另外寫一份讓路後的地形（原本的地形檔案不改）。
 *
 *   讓路後的地形 = 原本的設定（高度範圍放大到裝得下）＋整平後的高度圖＋清掉路上植被的密度圖＋原本的貼圖混合、洞；
 *   一棵一棵擺的植被、道具在路上的拿掉。
 */
import {
  type BakedFile,
  type GroundEdit,
  type ProcgenGround,
  applyGroundEdit,
  clearGroundEdit,
  groundEditDistance,
  groundFromHeights,
} from '../../procgen';
import { type TerrainData, channelMapToPng, heightmapToPng, loadTerrain, stringifyTerrainFile } from '../../terrain';
import { fitHeightRange } from '../../terrain/terrainData';
import { normalizeTerrainUrl, terrainImageUrl } from '../../terrain/terrainFile';

/** 載入好的地形 */
export interface LoadedGround {
  /** 地形檔案（public 裡的路徑） */
  src: string;
  /** 地形資料 */
  data: TerrainData;
  /** 給生成器的地面高度 */
  ground: ProcgenGround;
}

const cache = new Map<string, Promise<LoadedGround>>();

/**
 * 載入地形（同一個檔案只載入一次；檔案改了用 forgetGround 清掉）
 * @param src 地形檔案，例如 'terrain/hills.terrain.json'
 */
export function loadGround(src: string): Promise<LoadedGround> {
  const key = normalizeTerrainUrl(src);
  let p = cache.get(key);
  if (!p) {
    p = loadTerrain(`/${key}`, undefined, { worker: false }).then((data) => ({
      src: key,
      data,
      ground: groundFromHeights(data.heights, key),
    }));
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  return p;
}

/**
 * 地形檔案或它的圖改了：下次重新載入
 * @param path 改了的檔案（public 裡的路徑；.terrain.json 或旁邊的 .png）
 * @returns 有沒有清掉快取裡的地形
 */
export function forgetGround(path: string): boolean {
  const key = normalizeTerrainUrl(path).replace(
    /\.(height|splat|splat2|foliage|foliage2|holes)\.png$/,
    '.terrain.json',
  );
  return cache.delete(key);
}

/**
 * 讓路後的地形資料（複本；原本的不變）
 * @param data 原本的地形資料
 * @param edit 生成器的整平要求
 */
export function groundedTerrain(data: TerrainData, edit: GroundEdit): TerrainData {
  const heights = data.heights.clone();
  applyGroundEdit(heights, edit);
  const foliage = data.foliage?.clone() ?? null;
  const foliage2 = data.foliage2?.clone() ?? null;
  if (foliage) clearGroundEdit(foliage, edit);
  if (foliage2) clearGroundEdit(foliage2, edit);
  const [ox, , oz] = edit.offset;
  const onRoad = (x: number, z: number) => groundEditDistance(edit, x + ox, z + oz) < edit.clear;
  const file = structuredClone(data.file);
  file.height = fitHeightRange(heights, file.height);
  for (const f of file.foliage) if (f.placed) f.placed = f.placed.filter(([x, z]) => !onRoad(x, z));
  if (file.props) file.props = file.props.filter((p) => !onRoad(p.x, p.z));
  return { ...data, file, heights, foliage, foliage2 };
}

/**
 * 讓路後的地形要寫的檔案（設定檔＋旁邊的圖）
 * @param data 原本的地形資料
 * @param edit 生成器的整平要求
 * @param out 讓路後的地形檔案的路徑（例如 'procgen/hills/terrain.terrain.json'）
 */
export async function groundFiles(data: TerrainData, edit: GroundEdit, out: string): Promise<BakedFile[]> {
  const t = groundedTerrain(data, edit);
  const files: BakedFile[] = [
    { path: out, data: stringifyTerrainFile(t.file) },
    { path: terrainImageUrl(out, 'height'), data: await heightmapToPng(t.heights, t.file.height) },
  ];
  // 和 loadTerrain 一樣：只有一層貼圖時不需要貼圖混合，沒有植被種類時不需要植被密度
  if (t.file.layers.length > 1)
    files.push({ path: terrainImageUrl(out, 'splat'), data: await channelMapToPng(t.splat) });
  if (t.file.layers.length > 4 && t.splat2)
    files.push({ path: terrainImageUrl(out, 'splat2'), data: await channelMapToPng(t.splat2) });
  if (t.file.foliage.length > 0 && t.foliage)
    files.push({ path: terrainImageUrl(out, 'foliage'), data: await channelMapToPng(t.foliage) });
  if (t.file.foliage.length > 4 && t.foliage2)
    files.push({ path: terrainImageUrl(out, 'foliage2'), data: await channelMapToPng(t.foliage2) });
  if (t.file.holes && t.holes)
    files.push({ path: terrainImageUrl(out, 'holes'), data: await channelMapToPng(t.holes) });
  return files;
}
