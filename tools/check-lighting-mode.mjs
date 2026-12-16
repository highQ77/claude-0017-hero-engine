#!/usr/bin/env node
/**
 * 3D 場景編輯器光線模式的 UI 檢查：用無畫面的 Chrome 打開 3D 場景編輯器，打開光線模式（☀ 光線），
 * 乾淨的畫面、亮度熱圖、燈與陰影的範圍、時間預覽、時段、天空的種類、陰影品質、關燈，收集錯誤、量畫面速度。
 * 改過的設定最後全部復原（不存檔）。開發伺服器要先開著（node hero dev；場景最好有外觀預設檔，例如 official-demo-012-terrain）。
 *
 *   node tools/check-lighting-mode.mjs                        檢查 http://localhost:5173/s3d-editor.html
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
const URL_ = arg('url', 'http://localhost:5173/s3d-editor.html');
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

const profile = mkdtempSync(join(tmpdir(), 'hero-lighting-check-'));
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

  const waitFor = async (expr, what, tries = 60) => {
    for (let i = 0; i < tries; i++) {
      if (await evaluate(expr)) return;
      await sleep(250);
    }
    throw new Error(`等不到：${what}`);
  };

  /** 光線面板裡 data-test 的元件（勾選框、下拉選單在裡面） */
  const testEl = (name) => `#lightingProps [data-test="${name}"]`;
  const check = (name, on) =>
    evaluate(
      `(()=>{const e=document.querySelector(${JSON.stringify(testEl(name))});if(!e)throw new Error('找不到 ${name}');const i=e.matches('input')?e:e.querySelector('input');if(i.checked!==${on}){i.checked=${on};i.dispatchEvent(new Event('change'))}return true})()`,
    );
  const choose = (name, value) =>
    evaluate(
      `(()=>{const e=document.querySelector(${JSON.stringify(testEl(name))});if(!e)throw new Error('找不到 ${name}');const s=e.matches('select')?e:e.querySelector('select');s.value=${JSON.stringify(value)};s.dispatchEvent(new Event('change'));return true})()`,
    );
  const undoAll = async (n) => {
    for (let i = 0; i < n; i++) await evaluate('s3dEditor.doc.canUndo && s3dEditor.doc.undo()');
  };

  await send('Page.navigate', { url: URL_ }, s);
  await step('打開', async () => {
    await waitFor("!!window.s3dEditor && !!document.querySelector('canvas') && !!s3dEditor.current", '編輯器與場景');
    await sleep(2500);
  });

  const startUndo = await evaluate('s3dEditor.doc.undoLabel ?? ""');
  let edits = 0;

  await step('打開光線模式', async () => {
    await click('#lightBtn');
    await sleep(500);
    if (await evaluate("document.getElementById('lightingProps').hidden")) throw new Error('光線面板沒有出現');
    if (!(await evaluate("document.getElementById('props').hidden"))) throw new Error('屬性面板沒有藏起來');
    const sections = await evaluate(
      "document.querySelectorAll('#lightingProps .comp, #lightingProps section, #lightingProps details').length",
    );
    if (!sections) throw new Error('光線面板是空的');
  });

  await step(
    '乾淨的畫面、亮度熱圖',
    async () => {
      await check('clean', true);
      await sleep(400);
      if (!(await evaluate('s3dEditor.viewport.cleanView'))) throw new Error('乾淨的畫面沒有開');
      await check('heatmap', true);
      await sleep(1200);
      if (!(await evaluate('s3dEditor.viewport.lighting.heatmap'))) throw new Error('熱圖沒有開');
      await check('heatmap', false);
      await check('clean', false);
      await sleep(300);
    },
    { timing: true },
  );

  await step('外觀預設檔', async () => {
    const options = await evaluate(
      `(()=>{const e=document.querySelector(${JSON.stringify(testEl('look-preset'))});const s=e&&(e.matches('select')?e:e.querySelector('select'));return s?[...s.options].map(o=>o.value):null})()`,
    );
    if (!options) throw new Error('沒有外觀預設檔的選單');
    console.log(`    預設檔：${options.filter(Boolean).join('、') || '（沒有）'}`);
  });

  await step(
    '時間預覽（播放）',
    async () => {
      const on = await evaluate(
        `!!document.querySelector(${JSON.stringify(testEl('env-on'))}) && document.querySelector(${JSON.stringify(testEl('env-on'))}).querySelector('input').checked`,
      );
      if (!on) {
        await check('env-on', true);
        edits++;
        await sleep(800);
      }
      await click(testEl('play-time'));
      await sleep(2500);
      const h1 = await evaluate('s3dEditor.viewport.lighting.previewHour');
      await sleep(1000);
      const h2 = await evaluate('s3dEditor.viewport.lighting.previewHour');
      if (h1 === null || h1 === h2) throw new Error(`預覽的時間沒有走（${h1} → ${h2}）`);
      await click(testEl('play-time'));
      await sleep(300);
    },
    { timing: true },
  );

  await step(
    '時段',
    async () => {
      for (const name of ['日出', '正午', '黃昏', '夜晚']) {
        await click(testEl(`time-${name}`));
        edits++;
        await sleep(700);
      }
      const env = await evaluate(
        '(()=>{const e=s3dEditor.doc.data.settings?.environment;return e&&typeof e==="object"?e:null})()',
      );
      if (env?.hour !== 22.5) throw new Error(`場景的時間是 ${env?.hour}，應該是 22.5`);
      // 夜晚的按鈕：還沒設定夜裡的光時順便加上星星、夜間環境光
      if (!(env.stars > 0)) throw new Error(`夜晚沒有星星：${JSON.stringify(env)}`);
    },
    { timing: true },
  );

  await step(
    '天空的種類',
    async () => {
      for (const mode of ['gradient', 'physical']) {
        await choose('env-skyMode', mode);
        edits++;
        await sleep(1000);
      }
    },
    { timing: true },
  );

  await step('陰影品質', async () => {
    for (const q of ['low', 'off', 'ultra']) {
      await choose('shadow-quality', q);
      edits++;
      await sleep(600);
    }
  });

  await step('燈的範圍、陰影範圍、關燈', async () => {
    await evaluate(
      's3dEditor.viewport.lighting.showRanges = true; s3dEditor.viewport.lighting.showShadows = true; true',
    );
    await sleep(600);
    if (await evaluate(`!!document.querySelector(${JSON.stringify(testEl('lights-off'))})`)) {
      await check('lights-off', true);
      await sleep(600);
      await check('lights-off', false);
    }
    await evaluate(
      's3dEditor.viewport.lighting.showRanges = false; s3dEditor.viewport.lighting.showShadows = false; true',
    );
  });

  await step('復原所有的修改', async () => {
    await undoAll(edits + 4);
    await sleep(500);
    const label = await evaluate('s3dEditor.doc.undoLabel ?? ""');
    if (label !== startUndo) throw new Error(`沒有回到開始的狀態（復原紀錄是「${label}」）`);
    if (await evaluate('s3dEditor.doc.dirty')) throw new Error('復原後還是有修改');
  });

  await step('關掉光線模式（L）', async () => {
    await evaluate("window.dispatchEvent(new KeyboardEvent('keydown',{key:'l',code:'KeyL'})); true");
    await sleep(400);
    if (!(await evaluate("document.getElementById('lightingProps').hidden"))) throw new Error('光線面板沒有關');
    if (await evaluate('s3dEditor.viewport.lighting.active')) throw new Error('光線模式還開著');
  });

  console.log(failed ? '\n✗ 有問題' : '\n✓ 全部通過');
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
