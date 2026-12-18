/**
 * 開發伺服器外掛：材質編輯器讀寫專案 public/materials 裡的材質檔（*.material.json）。
 * 檔案格式見 src/render/materialFile.ts；遊戲用材質描述 { material: 'materials/名稱.material.json' } 使用。
 * 只在開發伺服器（node hero dev）時有作用；材質檔在 public/ 裡，會照常發佈。
 *
 * API（材質檔名是 英數字-_ 加上 .material.json，可以放在一層子資料夾裡：metal/gold.material.json）：
 *   GET    /__material/files              → [{ name, size, mtime }]
 *   GET    /__material/files/<名稱>        檔案內容
 *   PUT    /__material/files/<名稱>        內容為材質檔（建立或覆蓋；檢查不通過時拒絕，回傳所有錯誤）
 *   DELETE /__material/files/<名稱>        （縮圖一起刪）
 *   POST   /__material/rename             { from, to, dryRun? } → { scenes }：改名，並把場景檔、預製物件裡引用舊路徑的地方
 *                                          一起改掉；dryRun 時只列出會改到的檔案
 *   GET    /__material/usage              → { [材質檔路徑]: [場景檔…] }：哪些場景、預製物件用到哪些材質檔
 *   GET    /__material/textures           → [{ path, size, width, height }]：public 裡可以當貼圖的圖片
 *   PUT    /__material/textures/[資料夾/]<檔名> 內容 { data: base64, overwrite? }：匯入圖片到 public/textures/（同名且沒有
 *                                          overwrite 時回 409）
 *   GET    /__material/models             → [{ path, size }]：public 裡的 .glb／.gltf（預覽用）
 *   GET    /__material/thumbs/<名稱>.png   縮圖（沒有時 404）
 *   PUT    /__material/thumbs/<名稱>.png   內容 { data: base64 }：存縮圖
 *
 * 縮圖存在 node_modules/.cache/hero-material/<專案>/（不在 public，發佈時不會帶到）。
 * 檔案改了（存檔或手動修改）會送出 Vite 的自訂事件 hero:file-changed { path: 'materials/brick.material.json' }，
 * 不整頁重新整理：遊戲與場景編輯器裡用到它的材質自動更新。
 */
import { promises as fs } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { MATERIAL_IMAGE, parseMaterialFile, stringifyMaterialFile } from '../src/render/materialFile';
import { exists, httpError, listFiles, readBody, sendError, sendJson } from './dev-http';
import { imageSize } from './png';

/** 材質檔名（可以有一層資料夾） */
const VALID = /^(?:[A-Za-z0-9_-]+\/)?[A-Za-z0-9_-]+\.material\.json$/;
const VALID_FILE = /^[A-Za-z0-9_-]+\.material\.json$/;
const VALID_FOLDER = /^[A-Za-z0-9_-]+$/;
/** 匯入的圖片檔名 */
const VALID_IMAGE = /^[A-Za-z0-9_.-]+\.(png|jpe?g|webp|avif|gif)$/i;
/** 材質檔最大 256KB */
const MAX_SIZE = 256 * 1024;
/** 匯入的圖片最大 32MB */
const MAX_IMAGE = 32 * 1024 * 1024;
/** 場景檔、預製物件 */
const SCENE_FILE = /\.(xml|json)$/i;
/** 模型 */
const MODEL = /\.(glb|gltf)$/i;
/** 場景檔裡引用材質檔的地方：任何引號裡以 .material.json 結尾的字串 */
const REF = /(["'])((?:\.\/|\/)?[^"'\s]+\.material\.json)\1/g;

/** 縮圖的快取資料夾 */
export const MATERIAL_THUMB_DIR = resolve(__dirname, '..', 'node_modules', '.cache', 'hero-material');

/** 場景檔文字裡引用的材質檔（相對 public） */
export function materialRefsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(REF)) out.add(m[2].replace(/^\.?\//, ''));
  return [...out];
}

/** 把場景檔文字裡引用 from 的地方換成 to（from、to 都是相對 public 的路徑） */
export function replaceMaterialRef(text: string, from: string, to: string): string {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`(["'])(?:\\./|/)?${escaped}\\1`, 'g'), `$1${to}$1`);
}

export function materialFilesPlugin(): Plugin {
  let publicDir = '';
  let dir = '';
  let thumbDir = '';
  const fileOf = (name: string) => {
    if (!VALID.test(name))
      throw httpError(400, `檔名「${name}」不合法：要是 英數字-_.material.json（可以有一層資料夾）`);
    return join(dir, name);
  };
  /** 縮圖檔（名稱先檢查過；子資料夾的 / 換成 __） */
  const thumbOf = (name: string) => {
    fileOf(name);
    return join(thumbDir, `${name.replace(/\//g, '__')}.png`);
  };
  const list = () => listFiles(dir, VALID_FILE, VALID_FOLDER);

  /** 走訪 public（最多 5 層），略過 . 開頭與 node_modules */
  const walk = async (test: (name: string) => boolean): Promise<string[]> => {
    const out: string[] = [];
    const visit = async (rel: string, depth: number) => {
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fs.readdir(join(publicDir, rel), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (depth < 5) await visit(path, depth + 1);
        } else if (e.isFile() && test(e.name)) out.push(path);
      }
    };
    await visit('', 0);
    return out.sort();
  };

  /** public/scenes、public/prefabs 裡的場景檔與預製物件（任何深度） */
  const sceneFiles = async (): Promise<string[]> =>
    (await walk((n) => SCENE_FILE.test(n))).filter(
      (p) => /^(scenes|prefabs|procgen)\//.test(p) && !p.endsWith('.material.json'),
    );

  const usage = async (): Promise<Record<string, string[]>> => {
    const out: Record<string, string[]> = {};
    for (const scene of await sceneFiles()) {
      const text = await fs.readFile(join(publicDir, scene), 'utf8');
      for (const ref of materialRefsIn(text)) (out[ref] ??= []).push(scene);
    }
    return out;
  };

  const textures = async () => {
    const out: { path: string; size: number; width: number; height: number }[] = [];
    for (const path of await walk((n) => MATERIAL_IMAGE.test(n))) {
      if (path.startsWith('atlases/')) continue;
      const file = join(publicDir, path);
      const st = await fs.stat(file);
      let size: { width: number; height: number } | null = null;
      const handle = await fs.open(file, 'r');
      try {
        const buf = Buffer.alloc(Math.min(st.size, 256 * 1024));
        await handle.read(buf, 0, buf.length, 0);
        size = imageSize(buf);
      } catch {
        // 讀不懂的檔頭：尺寸留 0
      } finally {
        await handle.close();
      }
      out.push({ path, size: st.size, width: size?.width ?? 0, height: size?.height ?? 0 });
    }
    return out;
  };

  const models = async () =>
    Promise.all(
      (await walk((n) => MODEL.test(n))).map(async (path) => ({
        path,
        size: (await fs.stat(join(publicDir, path))).size,
      })),
    );

  const readJsonBody = async (req: import('node:http').IncomingMessage, max: number) => {
    try {
      return JSON.parse(await readBody(req, max)) as Record<string, unknown>;
    } catch (error) {
      if ((error as { status?: number }).status) throw error;
      throw httpError(400, '不是 JSON');
    }
  };

  return {
    name: 'hero-material-files',
    apply: 'serve',
    configResolved(config) {
      publicDir = resolve(config.root, config.publicDir || 'public');
      dir = join(publicDir, 'materials');
      thumbDir = join(MATERIAL_THUMB_DIR, basename(resolve(config.root)));
    },
    // 存檔：通知開著的頁面，不要整頁重新整理
    handleHotUpdate(ctx) {
      if (!ctx.file.startsWith(dir + sep)) return;
      const rel = relative(dir, ctx.file).split(sep).join('/');
      if (!VALID.test(rel)) return;
      ctx.server.ws.send({ type: 'custom', event: 'hero:file-changed', data: { path: `materials/${rel}` } });
      return [];
    },
    configureServer(server) {
      server.middlewares.use('/__material', async (req, res) => {
        try {
          const path = new URL(req.url ?? '/', 'http://x').pathname;
          if (req.method === 'GET' && path === '/files') return sendJson(res, 200, await list());
          if (req.method === 'GET' && path === '/usage') return sendJson(res, 200, await usage());
          if (req.method === 'GET' && path === '/textures') return sendJson(res, 200, await textures());
          if (req.method === 'GET' && path === '/models') return sendJson(res, 200, await models());

          if (req.method === 'POST' && path === '/rename') {
            const body = await readJsonBody(req, 10_000);
            const fromName = String(body.from ?? '');
            const toName = String(body.to ?? '');
            const from = fileOf(fromName);
            const to = fileOf(toName);
            const fromUrl = `materials/${fromName}`;
            const toUrl = `materials/${toName}`;
            const scenes: string[] = [];
            for (const scene of await sceneFiles()) {
              const text = await fs.readFile(join(publicDir, scene), 'utf8');
              if (materialRefsIn(text).includes(fromUrl)) scenes.push(scene);
            }
            if (body.dryRun) return sendJson(res, 200, { scenes });
            if (from !== to) {
              if (await exists(fs, to)) throw httpError(409, `已經有 ${toName}，請換一個名稱`);
              await fs.mkdir(join(to, '..'), { recursive: true });
              await fs.rename(from, to);
              await fs.rename(thumbOf(fromName), thumbOf(toName)).catch(() => {});
            }
            for (const scene of scenes) {
              const file = join(publicDir, scene);
              const text = await fs.readFile(file, 'utf8');
              await fs.writeFile(file, replaceMaterialRef(text, fromUrl, toUrl), 'utf8');
            }
            return sendJson(res, 200, { ok: true, scenes, files: await list() });
          }

          const tex = /^\/textures\/((?:[^/]+\/)?[^/]+)$/.exec(path);
          if (tex && req.method === 'PUT') {
            const name = tex[1].split('/').map(decodeURIComponent).join('/');
            const [folder, base] = name.includes('/') ? name.split('/') : ['', name];
            if (!VALID_IMAGE.test(base) || (folder && !/^[A-Za-z0-9_-]+$/.test(folder)))
              throw httpError(
                400,
                `檔名「${name}」不合法：要是 英數字-_. 加上 .png、.jpg、.webp、.avif、.gif（可以有一層資料夾）`,
              );
            const body = await readJsonBody(req, MAX_IMAGE * 1.4);
            if (typeof body.data !== 'string') throw httpError(400, '缺少 data（檔案的 base64）');
            const bytes = Buffer.from(body.data, 'base64');
            if (!bytes.length || bytes.length > MAX_IMAGE) throw httpError(400, '圖片是空的或超過 32MB');
            const file = join(publicDir, 'textures', name);
            if (!body.overwrite && (await exists(fs, file))) throw httpError(409, `已經有 textures/${name}`);
            await fs.mkdir(dirname(file), { recursive: true });
            await fs.writeFile(file, bytes);
            return sendJson(res, 200, { ok: true, path: `textures/${name}` });
          }

          const thumb = /^\/thumbs\/(.+)\.png$/.exec(path);
          if (thumb) {
            const file = thumbOf(decodeURIComponent(thumb[1]));
            if (req.method === 'GET') {
              const bytes = await fs.readFile(file);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'image/png');
              res.setHeader('Cache-Control', 'no-store');
              return res.end(bytes);
            }
            if (req.method === 'PUT') {
              const body = await readJsonBody(req, 2 * 1024 * 1024);
              if (typeof body.data !== 'string') throw httpError(400, '缺少 data（PNG 的 base64）');
              await fs.mkdir(thumbDir, { recursive: true });
              await fs.writeFile(file, Buffer.from(body.data, 'base64'));
              return sendJson(res, 200, { ok: true });
            }
          }

          const m = /^\/files\/(.+)$/.exec(path);
          if (m) {
            const name = decodeURIComponent(m[1]);
            const file = fileOf(name);
            if (req.method === 'GET') {
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.setHeader('Cache-Control', 'no-store');
              return res.end(await fs.readFile(file, 'utf8'));
            }
            if (req.method === 'PUT') {
              let text: string;
              try {
                text = stringifyMaterialFile(parseMaterialFile(await readBody(req, MAX_SIZE)));
              } catch (error) {
                throw httpError(400, `不是正確的材質檔：${(error as Error).message}`);
              }
              await fs.mkdir(join(file, '..'), { recursive: true });
              await fs.writeFile(file, text, 'utf8');
              return sendJson(res, 200, { ok: true, files: await list() });
            }
            if (req.method === 'DELETE') {
              await fs.unlink(file);
              await fs.unlink(thumbOf(name)).catch(() => {});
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
