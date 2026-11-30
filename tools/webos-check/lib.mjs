/**
 * WebOS 檢查腳本共用的工具：編譯、開瀏覽器、提供編譯結果（不用開發伺服器）。
 *
 * 需要 playwright-core（npm i -D playwright-core；瀏覽器：npx playwright install chromium webkit），
 * 或用環境變數 PLAYWRIGHT_CORE 指定 playwright-core 的位置。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const here = import.meta.dirname;
export const ROOT = path.resolve(here, '../..');
export const OUT = path.join(tmpdir(), 'hero-webos-check');
export const WEB = path.join(OUT, 'web');

/** 編譯 WebOS（SKIP_BUILD=1 時沿用上次的結果） */
export function build() {
  if (process.env.SKIP_BUILD && fs.existsSync(path.join(WEB, 'index.html'))) return;
  const r = spawnSync(
    process.execPath,
    [
      'node_modules/vite/bin/vite.js',
      'build',
      '--config',
      path.join(here, 'vite.config.mts'),
      '--outDir',
      WEB,
      '--emptyOutDir',
    ],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' },
  );
  if (r.status !== 0) {
    console.error(r.stdout, r.stderr);
    throw new Error('編譯失敗');
  }
}

async function playwright() {
  try {
    return await import(process.env.PLAYWRIGHT_CORE ?? 'playwright-core');
  } catch {
    throw new Error('找不到 playwright-core：npm i -D playwright-core，或設定環境變數 PLAYWRIGHT_CORE 指到它的位置');
  }
}

const TYPES = {
  '.js': 'text/javascript',
  '.html': 'text/html',
  '.css': 'text/css',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/**
 * 開瀏覽器並打開 WebOS（清掉之前的設定）
 * @param {{ browser?: 'chrome' | 'webkit', headed?: boolean, width?: number, height?: number, settings?: object }} o
 */
export async function open(o = {}) {
  const pw = await playwright();
  const kind = o.browser ?? 'chrome';
  let browser;
  if (kind === 'webkit') {
    // 系統裡的 WebKit 版本可能和 playwright-core 預期的不同：找到哪個用哪個
    const cache = path.join(process.env.HOME ?? '', 'Library/Caches/ms-playwright');
    const dir = fs.existsSync(cache)
      ? fs
          .readdirSync(cache)
          .filter((d) => d.startsWith('webkit-'))
          .sort()
          .at(-1)
      : null;
    const exe = dir ? path.join(cache, dir, 'pw_run.sh') : undefined;
    browser = await pw.webkit.launch({
      headless: !o.headed,
      executablePath: exe && fs.existsSync(exe) ? exe : undefined,
    });
  } else {
    browser = await pw.chromium.launch({
      channel: 'chrome',
      headless: true,
      args: ['--enable-unsafe-webgpu', '--use-angle=metal'],
    });
  }
  const page = await browser.newPage({
    viewport: { width: o.width ?? 1600, height: o.height ?? 900 },
    deviceScaleFactor: kind === 'webkit' ? 2 : 1,
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/youtube|google|doubleclick/.test(m.text())) errors.push(m.text().slice(0, 200));
  });
  await page.route('http://localhost:9999/**', (route) => {
    const u = new URL(route.request().url());
    let f = path.join(WEB, decodeURIComponent(u.pathname));
    if (u.pathname.endsWith('/')) f = path.join(f, 'index.html');
    if (!fs.existsSync(f)) return route.fulfill({ status: 404, body: '' });
    route.fulfill({ body: fs.readFileSync(f), contentType: TYPES[path.extname(f)] ?? 'application/octet-stream' });
  });
  await page.route('https://**', (r) => r.abort());
  await page.goto('http://localhost:9999/');
  await page.evaluate((s) => {
    localStorage.clear();
    if (s) localStorage.setItem('webos.settings', JSON.stringify(s));
  }, o.settings ?? null);
  await page.reload();
  await page.waitForTimeout(4000);
  return { browser, page, errors };
}

/** 截圖的資料夾 */
export function shotPath(name) {
  const dir = path.join(OUT, 'shots');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, name);
}

/**
 * 把視窗移到指定的位置（介面座標）
 * @param page Playwright 的頁面
 * @param places { 應用程式 id: [x, y] }
 */
export function place(page, places) {
  return page.evaluate((p) => {
    const { ui, wm } = window.webos;
    for (const [id, [x, y]] of Object.entries(p)) {
      const w = wm.windows.get(id)?.win;
      if (!w) continue;
      const r = w.absoluteRect;
      w.offsetX += x - r.x;
      w.offsetY += y - r.y;
      ui.moved(w);
    }
  }, places);
}

/**
 * 量一段時間的幀時間（平均、95%、最慢）
 * @param page Playwright 的頁面
 * @param fn 這段時間做的事
 */
export async function frames(page, fn) {
  await page.evaluate(() => {
    window.__f = [];
    let last = performance.now();
    const loop = (t) => {
      window.__f.push(t - last);
      last = t;
      window.__raf = requestAnimationFrame(loop);
    };
    window.__raf = requestAnimationFrame(loop);
  });
  await fn();
  return page.evaluate(() => {
    cancelAnimationFrame(window.__raf);
    const f = window.__f.slice(2).sort((a, b) => a - b);
    const avg = f.reduce((a, b) => a + b, 0) / Math.max(1, f.length);
    return {
      frames: f.length,
      avg: +avg.toFixed(1),
      p95: +(f[Math.floor(f.length * 0.95)] ?? 0).toFixed(1),
      max: +(f.at(-1) ?? 0).toFixed(1),
    };
  });
}
