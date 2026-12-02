import { describe, expect, test } from 'vitest';
import * as THREE from 'three';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { ScenePlugin, Transform } from '../src/scene';
import { RenderPlugin, SceneObject } from '../src/render';
import { AnimationPlugin, Animator, play } from '../src/animation';
import { animatorCodec } from '../src/animation/sceneCodecs';
import { fakeScheduler } from './helpers';

/**
 * 像 Mixamo 的骨架：root → armature（繞 x 轉 -90°、0.01 倍，Z 朝上）→ hips
 * 片段：
 * - walk（1 秒）：hips 往前（實體的 +z）走 1 公尺，上下起伏
 * - turn（1 秒）：hips 繞上方向轉 90°
 * - idle（1 秒）：不動
 */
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
  const engine = new Engine({ scheduler: clock.scheduler, fixedDelta: 0.1, maxDelta: 1, pauseOnHidden: false });
  engine
    .use(ecs)
    .use(new ScenePlugin())
    .use(new RenderPlugin({ renderer: fakeRenderer, size: { width: 10, height: 10 } }))
    .use(new AnimationPlugin());
  engine.start();
  const world = ecs.world;
  const root = new THREE.Group();
  const armature = new THREE.Object3D();
  armature.name = 'Armature';
  armature.rotation.x = -Math.PI / 2;
  armature.scale.setScalar(0.01);
  root.add(armature);
  const hips = new THREE.Bone();
  hips.name = 'Hips';
  hips.position.set(0, 0, 100);
  armature.add(hips);
  // armature 的 -y 是實體的 +z；armature 的 z 是實體的上方
  const walk = new THREE.AnimationClip('walk', 1, [
    new THREE.VectorKeyframeTrack('Hips.position', [0, 0.5, 1], [0, 0, 100, 0, -50, 105, 0, -100, 100]),
  ]);
  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
  const turn = new THREE.AnimationClip('turn', 1, [
    new THREE.QuaternionKeyframeTrack('Hips.quaternion', [0, 1], [0, 0, 0, 1, q.x, q.y, q.z, q.w]),
  ]);
  const idle = new THREE.AnimationClip('idle', 1, [
    new THREE.VectorKeyframeTrack('Hips.position', [0, 1], [0, 0, 100, 0, 0, 100]),
  ]);
  const e = world.spawn(
    Transform,
    SceneObject.with({ object: root }),
    Animator.with({ clips: [walk, turn, idle], fade: 0 }),
  );
  const a = world.get(e, Animator)!;
  const tr = world.get(e, Transform)!;
  return { world, e, a, tr, hips, frame: (ms: number) => clock.frame(ms) };
}

/** 跑 n 幀、每幀 ms 毫秒 */
const run = (frame: (ms: number) => void, n: number, ms = 100) => {
  for (let i = 0; i < n; i++) frame(ms);
};
const yawOf = (q: THREE.Quaternion) => new THREE.Euler().setFromQuaternion(q, 'YXZ').y;

describe('根骨骼位移', () => {
  test("'apply'：實體跟著片段往前走，循環時接續；根骨骼的水平位置留在原地、上下起伏保留", () => {
    const { a, tr, hips, frame } = setup();
    a.rootMotion = 'apply';
    play.animation(a, 'walk');
    frame(100);
    const z0 = tr.position.z;
    run(frame, 15); // 1.5 秒：跨過一次循環
    expect(tr.position.z - z0).toBeCloseTo(1.5, 5);
    expect(tr.position.x).toBeCloseTo(0, 6);
    expect(hips.position.y).toBeCloseTo(0, 5); // 水平（armature 的 y）固定
    expect(hips.position.z).not.toBeCloseTo(100, 1); // 起伏（armature 的 z）保留
    expect(a.rootDelta.z).toBeCloseTo(0.1, 5);
  });

  test("'delta'：只回報（換到實體的父座標：轉向、縮放），不移動實體", () => {
    const { a, tr, frame } = setup();
    tr.rotation.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
    tr.scale.setScalar(2);
    a.rootMotion = 'delta';
    play.animation(a, 'walk');
    run(frame, 3);
    expect(tr.position.length()).toBe(0);
    // 實體的 +z 轉 90° 是 +x；2 倍
    expect(a.rootDelta.x).toBeCloseTo(0.2, 5);
    expect(a.rootDelta.z).toBeCloseTo(0, 5);
    expect(a.rootYaw).toBe(0);
  });

  test('轉向：實體跟著轉，根骨骼的轉向固定；轉過之後往前走是轉過的方向', () => {
    const { a, tr, hips, frame } = setup();
    a.rootMotion = 'apply';
    play.animation(a, 'turn', { loop: false });
    run(frame, 12);
    expect(yawOf(tr.rotation)).toBeCloseTo(Math.PI / 2, 4);
    expect(hips.quaternion.angleTo(new THREE.Quaternion())).toBeLessThan(1e-3);
    expect(a.rootYaw).toBe(0); // 播完了
    play.animation(a, 'walk');
    frame(100);
    const p = tr.position.clone();
    run(frame, 5);
    expect(tr.position.x - p.x).toBeCloseTo(0.5, 4); // 轉 90° 後的前方是 +x
    expect(tr.position.z - p.z).toBeCloseTo(0, 4);
  });

  test("交叉淡化時依權重；'off' 時骨骼照片段動、rootDelta 是 0；暫停時不動", () => {
    const { a, tr, hips, frame } = setup();
    a.rootMotion = 'apply';
    play.animation(a, 'walk');
    run(frame, 3);
    a.fade = 1;
    play.animation(a, 'idle');
    frame(100);
    // 淡出中的 walk 還有大約 0.9 的權重
    expect(a.rootDelta.z).toBeGreaterThan(0.05);
    expect(a.rootDelta.z).toBeLessThan(0.1);
    run(frame, 12);
    expect(a.rootDelta.z).toBeCloseTo(0, 6);
    a.paused = true;
    const z = tr.position.z;
    play.animation(a, 'walk');
    run(frame, 3);
    expect(tr.position.z).toBe(z);
    a.paused = false;
    a.rootMotion = 'off';
    a.fade = 0;
    run(frame, 3);
    expect(a.rootDelta.length()).toBe(0);
    expect(tr.position.z).toBe(z);
    expect(hips.position.y).toBeLessThan(-1); // 骨骼照片段往前
  });

  test('根骨骼的名稱、場景檔只存設定', () => {
    const { a, tr, frame } = setup();
    a.rootMotion = 'apply';
    a.rootBone = 'Nope';
    play.animation(a, 'walk');
    run(frame, 3);
    expect(tr.position.z).toBe(0);
    a.rootBone = 'Hips';
    run(frame, 3);
    expect(tr.position.z).toBeGreaterThan(0.2);
    const saved = animatorCodec.write(a) as Record<string, unknown>;
    expect(saved.rootMotion).toBe('apply');
    expect(saved.rootBone).toBe('Hips');
    expect('rootDelta' in saved).toBe(false);
  });
});
