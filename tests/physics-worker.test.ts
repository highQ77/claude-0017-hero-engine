/**
 * 物理在 Web Worker 裡模擬（PhysicsPlugin.create({ worker: true })）：
 * - 落下、停在地板上、碰撞事件，結果和主執行緒上模擬的差不多（晚一幀）
 * - 射線、範圍查詢、讀速度照常同步（主執行緒上的查詢用世界跟著 Worker 的結果）
 * - 施力、速度、瞬移、運動學剛體、移除都送到 Worker
 * - Worker 出錯：改在主執行緒上繼續模擬
 *
 * 假的 Worker 在同一個執行緒裡執行真的 physics.worker.ts，訊息非同步送達（和真的 Worker 一樣）。
 */
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { ScenePlugin, Transform } from '../src/scene';
import { Collider, PhysicsPlugin, RigidBody, load, type CollisionEvent } from '../src/physics';
import { fakeScheduler } from './helpers';

beforeAll(async () => {
  await load.rapier();
});

type Listener = (e: { data: unknown; preventDefault(): void; message?: string }) => void;
let loads = 0;
let failNext = false;
let workers: FakeWorker[] = [];

class FakeWorker {
  private readonly toMain = new Map<string, Listener[]>();
  private readonly toWorker: Listener[] = [];
  private readonly loaded: Promise<unknown>;
  terminated = false;
  posted: string[] = [];

  constructor() {
    workers.push(this);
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
    if (data.type === 'steps' && failNext) {
      failNext = false;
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

async function setup(worker: boolean) {
  const clock = fakeScheduler();
  const ecs = new EcsPlugin();
  const plugin = await PhysicsPlugin.create({ interpolate: false, worker });
  const engine = new Engine({
    scheduler: clock.scheduler,
    fixedDelta: 1 / 60,
    maxDelta: 0.25,
    maxFixedSteps: 20,
    pauseOnHidden: false,
  });
  engine.use(ecs).use(new ScenePlugin()).use(plugin);
  engine.start();
  const world = ecs.world;
  /** 推進 n 秒（每幀 1/60 秒；每幀之間讓 Worker 回結果） */
  const run = async (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * 60); i++) {
      clock.frame(1000 / 60);
      // 假的 Worker 送一次訊息要好幾個 macrotask：等夠久，模擬「Worker 一幀內算完」
      for (let k = 0; k < 6; k++) await tick();
    }
  };
  const spawnAt = (x: number, y: number, z: number, ...rest: Parameters<typeof world.spawn>) => {
    const e = world.spawn(...rest);
    world.add(e, Transform).position.set(x, y, z);
    return e;
  };
  const floor = () =>
    spawnAt(0, -0.5, 0, RigidBody.with({ type: 'fixed' }), Collider.with({ halfExtents: { x: 20, y: 0.5, z: 20 } }));
  return { world, physics: plugin.physics, plugin, run, spawnAt, floor };
}

describe('物理在 Worker 裡模擬', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    workers = [];
    failNext = false;
  });

  test('落下停在地板上；碰撞事件；結果和主執行緒上模擬的一樣（晚一幀內）', async () => {
    const main = await setup(false);
    main.floor();
    const b0 = main.spawnAt(0, 5, 0, RigidBody.with({}), Collider.with({ shape: 'sphere', radius: 0.5 }));
    vi.stubGlobal('Worker', FakeWorker);
    const w = await setup(true);
    expect(w.physics.inWorker).toBe(true);
    expect(workers).toHaveLength(1);
    w.floor();
    const b1 = w.spawnAt(0, 5, 0, RigidBody.with({}), Collider.with({ shape: 'sphere', radius: 0.5 }));
    const events: CollisionEvent[] = [];
    w.physics.onCollision((e) => events.push(e));
    await main.run(0.5);
    await w.run(0.5);
    const y0 = main.world.get(b0, Transform)!.position.y;
    const y1 = w.world.get(b1, Transform)!.position.y;
    expect(y1).toBeLessThan(5);
    // 晚一幀左右（0.5 秒時速度約 5 公尺／秒，一幀約 0.08 公尺）
    expect(Math.abs(y1 - y0)).toBeLessThan(0.12);
    await w.run(2.5);
    expect(w.world.get(b1, Transform)!.position.y).toBeCloseTo(0.5, 1);
    expect(events.some((e) => e.started && (e.a === b1 || e.b === b1))).toBe(true);
    expect(workers[0].posted.filter((t) => t === 'steps').length).toBeGreaterThan(100);
  });

  test('射線、範圍查詢、讀速度照常同步；施力、瞬移送到 Worker', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const { world, physics, run, spawnAt, floor } = await setup(true);
    floor();
    const ball = spawnAt(3, 0.5, 0, RigidBody.with({}), Collider.with({ shape: 'sphere', radius: 0.5 }));
    await run(0.5);
    // 射線往下打到球
    const hit = physics.raycast({ x: 3, y: 10, z: 0 }, { x: 0, y: -1, z: 0 });
    expect(hit?.entity).toBe(ball);
    expect(physics.overlapSphere({ x: 3, y: 0.5, z: 0 }, 0.2)).toContain(ball);
    // 往上衝：Worker 模擬後速度、位置都變
    physics.applyImpulse(ball, { x: 0, y: 5, z: 0 });
    await run(0.1);
    expect(physics.getLinearVelocity(ball).y).toBeGreaterThan(0);
    expect(world.get(ball, Transform)!.position.y).toBeGreaterThan(0.6);
    // 瞬移：查詢用的世界和 Worker 都搬過去
    physics.teleport(ball, { x: -5, y: 3, z: 0 });
    await run(0.05);
    expect(world.get(ball, Transform)!.position.x).toBeCloseTo(-5, 3);
    expect(physics.raycast({ x: -5, y: 10, z: 0 }, { x: 0, y: -1, z: 0 })?.entity).toBe(ball);
  });

  test('運動學剛體推開動態剛體；移除實體', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const { world, run, spawnAt, floor } = await setup(true);
    floor();
    const box = spawnAt(0, 0.5, 0, RigidBody.with({}), Collider);
    const pusher = spawnAt(-3, 0.5, 0, RigidBody.with({ type: 'kinematic' }), Collider);
    await run(0.3);
    for (let i = 0; i < 60; i++) {
      world.get(pusher, Transform)!.position.x += 0.05;
      await run(1 / 60);
    }
    expect(world.get(box, Transform)!.position.x).toBeGreaterThan(0.2);
    world.destroy(box);
    await run(0.2);
    expect(world.isAlive(box)).toBe(false);
  });

  test('Worker 出錯：改在主執行緒上繼續模擬', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const { world, physics, run, spawnAt, floor } = await setup(true);
    floor();
    const ball = spawnAt(0, 5, 0, RigidBody.with({}), Collider.with({ shape: 'sphere', radius: 0.5 }));
    await run(0.3);
    const y = world.get(ball, Transform)!.position.y;
    expect(y).toBeLessThan(5);
    failNext = true;
    await run(0.1);
    expect(physics.inWorker).toBe(false);
    await run(3);
    expect(world.get(ball, Transform)!.position.y).toBeCloseTo(0.5, 1);
  });

  test('沒有 Worker（瀏覽器不支援）：在主執行緒上模擬', async () => {
    const { physics } = await setup(true);
    expect(physics.inWorker).toBe(false);
  });
});
