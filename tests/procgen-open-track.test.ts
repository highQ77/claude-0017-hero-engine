/**
 * 單程的賽道（賽道生成器的 closed: false；TrackPath 的 ends）：
 * 頭尾不接起來、沿線距離停在頭尾、起跑線與終點線、JSON 來回、烘焙的終點線與終點門架、地形讓路不跨過頭尾。
 */
import { describe, expect, test } from 'vitest';
import {
  type TrackLayout,
  TrackPath,
  bakeProcgen,
  generateLayout,
  groundFromHeights,
  parseProcgenFile,
} from '../src/procgen';
import { Heightmap } from '../src/terrain';

describe('單程的賽道', () => {
  test('TrackPath：頭尾不接起來；沿線距離、高度停在頭尾；JSON 來回', () => {
    const open = TrackPath.fromPoints(
      [
        [0, 0],
        [50, 0],
        [100, 20],
        [150, 0],
        [200, 0],
      ],
      1.5,
      {},
      { start: 20, finish: 180 },
    );
    expect(open.closed).toBe(false);
    expect(open.segments).toBe(open.count - 1);
    // 頭尾的樣本就是第一個、最後一個控制點（不繞回來）
    expect(open.px[0]).toBeCloseTo(0, 3);
    expect(open.px[open.count - 1]).toBeCloseTo(200, 3);
    expect(open.length).toBeGreaterThan(200);
    expect(open.start).toBe(20);
    expect(open.finish).toBe(180);
    // 起點前面、終點後面：停在頭尾，不會跳到另一端
    expect(open.project(-10, 0).s).toBe(0);
    expect(open.project(210, 0).s).toBeCloseTo(open.length, 3);
    expect(open.indexAt(-50)).toBe(0);
    // 終點：最後一段線段的起點（或最後一個樣本），不會繞回第 0 個
    expect(open.indexAt(open.length + 50)).toBeGreaterThanOrEqual(open.count - 2);
    expect(open.wrap(open.length + 5)).toBe(open.length);
    // 頭尾的方向是自己那一邊的方向（封閉的會被另一端拉歪）
    expect(open.tx[0]).toBeCloseTo(1, 2);
    expect(open.tx[open.count - 1]).toBeCloseTo(1, 2);
    expect(Number.isFinite(open.minRadius())).toBe(true);
    // JSON 來回
    const back = TrackPath.fromJSON(JSON.parse(JSON.stringify(open.toJSON())));
    expect(back.closed).toBe(false);
    expect(back.start).toBeCloseTo(20, 3);
    expect(back.finish).toBeCloseTo(180, 3);
    expect(back.withHeights(new Float32Array(back.count).fill(1)).closed).toBe(false);
    // 封閉的沒有 closed、start、finish
    const loop = TrackPath.fromPoints([
      [0, 0],
      [100, 0],
      [100, 80],
      [0, 80],
    ]);
    expect(loop.closed).toBe(true);
    expect(loop.start).toBe(0);
    expect(loop.finish).toBe(loop.length);
    expect('closed' in loop.toJSON()).toBe(false);
  });

  test('生成器：亂數產生的單程賽道沒有問題；發車格在起跑線後面；烘焙有終點線、終點門架、頭尾的護欄', () => {
    const file = parseProcgenFile({
      format: 'hero-procgen',
      version: 1,
      generator: 'track',
      seed: 8,
      params: { closed: false, count: 10, radius: 250, aspect: 1.5, irregularity: 0.5, gridSlots: 4 },
    });
    const g = generateLayout(file);
    const layout = g.layout as TrackLayout;
    expect(g.issues.filter((i) => i.level === 'error')).toEqual([]);
    const path = layout.path;
    expect(path.closed).toBe(false);
    expect(path.start).toBeGreaterThan(6 + 4 * 5);
    expect(path.finish).toBeLessThan(path.length - 20);
    for (const slot of layout.grid) expect(path.project(slot.x, slot.z).s).toBeLessThan(path.start);
    expect(g.generator.stats!(layout).長度).toContain('單程');
    const bake = bakeProcgen(file, 'open');
    const ids = bake.prefab.entities.map((e) => e.id);
    expect(ids).toContain('finish');
    expect(ids).toContain('finish-gantry');
    expect(ids).toContain('gantry');
    const json = bake.files.find((f) => f.path.endsWith('track.json'))!;
    const track = TrackPath.fromJSON(JSON.parse(json.data as string));
    expect(track.closed).toBe(false);
    expect(track.finish).toBeCloseTo(path.finish, 2);
  });

  test('跟著地形起伏：平滑與坡度限制不跨過頭尾；地形讓路的範圍是單程的', () => {
    const hm = new Heightmap(101, 101, 800, 800);
    // 往 +x 一直上坡：封閉的平滑會把頭尾拉平，單程的不會
    for (let r = 0; r < 101; r++) for (let c = 0; c < 101; c++) hm.data[r * 101 + c] = hm.xOf(c) * 0.05;
    const ground = groundFromHeights(hm, 'terrain/slope.terrain.json');
    const file = parseProcgenFile({
      format: 'hero-procgen',
      version: 1,
      generator: 'track',
      seed: 8,
      params: {
        closed: false,
        count: 10,
        radius: 250,
        aspect: 1.2,
        irregularity: 0.3,
        terrain: 'terrain/slope.terrain.json',
        elevation: 'follow',
        maxGrade: 8,
      },
    });
    const g = generateLayout({ ...file, ground });
    const path = (g.layout as TrackLayout).path;
    expect(path.maxGrade()).toBeLessThanOrEqual(0.081);
    // 終點比起點高（一路往 +x 上坡）
    expect(path.py[path.count - 1] - path.py[0]).toBeGreaterThan(15);
    const bake = bakeProcgen(file, 'open', { ground });
    expect(bake.ground?.closed).toBe(false);
  });
});
