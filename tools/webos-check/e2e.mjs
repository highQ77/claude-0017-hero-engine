/**
 * WebOS 功能檢查（Chrome）：開關視窗、工作列、放大／縮小／關閉、貼齊、主題切換、設定、鍵盤、重新整理後恢復。
 * 執行：node tools/webos-check/e2e.mjs（SKIP_BUILD=1 沿用上次的編譯結果）；有任何一項失敗時結束碼是 1
 */
import { build, open } from './lib.mjs';

build();
const { browser, page, errors } = await open();
const fails = [];
const check = (ok, msg) => {
  console.log(`${ok ? '✓' : '✗'} ${msg}`);
  if (!ok) fails.push(msg);
};
const ev = (fn, arg) => page.evaluate(fn, arg);
const center = (expr) =>
  ev((src) => {
    const el = new Function('w', `return ${src}`)(window.webos);
    const r = el.absoluteRect;
    return [r.x + r.width / 2, r.y + r.height / 2];
  }, expr);

// 預設是 Apple
check((await ev(() => window.webos.settings.design)) === 'apple', '預設的設計系統是 Apple');

// 雙擊桌面圖示開記事本
const [ix, iy] = await center("w.ui.require('desktopIcons').children[0]");
await page.mouse.dblclick(ix, iy);
await page.waitForTimeout(1500);
check(await ev(() => window.webos.wm.windows.has('notes')), '雙擊桌面圖示開啟記事本');
const frameOf = (id) => page.frames().find((f) => f.url().includes(`/apps/${id}/`));
const notes = frameOf('notes');
await notes?.fill('textarea', '測試');
await page.waitForTimeout(900);
check((await notes?.evaluate(() => webosFS.readText('文件/記事.txt'))) === '測試', '記事本自動儲存成「文件」裡的檔案');
// 尋找與取代
await notes?.fill('textarea', '蘋果 香蕉 蘋果');
await notes?.press('textarea', 'Control+f');
await notes?.fill('#q', '蘋果');
await notes?.fill('#r', '橘子');
await notes?.click('#replaceAll');
check((await notes?.inputValue('textarea')) === '橘子 香蕉 橘子', '記事本：全部取代');
// 檔案：看得到記事本的檔案；雙擊用記事本打開
await ev(() => window.webos.wm.open('files'));
await page.waitForTimeout(1500);
const files = frameOf('files');
check(!!(await files?.$('.item[data-path="文件/記事.txt"]')), '檔案：列出「文件」裡的檔案');
await files?.evaluate(() => webosFS.write('文件/另一份.txt', '第二份文件'));
await page.waitForTimeout(400);
await files?.dblclick('.item[data-path="文件/另一份.txt"]');
await page.waitForTimeout(900);
check((await notes?.inputValue('textarea')) === '第二份文件', '檔案：雙擊文字檔用記事本打開');
// 小畫家：畫一筆、復原
await ev(() => window.webos.wm.open('paint'));
await page.waitForTimeout(1500);
const paint = frameOf('paint');
const ink = () =>
  paint.evaluate(() => {
    const c = document.getElementById('c');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 200) n++;
    return n;
  });
const box = await (await paint.$('#c')).boundingBox();
await page.mouse.move(box.x + 40, box.y + 40);
await page.mouse.down();
await page.mouse.move(box.x + 200, box.y + 120, { steps: 6 });
await page.mouse.up();
const drawn = await ink();
await paint.click('#undo');
const undone = await ink();
check(drawn > 0 && undone === 0, `小畫家：畫一筆、復原（${drawn} → ${undone}）`);
// 瀏覽器：新分頁、書籤
await ev(() => window.webos.wm.open('browser'));
await page.waitForTimeout(1500);
const br = frameOf('browser');
await br?.click('#newTab');
await br?.fill('#url', new URL('/apps/calc/index.html', page.url()).href);
await br?.press('#url', 'Enter');
await page.waitForTimeout(800);
await br?.click('#star');
check(
  (await br?.$$eval('.tab', (t) => t.length)) === 2 && (await br?.$$eval('.bm', (b) => b.length)) === 1,
  '瀏覽器：分頁、書籤',
);
for (const id of ['files', 'paint', 'browser']) await ev((x) => window.webos.wm.close(x), id);
await page.waitForTimeout(600);

// 開更多視窗、工作列切換
await ev(() => {
  window.webos.wm.open('calc');
  window.webos.wm.open('settings');
});
await page.waitForTimeout(1000);
check((await ev(() => window.webos.wm.active?.app.id)) === 'settings', '最後開的視窗在最上層');
await ev(() => window.webos.wm.toggle('settings'));
await page.waitForTimeout(600);
check(await ev(() => window.webos.wm.windows.get('settings').win.minimized), '工作列：點最上層的視窗 → 最小化');
await ev(() => window.webos.wm.toggle('settings'));
await page.waitForTimeout(600);
check((await ev(() => window.webos.wm.active?.app.id)) === 'settings', '再點一次 → 還原到最上層');

// 失焦的視窗：mac 的圓點變灰
check(
  (await ev(() => window.webos.wm.windows.get('calc').win.attrs.inactive)) === 'true',
  '不是最上層的視窗標記 inactive',
);

// 放大、縮小、關閉（滑鼠點按鈕）
await ev(() => window.webos.wm.focus('notes'));
await page.waitForTimeout(400);
const click = async (name) => {
  const p = await center(`w.wm.windows.get('notes').win.${name}`);
  await page.mouse.click(p[0], p[1]);
  await page.waitForTimeout(600);
};
await click('maximizeButton');
const maxRect = await ev(() => window.webos.wm.windows.get('notes').win.absoluteRect);
check(maxRect.y >= 26, '放大的視窗不會躲到選單列下面');
await click('maximizeButton');
check(!(await ev(() => window.webos.wm.windows.get('notes').win.maximized)), '綠色鈕還原');

// 貼齊：拖標題列到左邊緣
const [hx, hy] = await center("w.wm.windows.get('notes').win.header");
await page.mouse.move(hx, hy);
await page.mouse.down();
await page.mouse.move(200, hy, { steps: 8 });
await page.mouse.move(2, hy, { steps: 8 });
await page.mouse.up();
await page.waitForTimeout(600);
const snapped = await ev(() => window.webos.wm.windows.get('notes').win.absoluteRect);
check(
  snapped.x <= 1 && Math.abs(snapped.width - 800) < 2,
  `拖到左邊緣貼齊左半邊（${Math.round(snapped.x)}, 寬 ${Math.round(snapped.width)}）`,
);

// Alt+` 切換視窗
const before = await ev(() => window.webos.wm.active?.app.id);
await page.keyboard.press('Alt+Backquote');
await page.waitForTimeout(500);
check((await ev(() => window.webos.wm.active?.app.id)) !== before, 'Alt+` 切換到別的視窗');

// 主題：在設定裡點 Fluent 2、深色
await ev(() => window.webos.wm.focus('settings'));
await page.waitForTimeout(400);
const btn = (text) =>
  center(
    `(() => { let r; w.wm.windows.get('settings').win.walk((e) => { if (!r && e.type === 'UIButton' && e.attrs.text === ${JSON.stringify(text)}) r = e; }); return r; })()`,
  );
let p = await btn('Fluent 2');
await page.mouse.click(p[0], p[1]);
await page.waitForTimeout(1200);
check((await ev(() => window.webos.settings.design)) === 'fluent', '設定：切換到 Fluent 2');
const calc = page.frames().find((f) => f.url().includes('/apps/calc/'));
check((await calc?.evaluate(() => document.documentElement.dataset.design)) === 'fluent', '網頁應用程式跟著換主題');
p = await btn('深色');
await page.mouse.click(p[0], p[1]);
await page.waitForTimeout(1000);
check((await ev(() => window.webos.settings.mode)) === 'dark', '設定：切換到深色');

// 鍵盤：Tab 移動焦點
await page.mouse.click(800, 450);
await page.keyboard.press('Tab');
await page.waitForTimeout(200);
check(!!(await ev(() => window.webos.ui.focusedElement)), 'Tab：鍵盤焦點移到介面元件');

// 重新整理後恢復
const session = await ev(() => [...window.webos.wm.windows.keys()].sort().join(','));
await page.reload();
await page.waitForTimeout(4000);
check((await ev(() => [...window.webos.wm.windows.keys()].sort().join(','))) === session, '重新整理後恢復開著的視窗');
check((await ev(() => window.webos.settings.design)) === 'fluent', '重新整理後保留設計系統');

check(errors.length === 0, `沒有錯誤${errors.length ? `：${errors.join(' | ')}` : ''}`);
await browser.close();
console.log(fails.length ? `\n${fails.length} 項失敗` : '\n全部通過');
process.exit(fails.length ? 1 : 0);
