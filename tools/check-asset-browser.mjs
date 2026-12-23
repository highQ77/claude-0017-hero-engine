#!/usr/bin/env node
/**
 * 資源瀏覽器的 UI 檢查：用無畫面的 Chrome 打開，看縮圖、篩選、搜尋、排序、每種檔案的預覽、用在哪裡，
 * 鍵盤與多選；在 public/ 放臨時檔案測試刪除、復原、永久刪除與壓縮（結束時一定清掉，不動原本的檔案）。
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
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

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

/** 測試用的圖片：上半紅、下半藍的漸層加細格子（看得出上下顛倒、色彩不對） */
function testPng(size) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const at = y * (size * 3 + 1) + 1 + x * 3;
      const grid = ((x >> 4) + (y >> 4)) & 1 ? 40 : 0;
      raw[at] = y < size / 2 ? 200 + grid : grid;
      raw[at + 1] = (x / size) * 200;
      raw[at + 2] = y < size / 2 ? grid : 200 + grid;
    }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const magic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([magic, chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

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
  const [image, model] = ['zz-check-pic.png', 'zz-check-model.glb'];
  const trashDir = join(publicDir, '../.asset-trash');
  cleanup = () => {
    // 中途失敗留在回收區的：整批都是臨時檔案才清掉
    for (const id of existsSync(trashDir) ? readdirSync(trashDir) : []) {
      const batch = JSON.parse(readFileSync(join(trashDir, id, 'manifest.json'), 'utf8'));
      if (batch.files.every((f) => f.path.startsWith('zz-check-'))) rmSync(join(trashDir, id), { recursive: true });
    }
    if (existsSync(trashDir) && !readdirSync(trashDir).length) rmdirSync(trashDir);
    for (const t of [...temp, image, 'zz-check-pic.webp', 'zz-check-pic.ktx2', model])
      rmSync(join(publicDir, t), { force: true });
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
  // ── 壓縮：臨時的圖片與模型（專案有 .glb 時複製一份） ──
  const { files: list } = await (await fetch(api('files'))).json();
  const source = list.find((f) => /\.glb$/i.test(f.path) && f.size < 2e7);
  writeFileSync(join(publicDir, image), testPng(512));
  if (source) copyFileSync(join(publicDir, source.path), join(publicDir, model));
  const names = source ? [image, model] : [image];
  const pickFormat = (id, value) =>
    evaluate(
      `(()=>{const s=document.querySelector('${id}');s.value='${value}';s.dispatchEvent(new Event('change'));return true})()`,
    );
  const finished = () =>
    waitFor("/個檔案：|沒有要換/.test(document.querySelector('.cz-total').textContent)", '壓縮完成', 300);
  const summary = () =>
    evaluate(
      "[...document.querySelectorAll('.cz-table tr')].slice(1).map(r=>[...r.cells].slice(1).map(c=>c.textContent).filter(Boolean).join('，')).join('\\n    ')",
    );
  const noErrors = async () => {
    const text = await evaluate("[...document.querySelectorAll('.cz .pv-error')].map(e=>e.textContent).join('；')");
    if (text) throw new Error(text);
  };
  await step('壓縮：WebP、KTX2 兩種品質，比較前後', async () => {
    await evaluate(`${A}.load()`);
    await waitFor(
      `${A}.files.filter(f=>f.path.startsWith('zz-check-')).length===${names.length + temp.length - 2}`,
      '清單',
    );
    await evaluate(`${A}.reveal('${image}')`);
    if (source)
      await evaluate(
        `document.querySelector('[data-path="${model}"]').dispatchEvent(new MouseEvent('click',{bubbles:true,metaKey:true}))`,
      );
    await evaluate(
      source
        ? "document.querySelector('#compressBtn').click()"
        : "[...document.querySelectorAll('.acts button')].find(b=>b.textContent==='壓縮…').click()",
    );
    for (const format of ['etc1s', 'uastc', 'webp']) {
      await pickFormat('#czFormat', format);
      await finished();
      const planned = await evaluate("document.querySelector('.cz .note .pv-error')?.textContent??''");
      if (planned) console.log(`    ${format}：${planned}`);
      else await noErrors();
      console.log(`    ${format}：\n    ${await summary()}`);
      for (let i = 1; i <= names.length; i++) {
        await evaluate(`document.querySelectorAll('.cz-table tr')[${i}].click()`);
        await waitFor("document.querySelectorAll('.cz-side canvas,.cz-side img').length===2", '兩邊的預覽', 100);
        await sleep(1200);
        if (!planned) await noErrors();
        await shot(`壓縮_${format}_${i === 1 ? '圖片' : '模型'}`);
      }
    }
  });
  await step('壓縮：換掉原檔，再從回收區復原', async () => {
    // KTX2 會改遊戲的程式：只用 WebP 測試寫檔
    if ((await evaluate("document.querySelector('#czFormat')?.value??''")) !== 'webp')
      throw new Error('前一步沒有完成，略過');
    const before = readFileSync(join(publicDir, image));
    await click('#czApply');
    await waitFor("!document.querySelector('.cz')", '視窗關閉', 100);
    await waitFor(`${A}.files.some(f=>f.path==='zz-check-pic.webp')`, '換成 WebP');
    if (existsSync(join(publicDir, image))) throw new Error('原本的圖片還在');
    if (source && readFileSync(join(publicDir, model)).equals(readFileSync(join(publicDir, source.path))))
      throw new Error('模型沒有換掉');
    await sleep(800);
    await shot('壓縮後');
    await click('#trashBtn');
    await waitFor("document.querySelector('.batch')?.textContent.includes('壓縮前的原檔')", '回收區');
    await click('.batch button');
    await waitFor(`${A}.files.some(f=>f.path==='${image}')`, '復原');
    if (!readFileSync(join(publicDir, image)).equals(before)) throw new Error('復原的圖片不一樣');
    if (existsSync(join(publicDir, 'zz-check-pic.webp'))) throw new Error('壓縮後的檔案沒有拿掉');
    if (source && !readFileSync(join(publicDir, model)).equals(readFileSync(join(publicDir, source.path))))
      throw new Error('復原的模型不一樣');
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
