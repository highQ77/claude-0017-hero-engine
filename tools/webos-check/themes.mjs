/**
 * WebOS 主題截圖（Chrome）：四種設計系統 × 淺色／深色，各一張開著視窗的、一張開始選單的。
 * 執行：node tools/webos-check/themes.mjs；截圖在系統暫存資料夾的 hero-webos-check/shots/
 */
import { build, open, place, shotPath } from './lib.mjs';

build();
for (const design of ['apple', 'fluent', 'material', 'carbon'])
  for (const mode of ['light', 'dark']) {
    const { browser, page, errors } = await open({ settings: { design, mode } });
    await page.evaluate(() => {
      for (const id of ['calc', 'notes', 'settings']) window.webos.wm.open(id);
    });
    await page.waitForTimeout(1200);
    await place(page, { calc: [130, 90], notes: [470, 330], settings: [720, 70] });
    await page.mouse.move(800, 600);
    await page.waitForTimeout(1500);
    await page.screenshot({ path: shotPath(`${design}_${mode}.png`) });
    await page.evaluate(() => window.webos.shell.setMenu(true));
    await page.waitForTimeout(700);
    await page.screenshot({ path: shotPath(`${design}_${mode}_menu.png`) });
    console.log(`${design} ${mode}`, errors.length ? `錯誤：${errors.join(' | ')}` : '');
    await browser.close();
  }
console.log('截圖：', shotPath(''));
