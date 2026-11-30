/**
 * 粒子編輯器的檔案管理：專案 public/particles 裡的粒子特效檔（*.particle.json）。
 * 透過開發伺服器的 API（tools/particle-files-plugin.ts）讀寫磁碟。
 */
import { type ParticleEffect, parseParticleEffect, stringifyParticleEffect } from '../../particles';
import { request, requestText } from '../shared/http';

/** 清單裡的一個檔案 */
export interface ParticleFileInfo {
  /** 檔名，例如 fire.particle.json */
  name: string;
  size: number;
  mtime: number;
}

const API = '/__particles/files';
const fileUrl = (name: string) => `${API}/${encodeURIComponent(name)}`;

/** 使用者輸入的名稱 → 檔名（fire → fire.particle.json）；不合法時回傳 null */
export function fileNameOf(input: string): string | null {
  const base = input.trim().replace(/(\.particle)?\.json$/, '');
  return /^[A-Za-z0-9_-]+$/.test(base) ? `${base}.particle.json` : null;
}

/** 檔名 → 特效名稱（fire.particle.json → fire） */
export const effectNameOf = (file: string) => file.replace(/\.particle\.json$/, '');

/** 列出特效檔 */
export const listParticleFiles = () => request<ParticleFileInfo[]>(API);

/** 讀取特效檔 */
export async function readParticleFile(name: string): Promise<ParticleEffect> {
  return parseParticleEffect(await requestText(fileUrl(name)));
}

/** 儲存特效檔 */
export async function writeParticleFile(name: string, effect: ParticleEffect): Promise<void> {
  await requestText(fileUrl(name), {
    method: 'PUT',
    body: stringifyParticleEffect(effect),
    headers: { 'Content-Type': 'application/json' },
  });
}

/** public 裡的一張圖片 */
export interface ImageInfo {
  /** 相對 public 的路徑，例如 textures/particles/smoke.png（也是遊戲裡的網址） */
  path: string;
  size: number;
  mtime: number;
}

/** 列出 public 裡的圖片（.png .jpg .webp） */
export const listImages = () => request<ImageInfo[]>('/__particles/images');

/**
 * 匯入圖片到 public/textures/particles/（同名時失敗，不覆蓋）
 * @returns 圖片的路徑（相對 public）
 */
export async function importImage(name: string, file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const r = await request<{ path: string }>(`/__particles/images/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: JSON.stringify({ data: btoa(binary) }),
    headers: { 'Content-Type': 'application/json' },
  });
  return r.path;
}

/** 刪除特效檔 */
export async function deleteParticleFile(name: string): Promise<void> {
  await requestText(fileUrl(name), { method: 'DELETE' });
}
