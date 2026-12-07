/// <reference types="vite/client" />
/**
 * 範例專案 official-demo-013-camkit：遊戲程式、介面檔、場景檔用到的 id 與處理函式都在；
 * 只透過 camkit 套件使用攝影機（不直接用影像處理程式庫）；套件在建立介面之前安裝。
 */
import { describe, expect, test } from 'vitest';

const ROOT = '../projects/official-demo-013-camkit/';
const texts = import.meta.glob('../projects/official-demo-013-camkit/{public/**/*.xml,src/*.ts}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
const text = (path: string) => {
  const t = texts[ROOT + path];
  expect(t, path).toBeDefined();
  return t;
};

describe('official-demo-013-camkit', () => {
  test('遊戲程式、場景檔、介面檔用到的 id 與處理函式都在', () => {
    const main = text('src/main.ts');
    const ui = text('public/ui/scene.xml');
    const scene = text('public/scenes/main.xml');
    const uiIds = new Set([...ui.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    for (const [, id] of main.matchAll(/el(?:<\w+>)?\('([^']+)'\)/g)) expect(uiIds.has(id), id).toBe(true);
    for (const [, id] of main.matchAll(/show\('([^']+)'/g)) expect(uiIds.has(id), id).toBe(true);
    // 用樣板字串組的 id（六個泡泡）
    for (let i = 0; i < 6; i++) expect(uiIds.has(`bubble${i}`), `bubble${i}`).toBe(true);
    // 分頁：程式判斷的分頁 id 都在
    for (const p of ['menu', 'bubbles', 'dodge', 'settings']) expect(ui).toContain(`select="pages:${p}"`);
    for (const [, p] of main.matchAll(/page\(\) [!=]== '(\w+)'/g)) expect(uiIds.has(p), p).toBe(true);
    // onClick、onChange、onPress 都有處理函式
    const block = main.slice(main.indexOf('ui.setHandlers({'));
    const handlers = [...block.slice(0, block.indexOf('});')).matchAll(/^\s*(\w+)[:,]/gm)].map((m) => m[1]);
    for (const [, h] of ui.matchAll(/on(?:Click|Change|Press)="(\w+)"/g)) expect(handlers, h).toContain(h);
    for (const [, id] of main.matchAll(/entities\.get\('([^']+)'\)/g)) expect(scene, id).toContain(`id="${id}"`);
  });

  test('體感按鈕：選單停留觸發、泡泡碰觸觸發，位置跟著玩家', () => {
    const ui = text('public/ui/scene.xml');
    const buttons = [...ui.matchAll(/<UICamButton\s[^>]*>/g)].map((m) => m[0]);
    expect(buttons).toHaveLength(8);
    for (const b of buttons) expect(b).toMatch(/anchor="(above|shoulder|side)(Left|Right)"/);
    expect(buttons.filter((b) => b.includes('trigger="dwell"'))).toHaveLength(2);
    expect(buttons.filter((b) => b.includes('trigger="touch"') && b.includes('shape="circle"'))).toHaveLength(6);
    expect(ui).toContain('<UICamView id="camView"');
  });

  test('只用 camkit 套件：不直接使用影像處理程式庫，套件在介面之前安裝', () => {
    const engine = text('src/engine.ts');
    const main = text('src/main.ts');
    for (const src of [engine, main]) expect(src).not.toMatch(/opencv/i);
    expect(engine.indexOf('plugins.install(camkit')).toBeGreaterThan(0);
    expect(engine.indexOf('plugins.install(camkit')).toBeLessThan(engine.indexOf('use(await UIPlugin.create'));
    // 鍵盤與身體一起綁定
    expect(main).toContain("'Cam:duck'");
  });
});
