/**
 * WebOS 檢查用的編譯設定：編譯 projects/hero-webos，快取放在系統暫存資料夾
 * （不動開發伺服器 node hero dev 的 .vite 快取）
 */
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { defineProject } from '../project';

const root = resolve(import.meta.dirname, '../..');
export default {
  ...defineProject(join(root, 'projects/hero-webos')),
  cacheDir: join(tmpdir(), 'hero-webos-check', 'vite-cache'),
};
