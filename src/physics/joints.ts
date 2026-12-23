/**
 * 關節（Joint 元件）：從元件算出描述（JointSpec，純資料，可以傳給 Web Worker），再依描述建立 Rapier 的關節。
 * 主執行緒（Physics.ts）和物理的 Worker（physics.worker.ts）用同一個 buildJoint。
 *
 * Rapier 的鉸鏈、滑軌要求軸在兩個剛體的區域座標裡是同一個方向。兩邊的旋轉不同時（門框轉了 90 度…）：
 * 另一邊是固定的 → 在同一個位置放一個看不見的固定剛體當作基準（aux）；另一邊會動 → 鉸鏈改用軸上的兩個球窩。
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { Entity, World } from '../ecs';
import { createLogger } from '../core/Logger';
import { Transform } from '../scene/Transform';
import { Collider, Joint, type JointData } from './components';

const log = createLogger('physics');
const RAD = Math.PI / 180;

type V3 = [number, number, number];
type Q4 = [number, number, number, number];
type Rapier = typeof RAPIER;

/** 馬達的設定（弧度、公尺） */
export interface MotorSpec {
  position: number;
  velocity: number;
  stiffness: number;
  damping: number;
}

/** 關節的描述（純資料） */
export interface JointSpec {
  /** hinge2：軸上的兩個球窩（兩邊的旋轉不同、都會動的鉸鏈）；cone：限制角度的球窩 */
  kind: 'fixed' | 'ball' | 'cone' | 'hinge' | 'hinge2' | 'slider' | 'rope' | 'spring';
  /** 另一邊的剛體（實體）；null：aux */
  a: number | null;
  /** 這一邊的剛體（實體） */
  b: number;
  /** 另一邊不是剛體時的固定基準（世界座標） */
  aux: { t: V3; r: Q4 } | null;
  /** 兩邊的接點（剛體的區域座標） */
  anchorA: V3;
  anchorB: V3;
  /** fixed：另一邊看到的相對旋轉 */
  frame: Q4;
  /** 軸（這一邊剛體的區域座標） */
  axis: V3;
  /** 活動範圍（弧度、公尺） */
  limits: [number, number] | null;
  /** cone：往旁邊擺的角度（弧度） */
  swing: number;
  motor: MotorSpec | null;
  length: number;
  stiffness: number;
  damping: number;
  collide: boolean;
}

/** 建立好的關節 */
export interface BuiltJoint {
  joints: RAPIER.ImpulseJoint[];
  aux: RAPIER.RigidBody | null;
}

const vec = (v: V3) => ({ x: v[0], y: v[1], z: v[2] });
const quat = (q: Q4) => ({ x: q[0], y: q[1], z: q[2], w: q[3] });

/** 設定鉸鏈、滑軌的馬達（null 是關掉） */
export function applyMotor(built: BuiltJoint, kind: JointSpec['kind'], m: MotorSpec | null): void {
  if (kind !== 'hinge' && kind !== 'slider') return;
  const joint = built.joints[0] as RAPIER.RevoluteImpulseJoint;
  joint.configureMotor(m?.position ?? 0, m?.velocity ?? 0, m?.stiffness ?? 0, m?.damping ?? 0);
}

/**
 * 依描述建立關節
 * @param r Rapier 模組
 * @param world 物理世界
 * @param s 描述
 * @param bodyOf 實體的剛體
 */
export function buildJoint(
  r: Rapier,
  world: RAPIER.World,
  s: JointSpec,
  bodyOf: (e: number) => RAPIER.RigidBody | undefined,
): BuiltJoint | null {
  const b = bodyOf(s.b);
  const target = s.a !== null ? bodyOf(s.a) : undefined;
  if (!b || (s.a !== null && !target)) return null;
  let aux: RAPIER.RigidBody | null = null;
  if (s.aux) {
    aux = world.createRigidBody(
      r.RigidBodyDesc.fixed()
        .setTranslation(...s.aux.t)
        .setRotation(quat(s.aux.r)),
    );
  }
  const a = aux ?? target!;
  const pa = vec(s.anchorA);
  const pb = vec(s.anchorB);
  const J = r.JointData;
  const datas: RAPIER.JointData[] = [];
  switch (s.kind) {
    case 'fixed':
      datas.push(J.fixed(pa, quat(s.frame), pb, { x: 0, y: 0, z: 0, w: 1 }));
      break;
    case 'ball':
      datas.push(J.spherical(pa, pb));
      break;
    case 'cone':
      datas.push(J.generic(pa, pb, vec(s.axis), LOCK_LINEAR));
      break;
    case 'hinge':
      datas.push(J.revolute(pa, pb, vec(s.axis)));
      break;
    case 'slider':
      datas.push(J.prismatic(pa, pb, vec(s.axis)));
      break;
    case 'rope':
      datas.push(J.rope(s.length, pa, pb));
      break;
    case 'spring':
      datas.push(J.spring(s.length, s.stiffness, s.damping, pa, pb));
      break;
    case 'hinge2': {
      // 另一邊的軸：frame 是「這一邊的方向 → 另一邊的方向」
      const inB = new THREE.Vector3(...s.axis).multiplyScalar(HINGE2_SPAN);
      const inA = inB.clone().applyQuaternion(new THREE.Quaternion(...s.frame));
      for (const k of [1, -1])
        datas.push(
          J.spherical(
            { x: pa.x + inA.x * k, y: pa.y + inA.y * k, z: pa.z + inA.z * k },
            { x: pb.x + inB.x * k, y: pb.y + inB.y * k, z: pb.z + inB.z * k },
          ),
        );
      break;
    }
  }
  const joints = datas.map((d) => world.createImpulseJoint(d, a, b, true));
  for (const j of joints) j.setContactsEnabled(s.collide);
  if (s.limits && (s.kind === 'hinge' || s.kind === 'slider'))
    (joints[0] as RAPIER.RevoluteImpulseJoint).setLimits(...s.limits);
  if (s.kind === 'cone') {
    // JS 的 API 沒有球窩的角度限制：直接設定每個旋轉軸（X 是軸本身 → 扭轉，Y、Z → 往旁邊擺）
    const j = joints[0] as unknown as {
      handle: number;
      rawSet: { jointSetLimits(handle: number, axis: number, min: number, max: number): void };
    };
    if (s.limits) j.rawSet.jointSetLimits(j.handle, ANG_X, ...s.limits);
    j.rawSet.jointSetLimits(j.handle, ANG_X + 1, -s.swing, s.swing);
    j.rawSet.jointSetLimits(j.handle, ANG_X + 2, -s.swing, s.swing);
  }
  const built = { joints, aux };
  if (s.motor) applyMotor(built, s.kind, s.motor);
  return built;
}

/** JointAxesMask：LinX | LinY | LinZ */
const LOCK_LINEAR = 7 as RAPIER.JointAxesMask;
/** RawJointAxis.AngX */
const ANG_X = 3;
/** hinge2 的兩個球窩離接點多遠（公尺） */
const HINGE2_SPAN = 0.25;

/** 移除關節 */
export function destroyJoint(world: RAPIER.World, built: BuiltJoint): void {
  for (const j of built.joints) world.removeImpulseJoint(j, true);
  if (built.aux) world.removeRigidBody(built.aux);
}

/** 關節系統需要物理世界提供的東西 */
export interface JointHost {
  readonly rapier: Rapier;
  readonly world: RAPIER.World;
  /** 實體自己的剛體 */
  bodyOf(e: Entity): RAPIER.RigidBody | undefined;
  /** 實體附著的剛體（自己或祖先）；沒有時 null */
  ownerOf(e: Entity): Entity | null;
  /** 場景檔的 id → 實體 */
  resolve(from: Entity, id: string): Entity | undefined;
  /** 送給 Worker（在主執行緒上模擬時什麼都不做） */
  created(e: Entity, spec: JointSpec): void;
  motorChanged(e: Entity, motor: MotorSpec | null): void;
  removed(e: Entity): void;
}

interface Tracked {
  spec: JointSpec;
  built: BuiltJoint;
  /** 位置有關的欄位：沒變時保留原本的接點與基準（改限制時門不會重新歸零） */
  geometry: string;
  /** 其他要重建的欄位 */
  settings: string;
  motor: string;
}

/** 兩邊通常會碰在一起的關節（繩子、彈簧是隔開的） */
const TOUCHING: ReadonlySet<JointData['type']> = new Set(['fixed', 'ball', 'hinge', 'slider']);

const num3 = (v: { x: number; y: number; z: number }) => `${v.x},${v.y},${v.z}`;
const geometryKey = (d: JointData) =>
  [d.type, d.targetEntity ?? '', d.target, num3(d.anchor), d.autoAnchor, num3(d.targetAnchor), num3(d.axis)].join('|') +
  (d.type === 'ball' ? String(d.limited) : '');
const settingsKey = (d: JointData) =>
  [d.limited, d.min, d.max, d.swing, d.length, d.stiffness, d.damping, d.collide].join('|');
const motorKey = (d: JointData) =>
  d.motor ? [d.motorVelocity, d.motorPosition, d.motorStiffness, d.motorDamping].join('|') : '';

function motorOf(d: JointData): MotorSpec | null {
  if (!d.motor) return null;
  const unit = d.type === 'hinge' ? RAD : 1;
  return {
    position: d.motorPosition * unit,
    velocity: d.motorVelocity * unit,
    stiffness: Math.max(0, d.motorStiffness),
    damping: Math.max(0, d.motorDamping),
  };
}

/** 和欄位有關、和位置無關的部分 */
function settingsOf(d: JointData) {
  const unit = d.type === 'slider' ? 1 : RAD;
  return {
    limits: (d.limited ? [Math.min(d.min, d.max) * unit, Math.max(d.min, d.max) * unit] : null) as
      | [number, number]
      | null,
    swing: Math.max(0, Math.min(179, d.swing)) * RAD,
    motor: motorOf(d),
    length: Math.max(0, d.length),
    stiffness: Math.max(0, d.stiffness),
    damping: Math.max(0, d.damping),
    collide: d.collide,
  };
}

/** 所有 Joint 元件的關節：兩邊的剛體都有了才建立，欄位改了更新，任何一邊移除時拆掉（之後又有時重新建立） */
export class JointSystem {
  private readonly tracked = new Map<Entity, Tracked>();
  /** 已經警告過的（實體 → 訊息） */
  private readonly warned = new Map<Entity, string>();

  constructor(
    private readonly ecs: World,
    private readonly host: JointHost,
  ) {}

  /** 有沒有還沒建立的關節 */
  get pending(): boolean {
    for (const e of this.ecs.query([Joint, Transform]).entities) if (!this.tracked.has(e)) return true;
    return false;
  }

  /** 建立新的、更新改過的 */
  sync(): void {
    for (const [e, d] of this.ecs
      .query([Joint, Transform])
      .entities.map((e) => [e, this.ecs.get(e, Joint)!] as const)) {
      const t = this.tracked.get(e);
      if (!t) {
        this.create(e, d);
        continue;
      }
      const geometry = geometryKey(d);
      const settings = settingsKey(d);
      const motor = motorKey(d);
      if (geometry !== t.geometry) {
        this.remove(e);
        this.create(e, d);
      } else if (settings !== t.settings) {
        // 接點、基準照舊，只換限制這些
        const spec: JointSpec = { ...t.spec, ...settingsOf(d) };
        this.remove(e);
        this.build(e, d, spec);
      } else if (motor !== t.motor) {
        t.motor = motor;
        t.spec.motor = motorOf(d);
        applyMotor(t.built, t.spec.kind, t.spec.motor);
        this.host.bodyOf(t.spec.b as Entity)?.wakeUp();
        this.host.motorChanged(e, t.spec.motor);
      }
    }
  }

  /** 剛體要移除了：先拆掉接在它上面的關節 */
  bodyRemoved(body: Entity): void {
    for (const [e, t] of [...this.tracked]) if (t.spec.a === body || t.spec.b === body) this.remove(e);
  }

  remove(e: Entity): void {
    const t = this.tracked.get(e);
    if (!t) return;
    destroyJoint(this.host.world, t.built);
    this.tracked.delete(e);
    this.host.removed(e);
  }

  /** Joint 元件移除 */
  forget(e: Entity): void {
    this.remove(e);
    this.warned.delete(e);
  }

  /** 關節接好了沒有 */
  has(e: Entity): boolean {
    return this.tracked.has(e);
  }

  /** 鉸鏈現在的角度（度，-180～180）、滑軌現在的位移（公尺）；還沒接好或是其他種類時 null */
  value(e: Entity): number | null {
    const t = this.tracked.get(e);
    if (!t) return null;
    const { spec } = t;
    if (spec.kind !== 'hinge' && spec.kind !== 'slider') return null;
    const b = this.pose(spec.b as Entity);
    const a = spec.aux
      ? { p: new THREE.Vector3(...spec.aux.t), q: new THREE.Quaternion(...spec.aux.r) }
      : this.pose(spec.a as Entity);
    if (!a || !b) return null;
    const axis = new THREE.Vector3(...spec.axis);
    if (spec.kind === 'slider') {
      const from = new THREE.Vector3(...spec.anchorA).applyQuaternion(a.q).add(a.p);
      const to = new THREE.Vector3(...spec.anchorB).applyQuaternion(b.q).add(b.p);
      return to.sub(from).dot(axis.applyQuaternion(a.q));
    }
    const rel = a.q.invert().multiply(b.q);
    const angle = (2 * Math.atan2(rel.x * axis.x + rel.y * axis.y + rel.z * axis.z, rel.w)) / RAD;
    return angle > 180 ? angle - 360 : angle < -180 ? angle + 360 : angle;
  }

  clear(): void {
    this.tracked.clear();
    this.warned.clear();
  }

  private warn(e: Entity, message: string): void {
    if (this.warned.get(e) === message) return;
    this.warned.set(e, message);
    log.warn(`實體 ${e} 的關節：${message}`);
  }

  private pose(e: Entity): { p: THREE.Vector3; q: THREE.Quaternion } | null {
    const body = this.host.bodyOf(e);
    if (!body) return null;
    const t = body.translation();
    const r = body.rotation();
    return { p: new THREE.Vector3(t.x, t.y, t.z), q: new THREE.Quaternion(r.x, r.y, r.z, r.w) };
  }

  /** 實體的區域座標 → 附著的剛體的區域座標（body 是 null 時是世界座標） */
  private toBody(e: Entity, body: Entity | null): { q: THREE.Quaternion; point(v: THREE.Vector3): THREE.Vector3 } {
    const world = this.ecs.get(e, Transform)?.worldMatrix ?? new THREE.Matrix4();
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    world.decompose(p, q, s);
    if (body === null) return { q, point: (v) => v.clone().applyMatrix4(world) };
    const bp = new THREE.Vector3();
    const bq = new THREE.Quaternion();
    this.ecs.get(body, Transform)!.worldMatrix.decompose(bp, bq, s);
    bq.invert();
    return {
      q: bq.clone().multiply(q),
      point: (v) => v.clone().applyMatrix4(world).sub(bp).applyQuaternion(bq),
    };
  }

  private create(e: Entity, d: JointData): void {
    const { host } = this;
    const b = host.ownerOf(e);
    if (b === null) return this.warn(e, '自己或祖先沒有剛體（RigidBody），接不起來');
    let target: Entity | null = null;
    if (d.targetEntity !== null) {
      if (!this.ecs.isAlive(d.targetEntity)) return this.warn(e, 'targetEntity 指定的實體已經不在了');
      target = d.targetEntity;
    } else if (d.target) {
      const found = host.resolve(e, d.target);
      if (found === undefined)
        return this.warn(e, `找不到另一邊「${d.target}」（場景檔裡的實體 id）；出現之後會自動接上`);
      target = found;
    }
    if (target !== null && !this.ecs.has(target, Transform)) return this.warn(e, '另一邊沒有 Transform');
    const a = target !== null ? host.ownerOf(target) : null;
    if (a === b) return this.warn(e, '兩邊是同一個剛體');
    // 沒有剛體的碰撞體：關節的「不互相碰撞」管不到它，門會被門柱卡住
    if (!d.collide && a === null && target !== null && this.ecs.has(target, Collider) && TOUCHING.has(d.type))
      this.warn(e, "另一邊只有碰撞體、沒有剛體，兩邊會互相碰撞（可能卡住）：給另一邊加上 RigidBody { type: 'fixed' }");

    const mine = this.toBody(e, b);
    const poseB = this.pose(b)!;
    const poseA = (a !== null ? this.pose(a) : null) ?? { p: new THREE.Vector3(), q: new THREE.Quaternion() };
    const anchorB = mine.point(new THREE.Vector3(d.anchor.x, d.anchor.y, d.anchor.z));
    const axis = new THREE.Vector3(d.axis.x, d.axis.y, d.axis.z);
    if (axis.lengthSq() < 1e-10) axis.set(0, 1, 0);
    axis.normalize().applyQuaternion(mine.q);

    const anchorWorld = anchorB.clone().applyQuaternion(poseB.q).add(poseB.p);
    const invA = poseA.q.clone().invert();
    const auto = d.autoAnchor && d.type !== 'rope' && d.type !== 'spring';
    const targetAnchor = new THREE.Vector3(d.targetAnchor.x, d.targetAnchor.y, d.targetAnchor.z);
    // 另一邊的接點：剛體的區域座標；沒有剛體時是世界座標
    let anchorA: THREE.Vector3;
    if (auto) anchorA = anchorWorld.clone().sub(poseA.p).applyQuaternion(invA);
    else anchorA = target !== null ? this.toBody(target, a).point(targetAnchor) : targetAnchor;

    /** 這一邊的方向 → 另一邊的方向 */
    const relative = invA.clone().multiply(poseB.q);
    const fixedSide = a === null || (host.bodyOf(a)?.isFixed() ?? false);
    const axisInA = axis.clone().applyQuaternion(relative);
    const aligned = axisInA.dot(axis) > 0.99999;
    let kind: JointSpec['kind'] = d.type === 'ball' && d.limited ? 'cone' : d.type;
    let aux: JointSpec['aux'] = null;
    if (a === null || (fixedSide && !aligned && (kind === 'hinge' || kind === 'slider' || kind === 'cone'))) {
      // 固定的基準：沒有另一邊時，一開始的角度就是 0 度
      const at = anchorA.clone().applyQuaternion(poseA.q).add(poseA.p);
      const turn =
        target === null
          ? poseB.q.clone()
          : poseA.q.clone().multiply(new THREE.Quaternion().setFromUnitVectors(axis, axisInA));
      aux = { t: at.toArray() as V3, r: turn.toArray() as Q4 };
      relative.copy(turn).invert().multiply(poseB.q);
      anchorA.set(0, 0, 0);
    } else if (!aligned) {
      if (kind === 'hinge') {
        kind = 'hinge2';
        if (d.limited || d.motor)
          this.warn(e, '兩邊的旋轉不同而且都會動：鉸鏈的角度限制與馬達沒有作用（把兩邊轉成同一個方向就可以）');
      } else if (kind === 'slider')
        return this.warn(e, '兩邊的旋轉不同而且都會動：滑軌接不起來（把兩邊轉成同一個方向）');
    }
    this.build(e, d, {
      kind,
      a: aux ? null : a,
      b,
      aux,
      anchorA: anchorA.toArray() as V3,
      anchorB: anchorB.toArray() as V3,
      frame: relative.toArray() as Q4,
      axis: axis.toArray() as V3,
      ...settingsOf(d),
    });
  }

  private build(e: Entity, d: JointData, spec: JointSpec): void {
    const { host } = this;
    const built = buildJoint(host.rapier, host.world, spec, (x) => host.bodyOf(x as Entity));
    if (!built) return;
    this.tracked.set(e, { spec, built, geometry: geometryKey(d), settings: settingsKey(d), motor: motorKey(d) });
    if (!this.warned.get(e)?.includes('鉸鏈')) this.warned.delete(e);
    host.created(e, spec);
  }
}
