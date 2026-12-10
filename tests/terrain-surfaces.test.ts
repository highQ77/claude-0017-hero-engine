import { describe, expect, test } from 'vitest';
import { createTerrainMaterial } from '../src/terrain/mesh';
import { SURFACE_KINDS, surfaceAverage, surfaceFromName, surfacePixels } from '../src/terrain/surfaces';
import { parseTerrainFile } from '../src/terrain/terrainFile';
import { ChannelMap, Heightmap } from '../src/terrain';
import { createHeightTexture, createSplatTexture } from '../src/terrain/mesh';

describe('地表貼圖', () => {
  test('每一種都產生得出來：同樣的種子一樣、換種子不一樣；A 是表面的高度（有高有低）', () => {
    for (const kind of SURFACE_KINDS) {
      const a = surfacePixels(kind, 1, 32);
      expect(a.length, kind).toBe(32 * 32 * 4);
      expect(surfacePixels(kind, 1, 32), kind).toEqual(a);
      expect(surfacePixels(kind, 2, 32), kind).not.toEqual(a);
      let lo = 255;
      let hi = 0;
      for (let i = 3; i < a.length; i += 4) {
        lo = Math.min(lo, a[i]);
        hi = Math.max(hi, a[i]);
      }
      expect(hi - lo, kind).toBeGreaterThan(20);
    }
  });

  test('可以無縫重複：左右、上下兩邊的像素很接近', () => {
    const size = 64;
    for (const kind of ['grass', 'rock', 'gravel'] as const) {
      const p = surfacePixels(kind, 3, size);
      // 第 x 欄和第 x+1 欄的平均差距（x+1 超過右邊就繞回第 0 欄）
      const colDiff = (x: number) => {
        let d = 0;
        for (let y = 0; y < size; y++)
          d += Math.abs(p[(y * size + x) * 4 + 3] - p[(y * size + ((x + 1) % size)) * 4 + 3]);
        return d / size;
      };
      let inner = 0;
      for (let x = 0; x < size - 1; x++) inner += colDiff(x);
      inner /= size - 1;
      const seam = colDiff(size - 1);
      // 邊緣的差距和一般相鄰的兩欄差不多（不是一條明顯的接縫）
      expect(seam, kind).toBeLessThan(inner * 2 + 4);
    }
  });

  test('地形檔案：surface、surfaceSeed、heightBlend 會檢查', () => {
    const base = {
      format: 'hero-terrain',
      version: 1,
      size: [10, 10],
      height: [0, 5],
      layers: [{ name: '草地', color: '#ffffff', tile: 18, surface: 'grass', surfaceSeed: 4, heightBlend: 0.3 }],
    };
    const f = parseTerrainFile(JSON.parse(JSON.stringify(base)));
    expect(f.layers[0]).toMatchObject({ surface: 'grass', surfaceSeed: 4, heightBlend: 0.3 });
    const bad = (layer: object) => () => parseTerrainFile({ ...base, layers: [{ ...base.layers[0], ...layer }] });
    expect(bad({ surface: 'lava' })).toThrow(/surface/);
    expect(bad({ heightBlend: 2 })).toThrow(/heightBlend/);
    expect(bad({ surfaceSeed: -1 })).toThrow(/surfaceSeed/);
  });

  test('材質：依高度混合（每一層一個顏色、重複次數）', () => {
    const hm = new Heightmap(9, 9, 10, 10);
    const splat = new ChannelMap(9, 9, 10, 10);
    const m = createTerrainMaterial(
      [
        { name: 'a', color: '#ffffff', tile: 10, surface: 'grass', heightBlend: 0.8 },
        { name: 'b', color: '#ff0000', tile: 5 },
      ],
      createSplatTexture(splat),
      [null, null],
      { texture: createHeightTexture(hm), heightmap: hm },
    );
    expect(m.colors).toHaveLength(2);
    expect(m.tiles.map((t) => t.value)).toEqual([10, 5]);
    expect(m.material.colorNode).toBeTruthy();
  });

  test('只用顏色的層：灰階雜訊（亮度有變化，不超過 1）', () => {
    const p = surfacePixels('plain', 1, 32);
    let lo = 255;
    let hi = 0;
    for (let i = 0; i < p.length; i += 4) {
      expect(p[i]).toBe(p[i + 1]);
      lo = Math.min(lo, p[i]);
      hi = Math.max(hi, p[i]);
    }
    expect(hi - lo).toBeGreaterThan(15);
    expect(lo).toBeGreaterThan(150);
  });

  test('從名稱猜地表：舊地形的層換成對應的地表', () => {
    expect(surfaceFromName('草')).toBe('grass');
    expect(surfaceFromName('乾草')).toBe('dryGrass');
    expect(surfaceFromName('岩石')).toBe('rock');
    expect(surfaceFromName('碎石')).toBe('gravel');
    expect(surfaceFromName('沙灘')).toBe('sand');
    expect(surfaceFromName('雪')).toBe('snow');
    expect(surfaceFromName('泥土')).toBe('dirt');
    expect(surfaceFromName('泥巴')).toBe('mud');
    expect(surfaceFromName('Grass')).toBe('grass');
    expect(surfaceFromName('第 5 層')).toBeUndefined();
  });

  test('平均顏色：草地偏綠、雪很亮、沙偏黃（層的顏色預設是它，換顏色時明暗細節保留）', () => {
    const g = surfaceAverage('grass').linear;
    expect(g[1]).toBeGreaterThan(g[0]);
    expect(g[1]).toBeGreaterThan(g[2]);
    const snow = surfaceAverage('snow').linear;
    expect(Math.min(...snow)).toBeGreaterThan(0.4);
    const sand = surfaceAverage('sand').linear;
    expect(sand[0]).toBeGreaterThan(sand[2]);
    expect(surfaceAverage('grass').hex).toMatch(/^#[0-9a-f]{6}$/);
    expect(surfaceAverage('grass')).toBe(surfaceAverage('grass'));
  });
});
