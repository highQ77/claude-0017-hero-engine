import { describe, expect, test } from 'vitest';
import { ChannelMap } from '../src/terrain/brushes';
import { Heightmap } from '../src/terrain/heightmap';
import {
  clearRegion,
  clipSize,
  clipToStamp,
  copyRegion,
  pasteRegion,
  rectFrom,
  sourceUv,
} from '../src/editors/terrain-editor/regionClip';

const ALL = { heights: true, splat: true, foliage: true };
const ID = { turns: 0, flipX: false, flipZ: false };

function terrain() {
  const heights = new Heightmap(65, 65, 64, 64);
  // 往 +x 越來越高
  for (let r = 0; r < 65; r++) for (let c = 0; c < 65; c++) heights.data[r * 65 + c] = c * 0.5;
  const splat = new ChannelMap(65, 65, 64, 64);
  for (let i = 0; i < splat.data.length; i += 4) splat.data[i] = 255;
  return { heights, splat, foliage: new ChannelMap(65, 65, 64, 64) };
}

describe('選取範圍', () => {
  test('長方形：角排好順序、裁到地形裡', () => {
    expect(rectFrom({ x: 10, z: -50 }, { x: -5, z: 3 }, 64, 64)).toEqual({ x0: -5, z0: -32, x1: 10, z1: 3 });
  });

  test('原地貼回去（絕對高度、不淡出）：不變', () => {
    const d = terrain();
    const before = d.heights.data.slice();
    const clip = copyRegion(d, { x0: -10, z0: -6, x1: 10, z1: 6 }, ALL)!;
    expect(clip.heights!.cols).toBe(21);
    pasteRegion(d, clip, ID, 0, 0, { relative: false, feather: 0 });
    for (let i = 0; i < before.length; i++) expect(d.heights.data[i]).toBeCloseTo(before[i], 4);
  });

  test('轉 90°：寬深對調、斜坡的方向跟著轉', () => {
    const d = terrain();
    const clip = copyRegion(d, { x0: -8, z0: -4, x1: 8, z1: 4 }, ALL)!;
    const t = { turns: 1, flipX: false, flipZ: false };
    expect(clipSize(clip, t)).toEqual([8, 16]);
    // 轉 4 次回到原本
    for (const [u, v] of [
      [0.2, 0.7],
      [0.9, 0.1],
    ])
      expect(sourceUv(u, v, { ...t, turns: 4 })).toEqual([u, v]);
    pasteRegion(d, clip, t, 20, 20, { relative: false, feather: 0 });
    // 轉過的斜坡沿著 z 變化，沿著 x 不變
    const h = d.heights;
    expect(h.sample(18, 14)).toBeCloseTo(h.sample(22, 14), 3);
    expect(Math.abs(h.sample(20, 13) - h.sample(20, 27))).toBeGreaterThan(5);
  });

  test('左右鏡像：斜坡反過來', () => {
    const d = terrain();
    const clip = copyRegion(d, { x0: -8, z0: -4, x1: 8, z1: 4 }, ALL)!;
    pasteRegion(d, clip, { turns: 0, flipX: true, flipZ: false }, -10, 20, { relative: false, feather: 0 });
    expect(d.heights.sample(-17, 20)).toBeGreaterThan(d.heights.sample(-3, 20));
  });

  test('相對高度：四周對齊新的位置；邊緣淡出不會有斷層', () => {
    const d = terrain();
    for (let i = 0; i < d.heights.data.length; i++) d.heights.data[i] = 0;
    // 中間一座山
    for (let r = 28; r <= 36; r++) for (let c = 28; c <= 36; c++) d.heights.data[r * 65 + c] = 10;
    const clip = copyRegion(d, { x0: -8, z0: -8, x1: 8, z1: 8 }, ALL)!;
    for (let i = 0; i < d.heights.data.length; i++) d.heights.data[i] += 50;
    pasteRegion(d, clip, ID, 20, 20, { relative: true, feather: 0.2 });
    expect(d.heights.sample(20, 20)).toBeGreaterThan(55);
    expect(d.heights.sample(12, 12)).toBeCloseTo(50, 0);
  });

  test('貼圖、植被一起貼；貼圖加起來 255', () => {
    const d = terrain();
    const p = (d.splat.width * 32 + 32) * 4;
    d.splat.data.set([0, 255, 0, 0], p);
    d.foliage.data[p] = 200;
    const clip = copyRegion(d, { x0: -2, z0: -2, x1: 2, z1: 2 }, ALL)!;
    const res = pasteRegion(d, clip, ID, 10, 10, { feather: 0.3 });
    expect(res.splat && res.foliage).toBeTruthy();
    const q = (d.splat.width * 42 + 42) * 4;
    expect(d.splat.data[q + 1]).toBeGreaterThan(100);
    expect(d.foliage!.data[q]).toBeGreaterThan(80);
    for (let i = 0; i < d.splat.data.length; i += 4)
      expect(d.splat.data[i] + d.splat.data[i + 1] + d.splat.data[i + 2] + d.splat.data[i + 3]).toBe(255);
  });

  test('只貼高度：貼圖不動', () => {
    const d = terrain();
    const before = d.splat.data.slice();
    const clip = copyRegion(d, { x0: -4, z0: -4, x1: 4, z1: 4 }, { heights: true, splat: false, foliage: false })!;
    pasteRegion(d, clip, ID, 10, 10);
    expect(d.splat.data).toEqual(before);
  });

  test('存成印章：0～1、長方形放在中間', () => {
    const d = terrain();
    const clip = copyRegion(d, { x0: -8, z0: -4, x1: 8, z1: 4 }, ALL)!;
    const s = clipToStamp(clip, ID, 64)!;
    expect(Math.max(...s.data)).toBeCloseTo(1, 1);
    // 上下（z）超出長方形的地方是 0
    expect(s.data[2 * 64 + 32]).toBe(0);
    // 往 +x 越高
    expect(s.data[32 * 64 + 60]).toBeGreaterThan(s.data[32 * 64 + 4]);
  });

  test('搬走：原本的地方變平、植被清掉', () => {
    const d = terrain();
    for (let i = 0; i < d.heights.data.length; i++) d.heights.data[i] = 0;
    for (let r = 28; r <= 36; r++) for (let c = 28; c <= 36; c++) d.heights.data[r * 65 + c] = 10;
    d.foliage.data[(32 * 65 + 32) * 4] = 255;
    clearRegion(d, { x0: -8, z0: -8, x1: 8, z1: 8 }, ALL, 0.1);
    expect(d.heights.sample(0, 0)).toBeCloseTo(0, 3);
    expect(d.foliage.data[(32 * 65 + 32) * 4]).toBe(0);
  });
});
