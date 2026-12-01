/**
 * 行為樹編輯器的檔案管理：專案 public/ai 裡的行為樹檔案（*.bt.json），以及專案程式裡的自訂節點。
 * 透過開發伺服器的 API（tools/bt-files-plugin.ts）讀寫磁碟。
 */
import { type BTFile, parseBTFile, stringifyBTFile } from '../../ai';
import { request, requestText } from '../shared/http';
import type { CustomNodeInfo } from './model';

/** 清單裡的一個檔案 */
export interface BTFileInfo {
  /** 檔名，例如 guard.bt.json */
  name: string;
  size: number;
  mtime: number;
}

const API = '/__bt/files';
const fileUrl = (name: string) => `${API}/${encodeURIComponent(name)}`;

/** 使用者輸入的名稱 → 檔名（guard → guard.bt.json）；不合法時回傳 null */
export function fileNameOf(input: string): string | null {
  const base = input.trim().replace(/(\.bt)?\.json$/, '');
  return /^[A-Za-z0-9_-]+$/.test(base) ? `${base}.bt.json` : null;
}

/** 檔名 → 名稱（guard.bt.json → guard） */
export const treeNameOf = (file: string) => file.replace(/\.bt\.json$/, '');

/** 列出行為樹檔案 */
export const listBTFiles = () => request<BTFileInfo[]>(API);

/** 讀取行為樹檔案 */
export async function readBTFile(name: string): Promise<BTFile> {
  return parseBTFile(await requestText(fileUrl(name)));
}

/** 儲存行為樹檔案 */
export async function writeBTFile(name: string, file: BTFile): Promise<void> {
  await requestText(fileUrl(name), {
    method: 'PUT',
    body: stringifyBTFile(file),
    headers: { 'Content-Type': 'application/json' },
  });
}

/** 刪除行為樹檔案 */
export async function deleteBTFile(name: string): Promise<void> {
  await requestText(fileUrl(name), { method: 'DELETE' });
}

/** 專案程式裡用 registerBTNode 註冊的自訂節點 */
export const listCustomNodes = () => request<CustomNodeInfo[]>('/__bt/custom');
