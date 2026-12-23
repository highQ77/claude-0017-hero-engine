#!/usr/bin/env node
/**
 * 物理編輯器的 UI 檢查：用無畫面的 Chrome 打開物理編輯器，新增、改名、刪除碰撞層，點與拖曳矩陣、套範本，
 * 新增物理材質並看測試場的結果，改重力與預設，用專案裡有骨架的模型自動產生布娃娃、調整、試摔、站回去，
 * 復原全部；布娃娃存成暫時的檔案再刪掉。物理設定只在專案已經有設定檔時測試存檔，最後放回原本的內容。
 * 收集錯誤、量畫面速度。開發伺服器要先開著（node hero dev）；專案要有人形的模型（例如 official-demo-011-animodel）。
 *
 *   node tools/check-physics-editor.mjs                       檢查 http://localhost:5173/physics-editor.html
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
const URL_ = arg('url', 'http://localhost:5173/physics-editor.html');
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

const profile = mkdtempSync(join(tmpdir(), 'hero-physics-check-'));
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
  const must = async (expr, what) => {
    if (!(await evaluate(expr))) throw new Error(what);
  };
  const file = 'physicsEditor.settings.value.file';
  const tab = async (id) => {
    await click(`#modeTabs [data-tab="${id}"]`);
    await sleep(300);
  };
  const center = (selector) =>
    evaluate(
      `(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw new Error('找不到');const r=e.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`,
    );
  const mouse = (type, [x, y]) =>
    send(
      'Input.dispatchMouseEvent',
      { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 },
      s,
    );
  const original = (await api('/__physics/settings')).file;

  await send('Page.navigate', { url: `${URL_}${URL_.includes('?') ? '&' : '?'}tab=layers` }, s);
  await step('打開', async () => {
    await waitFor("!!window.physicsEditor?.stage && !!document.querySelector('.matrix')", '編輯器準備好');
    await evaluate('physicsEditor.started.then(()=>true)');
  });
  await step('碰撞層：新增、改名、點矩陣', async () => {
    await click('#addLayerBtn');
    await answer('zz_a');
    await click('#addLayerBtn');
    await answer('zz_b');
    await must(`${file}.layers.includes('zz_b')`, '沒有新增');
    await click('#renameLayerBtn');
    await answer('zz_c');
    await must(`${file}.layers.includes('zz_c') && !${file}.layers.includes('zz_b')`, '沒有改名');
    const cell = await center('[data-pair="zz_a|zz_c"]');
    await mouse('mousePressed', cell);
    await mouse('mouseReleased', cell);
    await must(`${file}.pairs['zz_a|zz_c']==='overlap'`, '矩陣沒有切換成只偵測');
    await must("document.querySelector('.matrix button.on').dataset.pair==='zz_a|zz_c'", '沒有選取格子');
  });
  await step('矩陣拖曳塗色是一步復原', async () => {
    const from = await center('[data-pair="default|zz_c"]');
    const to = await center('[data-pair="default|zz_a"]');
    await mouse('mousePressed', from);
    await mouse('mouseMoved', to);
    await mouse('mouseReleased', to);
    await must(`${file}.pairs['default|zz_a']==='overlap' && ${file}.pairs['default|zz_c']==='overlap'`, '沒有塗到');
    await click('#undoBtn');
    await must(`!${file}.pairs['default|zz_a'] && !${file}.pairs['default|zz_c']`, '復原沒有一次回去');
    await click('#redoBtn');
  });
  await step('刪除碰撞層、範本', async () => {
    await click('#list [data-name="zz_c"]');
    await click('#removeLayerBtn');
    await answer();
    await must(
      `!${file}.layers.includes('zz_c') && !Object.keys(${file}.pairs).some(k=>k.includes('zz_c'))`,
      '沒有刪乾淨',
    );
    await click('#templateBtn');
    await click('[data-template="射擊、動作"]');
    await sleep(200);
    if (await evaluate("!!document.querySelector('.dlg-backdrop')")) await answer();
    await must(`${file}.layers.includes('player-bullet')`, '範本沒有套用');
  });
  await step(
    '物理材質：內建的冰與橡膠，測試場有差別',
    async () => {
      await tab('materials');
      await click('[data-preset="rubber"]');
      await sleep(2500);
      const [a, b] = await evaluate('physicsEditor.stage.benchResults()');
      if (!(a.bounce > b.bounce + 0.4)) throw new Error(`橡膠沒有比較彈：${a.bounce} ${b.bounce}`);
      await click('[data-preset="ice"]');
      await sleep(1800);
      const [c, d] = await evaluate('physicsEditor.stage.benchResults()');
      if (!(c.slide > d.slide + 1)) throw new Error(`冰沒有比較滑：${c.slide} ${d.slide}`);
      await must("document.querySelector('#readout').textContent.includes('彈起')", '沒有顯示數字');
    },
    { timing: true },
  );
  await step('物理材質：滑桿、改名、刪除', async () => {
    await slide('摩擦力', 0.5);
    await must(`Object.values(${file}.materials).some(m=>m.friction===1)`, '摩擦力沒有改');
    await click('#renameMaterialBtn');
    await answer('zz_ice');
    await must(`!!${file}.materials.zz_ice`, '沒有改名');
    await click('#removeMaterialBtn');
    await answer();
    await must(`!${file}.materials.zz_ice`, '沒有刪除');
  });
  await step('重力與預設', async () => {
    await tab('world');
    await evaluate("[...document.querySelectorAll('.chips button')].find(b=>b.textContent.startsWith('月球')).click()");
    await must(`${file}.gravity[1]===-1.62`, '重力沒有改');
  });
  await step('全部復原後和原本一樣', async () => {
    for (let i = 0; i < 60 && !(await evaluate("document.querySelector('#undoBtn').disabled")); i++)
      await click('#undoBtn');
    await must('!physicsEditor.settings.dirty', '復原後還是有修改');
  });
  if (original)
    await step('物理設定存檔（之後放回原本的內容）', async () => {
      await tab('materials');
      await click('[data-preset="mud"]');
      await click('#saveBtn');
      await waitFor('!physicsEditor.settings.dirty', '存檔');
      const saved = (await api('/__physics/settings')).file;
      if (Object.keys(saved.materials).length !== Object.keys(original.materials ?? {}).length + 1)
        throw new Error('檔案沒有更新');
    });

  const models = (await api('/__physics/models')).map((m) => m.path);
  let human = false;
  await step('布娃娃：自動產生', async () => {
    await tab('ragdoll');
    // 已經有的設定先放著，用新的
    await evaluate('(physicsEditor.ragdoll.reset(null), physicsEditor.setTab("ragdoll"), true)');
    for (const model of models) {
      await pick('#modelSelect', model);
      await waitFor('!!physicsEditor.stage.modelScene', `載入 ${model}`, 120);
      if ((await evaluate('physicsEditor.stage.boneNames.length')) < 10) continue;
      await click('#autoRagdollBtn');
      await sleep(300);
      if (await evaluate('!!physicsEditor.ragdoll.value')) {
        human = true;
        break;
      }
      await answer();
    }
    if (!human) console.log('    專案裡沒有看得懂的人形模型，略過布娃娃');
  });
  if (human) {
    const rag = 'physicsEditor.ragdoll.value.file';
    await step('布娃娃：選骨頭、左右一起改', async () => {
      const bone = await evaluate(`${rag}.bones.find(b=>/fore|lower.*arm/i.test(b.bone)).bone`);
      await click(`#list [data-bone="${bone}"]`);
      await slide('半徑', 0.25);
      await must(
        `(()=>{const r=${rag}.bones.filter(b=>/fore|lower.*arm/i.test(b.bone)).map(b=>b.radius);return r.length===2&&r[0]===r[1]})()`,
        '另一邊沒有一起改',
      );
    });
    await step(
      '布娃娃：試摔、站回去',
      async () => {
        const top = 'Math.max(...[...physicsEditor.stage.shapes.values()].map(g=>g.position.y))';
        const before = await evaluate(top);
        await click('#fallBtn');
        await sleep(600);
        await shot('布娃娃_摔到一半');
        await sleep(3000);
        const after = await evaluate(top);
        if (!(after < before * 0.5 && after > -0.2)) throw new Error(`沒有倒在地上：${before} → ${after}`);
        await shot('布娃娃_倒下');
        await click('#standBtn');
        await sleep(300);
        const back = await evaluate(top);
        if (Math.abs(back - before) > 0.001) throw new Error('沒有站回去');
      },
      { timing: true },
    );
    await step('布娃娃：存檔、刪除', async () => {
      await click('#saveBtn');
      await answer(NAME);
      await waitFor(`physicsEditor.ragdoll.value.name==='${NAME}.ragdoll.json'`, '存檔');
      await evaluate("[...document.querySelectorAll('#params button')].find(b=>b.textContent==='刪除檔案').click()");
      await answer();
      if ((await api('/__physics/ragdolls')).some((f) => f.name.startsWith(NAME))) throw new Error('沒有刪掉');
    });
  }
  if (original) {
    const res = await fetch(new URL('/__physics/settings', URL_), {
      method: 'PUT',
      body: JSON.stringify({ file: original }),
    });
    if (!res.ok) throw new Error('原本的物理設定沒有放回去');
  }
  // 測試時先刪掉的布娃娃殘留檔（中途失敗時）
  for (const f of await api('/__physics/ragdolls'))
    if (f.name.startsWith('zz-check-'))
      await fetch(new URL(`/__physics/ragdolls/${f.name}`, URL_), { method: 'DELETE' });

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
