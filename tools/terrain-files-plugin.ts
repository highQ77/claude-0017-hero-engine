/**
 * 開發伺服器外掛：讓地形編輯器列出、讀取、儲存、刪除專案 public/terrain 裡的地形
 * （<名稱>.terrain.json，格式見 src/terrain/terrainFile.ts；旁邊的 <名稱>.height.png、.splat.png、.foliage.png）。
 * 只在開發伺服器（node hero dev）時有作用；檔案在 public/ 裡，會照常發佈。
 *
 * API（名稱是英數字、-、_）：
 *   GET    /__terrain/files                 → [{ name, size, mtime }]（*.terrain.json）
 *   PUT    /__terrain/files/<名稱>           內容是 JSON：{ file: 地形檔案, height: base64, splat?: base64, foliage?: base64 }
 *                                             （一次存全部，PNG 檢查開頭；不需要的圖刪掉）
 *   DELETE /__terrain/files/<名稱>           連同旁邊的圖一起刪
 *   GET    /__terrain/tiles                 → [{ name, size, mtime }]（*.tiles.json）
 *   PUT    /__terrain/tiles/<名稱>           區塊清單（<名稱>.tiles.json，格式見 src/terrain/tiles.ts）
 *   PUT    /__terrain/layers/<名稱>          編輯器的高度圖層：{ data: base64 }（<名稱>.layers.bin；遊戲不用）
 *   DELETE /__terrain/layers/<名稱>
 *   PUT    /__terrain/nav/<名稱>             NPC 的導航網格（<名稱>.nav.json，格式見 src/ai/navGridFile.ts）
 *   DELETE /__terrain/nav/<名稱>
 *   讀取用一般的網址（/terrain/<名稱>.terrain.json、.height.png…），和遊戲一樣
 *
 * 檔案改了（存檔或手動修改）會送出 Vite 的自訂事件 hero:file-changed { path: 'terrain/island.terrain.json' }，
 * 不整頁重新整理（TerrainPlugin 收到後重新載入用到這個檔案的地形）。
 */
import { promises as fs } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { parseTerrainFile, stringifyTerrainFile } from '../src/terrain/terrainFile';
import { parseNavGridFile } from '../src/ai/navGridFile';
import { parseTerrainTiles, stringifyTerrainTiles } from '../src/terrain/tilesFile';
import { httpError, listFiles, readBody, sendError, sendJson } from './dev-http';

/** 一次存檔最大 64MB（4097×4097 的 16 位元高度圖大約 32MB，base64 再大三分之一） */
const MAX_SIZE = 64 * 1024 * 1024;
const NAME = /^[A-Za-z0-9_-]+$/;
const FILE = /^[A-Za-z0-9_-]+\.terrain\.json$/;
const TILES = /^[A-Za-z0-9_-]+\.tiles\.json$/;
const WATCHED =
  /^[A-Za-z0-9_-]+\.(terrain\.json|height\.png|splat\.png|splat2\.png|foliage\.png|foliage2\.png|holes\.png)$/;
const IMAGES = ['height', 'splat', 'splat2', 'foliage', 'foliage2', 'holes'] as const;

export function terrainFilesPlugin(): Plugin {
  let dir = '';
  let publicDir = '';
  const baseOf = (file: string) => {
    if (!FILE.test(file)) throw httpError(400, `檔名「${file}」不合法：要是 英數字-_.terrain.json`);
    const base = file.slice(0, -'.terrain.json'.length);
    if (!NAME.test(base)) throw httpError(400, `檔名「${file}」不合法`);
    return join(dir, base);
  };
  const list = () => listFiles(dir, FILE);
  return {
    name: 'hero-terrain-files',
    apply: 'serve',
    configResolved(config) {
      publicDir = resolve(config.root, config.publicDir || 'public');
      dir = join(publicDir, 'terrain');
    },
    // 存檔：通知開著的頁面，不要整頁重新整理
    handleHotUpdate(ctx) {
      if (!ctx.file.startsWith(dir + sep) || !WATCHED.test(ctx.file.slice(dir.length + 1))) return;
      const path = relative(publicDir, ctx.file).split(sep).join('/');
      ctx.server.ws.send({ type: 'custom', event: 'hero:file-changed', data: { path } });
      return [];
    },
    configureServer(server) {
      server.middlewares.use('/__terrain', async (req, res) => {
        try {
          const path = new URL(req.url ?? '/', 'http://x').pathname;
          if (req.method === 'GET' && path === '/files') return sendJson(res, 200, await list());
          if (req.method === 'GET' && path === '/tiles') return sendJson(res, 200, await listFiles(dir, TILES));
          const tm = /^\/(tiles|layers|nav)\/([A-Za-z0-9_-]+)$/.exec(path);
          if (tm) {
            const ext = tm[1] === 'tiles' ? 'tiles.json' : tm[1] === 'nav' ? 'nav.json' : 'layers.bin';
            const target = join(dir, `${tm[2]}.${ext}`);
            if (req.method === 'DELETE') {
              await fs.rm(target, { force: true });
              return sendJson(res, 200, { ok: true });
            }
            if (req.method !== 'PUT') throw httpError(405, '只能 PUT、DELETE');
            const raw = await readBody(req, MAX_SIZE * 2);
            await fs.mkdir(dir, { recursive: true });
            if (tm[1] === 'tiles') {
              let text: string;
              try {
                text = stringifyTerrainTiles(parseTerrainTiles(raw));
              } catch (error) {
                throw httpError(400, `不是正確的區塊清單：${(error as Error).message}`);
              }
              await fs.writeFile(target, text, 'utf8');
            } else if (tm[1] === 'nav') {
              try {
                parseNavGridFile(raw);
              } catch (error) {
                throw httpError(400, `不是正確的導航網格：${(error as Error).message}`);
              }
              await fs.writeFile(target, raw, 'utf8');
            } else {
              const body = JSON.parse(raw) as { data?: unknown };
              if (typeof body.data !== 'string') throw httpError(400, 'data 要是 base64');
              await fs.writeFile(target, Buffer.from(body.data, 'base64'));
            }
            return sendJson(res, 200, { ok: true });
          }
          const m = /^\/files\/([^/]+)$/.exec(path);
          if (m) {
            const base = baseOf(decodeURIComponent(m[1]));
            if (req.method === 'PUT') {
              let body: {
                file?: unknown;
                height?: unknown;
                splat?: unknown;
                splat2?: unknown;
                foliage?: unknown;
                foliage2?: unknown;
                holes?: unknown;
              };
              let text: string;
              try {
                body = JSON.parse(await readBody(req, MAX_SIZE));
                text = stringifyTerrainFile(parseTerrainFile(body.file));
              } catch (error) {
                throw httpError(400, `不是正確的地形檔案：${(error as Error).message}`);
              }
              const images: Partial<Record<(typeof IMAGES)[number], Buffer>> = {};
              for (const kind of IMAGES) {
                const v = body[kind];
                if (v === undefined || v === null) continue;
                if (typeof v !== 'string') throw httpError(400, `${kind} 要是 base64 的 PNG`);
                const bytes = Buffer.from(v, 'base64');
                if (bytes[0] !== 137 || bytes.toString('latin1', 1, 4) !== 'PNG')
                  throw httpError(400, `${kind} 不是 PNG`);
                images[kind] = bytes;
              }
              if (!images.height) throw httpError(400, '少了高度圖（height）');
              await fs.mkdir(dir, { recursive: true });
              // 圖先寫，最後寫 JSON：遊戲收到 JSON 的通知時圖已經是新的
              for (const kind of IMAGES) {
                const file = `${base}.${kind}.png`;
                if (images[kind]) await fs.writeFile(file, images[kind]);
                else await fs.rm(file, { force: true });
              }
              await fs.writeFile(`${base}.terrain.json`, text, 'utf8');
              return sendJson(res, 200, { ok: true, files: await list() });
            }
            if (req.method === 'DELETE') {
              await fs.unlink(`${base}.terrain.json`);
              for (const kind of IMAGES) await fs.rm(`${base}.${kind}.png`, { force: true });
              await fs.rm(`${base}.layers.bin`, { force: true });
              return sendJson(res, 200, { ok: true, files: await list() });
            }
          }
          sendJson(res, 404, { error: '沒有這個操作' });
        } catch (error) {
          sendError(res, error);
        }
      });
    },
  };
}
