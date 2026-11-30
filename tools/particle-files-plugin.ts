/**
 * 開發伺服器外掛：讓粒子編輯器列出、讀取、儲存、刪除專案 public/particles 裡的粒子特效檔（*.particle.json）。
 * 檔案格式見 src/particles/effectFile.ts；遊戲用 loadParticleEffect('particles/名稱.particle.json') 載入。
 * 只在開發伺服器（node hero dev）時有作用；檔案在 public/ 裡，會照常發佈。
 *
 * API（只接受 public/particles 裡的 <名稱>.particle.json，名稱是英數字、-、_）：
 *   GET    /__particles/files            → [{ name, size, mtime }]
 *   GET    /__particles/files/<名稱>      檔案內容
 *   PUT    /__particles/files/<名稱>      內容為特效檔（建立或覆蓋；不是正確的特效檔會拒絕）
 *   DELETE /__particles/files/<名稱>
 *   GET    /__particles/images           → [{ path, size, mtime }]：public 底下的圖片（.png .jpg .webp；貼圖面板用，ui/ 不列）
 *   PUT    /__particles/images/<檔名>     內容 { data: 圖片的 base64 }：匯入圖片到 public/textures/particles/<檔名>（不覆蓋）
 *
 * 檔案改了（存檔或手動修改）會送出 Vite 的自訂事件 hero:file-changed { path: 'particles/fire.particle.json' }，
 * 不整頁重新整理（遊戲要即時更新時可以自己監聽這個事件）。
 */
import { promises as fs } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { parseParticleEffect, stringifyParticleEffect } from '../src/particles/effectFile';
import { exists, httpError, listFiles, readBody, sendError, sendJson } from './dev-http';

/** 貼圖面板列出的圖片 */
const IMAGE_FILE = /\.(png|jpe?g|webp)$/i;
/** 匯入的圖片檔名：英數字、-、_ 加上 .png／.jpg／.webp */
const VALID_IMAGE = /^[A-Za-z0-9_-]+\.(png|jpe?g|webp)$/i;
/** 匯入的圖片放在這裡（相對 public） */
const IMAGE_FOLDER = 'textures/particles';
/** 圖片最大 8MB（base64 之後約 11MB） */
const MAX_IMAGE = 8 * 1024 * 1024;

/** 特效檔最大 1MB（只有數字設定） */
const MAX_SIZE = 1024 * 1024;
/** 檔名：英數字、-、_ 加上 .particle.json */
const VALID = /^[A-Za-z0-9_-]+\.particle\.json$/;

export function particleFilesPlugin(): Plugin {
  let dir = '';
  let publicDir = '';
  const fileOf = (name: string) => {
    if (!VALID.test(name)) throw httpError(400, `檔名「${name}」不合法：要是 英數字-_.particle.json`);
    return join(dir, name);
  };
  const list = () => listFiles(dir, VALID);
  /** public 底下所有圖片（ui/ 是介面用的，不列） */
  const listImages = async () => {
    const out: { path: string; size: number; mtime: number }[] = [];
    const walk = async (sub: string) => {
      for (const e of await fs.readdir(join(publicDir, sub), { withFileTypes: true })) {
        if (e.name.startsWith('.')) continue;
        const rel = sub ? `${sub}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (rel !== 'ui') await walk(rel);
        } else if (e.isFile() && IMAGE_FILE.test(e.name)) {
          const st = await fs.stat(join(publicDir, rel));
          out.push({ path: rel, size: st.size, mtime: st.mtimeMs });
        }
      }
    };
    try {
      await walk('');
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  };
  return {
    name: 'hero-particle-files',
    apply: 'serve',
    configResolved(config) {
      publicDir = resolve(config.root, config.publicDir || 'public');
      dir = join(publicDir, 'particles');
    },
    // 存檔：通知開著的頁面，不要整頁重新整理
    handleHotUpdate(ctx) {
      if (!ctx.file.startsWith(dir + sep) || !VALID.test(ctx.file.slice(dir.length + 1))) return;
      const path = relative(publicDir, ctx.file).split(sep).join('/');
      ctx.server.ws.send({ type: 'custom', event: 'hero:file-changed', data: { path } });
      return [];
    },
    configureServer(server) {
      server.middlewares.use('/__particles', async (req, res) => {
        try {
          const path = new URL(req.url ?? '/', 'http://x').pathname;
          if (req.method === 'GET' && path === '/files') return sendJson(res, 200, await list());
          if (req.method === 'GET' && path === '/images') return sendJson(res, 200, await listImages());
          const img = /^\/images\/([^/]+)$/.exec(path);
          if (img && req.method === 'PUT') {
            const name = decodeURIComponent(img[1]);
            if (!VALID_IMAGE.test(name))
              throw httpError(400, `檔名「${name}」不合法：要是 英數字-_ 加上 .png、.jpg 或 .webp`);
            const target = join(publicDir, IMAGE_FOLDER, name);
            if (await exists(fs, target)) throw httpError(409, `已經有 ${IMAGE_FOLDER}/${name}，請換一個名稱`);
            const body = JSON.parse(await readBody(req, MAX_IMAGE * 1.4)) as { data?: unknown };
            if (typeof body.data !== 'string') throw httpError(400, '缺少 data（圖片的 base64）');
            const bytes = Buffer.from(body.data, 'base64');
            if (!bytes.length || bytes.length > MAX_IMAGE) throw httpError(400, '圖片是空的或超過 8MB');
            await fs.mkdir(dirname(target), { recursive: true });
            await fs.writeFile(target, bytes);
            return sendJson(res, 200, { ok: true, path: `${IMAGE_FOLDER}/${name}`, images: await listImages() });
          }
          const m = /^\/files\/([^/]+)$/.exec(path);
          if (m) {
            const file = fileOf(decodeURIComponent(m[1]));
            if (req.method === 'GET') {
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.setHeader('Cache-Control', 'no-store');
              return res.end(await fs.readFile(file, 'utf8'));
            }
            if (req.method === 'PUT') {
              let text: string;
              try {
                text = stringifyParticleEffect(parseParticleEffect(await readBody(req, MAX_SIZE)));
              } catch (error) {
                throw httpError(400, `不是正確的粒子特效檔：${(error as Error).message}`);
              }
              await fs.mkdir(dir, { recursive: true });
              await fs.writeFile(file, text, 'utf8');
              return sendJson(res, 200, { ok: true, files: await list() });
            }
            if (req.method === 'DELETE') {
              await fs.unlink(file);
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
