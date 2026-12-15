import { describe, expect, test } from 'vitest';
import { HeightLayers } from '../src/editors/terrain-editor/heightLayers';
import { expand, fullBuf, shrink } from '../src/editors/terrain-editor/undoPatch';

describe('地形編輯器的復原紀錄', () => {
  test('只留改到的那一塊，還原後和原本一樣', () => {
    const before = new Float32Array(100 * 100).map((_, i) => i);
    const after = before.slice();
    // 改了 (10..12, 20..21) 這一塊
    for (let y = 20; y <= 21; y++) for (let x = 10; x <= 12; x++) after[y * 100 + x] = -1;
    const b = shrink(fullBuf(before, 100, 100), { data: after, width: 100, height: 100 })!;
    expect(b.kind).toBe('patch');
    expect(b.data.length).toBe(6);
    expect(Array.from(expand(b, after))).toEqual(Array.from(before));
  });

  test('RGBA（4 個通道）也一樣；沒改到時是空的', () => {
    const before = new Uint8Array(8 * 8 * 4).map((_, i) => i % 251);
    const after = before.slice();
    after[(3 * 8 + 5) * 4 + 2] = 7;
    const b = shrink(fullBuf(before, 8, 8), { data: after, width: 8, height: 8 })!;
    expect(b.data.length).toBe(4);
    expect(Array.from(expand(b, after))).toEqual(Array.from(before));
    const same = shrink(fullBuf(before, 8, 8), { data: before, width: 8, height: 8 })!;
    expect(same.data.length).toBe(0);
    expect(Array.from(expand(same, before))).toEqual(Array.from(before));
  });

  test('大小不一樣時保留整份', () => {
    const b = shrink(fullBuf(new Float32Array(4), 2, 2), { data: new Float32Array(9), width: 3, height: 3 })!;
    expect(b.kind).toBe('full');
  });
});

describe('高度圖層', () => {
  test('畫在圖層上：關掉圖層就回到原本的樣子；不透明度一半時剛好畫的一半', () => {
    const h = new Float32Array([1, 1, 1, 1]);
    const layers = new HeightLayers(2, 2, h);
    layers.add('山');
    h[0] += 4; // 筆刷
    layers.sync(h);
    expect(layers.layers[0].delta.heights![0]).toBe(4);
    layers.layers[0].visible = false;
    layers.apply(h);
    expect(Array.from(h)).toEqual([1, 1, 1, 1]);
    layers.layers[0].visible = true;
    layers.layers[0].opacity = 0.5;
    layers.apply(h);
    expect(h[0]).toBe(3);
    // 不透明度一半時畫 +1：合成出來剛好 +1
    h[1] += 1;
    layers.sync(h);
    layers.apply(h);
    expect(h[1]).toBeCloseTo(2);
    // 底圖上畫
    layers.active = -1;
    h[3] -= 1;
    layers.sync(h);
    expect(layers.base.heights![3]).toBe(0);
  });

  test('合併、刪除、存讀', () => {
    const h = new Float32Array([0, 0, 0, 0]);
    const layers = new HeightLayers(2, 2, h);
    layers.add('a');
    h[2] = 2;
    layers.sync(h);
    layers.add('b');
    h[3] = 5;
    layers.sync(h);
    const copy = HeightLayers.fromBytes(layers.toBytes(), h)!;
    expect(copy.layers.map((l) => l.name)).toEqual(['a', 'b']);
    expect(copy.active).toBe(1);
    expect(Array.from(copy.layers[1].delta.heights!)).toEqual([0, 0, 0, 5]);
    expect(HeightLayers.fromBytes(layers.toBytes(), new Float32Array(9))).toBeNull();
    layers.remove(1);
    layers.apply(h);
    expect(Array.from(h)).toEqual([0, 0, 2, 0]);
    layers.merge();
    expect(layers.layers).toHaveLength(0);
    expect(Array.from(layers.base.heights!)).toEqual([0, 0, 2, 0]);
  });
});

describe('編輯圖層：貼圖與植被', () => {
  test('貼圖畫在圖層上：關掉圖層回到底圖，合成時每一點加起來 255', () => {
    const heights = new Float32Array(2);
    const splat = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0]);
    const src = { heights, splat };
    const l = new HeightLayers(2, 1, src);
    l.add('沙');
    // 第二點畫成第 3 層
    splat.set([0, 0, 255, 0], 4);
    l.sync(src);
    expect(Array.from(l.layers[0].delta.splat!.slice(4))).toEqual([-255, 0, 255, 0]);
    l.layers[0].visible = false;
    l.apply(src);
    expect(Array.from(splat)).toEqual([255, 0, 0, 0, 255, 0, 0, 0]);
    // 一半不透明：兩層各一半
    l.layers[0].visible = true;
    l.layers[0].opacity = 0.5;
    l.apply(src);
    expect(splat[4] + splat[6]).toBe(255);
    expect(Math.abs(splat[4] - splat[6])).toBeLessThanOrEqual(1);
    expect(HeightLayers.channelsOf(l.layers[0])).toEqual(['splat']);
  });

  test('植被密度：裁到 0～255，存檔讀回來一樣', () => {
    const heights = new Float32Array(1);
    const foliage = new Uint8Array([200, 0, 0, 0]);
    const src = { heights, foliage, splat: new Uint8Array([255, 0, 0, 0]) };
    const l = new HeightLayers(1, 1, src);
    l.add('森林');
    foliage[0] = 255;
    foliage[1] = 100;
    l.sync(src);
    l.add('再多一點');
    l.layers[1].delta.foliage = new Float32Array([100, 0, 0, 0]);
    l.apply(src);
    expect(foliage[0]).toBe(255);
    expect(foliage[1]).toBe(100);
    const copy = HeightLayers.fromBytes(l.toBytes(), src)!;
    expect(copy.layers.map((x) => x.name)).toEqual(['森林', '再多一點']);
    expect(Array.from(copy.layers[0].delta.foliage!)).toEqual([55, 100, 0, 0]);
    expect(Array.from(copy.base.foliage!)).toEqual([200, 0, 0, 0]);
  });

  test('舊的格式（只有高度）讀得回來', () => {
    const h = new Float32Array([1, 2]);
    const l = new HeightLayers(2, 1, h);
    l.add('a');
    h[0] = 5;
    l.sync(h);
    const copy = HeightLayers.fromBytes(l.toBytes(), { heights: h, splat: new Uint8Array(8) })!;
    expect(Array.from(copy.layers[0].delta.heights!)).toEqual([4, 0]);
    // 檔案裡沒有的貼圖：現在的當成底圖
    expect(copy.base.splat?.length).toBe(8);
  });
});

describe('自動備份', () => {
  test('做成備份、讀回來：內容一樣，之後改資料不影響備份', async () => {
    const { makeBackup, readBackup } = await import('../src/editors/terrain-editor/autosave');
    const { createTerrainData, parseTerrainFile } = await import('../src/terrain');
    const file = parseTerrainFile({
      format: 'hero-terrain',
      version: 1,
      size: [32, 32],
      height: [0, 10],
      layers: [{ name: '草', color: '#5f7f34' }],
    });
    const data = createTerrainData(file, 33);
    data.heights.data[5] = 3;
    const b = makeBackup('a.terrain.json', file, data, new Uint8Array([1, 2]));
    data.heights.data[5] = 9;
    const r = readBackup(b)!;
    expect(r.data.heights.data[5]).toBe(3);
    expect(r.data.heights.cols).toBe(33);
    expect(r.file.size).toEqual([32, 32]);
    expect(Array.from(r.layers!)).toEqual([1, 2]);
    expect(readBackup({ ...b, file: '{壞掉' })).toBeNull();
  });
});
