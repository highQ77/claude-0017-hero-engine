/// <reference types="vite/client" />
/**
 * 範例專案 official-demo-014-procgen：遊戲程式、介面檔用到的 id 與處理函式都在；
 * 地城在執行時生成（createProcgenLevel），城市用烘焙好的預製物件，預製物件引用的網格檔與道路圖都在。
 */
import { describe, expect, test } from 'vitest';

const ROOT = '../projects/official-demo-014-procgen/';
const texts = import.meta.glob('../projects/official-demo-014-procgen/{public/**/*.xml,public/**/*.json,src/*.ts}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
const binaries = Object.keys(import.meta.glob('../projects/official-demo-014-procgen/public/procgen/**/*.mesh.bin'));
const text = (path: string) => {
  const t = texts[ROOT + path];
  expect(t, path).toBeDefined();
  return t;
};

describe('official-demo-014-procgen', () => {
  test('遊戲程式用到的介面 id 與處理函式都在', () => {
    const main = text('src/main.ts');
    const ui = text('public/ui/scene.xml');
    const uiIds = new Set([...ui.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    for (const [, id] of main.matchAll(/(?:setText|ui\.get(?:<\w+>)?|ui\.require(?:<\w+>)?)\('([^']+)'/g))
      expect(uiIds.has(id), id).toBe(true);
    for (const p of ['dungeon', 'city']) expect(ui).toContain(`select="pages:${p}"`);
    const block = main.slice(main.indexOf('ui.setHandlers({'));
    const handlers = [...block.slice(0, block.indexOf('});')).matchAll(/^\s*(\w+)[:,]/gm)].map((m) => m[1]);
    for (const [, h] of ui.matchAll(/on(?:Click|Change|Press)="(\w+)"/g)) expect(handlers, h).toContain(h);
  });

  test('地城執行時生成、用生成的找路網格；城市載入烘焙好的預製物件與道路圖', () => {
    const main = text('src/main.ts');
    expect(main).toContain('createProcgenLevel(dungeonFile');
    expect(main).toContain('navGridFromFile(level.settings.navGrid)');
    expect(main).toContain(`prefabs/procgen/\${cityName}.xml`);
    expect(main).toContain(`procgen/\${cityName}/roads.json`);
    const crypt = JSON.parse(text('public/procgen/crypt.procgen.json'));
    expect(crypt.generator).toBe('dungeon');
    expect(crypt.params.navGrid).not.toBe(false);
  });

  test('烘焙好的城市：預製物件引用的網格檔都在，沒有多出來的', () => {
    const prefab = text('public/prefabs/procgen/downtown.xml');
    const used = [...prefab.matchAll(/mesh="([^"]+)"/g)].map((m) => `${ROOT}public/${m[1]}`);
    expect(used.length).toBeGreaterThan(10);
    expect(new Set(used)).toEqual(new Set(binaries.filter((p) => p.includes('/downtown/'))));
    const roads = JSON.parse(text('public/procgen/downtown/roads.json'));
    expect(roads.format).toBe('hero-roads');
  });
});
