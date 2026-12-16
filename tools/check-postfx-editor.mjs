#!/usr/bin/env node
/**
 * 後製編輯器的 UI 檢查：用無畫面的 Chrome 打開後製編輯器，開關每一組效果、拉滑桿、拖色輪、比較、示波器、
 * 光影時段、自訂效果、像素比、場景預覽，收集錯誤、量畫面速度（不存檔）。開發伺服器要先開著（node hero dev）。
 *
 *   node tools/check-postfx-editor.mjs                        檢查 http://localhost:5173/postfx-editor.html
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
const URL_ = arg('url', 'http://localhost:5173/postfx-editor.html');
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

const profile = mkdtempSync(join(tmpdir(), 'hero-postfx-check-'));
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
  /** 預覽用到的效果（passNames） */
  const passes = () => evaluate('postfxEditor.preview.postfx.passNames.join(",")');
  /** 按某一組的「開／關」 */
  const toggleGroup = (title) =>
    evaluate(
      `(()=>{const h=[...document.querySelectorAll('.sec-head')].find(x=>x.querySelector('.t')?.firstChild?.textContent===${JSON.stringify(title)});if(!h)throw new Error('找不到 ${title}');h.querySelector('button').click();return true})()`,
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

  await send('Page.navigate', { url: URL_ }, s);
  await step('打開', async () => {
    await waitFor(
      "!!document.querySelector('#view canvas') && document.querySelectorAll('#params .sec').length > 5",
      '預覽與設定面板',
    );
    await sleep(1500);
  });

  await step(
    '每一組效果開關',
    async () => {
      for (const g of ['光暈', '環境光遮蔽', '景深', '底片顆粒', '暗角', '調色']) {
        const on = await evaluate(
          `[...document.querySelectorAll('.sec')].find(x=>x.querySelector('.t')?.firstChild?.textContent===${JSON.stringify(g)})?.classList.contains('off')===false`,
        );
        if (!on) await toggleGroup(g);
        await sleep(500);
      }
      const p = await passes();
      for (const n of ['bloom', 'ao', 'dof', 'film'])
        if (!p.includes(n)) throw new Error(`開了效果，passNames 沒有 ${n}：${p}`);
    },
    { timing: true },
  );

  await step(
    '調色：白平衡、色輪、分離色調、色相',
    async () => {
      await slide('色溫', 0.8);
      await slide('色偏', 0.3);
      await slide('色相旋轉', 0.55);
      await slide('自然飽和度', 0.7);
      // 拖曳「陰影」色輪
      const box = await evaluate(
        "(()=>{const c=document.querySelector('.wheel canvas');c.scrollIntoView();const r=c.getBoundingClientRect();return JSON.stringify([r.x+r.width/2,r.y+r.height/2])})()",
      );
      const [x, y] = JSON.parse(box);
      await mouse('mouseMoved', x, y);
      await mouse('mousePressed', x, y, 1);
      for (let i = 1; i <= 8; i++) {
        await mouse('mouseMoved', x + i * 3, y - i * 2, 1);
        await sleep(16);
      }
      await mouse('mouseReleased', x + 24, y - 16);
      await sleep(600);
      const lift = await evaluate('JSON.stringify(postfxEditor.doc.settings.color.lift)');
      if (lift === '[0,0,0]') throw new Error('拖曳色輪沒有改到 lift');
      const p = await passes();
      if (!/grade\.[wlsh]+/.test(p)) throw new Error(`調色的 shader 沒有換成進階版本：${p}`);
    },
    { timing: true },
  );

  await step('復原、重做', async () => {
    const before = await evaluate('JSON.stringify(postfxEditor.doc.settings.color)');
    await click('#undoBtn');
    await sleep(200);
    const undone = await evaluate('JSON.stringify(postfxEditor.doc.settings.color)');
    if (undone === before) throw new Error('復原沒有改變');
    await click('#redoBtn');
    await sleep(200);
    if ((await evaluate('JSON.stringify(postfxEditor.doc.settings.color)')) !== before)
      throw new Error('重做沒有回到原本');
  });

  await step('比較（左右）與空白鍵', async () => {
    await click('#compareBtn');
    await sleep(600);
    if (!(await passes()).includes('compare')) throw new Error('比較模式沒有 compare');
    await send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'Space', key: ' ' }, s);
    await sleep(400);
    const bypass = await evaluate("!document.getElementById('bypassBadge').hidden");
    await send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'Space', key: ' ' }, s);
    if (!bypass) throw new Error('按住空白鍵沒有顯示原始畫面');
    await click('#compareBtn');
    await sleep(300);
  });

  await step('和另一個預設檔比較（A／B）', async () => {
    const other = await evaluate(
      "(()=>{const o=[...document.querySelectorAll('#compareWith option')].find(o=>o.value);return o?o.value:''})()",
    );
    if (!other) return console.log('    （只有一個預設檔，略過）');
    await pick('#compareWith', other);
    await waitFor(
      "!document.getElementById('abImage').hidden && document.getElementById('abImage').width > 0",
      '拍好比較的畫面',
      40,
    );
    if ((await passes()).includes('compare')) throw new Error('A／B 時不該用原始畫面的 compare');
    await shot('AB比較中');
    await pick('#compareWith', '');
    await click('#compareBtn');
    await sleep(300);
  });

  await step('新增：從場景匯入', async () => {
    const has = await evaluate("document.querySelectorAll('#sourceSelect optgroup option').length > 0");
    if (!has) return console.log('    （專案沒有場景，略過）');
    await click('#newBtn');
    await sleep(300);
    // 有沒存的修改時先確認放棄
    await evaluate(
      "(()=>{const b=[...document.querySelectorAll('.dlg button')].find(b=>b.textContent==='放棄修改');b?.click();return true})()",
    );
    await sleep(300);
    await evaluate(
      "(()=>{const b=[...document.querySelectorAll('.dlg button')].find(b=>b.textContent==='從場景匯入');if(!b)throw new Error('沒有「從場景匯入」');b.click();return true})()",
    );
    await sleep(800);
    const name = await evaluate('postfxEditor.doc.name');
    if (!name) throw new Error('匯入後沒有名稱');
    console.log(`    （匯入：${name}）`);
  });

  await step('示波器', async () => {
    await pick('#scopeSelect', 'histogram');
    await sleep(900);
    await pick('#scopeSelect', 'waveform');
    await sleep(900);
    const info = await evaluate("document.getElementById('scopeInfo').textContent");
    if (!/過曝/.test(info)) throw new Error('示波器沒有資料');
    await pick('#scopeSelect', 'off');
  });

  await step(
    '真實光影的時段',
    async () => {
      for (const v of ['day', 'sunset', 'night', 'studio']) {
        await pick('#lightSelect', v);
        await sleep(700);
      }
    },
    { timing: true },
  );

  await step('自訂效果：加入內建效果', async () => {
    await evaluate(
      "(()=>{const sel=[...document.querySelectorAll('#params select')].find(x=>x.options[0]?.textContent.includes('加入效果'));const o=[...sel.options].find(o=>o.value.startsWith('name:'));sel.value=o.value;sel.dispatchEvent(new Event('change'));return true})()",
    );
    await sleep(1000);
    const n = await evaluate('postfxEditor.doc.settings.effects.length');
    if (n < 1) throw new Error('沒有加入效果');
    await evaluate("(()=>{[...document.querySelectorAll('.fx-item .danger')].pop().click();return true})()");
    await sleep(500);
  });

  await step(
    '像素比 2×',
    async () => {
      await pick('#ratioSelect', '2');
      await sleep(1200);
      const aa = await evaluate('postfxEditor.preview.postfx.resolvedAntialias');
      if (aa === 'msaa') throw new Error('像素比 2× 時 auto 應該不用 msaa');
      await pick('#ratioSelect', '0');
      await sleep(500);
    },
    { timing: true },
  );

  await step('專案場景當預覽', async () => {
    const opt = await evaluate(
      "(()=>{const o=[...document.querySelectorAll('#sourceSelect option')].find(o=>o.value.endsWith('.xml'));return o?o.value:''})()",
    );
    if (!opt) return console.log('    （專案沒有場景，略過）');
    await pick('#sourceSelect', opt);
    await sleep(3500);
    await shot('場景預覽中');
    await pick('#sourceSelect', 'chart');
    await sleep(800);
  });

  await step('連到遊戲：取得、即時套用', async () => {
    // 另一個分頁開遊戲（同一個開發伺服器的首頁）
    const gameUrl = new URL('/', URL_).href;
    const { result: t2 } = await send('Target.createTarget', { url: gameUrl });
    const { result: a2 } = await send('Target.attachToTarget', { targetId: t2.targetId, flatten: true });
    const g = a2.sessionId;
    await send('Runtime.enable', {}, g);
    try {
      await waitFor(
        "(postfxEditor && document.querySelectorAll('#gameSelect option').length > 1) || (document.getElementById('gameSelect').dispatchEvent(new Event('focus')), false)",
        '編輯器看到遊戲分頁',
        80,
      );
      await evaluate(
        "(()=>{const sel=document.getElementById('gameSelect');sel.value=sel.options[1].value;sel.dispatchEvent(new Event('change'));return true})()",
      );
      await click('#gameGetBtn');
      await sleep(1500);
      await click('#gameLiveBtn');
      await sleep(500);
      await slide('曝光', 0.9);
      await sleep(1200);
      // 遊戲那邊的曝光要跟著變（BroadcastChannel 在同一個瀏覽器的分頁之間）
      const want = await evaluate('postfxEditor.doc.settings.exposure');
      const got = await evaluate(
        "postfxEditor.game.get(document.getElementById('gameSelect').value).then(r=>r.settings.exposure)",
      );
      if (Math.abs(got - want) > 1e-6) throw new Error(`遊戲的曝光是 ${got}，編輯器是 ${want}`);
      await click('#gameLiveBtn');
      await sleep(400);
      const back = await evaluate(
        "postfxEditor.game.get(document.getElementById('gameSelect').value).then(r=>r.settings.exposure)",
      );
      if (Math.abs(back - want) < 1e-6) throw new Error('停止即時套用後，遊戲沒有恢復原本的設定');
      await click('#gameLiveBtn');
      await sleep(300);
      const live = await evaluate("document.getElementById('gameLiveBtn').classList.contains('on')");
      if (!live) throw new Error('即時套用沒有開');
      await click('#gameLiveBtn');
      await sleep(300);
    } finally {
      await send('Target.closeTarget', { targetId: t2.targetId });
    }
  });

  await step('在遊戲裡使用', async () => {
    await click('#usageBtn');
    await sleep(200);
    if (!(await evaluate("document.getElementById('usageBox').textContent.includes('postfx.apply')")))
      throw new Error('沒有顯示用法');
    await click('#usageBtn');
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
