/** 物理編輯器的檔案管理：透過開發伺服器的 API（tools/physics-files-plugin.ts）讀寫磁碟 */
import type { PhysicsSettings } from '../../physics/physicsSettings';
import { type RagdollFile, parseRagdollFile, stringifyRagdollFile } from '../../ragdoll/ragdollFile';
import { request, requestText } from '../shared/http';
import type { Rename } from './model';

const API = '/__physics';
const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** 名稱 → 用到的檔案；code：程式裡寫到的（不會自動改） */
export interface Usage {
  layers: Record<string, string[]>;
  materials: Record<string, string[]>;
  code: Record<string, string[]>;
}

/** 讀取物理設定；沒有檔案時 file 是 null */
export const readSettings = () => request<{ file: PhysicsSettings | null; error?: string }>(`${API}/settings`);

/** 儲存物理設定；renames：這次改過的名稱（場景檔裡用到的地方一起改）。回傳改到的檔案 */
export const writeSettings = (file: PhysicsSettings, renames: readonly Rename[]) =>
  request<{ updated: string[] }>(`${API}/settings`, {
    method: 'PUT',
    body: JSON.stringify({ file, renames }),
    headers: JSON_HEADERS,
  });

export const readUsage = () => request<Usage>(`${API}/usage`);
export const listModels = () => request<{ path: string }[]>(`${API}/models`);
export const listRagdolls = () => request<{ name: string }[]>(`${API}/ragdolls`);
export const readRagdoll = async (name: string): Promise<RagdollFile> =>
  parseRagdollFile(await requestText(`${API}/ragdolls/${encodeURIComponent(name)}`));
export const writeRagdoll = (name: string, file: RagdollFile) =>
  request<{ files: { name: string }[] }>(`${API}/ragdolls/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: stringifyRagdollFile(file),
    headers: JSON_HEADERS,
  });
export const deleteRagdoll = (name: string) =>
  request<{ files: { name: string }[] }>(`${API}/ragdolls/${encodeURIComponent(name)}`, { method: 'DELETE' });

/** 使用者輸入的名稱 → 檔名（soldier → soldier.ragdoll.json）；不合法時回傳 null */
export function ragdollNameOf(input: string): string | null {
  const base = input.trim().replace(/(\.ragdoll)?\.json$/, '');
  return /^[A-Za-z0-9_-]+$/.test(base) ? `${base}.ragdoll.json` : null;
}
/** 檔名 → 遊戲裡的路徑 */
export const ragdollUrlOf = (name: string) => `physics/ragdolls/${name}`;
