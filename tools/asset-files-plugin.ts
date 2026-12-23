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
 *
 * 回收區是專案裡的 .asset-trash/<id>/（不進版本控制、不會打包）。
 */
import { promises as fs } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { type AssetFile, type TrashEntry, kindOf } from '../src/editors/asset-browser/model';
import { scanUsage, walkFiles } from './asset-usage';
import { exists, httpError, readBody, sendError, sendJson } from './dev-http';
import { imageSize } from './png';

const TRASH = '.asset-trash';
const MANIFEST = 'manifest.json';
const VALID_ID = /^\d{8}-\d{6}-\d{3}$/;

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

/** public 裡的檔案的完整路徑；跑到外面、不存在的拒絕 */
async function inside(publicDir: string, path: unknown): Promise<string> {
  if (typeof path !== 'string' || !path) throw httpError(400, '沒有指定檔案');
  const file = resolve(publicDir, path);
  if (!file.startsWith(publicDir + sep)) throw httpError(400, `「${path}」不在 public/ 裡`);
  const st = await fs.lstat(file).catch(() => null);
  if (!st?.isFile()) throw httpError(404, `找不到 ${path}`);
  // 資料夾是連到別處的捷徑：不動
  const real = await fs.realpath(file);
  if (!real.startsWith((await fs.realpath(publicDir)) + sep)) throw httpError(400, `「${path}」其實在 public/ 外面`);
  return file;
}

const stamp = (d: Date) => {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
};

/** 移到回收區 */
export async function trashAssets(projectDir: string, publicDir: string, paths: unknown): Promise<TrashEntry> {
  if (!Array.isArray(paths) || !paths.length) throw httpError(400, '沒有指定檔案');
  // 全部檢查過才開始移
  const unique = [...new Set(paths as string[])];
  const files = await Promise.all(unique.map((p) => inside(publicDir, p)));
  const now = new Date();
  const entry: TrashEntry = { id: stamp(now), date: now.toISOString(), files: [] };
  const dir = join(projectDir, TRASH, entry.id);
  if (await exists(fs, dir)) throw httpError(409, '剛剛才刪除過，請再試一次');
  for (const [i, path] of unique.entries()) entry.files.push({ path, size: (await fs.stat(files[i])).size });
  await fs.mkdir(dir, { recursive: true });
  // 先寫清單：移到一半失敗也找得回來
  await fs.writeFile(join(dir, MANIFEST), JSON.stringify(entry, null, 2));
  for (const [i, path] of unique.entries()) {
    const to = join(dir, 'files', path);
    await fs.mkdir(dirname(to), { recursive: true });
    await fs.rename(files[i], to);
  }
  return entry;
}

/** 拿掉一批；回收區空了就連資料夾一起拿掉 */
async function dropEntry(projectDir: string, dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rmdir(join(projectDir, TRASH)).catch(() => {}); // 還有別批時刪不掉，正好
}

const entryDir = (projectDir: string, id: unknown) => {
  if (typeof id !== 'string' || !VALID_ID.test(id)) throw httpError(400, '回收區的代號不對');
  return join(projectDir, TRASH, id);
};

/** 回收區的內容（新的在前面） */
export async function listTrash(projectDir: string): Promise<TrashEntry[]> {
  const ids = await fs.readdir(join(projectDir, TRASH)).catch(() => [] as string[]);
  const out: TrashEntry[] = [];
  for (const id of ids
    .filter((x) => VALID_ID.test(x))
    .sort()
    .reverse()) {
    try {
      out.push(JSON.parse(await fs.readFile(join(projectDir, TRASH, id, MANIFEST), 'utf8')) as TrashEntry);
    } catch {
      /* 清單壞了：不列出，檔案還在資料夾裡 */
    }
  }
  return out;
}

/** 放回原位；有任何一個位置已經有檔案時整批不動 */
export async function restoreAssets(projectDir: string, publicDir: string, id: unknown): Promise<void> {
  const dir = entryDir(projectDir, id);
  const entry = JSON.parse(await fs.readFile(join(dir, MANIFEST), 'utf8')) as TrashEntry;
  const moves: [string, string][] = [];
  for (const { path } of entry.files) {
    const from = join(dir, 'files', path);
    const to = resolve(publicDir, path);
    if (!to.startsWith(publicDir + sep)) throw httpError(400, `「${path}」不在 public/ 裡`);
    if (!(await exists(fs, from))) continue;
    if (await exists(fs, to)) throw httpError(409, `${path} 已經有新的檔案，沒有復原（先把它改名或移走）`);
    moves.push([from, to]);
  }
  for (const [from, to] of moves) {
    await fs.mkdir(dirname(to), { recursive: true });
    await fs.rename(from, to);
  }
  await dropEntry(projectDir, dir);
}

/** 從回收區永久刪除 */
export async function purgeAssets(projectDir: string, id: unknown): Promise<void> {
  await dropEntry(projectDir, entryDir(projectDir, id));
}

export function assetFilesPlugin(): Plugin {
  let projectDir = '';
  let publicDir = '';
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
          if (req.method === 'POST') {
            const body = JSON.parse((await readBody(req)) || '{}') as { paths?: unknown; id?: unknown };
            if (path === '/remove') return sendJson(res, 200, await trashAssets(projectDir, publicDir, body.paths));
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
