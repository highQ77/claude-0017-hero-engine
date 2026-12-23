/** 布娃娃：骨頭名稱、自動產生、設定檔格式、倒下與恢復（骨頭跟著物理、動畫不受影響）、Worker 模式 */
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import * as THREE from 'three';
import { Collider, Joint, RigidBody, load } from '../src/physics';
import {
  Ragdoll,
  RagdollPart,
  RagdollPlugin,
  type RagdollFile,
  Ragdolls,
  autoRagdoll,
  ragdollCodec,
  registerRagdollFile,
} from '../src/ragdoll';
import { boneRole } from '../src/ragdoll/autoRagdoll';
import { modelMatrix } from '../src/ragdoll/pose';
import { checkRagdollFile, parseRagdollFile, stringifyRagdollFile } from '../src/ragdoll/ragdollFile';
import { SceneObject } from '../src/render/components';
import { Transform } from '../src/scene';
import { updateTransforms } from '../src/scene/Transform';
import { FakeWorker, fake, setupPhysics } from './fakePhysicsWorker';

beforeAll(async () => {
  await load.rapier();
});
afterEach(() => {
  vi.unstubAllGlobals();
  fake.workers = [];
});

/** Mixamo 命名的簡單骨架（公尺，面向 +z）；骨頭自己有旋轉，和真的模型一樣 */
function skeleton(prefix = 'mixamorig') {
  const root = new THREE.Group();
  const bones: Record<string, THREE.Bone> = {};
  const add = (name: string, parent: string | null, x: number, y: number, z: number, turn = 0) => {
    const b = new THREE.Bone();
    b.name = prefix + name;
    const at = new THREE.Matrix4().makeRotationZ(turn).setPosition(x, y, z);
    const p = parent ? modelMatrix(bones[parent], root) : new THREE.Matrix4();
    p.invert().multiply(at).decompose(b.position, b.quaternion, b.scale);
    (parent ? bones[parent] : root).add(b);
    bones[name] = b;
  };
  add('Hips', null, 0, 1, 0);
  add('Spine', 'Hips', 0, 1.1, 0);
  add('Spine1', 'Spine', 0, 1.2, 0);
  add('Spine2', 'Spine1', 0, 1.3, 0);
  add('Neck', 'Spine2', 0, 1.5, 0);
  add('Head', 'Neck', 0, 1.58, 0);
  for (const [side, k] of [
    ['Left', 1],
    ['Right', -1],
  ] as const) {
    add(`${side}Shoulder`, 'Spine2', 0.06 * k, 1.45, 0);
    add(`${side}Arm`, `${side}Shoulder`, 0.18 * k, 1.45, 0, -k * 1.57);
    add(`${side}ForeArm`, `${side}Arm`, 0.45 * k, 1.45, 0, -k * 1.57);
    add(`${side}Hand`, `${side}ForeArm`, 0.7 * k, 1.45, 0, -k * 1.57);
    add(`${side}UpLeg`, 'Hips', 0.1 * k, 0.95, 0, Math.PI);
    add(`${side}Leg`, `${side}UpLeg`, 0.1 * k, 0.52, 0, Math.PI);
    add(`${side}Foot`, `${side}Leg`, 0.1 * k, 0.08, 0);
    add(`${side}ToeBase`, `${side}Foot`, 0.1 * k, 0.02, 0.14);
  }
  return { root, bones };
}

describe('自動產生', () => {
  test('各種命名', () => {
    for (const [name, part, side] of [
      ['mixamorig:LeftForeArm', 'foreArm', 'L'],
      ['mixamorigRightUpLeg', 'thigh', 'R'],
      ['J_Bip_L_LowerLeg', 'shin', 'L'],
      ['J_Bip_C_UpperChest', 'spine', ''],
      ['upperarm_l', 'upperArm', 'L'],
      ['spine_03', 'spine', ''],
      ['calf_r', 'shin', 'R'],
      ['DEF-upper_arm.L', 'upperArm', 'L'],
      ['DEF-shinR', 'shin', 'R'],
      ['Pelvis', 'hips', ''],
      ['Head', 'head', ''],
    ] as const)
      expect(boneRole(name), name).toEqual({ part, side });
    for (const n of ['mixamorigLeftHandThumb1', 'HeadTop_End', 'Weapon', 'LeftShoulder'])
      expect(boneRole(n), n).toBeNull();
  });

  test('人形：12 段、父子正確、大小合理、格式正確；膝蓋和手肘往對的方向彎', () => {
    const { root } = skeleton();
    const { file, missing } = autoRagdoll(root, { model: 'a.glb' });
    expect(missing).toEqual([]);
    expect(checkRagdollFile(file)).toEqual([]);
    const of = (n: string) => file!.bones.find((b) => b.bone === `mixamorig${n}`)!;
    expect(file!.bones).toHaveLength(14 - 1 + 0 + 1);
    expect(of('Head').parent).toBe('mixamorigSpine2');
    expect(of('LeftForeArm').parent).toBe('mixamorigLeftArm');
    expect(of('LeftLeg').offset![1]).toBeCloseTo(-0.22);
    const turn = (n: string, v: [number, number, number]) =>
      new THREE.Vector3(...v).applyAxisAngle(new THREE.Vector3(...of(n).joint!.axis), 1);
    // 膝蓋彎：小腿往後（-z）；手肘彎：前臂往前（+z）
    expect(turn('LeftLeg', [0, -1, 0]).z).toBeLessThan(-0.5);
    expect(turn('RightLeg', [0, -1, 0]).z).toBeLessThan(-0.5);
    expect(turn('LeftForeArm', [1, 0, 0]).z).toBeGreaterThan(0.5);
    expect(turn('RightForeArm', [-1, 0, 0]).z).toBeGreaterThan(0.5);
  });

  test('看不懂的骨架：說缺什麼', () => {
    const { root } = skeleton('zz');
    const r = autoRagdoll(root);
    expect(r.file).toBeNull();
    expect(r.missing).toContain('骨盆');
    expect(r.missing).toContain('左大腿');
  });
});

test('設定檔：讀寫、一次列出錯誤', () => {
  const file = autoRagdoll(skeleton().root).file!;
  const text = stringifyRagdollFile(file);
  expect(stringifyRagdollFile(parseRagdollFile(text))).toBe(text);
  const bad = structuredClone(file) as RagdollFile;
  bad.totalMass = 0;
  bad.bones[1].parent = 'nobody';
  bad.bones[2].joint!.twist = [50, 10];
  bad.bones[3].radius = -1;
  const errors = checkRagdollFile(bad).join('\n');
  for (const part of ['totalMass', 'nobody', 'twist', 'radius']) expect(errors).toContain(part);
});

describe.each([
  ['主執行緒', false],
  ['Worker', true],
])('倒下與恢復（%s）', (_n, worker) => {
  const setup = async () => {
    if (worker) vi.stubGlobal('Worker', FakeWorker);
    const s = await setupPhysics(worker);
    const ragdolls = new Ragdolls(s.world);
    s.floor();
    const { root, bones } = skeleton();
    registerRagdollFile('r.json', autoRagdoll(root).file!);
    const e = s.world.spawn(
      Transform.with({
        position: new THREE.Vector3(1, 0, 2),
        rotation: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.7),
      }),
      SceneObject.with({ object: root }),
      RigidBody.with({ type: 'kinematic' }),
      Collider.with({ shape: 'capsule' }),
      Ragdoll.with({ src: 'r.json' }),
    );
    const data = s.world.require(e, Ragdoll);
    /** 動畫每幀寫骨頭：檢查寫之前看到的是自己上一次寫的 */
    let angle = 0;
    let clean = true;
    const frames = async (n: number) => {
      for (let i = 0; i < n; i++) {
        ragdolls.beforeAnimation();
        if (Math.abs(bones.LeftArm.rotation.x - angle) > 1e-6) clean = false;
        angle = 0.2;
        bones.LeftArm.rotation.set(angle, 0, bones.LeftArm.rotation.z);
        await s.run(1 / 60);
        updateTransforms(s.world);
        ragdolls.update(1 / 60);
      }
    };
    const at = (name: string) =>
      new THREE.Vector3()
        .setFromMatrixPosition(modelMatrix(bones[name], root))
        .applyMatrix4(s.world.require(e, Transform).worldMatrix);
    return { ...s, ragdolls, e, data, bones, frames, at, isClean: () => clean };
  };

  test('開始時姿勢不跳；倒在地上、骨架不散；恢復後混回動畫並搬到倒下的位置', async () => {
    const s = await setup();
    await s.frames(2);
    const before = s.at('LeftHand');
    const head = s.at('Head').y;
    s.data.active = true;
    await s.frames(3);
    expect(s.data.status).toBe('active');
    expect(s.at('LeftHand').distanceTo(before)).toBeLessThan(0.08);
    const parts = s.ragdolls.partsOf(s.e);
    expect(parts.size).toBe(14);
    expect(s.world.require(s.e, Collider).groups).toBe(0);
    s.ragdolls.applyImpulse(s.e, { x: 200, y: 0, z: 0 });
    await s.frames(240);
    expect(s.at('Head').y).toBeLessThan(head * 0.45);
    expect(s.at('Head').y).toBeGreaterThan(-0.1);
    for (const [bone, body] of parts) {
      const p = s.world.require(body, Transform).position;
      expect(p.distanceTo(s.at(bone.replace('mixamorig', ''))), bone).toBeLessThan(0.12);
    }
    // 骨頭長度不變、動畫沒看到物理的姿勢
    expect(s.bones.LeftForeArm.position.length()).toBeCloseTo(0.27, 3);
    expect(s.isClean()).toBe(true);

    const hips = s.at('Hips');
    s.data.active = false;
    await s.frames(1);
    expect(s.data.status).toBe('blending');
    expect(s.at('Hips').distanceTo(hips)).toBeLessThan(0.1);
    await s.frames(30);
    expect(s.data.status).toBe('idle');
    const p = s.world.require(s.e, Transform).position;
    expect(Math.hypot(p.x - hips.x, p.z - hips.z)).toBeLessThan(0.1);
    expect(Math.abs(p.y)).toBeLessThan(0.1);
    expect(s.at('Head').y).toBeCloseTo(p.y + 1.58, 2);
    expect(s.world.require(s.e, Collider).groups).toBe(0xffffffff);
    expect(s.world.query([RagdollPart]).entities.length).toBe(0);
    expect(s.world.query([Joint]).entities.length).toBe(0);
  });

  test('動畫裡的前臂有自轉：姿勢不跳，手肘的角度限制仍然有效', async () => {
    const s = await setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    s.bones.LeftForeArm.rotateY(0.6);
    s.bones.LeftForeArm.rotateX(0.3);
    s.bones.LeftLeg.rotateY(0.4);
    await s.frames(2);
    const shown = s.bones.LeftForeArm.quaternion.clone();
    s.data.active = true;
    await s.frames(1);
    expect(s.bones.LeftForeArm.quaternion.angleTo(shown)).toBeLessThan(0.15);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    s.ragdolls.applyImpulse(s.e, { x: 250, y: 60, z: -150 });
    const physics = s.physics;
    const file = autoRagdoll(skeleton().root).file!;
    for (let i = 0; i < 40; i++) {
      await s.frames(4);
      for (const def of file.bones.filter((b) => b.joint?.type === 'hinge')) {
        const angle = physics.jointValue(s.ragdolls.partsOf(s.e).get(def.bone)!)!;
        const [min, max] = def.joint!.limits!;
        expect(angle, def.bone).toBeGreaterThan(min - 25);
        expect(angle, def.bone).toBeLessThan(max + 25);
      }
    }
  });

  test('當布娃娃時移除實體：各段一起移除', async () => {
    const s = await setup();
    s.data.active = true;
    await s.frames(5);
    expect(s.world.query([RagdollPart]).entities.length).toBe(28);
    s.world.destroy(s.e);
    await s.run(0.1);
    expect(s.world.query([RagdollPart]).entities.length).toBe(0);
  });
});

test('設定的骨頭模型裡沒有：status 是 error；場景檔不寫狀態', async () => {
  const s = await setupPhysics(false);
  const ragdolls = new Ragdolls(s.world);
  registerRagdollFile('other.json', autoRagdoll(skeleton().root).file!);
  const e = s.world.spawn(
    Transform,
    SceneObject.with({ object: skeleton('X').root }),
    Ragdoll.with({ src: 'other.json', active: true }),
  );
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (let i = 0; i < 3; i++) {
    ragdolls.update(0.016);
    await Promise.resolve().then(() => {});
  }
  warn.mockRestore();
  expect(s.world.require(e, Ragdoll)).toMatchObject({ status: 'error' });
  expect(ragdollCodec.write({ ...Ragdoll.create(), src: 'a', status: 'error' })).toEqual({ src: 'a' });
  expect(new RagdollPlugin().dependencies).toContain('physics');
});
