/**
 * 程式產生的植被與小物件（foliageShapes.ts）與 8 種植被
 */
import { describe, expect, test } from 'vitest';
import type * as THREE from 'three';
import {
  FOLIAGE_SHAPES,
  FOLIAGE_SHAPE_KINDS,
  foliageShapeCollider,
  foliageShapeParams,
  generateFoliageShape,
} from '../src/terrain/foliageShapes';
import { foliageDefGeometry } from '../src/terrain/foliage';
import {
  ChannelMap,
  Terrain,
  TerrainKey,
  TerrainPlugin,
  channelMapToPng,
  createTerrainData,
  heightmapToPng,
  loadTerrain,
  parseTerrainFile,
  stringifyTerrainFile,
} from '../src/terrain';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { ScenePlugin, Transform } from '../src/scene';
import { RenderPlugin } from '../src/render';
import { fakeScheduler } from './helpers';

const positions = (g: THREE.BufferGeometry) => Array.from(g.getAttribute('position').array as Float32Array);

describe('程式產生的物件', () => {
  test('每一種都產生得出來：頂點顏色、UV、風吹的權重、底部在地面附近、大小合理', () => {
    expect(FOLIAGE_SHAPE_KINDS).toHaveLength(10);
    for (const kind of FOLIAGE_SHAPE_KINDS) {
      const g = generateFoliageShape(kind);
      expect(g.getAttribute('position').count, kind).toBeGreaterThan(3);
      expect(g.getAttribute('color').count, kind).toBe(g.getAttribute('position').count);
      expect(g.getAttribute('uv').count, kind).toBe(g.getAttribute('position').count);
      expect(g.getAttribute('sway').count, kind).toBe(g.getAttribute('position').count);
      g.computeBoundingBox();
      const box = g.boundingBox!;
      expect(box.min.y, kind).toBeGreaterThan(-0.3);
      expect(box.max.y, kind).toBeGreaterThan(0.03);
      expect(box.max.y, kind).toBeLessThan(20);
      for (const v of positions(g)) expect(Number.isFinite(v)).toBe(true);
    }
  });

  test('同樣的參數、種子形狀一樣；換種子不一樣；參數改變大小', () => {
    const a = generateFoliageShape('tree', {}, 3);
    expect(positions(generateFoliageShape('tree', {}, 3))).toEqual(positions(a));
    expect(positions(generateFoliageShape('tree', {}, 4))).not.toEqual(positions(a));
    const tall = generateFoliageShape('pine', { height: 12 });
    const short = generateFoliageShape('pine', { height: 3 });
    tall.computeBoundingBox();
    short.computeBoundingBox();
    expect(tall.boundingBox!.max.y).toBeGreaterThan(short.boundingBox!.max.y * 2.5);
    // 顏色參數：頂點顏色跟著變
    const red = generateFoliageShape('rock', { color: '#ff0000' });
    const c = red.getAttribute('color');
    expect(c.getX(0)).toBeGreaterThan(c.getY(0) * 3);
  });

  test('參數補預設值、限制在範圍內；碰撞體：草、花沒有，樹是圓柱、石頭是球', () => {
    const p = foliageShapeParams('grass', { clumps: 999, color: 'nope' });
    expect(p.clumps).toBe(12);
    expect(p.color).toBe('#7fae4a');
    expect(Object.keys(foliageShapeParams('flower'))).toEqual(FOLIAGE_SHAPES.flower.params.map((x) => x.key));
    expect(foliageShapeCollider('grass', {}, generateFoliageShape('grass'))).toBeNull();
    expect(foliageShapeCollider('tree', {}, generateFoliageShape('tree'))!.shape).toBe('cylinder');
    expect(foliageShapeCollider('rock', {}, generateFoliageShape('rock'))!.shape).toBe('sphere');
  });

  test('地形檔案：params、shapeSeed 讀寫來回不變；舊的 color 還是有效', () => {
    const file = parseTerrainFile({
      format: 'hero-terrain',
      version: 1,
      size: [10, 10],
      height: [0, 5],
      foliage: [
        { name: '花', shape: 'flower', params: { stems: 12, color: '#FF00AA' }, shapeSeed: 42 },
        { name: '舊的樹', shape: 'tree', color: '#112233' },
      ],
    });
    expect(file.foliage[0].params).toEqual({ stems: 12, color: '#ff00aa' });
    expect(file.foliage[0].shapeSeed).toBe(42);
    expect(parseTerrainFile(stringifyTerrainFile(file)).foliage).toEqual(file.foliage);
    expect(() => parseTerrainFile({ ...file, foliage: [{ shape: 'tree', params: { h: 'x' } }] })).toThrow(/params/);
    // 舊的 color：當成 params.color
    const old = foliageDefGeometry(file.foliage[1]);
    const ref = generateFoliageShape('tree', { color: '#112233' }, 1);
    expect(positions(old)).toEqual(positions(ref));
  });
});

describe('8 種植被', () => {
  test('第 5～8 種的密度在 foliage2：存檔、載入、散佈', async () => {
    const file = parseTerrainFile({
      format: 'hero-terrain',
      version: 1,
      size: [32, 32],
      height: [0, 5],
      foliage: FOLIAGE_SHAPE_KINDS.slice(0, 6).map((shape, i) => ({ name: shape, shape, density: 4, seed: i + 1 })),
    });
    const data = createTerrainData(file, 33);
    data.foliage = new ChannelMap(33, 33, 32, 32);
    data.foliage2 = new ChannelMap(33, 33, 32, 32);
    data.foliage2.fill(0, 255, 0, 0); // 只有第 6 種
    const files: Record<string, Uint8Array | string> = {
      'terrain/a.terrain.json': stringifyTerrainFile(file),
      'terrain/a.height.png': await heightmapToPng(data.heights, file.height),
      'terrain/a.foliage.png': await channelMapToPng(data.foliage),
      'terrain/a.foliage2.png': await channelMapToPng(data.foliage2),
    };
    const fetchFn = async (u: string) =>
      files[u] !== undefined ? new Response(files[u] as BodyInit) : new Response('', { status: 404 });
    const loaded = await loadTerrain('terrain/a.terrain.json', fetchFn, { worker: false });
    expect(loaded.foliage2!.data).toEqual(data.foliage2.data);
    const clock = fakeScheduler();
    const ecs = new EcsPlugin();
    const fake = {
      domElement: { parentElement: null, remove() {} },
      shadowMap: {},
      setPixelRatio() {},
      setSize() {},
      render() {},
      clear() {},
      dispose() {},
    } as unknown as import('three/webgpu').WebGPURenderer;
    new Engine({ scheduler: clock.scheduler, pauseOnHidden: false })
      .use(ecs)
      .use(new ScenePlugin())
      .use(new RenderPlugin({ renderer: fake, size: { width: 10, height: 10 } }))
      .use(new TerrainPlugin())
      .start();
    const e = ecs.world.spawn(Transform, Terrain.with({ data: loaded }));
    clock.frame(16);
    const counts = ecs.world.requireResource(TerrainKey).foliageCounts(e);
    expect(counts.slice(0, 5)).toEqual([0, 0, 0, 0, 0]);
    expect(counts[5]).toBeGreaterThan(20);
  });
});

describe('葉片卡', () => {
  test('樹、草是貼了葉片圖的卡片（UV 在圖集的那一格）；石頭用白色；樹葉會被風吹、樹根不動', async () => {
    const { ATLAS, ATLAS_SOLID, foliageAtlas } = await import('../src/terrain/foliageAtlas');
    const tree = generateFoliageShape('tree');
    const uv = tree.getAttribute('uv');
    const sway = tree.getAttribute('sway');
    const pos = tree.getAttribute('position');
    let leafVerts = 0;
    for (let i = 0; i < uv.count; i++) {
      const [u0, v0, u1, v1] = ATLAS.leaf;
      if (uv.getX(i) >= u0 && uv.getX(i) <= u1 && uv.getY(i) >= v0 && uv.getY(i) <= v1) leafVerts++;
      if (pos.getY(i) < 0.01) expect(sway.getX(i)).toBeCloseTo(0, 4);
    }
    expect(leafVerts).toBeGreaterThan(100);
    const rock = generateFoliageShape('rock').getAttribute('uv');
    expect(rock.getX(0)).toBeCloseTo(ATLAS_SOLID[0], 5);
    expect(rock.getY(0)).toBeCloseTo(ATLAS_SOLID[1], 5);
    // 圖集：葉子那一格有透明、不透明的地方；白色的那一塊不透明
    const atlas = foliageAtlas();
    const d = atlas.image.data as Uint8Array;
    const at = (u: number, v: number) => d[(Math.floor(v * 512) * 512 + Math.floor(u * 512)) * 4 + 3];
    expect(at(ATLAS_SOLID[0], ATLAS_SOLID[1])).toBe(255);
    let opaque = 0;
    let clear = 0;
    for (let k = 0; k < 400; k++) {
      const a = at(0.01 + (k % 20) * 0.024, 0.51 + Math.floor(k / 20) * 0.024);
      if (a > 200) opaque++;
      if (a < 10) clear++;
    }
    expect(opaque).toBeGreaterThan(40);
    expect(clear).toBeGreaterThan(40);
  });
});
