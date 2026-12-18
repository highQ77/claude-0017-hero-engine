#!/usr/bin/env node
/**
 * 材質編輯器的 UI 檢查：用無畫面的 Chrome 打開材質編輯器，從內建起點新增、拉滑桿、切換類型、每種形狀與環境、
 * 棋盤格背景、模型預覽、貼圖、按住比較，再存成暫時的材質檔（檢查檔案、縮圖、改名、刪除，最後刪掉），
 * 收集錯誤、量畫面速度。開發伺服器要先開著（node hero dev）。
 *
 *   node tools/check-material-editor.mjs                      檢查 http://localhost:5173/material-editor.html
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
const URL_ = arg('url', 'http://localhost:5173/material-editor.html');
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

const profile = mkdtempSync(join(tmpdir(), 'hero-material-check-'));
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

  const pick = (selector, value) =>
    evaluate(
      `(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw new Error('找不到 ${selector}');e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change'));return true})()`,
    );
  /** 把某一列的滑桿拉到 frac（0～1） */
  const slide = (label, frac) =>
    evaluate(
      `(()=>{const r=[...document.querySelectorAll('#params .row')].find(x=>x.querySelector('label')?.textContent===${JSON.stringify(label)});if(!r)throw new Error('找不到滑桿 ${label}');const i=r.querySelector('input[type=range]');i.value=String(Number(i.min)+(Number(i.max)-Number(i.min))*${frac});i.dispatchEvent(new Event('input'));i.dispatchEvent(new Event('change'));return true})()`,
    );
  const waitFor = async (expr, what, tries = 60) => {
    for (let i = 0; i < tries; i++) {
      if (await evaluate(expr)) return;
      await sleep(250);
    }
    throw new Error(`等不到：${what}`);
  };

  /** 對話框：輸入文字（有的話）並按確定 */
  const answer = async (text) => {
    await waitFor("!!document.querySelector('.dlg-backdrop .dlg-actions')", '對話框');
    await evaluate(
      `(()=>{const i=document.querySelector('.dlg-backdrop .dlg-input');if(i&&${JSON.stringify(text ?? null)}!==null){i.value=${JSON.stringify(text ?? '')};i.dispatchEvent(new Event('input'))}const b=document.querySelector('.dlg-backdrop .dlg-actions button.primary, .dlg-backdrop .dlg-actions button.danger-fill');b.click();return true})()`,
    );
    await sleep(300);
  };
  const api = async (path) => (await fetch(new URL(path, URL_))).json();
  const NAME = `zz-check-${Date.now().toString(36)}`;

  await send('Page.navigate', { url: URL_ }, s);
  await step('打開', async () => {
    await waitFor(
      "!!document.querySelector('#view canvas') && document.querySelectorAll('#params .sec').length > 4 && !!window.materialEditor",
      '預覽與參數面板',
    );
    await sleep(1500);
  });

  await step('從內建起點新增（玻璃）', async () => {
    await click('#newBtn');
    // 有沒存的修改時會先問
    await sleep(300);
    if (await evaluate("!!document.querySelector('.dlg-backdrop .dlg-message')")) await answer();
    await waitFor("!!document.querySelector('.starters')", '起點清單');
    await evaluate(
      "(()=>{const b=[...document.querySelectorAll('.starters button')].find(x=>x.querySelector('b')?.textContent==='玻璃');b.click();return true})()",
    );
    await sleep(500);
    const doc = await evaluate('materialEditor.doc');
    if (doc.type !== 'physical' || doc.params.transmission !== 1) throw new Error(`內容不對：${JSON.stringify(doc)}`);
    if (!(await evaluate("[...document.querySelectorAll('.sec-head .t')].some(t=>t.textContent.startsWith('透射'))")))
      throw new Error('physical 的「透射」那一組沒有出現');
  });

  await step(
    '拉滑桿（不重新編譯）',
    async () => {
      const v0 = await evaluate('materialEditor.preview.material.version');
      for (const [label, f] of [
        ['粗糙度', 0.3],
        ['金屬度', 0.5],
        ['厚度', 0.2],
        ['折射率', 0.4],
        ['粗糙度', 0.1],
      ]) {
        await slide(label, f);
        await sleep(120);
      }
      const v1 = await evaluate('materialEditor.preview.material.version');
      if (v1 !== v0) throw new Error(`拉滑桿時材質重新編譯了 ${v1 - v0} 次`);
      const r = await evaluate('materialEditor.preview.material.roughness');
      if (Math.abs(r - 0.1) > 0.02) throw new Error(`預覽的粗糙度是 ${r}`);
    },
    { timing: true },
  );

  await step('復原、重做', async () => {
    const before = await evaluate('materialEditor.doc.params.roughness');
    await click('#undoBtn');
    const undone = await evaluate('materialEditor.doc.params.roughness');
    await click('#redoBtn');
    const redone = await evaluate('materialEditor.doc.params.roughness');
    if (undone === before || redone !== before) throw new Error(`復原 ${undone}、重做 ${redone}，原本 ${before}`);
  });

  await step('換成 standard（拿掉 physical 的參數）', async () => {
    await evaluate(
      "(()=>{[...document.querySelectorAll('.type-row button')].find(b=>b.querySelector('b').textContent==='standard').click();return true})()",
    );
    await sleep(300);
    const doc = await evaluate('materialEditor.doc');
    if (doc.type !== 'standard' || 'transmission' in doc.params) throw new Error(JSON.stringify(doc));
    await click('#undoBtn');
    await sleep(200);
    if ((await evaluate('materialEditor.doc.type')) !== 'physical') throw new Error('復原後沒有回到 physical');
  });

  await step(
    '每種形狀',
    async () => {
      for (const shape of ['box', 'plane', 'cylinder', 'torus', 'knot', 'sphere']) {
        await pick('#shapeSelect', shape);
        await sleep(400);
      }
    },
    { timing: true },
  );

  await step(
    '每種環境與背景',
    async () => {
      const envs = await evaluate("[...document.querySelectorAll('#envSelect option')].map(o=>o.value)");
      for (const env of envs.slice(0, 8)) {
        await pick('#envSelect', env);
        await sleep(900);
      }
      await pick('#envSelect', 'studio');
      for (const bg of ['checker', 'dark', 'sky']) {
        await pick('#bgSelect', bg);
        await sleep(300);
      }
      await evaluate(
        "(()=>{const i=document.getElementById('lightAngle');i.value='120';i.dispatchEvent(new Event('input'));i.value='0';i.dispatchEvent(new Event('input'));return true})()",
      );
    },
    { timing: true },
  );

  await step('模型預覽', async () => {
    const models = await api('/__material/models');
    if (!models.length) return console.log('    （專案裡沒有模型，略過）');
    await pick('#shapeSelect', 'model');
    await waitFor('materialEditor.preview.modelMaterialNames.length > 0', '模型載入', 80);
    const applied = await evaluate(
      '(()=>{let n=0;materialEditor.preview.render.scene.traverse(o=>{if(o.isMesh&&o.material===materialEditor.preview.material)n++});return n})()',
    );
    if (applied < 2) throw new Error(`模型上套用了 ${applied} 個網格`);
    await pick('#shapeSelect', 'sphere');
    await sleep(300);
  });

  await step('貼圖（重複、位移、旋轉不重新載入）', async () => {
    const textures = await api('/__material/textures');
    if (!textures.length) return console.log('    （專案裡沒有圖片，略過）');
    await evaluate(`materialEditor.setParam('map', ${JSON.stringify(textures[0].path)}, true, true)`);
    await sleep(800);
    const uuid = await evaluate('materialEditor.preview.material.map?.uuid');
    if (!uuid) throw new Error('沒有貼上顏色貼圖');
    await evaluate("materialEditor.setParam('repeat', [3, 2], true, true)");
    await evaluate("materialEditor.setParam('rotation', 0.5, true, true)");
    await sleep(200);
    const t = await evaluate(
      '(()=>{const m=materialEditor.preview.material.map;return {uuid:m.uuid,repeat:m.repeat.toArray(),rotation:m.rotation}})()',
    );
    if (t.uuid !== uuid || t.repeat[0] !== 3 || t.repeat[1] !== 2 || t.rotation !== 0.5)
      throw new Error(JSON.stringify(t));
  });

  await step('存檔、縮圖', async () => {
    await click('#saveBtn');
    await answer(NAME);
    await waitFor(`materialEditor.fileName === '${NAME}.material.json'`, '存檔');
    const text = await (await fetch(new URL(`/materials/${NAME}.material.json`, URL_), { cache: 'no-store' })).text();
    const file = JSON.parse(text);
    if (file.format !== 'hero-material' || file.type !== 'physical' || file.params.transmission !== 1)
      throw new Error(text);
    if (!file.params.map) throw new Error('存檔裡沒有貼圖');
    for (let i = 0; i < 20; i++) {
      const r = await fetch(new URL(`/__material/thumbs/${NAME}.material.json.png`, URL_));
      if (r.ok) return;
      await sleep(300);
    }
    throw new Error('沒有縮圖');
  });

  await step('按住比較', async () => {
    await slide('粗糙度', 0.9);
    await sleep(200);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'b', code: 'KeyB' }, s);
    await sleep(200);
    const held = await evaluate('materialEditor.preview.material.roughness');
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'b', code: 'KeyB' }, s);
    await sleep(200);
    const back = await evaluate('materialEditor.preview.material.roughness');
    if (Math.abs(held - 0.1) > 0.02 || Math.abs(back - 0.9) > 0.02) throw new Error(`按住 ${held}、放開 ${back}`);
    await click('#undoBtn');
  });

  await step('在遊戲裡使用', async () => {
    await click('#usageBtn');
    await sleep(200);
    if (
      !(await evaluate(`document.getElementById('usageBox').textContent.includes('materials/${NAME}.material.json')`))
    )
      throw new Error('沒有顯示用法');
    await click('#usageBtn');
  });

  await step('從模型匯出（列出材質，取消）', async () => {
    const models = await api('/__material/models');
    if (!models.length) return console.log('    （專案裡沒有模型，略過）');
    await click('#fromModelBtn');
    await sleep(300);
    if (await evaluate("!!document.querySelector('.dlg-backdrop .dlg-message')")) await answer();
    await waitFor("document.querySelectorAll('.export-row').length > 0", '模型裡的材質', 80);
    const n = await evaluate("document.querySelectorAll('.export-row input:checked').length");
    if (!n) throw new Error('沒有可以匯出的材質');
    await evaluate("document.querySelector('.dlg-backdrop .dlg-actions button:not(.primary)').click()");
    await sleep(200);
    if (await evaluate("!!document.querySelector('.export-list')")) throw new Error('對話框沒有關掉');
  });

  await step('改名、刪除', async () => {
    await click('#renameBtn');
    await answer(`${NAME}-b`);
    await waitFor(`materialEditor.fileName === '${NAME}-b.material.json'`, '改名');
    await click('#deleteBtn');
    await answer();
    await sleep(500);
    const list = await api('/__material/files');
    if (list.some((f) => f.name.startsWith(NAME))) throw new Error('檔案還在');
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
