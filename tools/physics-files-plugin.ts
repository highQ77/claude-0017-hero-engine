/**
 * 開發伺服器外掛：物理編輯器讀寫專案的物理設定檔（public/physics/project.physics.json）
 * 與布娃娃設定檔（public/physics/ragdolls/*.ragdoll.json）。
 * 檔案格式見 src/physics/physicsSettings.ts、src/ragdoll/ragdollFile.ts。只在開發伺服器（node hero dev）時有作用。
 *
 * API：
 *   GET    /__physics/settings            → { file }：物理設定（沒有檔案時 file 是 null；內容不正確時 { file: null, error }）
 *   PUT    /__physics/settings            內容 { file, renames? } → { updated }：存檔，並依序把場景檔、預製物件、程序生成、布娃娃裡
 *                                          用到舊名稱的地方改掉。renames：[{ kind: 'layer'|'material', from, to }]，to 空字串是拿掉（改回預設）
 *   GET    /__physics/usage               → { layers, materials, code }：名稱 → 用到的檔案；code 是程式（*.ts）裡寫到的，不會自動改
 *   GET    /__physics/ragdolls            → [{ name, size, mtime }]
 *   GET    /__physics/ragdolls/<名稱>      檔案內容
 *   PUT    /__physics/ragdolls/<名稱>      內容為布娃娃設定檔（檢查不通過時拒絕，回傳所有錯誤）
 *   DELETE /__physics/ragdolls/<名稱>
 *   GET    /__physics/models              → [{ path, size }]：public 裡的 .glb／.gltf
 *
 * 檔案改了會送出 Vite 的自訂事件 hero:file-changed { path }，不整頁重新整理：執行中的遊戲直接套用新的設定。
 */
import { promises as fs } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { PHYSICS_SETTINGS_URL, parsePhysicsSettings, stringifyPhysicsSettings } from '../src/physics/physicsSettings';
import { parseRagdollFile, stringifyRagdollFile } from '../src/ragdoll/ragdollFile';
import { httpError, listFiles, readBody, sendError, sendJson } from './dev-http';
import { type PhysicsRename, physicsNamesIn, physicsNamesInCode, replacePhysicsName } from './physics-names';

const RAGDOLL_NAME = /^[A-Za-z0-9_-]+\.ragdoll\.json$/;
const MODEL = /\.(glb|gltf)$/i;
const MAX_SIZE = 512 * 1024;

export function physicsFilesPlugin(): Plugin {
  let publicDir = '';
  let srcDir = '';
  let settingsFile = '';
  let dir = '';
  const list = () => listFiles(dir, RAGDOLL_NAME);
  const fileOf = (name: string) => {
    if (!RAGDOLL_NAME.test(name)) throw httpError(400, `檔名「${name}」不合法：要是 英數字-_.ragdoll.json`);
    return join(dir, name);
  };

  /** 走訪資料夾（最多 6 層），略過 . 開頭與 node_modules */
  const walk = async (base: string, test: (path: string) => boolean): Promise<string[]> => {
    const out: string[] = [];
    const visit = async (rel: string, depth: number) => {
      const entries = await fs.readdir(join(base, rel), { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (depth < 6) await visit(path, depth + 1);
        } else if (e.isFile() && test(path)) out.push(path);
      }
    };
    await visit('', 0);
    return out.sort();
  };

  /** 可能有碰撞體的檔案：場景檔、預製物件、程序生成設定檔、布娃娃設定檔 */
  const sources = () =>
    walk(
      publicDir,
      (p) =>
        /^(scenes|prefabs)\/.+\.(xml|json)$/i.test(p) ||
        p.endsWith('.procgen.json') ||
        /^physics\/ragdolls\/[^/]+\.ragdoll\.json$/.test(p),
    );

  const usage = async () => {
    const out = {
      layers: {} as Record<string, string[]>,
      materials: {} as Record<string, string[]>,
      code: {} as Record<string, string[]>,
    };
    const put = (to: Record<string, string[]>, name: string, path: string) => {
      if (!Object.hasOwn(to, name)) to[name] = [];
      to[name].push(path);
    };
    for (const path of await sources()) {
      const text = await fs.readFile(join(publicDir, path), 'utf8');
      for (const n of physicsNamesIn(path, text, 'layer')) put(out.layers, n, path);
      for (const n of physicsNamesIn(path, text, 'material')) put(out.materials, n, path);
    }
    for (const path of await walk(srcDir, (p) => /\.tsx?$/.test(p)))
      for (const n of physicsNamesInCode(await fs.readFile(join(srcDir, path), 'utf8')))
        put(out.code, n, `src/${path}`);
    return out;
  };

  return {
    name: 'hero-physics-files',
    apply: 'serve',
    configResolved(config) {
      const root = resolve(config.root);
      publicDir = resolve(root, config.publicDir || 'public');
      srcDir = join(root, 'src');
      settingsFile = join(publicDir, PHYSICS_SETTINGS_URL);
      dir = join(publicDir, 'physics', 'ragdolls');
    },
    handleHotUpdate(ctx) {
      if (ctx.file !== settingsFile && !(ctx.file.startsWith(dir + sep) && RAGDOLL_NAME.test(relative(dir, ctx.file))))
        return;
      const path = relative(publicDir, ctx.file).split(sep).join('/');
      ctx.server.ws.send({ type: 'custom', event: 'hero:file-changed', data: { path } });
      return [];
    },
    configureServer(server) {
      server.middlewares.use('/__physics', async (req, res) => {
        try {
          const path = new URL(req.url ?? '/', 'http://x').pathname;
          if (path === '/settings' && req.method === 'GET') {
            let text: string;
            try {
              text = await fs.readFile(settingsFile, 'utf8');
            } catch {
              return sendJson(res, 200, { file: null });
            }
            try {
              return sendJson(res, 200, { file: parsePhysicsSettings(text) });
            } catch (error) {
              return sendJson(res, 200, { file: null, error: (error as Error).message });
            }
          }
          if (path === '/settings' && req.method === 'PUT') {
            let body: { file?: unknown; renames?: unknown };
            let text: string;
            try {
              body = JSON.parse(await readBody(req, MAX_SIZE));
              text = stringifyPhysicsSettings(parsePhysicsSettings(body.file));
            } catch (error) {
              throw httpError(400, `不是正確的物理設定：${(error as Error).message}`);
            }
            const renames = (Array.isArray(body.renames) ? body.renames : []) as PhysicsRename[];
            for (const r of renames)
              if (
                (r?.kind !== 'layer' && r?.kind !== 'material') ||
                typeof r.from !== 'string' ||
                !r.from ||
                typeof r.to !== 'string' ||
                !/^[\w-]*$/.test(r.to)
              )
                throw httpError(400, 'renames 的格式不正確');
            await fs.mkdir(join(settingsFile, '..'), { recursive: true });
            await fs.writeFile(settingsFile, text, 'utf8');
            const updated: string[] = [];
            if (renames.length)
              for (const p of await sources()) {
                const file = join(publicDir, p);
                const before = await fs.readFile(file, 'utf8');
                const after = renames.reduce((t, r) => replacePhysicsName(p, t, r), before);
                if (after === before) continue;
                await fs.writeFile(file, after, 'utf8');
                updated.push(p);
              }
            return sendJson(res, 200, { ok: true, updated });
          }
          if (path === '/usage' && req.method === 'GET') return sendJson(res, 200, await usage());
          if (path === '/ragdolls' && req.method === 'GET') return sendJson(res, 200, await list());
          if (path === '/models' && req.method === 'GET') {
            const models = await walk(publicDir, (p) => MODEL.test(p));
            const info = async (p: string) => ({ path: p, size: (await fs.stat(join(publicDir, p))).size });
            return sendJson(res, 200, await Promise.all(models.map(info)));
          }
          const m = /^\/ragdolls\/([^/]+)$/.exec(path);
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
                text = stringifyRagdollFile(parseRagdollFile(await readBody(req, MAX_SIZE)));
              } catch (error) {
                throw httpError(400, `不是正確的布娃娃設定檔：${(error as Error).message}`);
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
