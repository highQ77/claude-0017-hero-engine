/**
 * 材質編輯器的檔案管理：專案 public/materials 裡的材質檔（*.material.json）、圖片、模型、縮圖。
 * 透過開發伺服器的 API（tools/material-files-plugin.ts）讀寫磁碟。
 */
import { type MaterialFile, parseMaterialFile, stringifyMaterialFile } from '../../render/materialFile';
import { request, requestText } from '../shared/http';

/** 清單裡的一個檔案 */
export interface FileInfo {
  /** 檔名，例如 brick.material.json、metal/gold.material.json */
  name: string;
  size: number;
  mtime: number;
}

/** 圖片 */
export interface TextureInfo {
  /** 相對於 public 的路徑 */
  path: string;
  size: number;
  width: number;
  height: number;
}

const API = '/__material';
const fileUrl = (name: string) => `${API}/files/${name.split('/').map(encodeURIComponent).join('/')}`;

/** 使用者輸入的名稱 → 檔名（brick → brick.material.json、metal/gold → metal/gold.material.json）；不合法時回傳 null */
export function fileNameOf(input: string): string | null {
  const base = input
    .trim()
    .replace(/^\.?\/?(materials\/)?/, '')
    .replace(/(\.material)?\.json$/, '');
  return /^(?:[A-Za-z0-9_-]+\/)?[A-Za-z0-9_-]+$/.test(base) ? `${base}.material.json` : null;
}

/** 檔名 → 遊戲裡的路徑（brick.material.json → materials/brick.material.json） */
export const materialUrlOf = (name: string) => `materials/${name}`;
/** 檔名 → 短名稱（brick.material.json → brick） */
export const shortNameOf = (name: string) => name.replace(/\.material\.json$/, '');

/** 列出材質檔 */
export const listMaterialFiles = () => request<FileInfo[]>(`${API}/files`);

/** 讀取材質檔 */
export async function readMaterialFile(name: string): Promise<MaterialFile> {
  return parseMaterialFile(await requestText(fileUrl(name)));
}

/** 儲存材質檔 */
export async function writeMaterialFile(name: string, file: MaterialFile): Promise<void> {
  await requestText(fileUrl(name), {
    method: 'PUT',
    body: stringifyMaterialFile(file),
    headers: { 'Content-Type': 'application/json' },
  });
}

/** 刪除材質檔 */
export async function deleteMaterialFile(name: string): Promise<void> {
  await requestText(fileUrl(name), { method: 'DELETE' });
}

/**
 * 改名（場景檔裡引用舊路徑的地方一起改）；dryRun 時只列出會改到的場景
 * @returns 改到（或會改到）的場景檔
 */
export async function renameMaterialFile(from: string, to: string, dryRun = false): Promise<string[]> {
  const r = await request<{ scenes: string[] }>(`${API}/rename`, {
    method: 'POST',
    body: JSON.stringify({ from, to, dryRun }),
    headers: { 'Content-Type': 'application/json' },
  });
  return r.scenes;
}

/** 哪些場景用到哪些材質檔：{ 'materials/brick.material.json': ['scenes/main.xml'] } */
export const materialUsage = () => request<Record<string, string[]>>(`${API}/usage`);

/** public 裡可以當貼圖的圖片 */
export const listTextures = () => request<TextureInfo[]>(`${API}/textures`);

/** public 裡的模型 */
export const listModels = () => request<{ path: string; size: number }[]>(`${API}/models`);

const base64 = (bytes: Uint8Array) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

/**
 * 匯入圖片到 public/textures/
 * @returns 遊戲裡的路徑（textures/檔名）
 */
export async function importTexture(name: string, bytes: Uint8Array, overwrite = false): Promise<string> {
  const r = await request<{ path: string }>(`${API}/textures/${name.split('/').map(encodeURIComponent).join('/')}`, {
    method: 'PUT',
    body: JSON.stringify({ data: base64(bytes), overwrite }),
    headers: { 'Content-Type': 'application/json' },
  });
  return r.path;
}

/** 縮圖的網址（加上時間避免快取） */
export const thumbUrl = (name: string, version = 0) =>
  `${API}/thumbs/${name.split('/').map(encodeURIComponent).join('/')}.png?v=${version}`;

/** 存縮圖（PNG 的 data URL） */
export async function writeThumb(name: string, dataUrl: string): Promise<void> {
  await request(`${API}/thumbs/${name.split('/').map(encodeURIComponent).join('/')}.png`, {
    method: 'PUT',
    body: JSON.stringify({ data: dataUrl.replace(/^data:image\/png;base64,/, '') }),
    headers: { 'Content-Type': 'application/json' },
  });
}

/** 專案的全景圖（後製編輯器的 API） */
export const listPanoramas = () => request<{ path: string; size: number }[]>('/__postfx/panoramas');
/** 專案的後製預設檔（有光線的是外觀預設檔） */
export const listLooks = () => request<FileInfo[]>('/__postfx/files');
