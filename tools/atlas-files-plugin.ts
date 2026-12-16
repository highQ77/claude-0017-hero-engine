/**
 * 開發伺服器外掛：圖集編輯器讀寫 public/atlases/*.atlas.json，引擎拿圖集的設定（動畫、九宮格、中心點、格子圖）。
 * 只在開發伺服器（node hero dev）時有作用；打包見 atlas-build-plugin.ts。
 *
 * API：
 *   GET    /__atlas/files                 圖集清單 [{ name, title, images, error? }]
 *   GET    /__atlas/files/<名稱>           讀（<名稱> 是檔名去掉 .atlas.json）
 *   PUT    /__atlas/files/<名稱>           寫（不是正確的設定檔會拒絕）
 *   DELETE /__atlas/files/<名稱>
 *   POST   /__atlas/rename                { from, to }
 *   GET    /__atlas/images                public 裡的圖片 [{ path, width, height, size, mtime, atlas }]（讀檔頭，不解碼）
 *   POST   /__atlas/usage                 { images: [...] } → { usage: { 圖片: [{ file, line, kind }] }, dynamicPrefixes }
 *   GET    /__atlas/runtime               引擎用的設定（AtlasData，沒有頁面）；?simulate=1 時先打包，連頁面一起（模擬打包後）
 *   POST   /__atlas/build                 { only?: [名稱] } 試打包 → { reports, pages: [{ url, width, height }], data }
 *   GET    /__atlas/pages/<檔名>           試打包、模擬產生的頁面（只在記憶體裡）
 *   GET    /__atlas/report[?project=]     上次 node hero build 的報告＋文字（lines）；沒有時 404
 *
 * 圖集設定檔改了會送出 hero:file-changed { path: 'atlases/ui.atlas.json' }（引擎重新拿設定，不整頁重新整理）。
 */
import { promises as fs } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { atlasImages, checkAtlasFile, parseAtlasFile, stringifyAtlasFile } from '../src/core/atlasFile';
import {
  ATLAS_FILE,
  atlasSettingsData,
  buildAtlases,
  formatAtlasReport,
  listPublicImages,
  readAtlasEntries,
} from './atlas-build';
import { ATLAS_CACHE_DIR, type AtlasBuildReportFile, atlasReportFile } from './atlas-build-plugin';
import { scanImageUsage } from './atlas-usage';
import { exists, httpError, readBody, sendError, sendJson } from './dev-http';
import { imageSize } from './png';

const VALID_NAME = /^[A-Za-z0-9_-]+$/;
const MAX_SIZE = 2 * 1024 * 1024;
/** 試打包的頁面網址開頭 */
const PAGE_PREFIX = '/__atlas/pages/';

export function atlasFilesPlugin(): Plugin {
  let publicDir = '';
  let projectDir = '';
  let dir = '';
  /** 試打包、模擬產生的頁面（檔名 → PNG） */
  const pages = new Map<string, Buffer>();
  const fileOf = (name: string) => {
    if (!VALID_NAME.test(name)) throw httpError(400, `圖集名稱「${name}」不合法：只能用英數字、-、_`);
    return join(dir, `${name}.atlas.json`);
  };
  const list = async () =>
    (await readAtlasEntries(publicDir)).map((e) => ({
      name: e.name,
      title: e.file?.name ?? e.name,
      images: e.file?.images ?? [],
      ...(e.error ? { error: e.error } : {}),
    }));
  /** 圖片清單（尺寸讀檔頭） */
  const images = async () => {
    const entries = await readAtlasEntries(publicDir);
    const paths = await listPublicImages(publicDir);
    const owner = new Map<string, string>();
    for (const e of entries) {
      if (!e.file) continue;
      for (const p of atlasImages(e.file, paths)) if (!owner.has(p)) owner.set(p, e.name);
      for (const s of Object.keys(e.file.sheets ?? {})) if (!owner.has(s)) owner.set(s, e.name);
    }
    const out = [];
    for (const p of paths) {
      const file = join(publicDir, p);
      const st = await fs.stat(file);
      let size: { width: number; height: number } | null = null;
      if (!p.endsWith('.svg')) {
        const handle = await fs.open(file, 'r');
        try {
          const buf = Buffer.alloc(Math.min(st.size, 256 * 1024));
          await handle.read(buf, 0, buf.length, 0);
          size = imageSize(buf);
        } finally {
          await handle.close();
        }
      }
      out.push({
        path: p,
        width: size?.width ?? 0,
        height: size?.height ?? 0,
        size: st.size,
        mtime: st.mtimeMs,
        atlas: owner.get(p) ?? null,
      });
    }
    return out;
  };
  /** 打包（記住頁面，給 /pages/ 用） */
  const build = async (only?: string[]) => {
    const r = await buildAtlases(publicDir, { pagePrefix: PAGE_PREFIX, cacheDir: ATLAS_CACHE_DIR, only });
    for (const p of r.pages) pages.set(p.fileName, p.png);
    // 只留最近的 64 頁（試打包會一直產生新的）
    while (pages.size > 64) pages.delete(pages.keys().next().value as string);
    return r;
  };

  return {
    name: 'hero-atlas-files',
    apply: 'serve',
    configResolved(config) {
      publicDir = resolve(config.root, config.publicDir || 'public');
      projectDir = config.root;
      dir = join(publicDir, 'atlases');
    },
    handleHotUpdate(ctx) {
      if (!ctx.file.startsWith(dir + sep) || !ATLAS_FILE.test(basename(ctx.file))) return;
      const path = relative(publicDir, ctx.file).split(sep).join('/');
      ctx.server.ws.send({ type: 'custom', event: 'hero:file-changed', data: { path } });
      return [];
    },
    configureServer(server) {
      server.middlewares.use('/__atlas', async (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://x');
          const path = url.pathname;
          if (req.method === 'GET' && path === '/files') return sendJson(res, 200, await list());
          if (req.method === 'GET' && path === '/images') return sendJson(res, 200, await images());
          if (req.method === 'POST' && path === '/usage') {
            const body = JSON.parse(await readBody(req, MAX_SIZE)) as { images?: unknown };
            const list = Array.isArray(body.images)
              ? body.images.filter((s): s is string => typeof s === 'string')
              : [];
            const scan = await scanImageUsage(projectDir, publicDir, list);
            return sendJson(res, 200, { usage: Object.fromEntries(scan.usage), dynamicPrefixes: scan.dynamicPrefixes });
          }
          if (req.method === 'GET' && path === '/runtime') {
            res.setHeader('Cache-Control', 'no-store');
            if (url.searchParams.get('simulate') === '1') return sendJson(res, 200, (await build()).data);
            return sendJson(
              res,
              200,
              atlasSettingsData(await readAtlasEntries(publicDir), await listPublicImages(publicDir)),
            );
          }
          if (req.method === 'POST' && path === '/build') {
            const body = JSON.parse((await readBody(req, MAX_SIZE)) || '{}') as { only?: unknown };
            const only = Array.isArray(body.only)
              ? body.only.filter((s): s is string => typeof s === 'string')
              : undefined;
            const r = await build(only);
            return sendJson(res, 200, {
              reports: r.reports,
              pages: r.data.pages,
              data: r.data,
            });
          }
          const page = /^\/pages\/([^/]+\.png)$/.exec(path);
          if (page && req.method === 'GET') {
            const png = pages.get(decodeURIComponent(page[1]));
            if (!png) throw httpError(404, '沒有這一頁（重新試打包）');
            res.statusCode = 200;
            res.setHeader('Content-Type', 'image/png');
            res.setHeader('Cache-Control', 'no-store');
            return res.end(png);
          }
          if (req.method === 'GET' && path === '/report') {
            // ?project=名稱：別的專案的報告（打包工具頁可以選專案）
            const project = url.searchParams.get('project') || basename(projectDir);
            if (!/^[\w.-]+$/.test(project)) throw httpError(400, '專案名稱不對');
            const file = atlasReportFile(project);
            if (!(await exists(fs, file))) throw httpError(404, '還沒打包過');
            const report = JSON.parse(await fs.readFile(file, 'utf8')) as AtlasBuildReportFile;
            return sendJson(res, 200, { ...report, lines: report.reports.flatMap((r) => formatAtlasReport(r)) });
          }
          if (req.method === 'POST' && path === '/rename') {
            const body = JSON.parse(await readBody(req, MAX_SIZE)) as { from?: string; to?: string };
            const from = fileOf(String(body.from ?? ''));
            const to = fileOf(String(body.to ?? ''));
            if (await exists(fs, to)) throw httpError(409, `已經有圖集 ${body.to}`);
            await fs.rename(from, to);
            return sendJson(res, 200, { ok: true, files: await list() });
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
              const text = await readBody(req, MAX_SIZE);
              let data: unknown;
              try {
                data = JSON.parse(text);
              } catch (error) {
                throw httpError(400, `不是 JSON：${(error as Error).message}`);
              }
              const issues = checkAtlasFile(data);
              if (issues.length)
                throw httpError(400, `圖集設定檔有錯誤：${issues.map((i) => `${i.path}：${i.message}`).join('；')}`);
              await fs.mkdir(dir, { recursive: true });
              await fs.writeFile(file, stringifyAtlasFile(parseAtlasFile(data)), 'utf8');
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
