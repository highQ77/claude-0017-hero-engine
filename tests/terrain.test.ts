import { describe, expect, test, vi } from 'vitest';
import * as THREE from 'three';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { ScenePlugin, Transform } from '../src/scene';
import { RenderPlugin, SceneObject } from '../src/render';
import {
  ChannelMap,
  Heightmap,
  StickToTerrain,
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
  paintLayer,
  parseTerrainFile,
  scatterFoliage,
  stringifyTerrainFile,
  terrain,
} from '../src/terrain';
import {
  createHeightTexture,
  createTerrainGeometry,
  intersectTerrain,
  terrainRaycast,
  updateTerrainHeights,
} from '../src/terrain/mesh';
import { terrainMeshArrays } from '../src/terrain/meshArrays';
import { autoPaint, fitHeightRange } from '../src/terrain/terrainData';
import { terrainFileChanged } from '../src/terrain/Terrain';
import type { TerrainFile } from '../src/terrain/terrainFile';
import { fakeScheduler } from './helpers';
import { Collider, PhysicsKey, PhysicsPlugin, RigidBody, load } from '../src/physics';
import { parsePhysicsSettings } from '../src/physics/physicsSettings';
import { NavGrid } from '../src/ai';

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
    expect(() => parseTerrainFile({ ...FILE, layers: Array.from({ length: 9 }, () => ({})) })).toThrow('最多 8 層');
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
    // 著色器推高的網格（頂點的高度是格點的高度）：用 CPU 算一份同樣的三角形來比
    const arrays = terrainMeshArrays(hm);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(arrays.position, 3));
    g.setIndex(new THREE.BufferAttribute(arrays.index, 1));
    const ray = new THREE.Raycaster(new THREE.Vector3(-42, 50, -22), new THREE.Vector3(0, -1, 0));
    const hit = ray.intersectObject(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })))[0];
    expect(hit.point.y).toBeCloseTo(hm.sample(-42, -22), 5);
    expect(hm.resample(21, 11).sample(-40, -15)).toBeCloseTo(10, 5); // (c1, r1) 在 x -40、z -15
  });

  test('網格：平的（高度在貼圖裡）、三角形朝上；外框用高度範圍', () => {
    const hm = new Heightmap(5, 5, 4, 4);
    hm.data[12] = 3;
    const g = createTerrainGeometry(hm);
    expect(g.getAttribute('position').count).toBe(25);
    expect(g.getIndex()!.count).toBe(16 * 6);
    expect(g.getAttribute('position').getY(12)).toBe(0);
    // 第一個三角形從上面看是逆時針（面法線朝上）
    const p = g.getAttribute('position');
    const idx = g.getIndex()!;
    const v = [0, 1, 2].map((k) => new THREE.Vector3().fromBufferAttribute(p, idx.getX(k)));
    const face = new THREE.Vector3().subVectors(v[1], v[0]).cross(new THREE.Vector3().subVectors(v[2], v[0]));
    expect(face.y).toBeGreaterThan(0);
    expect(g.boundingBox!.max.y).toBe(3);
  });

  test('高度貼圖：直接用高度圖的資料；筆刷只上傳改到的那一塊（有繪製器時）', () => {
    const hm = new Heightmap(65, 65, 64, 64);
    const g = createTerrainGeometry(hm);
    const tex = createHeightTexture(hm);
    expect(tex.image.data).toBe(hm.data);
    expect([tex.image.width, tex.image.height]).toEqual([65, 65]);
    const copies: { src: THREE.DataTexture; region: THREE.Box2; pos: THREE.Vector2 }[] = [];
    const copier = {
      copyTextureToTexture: (src: THREE.Texture, _dst: THREE.Texture, region?: THREE.Box2, pos?: THREE.Vector2) =>
        copies.push({ src: src as THREE.DataTexture, region: region!.clone(), pos: pos!.clone() }),
    };
    tex.version = 1; // 已經上傳過
    for (let r = 10; r <= 12; r++) for (let c = 20; c <= 23; c++) hm.data[r * 65 + c] = r + c / 100;
    const before = tex.version;
    updateTerrainHeights(g, tex, hm, { c0: 20, r0: 10, c1: 23, r1: 12 }, copier);
    expect(tex.version).toBe(before); // 不整張上傳
    expect(copies).toHaveLength(1);
    expect([copies[0].pos.x, copies[0].pos.y]).toEqual([20, 10]);
    expect([copies[0].region.max.x, copies[0].region.max.y]).toEqual([4, 3]);
    const pd = copies[0].src.image.data as Float32Array;
    const stride = copies[0].src.image.width;
    expect(pd[0]).toBeCloseTo(10.2, 5);
    expect(pd[2 * stride + 3]).toBeCloseTo(12.23, 5);
    expect(g.boundingBox!.max.y).toBeCloseTo(12.23, 5);
    // 沒有繪製器、範圍很大：整張上傳
    updateTerrainHeights(g, tex, hm, { c0: 20, r0: 10, c1: 23, r1: 12 }, null);
    expect(tex.version).toBe(before + 1);
    updateTerrainHeights(g, tex, hm, undefined, copier);
    expect(tex.version).toBe(before + 2);
    expect(copies).toHaveLength(1);
  });

  test('射線：在高度圖上找交點（網格是平的）；實體移動、旋轉也對', () => {
    const hm = new Heightmap(33, 33, 32, 32);
    for (let r = 0; r < 33; r++) for (let c = 0; c < 33; c++) hm.data[r * 33 + c] = Math.sin(c / 4) * 3 + r / 8;
    const hit = intersectTerrain(hm, {
      origin: new THREE.Vector3(3, 50, -5),
      direction: new THREE.Vector3(0, -1, 0),
    })!;
    expect(hit.point.y).toBeCloseTo(hm.sample(3, -5), 3);
    expect(hit.distance).toBeCloseTo(50 - hm.sample(3, -5), 3);
    // 從下面、外框外面：打不到
    expect(
      intersectTerrain(hm, { origin: new THREE.Vector3(0, -50, 0), direction: new THREE.Vector3(0, -1, 0) }),
    ).toBeNull();
    expect(
      intersectTerrain(hm, { origin: new THREE.Vector3(100, 50, 0), direction: new THREE.Vector3(0, -1, 0) }),
    ).toBeNull();
    // 網格的射線檢測（render.pick 用的）：網格移到 (100, 0, 0)、繞 y 轉 90 度
    const mesh = new THREE.Mesh(createTerrainGeometry(hm), new THREE.MeshBasicMaterial());
    mesh.raycast = terrainRaycast(mesh, () => hm);
    mesh.position.set(100, 0, 0);
    mesh.rotation.y = Math.PI / 2;
    mesh.updateMatrixWorld();
    const ray = new THREE.Raycaster(new THREE.Vector3(105, 50, 2), new THREE.Vector3(0, -1, 0));
    const h = ray.intersectObject(mesh)[0];
    const local = mesh.worldToLocal(h.point.clone());
    expect(h.point.y).toBeCloseTo(hm.sample(local.x, local.z), 3);
    expect(local.x).toBeCloseTo(-2, 3); // 世界 (105, 2) → 區域 (-2, 5)
    expect(local.z).toBeCloseTo(5, 3);
    expect(h.face!.normal.y).toBeGreaterThan(0);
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

describe('物理與導航', () => {
  async function setup() {
    await load.rapier();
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
    const physicsPlugin = await PhysicsPlugin.create({ interpolate: false });
    const engine = new Engine({ scheduler: clock.scheduler, fixedDelta: 1 / 60, pauseOnHidden: false });
    engine
      .use(ecs)
      .use(new ScenePlugin())
      .use(new RenderPlugin({ renderer: fakeRenderer, size: { width: 10, height: 10 } }))
      .use(physicsPlugin)
      .use(new TerrainPlugin());
    engine.start();
    const run = (seconds: number) => {
      for (let i = 0; i < Math.round(seconds * 60); i++) clock.frame(1000 / 60);
    };
    return { world: ecs.world, physics: physicsPlugin.physics, run };
  }

  /** 不對稱的起伏（x、z 方向不同），方向錯了一定看得出來 */
  function bumpy(cols: number, rows: number) {
    const data = createTerrainData({ ...FILE, size: [30, 20] }, cols);
    const hm = new Heightmap(cols, rows, 30, 20);
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++)
        hm.data[r * cols + c] = hm.xOf(c) * 0.2 + Math.sin(hm.zOf(r) * 0.4) * 2 + (c % 3) * 0.3;
    data.heights = hm;
    return data;
  }

  test('自動加上高度場碰撞體：射線打到的高度和 heightAt 一樣（實體移動、旋轉）', async () => {
    const { world, physics, run } = await setup();
    const data = bumpy(31, 21);
    const e = world.spawn(Transform.at(5, 1, -3), Terrain.with({ data }));
    world.get(e, Transform)!.rotation.setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.7);
    run(0.1);
    expect(world.get(e, Collider)?.shape).toBe('heightfield');
    for (const [x, z] of [
      [0, 0],
      [8, -5],
      [-4, 6],
      [12.3, 1.7],
      [-2.2, -9.1],
      [3.33, 4.44],
    ]) {
      const expected = terrain.heightAt(world, e, x, z);
      if (Number.isNaN(expected)) continue;
      const hit = physics.raycast({ x, y: 50, z }, { x: 0, y: -1, z: 0 }, 100);
      expect(hit?.entity).toBe(e);
      expect(hit!.point.y).toBeCloseTo(expected, 3);
    }
  });

  test('物理設定有 terrain 這一層時，自動加的碰撞體放在那一層', async () => {
    const { world, physics, run } = await setup();
    physics.settings = parsePhysicsSettings({ format: 'hero-physics', version: 1, layers: ['default', 'terrain'] });
    const e = world.spawn(Transform, Terrain.with({ data: bumpy(11, 11) }));
    run(0.1);
    expect(world.get(e, Collider)?.layer).toBe('terrain');
    const down = { x: 0, y: -1, z: 0 };
    expect(physics.raycast({ x: 0, y: 50, z: 0 }, down, 100, { layers: ['terrain'] })?.entity).toBe(e);
    expect(physics.raycast({ x: 0, y: 50, z: 0 }, down, 100, { layers: ['default'] })).toBeNull();
  });

  test('球落在地形上；改高度後 refresh 碰撞體跟著變；collider: false 時沒有碰撞體', async () => {
    const { world, physics, run } = await setup();
    const data = createTerrainData(FILE, 33);
    data.heights.data.fill(3);
    const ground = world.spawn(Transform, Terrain.with({ data }));
    const ball = world.spawn(Transform.at(2, 10, 2), RigidBody, Collider.with({ shape: 'sphere', radius: 0.5 }));
    run(3);
    expect(world.get(ball, Transform)!.position.y).toBeCloseTo(3.5, 1);
    // 改成 5 公尺高：碰撞體重新建立
    data.heights.data.fill(5);
    world.requireResource(TerrainKey).refresh(ground);
    run(0.05);
    expect(physics.raycast({ x: 0, y: 50, z: 0 }, { x: 0, y: -1, z: 0 }, 100)?.point.y).toBeCloseTo(5, 3);
    // 關掉：拿掉自動加的碰撞體
    world.get(ground, Terrain)!.collider = false;
    run(0.05);
    expect(world.has(ground, Collider)).toBe(false);
    expect(physics.raycast({ x: 0, y: 50, z: 0 }, { x: 0, y: -1, z: 0 }, 100)).toBeNull();
  });

  test('洞：球從洞掉下去、洞外面接得住；heightAt 在洞裡是 NaN；refreshHoles 更新', async () => {
    const { world, physics, run } = await setup();
    const data = createTerrainData(FILE, 33);
    data.heights.data.fill(3);
    data.holes = new ChannelMap(33, 33, FILE.size[0], FILE.size[1]);
    // 中間 14 × 8 公尺挖一個洞（每格 3.125 × 1.5625 公尺）
    for (let y = 0; y < 33; y++)
      for (let x = 0; x < 33; x++)
        if (Math.abs(data.holes.xOf(x)) <= 7 && Math.abs(data.holes.zOf(y)) <= 4)
          data.holes.data[(y * 33 + x) * 4] = 255;
    const ground = world.spawn(Transform, Terrain.with({ data }));
    run(0.1);
    expect(terrain.heightAt(world, ground, 0, 0)).toBeNaN();
    expect(terrain.heightAt(world, ground, 8, 8)).toBeCloseTo(3);
    expect(physics.raycast({ x: 0, y: 50, z: 0 }, { x: 0, y: -1, z: 0 }, 100)).toBeNull();
    expect(physics.raycast({ x: 8, y: 50, z: 8 }, { x: 0, y: -1, z: 0 }, 100)?.point.y).toBeCloseTo(3, 3);
    const ball = world.spawn(Transform.at(0, 10, 0), RigidBody, Collider.with({ shape: 'sphere', radius: 0.4 }));
    run(2);
    expect(world.get(ball, Transform)!.position.y).toBeLessThan(0);
    // 填回去：碰撞體跟著變
    data.holes.data.fill(0);
    world.requireResource(TerrainKey).refreshHoles(ground);
    run(0.05);
    expect(physics.raycast({ x: 0, y: 50, z: 0 }, { x: 0, y: -1, z: 0 }, 100)?.point.y).toBeCloseTo(3, 3);
  });

  test('NavGrid.bakeFromHeights：太陡、太低的格子不能走，路徑點貼著地面', () => {
    const hm = new Heightmap(41, 41, 40, 40);
    // x < 0 平地（高 1），0～5 很陡的斜坡（60°），x > 5 高台；z > 15 是水（高 -1）
    for (let r = 0; r < 41; r++)
      for (let c = 0; c < 41; c++) {
        const x = hm.xOf(c);
        const z = hm.zOf(r);
        hm.data[r * 41 + c] = z > 15 ? -1 : 1 + Math.min(Math.max(x, 0), 5) * Math.tan(Math.PI / 3);
      }
    const grid = new NavGrid({ min: { x: -20, z: -20 }, max: { x: 20, z: 20 }, cellSize: 1 });
    grid.bakeFromHeights((x, z) => hm.sample(x, z), { maxSlope: 35, minHeight: 0 });
    expect(grid.isWalkable({ x: -10, z: 0 })).toBe(true);
    expect(grid.isWalkable({ x: 2.5, z: 0 })).toBe(false);
    expect(grid.isWalkable({ x: 12, z: 0 })).toBe(true);
    expect(grid.isWalkable({ x: -10, z: 18 })).toBe(false);
    // 平地上找路：y 是地面高度
    const path = grid.findPath({ x: -15, y: 0, z: -10 }, { x: -5, y: 0, z: 10 })!;
    expect(path.length).toBeGreaterThan(1);
    for (const p of path) expect(p.y).toBeCloseTo(1, 5);
    // 平地到高台被陡坡隔開（水擋住 z > 15，邊緣不能繞）
    expect(grid.findPath({ x: -10, y: 0, z: 0 }, { x: 12, y: 0, z: 0 })?.at(-1)?.x ?? -99).toBeLessThan(0.5);
    // keepBlocked：保留之前擋住的格子
    grid.setWalkable(5, 5, false);
    grid.bakeFromHeights((x, z) => hm.sample(x, z), { maxSlope: 35, keepBlocked: true });
    expect(grid.walkable[5 * grid.cols + 5]).toBe(0);
  });
});

describe('植被', () => {
  const TREE = parseTerrainFile({
    ...FILE,
    foliage: [{ name: '樹', shape: 'tree', density: 4, scale: [1, 1.5], seed: 3 }],
  }).foliage[0];

  function flat(size = 64, cols = 65) {
    const hm = new Heightmap(cols, cols, size, size);
    const density = new ChannelMap(cols, cols, size, size);
    return { hm, density };
  }
  const positions = (m: Float32Array) => {
    const out: string[] = [];
    for (let i = 0; i < m.length; i += 16) out.push(`${m[i + 12].toFixed(4)},${m[i + 14].toFixed(4)}`);
    return out.sort();
  };

  test('依密度圖散佈：沒畫的地方沒有、畫滿時數量接近密度、同一個種子結果一樣', () => {
    const { hm, density } = flat();
    expect(scatterFoliage(TREE, 0, hm, density).length).toBe(0);
    density.fill(255, 0, 0, 0);
    const all = scatterFoliage(TREE, 0, hm, density);
    // 64×64 公尺、每 100 平方公尺 4 棵 → 大約 164 棵
    expect(all.length / 16).toBeGreaterThan(140);
    expect(all.length / 16).toBeLessThan(190);
    expect(scatterFoliage(TREE, 0, hm, density)).toEqual(all);
    expect(positions(scatterFoliage({ ...TREE, seed: 4 }, 0, hm, density))).not.toEqual(positions(all));
    // 其他通道沒畫：第 1 種植被沒有
    expect(scatterFoliage(TREE, 1, hm, density).length).toBe(0);
    // 大小在範圍裡、底部貼著地面
    for (let i = 0; i < all.length; i += 16) {
      const s = new THREE.Vector3(all[i], all[i + 1], all[i + 2]).length();
      expect(s).toBeGreaterThanOrEqual(1 - 1e-5);
      expect(s).toBeLessThanOrEqual(1.5 + 1e-5);
      expect(all[i + 13]).toBeCloseTo(0, 5);
    }
  });

  test('分區塊散佈和整塊一樣；坡度、高度範圍', () => {
    const { hm, density } = flat();
    density.fill(255, 0, 0, 0);
    const all = scatterFoliage(TREE, 0, hm, density);
    const parts: string[] = [];
    for (const [x0, z0] of [
      [-32, -32],
      [0, -32],
      [-32, 0],
      [0, 0],
    ])
      parts.push(
        ...positions(
          scatterFoliage(TREE, 0, hm, density, {
            x0,
            z0,
            x1: x0 + 32 + (x0 === 0 ? 1e-6 : 0),
            z1: z0 + 32 + (z0 === 0 ? 1e-6 : 0),
          }),
        ),
      );
    expect(parts.sort()).toEqual(positions(all));
    // 右半邊是 60° 的斜坡：最大坡度 35° 時不長
    for (let r = 0; r < hm.rows; r++)
      for (let c = 0; c < hm.cols; c++) hm.data[r * hm.cols + c] = Math.max(0, hm.xOf(c)) * Math.tan(Math.PI / 3);
    const m = scatterFoliage({ ...TREE, maxSlope: 35 }, 0, hm, density);
    for (let i = 0; i < m.length; i += 16) expect(m[i + 12]).toBeLessThan(1);
    // 高度範圍：只長在 10～1000 公尺（只有斜坡上）→ 和最大坡度 35° 一起就沒有了
    expect(scatterFoliage({ ...TREE, maxSlope: 90, height: [10, 1000] }, 0, hm, density).length).toBeGreaterThan(0);
    expect(scatterFoliage({ ...TREE, maxSlope: 35, height: [10, 1000] }, 0, hm, density).length).toBe(0);
  });

  test('Terrain 元件：建立植被、畫密度後 refreshFoliage、改高度後植被跟著；有物理時樹有碰撞體', async () => {
    await load.rapier();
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
    const engine = new Engine({ scheduler: clock.scheduler, fixedDelta: 1 / 60, pauseOnHidden: false });
    engine
      .use(ecs)
      .use(new ScenePlugin())
      .use(new RenderPlugin({ renderer: fakeRenderer, size: { width: 10, height: 10 } }))
      .use(await PhysicsPlugin.create({ interpolate: false }))
      .use(new TerrainPlugin());
    engine.start();
    const world = ecs.world;
    const file = parseTerrainFile({
      ...FILE,
      size: [64, 64],
      foliage: [
        { name: '樹', shape: 'tree', density: 2, seed: 1, collider: true },
        { name: '草', shape: 'grass', density: 50, seed: 2, distance: 40 },
      ],
    });
    const data = createTerrainData(file, 65);
    data.foliage = new ChannelMap(65, 65, 64, 64);
    const e = world.spawn(Transform, Terrain.with({ data }));
    clock.frame(16);
    const controller = world.requireResource(TerrainKey);
    expect(controller.foliageCounts(e)).toEqual([0, 0]);
    // 左半邊畫樹，整塊畫草
    for (let y = 0; y < 65; y++)
      for (let x = 0; x < 65; x++) {
        const o = (y * 65 + x) * 4;
        data.foliage.data[o] = x < 32 ? 255 : 0;
        data.foliage.data[o + 1] = 255;
      }
    controller.refreshFoliage(e);
    clock.frame(16);
    const [trees, grass] = controller.foliageCounts(e);
    expect(trees).toBeGreaterThan(30);
    expect(trees).toBeLessThan(60);
    expect(grass).toBeGreaterThan(1500);
    const group = controller.viewOf(e)!.foliage;
    // 64 公尺分成 2×2 塊，每塊有樹（只有左邊兩塊）和草
    expect(group.children.length).toBe(2 + 4);
    // 樹有碰撞體
    const physics = world.requireResource(PhysicsKey);
    expect(physics.overlapSphere({ x: 0, y: 0, z: 0 }, 1000).length).toBeGreaterThanOrEqual(trees);
    // 擦掉右下角一小塊的草：只重建那裡
    const before = grass;
    const rect = paintChannel(data.foliage, 1, { x: 20, z: 20, radius: 6, strength: -1000, falloff: 0 }, 1, false);
    controller.refreshFoliage(e, rect);
    expect(controller.foliageCounts(e)[1]).toBeLessThan(before);
    expect(controller.foliageCounts(e)[1]).toBeGreaterThan(before - 400);
    // 擦掉左下角的樹（只改一塊）：碰撞體等植被停下來才更新，而且只重建那一塊
    const countTrees = () => {
      physics.flush();
      return physics.overlapSphere({ x: 0, y: 0, z: 0 }, 1000).length;
    };
    const allBefore = countTrees();
    const r2 = paintChannel(data.foliage, 0, { x: -16, z: 16, radius: 8, strength: -1000, falloff: 0 }, 1, false);
    controller.refreshFoliage(e, r2);
    expect(countTrees()).toBe(allBefore);
    controller.flushColliders(e);
    const after = countTrees();
    expect(after).toBeLessThan(allBefore);
    expect(after).toBe(allBefore - (trees - controller.foliageCounts(e)[0]));
    // 改高度：植被的 y 跟著
    data.heights.data.fill(5);
    controller.refresh(e);
    const im = group.children.find((c) => (c as THREE.InstancedMesh).count > 0) as THREE.InstancedMesh;
    const m = new THREE.Matrix4();
    im.getMatrixAt(0, m);
    expect(m.elements[13]).toBeCloseTo(5, 5);
    // 移除地形：植被的碰撞體也拿掉
    world.destroy(e);
    clock.frame(16);
    physics.flush();
    expect(physics.overlapSphere({ x: 0, y: 0, z: 0 }, 1000).length).toBe(0);
  });
});

describe('貼著地形、場景編輯器', () => {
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

  test('StickToTerrain：每幀貼著腳下的地形（兩塊地形取高的）；地形外面不動；關掉時不動', () => {
    const { world, frame } = setup();
    const low = createTerrainData(FILE, 21);
    low.heights.data.fill(2);
    const high = createTerrainData({ ...FILE, size: [10, 10] }, 11);
    high.heights.data.fill(5);
    world.spawn(Transform, Terrain.with({ data: low }));
    world.spawn(Transform.at(20, 0, 0), Terrain.with({ data: high }));
    const a = world.spawn(Transform.at(0, 50, 0), StickToTerrain.with({ offset: 0.6 }));
    const b = world.spawn(Transform.at(20, 50, 0), StickToTerrain);
    const c = world.spawn(Transform.at(500, 50, 0), StickToTerrain);
    // 第一幀：新實體的世界矩陣在這一幀的最後才算好
    frame();
    frame();
    expect(world.get(a, Transform)!.position.y).toBeCloseTo(2.6, 5);
    expect(world.get(b, Transform)!.position.y).toBeCloseTo(5, 5);
    expect(world.get(c, Transform)!.position.y).toBe(50);
    expect(terrain.groundAt(world, 500, 0)).toBeNaN();
    world.get(a, StickToTerrain)!.enabled = false;
    world.get(a, Transform)!.position.y = 9;
    frame();
    expect(world.get(a, Transform)!.position.y).toBe(9);
  });

  test('元件被整個換成預設值再套用欄位（場景編輯器改欄位）：地形資料保留，不重新載入', () => {
    const { world, frame } = setup();
    const data = createTerrainData(FILE, 21);
    data.heights.data.fill(3);
    const e = world.spawn(Transform, Terrain.with({ data }));
    frame();
    const mesh = world.get(e, SceneObject)!.object;
    // 場景編輯器的同步：Object.assign(existing, create(), 檔案裡的欄位)
    Object.assign(world.get(e, Terrain)!, Terrain.create(), { castShadow: true });
    frame();
    const t = world.get(e, Terrain)!;
    expect(t.status).toBe('ready');
    expect(t.data).toBe(data);
    expect(world.get(e, SceneObject)!.object).toBe(mesh);
    expect((mesh as THREE.Mesh).castShadow).toBe(true);
    expect(terrain.heightAt(world, e, 0, 0)).toBeCloseTo(3, 5);
  });
});

describe('r16 高度圖', () => {
  test('decodeR16：little-endian、正方形，給 heightmapFromPng 換成高度；大小不對時說明原因', async () => {
    const { decodeR16, parseTerrainFile } = await import('../src/terrain');
    const { heightmapFromPng } = await import('../src/terrain/terrainData');
    const bytes = new Uint8Array(3 * 3 * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < 9; i++) view.setUint16(i * 2, (i * 65535) / 8, true);
    const img = decodeR16(bytes);
    expect(img).toMatchObject({ width: 3, height: 3, channels: 1, depth: 16 });
    const hm = heightmapFromPng(
      img,
      parseTerrainFile({ format: 'hero-terrain', version: 1, size: [10, 10], height: [0, 8] }),
    );
    // 寫入時 65535 × i / 8 取整數，讀回來誤差在 1/65535 × 8 公尺以內
    for (let i = 0; i < 9; i++) expect(hm.data[i]).toBeCloseTo(i, 3);
    expect(decodeR16(new Uint8Array(4 * 2 * 2), 4)).toMatchObject({ width: 4, height: 2 });
    expect(() => decodeR16(new Uint8Array(10))).toThrow('不是正方形');
    expect(() => decodeR16(new Uint8Array(12), 4)).toThrow('對不上');
  });
});

describe('水面', () => {
  test('檔案：讀寫來回不變、預設值、錯誤說明；沒有水時不寫', () => {
    const f = parseTerrainFile({ ...FILE, water: { level: 2 } });
    expect(f.water).toEqual({ level: 2, color: '#3fa7b8', deepColor: '#0d3550', depth: 6, opacity: 0.85, waves: 0.5 });
    expect(parseTerrainFile(stringifyTerrainFile(f)).water).toEqual(f.water);
    expect(stringifyTerrainFile(parseTerrainFile(FILE))).not.toContain('water');
    expect(() => parseTerrainFile({ ...FILE, water: { level: 1, opacity: 2 } })).toThrow(/opacity/);
    expect(() => parseTerrainFile({ ...FILE, water: { level: 1, color: 'blue' } })).toThrow(/color/);
  });

  test('Terrain 元件：有 water 時建立水面（水位、點選穿過水面）；即時改水位', async () => {
    const { createWaterMesh, updateWaterMesh, createHeightTexture } = await import('../src/terrain/mesh');
    const hm = new Heightmap(9, 9, 8, 8);
    const water = createWaterMesh(
      { ...parseTerrainFile({ ...FILE, water: { level: 1.5 } }).water! },
      {
        texture: createHeightTexture(hm),
        heightmap: hm,
      },
    );
    expect(water.position.y).toBe(1.5);
    const ray = new THREE.Raycaster(new THREE.Vector3(0, 10, 0), new THREE.Vector3(0, -1, 0));
    expect(ray.intersectObject(water)).toHaveLength(0);
    updateWaterMesh(water, { level: 3, color: '#000000', deepColor: '#ffffff', depth: 1, opacity: 1, waves: 0 });
    expect(water.position.y).toBe(3);
  });
});

describe('超過 4 層貼圖', () => {
  test('paintLayer：8 層加起來維持 255；畫第 6 層時其他層一起減少', () => {
    const a = new ChannelMap(9, 9, 8, 8);
    const b = new ChannelMap(9, 9, 8, 8);
    a.fill(255, 0, 0, 0);
    const rect = paintLayer(a, b, 5, { x: 0, z: 0, radius: 2, strength: 1, falloff: 0 }, 0.5);
    expect(rect).not.toBeNull();
    const i = (4 * 9 + 4) * 4; // 中心
    expect(b.data[i + 1]).toBeGreaterThan(100);
    for (let p = 0; p < a.data.length; p += 4) {
      const sum =
        a.data[p] +
        a.data[p + 1] +
        a.data[p + 2] +
        a.data[p + 3] +
        b.data[p] +
        b.data[p + 1] +
        b.data[p + 2] +
        b.data[p + 3];
      expect(sum).toBe(255);
    }
    // 沒有 splat2：和 paintChannel 一樣；第 5 層起沒有地方畫
    expect(paintLayer(a, null, 1, { x: 0, z: 0, radius: 1, strength: 1, falloff: 0 }, 0.1)).not.toBeNull();
    expect(paintLayer(a, null, 5, { x: 0, z: 0, radius: 1, strength: 1, falloff: 0 }, 0.1)).toBeNull();
  });

  test('自動上色 8 層；存成 splat2.png 再載入', async () => {
    const file = parseTerrainFile({
      ...FILE,
      layers: Array.from({ length: 6 }, (_, k) => ({ name: `L${k}`, color: '#808080', tile: 5 })),
      autoPaint: [{ layer: 5, height: [-100, 100] }],
    });
    expect(file.layers).toHaveLength(6);
    const data = createTerrainData(file, 17);
    data.splat2 = new ChannelMap(17, 17, file.size[0], file.size[1]);
    autoPaint(data.heights, data.splat, file.autoPaint, data.splat2);
    expect(data.splat2.data[1]).toBe(255); // 第 6 層 = splat2 的第 2 個通道
    expect(data.splat.data[0]).toBe(0);
    const files: Record<string, Uint8Array | string> = {
      'terrain/a.terrain.json': stringifyTerrainFile(file),
      'terrain/a.height.png': await heightmapToPng(data.heights, file.height),
      'terrain/a.splat.png': await channelMapToPng(data.splat),
      'terrain/a.splat2.png': await channelMapToPng(data.splat2),
    };
    const fetchFn = async (u: string) =>
      files[u] !== undefined ? new Response(files[u] as BodyInit) : new Response('', { status: 404 });
    const loaded = await loadTerrain('terrain/a.terrain.json', fetchFn);
    expect(loaded.splat2!.data).toEqual(data.splat2.data);
    expect(() => parseTerrainFile({ ...FILE, layers: Array.from({ length: 9 }, () => ({})) })).toThrow(/8 層/);
  });
});

describe('大地形的 LOD', () => {
  test('每邊超過 256 格時切成 64 格的區塊，遠的用比較粗的網格；裙邊；小地形是一整塊', async () => {
    const { createTerrainObject, terrainMeshes, TERRAIN_CHUNK } = await import('../src/terrain/mesh');
    const mat = new THREE.MeshBasicMaterial();
    const small = createTerrainObject(new Heightmap(129, 129, 128, 128), mat);
    expect(terrainMeshes(small)).toEqual([small]);
    const hm = new Heightmap(513, 513, 512, 512);
    const root = createTerrainObject(hm, mat);
    const lods = root.children.filter((c): c is THREE.LOD => c instanceof THREE.LOD);
    expect(lods).toHaveLength((512 / TERRAIN_CHUNK) ** 2);
    expect(lods[0].levels).toHaveLength(4);
    const verts = lods[0].levels.map((l) => (l.object as THREE.Mesh).geometry.getAttribute('position').count);
    expect(verts[1]).toBeLessThan(verts[0] / 3);
    expect(verts[3]).toBeLessThan(verts[1] / 10);
    // 裙邊：四邊有往下垂的頂點
    const skirt = (lods[0].levels[0].object as THREE.Mesh).geometry.getAttribute('skirt');
    let n = 0;
    for (let i = 0; i < skirt.count; i++) n += skirt.getX(i);
    expect(n).toBe(65 * 4);
    // 遠的區塊用粗的
    const cam = new THREE.PerspectiveCamera();
    cam.position.set(-256, 10, -256);
    cam.updateMatrixWorld();
    root.updateMatrixWorld(true);
    for (const l of lods) l.update(cam);
    const near = lods[0];
    const far = lods[lods.length - 1];
    expect(near.getCurrentLevel()).toBe(0);
    expect(far.getCurrentLevel()).toBe(3);
    // 區塊的外框只有自己那一塊
    const box = (near.levels[0].object as THREE.Mesh).geometry.boundingBox!;
    expect(box.max.x - box.min.x).toBeCloseTo(64, 5);
  });
});

describe('植被的顯示距離', () => {
  test('有顯示距離的內建形狀：GPU 上逐個像素淡出（maskNode）；沒有時一直畫', async () => {
    const { foliageShapeMaterial } = await import('../src/terrain/foliage');
    expect((foliageShapeMaterial('grass', 60) as unknown as { maskNode: unknown }).maskNode).not.toBeNull();
    expect((foliageShapeMaterial('tree') as unknown as { maskNode: unknown }).maskNode).toBeNull();
  });
});
