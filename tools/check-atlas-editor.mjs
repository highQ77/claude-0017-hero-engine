#!/usr/bin/env node
/**
 * 圖集編輯器的 UI 檢查：用無畫面的 Chrome 打開圖集編輯器，看打包預覽、選圖、九宮格、格子圖、動畫預覽、
 * 試打包、改設定再復原，最後開遊戲（一般與 ?atlas=1 模擬打包後）看有沒有錯誤（不存檔）。
 * 開發伺服器要先開著（node hero dev），專案要有 public/atlases/*.atlas.json（例如 official-demo-010-particles）。
 *
 *   node tools/check-atlas-editor.mjs                         檢查 http://localhost:5173/atlas-editor.html
 *   --url=…                                                    換網址（例如 ?file=night.postfx.json）
 *   --shots=資料夾                                              每一步存一張截圖
 *   --slow=50                                                   每幀超過幾毫秒算太慢（看第 95 百分位，預設 50）
 *   --no-gpu                                                    用軟體繪製（沒有 WebGPU）
 *
 * 結束代碼：0 全部通過；1 有錯誤或太慢。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const arg = (name, def) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : def;
};
const URL_ = arg('url', 'http://localhost:5173/atlas-editor.html');
const SHOTS = arg('shots', '');
const SLOW = Number(arg('slow', '50'));
const GPU = !process.argv.includes('--no-gpu');
const CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].find((p) => existsSync(p));
if (!CHROME) {
  console.error('找不到 Google Chrome');
  process.exit(1);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const res = await fetch(URL_);
  if (!res.ok) throw new Error(String(res.status));
} catch (e) {
  console.error(`打不開 ${URL_}（${e.message}）：先執行 node hero dev`);
  process.exit(1);
}

const profile = mkdtempSync(join(tmpdir(), 'hero-atlas-check-'));
const port = 9500 + Math.floor(Math.random() * 300);
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    ...(GPU ? ['--enable-unsafe-webgpu'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']),
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let ws;
let id = 0;
const pending = new Map();
const errors = [];
const results = [];
let failed = false;

async function main() {
  let ver;
  for (let i = 0; i < 100 && !ver; i++) {
    try {
      ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    } catch {
      await sleep(100);
    }
  }
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
      return;
    }
    if (m.method === 'Runtime.exceptionThrown')
      errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    // 離開頁面的確認（還沒存檔）：直接離開
    if (m.method === 'Page.javascriptDialogOpening')
      void send('Page.handleJavaScriptDialog', { accept: true }, m.sessionId);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error')
      errors.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((r) => {
      const i = ++id;
      pending.set(i, r);
      ws.send(JSON.stringify({ id: i, method, params, sessionId }));
    });
  const { result: target } = await send('Target.createTarget', { url: 'about:blank' });
  const { result: attached } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const s = attached.sessionId;
  for (const d of ['Runtime.enable', 'Page.enable']) await send(d, {}, s);
  await send(
    'Emulation.setDeviceMetricsOverride',
    { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false },
    s,
  );
  // 每一幀的時間
  await send(
    'Page.addScriptToEvaluateOnNewDocument',
    {
      source:
        'window.__ft=[];let __l=performance.now();const __f=()=>{const n=performance.now();window.__ft.push(n-__l);__l=n;requestAnimationFrame(__f)};requestAnimationFrame(__f);',
    },
    s,
  );
  const evaluate = async (expression) =>
    (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, s)).result.result?.value;
  const frames = () =>
    evaluate(
      '(()=>{const a=window.__ft.slice(3);window.__ft=[];if(!a.length)return null;a.sort((x,y)=>x-y);return {p95:a[Math.floor(a.length*0.95)],max:a[a.length-1]}})()',
    );
  const shot = async (name) => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    const r = await send('Page.captureScreenshot', { format: 'png' }, s);
    writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(r.result.data, 'base64'));
  };
  const mouse = (type, x, y, buttons = 0) =>
    send(
      'Input.dispatchMouseEvent',
      { type, x, y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: 1 },
      s,
    );
  /** 一個步驟：做完看有沒有新的錯誤、畫面速度 */
  const step = async (name, fn, { timing = false } = {}) => {
    const before = errors.length;
    await evaluate('window.__ft=[]');
    try {
      await fn();
    } catch (e) {
      errors.push(`${name}：${e.message}`);
    }
    const f = await frames();
    const errs = errors.slice(before);
    const slow = timing && f && f.p95 > SLOW;
    const ok = !errs.length && !slow;
    if (!ok) failed = true;
    results.push({ name, ok, f, errs, slow });
    console.log(
      `${ok ? '✓' : '✗'} ${name}${f && timing ? `（每幀 p95 ${f.p95.toFixed(1)} ms、最長 ${f.max.toFixed(0)} ms）` : ''}${slow ? ' 太慢' : ''}`,
    );
    for (const e of errs) console.log(`    ${String(e).split('\n').slice(0, 4).join('\n    ')}`);
    await shot(name.replace(/[^\w一-鿿-]+/g, '_'));
  };
  const click = (selector) =>
    evaluate(
      `(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw new Error('找不到 ${selector}');e.click();return true})()`,
    );

  const pick = (selector, value) =>
    evaluate(
      `(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw new Error('找不到 ${selector}');e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change'));return true})()`,
    );

  const waitFor = async (expr, what, tries = 60) => {
    for (let i = 0; i < tries; i++) {
      if (await evaluate(expr)) return;
      await sleep(250);
    }
    throw new Error(`等不到：${what}`);
  };

  const origin = new URL(URL_).origin;
  await send('Page.navigate', { url: URL_ }, s);
  await step('打開', async () => {
    await waitFor('!!window.atlasEditor?.preview?.pages?.length', '打包預覽的頁面');
    await sleep(500);
    const name = await evaluate('atlasEditor.name');
    const n = await evaluate('atlasEditor.preview.items.size');
    if (!name || !n) throw new Error('沒有打開圖集或預覽是空的');
    console.log(`    圖集 ${name}：${n} 塊、${await evaluate('atlasEditor.preview.pages.length')} 頁`);
  });

  await step('選圖、顯示選項', async () => {
    await click('#imageList .img-row');
    await waitFor("!document.getElementById('selBody').hidden", '選取的圖');
    for (const id of ['#trimBox', '#outlineBox', '#checkerBox', '#trimBox', '#outlineBox', '#checkerBox'])
      await click(id);
    for (const z of ['1', '2', '0.5', 'fit']) await pick('#zoomSelect', z);
    for (const f of ['here', 'free', 'ui', 'particles', 'all']) await pick('#filterSelect', f);
    // 點頁面上的第一塊
    const r = await evaluate(
      "(()=>{const b=document.getElementById('pageCanvas').getBoundingClientRect();const p=atlasEditor.preview.pages[0].rects[0];const k=b.width/atlasEditor.preview.pages[0].width;return {x:b.left+(p.x+p.w/2)*k,y:b.top+(p.y+p.h/2)*k}})()",
    );
    await mouse('mouseMoved', r.x, r.y);
    await mouse('mousePressed', r.x, r.y, 1);
    await mouse('mouseReleased', r.x, r.y);
    await sleep(300);
  });

  await step('改設定、復原', async () => {
    const before = await evaluate('JSON.stringify(atlasEditor.doc)');
    await pick('#padding', '6');
    await pick('#maxSize', '512');
    await click('#trim');
    await sleep(800);
    if ((await evaluate('JSON.stringify(atlasEditor.doc)')) === before) throw new Error('設定沒有改');
    for (let i = 0; i < 3; i++) await click('#undoBtn');
    await sleep(800);
    if ((await evaluate('JSON.stringify(atlasEditor.doc)')) !== before) throw new Error('復原後和原本不一樣');
  });

  await step('動畫預覽', async () => {
    const has = await evaluate("document.querySelectorAll('#animItems .anim-item').length");
    if (!has) return console.log('    （這個圖集沒有動畫）');
    await click('#animItems .anim-item');
    await waitFor("/第 \\d+／\\d+ 格/.test(document.getElementById('animInfo').textContent)", '動畫播放');
    await click('#onionBox');
    await click('#playBtn');
    await click('#nextBtn');
    await click('#prevBtn');
    await click('#playBtn');
    await click('#onionBox');
    await sleep(600);
  });

  await step('試打包', async () => {
    if (await evaluate("document.getElementById('docName').textContent.includes('●')"))
      throw new Error('有沒存的修改（不試打包，免得存檔）');
    await click('#buildBtn');
    await waitFor("!!document.querySelector('.report')", '打包報告', 120);
    const text = await evaluate("document.querySelector('.report').textContent");
    console.log(`    ${text.split('\n')[0]}`);
    await waitFor(
      "[...document.querySelectorAll('.build-pages img')].every(i=>i.complete&&i.naturalWidth>0)",
      '頁面的圖',
    );
    await evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent==='關閉').click()");
  });

  for (const [name, path] of [
    ['遊戲', '/'],
    ['遊戲（模擬打包後）', '/?atlas=1'],
  ]) {
    await step(name, async () => {
      await send('Page.navigate', { url: `${origin}${path}` }, s);
      await waitFor("!!document.querySelector('canvas')", '遊戲畫面', 120);
      await sleep(5000);
    });
  }
}

try {
  await main();
} catch (e) {
  console.error(e);
  failed = true;
} finally {
  chrome.kill();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
