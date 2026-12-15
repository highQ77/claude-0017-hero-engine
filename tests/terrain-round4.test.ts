/**
 * 地形編輯器第四輪：照地形填滿的湖、對稱繪製（半平面）、貼花、洞口的岩石、物件（沿路排列、平均排列、傾斜、清掉植被）、
 * 選取範圍帶著物件、區塊的貼圖層／植被換排列、導航網格的檔案
 */
import { describe, expect, test } from 'vitest';
import { NavGrid } from '../src/ai/NavGrid';
import { parseNavGridFile, stringifyNavGridFile } from '../src/ai/navGridFile';
import { copyItems, pasteItems, removeItems, transformPoint } from '../src/editors/terrain-editor/regionClip';
import { remapTile, sameLayout } from '../src/editors/terrain-editor/tileWindow';
import { ChannelMap, brushClipAt, brushWeightAt, createTerrainData } from '../src/terrain';
import { decalGeometry, decalSize } from '../src/terrain/decals';
import { Heightmap } from '../src/terrain/heightmap';
import { holeRimPoints } from '../src/terrain/holeRim';
import {
  encodeLakeMask,
  floodLake,
  lakeContains,
  lakeMaskCell,
  lakeQuads,
  refloodLake,
  resampleLakeMask,
} from '../src/terrain/lakes';
import { distributeProps, groundNormal, propMatrix, propsAlongPath } from '../src/terrain/props';
import { parseTerrainFile, stringifyTerrainFile, waterLevelAt } from '../src/terrain/terrainFile';
import type { TerrainLakeDef, TerrainPropDef } from '../src/terrain/terrainFile';
import { mergeTerrainTiles, splitTerrainData } from '../src/terrain/tiles';
import * as THREE from 'three';

const BASE = {
  format: 'hero-terrain',
  version: 1,
  size: [64, 64],
  height: [0, 40],
  layers: [{ name: 'a', color: '#ffffff', tile: 1 }],
  foliage: [],
};

/** 碗：中心 (cx, cz) 最低 */
function bowl(cx = 0, cz = 0, k = 0.3): Heightmap {
  const hm = new Heightmap(65, 65, 64, 64);
  for (let r = 0; r < 65; r++)
    for (let c = 0; c < 65; c++) hm.data[r * 65 + c] = Math.hypot(hm.xOf(c) - cx, hm.zOf(r) - cz) * k;
  return hm;
}

describe('湖：照地形填滿', () => {
  test('mask 編碼、讀格子、點在不在湖裡', () => {
    const mask = encodeLakeMask(3, 2, (c, r) => (c + r) % 2 === 0);
    const lake = { rect: [0, 0, 30, 20] as [number, number, number, number], mask };
    expect(lakeMaskCell(lake, 0, 0)).toBe(true);
    expect(lakeMaskCell(lake, 1, 0)).toBe(false);
    expect(lakeMaskCell(lake, 1, 1)).toBe(true);
    expect(lakeContains(lake, 5, 5)).toBe(true);
    expect(lakeContains(lake, 15, 5)).toBe(false);
    expect(lakeContains(lake, 35, 5)).toBe(false);
    // 沒有 mask：整個範圍
    expect(lakeContains({ rect: [0, 0, 30, 20] }, 15, 5)).toBe(true);
  });

  test('從碗底填到水位：範圍是圓的、比水位高的地方不在裡面', () => {
    const hm = bowl(0, 0, 0.3);
    const r = floodLake(hm, 0, 0, 3)!;
    expect(r).not.toBeNull();
    const lake: TerrainLakeDef = { name: '湖', rect: r.rect, mask: r.mask, level: 3 };
    // 半徑大約 10 m（3 / 0.3），外面多一格
    expect(lakeContains(lake, 0, 0)).toBe(true);
    expect(lakeContains(lake, 8, 0)).toBe(true);
    expect(lakeContains(lake, 10, 10)).toBe(false);
    expect(r.rect[2] - r.rect[0]).toBeLessThan(26);
    // 水面的長方形都在範圍裡，加起來比整個範圍小
    const quads = lakeQuads(lake);
    const area = quads.reduce((s, q) => s + (q[2] - q[0]) * (q[3] - q[1]), 0);
    expect(area).toBeLessThan((r.rect[2] - r.rect[0]) * (r.rect[3] - r.rect[1]));
    expect(area).toBeGreaterThan(Math.PI * 9 * 9);
    // 地形檔案的水位也照形狀
    const f = parseTerrainFile({ ...BASE, lakes: [lake] });
    expect(waterLevelAt(f, 0, 0)).toBe(3);
    expect(waterLevelAt(f, 9, 9)).toBeNull();
    expect(parseTerrainFile(JSON.parse(stringifyTerrainFile(f))).lakes?.[0].mask).toEqual(lake.mask);
  });

  test('擋住的格子不填；比水位高的地方點下去是 null', () => {
    const hm = bowl(0, 0, 0.3);
    const half = floodLake(hm, -2, 0, 3, (c) => c >= 32)!;
    expect(lakeContains(half, -5, 0)).toBe(true);
    expect(lakeContains(half, 5, 0)).toBe(false);
    expect(floodLake(hm, 20, 20, 3)).toBeNull();
  });

  test('水位改高：重新填，範圍變大；沒有 mask 的湖不變', () => {
    const hm = bowl(0, 0, 0.3);
    const r = floodLake(hm, 0, 0, 2)!;
    const lake: TerrainLakeDef = { name: '湖', rect: r.rect, mask: r.mask, level: 4 };
    const again = refloodLake(hm, lake)!;
    expect(again.rect[2] - again.rect[0]).toBeGreaterThan(r.rect[2] - r.rect[0]);
    expect(refloodLake(hm, { name: '方', rect: [0, 0, 5, 5], level: 1 })).toEqual({ rect: [0, 0, 5, 5] });
  });

  test('換範圍（切區塊）：形狀一樣', () => {
    const hm = bowl(0, 0, 0.3);
    const r = floodLake(hm, 0, 0, 3)!;
    const lake: TerrainLakeDef = { name: '湖', rect: r.rect, mask: r.mask, level: 3 };
    const piece = resampleLakeMask([0, r.rect[1], r.rect[2], r.rect[3]], [1, 1], (x, z) => lakeContains(lake, x, z));
    expect(lakeContains({ rect: piece.rect, mask: piece.mask }, 5, 0)).toBe(true);
    expect(lakeContains({ rect: piece.rect, mask: piece.mask }, 9, 9)).toBe(false);
  });

  test('切開再合起來：有形狀的湖還是一個湖、形狀差不多', () => {
    const f = parseTerrainFile({ ...BASE, size: [96, 96] });
    const d = createTerrainData(f, 97);
    for (let r = 0; r < 97; r++)
      for (let c = 0; c < 97; c++) d.heights.data[r * 97 + c] = Math.hypot(c - 48, r - 48) * 0.3;
    const flood = floodLake(d.heights, 0, 0, 4)!;
    d.file.lakes = [{ name: '湖', rect: flood.rect, mask: flood.mask, level: 4 }];
    const pieces = splitTerrainData(d, 3);
    const merged = mergeTerrainTiles(pieces.map((p) => ({ x: p.x, z: p.z, data: p.data })));
    const lakes = merged.data.file.lakes!;
    expect(lakes).toHaveLength(1);
    expect(lakes[0].mask).toBeDefined();
    for (const [x, z] of [
      [0, 0],
      [10, 0],
      [0, -10],
    ])
      expect(lakeContains(lakes[0], x, z)).toBe(true);
    expect(lakeContains(lakes[0], 14, 14)).toBe(false);
  });
});

describe('對稱繪製：半平面', () => {
  test('clip 外面是 0、線上 0.5；筆刷的權重跟著乘', () => {
    const clip: [number, number][] = [[1, 0]];
    expect(brushClipAt(clip, 2, 0)).toBe(1);
    expect(brushClipAt(clip, -2, 0)).toBe(0);
    expect(brushClipAt(clip, 0, 3)).toBe(0.5);
    expect(brushClipAt(null, -2, 0)).toBe(1);
    const brush = { x: 0, z: 0, radius: 4, strength: 1, falloff: 0.5 };
    expect(brushWeightAt({ ...brush, clip }, -1, 0)).toBe(0);
    expect(brushWeightAt({ ...brush, clip }, 1, 0)).toBeCloseTo(brushWeightAt(brush, 1, 0));
  });
});

describe('物件', () => {
  test('沿著路排列：間距、兩邊、面向路', () => {
    const list = propsAlongPath(
      [
        [-20, 0],
        [20, 0],
      ],
      { model: 'lamp.glb', spacing: 10, offset: 3, side: 'both' },
    );
    expect(list).toHaveLength(10); // 5 個位置 × 兩邊
    expect(list.every((p) => Math.abs(Math.abs(p.z) - 3) < 1e-6)).toBe(true);
    const left = propsAlongPath(
      [
        [-20, 0],
        [20, 0],
      ],
      { model: 'lamp.glb', spacing: 10, offset: 3, side: 'left' },
    );
    expect(left).toHaveLength(5);
    expect(new Set(left.map((p) => Math.sign(p.z))).size).toBe(1);
  });

  test('平均排列：頭尾不動，中間平均', () => {
    const list: TerrainPropDef[] = [
      { model: 'a', x: 0, z: 0 },
      { model: 'a', x: 3, z: 2 },
      { model: 'a', x: 30, z: 0 },
      { model: 'a', x: 12, z: -1 },
    ];
    distributeProps(list);
    const xs = list.map((p) => p.x).sort((a, b) => a - b);
    expect(xs).toEqual([0, 10, 20, 30]);
    expect(list.every((p) => Math.abs(p.z) < 1e-6)).toBe(true);
  });

  test('傾斜：tilt 1 時物件的上方是地面的法線', () => {
    const hm = new Heightmap(33, 33, 32, 32);
    for (let r = 0; r < 33; r++) for (let c = 0; c < 33; c++) hm.data[r * 33 + c] = hm.xOf(c) * 0.5;
    const n = groundNormal(hm, 0, 0);
    expect(n.y).toBeCloseTo(1 / Math.hypot(1, 0.5), 2);
    const up = new THREE.Vector3(0, 1, 0).transformDirection(propMatrix({ model: 'a', x: 0, z: 0, tilt: 1 }, hm));
    expect(up.dot(n)).toBeCloseTo(1, 3);
    const flatUp = new THREE.Vector3(0, 1, 0).transformDirection(propMatrix({ model: 'a', x: 0, z: 0 }, hm));
    expect(flatUp.y).toBeCloseTo(1);
  });

  test('名稱、標籤、清掉植被的範圍存得起來；格式錯誤時說明', () => {
    const f = parseTerrainFile({
      ...BASE,
      props: [{ model: 'house.glb', x: 1, z: 2, name: '村長的家', tags: ['house', 'npc'], clear: 6, tilt: 0.5 }],
    });
    const back = parseTerrainFile(JSON.parse(stringifyTerrainFile(f)));
    expect(back.props?.[0]).toMatchObject({ name: '村長的家', tags: ['house', 'npc'], clear: 6, tilt: 0.5 });
    expect(() => parseTerrainFile({ ...BASE, props: [{ model: 'a', x: 0, z: 0, tags: 'x' }] })).toThrow();
    expect(() => parseTerrainFile({ ...BASE, props: [{ model: 'a', x: 0, z: 0, tilt: 2 }] })).toThrow();
  });
});

describe('貼花、洞口的岩石', () => {
  test('貼花存得起來；網格貼著地面', () => {
    const f = parseTerrainFile({
      ...BASE,
      decals: [{ kind: 'tracks', x: 0, z: 0, size: [2, 10], rot: 90, color: '#ff0000', opacity: 0.5 }],
    });
    const back = parseTerrainFile(JSON.parse(stringifyTerrainFile(f)));
    expect(back.decals).toEqual(f.decals);
    expect(decalSize({ kind: 'tracks', size: [2, 10] })).toEqual([2, 10]);
    expect(decalSize({ kind: 'puddle' })[0]).toBeGreaterThan(0);
    expect(() => parseTerrainFile({ ...BASE, decals: [{ x: 0, z: 0, kind: 'nope' }] })).toThrow();
    const hm = new Heightmap(33, 33, 32, 32);
    for (let i = 0; i < hm.data.length; i++) hm.data[i] = 2;
    const g = decalGeometry({ kind: 'crack', x: 0, z: 0 }, hm);
    const pos = g.getAttribute('position');
    for (let i = 0; i < pos.count; i++) expect(pos.getY(i)).toBeCloseTo(2.04, 2);
  });

  test('洞口的岩石：只在洞的旁邊、間距夠', () => {
    const holes = new ChannelMap(33, 33, 32, 32);
    for (let r = 12; r < 20; r++) for (let c = 12; c < 20; c++) holes.data[(r * 33 + c) * 4] = 255;
    const pts = holeRimPoints(holes, 1.5);
    expect(pts.length).toBeGreaterThan(8);
    for (const p of pts) {
      expect(Math.max(Math.abs(p.x + 0.5), Math.abs(p.z + 0.5))).toBeGreaterThan(3);
      expect(Math.max(Math.abs(p.x + 0.5), Math.abs(p.z + 0.5))).toBeLessThan(6);
    }
    for (let a = 0; a < pts.length; a++)
      for (let b = a + 1; b < pts.length; b++)
        expect(Math.hypot(pts[a].x - pts[b].x, pts[a].z - pts[b].z)).toBeGreaterThanOrEqual(1.5);
    expect(holeRimPoints(new ChannelMap(9, 9, 8, 8), 1)).toEqual([]);
    const f = parseTerrainFile({ ...BASE, holes: true, holeRim: { size: 1.5 } });
    expect(parseTerrainFile(JSON.parse(stringifyTerrainFile(f))).holeRim).toEqual({ size: 1.5 });
  });
});

describe('選取範圍：帶著物件、擺放的植被、路、貼花', () => {
  test('複製 → 轉 90° 貼到別的地方；搬移時原本的刪掉', () => {
    const f = parseTerrainFile({
      ...BASE,
      foliage: [{ name: '樹', color: '#00ff00', density: 1, placed: [[2, 0, 0, 1]] }],
      props: [{ model: 'a.glb', x: 4, z: 0, rot: 10 }],
      decals: [{ kind: 'crack', x: 0, z: 2 }],
      paths: [
        {
          name: '路',
          kind: 'road',
          width: 3,
          points: [
            [-2, -2],
            [2, -2],
          ],
        },
      ],
    });
    const rect = { x0: -5, z0: -5, x1: 5, z1: 5 };
    const items = copyItems(f, rect);
    expect(items.props).toHaveLength(1);
    expect(items.decals).toHaveLength(1);
    expect(items.placed).toHaveLength(1);
    expect(items.paths).toHaveLength(1);
    removeItems(f, rect);
    expect(f.props).toBeUndefined();
    expect(f.decals).toBeUndefined();
    const t = { turns: 1, flipX: false, flipZ: false };
    expect(transformPoint(4, 0, t)).toMatchObject({ x: 0, z: -4 });
    const n = pasteItems(f, items, t, 20, 20);
    expect(n).toBe(4);
    expect(f.props?.[0]).toMatchObject({ x: 20, z: 16, rot: 100 });
    expect(f.decals?.[0]).toMatchObject({ x: 22, z: 20 });
    // 再貼一次：路的名稱加上編號
    pasteItems(f, items, t, -20, -20);
    expect(f.paths?.map((p) => p.name)).toEqual(['路', '路 2']);
  });
});

describe('大地圖：區塊的貼圖層、植被換排列', () => {
  test('刪掉第 2 層：權重給第一層；植被照編號搬', () => {
    const f = parseTerrainFile({
      ...BASE,
      layers: [
        { name: 'a', color: '#ffffff' },
        { name: 'b', color: '#000000' },
        { name: 'c', color: '#ff0000' },
      ],
      foliage: [
        { name: '草', color: '#00ff00', density: 1 },
        { name: '樹', color: '#008800', density: 1, placed: [[1, 1, 0, 1]] },
      ],
    });
    const d = createTerrainData(f, 9);
    d.splat.data.fill(0);
    for (let i = 0; i < d.splat.data.length; i += 4) {
      d.splat.data[i] = 100;
      d.splat.data[i + 1] = 50;
      d.splat.data[i + 2] = 105;
    }
    d.foliage = new ChannelMap(9, 9, 64, 64);
    for (let i = 0; i < d.foliage.data.length; i += 4) {
      d.foliage.data[i] = 10;
      d.foliage.data[i + 1] = 200;
    }
    const from = { layers: [0, 1, 2], foliage: [0, 1] };
    const to = { layers: [0, 2], foliage: [1] };
    expect(sameLayout(from, to)).toBe(false);
    remapTile(d, from, to, [f.layers[0], f.layers[2]], [f.foliage[1]]);
    expect(d.file.layers.map((l) => l.name)).toEqual(['a', 'c']);
    expect([d.splat.data[0], d.splat.data[1]]).toEqual([150, 105]);
    expect(d.file.foliage.map((x) => x.name)).toEqual(['樹']);
    expect(d.file.foliage[0].placed).toEqual([[1, 1, 0, 1]]);
    expect(d.foliage?.data[0]).toBe(200);
  });
});

describe('導航網格的檔案', () => {
  test('存起來再讀回來：可走、成本、位移、地面高度', () => {
    const grid = new NavGrid({ min: { x: -4, z: -4 }, max: { x: 4, z: 4 }, cellSize: 1 });
    grid.setArea(-1, -1, 1, 1, false);
    grid.cost[3] = 2.5;
    const text = stringifyNavGridFile(grid);
    const back = parseNavGridFile(text);
    expect(Array.from(back.walkable)).toEqual(Array.from(grid.walkable));
    expect(back.cost[3]).toBeCloseTo(2.5, 1);
    expect(back.cost[4]).toBe(1);
    const moved = parseNavGridFile(text, { offset: { x: 100, z: 0 }, ground: () => 7 });
    expect(moved.isWalkable({ x: 100, z: 0 })).toBe(false);
    expect(moved.isWalkable({ x: 103, z: 3 })).toBe(true);
    expect(moved.cellCenter(0, 0).y).toBe(7);
    expect(() => parseNavGridFile('{"format":"x"}')).toThrow();
  });
});
