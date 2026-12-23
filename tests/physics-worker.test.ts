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
import { Transform } from '../src/scene';
import { Collider, RigidBody, load, type CollisionEvent } from '../src/physics';
import { FakeWorker, fake, setupPhysics } from './fakePhysicsWorker';

beforeAll(async () => {
  await load.rapier();
});

describe('物理在 Worker 裡模擬', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    fake.workers = [];
    fake.failNext = false;
  });

  test('落下停在地板上；碰撞事件；結果和主執行緒上模擬的一樣（晚一幀內）', async () => {
    const main = await setupPhysics(false);
    main.floor();
    const b0 = main.spawnAt(0, 5, 0, RigidBody.with({}), Collider.with({ shape: 'sphere', radius: 0.5 }));
    vi.stubGlobal('Worker', FakeWorker);
    const w = await setupPhysics(true);
    expect(w.physics.inWorker).toBe(true);
    expect(fake.workers).toHaveLength(1);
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
    expect(fake.workers[0].posted.filter((t) => t === 'steps').length).toBeGreaterThan(100);
  });

  test('射線、範圍查詢、讀速度照常同步；施力、瞬移送到 Worker', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const { world, physics, run, spawnAt, floor } = await setupPhysics(true);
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
    const { world, run, spawnAt, floor } = await setupPhysics(true);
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
    const { world, physics, run, spawnAt, floor } = await setupPhysics(true);
    floor();
    const ball = spawnAt(0, 5, 0, RigidBody.with({}), Collider.with({ shape: 'sphere', radius: 0.5 }));
    await run(0.3);
    const y = world.get(ball, Transform)!.position.y;
    expect(y).toBeLessThan(5);
    fake.failNext = true;
    await run(0.1);
    expect(physics.inWorker).toBe(false);
    await run(3);
    expect(world.get(ball, Transform)!.position.y).toBeCloseTo(0.5, 1);
  });

  test('沒有 Worker（瀏覽器不支援）：在主執行緒上模擬', async () => {
    const { physics } = await setupPhysics(true);
    expect(physics.inWorker).toBe(false);
  });
});
