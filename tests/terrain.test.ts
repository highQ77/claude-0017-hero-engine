import { describe, expect, test, vi } from 'vitest';
import * as THREE from 'three';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { ScenePlugin, Transform } from '../src/scene';
import { RenderPlugin, SceneObject } from '../src/render';
import {
  ChannelMap,
  Heightmap,
  Terrain,
  TerrainKey,
  TerrainPlugin,
  applyHeightBrush,
  channelMapToPng,
  createTerrainData,
  decodePng,
  encodePng,
  fillNoise,
  heightmapToPng,
  loadTerrain,
  paintChannel,
  parseTerrainFile,
  stringifyTerrainFile,
  terrain,
} from '../src/terrain';
import { createTerrainGeometry, updateTerrainGeometry } from '../src/terrain/mesh';
import { fitHeightRange } from '../src/terrain/terrainData';
import { terrainFileChanged } from '../src/terrain/Terrain';
import type { TerrainFile } from '../src/terrain/terrainFile';
import { fakeScheduler } from './helpers';

const FILE: TerrainFile = parseTerrainFile({
  format: 'hero-terrain',
  version: 1,
  size: [100, 50],
  height: [-10, 30],
  layers: [
    { name: '草', color: '#6f8f3a', tile: 20 },
    { name: '岩石', color: '#7d776c', tile: 12 },
    { name: '雪', color: '#ffffff', tile: 8 },
  ],
  autoPaint: [
    { layer: 1, slope: [30, 90], blend: 6 },
    { layer: 2, height: [20, 100], blend: 2 },
  ],
});

describe('PNG', () => {
  test('16 位元灰階、8 位元 RGBA 來回不變', async () => {
    const gray = new Uint16Array(37 * 11).map((_, i) => (i * 977) % 65536);
    const g = await decodePng(await encodePng({ width: 37, height: 11, channels: 1, depth: 16, data: gray }));
    expect(g).toMatchObject({ width: 37, height: 11, channels: 1, depth: 16 });
    expect([...g.data]).toEqual([...gray]);
    // alpha 是 0 的像素 RGB 也要保留（canvas 會弄壞的情況）
    const rgba = new Uint8Array(5 * 4 * 4).map((_, i) => (i * 53) % 256);
    rgba[3] = 0;
    const c = await decodePng(await encodePng({ width: 5, height: 4, channels: 4, depth: 8, data: rgba }));
    expect([...c.data]).toEqual([...rgba]);
  });

  test('不是 PNG、交錯的 PNG 會說明原因', async () => {
    await expect(decodePng(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).rejects.toThrow('不是 PNG');
    const bytes = await encodePng({ width: 2, height: 2, channels: 1, depth: 8, data: new Uint8Array(4) });
    bytes[8 + 8 + 12] = 1; // IHDR 的 interlace（CRC 不檢查）
    await expect(decodePng(bytes)).rejects.toThrow('交錯');
  });
});

describe('地形檔案', () => {
  test('讀寫來回不變；預設值；錯誤說明是哪裡', () => {
    expect(parseTerrainFile(stringifyTerrainFile(FILE))).toEqual(FILE);
    const min = parseTerrainFile({ format: 'hero-terrain', version: 1, size: [10, 10], height: [0, 5] });
    expect(min.layers).toHaveLength(1);
    expect(min.autoPaint).toEqual([]);
    expect(() => parseTerrainFile({ ...FILE, format: 'x' })).toThrow('不是地形檔案');
    expect(() => parseTerrainFile({ ...FILE, height: [5, 5] })).toThrow('height');
    expect(() => parseTerrainFile({ ...FILE, layers: [1, 2, 3, 4, 5].map(() => ({})) })).toThrow('最多 4 層');
    expect(() => parseTerrainFile({ ...FILE, autoPaint: [{ layer: 3 }] })).toThrow('第 1 條自動上色規則');
    expect(() => parseTerrainFile({ ...FILE, layers: [{ color: 'red' }] })).toThrow('第 1 層貼圖');
  });
});

describe('高度圖', () => {
  test('座標換算、取樣和網格的三角形一致、法線與坡度', () => {
    const hm = new Heightmap(11, 6, 100, 50);
    expect(hm.cellX).toBe(10);
    expect(hm.xOf(0)).toBe(-50);
    expect(hm.zOf(5)).toBe(25);
    // 一個斜面：高度 = x × 0.5（坡度 atan(0.5) ≈ 26.6°）
    for (let r = 0; r < 6; r++) for (let c = 0; c < 11; c++) hm.data[r * 11 + c] = hm.xOf(c) * 0.5;
    expect(hm.sample(3, 7)).toBeCloseTo(1.5, 6);
    expect(hm.sample(999, 0)).toBeCloseTo(25, 6); // 超出範圍用邊
    expect(hm.slope(0, 0)).toBeCloseTo((Math.atan(0.5) * 180) / Math.PI, 4);
    const n = [0, 0, 0];
    hm.normal(0, 0, n);
    expect(n[0]).toBeLessThan(0);
    expect(Math.hypot(...n)).toBeCloseTo(1, 6);
    // 不在格點上：跟網格的三角形一樣（每格兩個三角形，對角線 (c,r)–(c+1,r+1)）
    hm.data.fill(0);
    hm.data[1 * 11 + 1] = 10; // (c1, r1)
    const g = createTerrainGeometry(hm);
    const ray = new THREE.Raycaster(new THREE.Vector3(-42, 50, -22), new THREE.Vector3(0, -1, 0));
    const hit = ray.intersectObject(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })))[0];
    expect(hit.point.y).toBeCloseTo(hm.sample(-42, -22), 5);
    expect(hm.resample(21, 11).sample(-40, -15)).toBeCloseTo(10, 5); // (c1, r1) 在 x -40、z -15
  });

  test('網格：頂點、法線朝上、局部更新', () => {
    const hm = new Heightmap(5, 5, 4, 4);
    const g = createTerrainGeometry(hm);
    expect(g.getAttribute('position').count).toBe(25);
    expect(g.getIndex()!.count).toBe(16 * 6);
    // 第一個三角形從上面看是逆時針（面法線朝上）
    const p = g.getAttribute('position');
    const idx = g.getIndex()!;
    const v = [0, 1, 2].map((k) => new THREE.Vector3().fromBufferAttribute(p, idx.getX(k)));
    const face = new THREE.Vector3().subVectors(v[1], v[0]).cross(new THREE.Vector3().subVectors(v[2], v[0]));
    expect(face.y).toBeGreaterThan(0);
    hm.data[12] = 3;
    updateTerrainGeometry(g, hm, { c0: 2, r0: 2, c1: 2, r1: 2 });
    expect(g.getAttribute('position').getY(12)).toBe(3);
    expect(g.getAttribute('normal').getX(13)).toBeGreaterThan(0); // 旁邊的法線也更新（山在左邊，朝 +x）
    expect(g.boundingBox!.max.y).toBe(3);
  });
});

describe('筆刷', () => {
  const brush = { x: 0, z: 0, radius: 10, strength: 2, falloff: 0.5 };

  test('升高、降低：中心最多、半徑外不變；回傳改到的範圍', () => {
    const hm = new Heightmap(41, 41, 40, 40);
    const rect = applyHeightBrush(hm, 'raise', brush, 0.5)!;
    expect(hm.sample(0, 0)).toBeCloseTo(1, 6);
    expect(hm.sample(7, 0)).toBeGreaterThan(0);
    expect(hm.sample(7, 0)).toBeLessThan(1);
    expect(hm.sample(11, 0)).toBe(0);
    expect(rect).toEqual({ c0: 10, r0: 10, c1: 30, r1: 30 });
    applyHeightBrush(hm, 'lower', brush, 0.5);
    for (const h of hm.range()) expect(h).toBeCloseTo(0, 6);
    expect(applyHeightBrush(hm, 'raise', { ...brush, x: 999 }, 1)).toBeNull();
  });

  test('平滑讓尖峰變低、整平往目標高度、雜訊有起伏', () => {
    const hm = new Heightmap(21, 21, 20, 20);
    hm.data[10 * 21 + 10] = 9;
    applyHeightBrush(hm, 'smooth', { ...brush, radius: 3, strength: 10 }, 1);
    expect(hm.at(10, 10)).toBeLessThan(3);
    expect(hm.at(11, 10)).toBeGreaterThan(0);
    applyHeightBrush(hm, 'flatten', { ...brush, radius: 20, strength: 100 }, 1, { target: 5 });
    expect(hm.at(10, 10)).toBeCloseTo(5, 3);
    applyHeightBrush(hm, 'noise', { ...brush, radius: 20, strength: 4 }, 1, { noiseScale: 3, seed: 1 });
    const [lo, hi] = hm.range();
    expect(hi - lo).toBeGreaterThan(0.5);
    const noisy = new Heightmap(21, 21, 20, 20);
    fillNoise(noisy, { height: 10, scale: 8, seed: 3 });
    const [nlo, nhi] = noisy.range();
    expect(nlo).toBeGreaterThanOrEqual(0);
    expect(nhi).toBeLessThanOrEqual(10);
    expect(nhi - nlo).toBeGreaterThan(2);
  });

  test('貼圖混合：畫一層，四個通道加起來維持 255；植被：只改那個通道，負數擦掉', () => {
    const map = new ChannelMap(21, 21, 20, 20);
    map.fill(255, 0, 0, 0);
    paintChannel(map, 2, { ...brush, strength: 1 }, 0.5, true);
    const at = (x: number, y: number) => [...map.data.subarray((y * 21 + x) * 4, (y * 21 + x) * 4 + 4)];
    expect(at(10, 10)[2]).toBeGreaterThan(120);
    for (const [x, y] of [
      [10, 10],
      [14, 10],
      [0, 0],
    ])
      expect(at(x, y).reduce((a, b) => a + b, 0)).toBe(255);
    paintChannel(map, 2, { ...brush, strength: 1 }, 5, true);
    expect(at(10, 10)).toEqual([0, 0, 255, 0]);
    expect(map.sample(0, 0, 2)).toBe(1);

    const density = new ChannelMap(21, 21, 20, 20);
    paintChannel(density, 1, { ...brush, strength: 2 }, 1, false, 0.5);
    expect(at.call(null, 0, 0)).toBeTruthy();
    expect(density.data[(10 * 21 + 10) * 4 + 1]).toBe(128);
    expect(density.data[(10 * 21 + 10) * 4]).toBe(0);
    paintChannel(density, 1, { ...brush, strength: -2 }, 1, false);
    expect(density.data[(10 * 21 + 10) * 4 + 1]).toBe(0);
  });
});

describe('自動上色、存檔', () => {
  test('陡坡畫岩石、高處畫雪，其他是草；總和 255', () => {
    const data = createTerrainData(FILE, 51);
    const hm = data.heights;
    // 左半邊平地（高度 0），右半邊陡坡往上（坡度 63°），最右邊超過 20 公尺
    for (let r = 0; r < hm.rows; r++)
      for (let c = 0; c < hm.cols; c++) {
        const x = hm.xOf(c);
        hm.data[r * hm.cols + c] = x > 0 ? x * 2 : 0;
      }
    terrain.autoPaint(hm, data.splat, FILE.autoPaint);
    const w = (x: number) => [0, 1, 2].map((k) => Math.round(data.splat.sample(x, 0, k) * 100) / 100);
    expect(w(-30)).toEqual([1, 0, 0]);
    expect(w(5)[1]).toBeGreaterThan(0.9); // 陡坡、還不高
    expect(w(30)[2]).toBeGreaterThan(0.9); // 高處：雪蓋過岩石
    for (let i = 0; i < data.splat.data.length; i += 4)
      expect(data.splat.data[i] + data.splat.data[i + 1] + data.splat.data[i + 2] + data.splat.data[i + 3]).toBe(255);
  });

  test('存成 PNG 再載入：高度誤差小於 16 位元的精度；範圍會自動放大', async () => {
    const data = createTerrainData(FILE, 33);
    fillNoise(data.heights, { height: 25, scale: 20, seed: 2 });
    data.heights.data[0] = 45; // 超出 height 的範圍
    const range = fitHeightRange(data.heights, FILE.height);
    expect(range[0]).toBeLessThanOrEqual(-10);
    expect(range[1]).toBeGreaterThanOrEqual(46);
    const file = { ...FILE, height: range };
    data.splat.data[4] = 0;
    data.splat.data[5] = 255;
    const files: Record<string, Uint8Array | string> = {
      'terrain/a.terrain.json': stringifyTerrainFile(file),
      'terrain/a.height.png': await heightmapToPng(data.heights, range),
      'terrain/a.splat.png': await channelMapToPng(data.splat),
    };
    const fetchFn = async (u: string) =>
      files[u] !== undefined ? new Response(files[u] as BodyInit) : new Response('', { status: 404 });
    const loaded = await loadTerrain('/terrain/a.terrain.json', fetchFn);
    expect(loaded.file).toEqual(file);
    const step = (range[1] - range[0]) / 65535;
    for (let i = 0; i < data.heights.data.length; i++)
      expect(Math.abs(loaded.heights.data[i] - data.heights.data[i])).toBeLessThanOrEqual(step);
    expect([...loaded.splat.data.subarray(4, 8)]).toEqual([0, 255, 0, 0]);
    expect(loaded.foliage).toBeNull();
    await expect(loadTerrain('terrain/none.terrain.json', fetchFn)).rejects.toThrow('404');
  });
});

describe('Terrain 元件', () => {
  function setup() {
    const clock = fakeScheduler();
    const ecs = new EcsPlugin();
    const fakeRenderer = {
      domElement: { parentElement: null, remove() {} },
      shadowMap: {},
      setPixelRatio() {},
      setSize() {},
      render() {},
      clear() {},
      dispose() {},
    } as unknown as import('three/webgpu').WebGPURenderer;
    const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false });
    engine
      .use(ecs)
      .use(new ScenePlugin())
      .use(new RenderPlugin({ renderer: fakeRenderer, size: { width: 10, height: 10 } }))
      .use(new TerrainPlugin());
    engine.start();
    return { world: ecs.world, frame: () => clock.frame(16) };
  }

  test('直接給 data：建立網格；heightAt、normalAt 是世界座標（實體移動、旋轉）', () => {
    const { world, frame } = setup();
    const data = createTerrainData(FILE, 21);
    for (let r = 0; r < 21; r++) for (let c = 0; c < 21; c++) data.heights.data[r * 21 + c] = data.heights.xOf(c) * 0.1; // 往 +x 升高
    const e = world.spawn(Transform.at(10, 2, 0), Terrain.with({ data }));
    frame();
    const t = world.get(e, Terrain)!;
    expect(t.status).toBe('ready');
    const so = world.get(e, SceneObject)!;
    expect((so.object as THREE.Mesh).geometry.getAttribute('position').count).toBe(441);
    expect(world.requireResource(TerrainKey).viewOf(e)?.mesh).toBe(so.object);
    expect(terrain.heightAt(world, e, 20, 0)).toBeCloseTo(2 + 1, 5);
    expect(terrain.heightAt(world, e, 100, 0)).toBeNaN();
    // 繞上方向轉 180°：世界的 +x 是地形的 -x
    world.get(e, Transform)!.rotation.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
    frame();
    expect(terrain.heightAt(world, e, 20, 0)).toBeCloseTo(2 - 1, 5);
    const n = new THREE.Vector3();
    expect(terrain.normalAt(world, e, 20, 0, n)).toBe(true);
    expect(n.x).toBeGreaterThan(0); // 往 +x 是下坡
    world.remove(e, Terrain);
    frame();
    expect(world.get(e, SceneObject)).toBeUndefined();
  });

  test('src：載入檔案、找不到時 error；存檔通知後重新載入', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const height = await heightmapToPng(new Heightmap(3, 3, 10, 10, new Float32Array(9).fill(5)), [0, 10]);
    let version = 0;
    // 只有一層貼圖：不需要貼圖混合的 PNG
    const json = () =>
      stringifyTerrainFile({
        ...FILE,
        layers: [FILE.layers[0]],
        autoPaint: [],
        size: [10, 10],
        height: [0, 10 + version * 10],
      });
    const real = globalThis.fetch;
    globalThis.fetch = (async (u: string) => {
      if (u === 'terrain/t.terrain.json') return new Response(json());
      if (u === 'terrain/t.height.png') return new Response(height as BodyInit);
      return new Response('', { status: 404 });
    }) as typeof fetch;
    try {
      const { world, frame } = setup();
      const e = world.spawn(Transform, Terrain.with({ src: 'terrain/t.terrain.json' }));
      const bad = world.spawn(Transform, Terrain.with({ src: 'terrain/none.terrain.json' }));
      frame();
      expect(world.get(e, Terrain)!.status).toBe('loading');
      await new Promise((r) => setTimeout(r, 20));
      frame();
      expect(world.get(e, Terrain)!.status).toBe('ready');
      expect(terrain.heightAt(world, e, 0, 0)).toBeCloseTo(5, 3);
      expect(world.get(bad, Terrain)!.status).toBe('error');
      // 高度範圍改成 0～20：同一張圖變成 10 公尺
      version = 1;
      terrainFileChanged('terrain/t.terrain.json');
      await new Promise((r) => setTimeout(r, 20));
      frame();
      expect(terrain.heightAt(world, e, 0, 0)).toBeCloseTo(10, 3);
    } finally {
      globalThis.fetch = real;
      warn.mockRestore();
    }
  });
});
