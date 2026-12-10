/**
 * 找路在 Web Worker 裡算（NavGrid.findPathAsync、new AIPlugin({ pathWorker: true })）：
 * - 結果和 findPath 一樣；格子改了（version）才重新送一份過去
 * - PathFollower：路徑晚一兩幀回來，照樣繞過牆走到目的地
 * - 沒有 Worker、Worker 出錯：在主執行緒上算
 *
 * 假的 Worker 在同一個執行緒裡執行真的 nav.worker.ts，訊息非同步送達。
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { ScenePlugin, Transform } from '../src/scene';
import { AIPlugin, NavGrid, PathFollower, SteeringAgent } from '../src/ai';
import { fakeScheduler } from './helpers';

type Listener = (e: { data: unknown; preventDefault(): void; message?: string }) => void;
let loads = 0;
let posted: string[] = [];

class FakeWorker {
  private readonly toMain = new Map<string, Listener[]>();
  private readonly toWorker: Listener[] = [];
  private readonly loaded: Promise<unknown>;

  constructor() {
    const scope = {
      postMessage: (data: unknown) =>
        setTimeout(() => {
          for (const fn of this.toMain.get('message') ?? []) fn({ data, preventDefault() {} });
        }),
      addEventListener: (_type: string, fn: Listener) => this.toWorker.push(fn),
    };
    vi.stubGlobal('self', scope);
    this.loaded = import(/* @vite-ignore */ `../src/ai/nav.worker.ts?w=${++loads}`);
  }

  addEventListener(type: string, fn: Listener): void {
    this.toMain.set(type, [...(this.toMain.get(type) ?? []), fn]);
  }

  postMessage(data: { type: string }): void {
    posted.push(data.type);
    void this.loaded.then(() => setTimeout(() => this.toWorker.forEach((fn) => fn({ data, preventDefault() {} }))));
  }

  terminate(): void {}
}

function wallGrid() {
  const grid = new NavGrid({ min: { x: 0, z: 0 }, max: { x: 10, z: 10 }, cellSize: 0.5 });
  grid.setArea(4.5, 0, 5.5, 7.5, false);
  return grid;
}

describe('找路在 Worker 裡算', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    posted = [];
  });

  test('findPathAsync：和 findPath 一樣；格子改了才重新送', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const grid = wallGrid();
    const from = { x: 1.5, y: 0, z: 1.5 };
    const to = { x: 8.5, y: 0, z: 1.5 };
    const sync = grid.findPath(from, to)!;
    const async1 = (await grid.findPathAsync(from, to))!;
    expect(async1.map((p) => p.toArray())).toEqual(sync.map((p) => p.toArray()));
    await grid.findPathAsync(from, { x: 8.5, y: 0, z: 3 });
    expect(posted.filter((t) => t === 'grid')).toHaveLength(1); // 格子沒變：只送一次
    // 擋住整條牆：找不到路
    grid.setArea(4.5, 0, 5.5, 10, false);
    expect(await grid.findPathAsync(from, to)).toBeNull();
    expect(posted.filter((t) => t === 'grid')).toHaveLength(2);
    // 直接改陣列：呼叫 changed() 之後才用新的格子
    grid.walkable.fill(1);
    grid.changed();
    expect(await grid.findPathAsync(from, to)).not.toBeNull();
  });

  test('沒有 Worker：在主執行緒上算', async () => {
    const grid = wallGrid();
    const p = await grid.findPathAsync({ x: 1.5, y: 0, z: 1.5 }, { x: 8.5, y: 0, z: 1.5 });
    expect(p!.length).toBeGreaterThan(2);
    expect(posted).toHaveLength(0);
  });

  test('AIPlugin({ pathWorker: true })：PathFollower 繞過牆走到目的地', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const clock = fakeScheduler();
    const ecs = new EcsPlugin();
    const ai = new AIPlugin({ pathWorker: true });
    const engine = new Engine({ scheduler: clock.scheduler, fixedDelta: 1 / 30, maxDelta: 0.1, pauseOnHidden: false });
    engine.use(ecs).use(new ScenePlugin()).use(ai);
    engine.start();
    const world = ecs.world;
    const grid = wallGrid();
    const wallOnly = wallGrid();
    grid.inflate(1);
    ai.navGrid = grid;
    const e = world.spawn(
      SteeringAgent.with({ maxSpeed: 4, separation: 0 }),
      PathFollower.with({ destination: { x: 8.5, y: 0, z: 1.5 } }),
    );
    world.add(e, Transform).position.set(1.5, 0, 1.5);
    let maxZ = 0;
    for (let i = 0; i < 180; i++) {
      clock.frame(1000 / 30);
      for (let k = 0; k < 4; k++) await new Promise((r) => setTimeout(r, 0));
      const p = world.get(e, Transform)!.position;
      maxZ = Math.max(maxZ, p.z);
      expect(wallOnly.isWalkable(p)).toBe(true);
    }
    expect(maxZ).toBeGreaterThan(8);
    expect(world.get(e, Transform)!.position.distanceTo({ x: 8.5, y: 0, z: 1.5 } as never)).toBeLessThan(0.5);
    expect(posted).toContain('path');
  });
});
