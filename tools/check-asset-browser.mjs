#!/usr/bin/env node
/**
 * 資源瀏覽器的 UI 檢查：用無畫面的 Chrome 打開，看縮圖、篩選、搜尋、排序、每種檔案的預覽、用在哪裡，
 * 鍵盤與多選；在 public/ 放兩個臨時檔案測試刪除、復原、永久刪除（結束時一定清掉，不動原本的檔案）。
 * 開發伺服器要先開著（node hero dev）。
 *
 *   node tools/check-asset-browser.mjs               檢查 http://localhost:5173/asset-browser.html
 *   --url=…                                          換網址
 *   --shots=資料夾                                    每一步存一張截圖
 *   --dark                                           深色外觀
 *   --slow=50                                        每幀超過幾毫秒算太慢（看第 95 百分位，預設 50）
 *   --no-gpu                                         用軟體繪製（沒有 WebGPU）
 *
 * 結束代碼：0 全部通過；1 有錯誤或太慢。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (name, def) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : def;
};
const URL_ = arg('url', 'http://localhost:5173/asset-browser.html');
const SHOTS = arg('shots', '');
const DARK = process.argv.includes('--dark');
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

const profile = mkdtempSync(join(tmpdir(), 'hero-asset-check-'));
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

/** 清掉臨時檔案 */
let cleanup = () => {};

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
  if (DARK)
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] }, s);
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

  const A = 'assetBrowser';
  const must = async (expr, what) => {
    if (!(await evaluate(expr))) throw new Error(what);
  };
  const key = (k) =>
    evaluate(
      `document.querySelector('#grid').dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(k)},bubbles:true,cancelable:true}))`,
    );
  const api = (path) => new URL(`/__assets/${path}`, URL_).href;

  const { project } = await (await fetch(api('files'))).json();
  const publicDir = join(fileURLToPath(new URL('../projects/', import.meta.url)), project, 'public');
  const temp = ['zz-check-tmp-1.txt', 'zz-check-tmp-2.txt'];
  cleanup = () => {
    for (const t of temp) rmSync(join(publicDir, t), { force: true });
  };
  for (const t of temp) writeFileSync(join(publicDir, t), 'check');

  await send('Page.navigate', { url: URL_ }, s);
  await step('列出檔案與使用狀況', async () => {
    await waitFor(`!!window.${A}?.report`, '使用狀況');
    await must(`document.querySelectorAll('.card').length===${A}.files.length`, '卡片數量不對');
    console.log(`    ${project}：${await evaluate("document.querySelector('#total').textContent")}`);
    console.log(`    ${await evaluate("[...document.querySelectorAll('.chip')].map(c=>c.textContent).join('、')")}`);
    await must(
      "document.querySelector('.chip[data-status=\"unused\"]').textContent!=='沒用到 0'",
      '臨時檔案沒有列為沒用到',
    );
  });
  await step('縮圖', async () => {
    await evaluate(
      `(()=>{const f=${A}.files.find(f=>f.kind==='model')??${A}.files.find(f=>f.kind==='audio')??${A}.files.find(f=>f.kind==='texture');if(f)${A}.reveal(f.path);return true})()`,
    );
    if (!(await evaluate(`${A}.files.some(f=>['model','audio','texture'].includes(f.kind))`))) return;
    await waitFor("[...document.querySelectorAll('.card.selected .pic img')].some(i=>i.naturalWidth>0)", '縮圖', 80);
    await sleep(1500);
  });
  const kinds = await evaluate(
    `(()=>{const m={};for(const f of ${A}.files)if(f.size<2e7)(m[f.kind+(f.kind==='audio'&&f.path.endsWith('.json')?'2':'')]??=f.path);return Object.entries(m)})()`,
  );
  await step(`每種檔案的預覽：${kinds.length} 種`, async () => {
    for (const [kind, path] of kinds) {
      await evaluate(`${A}.reveal(${JSON.stringify(path)})`);
      await waitFor(
        "!!document.querySelector('.pv')&&(document.querySelector('.pv').childElementCount>0)",
        `${path} 的預覽`,
      );
      await sleep(kind === 'model' ? 1500 : 250);
      const error = await evaluate("document.querySelector('.pv-error')?.textContent??''");
      if (error) throw new Error(`${path}：${error}`);
      await must(
        "document.querySelector('#detail').scrollWidth<=document.querySelector('#detail').clientWidth",
        '太寬',
      );
      if (['model', 'texture', 'audio', 'hdr', 'scene'].includes(kind)) await shot(`預覽_${kind}`);
    }
  });
  await step('搜尋、種類、資料夾、排序', async () => {
    const type = (text) =>
      evaluate(
        `(()=>{const i=document.querySelector('#search');i.value=${JSON.stringify(text)};i.dispatchEvent(new Event('input'));return ${A}.shown.length})()`,
      );
    if ((await type('zz-check-tmp')) !== 2) throw new Error('搜尋的結果不對');
    await type('');
    await evaluate("document.querySelectorAll('.side')[1].click()");
    await must(`new Set(${A}.shown.map(f=>f.kind)).size===1`, '種類篩選不對');
    await evaluate("document.querySelectorAll('.side')[0].click()");
    await evaluate(
      "(()=>{const s=document.querySelector('#sort');s.value='size';s.dispatchEvent(new Event('change'));return true})()",
    );
    await must(`${A}.shown.every((f,i,a)=>i===0||a[i-1].size>=f.size)`, '沒有依大小排');
    await evaluate(
      "(()=>{const s=document.querySelector('#sort');s.value='name';s.dispatchEvent(new Event('change'));return true})()",
    );
  });
  await step('用在哪裡：引用可以點過去', async () => {
    const path = await evaluate(
      `Object.entries(${A}.report.usage).find(([,u])=>u.refs.some(r=>r.file.startsWith('public/')))?.[0]??null`,
    );
    if (!path) return console.log('    沒有互相引用的檔案，略過');
    await evaluate(`${A}.reveal(${JSON.stringify(path)})`);
    await shot('用在哪裡');
    await click('.refs a');
    await must(`${A}.selected.length===1&&${A}.selected[0]!==${JSON.stringify(path)}`, '沒有跳到引用它的檔案');
  });
  await step('刪除：取消、確認，再從回收區復原', async () => {
    await click('.chip[data-status="unused"]');
    await evaluate(`${A}.reveal('${temp[0]}')`);
    await key('ArrowRight');
    await must(`${A}.selected[0]==='${temp[1]}'`, '方向鍵沒有選到下一個');
    await evaluate(
      `document.querySelector('[data-path="${temp[0]}"]').dispatchEvent(new MouseEvent('click',{bubbles:true,metaKey:true}))`,
    );
    await must(`${A}.selected.length===2&&!document.querySelector('#bar').hidden`, '沒有多選');
    await key('Delete');
    await waitFor("!!document.querySelector('.dlg')", '確認視窗');
    await shot('刪除');
    await evaluate("[...document.querySelectorAll('.dlg button')].find(b=>b.textContent==='取消').click()");
    await sleep(300);
    if (!existsSync(join(publicDir, temp[0]))) throw new Error('按了取消還是刪掉了');
    await click('#removeBtn');
    await waitFor("!!document.querySelector('.dlg')", '確認視窗');
    await evaluate("[...document.querySelectorAll('.dlg button')].find(b=>b.textContent==='刪除').click()");
    await waitFor(`!${A}.files.some(f=>f.path.startsWith('zz-check'))`, '從清單消失');
    if (temp.some((t) => existsSync(join(publicDir, t)))) throw new Error('檔案還在 public/');
    await click('#trashBtn');
    await waitFor("!document.querySelector('#trash').hidden", '回收區');
    await shot('回收區');
    await must("document.querySelector('.batch .files').textContent.includes('zz-check-tmp-1')", '回收區沒有列出');
    await click('.batch button');
    await waitFor(`${A}.files.filter(f=>f.path.startsWith('zz-check')).length===2`, '復原');
    if (!temp.every((t) => existsSync(join(publicDir, t)))) throw new Error('檔案沒有放回來');
  });
  await step('永久刪除', async () => {
    const res = await fetch(api('remove'), { method: 'POST', body: JSON.stringify({ paths: temp }) });
    const { id: batch } = await res.json();
    await click('#trashClose');
    await click('#trashBtn');
    await waitFor("document.querySelector('.batch .files')?.textContent.includes('zz-check-tmp-1')", '回收區');
    await click('.batch button.danger');
    await waitFor("!!document.querySelector('.dlg')", '確認視窗');
    await evaluate("[...document.querySelectorAll('.dlg button')].find(b=>b.textContent==='永久刪除').click()");
    await sleep(500);
    if ((await (await fetch(api('trash'))).json()).some((t) => t.id === batch)) throw new Error('還在回收區');
    await click('#trashClose');
  });
  await step(
    '捲動的速度',
    async () => {
      await click('.chip[data-status="all"]');
      await evaluate(
        "new Promise(r=>{const g=document.querySelector('#grid');let n=0;const f=()=>{g.scrollTop+=60;if(++n<120)requestAnimationFrame(f);else r(true)};f()})",
      );
    },
    { timing: true },
  );
  console.log(failed ? '\n✗ 有問題' : '\n✓ 全部通過');
}

try {
  await main();
} catch (e) {
  console.error(e);
  failed = true;
} finally {
  cleanup();
  chrome.kill();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
