/**
 * 後製編輯器的檔案管理：專案 public/postfx 裡的預設檔（*.postfx.json）與 LUT（public/postfx/luts）。
 * 透過開發伺服器的 API（tools/postfx-files-plugin.ts）讀寫磁碟。
 */
import { type PostFxPresetFile, parsePostFxFile, stringifyPostFxFile } from '../../postfx/postfxFile';
import { request, requestText } from '../shared/http';

/** 清單裡的一個檔案 */
export interface FileInfo {
  /** 檔名，例如 night.postfx.json */
  name: string;
  size: number;
  mtime: number;
}

const API = '/__postfx';
const fileUrl = (name: string) => `${API}/files/${encodeURIComponent(name)}`;

/** 使用者輸入的名稱 → 檔名（night → night.postfx.json）；不合法時回傳 null */
export function fileNameOf(input: string): string | null {
  const base = input.trim().replace(/(\.postfx)?\.json$/, '');
  return /^[A-Za-z0-9_-]+$/.test(base) ? `${base}.postfx.json` : null;
}

/** 檔名 → 遊戲裡的路徑（night.postfx.json → postfx/night.postfx.json） */
export const presetUrlOf = (name: string) => `postfx/${name}`;
/** 檔名 → 短名稱（night.postfx.json → night） */
export const shortNameOf = (name: string) => name.replace(/\.postfx\.json$/, '');

/** 列出預設檔 */
export const listPresetFiles = () => request<FileInfo[]>(`${API}/files`);

/** 讀取預設檔 */
export async function readPresetFile(name: string): Promise<PostFxPresetFile> {
  return parsePostFxFile(await requestText(fileUrl(name)));
}

/** 儲存預設檔 */
export async function writePresetFile(name: string, file: PostFxPresetFile): Promise<void> {
  await requestText(fileUrl(name), {
    method: 'PUT',
    body: stringifyPostFxFile(file),
    headers: { 'Content-Type': 'application/json' },
  });
}

/** 刪除預設檔 */
export async function deletePresetFile(name: string): Promise<void> {
  await requestText(fileUrl(name), { method: 'DELETE' });
}

/**
 * 改名（場景檔裡引用舊路徑的地方一起改）；dryRun 時只列出會改到的場景
 * @returns 改到（或會改到）的場景檔
 */
export async function renamePresetFile(from: string, to: string, dryRun = false): Promise<string[]> {
  const r = await request<{ scenes: string[] }>(`${API}/rename`, {
    method: 'POST',
    body: JSON.stringify({ from, to, dryRun }),
    headers: { 'Content-Type': 'application/json' },
  });
  return r.scenes;
}

/** 哪些場景用到哪些預設檔：{ 'postfx/night.postfx.json': ['scenes/main.xml'] } */
export const presetUsage = () => request<Record<string, string[]>>(`${API}/usage`);

/** public/postfx/luts 裡的 LUT */
export const listLuts = () => request<FileInfo[]>(`${API}/luts`);

/** 儲存 LUT 檔（.lut.png 或 .cube，同名時覆蓋） */
export async function writeLut(name: string, bytes: Uint8Array): Promise<void> {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  await request(`${API}/luts/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: JSON.stringify({ data: btoa(binary) }),
    headers: { 'Content-Type': 'application/json' },
  });
}

/** 刪除 LUT 檔 */
export async function deleteLut(name: string): Promise<void> {
  await request(`${API}/luts/${encodeURIComponent(name)}`, { method: 'DELETE' });
}

/** 專案裡的全螢幕效果節點圖 */
export const listEffectGraphs = () => request<{ path: string; name: string }[]>(`${API}/effects`);

/** 專案的場景檔（預覽用） */
export const listScenes = () => request<{ path: string }[]>(`${API}/scenes`);
