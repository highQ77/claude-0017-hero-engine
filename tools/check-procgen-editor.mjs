#!/usr/bin/env node
/**
 * 程序生成工具的 UI 檢查：用無畫面的 Chrome 打開程序生成工具，每個生成設定檔都打開：換種子、變化、
 * 改參數再復原、2D 預覽的滑鼠操作（移動、拖曳、縮放、右鍵選單）、3D 預覽、外觀選材質檔（暫時的材質檔，最後刪掉），
 * 最後開遊戲看有沒有錯誤（不存檔、不烘焙）。
 * 開發伺服器要先開著（node hero dev），專案要有 public/procgen/*.procgen.json（例如 official-demo-014-procgen、hero-racing）。
 *
 *   node tools/check-procgen-editor.mjs                       檢查 http://localhost:5173/procgen-editor.html
 *   --url=…                                                    換網址（例如 ?file=crypt）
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
const URL_ = arg('url', 'http://localhost:5173/procgen-editor.html');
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

const profile = mkdtempSync(join(tmpdir(), 'hero-procgen-check-'));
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
/** 結束時刪掉暫時的檔案 */
let cleanup = async () => {};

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

  const waitFor = async (expr, what, tries = 60) => {
    for (let i = 0; i < tries; i++) {
      if (await evaluate(expr)) return;
      await sleep(250);
    }
    throw new Error(`等不到：${what}`);
  };

  const origin = new URL(URL_).origin;
  // 暫時的材質檔：外觀的材質檔欄位用
  const matName = `zz-check-${Date.now().toString(36)}.material.json`;
  const matFile = (color) =>
    fetch(`${origin}/__material/files/${matName}`, {
      method: 'PUT',
      body: JSON.stringify({ format: 'hero-material', version: 1, type: 'standard', params: { color } }),
    });
  cleanup = () => fetch(`${origin}/__material/files/${matName}`, { method: 'DELETE' });
  await matFile('#ff00aa');
  await send('Page.navigate', { url: URL_ }, s);
  let files = [];
  await step('打開', async () => {
    await waitFor('!!window.procgenEditor?.generated', '生成的結果');
    files = await evaluate("[...document.getElementById('fileSelect').options].map(o=>o.value).filter(Boolean)");
    if (!files.length) throw new Error('專案沒有生成設定檔（public/procgen/*.procgen.json）');
    console.log(`    生成設定檔：${files.join('、')}`);
  });

  for (const file of files) {
    let before2d = '';
    await step(`${file}：打開`, async () => {
      await evaluate(`procgenEditor.openFile(${JSON.stringify(file)})`);
      await waitFor(`procgenEditor.name===${JSON.stringify(file)}&&!!procgenEditor.generated`, '打開');
      const issues = await evaluate('procgenEditor.generated.issues.filter(i=>i.level==="error").map(i=>i.message)');
      if (issues.length) throw new Error(`生成有錯誤：${issues.join('；')}`);
      const gen = await evaluate('procgenEditor.doc.generator');
      console.log(`    ${gen}・${await evaluate("document.getElementById('genLabel').textContent")}`);
    });

    await step(
      `${file}：換種子、變化`,
      async () => {
        const seed = await evaluate("document.getElementById('seedInput').value");
        await click('#nextSeedBtn');
        await click('#nextSeedBtn');
        await click('#prevSeedBtn');
        await click('#diceBtn');
        if (!(await evaluate('procgenEditor.dirty'))) throw new Error('換種子後沒有標成改過');
        if (!(await evaluate("document.getElementById('variantsBox').checked"))) await click('#variantsBox');
        await waitFor("document.querySelectorAll('#variantStrip canvas').length>=6", '變化的縮圖');
        await click('#moreVariantsBtn');
        await sleep(600);
        await evaluate(`procgenEditor.setSeed(${JSON.stringify(Number.isNaN(Number(seed)) ? seed : Number(seed))})`);
      },
      { timing: true },
    );

    await step(`${file}：改參數、復原`, async () => {
      const before = await evaluate('JSON.stringify(procgenEditor.doc)');
      await click('#randomParamsBtn');
      await sleep(400);
      if ((await evaluate('JSON.stringify(procgenEditor.doc)')) === before) throw new Error('隨機參數沒有改到');
      await click('#undoBtn');
      await sleep(300);
      if ((await evaluate('JSON.stringify(procgenEditor.doc)')) !== before) throw new Error('復原後和原本不一樣');
      await click('#redoBtn');
      await click('#undoBtn');
    });

    await step(
      `${file}：2D 預覽的滑鼠`,
      async () => {
        await evaluate("procgenEditor.setView('2d')");
        const r = await evaluate(
          "(()=>{const b=document.getElementById('view2d').getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()",
        );
        for (const [dx, dy] of [
          [0, 0],
          [40, 10],
          [-60, 30],
          [20, -40],
        ]) {
          await mouse('mouseMoved', r.x + dx, r.y + dy);
          await sleep(60);
        }
        // 拖曳平移（空白的地方；賽道的控制點會被拖成手動，之後還原）
        before2d = await evaluate('JSON.stringify(procgenEditor.doc)');
        await mouse('mousePressed', r.x + 5, r.y + 5, 1);
        await mouse('mouseMoved', r.x + 45, r.y + 25, 1);
        await mouse('mouseReleased', r.x + 45, r.y + 25);
        await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: r.x, y: r.y, deltaX: 0, deltaY: -240 }, s);
        await send(
          'Input.dispatchMouseEvent',
          { type: 'mousePressed', x: r.x, y: r.y, button: 'right', buttons: 2, clickCount: 1 },
          s,
        );
        await send(
          'Input.dispatchMouseEvent',
          { type: 'mouseReleased', x: r.x, y: r.y, button: 'right', buttons: 0, clickCount: 1 },
          s,
        );
        await sleep(200);
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' }, s);
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' }, s);
        await click('#fitBtn');
      },
      { timing: true },
    );

    // 拖曳可能改到賽道的控制點：復原回去（重新生成，不計速度）
    await step(`${file}：復原 2D 的修改`, async () => {
      while ((await evaluate('JSON.stringify(procgenEditor.doc)')) !== before2d) {
        if (await evaluate("document.getElementById('undoBtn').disabled")) throw new Error('復原不回原本的樣子');
        await click('#undoBtn');
      }
    });

    await step(`${file}：3D 預覽`, async () => {
      await click('#v3dBtn');
      await waitFor('!!procgenEditor.preview3d', '3D 預覽', 120);
      await sleep(2500);
      await click('#fitBtn');
    });

    await step(`${file}：外觀選材質檔，改材質檔後 3D 預覽跟著變`, async () => {
      const url = `materials/${matName}`;
      const colors = `(()=>{const out=new Set();procgenEditor.preview3d.render.scene.traverse(o=>{if(o.isMesh&&o.material?.name===${JSON.stringify(url)})out.add(o.material.color.getHexString())});return [...out].join()})()`;
      const n = await evaluate(
        `(()=>{const a=[...document.querySelectorAll('select')].filter(x=>[...x.options].some(o=>o.value===${JSON.stringify(url)}));if(!a.length)return 0;a[0].value=${JSON.stringify(url)};a[0].dispatchEvent(new Event('change'));return a.length})()`,
      );
      if (!n) throw new Error('外觀沒有可以選材質檔的欄位');
      await waitFor(`${colors}==='ff00aa'`, '3D 預覽用材質檔');
      await matFile('#00ffaa');
      await waitFor(`${colors}==='00ffaa'`, '存檔後 3D 預覽更新');
      await matFile('#ff00aa');
      await click('#undoBtn');
      await sleep(500);
    });

    // 第一次打開要編譯著色器：之後轉動視角的速度才算
    await step(
      `${file}：3D 預覽轉動`,
      async () => {
        const r = await evaluate(
          "(()=>{const b=document.getElementById('view3d').getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()",
        );
        await mouse('mousePressed', r.x, r.y, 1);
        for (let i = 1; i <= 20; i++) {
          await mouse('mouseMoved', r.x + i * 8, r.y + i * 2, 1);
          await sleep(30);
        }
        await mouse('mouseReleased', r.x + 160, r.y + 40);
        await sleep(500);
        await click('#v2dBtn');
      },
      { timing: true },
    );

    await step(`${file}：沒有改到`, async () => {
      if (await evaluate('procgenEditor.dirty')) {
        // 換種子會標成改過：重新打開檔案丟掉（不存檔）
        await evaluate(`procgenEditor.openFile(${JSON.stringify(file)}, { discard: true })`);
        await sleep(400);
      }
    });
  }

  await step('遊戲', async () => {
    await send('Page.navigate', { url: `${origin}/` }, s);
    await waitFor("!!document.querySelector('canvas')", '遊戲畫面', 120);
    await sleep(5000);
  });
}

try {
  await main();
} catch (e) {
  console.error(e);
  failed = true;
} finally {
  await cleanup().catch(() => {});
  chrome.kill();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
