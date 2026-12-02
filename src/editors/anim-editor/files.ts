/**
 * 動畫編輯器的檔案管理：專案 public/anims 裡的動畫狀態機檔案（*.animsm.json），以及預覽用的模型清單。
 * 透過開發伺服器的 API（tools/animsm-files-plugin.ts、tools/scene-files-plugin.ts）讀寫磁碟。
 */
import { type AnimSMFile, parseAnimSMFile, stringifyAnimSMFile } from '../../animation/smFile';
import { request, requestText } from '../shared/http';

/** 清單裡的一個檔案 */
export interface AnimSMFileInfo {
  /** 檔名，例如 soldier.animsm.json */
  name: string;
  size: number;
  mtime: number;
}

const API = '/__anims/files';
const fileUrl = (name: string) => `${API}/${encodeURIComponent(name)}`;

/** 使用者輸入的名稱 → 檔名（soldier → soldier.animsm.json）；不合法時回傳 null */
export function fileNameOf(input: string): string | null {
  const base = input.trim().replace(/(\.animsm)?\.json$/, '');
  return /^[A-Za-z0-9_-]+$/.test(base) ? `${base}.animsm.json` : null;
}

/** 檔名 → 名稱（soldier.animsm.json → soldier） */
export const smNameOf = (file: string) => file.replace(/\.animsm\.json$/, '');

/** 列出動畫狀態機檔案 */
export const listAnimSMFiles = () => request<AnimSMFileInfo[]>(API);

/** 讀取動畫狀態機檔案（還沒做完、有錯誤的檔案也可以打開） */
export async function readAnimSMFile(name: string): Promise<AnimSMFile> {
  return parseAnimSMFile(await requestText(fileUrl(name)), { check: false });
}

/** 儲存動畫狀態機檔案 */
export async function writeAnimSMFile(name: string, file: AnimSMFile): Promise<void> {
  await requestText(fileUrl(name), {
    method: 'PUT',
    body: stringifyAnimSMFile(file),
    headers: { 'Content-Type': 'application/json' },
  });
}

/** 刪除動畫狀態機檔案 */
export async function deleteAnimSMFile(name: string): Promise<void> {
  await requestText(fileUrl(name), { method: 'DELETE' });
}

/** 專案 public 裡的模型（.glb、.gltf），路徑相對 public，例如 models/Soldier.glb */
export async function listModels(): Promise<string[]> {
  const assets = await request<{ path: string }[]>('/__scenes/assets');
  return assets
    .map((a) => a.path)
    .filter((p) => /\.(glb|gltf)$/i.test(p))
    .sort();
}
