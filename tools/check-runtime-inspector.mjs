#!/usr/bin/env node
/**
 * 執行期檢查器的 UI 檢查：用無畫面的 Chrome 打開檢查器，在中間打開遊戲、連線，搜尋與選實體，
 * 改位置與材質、還原，暫停、逐幀、時間縮放，關掉再打開系統，看外掛與資源，重新載入遊戲後自動連回來。
 * 只改記憶體裡的值，不會改專案的檔案。開發伺服器要先開著（node hero dev）。
 *
 *   node tools/check-runtime-inspector.mjs                    檢查 http://localhost:5173/runtime-inspector.html
 *   --url=…                                                    換網址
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
const URL_ = arg('url', 'http://localhost:5173/runtime-inspector.html');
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

const profile = mkdtempSync(join(tmpdir(), 'hero-runtime-check-'));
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
  const evaluate = async (expression) => {
    const { result } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, s);
    if (result.exceptionDetails)
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result?.value;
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

  const RI = 'runtimeInspector';
  const must = async (expr, what) => {
    if (!(await evaluate(expr))) throw new Error(what);
  };
  /** 直接問遊戲某個欄位（不看畫面上的數字） */
  const field = (component, path) =>
    evaluate(
      `(async()=>{const d=await ${RI}.link.ask(${RI}.gameId,'entity',{e:${RI}.selected});let v=d.components.find(c=>c.name===${JSON.stringify(component)}).value;for(const k of ${JSON.stringify(path)})v=v.fields.find(f=>f[0]===k)[1];return JSON.stringify(v.v)})()`,
    );
  /** 在某個元件的某個欄位的第 n 個輸入框輸入 */
  const type = (component, label, value, n = 0) =>
    evaluate(
      `(()=>{const c=document.querySelector('.comp[data-name="${component}"]');const r=[...c.querySelectorAll('.v-row')].find(x=>x.querySelector('label').textContent===${JSON.stringify(label)});if(!r)throw new Error('找不到欄位 ${label}');const i=r.querySelectorAll('input')[${n}];i.focus();i.value=${JSON.stringify(String(value))};i.dispatchEvent(new Event('change'));i.blur();return true})()`,
    );

  await send('Page.navigate', { url: URL_ }, s);
  await step('打開檢查器，在中間打開遊戲並連線', async () => {
    await waitFor(`!!window.${RI}`, '檢查器');
    await click('#openBtn');
    await waitFor(`${RI}.info?.state==='running'&&${RI}.tree?.entities.length>5`, '連到遊戲', 160);
    await sleep(1500);
    console.log(
      `    ${await evaluate("document.getElementById('treeFoot').textContent")}、${await evaluate("document.getElementById('stats').textContent")}`,
    );
    await must("document.querySelectorAll('.t-row').length>5", '實體清單沒有畫出來');
  });

  // 會畫出來的實體（優先選沒有物理的）
  let entity = null;
  await step('搜尋、選實體、看元件', async () => {
    await evaluate(
      "(()=>{const s=document.getElementById('search');s.value='meshrenderer';s.dispatchEvent(new Event('input'));return true})()",
    );
    await must(
      `[...document.querySelectorAll('.t-row:not(.dim)')].every(r=>r.title.includes('MeshRenderer'))&&document.querySelectorAll('.t-row').length>0`,
      '搜尋的結果不對',
    );
    entity = await evaluate(
      `(()=>{const t=${RI}.tree,has=(x,n)=>x.c.some(i=>t.types[i]===n);const all=t.entities.filter(x=>has(x,'MeshRenderer')&&has(x,'Transform'));const x=all.find(x=>!has(x,'RigidBody')&&!has(x,'Collider'))??all[0];return x?x.e:null})()`,
    );
    if (entity === null) throw new Error('這個專案沒有可以測試的實體');
    await evaluate(
      "(()=>{const s=document.getElementById('search');s.value='';s.dispatchEvent(new Event('input'));return true})()",
    );
    await evaluate(`${RI}.select(${entity})`);
    await waitFor(`!!document.querySelector('.comp[data-name="Transform"] .f-vec3')`, 'Transform 的欄位');
    await must(`document.querySelector('.t-row.selected')?.dataset.e===String(${entity})`, '清單沒有捲到選到的實體');
  });

  await step(
    '改數值、還原',
    async () => {
      // 暫停時改：不會被遊戲自己的系統蓋掉
      await click('#pauseBtn');
      await waitFor(`${RI}.info.state==='paused'`, '暫停');
      const before = await field('Transform', ['scale']);
      await type('Transform', 'scale', 2.5, 1);
      await sleep(400);
      if (JSON.parse(await field('Transform', ['scale']))[1] !== 2.5) throw new Error('遊戲裡的值沒有變');
      await must(`${RI}.edits.size===1&&!!document.querySelector('.v-row.changed')`, '沒有標成改過');
      await shot('改過的欄位');
      await click('#revertBtn');
      await sleep(400);
      if ((await field('Transform', ['scale'])) !== before) throw new Error('沒有還原');
      await must(`${RI}.edits.size===0&&!document.querySelector('.v-row.changed')`, '還原後還標著');
    },
    { timing: true },
  );

  await step('暫停、逐幀、時間縮放', async () => {
    const frame = await evaluate(`${RI}.info.frame`);
    await click('#stepBtn');
    await waitFor(`${RI}.info.frame===${frame + 1}`, '往前一幀');
    await click('#pauseBtn');
    await waitFor(`${RI}.info.state==='running'&&${RI}.info.frame>${frame + 5}`, '繼續');
    await evaluate(
      "(()=>{const r=document.getElementById('scaleRange');r.value='0.5';r.dispatchEvent(new Event('input'));return true})()",
    );
    await waitFor(`${RI}.info.timeScale===0.5`, '時間縮放');
    await click('#scaleBtn');
    await waitFor(`${RI}.info.timeScale===1`, '回到 1 倍');
  });

  await step('系統：關掉再打開', async () => {
    await click('#tabs [data-tab="systems"]');
    const box = '#listPage input[data-system="transform"]';
    await waitFor(`!!document.querySelector('${box}')`, '系統清單');
    await click(box);
    await waitFor(`${RI}.info.systems.find(x=>x.name==='transform').enabled===false`, '關掉');
    await click(box);
    await waitFor(`${RI}.info.systems.find(x=>x.name==='transform').enabled===true`, '打開');
  });

  await step('外掛與資源', async () => {
    await click('#tabs [data-tab="resources"]');
    await waitFor("document.querySelectorAll('#listPage td > details').length>3", '資源清單');
    // 每個資源都打開一次：都要讀得出來
    const n = await evaluate(
      "(()=>{const a=[...document.querySelectorAll('#listPage td > details')];for(const d of a)d.open=true;return a.length})()",
    );
    await waitFor(
      `[...document.querySelectorAll('#listPage td > details')].filter(d=>d.children.length>1).length===${n}`,
      '資源的內容',
      20,
    );
    await must("!document.getElementById('toast').classList.contains('show')", '有資源讀不出來');
    await click('#tabs [data-tab="game"]');
  });

  await step(
    '每個實體都選一次（最多 60 個）',
    async () => {
      const list = await evaluate(`${RI}.tree.entities.map(x=>x.e).slice(0,60)`);
      for (const e of list) {
        const r = await evaluate(`${RI}.link.ask(${RI}.gameId,'entity',{e:${e}}).then(()=>'').catch(x=>x.message)`);
        if (r) throw new Error(`實體 ${e}：${r}`);
        await evaluate(`${RI}.select(${e})`);
        await sleep(40);
      }
      await sleep(600);
    },
    { timing: true },
  );

  await step('重新載入遊戲後自動連回來', async () => {
    const old = await evaluate(`${RI}.gameId`);
    await click('#openBtn');
    await waitFor(`${RI}.gameId&&${RI}.gameId!==${JSON.stringify(old)}&&${RI}.tree?.entities.length>5`, '連回來', 160);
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
