/**
 * 地形的 Web Worker（terrain.worker.ts）：
 * - loadTerrain：解碼 PNG、換成高度圖、算網格頂點在 Worker 裡做，結果和主執行緒一樣；網格直接用算好的頂點
 * - 植被整個重建在 Worker 裡算，數量和主執行緒一樣；等的時候又畫了植被，用新的資料重算
 * - Worker 出錯：改在主執行緒上
 *
 * 假的 Worker 在同一個執行緒裡執行真的 terrain.worker.ts，訊息非同步送達（和真的 Worker 一樣）。
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { ScenePlugin, Transform } from '../src/scene';
import { RenderPlugin } from '../src/render';
import {
  ChannelMap,
  Terrain,
  TerrainKey,
  TerrainPlugin,
  channelMapToPng,
  createTerrainData,
  fillNoise,
  heightmapToPng,
  loadTerrain,
  paintChannel,
  parseTerrainFile,
  stringifyTerrainFile,
} from '../src/terrain';
import { createTerrainGeometry } from '../src/terrain/mesh';
import { terrainMeshArrays } from '../src/terrain/meshArrays';
import { fakeScheduler } from './helpers';

type Listener = (e: { data: unknown; preventDefault(): void; message?: string }) => void;
let created = 0;
let loads = 0;
let failAll = false;

/** 假的 Worker：載入一份新的 terrain.worker.ts，self 換成這個 Worker 的範圍；訊息下一個 macrotask 才送達 */
class FakeWorker {
  private readonly toMain = new Map<string, Listener[]>();
  private readonly toWorker: Listener[] = [];
  private readonly loaded: Promise<unknown>;
  terminated = false;

  constructor() {
    created++;
    const scope = {
      postMessage: (data: unknown) =>
        setTimeout(() => {
          if (!this.terminated) for (const fn of this.toMain.get('message') ?? []) fn({ data, preventDefault() {} });
        }),
      addEventListener: (_type: string, fn: Listener) => this.toWorker.push(fn),
    };
    vi.stubGlobal('self', scope);
    this.loaded = import(/* @vite-ignore */ `../src/terrain/terrain.worker.ts?w=${++loads}`);
  }

  addEventListener(type: string, fn: Listener): void {
    this.toMain.set(type, [...(this.toMain.get(type) ?? []), fn]);
  }

  postMessage(data: unknown): void {
    if (failAll) {
      setTimeout(() => {
        for (const fn of this.toMain.get('error') ?? []) fn({ data: null, message: '假的錯誤', preventDefault() {} });
      });
      return;
    }
    void this.loaded.then(() => setTimeout(() => this.toWorker.forEach((fn) => fn({ data, preventDefault() {} }))));
  }

  terminate(): void {
    this.terminated = true;
  }
}

const FILE = parseTerrainFile({
  format: 'hero-terrain',
  version: 1,
  size: [64, 64],
  height: [-10, 30],
  layers: [
    { name: '草', color: '#6f8f3a', tile: 20 },
    { name: '岩石', color: '#7d776c', tile: 12 },
  ],
  foliage: [
    { name: '樹', shape: 'tree', density: 2, seed: 1 },
    { name: '草', shape: 'grass', density: 50, seed: 2 },
  ],
});

async function files() {
  const data = createTerrainData(FILE, 65);
  fillNoise(data.heights, { height: 20, scale: 20, seed: 5 });
  data.splat.data[5] = 255;
  data.foliage = new ChannelMap(65, 65, 64, 64);
  data.foliage.fill(255, 255, 0, 0);
  const map: Record<string, Uint8Array | string> = {
    'terrain/a.terrain.json': stringifyTerrainFile(FILE),
    'terrain/a.height.png': await heightmapToPng(data.heights, FILE.height),
    'terrain/a.splat.png': await channelMapToPng(data.splat),
    'terrain/a.foliage.png': await channelMapToPng(data.foliage),
  };
  return async (u: string) =>
    map[u] !== undefined ? new Response(map[u] as BodyInit) : new Response('', { status: 404 });
}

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
  const engine = new Engine({ scheduler: clock.scheduler, fixedDelta: 1 / 60, pauseOnHidden: false });
  engine
    .use(ecs)
    .use(new ScenePlugin())
    .use(new RenderPlugin({ renderer: fakeRenderer, size: { width: 10, height: 10 } }))
    .use(new TerrainPlugin());
  engine.start();
  return { world: ecs.world, clock, controller: ecs.world.requireResource(TerrainKey) };
}

/** 主執行緒算的植被數量（對照用） */
async function expectedCounts(): Promise<number[]> {
  const fetchFn = await files();
  const data = await loadTerrain('terrain/a.terrain.json', fetchFn, { worker: false });
  const { world, clock, controller } = setup();
  const e = world.spawn(Transform, Terrain.with({ data }));
  clock.frame(16);
  return controller.foliageCounts(e);
}

describe('地形的 Worker', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('loadTerrain：在 Worker 裡解碼，結果和主執行緒一樣；網格用 Worker 算好的頂點', async () => {
    const fetchFn = await files();
    const main = await loadTerrain('terrain/a.terrain.json', fetchFn, { worker: false });
    vi.stubGlobal('Worker', FakeWorker);
    const before = created;
    const loaded = await loadTerrain('terrain/a.terrain.json', fetchFn);
    expect(created).toBe(before + 1);
    expect(loaded.heights.data).toEqual(main.heights.data);
    expect(loaded.splat.data).toEqual(main.splat.data);
    expect(loaded.foliage!.data).toEqual(main.foliage!.data);
    const g = createTerrainGeometry(loaded.heights);
    const arrays = terrainMeshArrays(main.heights);
    // 網格是平的（高度在貼圖裡）：x、z、UV、索引和主執行緒算的一樣
    const pos = g.getAttribute('position').array as Float32Array;
    for (let i = 0; i < pos.length; i += 3) {
      expect(pos[i]).toBe(arrays.position[i]);
      expect(pos[i + 1]).toBe(0);
      expect(pos[i + 2]).toBe(arrays.position[i + 2]);
    }
    expect(g.getAttribute('uv').array).toEqual(arrays.uv);
    expect(g.index!.array).toEqual(arrays.index);
  });

  test('植被整個重建在 Worker 裡算：數量和主執行緒一樣', async () => {
    const expected = await expectedCounts();
    expect(expected[0]).toBeGreaterThan(20);
    vi.stubGlobal('Worker', FakeWorker);
    const fetchFn = await files();
    const data = await loadTerrain('terrain/a.terrain.json', fetchFn);
    const { world, clock, controller } = setup();
    const e = world.spawn(Transform, Terrain.with({ data }));
    clock.frame(16);
    expect(controller.foliageCounts(e)).toEqual([0, 0]); // 還在 Worker 裡算
    await vi.waitFor(() => {
      clock.frame(16);
      expect(controller.foliageCounts(e)).toEqual(expected);
    });
    expect(controller.viewOf(e)!.foliage.children.length).toBe(2 * 4);
  });

  test('等的時候又畫了植被：用新的資料重算', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const fetchFn = await files();
    const data = await loadTerrain('terrain/a.terrain.json', fetchFn);
    const { world, clock, controller } = setup();
    const e = world.spawn(Transform, Terrain.with({ data }));
    clock.frame(16);
    // 結果回來之前擦掉一塊草（改一小塊：在這裡馬上算）
    const rect = paintChannel(data.foliage!, 1, { x: 10, z: 10, radius: 8, strength: -1000, falloff: 0 }, 1, false);
    controller.refreshFoliage(e, rect);
    await vi.waitFor(() => {
      clock.frame(16);
      // 擦掉那塊之外的草都長出來了（Worker 的結果套用了）
      expect(controller.foliageCounts(e)[1]).toBeGreaterThan(1000);
    });
    // 和主執行緒用同樣的資料算的一樣
    const copy = { ...data, heights: data.heights.clone(), splat: data.splat.clone(), foliage: data.foliage!.clone() };
    vi.stubGlobal('Worker', undefined);
    const sync = setup();
    const e2 = sync.world.spawn(Transform, Terrain.with({ data: copy }));
    sync.clock.frame(16);
    expect(controller.foliageCounts(e)).toEqual(sync.controller.foliageCounts(e2));
  });

  test('Worker 出錯：改在主執行緒上（之後都不用 Worker）', async () => {
    const expected = await expectedCounts();
    vi.stubGlobal('Worker', FakeWorker);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    failAll = true;
    const fetchFn = await files();
    const data = await loadTerrain('terrain/a.terrain.json', fetchFn);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('Worker'))).toBe(true);
    const { world, clock, controller } = setup();
    const e = world.spawn(Transform, Terrain.with({ data }));
    clock.frame(16);
    expect(controller.foliageCounts(e)).toEqual(expected);
    failAll = false;
    warn.mockRestore();
  });
});
