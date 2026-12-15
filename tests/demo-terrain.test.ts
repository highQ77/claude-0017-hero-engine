/// <reference types="vite/client" />
/**
 * 範例專案 official-demo-012-terrain：地形檔案與 PNG 讀得出來、植被與貼圖層設定合理、
 * 出生點的空地平坦可走、尋路格子找得到從空地到海邊的路；遊戲程式與介面檔、場景檔用到的 id 都在。
 */
import { describe, expect, test } from 'vitest';
import { NavGrid } from '../src/ai';
import { decodePng, parseTerrainFile, scatterFoliage } from '../src/terrain';
import { heightmapFromPng, channelMapFromPng } from '../src/terrain/terrainData';

const ROOT = '../projects/official-demo-012-terrain/';
const texts = import.meta.glob('../projects/official-demo-012-terrain/{public/**/*.{json,xml},src/*.ts}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
/** PNG：讀檔（測試在 Node 執行；寫法同 openbone.test.ts，避開沒有 Node 型別的型別檢查） */
const fs = (await import('node:fs' as string)) as { readFileSync(path: URL): Uint8Array };
const text = (path: string) => {
  const t = texts[ROOT + path];
  expect(t, path).toBeDefined();
  return t;
};
const png = (path: string) => decodePng(new Uint8Array(fs.readFileSync(new URL(ROOT + path, import.meta.url))));

async function loadIsland() {
  const file = parseTerrainFile(text('public/terrain/island.terrain.json'));
  const heights = heightmapFromPng(await png('public/terrain/island.height.png'), file);
  const splat = channelMapFromPng(await png('public/terrain/island.splat.png'), file);
  const foliage = channelMapFromPng(await png('public/terrain/island.foliage.png'), file);
  // 第 5～8 種植被的密度在 foliage2.png（超過 4 種時才有）
  const foliage2 =
    file.foliage.length > 4 ? channelMapFromPng(await png('public/terrain/island.foliage2.png'), file) : null;
  return { file, heights, splat, foliage, foliage2 };
}

describe('official-demo-012-terrain', () => {
  test('地形檔案：四層貼圖、植被（前四種是樹、松樹、草、石頭），PNG 的大小和檔案一致', async () => {
    const { file, heights, splat, foliage, foliage2 } = await loadIsland();
    expect(file.size).toEqual([160, 160]);
    expect(file.layers.map((l) => l.name)).toEqual(['沙灘', '草地', '岩石', '雪']);
    // 前四種是示範一開始的（介面的「植被」列出這四種）；之後可以在地形編輯器再加（最多 8 種）
    expect(file.foliage.slice(0, 4).map((f) => f.shape)).toEqual(['tree', 'pine', 'grass', 'rock']);
    expect(file.foliage.length).toBeLessThanOrEqual(8);
    if (foliage2) expect(foliage2.width).toBe(257);
    expect(heights.cols).toBe(257);
    expect(splat.width).toBe(257);
    expect(foliage.width).toBe(257);
    // 島：中間高出海面，四個角在海底
    expect(heights.sample(6, 14)).toBeGreaterThan(3);
    for (const [x, z] of [
      [-79, -79],
      [79, 79],
      [-79, 79],
      [79, -79],
    ])
      expect(heights.sample(x, z)).toBeLessThan(0);
  });

  test('植被：每一種都長得出來，出生點的空地沒有樹', async () => {
    const { file, heights, foliage, foliage2 } = await loadIsland();
    for (const [i, def] of file.foliage.entries()) {
      // 和遊戲一樣：第 5～8 種用 foliage2 的第 i - 4 個通道
      const map = i < 4 ? foliage : foliage2;
      expect(map, def.name).not.toBeNull();
      const items = scatterFoliage(def, i % 4, heights, map!);
      // 每一棵是一個 4×4 矩陣（16 個數字），位置在第 12、14 個
      // 示範原本的四種長滿整座島；之後在地形編輯器加的不限棵數（可能還在畫）
      if (i < 4) expect(items.length / 16, def.name).toBeGreaterThan(20);
      if (def.shape === 'tree' || def.shape === 'pine' || def.shape === 'bush')
        for (let k = 0; k < items.length; k += 16)
          expect(Math.hypot(items[k + 12] - 6, items[k + 14] - 14), def.name).toBeGreaterThan(10);
    }
  });

  test('尋路：空地平坦可走，找得到到南邊海灘的路、走不進海裡', async () => {
    const { heights } = await loadIsland();
    const grid = new NavGrid({ min: { x: -80, z: -80 }, max: { x: 80, z: 80 }, cellSize: 2 });
    grid.bakeFromHeights((x, z) => heights.sample(x, z), { maxSlope: 30, minHeight: 0.2 });
    expect(grid.isWalkable({ x: 6, z: 14 })).toBe(true);
    expect(grid.isWalkable({ x: 0, z: 78 })).toBe(false);
    let beach = 0;
    for (let z = 40; z < 70; z += 2) if (heights.sample(6, z) > 0.4) beach = z;
    const path = grid.findPath({ x: 6, y: 0, z: 14 }, { x: 6, y: 0, z: beach });
    expect(path, `到 z=${beach}`).not.toBeNull();
    expect(path!.at(-1)!.y).toBeGreaterThan(0);
  });

  test('遊戲程式、場景檔、介面檔用到的 id 與檔案都在', () => {
    const main = text('src/main.ts');
    const ui = text('public/ui/scene.xml');
    const scene = text('public/scenes/main.xml');
    const uiIds = new Set([...ui.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    for (const [, id] of main.matchAll(/(?:require|get)<\w+>\('([^']+)'\)/g)) expect(uiIds.has(id), id).toBe(true);
    // 用樣板字串組的 id（植被的四列）
    for (let i = 0; i < 4; i++)
      for (const p of ['folName', 'fol', 'folCount']) expect(uiIds.has(`${p}${i}`), `${p}${i}`).toBe(true);
    // 分頁的 id 與程式判斷的「改地形」分頁
    for (const p of ['island', 'physics', 'nav', 'sculpt']) expect(ui).toContain(`select="pages:${p}"`);
    expect(main).toContain("page === 'sculpt'");
    // onClick、onChange 都有處理函式
    const block = main.slice(main.indexOf('ui.setHandlers({'));
    const handlers = [...block.slice(0, block.indexOf('});')).matchAll(/^\s*(\w+): /gm)].map((m) => m[1]);
    for (const [, h] of ui.matchAll(/on(?:Click|Change)="(\w+)"/g)) expect(handlers, h).toContain(h);
    for (const [, id] of main.matchAll(/entities\.get\('([^']+)'\)/g)) expect(scene, id).toContain(`id="${id}"`);
    expect(scene).toContain('<Terrain src="terrain/island.terrain.json"');
    expect(text('src/engine.ts')).toMatch(/^export const terrainPlugin = use\(new TerrainPlugin\(\)\)/m);
  });
});
