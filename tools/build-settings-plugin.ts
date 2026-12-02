/**
 * 建置與發布設定（projects/<專案>/build.json，格式在 tools/build-settings.js）：
 *
 * 開發伺服器（建置設定編輯器 /build-editor.html 用）：
 *   GET  /__build-settings?project=名稱     → 設定、檢查結果、專案裡的圖片、簽章設定的狀態（不回傳密碼）
 *   POST /__build-settings                   { project, settings }：檢查後寫進 build.json
 *   GET  /__build-settings/file?project=&name=  專案資料夾裡的圖片（圖示、啟動畫面；它們不在 public/，Vite 不會提供）
 *   GET  /__build-settings/default-icon      專案沒有圖示時用的引擎預設圖示
 *   POST /__build-settings/file              { project, name, data(base64) }：存圖片到專案資料夾
 *   POST /__build-settings/signing           { project, android?, ios? }：寫簽章設定（android-signing.properties、ios-signing.properties）；
 *                                            密碼是空字串時保留原本的，null 時刪掉那個檔案
 *
 * 打包（node hero build 的網頁版，App 也是用它包起來的）：
 *   - app.title 有設定時換掉 index.html 的 <title>
 *   - 有圖示時輸出 icon.png，加上網頁圖示（index.html 自己有 <link rel="icon"> 時不動）
 *   - splash.enabled 時在 <body> 最前面放啟動畫面（圖片直接嵌在頁面裡，一打開就看得到）
 */
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import {
  BUILD_SETTINGS_FILE,
  normalizeBuildSettings,
  splashHtml,
  stringifyBuildSettings,
  validateBuildSettings,
  type BuildSettings,
} from './build-settings.js';
import { ROOT as ENGINE_ROOT, projectDir } from './current-project.js';
import { listProjects } from './project-files.js';
import { httpError, readBody, sendError, sendJson } from './dev-http';

export const ANDROID_SIGNING_FILE = 'android-signing.properties';
export const IOS_SIGNING_FILE = 'ios-signing.properties';
const IOS_EXPORT_METHODS = ['debugging', 'release-testing', 'app-store-connect'];
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};
/** 上傳圖片的大小上限 */
const MAX_IMAGE = 8 * 1024 * 1024;

/**
 * 讀專案的設定（沒有 build.json 時是預設值）
 * @param dir 專案資料夾
 */
export function readBuildSettings(dir: string): { settings: BuildSettings; exists: boolean } {
  const file = join(dir, BUILD_SETTINGS_FILE);
  const exists = existsSync(file);
  let raw: unknown;
  if (exists) {
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new Error(`${BUILD_SETTINGS_FILE} 不是正確的 JSON：${(error as Error).message}`);
    }
  }
  return { settings: normalizeBuildSettings(raw, basename(dir)), exists };
}

/** 專案資料夾裡的檔案（名稱不合法、跑出專案資料夾時丟出 400） */
function projectFile(dir: string, name: string): string {
  if (!/^[\w\-./ ]+$/.test(name) || name.includes('..') || name.startsWith('/'))
    throw httpError(400, `檔名不合法：${name}`);
  const file = resolve(dir, name);
  if (!file.startsWith(dir + sep)) throw httpError(400, `檔名不合法：${name}`);
  return file;
}

function checkProject(name: unknown): string {
  if (typeof name !== 'string' || !listProjects().includes(name)) throw httpError(400, `找不到專案「${name}」`);
  return projectDir(name);
}

/** 讀 key=value 格式的設定檔（# 開頭是註解；和 hero.js 的 readProperties 相同） */
function readProperties(file: string): Record<string, string> {
  const props: Record<string, string> = {};
  if (!existsSync(file)) return props;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([\w.]+)\s*[=:]\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#')) props[m[1]] = m[2];
  }
  return props;
}

/** 簽章設定的狀態（密碼只說有沒有，不回傳） */
function signingStatus(dir: string) {
  const a = readProperties(join(dir, ANDROID_SIGNING_FILE));
  const i = readProperties(join(dir, IOS_SIGNING_FILE));
  return {
    android: {
      configured: existsSync(join(dir, ANDROID_SIGNING_FILE)),
      storeFile: a.storeFile ?? '',
      storeFileExists: !!a.storeFile && existsSync(resolve(dir, a.storeFile)),
      keyAlias: a.keyAlias ?? '',
      hasStorePassword: !!a.storePassword,
      hasKeyPassword: !!a.keyPassword,
    },
    ios: {
      configured: existsSync(join(dir, IOS_SIGNING_FILE)),
      developmentTeam: i.developmentTeam ?? '',
      exportMethod: i.exportMethod || 'debugging',
    },
  };
}

/** 一行一個設定（值裡的換行拿掉，避免寫出多出來的設定） */
const propLine = (key: string, value: string) => `${key}=${value.replace(/[\r\n]/g, '')}`;

async function writeSigning(dir: string, body: { android?: unknown; ios?: unknown }): Promise<void> {
  if (body.android === null) await fs.rm(join(dir, ANDROID_SIGNING_FILE), { force: true });
  else if (body.android !== undefined) {
    const a = body.android as Record<string, unknown>;
    const old = readProperties(join(dir, ANDROID_SIGNING_FILE));
    const str = (k: string) => (typeof a[k] === 'string' ? (a[k] as string).trim() : '');
    const next = {
      storeFile: str('storeFile'),
      storePassword: str('storePassword') || old.storePassword || '',
      keyAlias: str('keyAlias'),
      keyPassword: str('keyPassword') || old.keyPassword || '',
    };
    const lack = Object.entries(next)
      .filter(([, v]) => !v)
      .map(([k]) => k);
    if (lack.length) throw httpError(400, `Android 簽章還缺：${lack.join('、')}`);
    projectFile(dir, next.storeFile);
    await fs.writeFile(
      join(dir, ANDROID_SIGNING_FILE),
      [
        '# Android 上架用的簽章設定（建置設定編輯器寫的；不能進版本控制）',
        propLine('storeFile', next.storeFile),
        propLine('storePassword', next.storePassword),
        propLine('keyAlias', next.keyAlias),
        propLine('keyPassword', next.keyPassword),
        '',
      ].join('\n'),
    );
  }
  if (body.ios === null) await fs.rm(join(dir, IOS_SIGNING_FILE), { force: true });
  else if (body.ios !== undefined) {
    const i = body.ios as Record<string, unknown>;
    const team = typeof i.developmentTeam === 'string' ? i.developmentTeam.trim() : '';
    const method = typeof i.exportMethod === 'string' ? i.exportMethod : 'debugging';
    if (!/^[A-Z0-9]{10}$/.test(team)) throw httpError(400, '開發團隊 ID 是 10 個大寫英文或數字');
    if (!IOS_EXPORT_METHODS.includes(method)) throw httpError(400, `匯出方式只能是 ${IOS_EXPORT_METHODS.join('、')}`);
    await fs.writeFile(
      join(dir, IOS_SIGNING_FILE),
      [
        '# iOS 的簽章設定（建置設定編輯器寫的）',
        propLine('developmentTeam', team),
        propLine('exportMethod', method),
        '',
      ].join('\n'),
    );
  }
}

/** 專案資料夾第一層的圖片（圖示、啟動畫面可以選） */
async function projectImages(dir: string): Promise<string[]> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  return names.filter((n) => !n.startsWith('.') && IMAGE_TYPES[extname(n).toLowerCase()]).sort();
}

/** index.html 的 <title> */
function pageTitle(dir: string): string {
  try {
    return /<title>([^<]*)<\/title>/i.exec(readFileSync(join(dir, 'index.html'), 'utf8'))?.[1].trim() ?? '';
  } catch {
    return '';
  }
}

const dataUrl = (file: string) =>
  `data:${IMAGE_TYPES[extname(file).toLowerCase()] ?? 'image/png'};base64,${readFileSync(file).toString('base64')}`;

export function buildSettingsPlugin(root: string): Plugin[] {
  return [buildSettingsApi(root), buildSettingsInject(root)];
}

/** 開發伺服器：建置設定編輯器的 API */
function buildSettingsApi(root: string): Plugin {
  return {
    name: 'build-settings-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__build-settings', async (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://x');
          const path = url.pathname;
          if (req.method === 'GET' && path === '/') {
            const project = url.searchParams.get('project') || basename(root);
            const dir = checkProject(project);
            const { settings, exists } = readBuildSettings(dir);
            return sendJson(res, 200, {
              project,
              current: basename(root),
              platform: process.platform,
              exists,
              settings,
              errors: validateBuildSettings(settings),
              pageTitle: pageTitle(dir),
              images: await projectImages(dir),
              signing: signingStatus(dir),
            });
          }
          if (req.method === 'POST' && path === '/') {
            const body = JSON.parse(await readBody(req)) as { project?: string; settings?: unknown };
            const dir = checkProject(body.project);
            const next = normalizeBuildSettings(body.settings, basename(dir));
            const errors = validateBuildSettings(next);
            if (errors.length) return sendJson(res, 400, { error: '設定有錯誤', errors });
            await fs.writeFile(join(dir, BUILD_SETTINGS_FILE), stringifyBuildSettings(next));
            server.config.logger.info(`✓ 已儲存 ${relative(process.cwd(), join(dir, BUILD_SETTINGS_FILE))}`);
            return sendJson(res, 200, { ok: true, settings: next });
          }
          if (req.method === 'GET' && path === '/default-icon') {
            // 專案沒有圖示時打包用的（tools/tauri/icon.png）
            res.statusCode = 200;
            res.setHeader('Content-Type', 'image/png');
            return res.end(await fs.readFile(join(ENGINE_ROOT, 'tools', 'tauri', 'icon.png')));
          }
          if (req.method === 'GET' && path === '/file') {
            const dir = checkProject(url.searchParams.get('project'));
            const file = projectFile(dir, url.searchParams.get('name') ?? '');
            const type = IMAGE_TYPES[extname(file).toLowerCase()];
            if (!type) throw httpError(400, '只能讀圖片');
            const data = await fs.readFile(file);
            res.statusCode = 200;
            res.setHeader('Content-Type', type);
            res.setHeader('Cache-Control', 'no-store');
            return res.end(data);
          }
          if (req.method === 'POST' && path === '/file') {
            const body = JSON.parse(await readBody(req, MAX_IMAGE * 1.4)) as {
              project?: string;
              name?: string;
              data?: string;
            };
            const dir = checkProject(body.project);
            const name = String(body.name ?? '');
            if (name.includes('/')) throw httpError(400, '圖片放在專案資料夾的第一層');
            const file = projectFile(dir, name);
            if (!IMAGE_TYPES[extname(file).toLowerCase()]) throw httpError(400, '只能存 PNG、JPG 或 WebP');
            const data = Buffer.from(String(body.data ?? ''), 'base64');
            if (!data.length) throw httpError(400, '沒有內容');
            if (data.length > MAX_IMAGE) throw httpError(413, '圖片太大（最多 8 MB）');
            await fs.writeFile(file, data);
            return sendJson(res, 200, { ok: true, name, images: await projectImages(dir) });
          }
          if (req.method === 'POST' && path === '/signing') {
            const body = JSON.parse(await readBody(req)) as { project?: string; android?: unknown; ios?: unknown };
            const dir = checkProject(body.project);
            await writeSigning(dir, body);
            return sendJson(res, 200, { ok: true, signing: signingStatus(dir) });
          }
          throw httpError(404, `沒有這個 API：${req.method} ${path}`);
        } catch (error) {
          sendError(res, error);
        }
      });
    },
  };
}

/** 打包：標題、網頁圖示、啟動畫面 */
function buildSettingsInject(root: string): Plugin {
  let settings: BuildSettings | null = null;
  let iconFile: string | null = null;
  return {
    name: 'build-settings-inject',
    apply: 'build',
    buildStart() {
      settings = null;
      iconFile = null;
      const read = readBuildSettings(root);
      const errors = validateBuildSettings(read.settings);
      if (errors.length)
        this.error(
          `${BUILD_SETTINGS_FILE} 有錯誤（用建置設定編輯器 /build-editor.html 修正）：\n${errors.map((e) => `  ${e.path}：${e.message}`).join('\n')}`,
        );
      settings = read.settings;
      const icon = settings.icon ? join(root, settings.icon) : '';
      if (icon && existsSync(icon) && extname(icon).toLowerCase() === '.png') {
        iconFile = icon;
        this.emitFile({ type: 'asset', fileName: 'icon.png', source: readFileSync(icon) });
      }
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        // 只在打包時放（開發伺服器上每次存檔都會重新整理，啟動畫面會一直擋住；編輯器有預覽）
        if (ctx.server || !settings) return html;
        const s = settings;
        let out = html;
        if (s.app.title) {
          const title = s.app.title.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
          out = /<title>[^<]*<\/title>/i.test(out)
            ? out.replace(/<title>[^<]*<\/title>/i, `<title>${title}</title>`)
            : out.replace(/<\/head>/i, `  <title>${title}</title>\n  </head>`);
        }
        if (iconFile && !/<link[^>]+rel=["'](?:shortcut )?icon["']/i.test(out))
          out = out.replace(
            /<\/head>/i,
            '  <link rel="icon" type="image/png" href="./icon.png" />\n    <link rel="apple-touch-icon" href="./icon.png" />\n  </head>',
          );
        if (s.splash.enabled) {
          const image = s.splash.image ? join(root, s.splash.image) : iconFile;
          if (s.splash.image && !existsSync(image!))
            throw new Error(`找不到啟動畫面的圖片 ${s.splash.image}（${BUILD_SETTINGS_FILE} 的 splash.image）`);
          const splash = splashHtml(s.splash, image && existsSync(image) ? dataUrl(image) : '');
          out = out.replace(/<body([^>]*)>/i, (m) => `${m}\n    ${splash}`);
        }
        return out;
      },
    },
  };
}
