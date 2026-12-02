/**
 * 開發伺服器外掛：讓動畫編輯器列出、讀取、儲存、刪除專案 public/anims 裡的動畫狀態機檔案（*.animsm.json）。
 * 檔案格式見 src/animation/smFile.ts；遊戲用 AnimationStateMachine 的 src 或 loadAnimationStateMachine 載入。
 * 只在開發伺服器（node hero dev）時有作用；檔案在 public/ 裡，會照常發佈。
 *
 * API（只接受 public/anims 裡的 <名稱>.animsm.json，名稱是英數字、-、_）：
 *   GET    /__anims/files           → [{ name, size, mtime }]
 *   GET    /__anims/files/<名稱>     檔案內容
 *   PUT    /__anims/files/<名稱>     內容為動畫狀態機檔案（建立或覆蓋；格式不對會拒絕。內容的錯誤，例如找不到的狀態，
 *                                     可以先存：還沒做完的檔案；遊戲載入時才會報錯）
 *   DELETE /__anims/files/<名稱>
 *
 * 檔案改了（存檔或手動修改）會送出 Vite 的自訂事件 hero:file-changed { path: 'anims/soldier.animsm.json' }，
 * 不整頁重新整理（AnimationPlugin 收到後重新載入用到這個檔案的狀態機）。
 */
import { promises as fs } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { parseAnimSMFile, stringifyAnimSMFile } from '../src/animation/smFile';
import { httpError, listFiles, readBody, sendError, sendJson } from './dev-http';

/** 動畫狀態機檔案最大 1MB */
const MAX_SIZE = 1024 * 1024;
/** 檔名：英數字、-、_ 加上 .animsm.json */
const VALID = /^[A-Za-z0-9_-]+\.animsm\.json$/;

export function animsmFilesPlugin(): Plugin {
  let dir = '';
  let publicDir = '';
  const fileOf = (name: string) => {
    if (!VALID.test(name)) throw httpError(400, `檔名「${name}」不合法：要是 英數字-_.animsm.json`);
    return join(dir, name);
  };
  const list = () => listFiles(dir, VALID);
  return {
    name: 'hero-animsm-files',
    apply: 'serve',
    configResolved(config) {
      publicDir = resolve(config.root, config.publicDir || 'public');
      dir = join(publicDir, 'anims');
    },
    // 存檔：通知開著的頁面，不要整頁重新整理
    handleHotUpdate(ctx) {
      if (!ctx.file.startsWith(dir + sep) || !VALID.test(ctx.file.slice(dir.length + 1))) return;
      const path = relative(publicDir, ctx.file).split(sep).join('/');
      ctx.server.ws.send({ type: 'custom', event: 'hero:file-changed', data: { path } });
      return [];
    },
    configureServer(server) {
      server.middlewares.use('/__anims', async (req, res) => {
        try {
          const path = new URL(req.url ?? '/', 'http://x').pathname;
          if (req.method === 'GET' && path === '/files') return sendJson(res, 200, await list());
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
                text = stringifyAnimSMFile(parseAnimSMFile(await readBody(req, MAX_SIZE), { check: false }));
              } catch (error) {
                throw httpError(400, `不是正確的動畫狀態機檔案：${(error as Error).message}`);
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
