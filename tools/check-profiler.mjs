#!/usr/bin/env node
/**
 * 效能分析器的 UI 檢查：用無畫面的 Chrome 打開分析器，在中間打開遊戲，量每幀的時間與繪製統計，
 * 看建議、系統、物件、貼圖、燈光，框出物件，選一幀，停住與繼續，重新載入遊戲後自動連回來。
 * 開發伺服器要先開著（node hero dev）。
 *
 *   node tools/check-profiler.mjs                    檢查 http://localhost:5173/profiler.html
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

const arg = (name, def) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : def;
};
const URL_ = arg('url', 'http://localhost:5173/profiler.html');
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

const profile = mkdtempSync(join(tmpdir(), 'hero-profiler-check-'));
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

  const P = 'profiler';
  const must = async (expr, what) => {
    if (!(await evaluate(expr))) throw new Error(what);
  };
  const text = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).textContent`);

  await send('Page.navigate', { url: URL_ }, s);
  await step('打開分析器，在中間打開遊戲並開始量測', async () => {
    await waitFor(`!!window.${P}`, '分析器');
    await click('#openBtn');
    await waitFor(`${P}.frames.length>=120`, '收到量測', 160);
    await waitFor(`!!${P}.scene`, '場景分析');
    console.log(`    ${await text('#legend')}`);
    console.log(`    GPU 時間：${await evaluate(`${P}.gpuTiming?${P}.gpu.size+' 幀':'量不到'`)}`);
  });
  await step('每幀的資料合理', async () => {
    const odd = await evaluate(
      `${P}.frames.map((f,i,a)=>({n:f.n,prev:a[i-1]?.n,cpu:f.cpu,interval:f.interval})).filter((f,i)=>!(f.cpu>=0&&(f.interval>0||f.n===1)&&(i===0||f.n===f.prev+1))).slice(0,3)`,
    );
    if (odd.length) console.log(`    ${JSON.stringify(odd)}`);
    await must(
      `${P}.frames.every((f,i,a)=>f.cpu>=0&&(f.interval>0||f.n===1)&&(i===0||f.n===a[i-1].n+1))`,
      '幀的編號不連續或時間不對',
    );
    await must(`${P}.frames.every(f=>[...f.systems].reduce((a,b)=>a+b,0)<=f.cpu+0.5)`, '各系統加起來比整幀還久');
    await must(`${P}.frames.some(f=>f.calls>0&&f.triangles>0)`, '沒有繪製統計');
    await must(`${P}.systems.some(x=>x.name==='render-draw')`, '沒有 render-draw 系統');
    const f = await evaluate(
      `(()=>{const f=${P}.frames.at(-1);return {calls:f.calls,triangles:f.triangles,gpu:f.gpuBytes,textures:f.textures}})()`,
    );
    console.log(`    最後一幀 ${JSON.stringify(f)}`);
    const mid = (what) =>
      evaluate(`(()=>{const a=${what}.sort((x,y)=>x-y);return a.length?+a[a.length>>1].toFixed(1):null})()`);
    console.log(
      `    中位數：間隔 ${await mid(`${P}.frames.map(f=>f.interval)`)}、CPU ${await mid(`${P}.frames.map(f=>f.cpu)`)}、GPU ${await mid(`[...${P}.gpu.values()]`)} ms`,
    );
    // 圖真的有畫
    await must(
      `(()=>{const c=document.querySelector('#frameChart');const d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;for(let i=3;i<d.length;i+=4)if(d[i])return true;return false})()`,
      '圖是空的',
    );
  });
  await step('建議', async () => {
    await click('[data-tab="advice"]');
    console.log(`    ${await evaluate(`${P}.advice().map(a=>a.level+' '+a.title).join('；')||'沒有'`)}`);
    await must("document.querySelectorAll('.advice, #page .empty').length>0", '沒有畫出來');
  });
  for (const [tab, name] of [
    ['systems', '系統'],
    ['objects', '物件'],
    ['textures', '貼圖'],
    ['lights', '燈光'],
  ])
    await step(`分頁：${name}`, async () => {
      await click(`[data-tab="${tab}"]`);
      await must("document.querySelectorAll('#page tr, #page .empty').length>0", '沒有內容');
      await must("document.querySelector('#page').scrollWidth<=document.querySelector('#page').clientWidth+1", '太寬');
    });
  await step('框出最耗的物件、換排序', async () => {
    await click('[data-tab="objects"]');
    if (!(await evaluate("!!document.querySelector('tr.pick')"))) return;
    await click('tr.pick');
    await must(`${P}.outlined!==null`, '沒有選到');
    await sleep(500);
    await must("!!document.querySelector('tr.selected')", '沒有標出選到的列');
    await shot('外框');
    await click('tr.selected');
    await must(`${P}.outlined===null`, '沒有取消');
    await click('th.num:nth-child(3) button');
    await must("document.querySelector('th.sorted').textContent.startsWith('繪製')", '沒有換排序');
  });
  await step('滑過圖表看數字，點一幀停住', async () => {
    const r = await evaluate(
      "(()=>{const r=document.querySelector('#frameChart').getBoundingClientRect();return {x:r.right-60,y:r.top+80}})()",
    );
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...r }, s);
    await sleep(150);
    await must("!document.querySelector('#tip').hidden", '沒有提示');
    await shot('提示');
    for (const type of ['mousePressed', 'mouseReleased'])
      await send('Input.dispatchMouseEvent', { type, ...r, button: 'left', clickCount: 1 }, s);
    await waitFor(`${P}.frozen&&${P}.selectedFrame>=0`, '停住');
    await must("document.querySelector('#page .hint').textContent.startsWith('這一幀')", '沒有顯示這一幀');
    const before = await evaluate(`${P}.selectedFrame`);
    await evaluate(
      "document.querySelector('#frameChart').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft'}))",
    );
    await must(`${P}.selectedFrame===${before}-1`, '左鍵沒有換幀');
  });
  await step('繼續量測', async () => {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 700, y: 20 }, s);
    await click('#freezeBtn');
    await waitFor(`!${P}.frozen&&${P}.frames.length>60`, '新的資料');
  });
  await step('分析器離開後，遊戲停止量測', async () => {
    const probe = await evaluate(
      `(async()=>{const w=document.querySelector('#gameFrame').contentWindow;const u=w.performance.getEntriesByType('resource').map(r=>r.name).find(n=>/\\/src\\/engine\\.ts/.test(n));if(!u)return null;const m=await w.eval('import('+JSON.stringify(u)+')');const loop=m.engine?.loop;if(!loop)return null;const on=loop.probe!==null;document.querySelector('#freezeBtn').click();await new Promise(r=>setTimeout(r,2600));const off=loop.probe===null;document.querySelector('#freezeBtn').click();return {on,off}})()`,
    );
    if (!probe) return console.log('    這個專案沒有匯出 engine，略過');
    if (!probe.on || !probe.off) throw new Error(JSON.stringify(probe));
  });
  await step('重新載入遊戲：自動連回來', async () => {
    const old = await evaluate(`${P}.gameId`);
    await click('#openBtn');
    await waitFor(`${P}.gameId&&${P}.gameId!==${JSON.stringify(old)}&&${P}.frames.length>60`, '重新連線', 160);
  });
  await step(
    '畫面速度',
    async () => {
      await click('[data-tab="advice"]');
      await sleep(3000);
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
  chrome.kill();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
