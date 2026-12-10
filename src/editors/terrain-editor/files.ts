/**
 * 地形編輯器的檔案管理：專案 public/terrain 裡的地形（<名稱>.terrain.json ＋ 旁邊的 PNG）與貼圖清單。
 * 存檔透過開發伺服器的 API（tools/terrain-files-plugin.ts）；讀取用一般的網址（和遊戲一樣用 loadTerrain）。
 */
import { channelMapToPng, heightmapToPng, type TerrainData } from '../../terrain';
import { loadTerrain } from '../../terrain/terrainData';
import type { TerrainFile } from '../../terrain/terrainFile';
import { request, requestText } from '../shared/http';

/** 清單裡的一個檔案 */
export interface TerrainFileInfo {
  /** 檔名，例如 island.terrain.json */
  name: string;
  size: number;
  mtime: number;
}

const API = '/__terrain/files';

/** 使用者輸入的名稱 → 檔名（island → island.terrain.json）；不合法時回傳 null */
export function fileNameOf(input: string): string | null {
  const base = input.trim().replace(/(\.terrain)?\.json$/, '');
  return /^[A-Za-z0-9_-]+$/.test(base) ? `${base}.terrain.json` : null;
}

/** 檔名 → 名稱（island.terrain.json → island） */
export const terrainNameOf = (file: string) => file.replace(/\.terrain\.json$/, '');

/** 列出地形檔案 */
export const listTerrainFiles = () => request<TerrainFileInfo[]>(API);

/** 讀取地形（和遊戲一樣：JSON 與旁邊的 PNG） */
export function readTerrain(name: string): Promise<TerrainData> {
  const t = Date.now();
  return loadTerrain(`terrain/${name}`, (u) => fetch(`/${u}?t=${t}`, { cache: 'no-store' }));
}

/** Uint8Array → base64 */
function base64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * 儲存地形：JSON 與高度圖、貼圖混合（超過一層時）、植被密度（有植被種類時）一次存
 * @param name 檔名（island.terrain.json）
 * @param file 設定（height 是存檔用的高度範圍）
 * @param data 高度、貼圖混合、植被
 */
export async function writeTerrain(name: string, file: TerrainFile, data: TerrainData): Promise<void> {
  const body: Record<string, unknown> = { file, height: base64(await heightmapToPng(data.heights, file.height)) };
  if (file.layers.length > 1) body.splat = base64(await channelMapToPng(data.splat));
  if (file.layers.length > 4 && data.splat2) body.splat2 = base64(await channelMapToPng(data.splat2));
  if (file.foliage.length > 0 && data.foliage) body.foliage = base64(await channelMapToPng(data.foliage));
  if (file.foliage.length > 4 && data.foliage2) body.foliage2 = base64(await channelMapToPng(data.foliage2));
  await requestText(`${API}/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
}

/** 刪除地形（連同旁邊的圖） */
export async function deleteTerrain(name: string): Promise<void> {
  await requestText(`${API}/${encodeURIComponent(name)}`, { method: 'DELETE' });
}

/** 專案 public 裡的模型（.glb、.gltf），路徑相對 public（植被用） */
export async function listModels(): Promise<string[]> {
  const assets = await request<{ path: string }[]>('/__scenes/assets');
  return assets
    .map((a) => a.path)
    .filter((p) => /\.(glb|gltf)$/i.test(p))
    .sort();
}

/** 專案 public 裡的貼圖（.png、.jpg、.webp），路徑相對 public；地形自己的 PNG 不列 */
export async function listTextures(): Promise<string[]> {
  const assets = await request<{ path: string }[]>('/__scenes/assets');
  return assets
    .map((a) => a.path)
    .filter((p) => /\.(png|jpe?g|webp)$/i.test(p) && !/\.(height|splat|splat2|foliage|foliage2)\.png$/i.test(p))
    .sort();
}
