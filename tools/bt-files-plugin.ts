/**
 * 開發伺服器外掛：讓行為樹編輯器列出、讀取、儲存、刪除專案 public/ai 裡的行為樹檔案（*.bt.json），
 * 並列出專案程式裡用 registerBTNode 註冊的自訂節點。
 * 檔案格式見 src/ai/btFile.ts；遊戲用 loadBehaviorTree('ai/名稱.bt.json') 載入，或場景檔的 <Brain src="…"/>。
 * 只在開發伺服器（node hero dev）時有作用；檔案在 public/ 裡，會照常發佈。
 *
 * API（只接受 public/ai 裡的 <名稱>.bt.json，名稱是英數字、-、_）：
 *   GET    /__bt/files           → [{ name, size, mtime }]
 *   GET    /__bt/files/<名稱>     檔案內容
 *   PUT    /__bt/files/<名稱>     內容為行為樹檔案（建立或覆蓋；格式不對會拒絕）
 *   DELETE /__bt/files/<名稱>
 *   GET    /__bt/custom          → [{ type, category, title, description, params, file, line }]：專案 src/ 裡的自訂節點
 *
 * 檔案改了（存檔或手動修改）會送出 Vite 的自訂事件 hero:file-changed { path: 'ai/guard.bt.json' }，
 * 不整頁重新整理（AIPlugin 收到後重新載入用到這個檔案的 Brain）。
 */
import { promises as fs } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { parseBTFile, stringifyBTFile } from '../src/ai/btFile';
import { type ScannedBTNode, scanBTNodes } from './bt-scan';
import { httpError, listFiles, readBody, sendError, sendJson } from './dev-http';

/** 行為樹檔案最大 1MB */
const MAX_SIZE = 1024 * 1024;
/** 檔名：英數字、-、_ 加上 .bt.json */
const VALID = /^[A-Za-z0-9_-]+\.bt\.json$/;
/** 掃描自訂節點的原始碼 */
const SOURCE = /\.(ts|tsx|js|mjs)$/;

export function btFilesPlugin(): Plugin {
  let dir = '';
  let publicDir = '';
  let projectRoot = '';
  const fileOf = (name: string) => {
    if (!VALID.test(name)) throw httpError(400, `檔名「${name}」不合法：要是 英數字-_.bt.json`);
    return join(dir, name);
  };
  const list = () => listFiles(dir, VALID);
  /** 專案 src/ 裡所有 registerBTNode 的節點 */
  const scanCustom = async () => {
    const out: ScannedBTNode[] = [];
    const walk = async (sub: string) => {
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fs.readdir(join(projectRoot, sub), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        const rel = `${sub}/${e.name}`;
        if (e.isDirectory()) await walk(rel);
        else if (e.isFile() && SOURCE.test(e.name)) {
          const text = await fs.readFile(join(projectRoot, rel), 'utf8');
          if (text.includes('registerBTNode')) out.push(...scanBTNodes(text, rel));
        }
      }
    };
    await walk('src');
    return out;
  };
  return {
    name: 'hero-bt-files',
    apply: 'serve',
    configResolved(config) {
      projectRoot = config.root;
      publicDir = resolve(config.root, config.publicDir || 'public');
      dir = join(publicDir, 'ai');
    },
    // 存檔：通知開著的頁面，不要整頁重新整理
    handleHotUpdate(ctx) {
      if (!ctx.file.startsWith(dir + sep) || !VALID.test(ctx.file.slice(dir.length + 1))) return;
      const path = relative(publicDir, ctx.file).split(sep).join('/');
      ctx.server.ws.send({ type: 'custom', event: 'hero:file-changed', data: { path } });
      return [];
    },
    configureServer(server) {
      server.middlewares.use('/__bt', async (req, res) => {
        try {
          const path = new URL(req.url ?? '/', 'http://x').pathname;
          if (req.method === 'GET' && path === '/files') return sendJson(res, 200, await list());
          if (req.method === 'GET' && path === '/custom') return sendJson(res, 200, await scanCustom());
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
                text = stringifyBTFile(parseBTFile(await readBody(req, MAX_SIZE)));
              } catch (error) {
                throw httpError(400, `不是正確的行為樹檔案：${(error as Error).message}`);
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
