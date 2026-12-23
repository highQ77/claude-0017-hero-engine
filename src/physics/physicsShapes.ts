/**
 * 碰撞形狀的描述（可以傳給 Web Worker 的純資料）與從描述建立 Rapier 的 ColliderDesc。
 * 主執行緒（Physics.ts）和物理的 Worker（physics.worker.ts）用同一份，建出來的形狀一樣。
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import type { JointSpec, MotorSpec } from './joints';

/** 碰撞形狀（已經乘上縮放） */
export type ShapeSpec =
  | { kind: 'cuboid'; hx: number; hy: number; hz: number }
  | { kind: 'ball'; radius: number }
  | { kind: 'capsule' | 'cylinder' | 'cone'; halfHeight: number; radius: number }
  | { kind: 'convexHull'; vertices: Float32Array }
  | { kind: 'trimesh'; vertices: Float32Array; indices: Uint32Array }
  | {
      kind: 'heightfield';
      nrows: number;
      ncols: number;
      /** 行優先（column-major） */
      heights: Float32Array;
      scale: { x: number; y: number; z: number };
    };

/** 依描述建立 Rapier 的碰撞形狀（凸包算不出來時 null） */
export function descFromSpec(rapier: typeof RAPIER, s: ShapeSpec): RAPIER.ColliderDesc | null {
  switch (s.kind) {
    case 'cuboid':
      return rapier.ColliderDesc.cuboid(s.hx, s.hy, s.hz);
    case 'ball':
      return rapier.ColliderDesc.ball(s.radius);
    case 'capsule':
      return rapier.ColliderDesc.capsule(s.halfHeight, s.radius);
    case 'cylinder':
      return rapier.ColliderDesc.cylinder(s.halfHeight, s.radius);
    case 'cone':
      return rapier.ColliderDesc.cone(s.halfHeight, s.radius);
    case 'convexHull':
      return rapier.ColliderDesc.convexHull(s.vertices);
    case 'trimesh':
      return rapier.ColliderDesc.trimesh(s.vertices, s.indices);
    case 'heightfield':
      return rapier.ColliderDesc.heightfield(
        s.nrows,
        s.ncols,
        s.heights,
        s.scale,
        rapier.HeightFieldFlags.FIX_INTERNAL_EDGES,
      );
  }
}

/** 剛體的設定（RigidBody 元件裡和模擬有關的部分） */
export interface BodySettings {
  linearDamping: number;
  angularDamping: number;
  gravityScale: number;
  ccd: boolean;
  rotations: [boolean, boolean, boolean];
  canSleep: boolean;
}

/** 套用剛體的設定 */
export function applySettings(body: RAPIER.RigidBody, d: BodySettings): void {
  body.setLinearDamping(d.linearDamping);
  body.setAngularDamping(d.angularDamping);
  body.setGravityScale(d.gravityScale, false);
  body.enableCcd(d.ccd);
  body.setEnabledRotations(d.rotations[0], d.rotations[1], d.rotations[2], false);
  if (!d.canSleep && body.isSleeping()) body.wakeUp();
}

/** 碰撞體的材質與過濾（每步都可能改） */
export interface ColliderProps {
  friction: number;
  restitution: number;
  density: number;
  sensor: boolean;
  /** 碰撞群組（會不會接觸、有沒有事件） */
  groups: number;
  /** 推開的群組（不在裡面的只偵測） */
  solverGroups: number;
  /** 合併規則（RAPIER.CoefficientCombineRule） */
  frictionRule: number;
  restitutionRule: number;
}

/** 兩份材質與過濾一樣嗎 */
export const sameProps = (a: ColliderProps, b: ColliderProps): boolean =>
  a.friction === b.friction &&
  a.restitution === b.restitution &&
  a.density === b.density &&
  a.sensor === b.sensor &&
  a.groups === b.groups &&
  a.solverGroups === b.solverGroups &&
  a.frictionRule === b.frictionRule &&
  a.restitutionRule === b.restitutionRule;

/** 把材質與過濾放進還沒建立的碰撞體 */
export function describeProps(desc: RAPIER.ColliderDesc, p: ColliderProps): RAPIER.ColliderDesc {
  return desc
    .setFriction(p.friction)
    .setRestitution(p.restitution)
    .setDensity(p.density)
    .setSensor(p.sensor)
    .setCollisionGroups(p.groups)
    .setSolverGroups(p.solverGroups)
    .setFrictionCombineRule(p.frictionRule)
    .setRestitutionCombineRule(p.restitutionRule);
}

/**
 * 套用到已經建立的碰撞體（不重建）；同時叫醒它自己與碰到它的剛體：
 * 靜止的箱子下面的地板變滑、變成不碰撞時，箱子才會滑走、掉下去
 */
export function applyProps(world: RAPIER.World, c: RAPIER.Collider, p: ColliderProps): void {
  // 先收集再叫醒：contactPairsWith 執行中不能改世界
  const wake = [c.parent()];
  world.contactPairsWith(c, (other) => wake.push(other.parent()));
  c.setFriction(p.friction);
  c.setRestitution(p.restitution);
  if (c.density() !== p.density) c.setDensity(p.density);
  c.setSensor(p.sensor);
  c.setFrictionCombineRule(p.frictionRule);
  c.setRestitutionCombineRule(p.restitutionRule);
  c.setCollisionGroups(p.groups);
  c.setSolverGroups(p.solverGroups);
  for (const body of wake) if (body?.isSleeping()) body.wakeUp();
}

type V3 = [number, number, number];
type Q4 = [number, number, number, number];

/**
 * 主執行緒送給物理 Worker 的操作（照順序套用；實體編號當 id）
 */
export type PhysicsOp =
  | { op: 'gravity'; v: V3 }
  | { op: 'body'; e: number; type: 'dynamic' | 'kinematic' | 'fixed'; t: V3; r: Q4; settings: BodySettings }
  | { op: 'settings'; e: number; settings: BodySettings }
  | {
      op: 'collider';
      e: number;
      /** 附著的剛體（實體）；null：固定碰撞體 */
      owner: number | null;
      shape: ShapeSpec;
      /** 附著剛體時相對於剛體，否則是世界座標 */
      t: V3;
      r: Q4;
      props: ColliderProps;
      events: boolean;
    }
  | { op: 'props'; e: number; props: ColliderProps }
  | { op: 'colliderPose'; e: number; t: V3; r: Q4 }
  | { op: 'removeBody'; e: number }
  | { op: 'removeCollider'; e: number }
  /** 關節（e 是 Joint 元件的實體） */
  | { op: 'joint'; e: number; spec: JointSpec }
  | { op: 'motor'; e: number; motor: MotorSpec | null }
  | { op: 'removeJoint'; e: number }
  /** 直接搬（teleport、固定剛體移動、手動改動態剛體的 Transform） */
  | { op: 'pose'; e: number; t: V3; r: Q4 }
  /** 只轉（例如 AI 轉向移動方向） */
  | { op: 'rotation'; e: number; r: Q4 }
  /** 運動學剛體下一步的目標 */
  | { op: 'kinematic'; e: number; t: V3; r: Q4 }
  | { op: 'impulse' | 'torqueImpulse' | 'linvel' | 'angvel'; e: number; v: V3 };

/** 每個動態剛體的結果在 Float32Array 裡占幾個數字 */
export const BODY_STRIDE = 21;
/*
 * [實體, 位置 xyz, 旋轉 xyzw, 速度 xyz, 角速度 xyz, 上一步的位置 xyz, 上一步的旋轉 xyzw]
 *  0      1–3      4–7        8–10     11–13      14–16              17–20
 */
