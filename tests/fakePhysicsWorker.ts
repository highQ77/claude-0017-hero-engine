/**
 * 假的物理 Worker：在同一個執行緒裡執行真的 physics.worker.ts，訊息非同步送達（和真的 Worker 一樣）。
 * 以及兩種模式共用的測試環境（setupPhysics）。
 */
import { vi } from 'vitest';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { Collider, type PhysicsOptions, PhysicsPlugin, RigidBody } from '../src/physics';
import { ScenePlugin, Transform } from '../src/scene';
import { fakeScheduler } from './helpers';

/** 目前的假 Worker、要不要讓下一次 steps 失敗 */
export const fake = { workers: [] as FakeWorker[], failNext: false };
type Listener = (e: { data: unknown; preventDefault(): void; message?: string }) => void;
let loads = 0;

export class FakeWorker {
  private readonly toMain = new Map<string, Listener[]>();
  private readonly toWorker: Listener[] = [];
  private readonly loaded: Promise<unknown>;
  terminated = false;
  posted: string[] = [];

  constructor() {
    fake.workers.push(this);
    const scope = {
      postMessage: (data: unknown) =>
        setTimeout(() => {
          if (!this.terminated) for (const fn of this.toMain.get('message') ?? []) fn({ data, preventDefault() {} });
        }),
      addEventListener: (_type: string, fn: Listener) => this.toWorker.push(fn),
      close: () => {
        this.terminated = true;
      },
    };
    vi.stubGlobal('self', scope);
    this.loaded = import(/* @vite-ignore */ `../src/physics/physics.worker.ts?w=${++loads}`);
  }

  addEventListener(type: string, fn: Listener): void {
    this.toMain.set(type, [...(this.toMain.get(type) ?? []), fn]);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.toMain.set(
      type,
      (this.toMain.get(type) ?? []).filter((f) => f !== fn),
    );
  }

  postMessage(data: { type: string }): void {
    this.posted.push(data.type);
    if (this.terminated) return;
    if (data.type === 'steps' && fake.failNext) {
      fake.failNext = false;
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

/** 讓 Worker 的訊息有機會送達 */
const tick = () => new Promise((r) => setTimeout(r, 0));

export async function setupPhysics(worker: boolean, options: PhysicsOptions = {}) {
  const clock = fakeScheduler();
  const ecs = new EcsPlugin();
  const scene = new ScenePlugin();
  const plugin = await PhysicsPlugin.create({ interpolate: false, worker, ...options });
  const engine = new Engine({
    scheduler: clock.scheduler,
    fixedDelta: 1 / 60,
    maxDelta: 0.25,
    maxFixedSteps: 20,
    pauseOnHidden: false,
  });
  engine.use(ecs).use(scene).use(plugin);
  engine.start();
  const world = ecs.world;
  /** 推進 n 秒（每幀 1/60 秒；每幀之間讓 Worker 回結果） */
  const run = async (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * 60); i++) {
      clock.frame(1000 / 60);
      // 假的 Worker 送一次訊息要好幾個 macrotask：等夠久，模擬「Worker 一幀內算完」
      if (worker) for (let k = 0; k < 6; k++) await tick();
    }
  };
  const spawnAt = (x: number, y: number, z: number, ...rest: Parameters<typeof world.spawn>) => {
    const e = world.spawn(...rest);
    world.add(e, Transform).position.set(x, y, z);
    return e;
  };
  const floor = () =>
    spawnAt(0, -0.5, 0, RigidBody.with({ type: 'fixed' }), Collider.with({ halfExtents: { x: 20, y: 0.5, z: 20 } }));
  return { engine, scene, world, physics: plugin.physics, plugin, run, spawnAt, floor };
}
