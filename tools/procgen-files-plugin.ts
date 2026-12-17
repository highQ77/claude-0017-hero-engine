/**
 * 開發伺服器外掛：程序生成工具讀寫 public/procgen/*.procgen.json，烘焙的檔案（預製物件、.mesh.bin、資料檔）寫進 public。
 * 只在開發伺服器（node hero dev）時有作用。生成與建造在瀏覽器（編輯器）裡做，這裡只負責寫檔。
 *
 * API：
 *   GET    /__procgen/files                  生成設定清單 [{ name, title, generator, error? }]
 *   GET    /__procgen/files/<名稱>            讀（<名稱> 是檔名去掉 .procgen.json）
 *   PUT    /__procgen/files/<名稱>            寫（不是正確的設定檔會拒絕）
 *   DELETE /__procgen/files/<名稱>            刪除設定檔（?outputs=1 時連烘焙出來的檔案一起刪）
 *   POST   /__procgen/rename                 { from, to }：改名；用預設輸出位置的，烘焙的檔案跟著改名、引用跟著改
 *   POST   /__procgen/bake                   { name, meshes, files: [{ path, text } | { path, base64 }], scene?: { path, text, create } }
 *                                            寫檔；刪掉 meshes 資料夾裡這次沒有的舊檔 → { written, removed }
 *   GET    /__procgen/prefabs                public 裡的預製物件 [路徑]（外觀選預製物件用）
 *   GET    /__procgen/terrains               public 裡的地形檔案 [路徑]（terrain 參數用；不含烘焙出來的 procgen/）
 *   GET    /__procgen/exists?path=…           { exists }（場景已經有了就不建立）
 *
 * 設定檔改了會送出 hero:file-changed { path: 'procgen/x.procgen.json' }。
 */
import { promises as fs } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { exists, httpError, readBody, sendError, sendJson } from './dev-http';

const VALID_NAME = /^[A-Za-z0-9_-]+$/;
const FILE = /\.procgen\.json$/;
/** 烘焙可以寫的檔案種類（.png：讓路後的地形的高度圖、貼圖混合、植被密度） */
const BAKE_EXT = /\.(xml|json|mesh\.bin|png)$/;
const MAX_SIZE = 2 * 1024 * 1024;
const MAX_BAKE = 128 * 1024 * 1024;

/** public 裡的相對路徑 → 絕對路徑（不能跑出 public） */
export function publicPath(publicDir: string, path: string): string {
  if (
    typeof path !== 'string' ||
    !path ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.split('/').includes('..')
  )
    throw httpError(400, `路徑不合法：${path}`);
  const full = resolve(publicDir, path);
  if (!full.startsWith(publicDir + sep)) throw httpError(400, `路徑不合法：${path}`);
  return full;
}

/** 烘焙要寫的檔案 */
export interface BakeRequest {
  /** 網格與資料檔的資料夾（相對於 public，結尾是 /）：這裡面這次沒寫到的 .mesh.bin、.json、.png 會刪掉 */
  meshes: string;
  /** 檔案 */
  files: { path: string; text?: string; base64?: string }[];
  /** 場景：create 時只有不存在才建立；否則覆蓋（編輯器已經合併好場景設定） */
  scene?: { path: string; text: string; create?: boolean };
}

/**
 * 寫烘焙的檔案（外掛與測試共用）
 * @param publicDir 專案的 public 資料夾
 * @param req 要寫的檔案
 */
export async function writeBake(
  publicDir: string,
  req: BakeRequest,
): Promise<{ written: string[]; removed: string[] }> {
  if (typeof req.meshes !== 'string' || !req.meshes.endsWith('/'))
    throw httpError(400, 'meshes 要是資料夾（結尾是 /）');
  const meshDir = publicPath(publicDir, req.meshes.slice(0, -1));
  if (!Array.isArray(req.files)) throw httpError(400, 'files 要是陣列');
  const written: string[] = [];
  const keep = new Set<string>();
  for (const f of req.files) {
    if (!BAKE_EXT.test(f.path)) throw httpError(400, `不能寫這種檔案：${f.path}`);
    const full = publicPath(publicDir, f.path);
    const data =
      typeof f.base64 === 'string'
        ? Buffer.from(f.base64, 'base64')
        : typeof f.text === 'string'
          ? Buffer.from(f.text, 'utf8')
          : null;
    if (!data) throw httpError(400, `${f.path} 沒有內容`);
    await fs.mkdir(dirname(full), { recursive: true });
    // 內容一樣就不寫（不觸發不必要的重新整理）
    const old = await fs.readFile(full).catch(() => null);
    if (!old?.equals(data)) await fs.writeFile(full, data);
    written.push(f.path);
    keep.add(full);
  }
  if (req.scene) {
    if (!/\.(xml|json)$/.test(req.scene.path)) throw httpError(400, `場景要是 .xml 或 .json：${req.scene.path}`);
    const full = publicPath(publicDir, req.scene.path);
    if (!(req.scene.create && (await exists(fs, full)))) {
      await fs.mkdir(dirname(full), { recursive: true });
      await fs.writeFile(full, req.scene.text, 'utf8');
      written.push(req.scene.path);
    }
  }
  // 清掉舊的網格與資料檔
  const removed: string[] = [];
  const names = await fs.readdir(meshDir).catch(() => [] as string[]);
  for (const name of names) {
    const full = join(meshDir, name);
    if (!/\.(mesh\.bin|json|png)$/.test(name) || keep.has(full)) continue;
    await fs.unlink(full);
    removed.push(relative(publicDir, full).split(sep).join('/'));
  }
  return { written, removed };
}

/** public 裡的檔案（遞迴；略過 . 開頭） */
async function walk(dir: string, test: RegExp, base = dir): Promise<string[]> {
  const out: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(full, test, base)));
    else if (test.test(e.name)) out.push(relative(base, full).split(sep).join('/'));
  }
  return out.sort();
}

export function procgenFilesPlugin(): Plugin {
  let publicDir = '';
  let dir = '';
  const fileOf = (name: string) => {
    if (!VALID_NAME.test(name)) throw httpError(400, `名稱「${name}」不合法：只能用英數字、-、_`);
    return join(dir, `${name}.procgen.json`);
  };
  const list = async () => {
    const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((n) => FILE.test(n)).sort();
    return Promise.all(
      names.map(async (file) => {
        const name = file.replace(FILE, '');
        try {
          const data = JSON.parse(await fs.readFile(join(dir, file), 'utf8')) as { name?: string; generator?: string };
          return { name, title: data.name ?? name, generator: data.generator ?? '' };
        } catch (error) {
          return { name, title: name, generator: '', error: (error as Error).message };
        }
      }),
    );
  };
  /** 檢查設定檔的基本格式（生成器的參數由編輯器檢查） */
  const check = (data: unknown) => {
    const d = data as Record<string, unknown> | null;
    if (!d || typeof d !== 'object' || d.format !== 'hero-procgen')
      throw httpError(400, '不是生成設定檔（format 要是 "hero-procgen"）');
    if (typeof d.generator !== 'string' || !d.generator) throw httpError(400, '要寫 generator');
    if (!(typeof d.seed === 'string' || typeof d.seed === 'number')) throw httpError(400, 'seed 要是數字或文字');
    const out = d.output as Record<string, unknown> | undefined;
    if (out) for (const v of Object.values(out)) if (typeof v === 'string') publicPath(publicDir, v.replace(/\/$/, ''));
  };
  /** 預設的輸出位置 */
  const outputs = (name: string, data: { output?: { prefab?: string; meshes?: string } }) => ({
    prefab: data.output?.prefab ?? `prefabs/procgen/${name}.xml`,
    meshes: data.output?.meshes ?? `procgen/${name}/`,
    defaultPrefab: !data.output?.prefab,
    defaultMeshes: !data.output?.meshes,
  });

  return {
    name: 'hero-procgen-files',
    apply: 'serve',
    configResolved(config) {
      publicDir = resolve(config.root, config.publicDir || 'public');
      dir = join(publicDir, 'procgen');
    },
    handleHotUpdate(ctx) {
      if (!ctx.file.startsWith(dir + sep) || !FILE.test(basename(ctx.file))) return;
      const path = relative(publicDir, ctx.file).split(sep).join('/');
      ctx.server.ws.send({ type: 'custom', event: 'hero:file-changed', data: { path } });
      return [];
    },
    configureServer(server) {
      server.middlewares.use('/__procgen', async (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://x');
          const path = url.pathname;
          if (req.method === 'GET' && path === '/files') return sendJson(res, 200, await list());
          if (req.method === 'GET' && path === '/prefabs')
            return sendJson(
              res,
              200,
              await walk(publicDir, /\.(xml|json)$/).then((all) => all.filter((p) => p.startsWith('prefabs/'))),
            );
          if (req.method === 'GET' && path === '/terrains')
            return sendJson(
              res,
              200,
              await walk(publicDir, /\.terrain\.json$/).then((all) => all.filter((p) => !p.startsWith('procgen/'))),
            );
          if (req.method === 'GET' && path === '/exists') {
            const p = url.searchParams.get('path') ?? '';
            return sendJson(res, 200, { exists: await exists(fs, publicPath(publicDir, p)) });
          }
          if (req.method === 'POST' && path === '/bake') {
            const body = JSON.parse(await readBody(req, MAX_BAKE)) as BakeRequest;
            return sendJson(res, 200, await writeBake(publicDir, body));
          }
          if (req.method === 'POST' && path === '/rename') {
            const body = JSON.parse(await readBody(req, MAX_SIZE)) as { from?: string; to?: string };
            const from = String(body.from ?? '');
            const to = String(body.to ?? '');
            const src = fileOf(from);
            const dst = fileOf(to);
            if (await exists(fs, dst)) throw httpError(409, `已經有 ${to}`);
            const data = JSON.parse(await fs.readFile(src, 'utf8'));
            const a = outputs(from, data);
            const b = outputs(to, data);
            await fs.rename(src, dst);
            // 用預設輸出位置的：烘焙的檔案跟著改名，引用（場景、預製物件裡的路徑）跟著改
            const replace: [string, string][] = [];
            if (a.defaultMeshes && (await exists(fs, publicPath(publicDir, a.meshes.slice(0, -1))))) {
              await fs.mkdir(dirname(publicPath(publicDir, b.meshes.slice(0, -1))), { recursive: true });
              await fs.rename(
                publicPath(publicDir, a.meshes.slice(0, -1)),
                publicPath(publicDir, b.meshes.slice(0, -1)),
              );
              replace.push([a.meshes, b.meshes]);
            }
            if (a.defaultPrefab && (await exists(fs, publicPath(publicDir, a.prefab)))) {
              await fs.rename(publicPath(publicDir, a.prefab), publicPath(publicDir, b.prefab));
              replace.push([a.prefab, b.prefab]);
            }
            const changed: string[] = [];
            if (replace.length)
              for (const p of await walk(publicDir, /\.(xml|json)$/)) {
                if (p.startsWith('procgen/') && p.endsWith('.json') && !FILE.test(p)) continue;
                const full = join(publicDir, p);
                const text = await fs.readFile(full, 'utf8');
                let next = text;
                for (const [x, y] of replace) next = next.split(x).join(y);
                if (next !== text) {
                  await fs.writeFile(full, next, 'utf8');
                  changed.push(p);
                }
              }
            return sendJson(res, 200, { ok: true, changed, files: await list() });
          }
          const m = /^\/files\/([^/]+)$/.exec(path);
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
              const text = await readBody(req, MAX_SIZE);
              let data: unknown;
              try {
                data = JSON.parse(text);
              } catch (error) {
                throw httpError(400, `不是 JSON：${(error as Error).message}`);
              }
              check(data);
              await fs.mkdir(dir, { recursive: true });
              await fs.writeFile(file, text.endsWith('\n') ? text : `${text}\n`, 'utf8');
              return sendJson(res, 200, { ok: true, files: await list() });
            }
            if (req.method === 'DELETE') {
              const removed: string[] = [];
              if (url.searchParams.get('outputs') === '1') {
                const data = JSON.parse(await fs.readFile(file, 'utf8'));
                const o = outputs(name, data);
                const prefab = publicPath(publicDir, o.prefab);
                if (await exists(fs, prefab)) {
                  await fs.unlink(prefab);
                  removed.push(o.prefab);
                }
                const meshes = publicPath(publicDir, o.meshes.slice(0, -1));
                if (await exists(fs, meshes)) {
                  await fs.rm(meshes, { recursive: true });
                  removed.push(o.meshes);
                }
              }
              await fs.unlink(file);
              return sendJson(res, 200, { ok: true, removed, files: await list() });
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
