/** 關節（Joint 元件）：每種關節的行為、限制、馬達、拆掉與重新接上、target 的 id 解析；主執行緒與 Worker 都測 */
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import * as THREE from 'three';
import type { Entity } from '../src/ecs';
import { Collider, Joint, type JointData, RigidBody, jointCodec, load } from '../src/physics';
import { SceneIdsKey, Transform, math, parseSceneFile, spawnSceneFile } from '../src/scene';
import { FakeWorker, fake, setupPhysics } from './fakePhysicsWorker';

beforeAll(async () => {
  await load.rapier();
});
afterEach(() => {
  vi.unstubAllGlobals();
  fake.workers = [];
});
const v = (x = 0, y = 0, z = 0) => ({ x, y, z });

describe.each([
  ['主執行緒', false],
  ['Worker', true],
])('關節（%s）', (_n, worker) => {
  const setup = async (gravity = -9.81) => {
    if (worker) vi.stubGlobal('Worker', FakeWorker);
    const s = await setupPhysics(worker, { gravity: v(0, gravity, 0) });
    const body = (x: number, y: number, z: number, type: 'dynamic' | 'fixed' = 'dynamic') =>
      s.spawnAt(x, y, z, RigidBody.with({ type }), Collider.with({ halfExtents: v(0.2, 0.2, 0.2) }));
    const joint = (e: Entity, d: Partial<JointData>) => s.world.add(e, Joint, d);
    const pos = (e: Entity) => s.world.require(e, Transform).position;
    return { ...s, body, joint, pos };
  };

  test('fixed：掛在牆上不掉；移除關節後掉下去', async () => {
    const s = await setup();
    const wall = s.body(0, 3, 0, 'fixed');
    const shelf = s.body(1, 3, 0);
    math.setRotation(s.world.require(shelf, Transform), [0, 0.5, 0]);
    s.joint(shelf, { type: 'fixed', targetEntity: wall });
    await s.run(1);
    expect(s.pos(shelf).distanceTo(new THREE.Vector3(1, 3, 0))).toBeLessThan(0.05);
    s.world.remove(shelf, Joint);
    await s.run(1);
    expect(s.pos(shelf).y).toBeLessThan(0);
  });

  test('ball：擺盪時離接點的距離不變；限制角度', async () => {
    const s = await setup();
    const free = s.body(1, 3, 0);
    s.joint(free, { type: 'ball', anchor: v(-1, 0, 0) });
    // 立起來的桿子（接點在下面）：只能歪 20 度左右
    const pole = s.body(5, 1, 0);
    s.joint(pole, { type: 'ball', anchor: v(0, -1, 0), limited: true, swing: 20, min: -10, max: 10 });
    await s.run(0.1);
    s.physics.setLinearVelocity(pole, v(1, 0, 0));
    await s.run(1);
    expect(s.pos(free).distanceTo(new THREE.Vector3(0, 3, 0))).toBeCloseTo(1, 1);
    expect(s.pos(free).y).not.toBeCloseTo(3, 1);
    await s.run(1.5);
    const p = s.pos(pole);
    const tilt = (Math.acos(p.y / Math.hypot(p.x - 5, p.y, p.z)) * 180) / Math.PI;
    expect(tilt).toBeGreaterThan(10);
    expect(tilt).toBeLessThan(32);
  });

  test('hinge：馬達轉到限制停住；jointValue；改限制時不會重新歸零；速度與位置兩種馬達', async () => {
    const s = await setup(0);
    const frame = s.body(0, 0, 0, 'fixed');
    const door = s.body(1, 0, 0);
    const j = s.joint(door, { targetEntity: frame, anchor: v(-1, 0, 0), limited: true, min: -30, max: 60 });
    s.physics.flush();
    expect(s.physics.jointValue(door)).toBeCloseTo(0, 3);
    s.physics.setJointMotor(door, { velocity: 120 });
    await s.run(3);
    expect(s.physics.jointValue(door)).toBeGreaterThan(54);
    expect(s.physics.jointValue(door)).toBeLessThan(64);
    j.max = 20;
    await s.run(3);
    expect(s.physics.jointValue(door)).toBeLessThan(26);
    expect(s.pos(door).length()).toBeCloseTo(1, 1);
    j.limited = false;
    s.physics.setJointMotor(door, { position: -45, stiffness: 100, damping: 20 });
    await s.run(3);
    expect(s.physics.jointValue(door)).toBeCloseTo(-45, -1);
    s.physics.setJointMotor(door, null);
    expect(j.motor).toBe(false);
  });

  test('另一邊只有碰撞體：警告會互相碰撞；加上固定的剛體後門不會被門柱卡住', async () => {
    const s = await setup(0);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const post = s.spawnAt(0, 0, 0, Collider.with({ halfExtents: v(0.1, 1, 0.1) }));
    const door = s.spawnAt(0.7, 0, 0, RigidBody, Collider.with({ halfExtents: v(0.6, 1, 0.05) }));
    s.joint(door, { type: 'hinge', targetEntity: post, anchor: v(-0.6, 0, 0), motor: true, motorVelocity: 60 });
    await s.run(0.2);
    expect(warn.mock.calls.flat().join()).toContain('只有碰撞體');
    warn.mockRestore();
    s.world.remove(door, Joint);
    s.world.add(post, RigidBody, { type: 'fixed' });
    await s.run(0.1);
    s.joint(door, { type: 'hinge', targetEntity: post, anchor: v(-0.6, 0, 0), motor: true, motorVelocity: 60 });
    await s.run(1);
    expect(s.physics.jointValue(door)).toBeGreaterThan(45);
  });

  test('hinge：另一邊轉了方向（固定的用基準、會動的用兩個球窩）軸還是對的', async () => {
    const s = await setup(0);
    const frame = s.body(0, 0, 0, 'fixed');
    math.setRotation(s.world.require(frame, Transform), [Math.PI / 2, 0, 0.4]);
    const door = s.body(1, 0, 0);
    s.joint(door, { targetEntity: frame, anchor: v(-1, 0, 0), motor: true, motorVelocity: 90 });
    const a = s.body(0, 5, 0);
    math.setRotation(s.world.require(a, Transform), [Math.PI / 2, 0, 0]);
    const b = s.body(1, 5, 0);
    s.joint(b, { targetEntity: a, anchor: v(-0.5, 0, 0) });
    await s.run(0.1);
    s.physics.applyImpulse(b, v(0, 0, 0.1));
    await s.run(1);
    // 繞世界的 Y 軸轉：高度不變、離軸的距離不變
    expect(Math.abs(s.pos(door).y)).toBeLessThan(0.02);
    expect(Math.hypot(s.pos(door).x, s.pos(door).z)).toBeCloseTo(1, 1);
    expect(s.pos(door).x).toBeLessThan(0.95);
    expect(s.pos(b).y).toBeCloseTo(5, 1);
    expect(s.pos(b).distanceTo(s.pos(a))).toBeLessThan(1.05);
  });

  test('slider：沿軸移動、停在限制；rope 不超過長度；spring 拉回來', async () => {
    const s = await setup();
    const lift = s.body(0, 0, 0);
    s.joint(lift, { type: 'slider', limited: true, min: 0, max: 2, motor: true, motorVelocity: 1, motorDamping: 200 });
    const hang = s.body(3, 5, 0);
    s.joint(hang, { type: 'rope', targetAnchor: v(3, 6, 0), length: 2 });
    const bob = s.body(6, 5, 0);
    s.joint(bob, { type: 'spring', targetAnchor: v(6, 6, 0), length: 1, stiffness: 40, damping: 4 });
    await s.run(4);
    expect(s.pos(lift).y).toBeCloseTo(2, 1);
    expect(Math.abs(s.pos(lift).x)).toBeLessThan(0.01);
    expect(s.physics.jointValue(lift)).toBeCloseTo(2, 1);
    expect(s.pos(hang).y).toBeCloseTo(4, 1);
    expect(s.pos(bob).y).toBeLessThan(5);
    expect(s.pos(bob).y).toBeGreaterThan(4);
    expect(s.physics.jointValue(hang)).toBeNull();
  });

  test('另一邊移除時拆掉（物件掉下去）；自己移除不出錯；接在一起的預設不互相碰撞', async () => {
    const s = await setup();
    const top = s.body(0, 5, 0, 'fixed');
    const a = s.body(0.1, 4.9, 0); // 和 top 重疊
    s.joint(a, { type: 'ball', targetEntity: top });
    const b = s.body(0.1, 4, 0);
    s.joint(b, { type: 'ball', targetEntity: a });
    await s.run(1);
    expect(s.pos(a).distanceTo(new THREE.Vector3(0.1, 4.9, 0))).toBeLessThan(0.1);
    s.world.destroy(top);
    await s.run(0.5);
    expect(s.pos(a).y).toBeLessThan(4.5);
    s.world.destroy(b);
    await s.run(0.2);
    expect(s.world.isAlive(a)).toBe(true);
  });
});

describe('場景檔', () => {
  const chain = {
    format: 'hero-scene',
    version: 1,
    entities: [
      { id: 'post', components: { Transform: {}, RigidBody: { type: 'fixed' }, Collider: {} } },
      {
        id: 'plank',
        parent: 'post',
        components: { Transform: { position: [1, 0, 0] }, RigidBody: {}, Collider: {}, Joint: { target: 'post' } },
      },
    ],
  };

  test('target 用 id：預製物件裡的先找同一個實例；後來才出現的會自動接上', async () => {
    const s = await setupPhysics(false);
    const file = parseSceneFile({
      format: 'hero-scene',
      version: 1,
      entities: [
        { id: 'post', components: { Transform: {} } },
        { id: 'b1', prefab: 'p.json' },
        { id: 'b2', prefab: 'p.json', components: { Transform: { position: [0, 0, 5] } } },
        {
          id: 'late',
          components: {
            Transform: {},
            RigidBody: {},
            Collider: { sensor: true },
            Joint: { type: 'ball', target: 'other' },
          },
        },
      ],
    });
    file.prefabs = { 'p.json': parseSceneFile(chain) };
    const spawned = spawnSceneFile(s.world, file);
    const get = (id: string) => spawned.entities.get(id)!;
    const ids = s.world.requireResource(SceneIdsKey);
    expect(ids.resolve('post', get('b1/plank'))).toBe(get('b1'));
    expect(ids.resolve('post', get('b2/plank'))).toBe(get('b2'));
    expect(ids.resolve('plank', get('b2'))).toBe(get('b2/plank'));
    expect(ids.resolve('post')).toBe(get('post'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await s.run(0.5);
    // 兩座都接好了（木板沒有掉下去）；找不到 other 的那個只警告一次、往下掉
    expect(s.world.require(get('b2/plank'), Transform).position.length()).toBeCloseTo(1, 1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0].join(' ')).toContain('other');
    warn.mockRestore();
    const y = s.world.require(get('late'), Transform).position.y;
    expect(y).toBeLessThan(-0.5);
    spawnSceneFile(
      s.world,
      parseSceneFile({ format: 'hero-scene', version: 1, entities: [{ id: 'other', components: { Transform: {} } }] }),
    );
    await s.run(1);
    expect(s.world.require(get('late'), Transform).position.y).toBeCloseTo(y, 0);
  });

  test('Joint 的寫法：省略預設值、不存 targetEntity；種類打錯時報錯', () => {
    const d = { ...Joint.create(), type: 'slider' as const, target: 'a', axis: v(1, 0, 0), limited: true, max: 2 };
    const data = jointCodec.write(d);
    expect(data).toEqual({ type: 'slider', target: 'a', axis: [1, 0, 0], limited: true, max: 2 });
    const ctx = { entity: 'x', component: 'Joint', warn() {} };
    expect(jointCodec.read(data, ctx)).toMatchObject({ axis: v(1, 0, 0), max: 2 });
    expect(() => jointCodec.read({ type: 'glue' }, ctx)).toThrow('只能是');
  });
});
