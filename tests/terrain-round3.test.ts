/**
 * 地形編輯器第三輪：斜面整平、推移、收縮；湖、物件、路面／橋／隧道口、瀑布；尋路；大地圖只載入一部分（區塊接縫、指紋）
 */
import * as THREE from 'three';
import { describe, expect, test } from 'vitest';
import { applyHeightBrush, createTerrainData, planeHeight } from '../src/terrain';
import { Heightmap } from '../src/terrain/heightmap';
import { applyPath, createRiverMesh } from '../src/terrain/paths';
import { flattenFootprint, footprintHeight, propFootprint, propMatrix } from '../src/terrain/props';
import { createRoadObject } from '../src/terrain/roads';
import { parseTerrainFile, stringifyTerrainFile, waterLevelAt } from '../src/terrain/terrainFile';
import { mergeTerrainTiles, splitTerrainData } from '../src/terrain/tiles';
import { findPath } from '../src/editors/terrain-editor/pathfind';
import { stitchTiles, tileFingerprint, tileSlots } from '../src/editors/terrain-editor/tileWindow';

const BASE = {
  format: 'hero-terrain',
  version: 1,
  size: [64, 64],
  height: [0, 40],
  layers: [{ name: 'a', color: '#ffffff', tile: 1 }],
  foliage: [],
};

function flat(cols = 65, size = 64, h = 0): Heightmap {
  const hm = new Heightmap(cols, cols, size, size);
  hm.data.fill(h);
  return hm;
}

describe('高度筆刷：斜面整平、推移、收縮', () => {
  test('斜面整平：筆刷中心接近斜面的高度，兩點外面也照樣延伸', () => {
    const hm = flat();
    const plane = { x0: -10, z0: 0, y0: 0, x1: 10, z1: 0, y1: 10 };
    expect(planeHeight(plane, 0, 5)).toBeCloseTo(5);
    expect(planeHeight(plane, 20, 0)).toBeCloseTo(15);
    for (let k = 0; k < 60; k++)
      applyHeightBrush(hm, 'plane', { x: 20, z: 0, radius: 4, strength: 3, falloff: 0.3 }, 1 / 30, { plane });
    expect(hm.sample(20, 0)).toBeCloseTo(15, 0);
    // 沒有斜面時不改
    expect(applyHeightBrush(hm, 'plane', { x: 0, z: 0, radius: 4, strength: 3, falloff: 0.3 }, 1, {})).toBeNull();
  });

  test('推移：山丘往游標移動的方向移過去；沒有移動時不改', () => {
    const hm = flat();
    for (let r = 0; r < hm.rows; r++)
      for (let c = 0; c < hm.cols; c++) {
        const x = hm.xOf(c);
        const z = hm.zOf(r);
        hm.data[r * hm.cols + c] = Math.max(0, 5 - Math.hypot(x, z));
      }
    const b = { x: 0, z: 0, radius: 10, strength: 1, falloff: 0.2 };
    expect(applyHeightBrush(hm, 'smudge', b, 1 / 60, { dx: 0, dz: 0 })).toBeNull();
    applyHeightBrush(hm, 'smudge', b, 1 / 60, { dx: 2, dz: 0 });
    // 山頂往 +x 移了 2 公尺
    expect(hm.sample(2, 0)).toBeGreaterThan(4.5);
    expect(hm.sample(0, 0)).toBeLessThan(hm.sample(2, 0));
  });

  test('收縮：筆刷中心附近的山脊變窄（離中心遠的地方的高度往中心收）', () => {
    const hm = flat();
    // 一條沿著 z 的山脊：x = 0 最高
    for (let r = 0; r < hm.rows; r++)
      for (let c = 0; c < hm.cols; c++) hm.data[r * hm.cols + c] = Math.max(0, 6 - Math.abs(hm.xOf(c)));
    const before = hm.sample(3, 0);
    for (let k = 0; k < 10; k++)
      applyHeightBrush(hm, 'pinch', { x: 0, z: 0, radius: 8, strength: 1, falloff: 0.5 }, 1 / 30);
    expect(hm.sample(3, 0)).toBeLessThan(before);
    expect(hm.sample(0, 0)).toBeCloseTo(6, 1);
  });
});

describe('地形檔案：湖、物件、路的網格', () => {
  test('讀寫 lakes、props、路的選項；waterLevelAt 取最高的水位', () => {
    const f = parseTerrainFile({
      ...BASE,
      water: { level: 1, color: '#3fa7b8', deepColor: '#0d3550', depth: 6, opacity: 0.8, waves: 0.5 },
      lakes: [{ name: '山上的湖', rect: [-10, -10, 10, 10], level: 12, color: '#336699' }],
      props: [{ model: 'models/house.glb', x: 3, z: 4, rot: 90, scale: 2, collider: false }],
      paths: [
        {
          name: '橋',
          kind: 'road',
          points: [
            [0, 0],
            [10, 0],
          ],
          width: 4,
          bridge: true,
          tunnel: 'end',
          roadColor: '#888888',
        },
        {
          name: '河',
          kind: 'river',
          points: [
            [0, 0],
            [10, 0],
          ],
          width: 4,
          waterfall: false,
        },
      ],
    });
    expect(f.lakes?.[0].level).toBe(12);
    expect(f.props?.[0]).toEqual({ model: 'models/house.glb', x: 3, z: 4, rot: 90, scale: 2, collider: false });
    expect(f.paths?.[0].bridge).toBe(true);
    expect(f.paths?.[0].tunnel).toBe('end');
    expect(f.paths?.[1].waterfall).toBe(false);
    expect(waterLevelAt(f, 0, 0)).toBe(12);
    expect(waterLevelAt(f, 20, 20)).toBe(1);
    const again = parseTerrainFile(JSON.parse(stringifyTerrainFile(f)));
    expect(again.lakes).toEqual(f.lakes);
    expect(again.props).toEqual(f.props);
    expect(() => parseTerrainFile({ ...BASE, lakes: [{ name: 'x', rect: [1, 1, 0, 0], level: 0 }] })).toThrow(/rect/);
    expect(() => parseTerrainFile({ ...BASE, props: [{ model: '', x: 0, z: 0 }] })).toThrow(/model/);
    expect(() =>
      parseTerrainFile({ ...BASE, paths: [{ name: 'r', kind: 'road', points: [], width: 2, tunnel: 'middle' }] }),
    ).toThrow(/tunnel/);
  });
});

describe('物件：地基', () => {
  test('模型底下整平成一塊（轉過的長方形），外面平順地接回原本的地面；物件貼著地面', () => {
    const hm = flat();
    for (let r = 0; r < hm.rows; r++) for (let c = 0; c < hm.cols; c++) hm.data[r * hm.cols + c] = hm.xOf(c) * 0.5;
    const def = { model: 'm.glb', x: 0, z: 0, rot: 30, scale: 2 };
    const box = new THREE.Box3(new THREE.Vector3(-2, 0, -1), new THREE.Vector3(2, 3, 1));
    const fp = propFootprint(def, box);
    expect(fp.halfX).toBeCloseTo(4);
    expect(fp.halfZ).toBeCloseTo(2);
    const target = footprintHeight(hm, fp);
    expect(target).toBeCloseTo(0, 1);
    flattenFootprint(hm, fp, target, 3);
    // 長方形的角（轉過的）在地基上
    const a = (30 * Math.PI) / 180;
    const cx = 3.5 * Math.cos(a) + 1.5 * Math.sin(a);
    const cz = -3.5 * Math.sin(a) + 1.5 * Math.cos(a);
    expect(hm.sample(cx, cz)).toBeCloseTo(target, 1);
    // 很遠的地方不變
    expect(hm.sample(25, 0)).toBeCloseTo(12.5, 1);
    const m = propMatrix({ ...def, y: 1 }, hm);
    expect(new THREE.Vector3().setFromMatrixPosition(m).y).toBeCloseTo(target + 1, 1);
  });
});

describe('路面、橋、隧道口、瀑布', () => {
  test('路面網格貼著地面；橋不改地面，有碰撞的網格與橋墩；隧道口在終點', () => {
    const d = createTerrainData(parseTerrainFile(BASE), 65);
    // 中間一條 10 公尺深的谷
    const hm = d.heights;
    for (let r = 0; r < hm.rows; r++)
      for (let c = 0; c < hm.cols; c++) hm.data[r * hm.cols + c] = Math.abs(hm.xOf(c)) < 8 ? 0 : 10;
    const bridge = {
      name: '橋',
      kind: 'road' as const,
      points: [
        [-14, 0],
        [14, 0],
      ] as [number, number][],
      width: 4,
      bridge: true,
    };
    const before = hm.data.slice();
    expect(applyPath(d, bridge)).toBeNull();
    expect(hm.data).toEqual(before);
    const g = createRoadObject(bridge, hm)!;
    const deck = g.children.find((m) => m.name === 'bridge')!;
    expect(deck.userData.collide).toBe(true);
    expect(g.children.some((m) => m.name === 'pillar')).toBe(true);
    // 橋面在谷的上面（起點、終點的地面高度 10）
    const box = new THREE.Box3().setFromObject(deck);
    expect(box.max.y).toBeGreaterThan(10);
    const road = createRoadObject(
      {
        name: '路',
        kind: 'road',
        points: [
          [-20, 10],
          [20, 10],
        ],
        width: 3,
        mesh: true,
        tunnel: 'end',
      },
      hm,
    )!;
    expect(road.children.map((m) => m.name).sort()).toEqual(['curb', 'curb', 'road', 'tunnel']);
    expect(
      createRoadObject(
        {
          name: '路',
          kind: 'road',
          points: [
            [-20, 10],
            [20, 10],
          ],
          width: 3,
        },
        hm,
      ),
    ).toBeNull();
  });

  test('河很陡的地方是瀑布（fall 屬性），關掉時都是 0', () => {
    const hm = flat();
    for (let r = 0; r < hm.rows; r++)
      for (let c = 0; c < hm.cols; c++) hm.data[r * hm.cols + c] = hm.xOf(c) < 0 ? 20 : 0;
    const river = {
      name: '河',
      kind: 'river' as const,
      points: [
        [-20, 0],
        [20, 0],
      ] as [number, number][],
      width: 4,
    };
    const m = createRiverMesh(river, hm)!;
    const fall = m.geometry.getAttribute('fall').array as Float32Array;
    expect(Math.max(...fall)).toBeGreaterThan(0.9);
    const off = createRiverMesh({ ...river, waterfall: false }, hm)!;
    expect(Math.max(...(off.geometry.getAttribute('fall').array as Float32Array))).toBe(0);
  });
});

describe('尋路', () => {
  const terrain = (h: (x: number, z: number) => number) => ({ sizeX: 64, sizeZ: 64, height: h });
  test('繞過陡的山，找不到路時 null', () => {
    // 中間一道牆，只有 z > 20 的地方有缺口
    const wall = (x: number, z: number) => (Math.abs(x) < 2 && z < 20 ? 30 : 0);
    const r = findPath(terrain(wall), { x: -20, z: 0 }, { x: 20, z: 0 }, { maxSlope: 35, cell: 1 });
    expect(r.points).not.toBeNull();
    expect(Math.max(...r.points!.map((p) => p.z))).toBeGreaterThan(19);
    expect(r.length).toBeGreaterThan(40);
    const closed = (x: number) => (Math.abs(x) < 2 ? 30 : 0);
    expect(findPath(terrain(closed), { x: -20, z: 0 }, { x: 20, z: 0 }, { maxSlope: 35, cell: 1 }).points).toBeNull();
  });

  test('水深、障礙物走不過去', () => {
    const t = { ...terrain(() => 0), water: (x: number) => (Math.abs(x) < 3 ? 2 : null) };
    expect(findPath(t, { x: -20, z: 0 }, { x: 20, z: 0 }, { maxSlope: 35, cell: 1 }).points).toBeNull();
    const r = findPath(
      terrain(() => 0),
      { x: -10, z: 0 },
      { x: 10, z: 0 },
      {
        maxSlope: 35,
        cell: 0.5,
        obstacles: [{ x: 0, z: 0, r: 3 }],
      },
    );
    expect(r.points).not.toBeNull();
    for (const p of r.points!) expect(Math.hypot(p.x, p.z)).toBeGreaterThan(3);
  });
});

describe('大地圖只載入一部分', () => {
  function bigMap() {
    const f = parseTerrainFile({
      ...BASE,
      size: [96, 96],
      layers: [
        { name: 'a', color: '#ffffff', tile: 1 },
        { name: 'b', color: '#000000', tile: 1 },
      ],
      lakes: [{ name: '湖', rect: [-40, -40, 10, 10], level: 3 }],
      props: [{ model: 'm.glb', x: 40, z: 40 }],
    });
    const d = createTerrainData(f, 97);
    for (let i = 0; i < d.heights.data.length; i++) d.heights.data[i] = (i % 97) * 0.1 + Math.floor(i / 97) * 0.05;
    return d;
  }

  test('切開再合起來：湖合回一塊、物件換回整張的座標', () => {
    const d = bigMap();
    const pieces = splitTerrainData(d, 3);
    expect(pieces.filter((p) => p.data.file.lakes?.length).length).toBe(4);
    expect(pieces.filter((p) => p.data.file.props?.length).length).toBe(1);
    const merged = mergeTerrainTiles(pieces.map((p) => ({ x: p.x, z: p.z, data: p.data })));
    expect(merged.data.file.lakes).toEqual([{ name: '湖', rect: [-40, -40, 10, 10], level: 3 }]);
    expect(merged.data.file.props).toEqual([{ model: 'm.glb', x: 40, z: 40 }]);
  });

  test('只合起來一部分（2×2）再切開：沒改的區塊指紋一樣；改了邊上，相鄰的區塊接得上', () => {
    const d = bigMap();
    const pieces = splitTerrainData(d, 3);
    const slots = tileSlots({
      format: 'hero-terrain-tiles',
      version: 1,
      tileSize: [32, 32],
      tiles: pieces.map((p) => ({ file: `m_${p.i}_${p.j}.terrain.json`, x: p.x, z: p.z })),
    });
    expect(slots.n).toBe(3);
    const at = (i: number, j: number) => pieces.find((p) => p.i === i && p.j === j)!;
    const orig = new Map(pieces.map((p) => [`${p.i}_${p.j}`, tileFingerprint(p.data)]));
    // 左上 2×2 合起來編輯
    const win = [at(0, 0), at(1, 0), at(0, 1), at(1, 1)];
    const merged = mergeTerrainTiles(win.map((p) => ({ x: p.x, z: p.z, data: structuredCloneData(p.data) })));
    const back = splitTerrainData(merged.data, 2);
    // 沒改：指紋一樣（外面的 edges 由 stitch 補上之前，比較的是不含 edges 的區塊 0,0）
    expect(tileFingerprint(back[0].data)).toBe(orig.get('0_0'));
    // 改右邊的那一排（和第 2 欄共用的格點）
    const hm = merged.data.heights;
    for (let r = 0; r < hm.rows; r++) hm.data[r * hm.cols + hm.cols - 1] = 99;
    const again = splitTerrainData(merged.data, 2);
    const right = again.find((p) => p.i === 1 && p.j === 0)!;
    const neighbor = at(2, 0).data;
    expect(stitchTiles(right.data, neighbor, 'right')).toBe(true);
    for (let r = 0; r < neighbor.heights.rows; r++) expect(neighbor.heights.data[r * neighbor.heights.cols]).toBe(99);
    expect(right.data.file.edges?.right?.[0]).toBeCloseTo(neighbor.heights.data[1], 3);
    expect(neighbor.file.edges?.left?.[0]).toBeCloseTo(right.data.heights.data[right.data.heights.cols - 2], 3);
    expect(stitchTiles(right.data, neighbor, 'right')).toBe(false);
    expect(tileFingerprint(neighbor)).not.toBe(orig.get('2_0'));
  });
});

/** 地形資料的複本 */
function structuredCloneData(d: ReturnType<typeof createTerrainData>) {
  return {
    file: structuredClone(d.file),
    heights: d.heights.clone(),
    splat: d.splat.clone(),
    splat2: d.splat2?.clone() ?? null,
    foliage: d.foliage?.clone() ?? null,
    foliage2: d.foliage2?.clone() ?? null,
    holes: d.holes?.clone() ?? null,
  };
}
