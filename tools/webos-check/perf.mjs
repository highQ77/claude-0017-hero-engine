/**
 * WebOS 效能量測（WebKit＝Safari 的核心，2 倍像素比，會開一個瀏覽器視窗）：
 * 平常、拖曳視窗、縮放視窗、開關視窗、開始選單、毛玻璃開／關。結果是每幀的毫秒（60 幀 = 16.7 ms）。
 * 執行：node tools/webos-check/perf.mjs
 */
import { build, frames, open, place } from './lib.mjs';

build();
const { browser, page } = await open({ browser: 'webkit', headed: true, width: 1512, height: 945 });
const log = (label, r) =>
  console.log(label.padEnd(16), `平均 ${r.avg} ms  95% ${r.p95} ms  最慢 ${r.max} ms  （${r.frames} 幀）`);
await page.evaluate(() => {
  for (const id of ['notes', 'calc', 'paint', 'settings', 'about']) window.webos.wm.open(id);
});
await page.waitForTimeout(2500);
await place(page, { notes: [60, 60], calc: [600, 80], paint: [300, 300], settings: [800, 200], about: [500, 150] });
await page.waitForTimeout(800);

log('平常', await frames(page, () => page.waitForTimeout(2000)));

const drag = async (target, edge) =>
  frames(page, async () => {
    const [x, y] = await page.evaluate(
      ([id, e]) => {
        const w = window.webos.wm.windows.get(id).win;
        const r = e ? w.absoluteRect : w.header.absoluteRect;
        return e ? [r.x + r.width + 2, r.y + r.height + 2] : [r.x + r.width / 2, r.y + r.height / 2];
      },
      [target, edge],
    );
    await page.mouse.move(x, y);
    await page.mouse.down();
    const t0 = Date.now();
    for (let i = 0; Date.now() - t0 < 3000; i++) {
      const k = (Math.sin(i / 12) + 1) / 2;
      await page.mouse.move(x + (edge ? 200 : 300) * k, y + 120 * k);
      await page.waitForTimeout(16);
    }
    await page.mouse.up();
  });
await page.evaluate(() => window.webos.wm.focus('about'));
log('拖曳視窗', await drag('about', false));
await page.evaluate(() => window.webos.wm.focus('calc'));
log('縮放計算機', await drag('calc', true));
log(
  '開關視窗',
  await frames(page, async () => {
    for (const id of ['video', 'browser']) {
      await page.evaluate((x) => window.webos.wm.open(x), id);
      await page.waitForTimeout(700);
      await page.evaluate((x) => window.webos.wm.close(x), id);
      await page.waitForTimeout(500);
    }
  }),
);
log(
  '開始選單',
  await frames(page, async () => {
    await page.evaluate(() => window.webos.shell.setMenu(true));
    await page.waitForTimeout(700);
    await page.evaluate(() => window.webos.shell.setMenu(false));
    await page.waitForTimeout(500);
  }),
);
await page.evaluate(() =>
  window.webos.ui.root.walk((el) => el.attrs.backdropBlur !== undefined && el.set('backdropBlur', '0')),
);
await page.waitForTimeout(600);
log('沒有毛玻璃', await frames(page, () => page.waitForTimeout(2000)));
await browser.close();
