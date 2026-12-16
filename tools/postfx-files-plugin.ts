/**
 * 開發伺服器外掛：後製編輯器讀寫專案 public/postfx 裡的後製預設檔（*.postfx.json）與 LUT（public/postfx/luts）。
 * 檔案格式見 src/postfx/postfxFile.ts；遊戲用 postfx.apply('postfx/名稱.postfx.json') 或場景設定 <postfx src> 使用。
 * 只在開發伺服器（node hero dev）時有作用；檔案在 public/ 裡，會照常發佈。
 *
 * API（預設檔名是 英數字-_ 加上 .postfx.json）：
 *   GET    /__postfx/files              → [{ name, size, mtime }]
 *   GET    /__postfx/files/<名稱>        檔案內容
 *   PUT    /__postfx/files/<名稱>        內容為預設檔（建立或覆蓋；檢查不通過時拒絕，回傳所有錯誤）
 *   DELETE /__postfx/files/<名稱>
 *   POST   /__postfx/rename             { from, to, dryRun? } → { scenes }：改名，並把場景檔、預製物件裡引用舊路徑的地方
 *                                        （<postfx src>、PostFxVolume 的 preset）一起改掉；dryRun 時只列出會改到的檔案
 *   GET    /__postfx/usage              → { [預設檔路徑]: [場景檔…] }：哪些場景、預製物件用到哪些預設檔
 *   GET    /__postfx/luts               → [{ name, size, mtime }]：public/postfx/luts 裡的 .cube、.png
 *   PUT    /__postfx/luts/<檔名>         內容 { data: base64 }（.lut.png 或 .cube；同名時覆蓋）
 *   DELETE /__postfx/luts/<檔名>
 *   GET    /__postfx/effects            → [{ path, name }]：public/shaders 裡的全螢幕效果節點圖（有 Effect Output 的）
 *   GET    /__postfx/scenes             → [{ path }]：public/scenes 裡的場景檔（預覽用）
 *   GET    /__postfx/panoramas          → [{ path, size }]：public 裡可以當天空的全景圖（.hdr，以及檔名或資料夾有
 *                                        sky／hdri／panorama 的 .jpg／.png／.webp）：真實光影的 skyMode 'hdr' 用
 *   PUT    /__postfx/probes/<名稱>       內容為光照探針檔（.probes.json，存在 public/probes；場景編輯器烘焙後存）
 *
 * 後製預設檔也可以帶 environment（真實光影），這時是「外觀預設檔」：後製與光線一起換。
 *
 * 檔案改了（存檔或手動修改）會送出 Vite 的自訂事件 hero:file-changed { path: 'postfx/night.postfx.json' }，
 * 不整頁重新整理：遊戲裡的後製外掛收到後重新套用。
 */
import { promises as fs } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { parsePostFxFile, stringifyPostFxFile } from '../src/postfx/postfxFile';
import { checkLightProbeFile } from '../src/render/lightProbeFile';
import { httpError, listFiles, readBody, sendError, sendJson } from './dev-http';

/** 預設檔名 */
const VALID = /^[A-Za-z0-9_-]+\.postfx\.json$/;
/** LUT 檔名 */
const VALID_LUT = /^[A-Za-z0-9_-]+(\.lut\.png|\.png|\.cube)$/i;
/** 預設檔最大 1MB */
const MAX_SIZE = 1024 * 1024;
/** LUT 最大 8MB（64³ 的 .cube 約 7MB） */
const MAX_LUT = 8 * 1024 * 1024;
/** 場景檔、預製物件 */
const SCENE_FILE = /\.(xml|json)$/i;
/** 光照探針檔名 */
const VALID_PROBES = /^[A-Za-z0-9_-]+\.probes\.json$/;
/** 探針檔最大 8MB */
const MAX_PROBES = 8 * 1024 * 1024;
/** 全景圖：.hdr，或名稱裡有 sky／hdri／panorama 的圖片 */
const PANORAMA = /\.hdr$/i;
const PANORAMA_IMAGE = /\.(jpe?g|png|webp)$/i;
const PANORAMA_HINT = /sky|hdri|panorama|environment/i;

export function postfxFilesPlugin(): Plugin {
  let publicDir = '';
  let dir = '';
  let lutDir = '';
  const fileOf = (name: string) => {
    if (!VALID.test(name)) throw httpError(400, `檔名「${name}」不合法：要是 英數字-_.postfx.json`);
    return join(dir, name);
  };
  const lutOf = (name: string) => {
    if (!VALID_LUT.test(name)) throw httpError(400, `檔名「${name}」不合法：要是 英數字-_ 加上 .lut.png 或 .cube`);
    return join(lutDir, name);
  };
  const list = () => listFiles(dir, VALID);
  const listLuts = () => listFiles(lutDir, VALID_LUT);

  /** public/scenes、public/prefabs 裡的場景檔（最多一層資料夾）：相對 public 的路徑 */
  const sceneFiles = async (): Promise<string[]> => {
    const out: string[] = [];
    for (const top of ['scenes', 'prefabs']) {
      const entries = await listFiles(join(publicDir, top), SCENE_FILE, /^[^.]/);
      for (const e of entries) out.push(`${top}/${e.name}`);
    }
    return out;
  };

  /** 場景檔裡引用預設檔的地方（<postfx src="…">、"src": "…"、preset="…"） */
  const refsIn = (text: string): string[] => {
    const out = new Set<string>();
    for (const m of text.matchAll(/(?:src|preset)\s*=\s*"([^"]+\.postfx\.json)"/g)) out.add(m[1]);
    for (const m of text.matchAll(/"(?:src|preset)"\s*:\s*"([^"]+\.postfx\.json)"/g)) out.add(m[1]);
    return [...out];
  };

  const usage = async (): Promise<Record<string, string[]>> => {
    const out: Record<string, string[]> = {};
    for (const scene of await sceneFiles()) {
      const text = await fs.readFile(join(publicDir, scene), 'utf8');
      for (const ref of refsIn(text)) (out[ref.replace(/^\.?\//, '')] ??= []).push(scene);
    }
    return out;
  };

  /** public 裡的全景圖（最多 4 層資料夾） */
  const panoramas = async (): Promise<{ path: string; size: number }[]> => {
    const out: { path: string; size: number }[] = [];
    const walk = async (rel: string, depth: number) => {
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
          if (depth < 4) await walk(path, depth + 1);
        } else if (
          (PANORAMA.test(e.name) && !/lightmap/i.test(e.name)) ||
          (PANORAMA_IMAGE.test(e.name) && PANORAMA_HINT.test(path))
        )
          out.push({ path, size: (await fs.stat(join(publicDir, path))).size });
      }
    };
    await walk('', 0);
    return out.sort((a, b) => a.path.localeCompare(b.path));
  };

  /** 全螢幕效果的節點圖（public/shaders/*.shader.json，有 Effect Output 節點的） */
  const effects = async () => {
    const out: { path: string; name: string }[] = [];
    for (const e of await listFiles(join(publicDir, 'shaders'), /\.shader\.json$/, /^[^.]/)) {
      try {
        const data = JSON.parse(await fs.readFile(join(publicDir, 'shaders', e.name), 'utf8')) as {
          graph?: { nodes?: { type?: string }[] };
        };
        if (data.graph?.nodes?.some((n) => n.type === 'effectOutput'))
          out.push({
            path: `shaders/${e.name}`,
            name: e.name
              .split('/')
              .pop()!
              .replace(/\.shader\.json$/, ''),
          });
      } catch {
        // 讀不懂的檔案略過
      }
    }
    return out;
  };

  return {
    name: 'hero-postfx-files',
    apply: 'serve',
    configResolved(config) {
      publicDir = resolve(config.root, config.publicDir || 'public');
      dir = join(publicDir, 'postfx');
      lutDir = join(dir, 'luts');
    },
    // 存檔：通知開著的頁面，不要整頁重新整理
    handleHotUpdate(ctx) {
      // 光照探針檔：烘焙後存檔，開著的遊戲重新載入
      if (ctx.file.startsWith(join(publicDir, 'probes') + sep) && VALID_PROBES.test(ctx.file.split(sep).pop() ?? '')) {
        const path = relative(publicDir, ctx.file).split(sep).join('/');
        ctx.server.ws.send({ type: 'custom', event: 'hero:file-changed', data: { path } });
        return [];
      }
      if (!ctx.file.startsWith(dir + sep)) return;
      const rel = relative(dir, ctx.file).split(sep).join('/');
      if (!VALID.test(rel) && !(rel.startsWith('luts/') && VALID_LUT.test(rel.slice(5)))) return;
      const path = relative(publicDir, ctx.file).split(sep).join('/');
      ctx.server.ws.send({ type: 'custom', event: 'hero:file-changed', data: { path } });
      return [];
    },
    configureServer(server) {
      server.middlewares.use('/__postfx', async (req, res) => {
        try {
          const path = new URL(req.url ?? '/', 'http://x').pathname;
          if (req.method === 'GET' && path === '/files') return sendJson(res, 200, await list());
          if (req.method === 'GET' && path === '/luts') return sendJson(res, 200, await listLuts());
          if (req.method === 'GET' && path === '/usage') return sendJson(res, 200, await usage());
          if (req.method === 'GET' && path === '/effects') return sendJson(res, 200, await effects());
          if (req.method === 'GET' && path === '/scenes')
            return sendJson(
              res,
              200,
              (await sceneFiles()).filter((p) => p.startsWith('scenes/')).map((p) => ({ path: p })),
            );
          if (req.method === 'GET' && path === '/panoramas') return sendJson(res, 200, await panoramas());
          const probes = /^\/probes\/([^/]+)$/.exec(path);
          if (probes && req.method === 'PUT') {
            const name = decodeURIComponent(probes[1]);
            if (!VALID_PROBES.test(name)) throw httpError(400, `檔名「${name}」不合法：要是 英數字-_.probes.json`);
            let data: unknown;
            try {
              data = JSON.parse(await readBody(req, MAX_PROBES));
            } catch {
              throw httpError(400, '不是 JSON');
            }
            const errors = checkLightProbeFile(data);
            if (errors.length) throw httpError(400, `不是正確的探針檔：${errors.join('；')}`);
            await fs.mkdir(join(publicDir, 'probes'), { recursive: true });
            await fs.writeFile(join(publicDir, 'probes', name), `${JSON.stringify(data)}\n`, 'utf8');
            return sendJson(res, 200, { ok: true, path: `probes/${name}` });
          }
          if (req.method === 'POST' && path === '/rename') {
            const body = JSON.parse(await readBody(req, 10_000)) as { from?: string; to?: string; dryRun?: boolean };
            const from = fileOf(String(body.from ?? ''));
            const to = fileOf(String(body.to ?? ''));
            const fromUrl = `postfx/${body.from}`;
            const toUrl = `postfx/${body.to}`;
            const scenes: string[] = [];
            for (const scene of await sceneFiles()) {
              const text = await fs.readFile(join(publicDir, scene), 'utf8');
              if (refsIn(text).some((r) => r.replace(/^\.?\//, '') === fromUrl)) scenes.push(scene);
            }
            if (body.dryRun) return sendJson(res, 200, { scenes });
            if (from !== to) {
              try {
                await fs.access(to);
                throw httpError(409, `已經有 ${body.to}，請換一個名稱`);
              } catch (error) {
                if ((error as { status?: number }).status) throw error;
              }
              await fs.rename(from, to);
            }
            const escaped = fromUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const pattern = new RegExp(
              `((?:src|preset)\\s*=\\s*"|"(?:src|preset)"\\s*:\\s*")(?:\\./|/)?${escaped}"`,
              'g',
            );
            for (const scene of scenes) {
              const file = join(publicDir, scene);
              const text = await fs.readFile(file, 'utf8');
              await fs.writeFile(file, text.replace(pattern, `$1${toUrl}"`), 'utf8');
            }
            return sendJson(res, 200, { ok: true, scenes, files: await list() });
          }
          const lut = /^\/luts\/([^/]+)$/.exec(path);
          if (lut) {
            const file = lutOf(decodeURIComponent(lut[1]));
            if (req.method === 'PUT') {
              const body = JSON.parse(await readBody(req, MAX_LUT * 1.4)) as { data?: unknown };
              if (typeof body.data !== 'string') throw httpError(400, '缺少 data（檔案的 base64）');
              const bytes = Buffer.from(body.data, 'base64');
              if (!bytes.length || bytes.length > MAX_LUT) throw httpError(400, 'LUT 是空的或超過 8MB');
              await fs.mkdir(lutDir, { recursive: true });
              await fs.writeFile(file, bytes);
              return sendJson(res, 200, { ok: true, luts: await listLuts() });
            }
            if (req.method === 'DELETE') {
              await fs.unlink(file);
              return sendJson(res, 200, { ok: true, luts: await listLuts() });
            }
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
                text = stringifyPostFxFile(parsePostFxFile(await readBody(req, MAX_SIZE)));
              } catch (error) {
                throw httpError(400, `不是正確的後製預設檔：${(error as Error).message}`);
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
