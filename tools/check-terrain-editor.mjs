#!/usr/bin/env node
/**
 * 地形編輯器的 UI 檢查：用無畫面的 Chrome 打開地形編輯器，每個模式、每個工具都畫一筆，
 * 收集錯誤、量畫面速度（不存檔）。開發伺服器要先開著（node hero dev）。
 *
 *   node tools/check-terrain-editor.mjs                       檢查 http://localhost:5173/terrain-editor.html
 *   --url=http://localhost:5173/terrain-editor.html?file=island   換網址（例如指定地形）
 *   --shots=資料夾                                              每一步存一張截圖
 *   --slow=50                                                   畫的時候每幀超過幾毫秒算太慢（看第 95 百分位，預設 50）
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
const URL_ = arg('url', 'http://localhost:5173/terrain-editor.html');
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

const profile = mkdtempSync(join(tmpdir(), 'hero-terrain-check-'));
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
  const key = async (code, k = '') => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', code, key: k }, s);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', code, key: k }, s);
  };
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
  const drag = async (ms = 800) => {
    await mouse('mouseMoved', 350, 500);
    await mouse('mousePressed', 350, 500, 1);
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const t = (Date.now() - t0) / ms;
      await mouse('mouseMoved', 350 + t * 300, 480 + Math.sin(t * 9) * 60, 1);
      await sleep(16);
    }
    await mouse('mouseReleased', 650, 500);
    await sleep(300);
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

  // 用真的滑鼠點（element.click() 不經過 3D 畫面的事件處理，抓不到「按鈕被畫面搶走」的問題）
  const realClick = async (selector) => {
    const box = await evaluate(
      `(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw new Error('找不到 ${selector}');const r=e.getBoundingClientRect();return JSON.stringify([r.x+r.width/2,r.y+r.height/2])})()`,
    );
    const [x, y] = JSON.parse(box);
    await mouse('mouseMoved', x, y);
    await mouse('mousePressed', x, y, 1);
    await mouse('mouseReleased', x, y);
    await sleep(100);
  };

  await send('Page.navigate', { url: URL_ }, s);
  await step('打開', async () => {
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      const ready = await evaluate(
        "document.getElementById('viewMsg')?.hidden === true && !!document.querySelector('#viewport canvas')",
      );
      if (ready) return;
    }
    throw new Error('15 秒內沒有載入地形（#viewMsg 還在，或沒有 3D 畫面）');
  });
  await step('第一次使用的說明', async () => {
    const shown = await evaluate("document.getElementById('guide')?.hidden === false");
    if (!shown) throw new Error('第一次打開沒有顯示說明');
    const before = await evaluate("document.getElementById('guideSteps').textContent");
    await realClick('#guideNext');
    const after = await evaluate("document.getElementById('guideSteps').textContent");
    if (before === after) throw new Error(`按「下一步」沒有換頁（還是 ${after}）`);
    await realClick('#guidePrev');
    await realClick('#guideSkip');
    if (!(await evaluate("document.getElementById('guide').hidden"))) throw new Error('略過之後說明還在');
  });
  await sleep(1500);
  await step('畫面有東西', async () => {
    const r = await send(
      'Page.captureScreenshot',
      { format: 'png', clip: { x: 0, y: 100, width: 1000, height: 780, scale: 0.25 } },
      s,
    );
    // 很小的 PNG 表示整片同一個顏色（沒有畫出地形）
    if (r.result.data.length < 3000) throw new Error('3D 畫面是空的');
  });
  // 高度：每個工具畫一筆
  await key('Digit1', '1');
  for (const [code, name] of [
    ['KeyQ', '升高'],
    ['KeyW', '降低'],
    ['KeyE', '平滑'],
    ['KeyR', '整平'],
    ['KeyT', '雜訊'],
    ['KeyY', '梯田'],
    ['KeyU', '坡道'],
    ['KeyI', '蓋章'],
    ['KeyO', '侵蝕'],
    ['KeyH', '洞'],
  ])
    await step(
      `高度：${name}`,
      async () => {
        await key(code, code.slice(3).toLowerCase());
        await drag();
      },
      { timing: true },
    );
  await key('KeyQ', 'q');
  await step(
    '高度：形狀筆刷（岩塊）＋遮罩',
    async () => {
      await click('#shapes button:nth-child(3)');
      await evaluate("(()=>{const c=document.getElementById('maskSlopeOn');c.click();return true})()");
      await drag();
      await evaluate(
        "(()=>{document.getElementById('maskSlopeOn').click();document.querySelector('#shapes button').click();return true})()",
      );
    },
    { timing: true },
  );
  await step('提示列', async () => {
    const t = await evaluate("document.getElementById('statusBar').textContent");
    if (!t) throw new Error('提示列是空的');
  });
  await step('筆刷預設', async () => {
    await evaluate(
      "(()=>{[...document.querySelectorAll('#presets .chip')].find(b=>b.textContent==='懸崖').click();return true})()",
    );
    const r = await evaluate("document.getElementById('radius').value");
    if (Number(r) !== 5) throw new Error(`套用「懸崖」之後半徑是 ${r}，應該是 5`);
    await evaluate(
      "(()=>{[...document.querySelectorAll('#presets .chip')].find(b=>b.textContent==='大山丘').click();return true})()",
    );
  });
  await step('復原、重做', async () => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'KeyZ', key: 'z', modifiers: 4 }, s);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'KeyZ', key: 'z', modifiers: 4 }, s);
    await sleep(200);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'KeyZ', key: 'z', modifiers: 4 | 8 }, s);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'KeyZ', key: 'z', modifiers: 4 | 8 }, s);
    await sleep(200);
  });
  await step(
    '貼圖',
    async () => {
      await key('Digit2', '2');
      await key('Digit4', '4');
      await drag();
    },
    { timing: true },
  );
  await step(
    '植被',
    async () => {
      await key('Digit3', '3');
      await key('Digit4', '4');
      await drag();
    },
    { timing: true },
  );
  await step('植被：單棵擺放', async () => {
    await key('KeyG', 'g');
    await mouse('mousePressed', 500, 500, 1);
    await mouse('mouseReleased', 500, 500);
    await sleep(300);
    await key('KeyG', 'g');
  });
  await step('路與河', async () => {
    await key('KeyP', 'p');
    for (const [x, y] of [
      [400, 450],
      [500, 520],
      [600, 470],
    ]) {
      await mouse('mousePressed', x, y, 1);
      await mouse('mouseReleased', x, y);
      await sleep(150);
    }
  });
  const ctrl = async (code, k) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', code, key: k, modifiers: 4 }, s);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', code, key: k, modifiers: 4 }, s);
  };
  await step(
    '選取範圍：框選、複製、旋轉、貼上、搬移',
    async () => {
      await key('KeyB', 'b');
      await mouse('mouseMoved', 420, 440);
      await mouse('mousePressed', 420, 440, 1);
      for (let i = 1; i <= 10; i++) {
        await mouse('mouseMoved', 420 + i * 12, 440 + i * 8, 1);
        await sleep(16);
      }
      await mouse('mouseReleased', 540, 520);
      await sleep(200);
      const sel = await evaluate("document.getElementById('statusBar').textContent");
      if (!/選了/.test(sel)) throw new Error(`框選之後提示列是「${sel}」`);
      await ctrl('KeyC', 'c');
      await key('Period', '.');
      await mouse('mouseMoved', 650, 450);
      await sleep(100);
      const paste = await evaluate("document.getElementById('statusBar').textContent");
      if (!/貼上/.test(paste)) throw new Error(`複製之後提示列是「${paste}」`);
      await mouse('mousePressed', 650, 450, 1);
      await mouse('mouseReleased', 650, 450);
      await sleep(300);
      await ctrl('KeyX', 'x');
      await mouse('mouseMoved', 500, 560);
      await mouse('mousePressed', 500, 560, 1);
      await mouse('mouseReleased', 500, 560);
      await sleep(300);
      await ctrl('KeyZ', 'z');
      await sleep(200);
    },
    { timing: true },
  );
  await step(
    '編輯圖層：新增、畫、關掉、復原',
    async () => {
      await click('#addHeightLayerBtn');
      await key('Digit1', '1');
      await key('KeyQ', 'q');
      await drag(400);
      await evaluate("(()=>{document.querySelector('#heightLayers .hl input[type=checkbox]').click();return true})()");
      await sleep(200);
      await ctrl('KeyZ', 'z');
      await sleep(200);
      const n = await evaluate("document.querySelectorAll('#heightLayers .hl').length");
      if (n < 2) throw new Error(`復原之後圖層剩 ${n} 列`);
      const vis = await evaluate("document.querySelector('#heightLayers .hl input[type=checkbox]').checked");
      if (!vis) throw new Error('復原之後圖層還是關掉的');
    },
    { timing: true },
  );
  await step('疊加：坡度、等高線、能不能走', async () => {
    for (const v of ['slope', 'contour', 'walkable', 'none']) {
      await evaluate(
        `(()=>{const s=document.getElementById('overlaySel');s.value='${v}';s.dispatchEvent(new Event('change'));return true})()`,
      );
      await sleep(300);
    }
  });
  await step('小地圖', async () => {
    await key('KeyM', 'm');
    await sleep(200);
    await key('KeyM', 'm');
    await sleep(200);
    // 小地圖關著時工具列的「？ 說明」還是點得到；? 快速鍵打開、Esc 關掉
    await key('KeyM', 'm');
    await sleep(200);
    await realClick('#guideBtn');
    if (await evaluate("document.getElementById('guide').hidden")) throw new Error('按「？ 說明」沒有打開說明');
    await realClick('#guideSkip');
    if (!(await evaluate("document.getElementById('guide').hidden"))) throw new Error('按「略過」沒有關掉說明');
    await key('KeyM', 'm');
    await send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'Slash', key: '?', text: '?', modifiers: 8 }, s);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'Slash', key: '?', modifiers: 8 }, s);
    await sleep(100);
    if (await evaluate("document.getElementById('guide').hidden")) throw new Error('按 ? 沒有打開說明');
    await key('Escape', 'Escape');
    await sleep(100);
    if (!(await evaluate("document.getElementById('guide').hidden"))) throw new Error('按 Esc 沒有關掉說明');
  });
  await step(
    '試玩',
    async () => {
      await key('Digit1', '1');
      await mouse('mouseMoved', 500, 500);
      await sleep(200);
      await key('Enter', 'Enter');
      await sleep(300);
      await send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'KeyW', key: 'w' }, s);
      await sleep(1000);
      await send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'KeyW', key: 'w' }, s);
      await key('Escape', 'Escape');
      await sleep(300);
    },
    { timing: true },
  );

  await step('自動備份與恢復', async () => {
    await evaluate("(()=>{dispatchEvent(new Event('pagehide'));return true})()");
    let has = false;
    for (let i = 0; i < 20 && !has; i++) {
      await sleep(200);
      has = await evaluate(
        "new Promise(r=>{const q=indexedDB.open('hero-terrain-editor',1);q.onsuccess=()=>{const t=q.result.transaction('backups','readonly').objectStore('backups').count();t.onsuccess=()=>{r(t.result>0);q.result.close()}};q.onerror=()=>r(false)})",
      );
    }
    if (!has) throw new Error('沒有寫入備份');
    // 重新整理（不存檔）：要問恢復
    await send('Page.reload', { ignoreCache: false }, s);
    let asked = false;
    for (let i = 0; i < 60 && !asked; i++) {
      await sleep(250);
      asked = await evaluate("[...document.querySelectorAll('.dlg-message')].some(e=>/恢復/.test(e.textContent))");
    }
    if (!asked) throw new Error('重新整理之後沒有問要不要恢復');
    await evaluate(
      "(()=>{[...document.querySelectorAll('.dlg button')].find(b=>b.textContent==='恢復').click();return true})()",
    );
    await sleep(800);
    const dirty = await evaluate("document.title + ' ' + (document.getElementById('docName')?.textContent ?? '')");
    if (!/[*●•]|未儲存|還沒/.test(dirty)) console.log(`    （恢復後的標題：${dirty}）`);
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
