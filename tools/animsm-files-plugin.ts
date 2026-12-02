/**
 * 開發伺服器外掛：讓動畫編輯器列出、讀取、儲存、刪除專案 public/anims 裡的
 * 動畫狀態機檔案（*.animsm.json，格式見 src/animation/smFile.ts；遊戲用 AnimationStateMachine 的 src 載入）
 * 與動畫事件檔案（*.animev.json，格式見 src/animation/eventsFile.ts；遊戲用 Animator 的 events 載入）。
 * 只在開發伺服器（node hero dev）時有作用；檔案在 public/ 裡，會照常發佈。
 *
 * API（只接受 public/anims 裡的 <名稱>.animsm.json，名稱是英數字、-、_）：
 *   GET    /__anims/files           → [{ name, size, mtime }]
 *   GET    /__anims/files/<名稱>     檔案內容
 *   PUT    /__anims/files/<名稱>     內容為動畫狀態機檔案（建立或覆蓋；格式不對會拒絕。內容的錯誤，例如找不到的狀態，
 *                                     可以先存：還沒做完的檔案；遊戲載入時才會報錯）
 *   DELETE /__anims/files/<名稱>
 *   /__anims/events、/__anims/events/<名稱>：同上，動畫事件檔案（<名稱>.animev.json）
 *
 * 檔案改了（存檔或手動修改）會送出 Vite 的自訂事件 hero:file-changed { path: 'anims/soldier.animsm.json' }，
 * 不整頁重新整理（AnimationPlugin 收到後重新載入用到這個檔案的狀態機、Animator）。
 */
import { promises as fs } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { parseAnimEventsFile, stringifyAnimEventsFile } from '../src/animation/eventsFile';
import { parseAnimSMFile, stringifyAnimSMFile } from '../src/animation/smFile';
import { httpError, listFiles, readBody, sendError, sendJson } from './dev-http';

/** 檔案最大 1MB */
const MAX_SIZE = 1024 * 1024;

/** 兩種檔案：API 的路徑、檔名規則、存檔前的檢查（還沒做完的狀態機也可以存） */
const KINDS = {
  files: {
    ext: '.animsm.json',
    valid: /^[A-Za-z0-9_-]+\.animsm\.json$/,
    label: '動畫狀態機檔案',
    normalize: (text: string) => stringifyAnimSMFile(parseAnimSMFile(text, { check: false })),
  },
  events: {
    ext: '.animev.json',
    valid: /^[A-Za-z0-9_-]+\.animev\.json$/,
    label: '動畫事件檔案',
    normalize: (text: string) => stringifyAnimEventsFile(parseAnimEventsFile(text)),
  },
} as const;
type Kind = keyof typeof KINDS;
const isWatched = (name: string) => Object.values(KINDS).some((k) => k.valid.test(name));

export function animsmFilesPlugin(): Plugin {
  let dir = '';
  let publicDir = '';
  const fileOf = (kind: Kind, name: string) => {
    if (!KINDS[kind].valid.test(name)) throw httpError(400, `檔名「${name}」不合法：要是 英數字-_${KINDS[kind].ext}`);
    return join(dir, name);
  };
  const list = (kind: Kind) => listFiles(dir, KINDS[kind].valid);
  return {
    name: 'hero-animsm-files',
    apply: 'serve',
    configResolved(config) {
      publicDir = resolve(config.root, config.publicDir || 'public');
      dir = join(publicDir, 'anims');
    },
    // 存檔：通知開著的頁面，不要整頁重新整理
    handleHotUpdate(ctx) {
      if (!ctx.file.startsWith(dir + sep) || !isWatched(ctx.file.slice(dir.length + 1))) return;
      const path = relative(publicDir, ctx.file).split(sep).join('/');
      ctx.server.ws.send({ type: 'custom', event: 'hero:file-changed', data: { path } });
      return [];
    },
    configureServer(server) {
      server.middlewares.use('/__anims', async (req, res) => {
        try {
          const path = new URL(req.url ?? '/', 'http://x').pathname;
          const top = /^\/(files|events)$/.exec(path);
          if (req.method === 'GET' && top) return sendJson(res, 200, await list(top[1] as Kind));
          const m = /^\/(files|events)\/([^/]+)$/.exec(path);
          if (m) {
            const kind = m[1] as Kind;
            const file = fileOf(kind, decodeURIComponent(m[2]));
            if (req.method === 'GET') {
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.setHeader('Cache-Control', 'no-store');
              return res.end(await fs.readFile(file, 'utf8'));
            }
            if (req.method === 'PUT') {
              let text: string;
              try {
                text = KINDS[kind].normalize(await readBody(req, MAX_SIZE));
              } catch (error) {
                throw httpError(400, `不是正確的${KINDS[kind].label}：${(error as Error).message}`);
              }
              await fs.mkdir(dir, { recursive: true });
              await fs.writeFile(file, text, 'utf8');
              return sendJson(res, 200, { ok: true, files: await list(kind) });
            }
            if (req.method === 'DELETE') {
              await fs.unlink(file);
              return sendJson(res, 200, { ok: true, files: await list(kind) });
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
