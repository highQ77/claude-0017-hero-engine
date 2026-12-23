/**
 * 開發伺服器外掛：資源瀏覽器讀 public/ 的檔案清單、使用狀況，刪除（移到回收區）與復原。
 * 只在開發伺服器（node hero dev）時有作用。
 *
 * API：
 *   GET  /__assets/files      { project, files: [{ path, kind, size, mtime, width?, height? }] }
 *   GET  /__assets/usage      { usage: { 路徑: { status, refs, note } }, duplicates }
 *   POST /__assets/remove     { paths } 移到回收區 → { id }
 *   GET  /__assets/trash      [{ id, date, files: [{ path, size }] }]（新的在前面）
 *   POST /__assets/restore    { id } 放回原位（原位已經有檔案時不覆蓋，整批不動）
 *   POST /__assets/purge      { id } 從回收區永久刪除
 *   POST /__assets/plan       { items: [{ path, to }], ktx2 } 壓縮後要改哪些引用、哪些不能換格式
 *   POST /__assets/stage      （內容是壓縮後的檔案）→ { token }；先放在記憶體
 *   POST /__assets/compress   { items: [{ path, to, token, mtime }], ktx2 } 換掉原檔並改引用，原檔移到回收區 → { id }
 *
 * 回收區是專案裡的 .asset-trash/<id>/（不進版本控制、不會打包）。
 */
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { type AssetFile, kindOf } from '../src/editors/asset-browser/model';
import { applyCompress, listTrash, planCompress, purgeAssets, restoreAssets, trashAssets } from './asset-trash';
import { scanUsage, walkFiles } from './asset-usage';
import { httpError, readBody, sendError, sendJson } from './dev-http';
import { imageSize } from './png';

/** 檔案清單（圖片讀檔頭取得尺寸） */
export async function listAssets(publicDir: string): Promise<AssetFile[]> {
  const out: AssetFile[] = [];
  for (const path of await walkFiles(publicDir)) {
    const file = join(publicDir, path);
    const st = await fs.stat(file).catch(() => null);
    if (!st) continue;
    const item: AssetFile = { path, kind: kindOf(path), size: st.size, mtime: st.mtimeMs };
    if (/\.(png|jpe?g|webp|gif|bmp)$/i.test(path)) {
      const handle = await fs.open(file, 'r');
      try {
        const buf = Buffer.alloc(Math.min(st.size, 64 * 1024));
        await handle.read(buf, 0, buf.length, 0);
        const size =
          buf.length >= 26 && buf.toString('ascii', 0, 2) === 'BM'
            ? { width: buf.readInt32LE(18), height: Math.abs(buf.readInt32LE(22)) }
            : imageSize(buf);
        if (size) Object.assign(item, size);
      } finally {
        await handle.close();
      }
    }
    out.push(item);
  }
  return out;
}

const MAX_STAGE = 512 * 1024 * 1024;

/** 讀整個請求（二進位） */
async function readBytes(req: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_STAGE) throw httpError(413, '檔案太大');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

export function assetFilesPlugin(): Plugin {
  let projectDir = '';
  let publicDir = '';
  /** 上傳了還沒寫回的壓縮結果 */
  const staged = new Map<string, Buffer>();
  return {
    name: 'hero-asset-files',
    apply: 'serve',
    configResolved(config) {
      projectDir = config.root;
      publicDir = resolve(config.root, config.publicDir || 'public');
    },
    configureServer(server) {
      server.middlewares.use('/__assets', async (req, res) => {
        try {
          const path = new URL(req.url ?? '/', 'http://x').pathname;
          if (req.method === 'GET' && path === '/files')
            return sendJson(res, 200, {
              project: projectDir.split(sep).pop(),
              files: await listAssets(publicDir),
            });
          if (req.method === 'GET' && path === '/usage')
            return sendJson(res, 200, await scanUsage(projectDir, publicDir));
          if (req.method === 'GET' && path === '/trash') return sendJson(res, 200, await listTrash(projectDir));
          if (req.method === 'POST' && path === '/stage') {
            const bytes = await readBytes(req);
            // 沒有寫回的（關掉頁面）：太多時丟掉最舊的
            let total = bytes.length;
            for (const b of staged.values()) total += b.length;
            for (const [token, b] of staged) {
              if (total <= MAX_STAGE) break;
              staged.delete(token);
              total -= b.length;
            }
            const token = randomUUID();
            staged.set(token, bytes);
            return sendJson(res, 200, { token });
          }
          if (req.method === 'POST') {
            const body = JSON.parse((await readBody(req)) || '{}') as {
              paths?: unknown;
              id?: unknown;
              items?: unknown;
              ktx2?: unknown;
            };
            if (path === '/remove') return sendJson(res, 200, await trashAssets(projectDir, publicDir, body.paths));
            if (path === '/plan')
              return sendJson(res, 200, await planCompress(projectDir, publicDir, body.items, body.ktx2 === true));
            if (path === '/compress') {
              const entry = await applyCompress(projectDir, publicDir, body.items, body.ktx2 === true, (t) =>
                staged.get(t),
              );
              staged.clear();
              return sendJson(res, 200, entry);
            }
            if (path === '/restore') {
              await restoreAssets(projectDir, publicDir, body.id);
              return sendJson(res, 200, {});
            }
            if (path === '/purge') {
              await purgeAssets(projectDir, body.id);
              return sendJson(res, 200, {});
            }
          }
          sendJson(res, 404, { error: '沒有這個功能' });
        } catch (error) {
          sendError(res, error);
        }
      });
    },
  };
}
