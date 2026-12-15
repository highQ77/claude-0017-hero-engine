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
  // ───────── 第三輪 ─────────
  const ctrlDrag = async (x0, y0, x1, y1) => {
    await mouse('mouseMoved', x0, y0);
    await send(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x: x0, y: y0, button: 'left', buttons: 1, clickCount: 1, modifiers: 4 },
      s,
    );
    for (let i = 1; i <= 8; i++) {
      await send(
        'Input.dispatchMouseEvent',
        {
          type: 'mouseMoved',
          x: x0 + ((x1 - x0) * i) / 8,
          y: y0 + ((y1 - y0) * i) / 8,
          button: 'left',
          buttons: 1,
          modifiers: 4,
        },
        s,
      );
      await sleep(16);
    }
    await send(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: x1, y: y1, button: 'left', buttons: 0, clickCount: 1, modifiers: 4 },
      s,
    );
    await sleep(200);
  };
  const status = () => evaluate("document.getElementById('statusBar').textContent");
  await key('Digit1', '1');
  for (const [code, name] of [
    ['KeyK', '推移'],
    ['KeyL', '收縮'],
  ])
    await step(
      `高度：${name}`,
      async () => {
        await key(code, code.slice(3).toLowerCase());
        await drag();
      },
      { timing: true },
    );
  await step('高度：斜面整平（設定斜面、再畫）', async () => {
    await key('KeyJ', 'j');
    await drag(300);
    if (!/斜面設好了/.test(await status())) throw new Error(`拖曳之後提示列是「${await status()}」`);
    await drag(400);
    await ctrlDrag(380, 480, 620, 520);
  });
  await step('整平：⌘/Ctrl＋點一下吸取高度', async () => {
    await key('KeyR', 'r');
    await ctrlDrag(500, 500, 500, 500);
    if (!(await evaluate("document.getElementById('flattenFixed').checked"))) throw new Error('吸取之後「固定」沒有勾');
    await evaluate("(()=>{document.getElementById('flattenFixed').click();return true})()");
  });
  await step(
    '對稱繪製（四向）',
    async () => {
      await evaluate(
        "(()=>{const s=document.getElementById('symmetry');s.value='xz';s.dispatchEvent(new Event('change'));return true})()",
      );
      await key('KeyQ', 'q');
      await drag(400);
      await key('Digit2', '2');
      await drag(300);
      await evaluate(
        "(()=>{const s=document.getElementById('symmetry');s.value='none';s.dispatchEvent(new Event('change'));return true})()",
      );
    },
    { timing: true },
  );
  await step('Tab 換貼圖層', async () => {
    await key('Digit2', '2');
    const before = await evaluate("document.querySelector('#layerSeg button.active')?.textContent");
    await key('Tab', 'Tab');
    const after = await evaluate("document.querySelector('#layerSeg button.active')?.textContent");
    if (before === after) throw new Error(`按 Tab 沒有換層（還是 ${after}）`);
  });
  await step('單棵擺放：⌘/Ctrl＋拖曳框選', async () => {
    await key('Digit3', '3');
    await key('KeyG', 'g');
    for (const [x, y] of [
      [460, 480],
      [520, 500],
    ]) {
      await mouse('mousePressed', x, y, 1);
      await mouse('mouseReleased', x, y);
      await sleep(150);
    }
    await ctrlDrag(330, 400, 660, 600);
    for (let i = 0; i < 10 && !/選了 \d+ 棵/.test(await status()); i++) await sleep(100);
    if (!/選了 \d+ 棵/.test(await status())) throw new Error(`框選之後提示列是「${await status()}」`);
    await key('Period', '.');
    await key('Escape', 'Escape');
    await key('KeyG', 'g');
  });
  await step('物件：放模型、整平地基', async () => {
    await key('KeyC', 'c');
    const model = await evaluate(
      "(()=>{const s=document.getElementById('propModelSel');const o=[...s.options].find(o=>o.value);if(!o)return '';s.value=o.value;s.dispatchEvent(new Event('change'));return o.value})()",
    );
    if (!model) {
      console.log('    （專案沒有 .glb，略過放模型）');
      return;
    }
    await mouse('mouseMoved', 500, 500);
    await mouse('mousePressed', 500, 500, 1);
    await mouse('mouseReleased', 500, 500);
    await sleep(500);
    const n = await evaluate("document.getElementById('propCount').textContent");
    if (!/^1 個/.test(n)) throw new Error(`放了一個之後數量是「${n}」`);
    await click('#propFlattenBtn');
    await sleep(1500);
    await key('Period', '.');
  });
  await step('量測與尋路', async () => {
    await key('KeyN', 'n');
    await evaluate("(()=>{const c=document.getElementById('measurePath');if(!c.checked)c.click();return true})()");
    await drag(300);
    const t = await status();
    if (!/水平 .* m/.test(t) || !/尋路/.test(t)) throw new Error(`量測之後提示列是「${t}」`);
  });
  await step('湖', async () => {
    await click('#addLakeBtn');
    await sleep(300);
    const n = await evaluate("document.querySelectorAll('#lakes .layer').length");
    if (n < 1) throw new Error('按「＋ 湖」沒有新增');
    await evaluate(
      "(()=>{const r=document.querySelector('#lakes input[type=range]');r.value=String(Number(r.value)+1);r.dispatchEvent(new Event('input'));r.dispatchEvent(new Event('change'));return true})()",
    );
  });
  await step('路：橋、路面、隧道口', async () => {
    await key('KeyP', 'p');
    await evaluate(
      "(()=>{const row=document.querySelector('#paths .layer');const boxes=[...row.querySelectorAll('label')].filter(l=>/路面|橋/.test(l.textContent));for(const l of boxes)l.querySelector('input').click();return true})()",
    );
    await sleep(300);
  });
  await step('光線預覽', async () => {
    await evaluate("(()=>{document.getElementById('lightOn').click();return true})()");
    for (const h of ['6', '18', '22']) {
      await evaluate(
        `(()=>{const r=document.getElementById('lightHour');r.value='${h}';r.dispatchEvent(new Event('input'));return true})()`,
      );
      await sleep(150);
    }
    await evaluate("(()=>{document.getElementById('lightOn').click();return true})()");
  });
  await step('歷史面板：點一下回到之前', async () => {
    const n = await evaluate("document.querySelectorAll('#history .hist').length");
    if (n < 3) throw new Error(`歷史只有 ${n} 列`);
    await evaluate("(()=>{document.querySelectorAll('#history .hist')[1].click();return true})()");
    await sleep(500);
    const future = await evaluate("document.querySelectorAll('#history .hist.future').length");
    if (!future) throw new Error('回到之前之後沒有可以重做的步驟');
    await evaluate(
      "(()=>{const l=[...document.querySelectorAll('#history .hist')];l[l.length-1].click();return true})()",
    );
    await sleep(500);
  });
  await step('面板收合：點標題收起來、展開，Alt＋點一下只展開一個', async () => {
    const title = (t) =>
      `[...document.querySelectorAll('.side > .sec')].find(s=>s.querySelector('.panel-title').textContent.trim()==='${t}')`;
    const collapsed = (t) => evaluate(`${title(t)}.classList.contains('collapsed')`);
    await realClick('.side > .sec:nth-child(1) > .panel-title');
    if (!(await collapsed('筆刷'))) throw new Error('點「筆刷」標題沒有收起來');
    const h = await evaluate(`${title('筆刷')}.getBoundingClientRect().height`);
    if (h > 60) throw new Error(`收起來的「筆刷」還有 ${h}px 高`);
    await realClick('.side > .sec:nth-child(1) > .panel-title');
    if (await collapsed('筆刷')) throw new Error('再點一下沒有展開');
    await evaluate(
      `(()=>{${title('地表')}.querySelector('.panel-title').dispatchEvent(new MouseEvent('click',{altKey:true,bubbles:true}));return true})()`,
    );
    const open = await evaluate(
      "[...document.querySelectorAll('.side > .sec:not(.collapsed)')].map(s=>s.querySelector('.panel-title').textContent.trim()).join(',')",
    );
    if (open !== '地表') throw new Error(`Alt＋點「地表」之後展開的是：${open}`);
    // 重新整理之後還記得
    const saved = await evaluate(
      "localStorage.getItem('hero-terrain-editor') ?? Object.keys(localStorage).map(k=>localStorage.getItem(k)).find(v=>v&&v.includes('collapsed'))",
    );
    if (!saved || !saved.includes('collapsed')) throw new Error('收合的狀態沒有存起來');
    // 全部展開回來（後面的步驟要用）
    await evaluate(
      "(()=>{for(const s of document.querySelectorAll('.side > .sec.collapsed'))s.querySelector('.panel-title').click();return true})()",
    );
    if (await evaluate("document.querySelectorAll('.side > .sec.collapsed').length")) throw new Error('沒有全部展開');
  });
  await step('視角導覽：數字鍵盤、拖曳左上角的軸', async () => {
    const r = JSON.parse(
      await evaluate(
        "(()=>{const e=document.querySelector('.nav-gizmo');if(!e)throw new Error('沒有視角導覽');const r=e.getBoundingClientRect();return JSON.stringify([r.left+r.width/2,r.top+r.height/2])})()",
      ),
    );
    await key('Numpad7', '7');
    await sleep(500);
    await key('Numpad1', '1');
    await sleep(500);
    await mouse('mouseMoved', r[0], r[1] + 20);
    await mouse('mousePressed', r[0], r[1] + 20, 1);
    for (let i = 1; i <= 8; i++) {
      await mouse('mouseMoved', r[0] + i * 4, r[1] + 20 - i * 2, 1);
      await sleep(16);
    }
    await mouse('mouseReleased', r[0] + 32, r[1] + 4);
    await sleep(300);
    await key('KeyF', 'f');
  });
  await step('真實光影：開、改時間與雲量、程式碼、關', async () => {
    const r = await evaluate(`(async()=>{
      const $=(id)=>document.getElementById(id);
      const on=$('lightOn'), real=$('lightReal');
      const wasOn=on.checked, wasReal=real.checked;
      if(!on.checked) on.click();
      if(!real.checked) real.click();
      if($('lightRealBox').hidden) throw new Error('真實光影的選項沒有顯示');
      for (const [id,v] of [['lightHour','17.5'],['lightClouds','0.7'],['lightExposure','0.6']]) { $(id).value=v; $(id).dispatchEvent(new Event('input')); }
      await new Promise(r=>setTimeout(r,600));
      const code=$('codeBox').textContent;
      if(!code.includes('setEnvironment(world, { hour: 17.5')) throw new Error('程式碼沒有 setEnvironment：'+code.slice(-200));
      if(!/<environment [^>]*clouds="0[.]7"/.test(code)) throw new Error('程式碼沒有場景設定');
      real.click();
      await new Promise(r=>setTimeout(r,300));
      if(/setEnvironment/.test($('codeBox').textContent)) throw new Error('關掉後程式碼還有 setEnvironment');
      if(wasReal) real.click();
      if(!wasOn) on.click();
      return 'ok';
    })()`);
    if (r !== 'ok') throw new Error(r);
  });
  await step('AO：開、調強度、程式碼、關', async () => {
    const r = await evaluate(`(async()=>{
      const $=(id)=>document.getElementById(id);
      const on=$('aoOn');
      if(on.checked) on.click();
      on.click();
      if($('aoBox').hidden) throw new Error('AO 的選項沒有顯示');
      if($('toSceneRow').hidden) throw new Error('沒有「加到遊戲場景」');
      $('aoIntensity').value='1.5'; $('aoIntensity').dispatchEvent(new Event('input'));
      await new Promise(r=>setTimeout(r,800));
      const code=$('codeBox').textContent;
      if(!code.includes('ao: { enabled: true, radius: 2, intensity: 1.5 }')) throw new Error('程式碼沒有 AO：'+code.slice(-300));
      on.click();
      await new Promise(r=>setTimeout(r,300));
      if(!$('aoBox').hidden) throw new Error('關掉後還顯示 AO 的選項');
      if($('codeBox').textContent.includes('PostProcessingPlugin')) throw new Error('關掉後程式碼還有 AO');
      return 'ok';
    })()`);
    if (r !== 'ok') throw new Error(r);
  });
  await step('貼花：點一下貼上、旋轉、刪掉', async () => {
    await key('KeyV', 'v');
    await mouse('mouseMoved', 520, 520);
    await mouse('mousePressed', 520, 520, 1);
    await mouse('mouseReleased', 520, 520);
    await sleep(400);
    const n = await evaluate("document.getElementById('decalCount').textContent");
    if (!/^1 個/.test(n)) throw new Error(`貼了一個之後數量是「${n}」`);
    await key('Period', '.');
    await key('Equal', '=');
    // 再貼一個、刪掉它（第一個留著，截圖看得到）
    await mouse('mouseMoved', 600, 560);
    await mouse('mousePressed', 600, 560, 1);
    await mouse('mouseReleased', 600, 560);
    await sleep(300);
    await key('Delete', 'Delete');
    await sleep(200);
    const m = await evaluate("document.getElementById('decalCount').textContent");
    if (!/^1 個/.test(m)) throw new Error(`貼兩個、刪掉一個之後數量是「${m}」`);
  });
  await step('湖：點一下照地形填滿', async () => {
    const before = await evaluate("document.querySelectorAll('#lakes .layer').length");
    await click('#fillLakeBtn');
    await mouse('mouseMoved', 500, 520);
    await mouse('mousePressed', 500, 520, 1);
    await mouse('mouseReleased', 500, 520);
    await sleep(600);
    const after = await evaluate("document.querySelectorAll('#lakes .layer').length");
    if (after !== before + 1) throw new Error(`點一下填滿之後湖從 ${before} 個變成 ${after} 個`);
  });
  await step('洞口的岩石、和存檔比較', async () => {
    await evaluate("(()=>{const c=document.getElementById('rimOn');if(!c.checked)c.click();return true})()");
    await sleep(300);
    // 最後停在「和存檔比較」（截圖看得到改過的地方），下一步再關掉
    for (const v of ['walkable', 'none', 'diff']) {
      await evaluate(
        `(()=>{const s=document.getElementById('overlaySel');s.value='${v}';s.dispatchEvent(new Event('change'));return true})()`,
      );
      await sleep(400);
    }
  });
  await step('匯出（高度圖、網格、俯視圖）', async () => {
    await evaluate(
      "(()=>{const s=document.getElementById('overlaySel');s.value='none';s.dispatchEvent(new Event('change'));return true})()",
    );
    for (const v of ['height-png', 'glb', 'map']) {
      await evaluate(
        `(()=>{const s=document.getElementById('exportSel');s.value='${v}';s.dispatchEvent(new Event('change'));return true})()`,
      );
      let ok = false;
      for (let i = 0; i < 40 && !ok; i++) {
        await sleep(250);
        ok = await evaluate("[...document.querySelectorAll('.dlg-message')].some(e=>/匯出了/.test(e.textContent))");
      }
      if (!ok) throw new Error(`匯出 ${v} 之後沒有出現說明`);
      await evaluate("(()=>{document.querySelector('.dlg button').click();return true})()");
      await sleep(200);
    }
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
