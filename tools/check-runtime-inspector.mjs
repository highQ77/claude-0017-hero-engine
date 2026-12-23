#!/usr/bin/env node
/**
 * 執行期檢查器的 UI 檢查：用無畫面的 Chrome 打開檢查器，在中間打開遊戲、連線，搜尋與選實體，
 * 改位置與材質、還原，暫停、逐幀、時間縮放，關掉再打開系統，看外掛與資源，重新載入遊戲後自動連回來。
 * 在畫面上點選、加／移除元件、銷毀；有從場景檔載入的物件時測試寫回，檢查註解還在，最後放回原本的檔案。
 * 3D 場景編輯器：用網址打開並選到物件，檔案在別處改了會重新讀取，有未存的修改時只提醒。開發伺服器要先開著（node hero dev）。
 *
 *   node tools/check-runtime-inspector.mjs                    檢查 http://localhost:5173/runtime-inspector.html
 *   --url=…                                                    換網址
 *   --live                                                      只檢查即時除錯（行為樹、動畫狀態機），不跑其他步驟
 *   --game=/?page=bt                                            遊戲用這個網址（預設 /）
 *   --scene=bt                                                  連上後載入這個場景（專案的 src/engine.ts 要匯出 scenes）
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
const LIVE = process.argv.includes('--live');
const GAME = arg('game', '/');
const SCENE = arg('scene', '');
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
/** 結束時把場景檔放回原本的內容 */
let restore = async () => {};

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
    if (GAME !== '/') await evaluate(`document.querySelector('#gameFrame').src=${JSON.stringify(GAME)}`);
    await waitFor(`${RI}.info?.state==='running'&&${RI}.tree?.entities.length>5`, '連到遊戲', 160);
    await sleep(1500);
    console.log(
      `    ${await evaluate("document.getElementById('treeFoot').textContent")}、${await evaluate("document.getElementById('stats').textContent")}`,
    );
    await must("document.querySelectorAll('.t-row').length>5", '實體清單沒有畫出來');
  });

  /** 在遊戲裡載入場景（用遊戲自己的 src/engine.ts） */
  const loadScene = () =>
    evaluate(
      `(()=>{const w=document.querySelector('#gameFrame').contentWindow;const u=w.performance.getEntriesByType('resource').map(r=>r.name).find(n=>/\\/src\\/engine\\.ts/.test(n));if(!u)throw new Error('找不到 src/engine.ts');return w.eval('import('+JSON.stringify(u)+').then(m=>m.scenes.load(${JSON.stringify(SCENE).replaceAll('"', '\\"')},{additive:true})).then(()=>true)')})()`,
    );
  if (SCENE) await step(`載入場景 ${SCENE}`, loadScene);

  /** 有某個元件的實體 */
  const having = (component) =>
    evaluate(
      `${RI}.tree.entities.filter(x=>x.c.some(i=>${RI}.tree.types[i]===${JSON.stringify(component)})).map(x=>({e:x.e,name:x.name}))`,
    );
  const PANEL = "document.querySelector('#debugBody iframe')?.contentDocument";
  const openDebug = async (component, e) => {
    await evaluate(`${RI}.select(${e})`);
    await waitFor(`!!document.querySelector('[data-debug="${component}"]')`, '即時除錯的按鈕');
    await click(`[data-debug="${component}"]`);
    await waitFor(`${PANEL}?.querySelector('#liveSelect')?.value.endsWith('|${e}')`, '面板連到這個角色', 100);
  };
  if (LIVE) {
    await sleep(700);
    const brains = await having('Brain');
    const machines = await having('AnimationStateMachine');
    if (!brains.length && !machines.length) throw new Error('遊戲裡沒有行為樹、動畫狀態機');
    if (brains.length) {
      await step(`行為樹：${brains.length} 個`, async () => {
        await openDebug('Brain', brains[0].e);
        await waitFor(
          `!!${PANEL}.querySelector('#tree .st-running, #tree .st-success, #tree .st-failure')`,
          '節點的結果',
        );
        await waitFor(`${PANEL}.querySelector('#runStatus').textContent.startsWith('遊戲')`, '執行中的節點');
        await must("document.querySelector('#gameFrame').offsetHeight>100", '遊戲畫面不見了');
        await shot('行為樹');
      });
      if (brains.length > 1)
        await step('選另一個角色：面板跟著換', async () => {
          await evaluate(`${RI}.select(${brains[1].e})`);
          await waitFor(`${PANEL}.querySelector('#liveSelect').value.endsWith('|${brains[1].e}')`, '換過去');
        });
      if (brains[1]?.name)
        await step('重新載入遊戲：找回同一個角色並重新連線', async () => {
          const old = await evaluate(`${RI}.gameId`);
          await click('#openBtn');
          await waitFor(`${RI}.gameId&&${RI}.gameId!==${JSON.stringify(old)}`, '重新載入', 160);
          await waitFor(
            `${RI}.selected!==null&&${PANEL}.querySelector('#liveSelect').value===${RI}.gameId+'|'+${RI}.selected`,
            '重新連線',
            160,
          );
          await must(
            `${RI}.tree.entities.find(x=>x.e===${RI}.selected).name===${JSON.stringify(brains[1].name)}`,
            '找回的不是同一個角色',
          );
        });
    }
    if (machines.length)
      await step(`動畫狀態機：${machines.length} 個`, async () => {
        await openDebug('AnimationStateMachine', machines[0].e);
        await waitFor(`!!${PANEL}.querySelector('.sm-node.live')`, '目前的狀態');
        await shot('動畫狀態機');
        // 暫停遊戲：輸入改得到，而且不會被行為樹馬上蓋掉
        await click('#pauseBtn');
        await waitFor(`${RI}.info.state==='paused'`, '暫停');
        const has = await evaluate(`!!${PANEL}.querySelector('.in-ctl input[type="number"]')`);
        if (has) {
          await evaluate(
            `(()=>{const i=${PANEL}.querySelector('.in-ctl input[type="number"]');i.value='2.5';i.dispatchEvent(new Event('change'));return true})()`,
          );
          await sleep(300);
          const params = await evaluate(
            `${RI}.link.ask(${RI}.gameId,'entity',{e:${machines[0].e}}).then(d=>JSON.stringify(d.components.find(c=>c.name==='AnimationStateMachine')))`,
          );
          if (!params.includes('2.5')) throw new Error('遊戲裡的輸入沒有改');
        }
        await click('#stepBtn');
        await click('#pauseBtn');
        await waitFor(`${RI}.info.state==='running'`, '繼續');
      });
    const alone = machines[0] ? ['anim-editor', machines[0].e] : ['bt-editor', brains[0].e];
    await step('獨立視窗：完整的編輯器用網址連到同一個角色', async () => {
      const live = `${await evaluate(`${RI}.gameId`)}|${alone[1]}`;
      const { result: t2 } = await send('Target.createTarget', {
        url: new URL(`/${alone[0]}.html?live=${encodeURIComponent(live)}`, URL_).href,
        newWindow: true,
      });
      const { result: a2 } = await send('Target.attachToTarget', { targetId: t2.targetId, flatten: true });
      const ask = async (expression) =>
        (await send('Runtime.evaluate', { expression, returnByValue: true }, a2.sessionId)).result?.result?.value;
      let ok = false;
      for (let i = 0; i < 100 && !ok; i++) {
        ok = await ask(`document.querySelector('#liveSelect')?.value===${JSON.stringify(live)}`);
        if (!ok) await sleep(100);
      }
      await send('Target.closeTarget', { targetId: t2.targetId });
      if (!ok) throw new Error('沒有連到角色');
    });
    await step('關閉面板', async () => {
      await click('#debugCloseBtn');
      await must(
        "document.querySelector('#debugPanel').hidden&&!document.querySelector('#debugBody iframe')",
        '沒有關掉',
      );
    });
    console.log(failed ? '\n✗ 有問題' : '\n✓ 全部通過');
    return;
  }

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

  await step('在畫面上點選、外框', async () => {
    await evaluate(`${RI}.select(${entity})`);
    const game = "document.querySelector('#gameFrame').contentDocument";
    await waitFor(`!!${game}.querySelector('#hero-runtime-outline path')?.getAttribute('d')`, '外框');
    await shot('外框');
    await click('#pickBtn');
    await waitFor(`!!${game}.querySelector('#hero-runtime-pick')`, '等著點選');
    const r = await evaluate(
      "(()=>{const b=document.querySelector('#gameFrame').getBoundingClientRect();return {x:b.left,y:b.top,w:b.width,h:b.height}})()",
    );
    // 從中間往下找，直到點到東西
    let hit = false;
    for (const fy of [0.5, 0.6, 0.7, 0.85]) {
      if (!(await evaluate(`!!${game}.querySelector('#hero-runtime-pick')`))) await click('#pickBtn');
      await waitFor(`!!${game}.querySelector('#hero-runtime-pick')`, '等著點選');
      await evaluate(`${RI}.select(null)`);
      const at = { x: r.x + r.w * 0.55, y: r.y + r.h * fy, button: 'left', clickCount: 1 };
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', buttons: 1, ...at }, s);
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', buttons: 0, ...at }, s);
      await sleep(500);
      if ((hit = (await evaluate(`${RI}.selected`)) !== null)) break;
    }
    if (!hit) throw new Error('點了畫面沒有選到東西');
    await must(`!${game}.querySelector('#hero-runtime-pick')`, '點完還蓋著');
  });

  await step('加、移除元件，銷毀', async () => {
    await evaluate(`${RI}.select(${entity})`);
    await waitFor("!!document.getElementById('addComponent')", '加元件的選單');
    await evaluate("document.getElementById('addComponent').dispatchEvent(new Event('pointerenter'))");
    await waitFor("document.getElementById('addComponent').options.length>1", '可以加的元件');
    await evaluate(
      "(()=>{const s=document.getElementById('addComponent');s.value='Light';s.dispatchEvent(new Event('change'));return true})()",
    );
    await waitFor('!!document.querySelector(\'.comp[data-name="Light"]\')', '加上 Light');
    await click('.comp[data-name="Light"] .drop');
    await waitFor('!document.querySelector(\'.comp[data-name="Light"]\')', '移除 Light');
    await must(`${RI}.edits.size===0`, '加了又拿掉，應該沒有修改');
    await click('.comp[data-name="MeshRenderer"] .drop');
    await waitFor(`${RI}.edits.size===1&&!document.querySelector('.comp[data-name="MeshRenderer"]')`, '移除網格');
    await click('#revertBtn');
    await waitFor(`${RI}.edits.size===0&&!!document.querySelector('.comp[data-name="MeshRenderer"]')`, '還原網格');
    await click('#destroyBtn');
    await waitFor(
      "!!document.querySelector('.dlg-backdrop .dlg-actions button.danger-fill, .dlg-backdrop .dlg-actions button.danger')",
      '確認',
    );
    await click('.dlg-backdrop .dlg-actions button.danger-fill, .dlg-backdrop .dlg-actions button.danger');
    await waitFor(`!${RI}.tree.entities.some(x=>x.e===${entity})`, '銷毀');
  });

  await step('重新載入遊戲後自動連回來', async () => {
    const old = await evaluate(`${RI}.gameId`);
    await click('#openBtn');
    await waitFor(`${RI}.gameId&&${RI}.gameId!==${JSON.stringify(old)}&&${RI}.tree?.entities.length>5`, '連回來', 160);
  });

  // 從場景檔載入、有 Transform 的物件（優先選沒有物理、在最上層的）
  const saved = await evaluate(
    `(async()=>{const t=${RI}.tree;let best=null;for(const x of t.entities){if(!x.c.some(i=>t.types[i]==='Transform'))continue;const d=await ${RI}.link.ask(${RI}.gameId,'entity',{e:x.e});const names=d.components.map(c=>c.name);if(!d.source||names.includes('RigidBody')||names.includes('Camera'))continue;const v={e:x.e,...d.source};if(!d.source.id.includes('/')&&names.includes('Light'))return v;best??=v}return best})()`,
  );
  if (!saved) console.log('– 這個專案沒有從場景檔載入的物件，略過寫回');
  else {
    const url = new URL(`/__scenes/files/${encodeURIComponent(saved.file.replace('scenes/', ''))}`, URL_);
    const read = async () => (await fetch(url, { cache: 'no-store' })).text();
    const original = await read();
    restore = async () => {
      if ((await read()) !== original) await fetch(url, { method: 'PUT', body: original });
    };
    await step(`寫回場景檔（${saved.file} 的 ${saved.id}）`, async () => {
      await evaluate(`${RI}.select(${saved.e})`);
      await waitFor(`${RI}.source?.id===${JSON.stringify(saved.id)}`, '場景檔的位置');
      await waitFor(`!!document.querySelector('.comp[data-name="Transform"] .f-vec3')`, 'Transform 的欄位');
      await type('Transform', 'scale', 1.75, 2);
      await waitFor("!document.getElementById('saveBtn').disabled", '可以寫回');
      await click('#tabs [data-tab="changes"]');
      await shot('修改清單');
      await click('#saveBtn');
      await waitFor("!!document.querySelector('.dlg-backdrop .dlg-actions button.primary')", '確認');
      await shot('寫回的確認');
      await click('.dlg-backdrop .dlg-actions button.primary');
      await waitFor(`${RI}.edits.size===0`, '寫回');
      const next = await read();
      const lines = new Set(original.split('\n'));
      const changed = next.split('\n').filter((l) => !lines.has(l));
      console.log(`    變了的行：${changed.map((l) => l.trim()).join(' ／ ')}`);
      if (!changed.length || changed.length > 3 || !next.includes('1.75')) throw new Error('寫回的內容不對');
      if ((next.match(/<!--/g) ?? []).length !== (original.match(/<!--/g) ?? []).length) throw new Error('註解不見了');
      await sleep(1500);
      await must(`${RI}.selected===${saved.e}&&${RI}.tree.entities.some(x=>x.e===${saved.e})`, '寫回後場景重新載入了');
    });
    await step('檔案在別的地方改了：場景重新載入，選到的物件找得回來', async () => {
      await restore();
      if ((await read()) !== original) throw new Error('沒有放回原本的內容');
      await sleep(3200); // 超過「剛寫回」的時間後再存一次
      await fetch(url, { method: 'PUT', body: `${original}\n` });
      await waitFor(`${RI}.selected!==${saved.e}&&${RI}.source?.id===${JSON.stringify(saved.id)}`, '找回選到的物件');
      if ((await field('Transform', ['scale'])).includes('1.75')) throw new Error('還是舊的值');
    });
    await restore();
    await step('3D 場景編輯器：打開並選到物件，檔案在別處改了會更新', async () => {
      const page = new URL(
        `/s3d-editor.html?file=${encodeURIComponent(saved.file)}&select=${encodeURIComponent(saved.id)}`,
        URL_,
      );
      const S3 = 'window.s3dEditor';
      const id = JSON.stringify(saved.id);
      const x = `${S3}?.doc.get(${id.includes('/') ? JSON.stringify(saved.id.split('/')[0]) : id})?.name`;
      const put = (name) =>
        fetch(url, {
          method: 'PUT',
          body: original.replace(
            new RegExp(`(<Entity id="${saved.id.split('/')[0]}")( name="[^"]*")?`),
            `$1 name="${name}"`,
          ),
        });
      await send('Page.navigate', { url: page.href }, s);
      await waitFor(`${S3}?.selected===${id}`, '選到物件');
      await sleep(1000);
      await put('別處改的');
      await waitFor(`${x}==='別處改的'&&${S3}.selected===${id}`, '重新讀取');
      await shot('場景編輯器');
      await evaluate(`${S3}.doc.commit('測試',(d)=>{d.entities[0].name='沒存的'})`);
      await must(`${S3}.doc.dirty`, '應該有未存的修改');
      await put('又改了');
      await waitFor("document.body.textContent.includes('現在儲存會蓋掉那些修改')", '提醒');
      await must(`${S3}.doc.dirty&&${S3}.doc.toFile().entities[0].name==='沒存的'`, '未存的修改不見了');
    });
    await restore();
  }

  console.log(failed ? '\n✗ 有問題' : '\n✓ 全部通過');
}

try {
  await main();
} catch (e) {
  console.error(e);
  failed = true;
} finally {
  await restore();
  chrome.kill();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
