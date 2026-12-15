import { describe, expect, test } from 'vitest';
import { World } from '../src/ecs';
import { Transform } from '../src/scene';
import { ChannelMap, Terrain, createTerrainData } from '../src/terrain';
import { decodeHgt, decodeTerrarium, elevationToHeightmap, looksLikeTerrarium } from '../src/terrain/elevation';
import { parseTerrainFile } from '../src/terrain/terrainFile';
import {
  TerrainStreamer,
  parseTerrainTiles,
  planTiles,
  mergeTerrainTiles,
  splitTerrainData,
  streamTerrain,
  stringifyTerrainTiles,
} from '../src/terrain/tiles';

const FILE = parseTerrainFile({
  format: 'hero-terrain',
  version: 1,
  size: [100, 100],
  height: [0, 50],
  layers: [
    { name: 'a', color: '#ffffff', tile: 1 },
    { name: 'b', color: '#000000', tile: 1 },
  ],
  foliage: [
    {
      name: '樹',
      color: '#228833',
      density: 0,
      scale: [1, 1],
      align: 0,
      maxSlope: 30,
      seed: 1,
      placed: [
        [30, 30, 0, 1],
        [-30, -30, 90, 1],
      ],
    },
  ],
});

describe('真實的地形資料', () => {
  test('Terrarium：R×256 + G + B/256 − 32768', () => {
    // 兩個像素：0 公尺（128,0,0）、1000.5 公尺
    const v = 1000.5 + 32768;
    const img = {
      width: 2,
      height: 1,
      channels: 3 as const,
      depth: 8 as const,
      data: new Uint8Array([128, 0, 0, Math.floor(v / 256), Math.floor(v) % 256, 128]),
    };
    expect(looksLikeTerrarium(img)).toBe(true);
    const e = decodeTerrarium(img);
    expect(e.data[0]).toBeCloseTo(0);
    expect(e.data[1]).toBeCloseTo(1000.5);
    expect([e.min, e.max]).toEqual([0, 1000.5]);
    expect(looksLikeTerrarium({ ...img, data: new Uint8Array([5, 5, 5, 9, 9, 9]) })).toBe(false);
  });

  test('.hgt：big-endian、沒有資料的點用周圍補；重新取樣成高度圖', () => {
    const bytes = new Uint8Array(3 * 3 * 2);
    const view = new DataView(bytes.buffer);
    const values = [100, 200, 300, 100, -32768, 300, 100, 200, 300];
    values.forEach((v, i) => view.setInt16(i * 2, v, false));
    const e = decodeHgt(bytes);
    expect(e.cols).toBe(3);
    expect(e.data[4]).toBeCloseTo(200); // (200 + 100 + 300 + 200) / 4
    expect(e.min).toBe(100);
    const hm = elevationToHeightmap(e, 5, 5, 40, 40);
    expect(hm.data[0]).toBeCloseTo(0); // 最低點是 0
    expect(hm.data[4]).toBeCloseTo(200);
    expect(hm.data[2]).toBeCloseTo(100);
    expect(elevationToHeightmap(e, 3, 3, 1, 1, { verticalScale: 2, base: 0 }).data[0]).toBeCloseTo(200);
    expect(() => decodeHgt(new Uint8Array(7))).toThrow(/hgt/);
  });
});

describe('很大的地圖：切成區塊、串流', () => {
  test('切成 2×2：邊上的格點共用、高度一樣；擺放的植被換成區塊的座標', () => {
    const data = createTerrainData(FILE, 65);
    for (let i = 0; i < data.heights.data.length; i++) data.heights.data[i] = i % 97;
    data.foliage = new ChannelMap(65, 65, 100, 100);
    const pieces = splitTerrainData(data, 2);
    expect(pieces).toHaveLength(4);
    const [a, b, c] = pieces;
    expect(a.data.heights.cols).toBe(33);
    expect(a.data.file.size).toEqual([50, 50]);
    expect([a.x, a.z, b.x, c.z]).toEqual([-25, -25, 25, 25]);
    // 左邊那塊的最右一欄 = 右邊那塊的最左一欄
    for (let r = 0; r < 33; r++) expect(a.data.heights.data[r * 33 + 32]).toBe(b.data.heights.data[r * 33]);
    // 整體的 (x, z) 與區塊裡 (x − 中心) 的高度一樣
    expect(b.data.heights.sample(10 - b.x, -40 - b.z)).toBeCloseTo(data.heights.sample(10, -40), 4);
    expect(pieces[3].data.file.foliage[0].placed).toEqual([[5, 5, 0, 1]]);
    expect(a.data.file.foliage[0].placed).toEqual([[-5, -5, 90, 1]]);
    expect(b.data.file.foliage[0].placed).toBeUndefined();
    expect(() => splitTerrainData(data, 3)).toThrow(/整除/);
  });

  test('切開的河：每一塊只畫自己那一段，水面高度接得上；邊外面一格的高度', async () => {
    const { createRiverMesh } = await import('../src/terrain/paths');
    const { stringifyTerrainFile } = await import('../src/terrain/terrainFile');
    const file = parseTerrainFile({
      ...FILE,
      paths: [
        {
          name: '河',
          kind: 'river',
          points: [
            [-45, -10],
            [0, 5],
            [45, 10],
          ],
          width: 6,
          depth: 2,
        },
        {
          name: '路',
          kind: 'road',
          points: [
            [-45, 30],
            [45, 30],
          ],
          width: 4,
        },
      ],
    });
    const data = createTerrainData(file, 65);
    for (let r = 0; r < 65; r++) for (let c = 0; c < 65; c++) data.heights.data[r * 65 + c] = 20 - c * 0.2 + r * 0.05;
    const whole = createRiverMesh(file.paths![0], data.heights)!;
    const pieces = splitTerrainData(data, 2);
    // 河經過四塊裡的兩塊以上；路不在區塊裡
    const withRiver = pieces.filter((p) => p.data.file.paths?.length);
    expect(withRiver.length).toBeGreaterThanOrEqual(2);
    for (const p of withRiver)
      expect(p.data.file.paths!.every((q) => q.kind === 'river' && q.clip && q.surface)).toBe(true);
    // 每一塊的水面三角形加起來 = 整條河的
    const tris = (m: { geometry: { index: { count: number } | null } } | null) => (m?.geometry.index?.count ?? 0) / 3;
    let sum = 0;
    const heightsAt = new Map<string, number>();
    for (const p of withRiver) {
      // 存檔、讀回來之後一樣
      const again = parseTerrainFile(JSON.parse(stringifyTerrainFile(p.data.file)));
      const m = createRiverMesh(again.paths![0], p.data.heights);
      // 外框碰到、但這一塊裡沒有水面：沒有網格
      if (!m) continue;
      sum += tris(m);
      // 水面的高度：同一個世界座標兩塊一樣（用整張地圖算的）
      const pos = m!.geometry.getAttribute('position');
      for (let i = 0; i < pos.count; i++)
        heightsAt.set(`${(pos.getX(i) + p.x).toFixed(2)},${(pos.getZ(i) + p.z).toFixed(2)}`, pos.getY(i));
    }
    expect(sum).toBe(tris(whole));
    const wp = whole.geometry.getAttribute('position');
    for (let i = 0; i < wp.count; i++) {
      const y = heightsAt.get(`${wp.getX(i).toFixed(2)},${wp.getZ(i).toFixed(2)}`);
      if (y !== undefined) expect(y).toBeCloseTo(wp.getY(i), 2);
    }
    // 邊外面一格：左上那塊的右邊 = 整張地圖第 33 行
    const [a, b] = pieces;
    expect(a.data.file.edges?.left).toBeUndefined();
    expect(a.data.file.edges?.right?.[5]).toBeCloseTo(data.heights.at(33, 5), 3);
    expect(b.data.file.edges?.left?.[5]).toBeCloseTo(data.heights.at(31, 5), 3);
    expect(a.data.file.edges?.bottom?.[7]).toBeCloseTo(data.heights.at(7, 33), 3);
  });

  test('邊外面一格的高度：沒有相鄰區塊時往外延伸，法線和單邊的差一樣', async () => {
    const { createEdgeTexture } = await import('../src/terrain/mesh');
    const data = createTerrainData(FILE, 9);
    for (let r = 0; r < 9; r++) for (let c = 0; c < 9; c++) data.heights.data[r * 9 + c] = c * c + r;
    const tex = createEdgeTexture(data.heights, { right: Array.from({ length: 9 }, () => 100) });
    const d = tex.image.data as Float32Array;
    // 左邊：2 × h(0, r) − h(1, r)
    expect(d[0 * 9 + 3]).toBeCloseTo(2 * data.heights.at(0, 3) - data.heights.at(1, 3));
    // 右邊：給了的
    expect(d[1 * 9 + 3]).toBe(100);
    // 上面：2 × h(c, 0) − h(c, 1)
    expect(d[2 * 9 + 4]).toBeCloseTo(2 * data.heights.at(4, 0) - data.heights.at(4, 1));
  });

  test('切開再合回來：高度、貼圖、植被、擺放、河都一樣', () => {
    const file = parseTerrainFile({
      ...FILE,
      paths: [
        {
          name: '河',
          kind: 'river',
          points: [
            [-45, -10],
            [45, 10],
          ],
          width: 6,
        },
      ],
    });
    const data = createTerrainData(file, 65);
    for (let i = 0; i < data.heights.data.length; i++) data.heights.data[i] = (i * 7) % 31;
    data.foliage = new ChannelMap(65, 65, 100, 100);
    for (let i = 0; i < data.foliage.data.length; i++) data.foliage.data[i] = i % 251;
    for (let i = 0; i < data.splat.data.length; i += 4) data.splat.data.set([i % 255, 255 - (i % 255), 0, 0], i);
    const pieces = splitTerrainData(data, 4);
    // 放在世界的 (500, −200)
    const moved = pieces.map((p) => ({ x: p.x + 500, z: p.z - 200, data: p.data }));
    const back = mergeTerrainTiles(moved.reverse());
    expect(back.n).toBe(4);
    expect(back.center).toEqual([500, -200]);
    expect(back.data.heights.cols).toBe(65);
    expect(Array.from(back.data.heights.data)).toEqual(Array.from(data.heights.data));
    expect(back.data.splat.data).toEqual(data.splat.data);
    expect(back.data.foliage!.data).toEqual(data.foliage.data);
    expect(back.data.file.size).toEqual([100, 100]);
    expect(back.data.file.edges).toBeUndefined();
    expect(back.data.file.foliage[0].placed?.sort()).toEqual(data.file.foliage[0].placed?.slice().sort());
    expect(back.data.file.paths).toEqual(file.paths);
    expect(() => mergeTerrainTiles(moved.slice(1))).toThrow(/N×N/);
  });

  test('清單存讀；離得近的先載入、遠的卸載', () => {
    const tiles = parseTerrainTiles({
      format: 'hero-terrain-tiles',
      version: 1,
      tileSize: [100, 100],
      tiles: [
        { file: 'w_0_0.terrain.json', x: -50, z: 0 },
        { file: 'w_1_0.terrain.json', x: 50, z: 0 },
        { file: 'w_2_0.terrain.json', x: 450, z: 0 },
      ],
    });
    expect(parseTerrainTiles(stringifyTerrainTiles(tiles))).toEqual(tiles);
    const plan = planTiles(tiles, new Set(['w_2_0.terrain.json']), 60, 0, 100, 150);
    expect(plan.load.map((t) => t.file)).toEqual(['w_1_0.terrain.json', 'w_0_0.terrain.json']);
    expect(plan.unload).toEqual(['w_2_0.terrain.json']);
    expect(() => parseTerrainTiles({ ...tiles, tiles: [{ file: '../x.json', x: 0, z: 0 }] })).toThrow(/file/);
  });

  test('TerrainStreamer：讀清單、在附近生出 Terrain 實體，離開時移除', async () => {
    const world = new World();
    const manifest = {
      format: 'hero-terrain-tiles',
      version: 1,
      tileSize: [100, 100],
      tiles: [
        { file: 'w_0_0.terrain.json', x: 0, z: 0 },
        { file: 'w_1_0.terrain.json', x: 1000, z: 0 },
      ],
    };
    const fetchFn = async () => new Response(JSON.stringify(manifest));
    const e = world.spawn(
      Transform,
      TerrainStreamer.with({ src: 'terrain/w.tiles.json', loadDistance: 100, unloadDistance: 150 }),
    );
    streamTerrain(world, fetchFn);
    await new Promise((r) => setTimeout(r, 0));
    streamTerrain(world, fetchFn);
    const s = world.get(e, TerrainStreamer)!;
    expect(s.status).toBe('ready');
    expect([...s.loaded.keys()]).toEqual(['w_0_0.terrain.json']);
    const tile = s.loaded.get('w_0_0.terrain.json')!;
    expect(world.get(tile, Terrain)!.src).toBe('terrain/w_0_0.terrain.json');
    // 沒有攝影機時看的是世界的原點：串流實體搬到 x = −1000，原點變成在第二塊裡
    world.get(e, Transform)!.position.set(-1000, 0, 0);
    streamTerrain(world, fetchFn);
    expect(world.isAlive(tile)).toBe(false);
    expect([...s.loaded.keys()]).toEqual(['w_1_0.terrain.json']);
    expect(world.get(s.loaded.get('w_1_0.terrain.json')!, Transform)!.position.x).toBe(0);
    // 拿掉串流：區塊都卸載
    const t2 = s.loaded.get('w_1_0.terrain.json')!;
    world.destroy(e);
    streamTerrain(world, fetchFn);
    expect(world.isAlive(t2)).toBe(false);
  });
});
