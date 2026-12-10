/**
 * GPU 粒子（WebGPU）：移動、變老在 compute 著色器裡（這裡沒有 GPU，用假的繪製器記錄 compute 呼叫），
 * CPU 只發射：寫進空的格子、只上傳那幾格；存活數、自動銷毀照 CPU 記的死亡時間；移除後留著重複使用。
 */
import { describe, expect, test } from 'vitest';
import * as THREE from 'three';
import { EcsPlugin } from '../src/ecs';
import { Transform } from '../src/scene';
import { ParticleController, ParticleEmitter } from '../src/particles';
import { bufferArray } from '../src/particles/gpuParticles';

function setup(gpu = true) {
  const ecs = new EcsPlugin();
  const world = ecs.world;
  const scene = new THREE.Scene();
  const computes: unknown[] = [];
  const renderer = { compute: (node: unknown) => computes.push(node) };
  const controller = new ParticleController(world, scene, () => (gpu ? renderer : null));
  const step = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * 10); i++) controller.update(0.1);
  };
  return { world, scene, controller, computes, step };
}

type Pool = {
  gpu: { buffers: Record<'posAge' | 'velLife' | 'misc', { value: THREE.BufferAttribute }>; death: Float32Array };
};
const poolOf = (c: ParticleController, e: number) => (c as unknown as { pools: Map<number, Pool> }).pools.get(e)!;

describe('GPU 粒子', () => {
  test('WebGPU 時用 GPU 版本：每幀跑 compute，存活數照壽命算', () => {
    const { world, controller, computes, step } = setup();
    const e = world.spawn(Transform, ParticleEmitter.with({ rate: 10, lifetime: 0.95, maxParticles: 50 }));
    step(0.5);
    expect(controller.usesGpu(e)).toBe(true);
    const em = world.get(e, ParticleEmitter)!;
    expect(em.aliveCount).toBe(5);
    expect(computes.length).toBeGreaterThan(0);
    step(2);
    expect(em.aliveCount).toBe(10);
    em.playing = false;
    step(1.1);
    expect(em.aliveCount).toBe(0);
  });

  test('新粒子寫進空格、只上傳那幾格；初始值是年齡 0、壽命、大小', () => {
    const { world, controller } = setup();
    const e = world.spawn(
      Transform.at(1, 2, 3),
      ParticleEmitter.with({
        rate: 0,
        burstCount: 3,
        lifetime: 2,
        size: 0.5,
        speed: 0,
        maxParticles: 8,
        space: 'world',
      }),
    );
    controller.update(0.1); // 第一幀：建立、一次發射 3 顆（世界矩陣當場算）
    const { gpu } = poolOf(controller, e);
    const pa = bufferArray(gpu.buffers.posAge as never);
    const vl = bufferArray(gpu.buffers.velLife as never);
    const ms = bufferArray(gpu.buffers.misc as never);
    for (let i = 0; i < 3; i++) {
      expect(Array.from(pa.slice(i * 4, i * 4 + 4))).toEqual([1, 2, 3, 0]);
      expect(vl[i * 4 + 3]).toBe(2);
      expect(ms[i * 4]).toBe(0.5);
    }
    // 三格相連：併成一段上傳（只上傳寫過的格子，不會蓋掉 GPU 算的其他格）
    expect(gpu.buffers.posAge.value.updateRanges).toEqual([{ start: 0, count: 12 }]);
    expect(Array.from(gpu.death.slice(0, 4)).map((d) => d > 0)).toEqual([true, true, true, false]);
  });

  test('滿了就不再發射；死掉的格子再拿來用', () => {
    const { world, controller, step } = setup();
    const e = world.spawn(Transform, ParticleEmitter.with({ rate: 0, lifetime: 0.5, maxParticles: 4 }));
    controller.update(0.1);
    const em = world.get(e, ParticleEmitter)!;
    em.burstCount = 10;
    controller.update(0.1);
    expect(em.aliveCount).toBe(4);
    step(0.6);
    expect(em.aliveCount).toBe(0);
    em.burstCount = 2;
    controller.update(0.1);
    expect(em.aliveCount).toBe(2);
  });

  test('clear：全部清掉；一次性特效跑完自動銷毀', () => {
    const { world, controller, step } = setup();
    const e = world.spawn(Transform, ParticleEmitter.with({ rate: 20, lifetime: 5, maxParticles: 50 }));
    step(1);
    controller.clear(e);
    controller.update(0.1);
    expect(world.get(e, ParticleEmitter)!.aliveCount).toBe(2); // 清掉後這一幀又發射了 2 顆
    const once = world.spawn(
      Transform,
      ParticleEmitter.with({ rate: 0, loop: false, duration: 0, lifetime: 0.3, autoDestroy: true, maxParticles: 16 }),
    );
    controller.update(0.1);
    world.get(once, ParticleEmitter)!.burstCount = 5;
    step(0.6);
    world.flush?.();
    expect(world.isAlive(once)).toBe(false);
  });

  test('移除後留著重複使用（同樣的上限）：不用重新建立著色器節點', () => {
    const { world, scene, controller } = setup();
    const a = world.spawn(Transform, ParticleEmitter.with({ maxParticles: 32 }));
    controller.update(0.1);
    const mesh = scene.children.find((c) => c.userData.entity === a);
    world.destroy(a);
    const b = world.spawn(Transform, ParticleEmitter.with({ maxParticles: 32 }));
    controller.update(0.1);
    expect(scene.children.find((c) => c.userData.entity === b)).toBe(mesh);
    expect(scene.children.includes(mesh!)).toBe(true);
  });

  test('沒有 WebGPU（WebGL2、測試）：CPU 版本', () => {
    const { world, controller, computes, step } = setup(false);
    const e = world.spawn(Transform, ParticleEmitter.with({ rate: 10 }));
    step(0.5);
    expect(controller.usesGpu(e)).toBe(false);
    expect(computes).toHaveLength(0);
  });
});
