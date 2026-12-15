import type RAPIER from '@dimforge/rapier3d-compat';

/** Rapier 模組（動態載入，見 initRapier） */
export type RapierModule = typeof RAPIER;
import * as THREE from 'three';
import type { Entity, World } from '../ecs';
import { HeightfieldKey, MeshGeometryKey } from '../scene/keys';
import { HierarchyKey, Parent, Transform } from '../scene';
import { updateTransforms } from '../scene/Transform';
import { Collider, RigidBody, type ColliderData, type RigidBodyData } from './components';
import { createLogger } from '../core/Logger';
import {
  BODY_STRIDE,
  type BodySettings,
  type ColliderProps,
  type PhysicsOp,
  type ShapeSpec,
  applySettings,
  descFromSpec,
} from './physicsShapes';
import type { PhysicsRequest, PhysicsResponse } from './physics.worker';

const log = createLogger('physics');

/** 三維向量（{ x, y, z }，Vector3 也可以） */
export interface Vec3 {
  /** X */
  x: number;
  /** Y */
  y: number;
  /** Z */
  z: number;
}

/** 碰撞事件（physics.collisions、physics.onCollision、腳本的 onCollisionEnter） */
export interface CollisionEvent {
  /** 碰撞的其中一個實體 */
  a: Entity;
  /** 碰撞的另一個實體 */
  b: Entity;
  /** true：開始接觸；false：分開 */
  started: boolean;
  /** 其中一方是感應器 */
  sensor: boolean;
}

/** 射線查詢的設定 */
export interface RaycastOptions {
  /** 忽略這個實體（例如射線從角色自己身上發出） */
  exclude?: Entity;
  /** 是否打得到感應器，預設 false */
  includeSensors?: boolean;
  /** 只打這些群組（用 collisionGroups() 產生） */
  groups?: number;
}

/** 射線打到的結果 */
export interface PhysicsHit {
  /** 打到的實體 */
  entity: Entity;
  /** 打到的位置（世界座標） */
  point: THREE.Vector3;
  /** 打到的表面朝外的方向 */
  normal: THREE.Vector3;
  /** 從起點到打到的位置的距離 */
  distance: number;
}

interface BodyTracked {
  body: RAPIER.RigidBody;
  type: RigidBodyData['type'];
  prevPos: THREE.Vector3;
  prevRot: THREE.Quaternion;
  currPos: THREE.Vector3;
  currRot: THREE.Quaternion;
  /** 上一次寫進 Transform 的世界姿態（用來偵測使用者手動搬移） */
  written: { pos: THREE.Vector3; rot: THREE.Quaternion } | null;
}

interface ColliderTracked {
  collider: RAPIER.Collider;
  /** 附著的剛體所屬實體；null 代表沒有剛體（固定碰撞體） */
  owner: Entity | null;
  /** 沒有剛體時，上一次同步的世界矩陣 */
  matrix: THREE.Matrix4 | null;
}

/** 物理在 Worker 裡模擬時的狀態（PhysicsPlugin.create({ worker: true })） */
interface Remote {
  worker: Worker;
  /** 還沒送出的操作（下一步一起送） */
  ops: PhysicsOp[];
  /** 已經做完、還沒送出的步 */
  steps: { ops: PhysicsOp[]; dt: number }[];
  /** 送出、還沒回來 */
  inflight: boolean;
  /** 回來、還沒套用的結果 */
  result: Extract<PhysicsResponse, { type: 'result' }> | null;
  nextId: number;
  /** 每個剛體上次送出的設定、每個碰撞體上次送出的材質（有變才送） */
  settings: Map<Entity, string>;
  props: Map<Entity, string>;
}

const v3 = (v: Vec3): [number, number, number] => [v.x, v.y, v.z];
const q4 = (q: { x: number; y: number; z: number; w: number }): [number, number, number, number] => [
  q.x,
  q.y,
  q.z,
  q.w,
];

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _rot = new THREE.Quaternion();
const _scale = new THREE.Vector3();

/**
 * 物理世界：包裝 Rapier，負責 ECS 與物理之間的同步。
 * 透過 world.requireResource(PhysicsKey) 在系統中取得。
 */
export class Physics {
  /** Rapier 的物理世界（進階用途：關節、角色控制器等） */
  readonly world: RAPIER.World;
  /** 讓畫面在兩次物理更新之間平滑插值 */
  interpolate: boolean;

  private readonly bodies = new Map<Entity, BodyTracked>();
  private readonly colliders = new Map<Entity, ColliderTracked>();
  private readonly colliderOwners = new Map<number, Entity>(); // 碰撞體 handle → 實體
  private readonly eventQueue: RAPIER.EventQueue;
  private readonly listeners = new Set<(event: CollisionEvent) => void>();
  private readonly offs: (() => void)[] = [];
  private _collisions: CollisionEvent[] = [];
  private remote: Remote | null = null;

  /**
   * @param ecs ECS 世界
   * @param options 重力、是否平滑插值
   */
  constructor(
    /** Rapier 模組本身（進階用途：建立關節、角色控制器等） */
    readonly rapier: RapierModule,
    private readonly ecs: World,
    options: {
      /** 重力（公尺／秒²），預設 (0, -9.81, 0) */
      gravity?: Vec3;
      /** 讓畫面在兩次物理更新之間平滑插值，預設開啟 */
      interpolate?: boolean;
      /**
       * 模擬放在這個 Web Worker（已經載入 Rapier，見 physics.worker.ts）；不給時在主執行緒上模擬。
       * 這裡的 Rapier 世界只用來查詢（射線、範圍、速度），姿態由 Worker 的結果更新
       */
      worker?: Worker;
    } = {},
  ) {
    this.world = new rapier.World(options.gravity ?? { x: 0, y: -9.81, z: 0 });
    this.eventQueue = new rapier.EventQueue(true);
    this.interpolate = options.interpolate ?? true;
    if (options.worker) this.attachWorker(options.worker);
    this.offs.push(
      ecs.onRemove(RigidBody, (e) => this.removeBody(e)),
      ecs.onRemove(Collider, (e) => this.removeCollider(e)),
    );
  }

  /** 重力（預設 { x: 0, y: -9.81, z: 0 }） */
  get gravity(): Vec3 {
    return this.world.gravity;
  }

  set gravity(g: Vec3) {
    this.world.gravity = { x: g.x, y: g.y, z: g.z };
    this.op({ op: 'gravity', v: v3(g) });
  }

  /** 模擬是不是在 Web Worker 裡（PhysicsPlugin.create({ worker: true })；Worker 出錯後改回主執行緒時 false） */
  get inWorker(): boolean {
    return this.remote !== null;
  }

  /** 這一幀所有物理更新產生的碰撞事件（每幀開頭清空） */
  get collisions(): readonly CollisionEvent[] {
    return this._collisions;
  }

  /**
   * 監聽碰撞事件（在物理更新後立即呼叫）
   * @param listener 碰撞開始、結束時呼叫
   */
  onCollision(listener: (event: CollisionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ───────── 剛體操作 ─────────

  /**
   * 實體的 Rapier 剛體（進階用途；沒有時是 undefined）
   * @param e 實體
   */
  bodyOf(e: Entity): RAPIER.RigidBody | undefined {
    return this.bodies.get(e)?.body;
  }

  /**
   * 實體的 Rapier 碰撞體（進階用途；沒有時是 undefined）
   * @param e 實體
   */
  colliderOf(e: Entity): RAPIER.Collider | undefined {
    return this.colliders.get(e)?.collider;
  }

  /**
   * 由碰撞體找到所屬實體
   * @param collider Rapier 碰撞體
   */
  entityOf(collider: RAPIER.Collider): Entity | undefined {
    return this.colliderOwners.get(collider.handle);
  }

  /**
   * 施加瞬間衝量（例如跳躍、爆炸）
   * @param e 有剛體的實體
   * @param impulse 衝量（方向 × 大小，公斤·公尺／秒）
   */
  applyImpulse(e: Entity, impulse: Vec3): void {
    this.requireBody(e).applyImpulse(impulse, true);
    this.op({ op: 'impulse', e, v: v3(impulse) });
  }

  /**
   * 施加旋轉的衝量（瞬間轉起來）
   * @param e 有剛體的實體
   * @param impulse 旋轉衝量（繞 x、y、z 軸）
   */
  applyTorqueImpulse(e: Entity, impulse: Vec3): void {
    this.requireBody(e).applyTorqueImpulse(impulse, true);
    this.op({ op: 'torqueImpulse', e, v: v3(impulse) });
  }

  /**
   * 設定移動速度（公尺／秒）
   * @param e 有剛體的實體
   * @param v 速度（公尺／秒）
   */
  setLinearVelocity(e: Entity, v: Vec3): void {
    this.requireBody(e).setLinvel(v, true);
    this.op({ op: 'linvel', e, v: v3(v) });
  }

  /**
   * 目前的移動速度
   * @param e 有剛體的實體
   * @param out 存放結果的向量（省略時建立新的）
   */
  getLinearVelocity(e: Entity, out = new THREE.Vector3()): THREE.Vector3 {
    const v = this.requireBody(e).linvel();
    return out.set(v.x, v.y, v.z);
  }

  /**
   * 設定旋轉速度（弧度／秒）
   * @param e 有剛體的實體
   * @param v 旋轉速度（繞 x、y、z 軸，弧度／秒）
   */
  setAngularVelocity(e: Entity, v: Vec3): void {
    this.requireBody(e).setAngvel(v, true);
    this.op({ op: 'angvel', e, v: v3(v) });
  }

  /**
   * 設定剛體的旋轉（例如讓角色轉向移動方向；不改位置、不重設插值）
   * @param e 有剛體的實體
   * @param rotation 新的旋轉（四元數）
   */
  setRotation(e: Entity, rotation: { x: number; y: number; z: number; w: number }): void {
    this.requireBody(e).setRotation(rotation, true);
    this.op({ op: 'rotation', e, r: q4(rotation) });
  }

  /**
   * 目前的旋轉（剛體的姿態；Worker 模擬時是最近一次的結果）
   * @param e 有剛體的實體
   * @param out 存放結果的四元數（省略時建立新的）
   */
  getRotation(e: Entity, out = new THREE.Quaternion()): THREE.Quaternion {
    const r = this.requireBody(e).rotation();
    return out.set(r.x, r.y, r.z, r.w);
  }

  /**
   * 瞬間移動到指定位置（同時更新 Transform，不會插值拖影）
   * @param e 有剛體的實體
   * @param position 新的位置
   * @param rotation 新的旋轉（四元數）；省略時不變
   */
  teleport(e: Entity, position: Vec3, rotation?: { x: number; y: number; z: number; w: number }): void {
    const t = this.ecs.require(e, Transform);
    const tracked = this.bodies.get(e);
    _pos.set(position.x, position.y, position.z);
    if (rotation) _rot.set(rotation.x, rotation.y, rotation.z, rotation.w);
    else this.worldPose(e, new THREE.Vector3(), _rot);
    this.writeWorldPose(e, t, _pos, _rot);
    if (tracked) {
      tracked.body.setTranslation(_pos, true);
      tracked.body.setRotation(_rot, true);
      this.resetInterpolation(tracked, _pos, _rot);
      this.op({ op: 'pose', e, t: v3(_pos), r: q4(_rot) });
    }
  }

  // ───────── 查詢 ─────────

  /**
   * 射線檢測：回傳最近的命中
   * @param origin 射線起點
   * @param direction 方向（會自動正規化）
   * @param maxDistance 最遠距離
   * @param options 排除的實體、是否打到感應區、只打哪些群組
   */
  raycast(origin: Vec3, direction: Vec3, maxDistance = 1000, options: RaycastOptions = {}): PhysicsHit | null {
    const dir = new THREE.Vector3(direction.x, direction.y, direction.z).normalize();
    const ray = new this.rapier.Ray(origin, dir);
    const exclude = options.exclude !== undefined ? this.bodies.get(options.exclude)?.body : undefined;
    const excludeCollider = options.exclude !== undefined ? this.colliders.get(options.exclude)?.collider : undefined;
    const hit = this.world.castRayAndGetNormal(
      ray,
      maxDistance,
      true,
      options.includeSensors ? undefined : this.rapier.QueryFilterFlags.EXCLUDE_SENSORS,
      options.groups,
      excludeCollider,
      exclude,
    );
    if (!hit) return null;
    const entity = this.colliderOwners.get(hit.collider.handle);
    if (entity === undefined) return null;
    const point = new THREE.Vector3(origin.x, origin.y, origin.z).addScaledVector(dir, hit.timeOfImpact);
    return {
      entity,
      point,
      normal: new THREE.Vector3(hit.normal.x, hit.normal.y, hit.normal.z),
      distance: hit.timeOfImpact,
    };
  }

  /**
   * 找出與球體重疊的所有實體（例如爆炸範圍）
   * @param center 球心
   * @param radius 半徑
   * @param options 是否也算感應區
   */
  overlapSphere(
    center: Vec3,
    radius: number,
    options: {
      /** 也算感應區（sensor 碰撞體），預設不算 */
      includeSensors?: boolean;
    } = {},
  ): Entity[] {
    const found = new Set<Entity>();
    this.world.intersectionsWithShape(
      center,
      { x: 0, y: 0, z: 0, w: 1 },
      new this.rapier.Ball(radius),
      (collider) => {
        const e = this.colliderOwners.get(collider.handle);
        if (e !== undefined) found.add(e);
        return true;
      },
      options.includeSensors ? undefined : this.rapier.QueryFilterFlags.EXCLUDE_SENSORS,
    );
    return [...found];
  }

  // ───────── 每幀流程（由 PhysicsPlugin 呼叫） ─────────

  /** 每幀開頭：清空上一幀的碰撞事件 */
  beginFrame(): void {
    this._collisions = [];
    // Worker 的結果在兩幀之間回來：一開始就套用，這一幀的系統、腳本都看得到碰撞事件
    this.applyRemote();
  }

  /**
   * 重新建立實體的碰撞體（形狀的資料改了，例如地形的高度；下一次 flush 或物理更新時建立）
   * @param e 有 Collider 的實體
   */
  rebuildCollider(e: Entity): void {
    this.removeCollider(e);
  }

  /** 建立新加入的剛體與碰撞體（物理更新前自動呼叫；需要立刻查詢時也可以手動呼叫） */
  flush(): void {
    const ecs = this.ecs;
    const newBodies = ecs.query([RigidBody, Transform]).entities.filter((e) => !this.bodies.has(e));
    const newColliders = ecs.query([Collider, Transform]).entities.filter((e) => !this.colliders.has(e));
    if (newBodies.length === 0 && newColliders.length === 0) return;
    updateTransforms(ecs); // 新實體的世界矩陣可能還沒算過
    for (const e of newBodies) this.createBody(e);
    for (const e of ecs.query([Collider, Transform]).entities) if (!this.colliders.has(e)) this.createCollider(e);
    // 讓射線、範圍查詢立刻找得到剛建立的物件（不必等下一次物理更新）
    this.world.propagateModifiedBodyPositionsToColliders();
    this.world.updateSceneQueries();
  }

  /**
   * 推進一步物理模擬
   * @param dt 步長（秒）
   */
  step(dt: number): void {
    if (this.remote) {
      // Worker：先套用上次回來的結果，再把這一步的操作記下來（送出在 pump）
      this.applyRemote();
      this.flush();
      this.syncToPhysics();
      const r = this.remote;
      if (r) {
        r.steps.push({ ops: r.ops, dt });
        r.ops = [];
        this.pump();
        // 查詢用的世界：運動學、固定剛體搬過了
        this.world.propagateModifiedBodyPositionsToColliders();
        this.world.updateSceneQueries();
        return;
      }
    }
    this.flush();
    this.syncToPhysics();
    this.world.timestep = dt;
    this.world.step(this.eventQueue);
    this.syncFromPhysics();
    this.dispatchEvents();
  }

  /**
   * 把剛體姿態寫回 Transform（有插值時依 alpha 平滑）
   * @param alpha 插值比例 0~1（上一步到這一步之間的位置）
   */
  writeTransforms(alpha: number): void {
    if (this.remote) {
      this.applyRemote();
      this.pump();
    }
    const a = this.interpolate ? alpha : 1;
    for (const [e, t] of this.bodies) {
      if (t.type !== 'dynamic') continue;
      const transform = this.ecs.get(e, Transform);
      if (!transform) continue;
      _pos.lerpVectors(t.prevPos, t.currPos, a);
      _rot.slerpQuaternions(t.prevRot, t.currRot, a);
      this.writeWorldPose(e, transform, _pos, _rot);
      if (!t.written) t.written = { pos: new THREE.Vector3(), rot: new THREE.Quaternion() };
      t.written.pos.copy(_pos);
      t.written.rot.copy(_rot);
    }
  }

  /** 除錯用線段資料 */
  debugBuffers(): { vertices: Float32Array; colors: Float32Array } {
    return this.world.debugRender();
  }

  /** 釋放物理世界 */
  dispose(): void {
    if (this.remote) {
      this.remote.worker.postMessage({ type: 'close' } satisfies PhysicsRequest);
      this.remote = null;
    }
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.listeners.clear();
    this.bodies.clear();
    this.colliders.clear();
    this.colliderOwners.clear();
    this.eventQueue.free();
    this.world.free();
  }

  // ───────── 內部：建立與移除 ─────────

  private createBody(e: Entity): void {
    const data = this.ecs.get(e, RigidBody)!;
    const pos = new THREE.Vector3();
    const rot = new THREE.Quaternion();
    this.worldPose(e, pos, rot);
    const desc =
      data.type === 'fixed'
        ? this.rapier.RigidBodyDesc.fixed()
        : data.type === 'kinematic'
          ? this.rapier.RigidBodyDesc.kinematicPositionBased()
          : this.rapier.RigidBodyDesc.dynamic();
    desc.setTranslation(pos.x, pos.y, pos.z).setRotation(rot);
    const body = this.world.createRigidBody(desc);
    const tracked: BodyTracked = {
      body,
      type: data.type,
      prevPos: pos.clone(),
      prevRot: rot.clone(),
      currPos: pos.clone(),
      currRot: rot.clone(),
      written: null,
    };
    this.bodies.set(e, tracked);
    this.applyBodySettings(body, data);
    if (this.remote) {
      const settings = bodySettings(data);
      this.remote.settings.set(e, JSON.stringify(settings));
      this.op({ op: 'body', e, type: data.type, t: v3(pos), r: q4(rot), settings });
    }

    // 原本沒有剛體、自己成了固定碰撞體的子孫碰撞體 → 重新建立以附著到新剛體
    const reattach = (target: Entity) => {
      const c = this.colliders.get(target);
      if (c && c.owner === null) this.removeCollider(target);
    };
    reattach(e);
    this.ecs.getResource(HierarchyKey)?.forEachDescendant(e, reattach);
  }

  private applyBodySettings(body: RAPIER.RigidBody, d: RigidBodyData): void {
    applySettings(body, bodySettings(d));
  }

  private createCollider(e: Entity): void {
    const data = this.ecs.get(e, Collider)!;
    const transform = this.ecs.get(e, Transform)!;
    transform.worldMatrix.decompose(_pos, _rot, _scale);

    // 找到最近的剛體（自己或祖先）
    let owner: Entity | null = null;
    for (let cur: Entity | null = e; cur !== null; cur = this.parentOf(cur)) {
      if (this.bodies.has(cur)) {
        owner = cur;
        break;
      }
    }

    // 地形的高度場還沒載入：先不建立（載入後地形會呼叫 rebuildCollider，或下一次 flush 再試）
    if (data.shape === 'heightfield' && !data.heightfield && !this.ecs.getResource(HeightfieldKey)?.heightfieldOf(e))
      return;
    const spec = this.shapeSpec(e, data, _scale);
    const desc = spec && descFromSpec(this.rapier, spec);
    if (!spec || !desc) {
      log.warn(`實體 ${e} 的碰撞形狀無法建立（${data.shape}），已略過`);
      return;
    }

    // 相對位置：附著剛體時相對於剛體，否則為世界座標
    const offset = new THREE.Vector3(data.offset.x, data.offset.y, data.offset.z)
      .multiply(_scale)
      .applyQuaternion(_rot);
    const worldPos = _pos.clone().add(offset);
    const worldRot = _rot.clone();
    let placePos = worldPos;
    let placeRot = worldRot;
    if (owner !== null) {
      const body = this.bodies.get(owner)!.body;
      const bt = body.translation();
      const br = body.rotation();
      const invBodyRot = new THREE.Quaternion(br.x, br.y, br.z, br.w).invert();
      placePos = worldPos.sub(new THREE.Vector3(bt.x, bt.y, bt.z)).applyQuaternion(invBodyRot);
      placeRot = invBodyRot.multiply(worldRot);
    }
    desc.setTranslation(placePos.x, placePos.y, placePos.z).setRotation(placeRot);
    desc
      .setFriction(data.friction)
      .setRestitution(data.restitution)
      .setDensity(data.density)
      .setSensor(data.sensor)
      .setCollisionGroups(data.groups)
      .setActiveEvents(data.events ? this.rapier.ActiveEvents.COLLISION_EVENTS : this.rapier.ActiveEvents.NONE);
    // 讓感應器也能偵測到固定、運動學物體
    if (data.sensor) desc.setActiveCollisionTypes(this.rapier.ActiveCollisionTypes.ALL);

    const parentBody = owner !== null ? this.bodies.get(owner)!.body : undefined;
    const collider = this.world.createCollider(desc, parentBody);
    this.colliders.set(e, { collider, owner, matrix: owner === null ? transform.worldMatrix.clone() : null });
    this.colliderOwners.set(collider.handle, e);
    if (this.remote) {
      const props = colliderProps(data);
      this.remote.props.set(e, JSON.stringify(props));
      this.op({ op: 'collider', e, owner, shape: spec, t: v3(placePos), r: q4(placeRot), props, events: data.events });
    }
  }

  /** 碰撞形狀的描述（已經乘上縮放；主執行緒和 Worker 都用它建立形狀） */
  private shapeSpec(e: Entity, d: ColliderData, scale: THREE.Vector3): ShapeSpec | null {
    const sx = Math.abs(scale.x),
      sy = Math.abs(scale.y),
      sz = Math.abs(scale.z);
    const radial = Math.max(sx, sz);
    switch (d.shape) {
      case 'box':
        return { kind: 'cuboid', hx: d.halfExtents.x * sx, hy: d.halfExtents.y * sy, hz: d.halfExtents.z * sz };
      case 'sphere':
        return { kind: 'ball', radius: d.radius * Math.max(sx, sy, sz) };
      case 'capsule':
      case 'cylinder':
      case 'cone':
        return { kind: d.shape, halfHeight: d.halfHeight * sy, radius: d.radius * radial };
      case 'convexHull':
      case 'trimesh': {
        // 沒有指定幾何：用同一實體的網格（由繪製外掛提供；網格用描述時是一份暫時的幾何）
        const found = d.geometry
          ? { geometry: d.geometry, temporary: false }
          : (this.ecs.getResource(MeshGeometryKey)?.geometryOf(e) ?? null);
        if (!found) return null;
        const geometry = found.geometry;
        const temporary = found.temporary ? geometry : null;
        const position = geometry.getAttribute('position');
        const vertices = new Float32Array(position.count * 3);
        for (let i = 0; i < position.count; i++) {
          vertices[i * 3] = position.getX(i) * scale.x;
          vertices[i * 3 + 1] = position.getY(i) * scale.y;
          vertices[i * 3 + 2] = position.getZ(i) * scale.z;
        }
        const index = geometry.getIndex();
        const indices = index
          ? new Uint32Array(index.array)
          : Uint32Array.from({ length: position.count }, (_, i) => i);
        temporary?.dispose();
        if (d.shape === 'convexHull') return { kind: 'convexHull', vertices };
        return { kind: 'trimesh', vertices, indices };
      }
      case 'heightfield': {
        const hf = d.heightfield ?? this.ecs.getResource(HeightfieldKey)?.heightfieldOf(e) ?? null;
        if (!hf || hf.cols < 2 || hf.rows < 2) return null;
        // 有洞：Rapier 的高度場不能挖洞，改用三角形網格（洞的格子不放三角形；對角線和地形一樣）
        if (hf.holes) {
          const { cols, rows } = hf;
          const cx = hf.sizeX / (cols - 1);
          const cz = hf.sizeZ / (rows - 1);
          const vertices = new Float32Array(cols * rows * 3);
          for (let r = 0; r < rows; r++)
            for (let c = 0; c < cols; c++) {
              const i = (r * cols + c) * 3;
              vertices[i] = (-hf.sizeX / 2 + c * cx) * sx;
              vertices[i + 1] = hf.data[r * cols + c] * sy;
              vertices[i + 2] = (-hf.sizeZ / 2 + r * cz) * sz;
            }
          const tris: number[] = [];
          for (let r = 0; r < rows - 1; r++)
            for (let c = 0; c < cols - 1; c++) {
              const k = (r * (cols - 1) + c) * 2;
              const a = r * cols + c;
              const b = a + 1;
              const cc = a + cols;
              const dd = cc + 1;
              // 朝上（逆時針，從上往下看）；每個三角形各自判斷是不是洞
              if (!hf.holes[k]) tris.push(a, cc, dd);
              if (!hf.holes[k + 1]) tris.push(a, dd, b);
            }
          return { kind: 'trimesh', vertices, indices: new Uint32Array(tris) };
        }
        // Rapier：矩陣是行優先（column-major），列是 z、欄是 x，範圍是以原點為中心的 scale.x × scale.z
        const { cols, rows } = hf;
        const heights = new Float32Array(cols * rows);
        for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) heights[c * rows + r] = hf.data[r * cols + c];
        return {
          kind: 'heightfield',
          nrows: rows - 1,
          ncols: cols - 1,
          heights,
          scale: { x: hf.sizeX * sx, y: sy, z: hf.sizeZ * sz },
        };
      }
    }
  }

  private removeBody(e: Entity): void {
    const t = this.bodies.get(e);
    if (!t) return;
    // 移除剛體會一併移除附著的碰撞體：清掉紀錄，之後若碰撞元件還在會重新建立成固定碰撞體
    for (const [ce, c] of [...this.colliders]) {
      if (c.owner === e) {
        this.colliderOwners.delete(c.collider.handle);
        this.colliders.delete(ce);
      }
    }
    this.world.removeRigidBody(t.body);
    this.bodies.delete(e);
    this.remote?.settings.delete(e);
    this.op({ op: 'removeBody', e });
  }

  private removeCollider(e: Entity): void {
    const c = this.colliders.get(e);
    if (!c) return;
    this.colliderOwners.delete(c.collider.handle);
    this.world.removeCollider(c.collider, true);
    this.colliders.delete(e);
    this.remote?.props.delete(e);
    this.op({ op: 'removeCollider', e });
  }

  // ───────── 內部：同步 ─────────

  private syncToPhysics(): void {
    for (const [e, t] of this.bodies) {
      const data = this.ecs.get(e, RigidBody);
      if (!data) continue;
      this.applyBodySettings(t.body, data);
      const remote = this.remote;
      if (remote) {
        const settings = bodySettings(data);
        const key = JSON.stringify(settings);
        if (remote.settings.get(e) !== key) {
          remote.settings.set(e, key);
          this.op({ op: 'settings', e, settings });
        }
      }
      this.worldPose(e, _pos, _rot);
      if (t.type === 'kinematic') {
        if (remote) {
          // 查詢用的世界不模擬：直接搬到目標
          t.body.setTranslation(_pos, false);
          t.body.setRotation(_rot, false);
          this.op({ op: 'kinematic', e, t: v3(_pos), r: q4(_rot) });
        } else {
          t.body.setNextKinematicTranslation(_pos);
          t.body.setNextKinematicRotation(_rot);
        }
      } else if (t.type === 'fixed') {
        const p = t.body.translation();
        const r = t.body.rotation();
        if (!nearPos(_pos, p) || !nearRot(_rot, r)) {
          t.body.setTranslation(_pos, true);
          t.body.setRotation(_rot, true);
          this.op({ op: 'pose', e, t: v3(_pos), r: q4(_rot) });
        }
      } else if (t.written && (!nearPos(_pos, t.written.pos) || !nearRot(_rot, t.written.rot))) {
        // 使用者手動改了動態剛體的 Transform → 搬過去
        t.body.setTranslation(_pos, true);
        t.body.setRotation(_rot, true);
        this.resetInterpolation(t, _pos, _rot);
        this.op({ op: 'pose', e, t: v3(_pos), r: q4(_rot) });
      }
    }
    for (const [e, c] of this.colliders) {
      const data = this.ecs.get(e, Collider);
      if (!data) continue;
      c.collider.setFriction(data.friction);
      c.collider.setRestitution(data.restitution);
      if (c.collider.density() !== data.density) c.collider.setDensity(data.density);
      c.collider.setSensor(data.sensor);
      c.collider.setCollisionGroups(data.groups);
      if (this.remote) {
        const props = colliderProps(data);
        const key = JSON.stringify(props);
        if (this.remote.props.get(e) !== key) {
          this.remote.props.set(e, key);
          this.op({ op: 'props', e, props });
        }
      }
      // 沒有剛體的碰撞體：Transform 變了就跟著搬
      const t = this.ecs.get(e, Transform);
      if (c.matrix && t && !c.matrix.equals(t.worldMatrix)) {
        c.matrix.copy(t.worldMatrix);
        t.worldMatrix.decompose(_pos, _rot, _scale);
        const o = new THREE.Vector3(data.offset.x, data.offset.y, data.offset.z).multiply(_scale).applyQuaternion(_rot);
        c.collider.setTranslation(_pos.add(o));
        c.collider.setRotation(_rot);
        this.op({ op: 'colliderPose', e, t: v3(_pos), r: q4(_rot) });
      }
    }
  }

  private syncFromPhysics(): void {
    for (const t of this.bodies.values()) {
      t.prevPos.copy(t.currPos);
      t.prevRot.copy(t.currRot);
      const p = t.body.translation();
      const r = t.body.rotation();
      t.currPos.set(p.x, p.y, p.z);
      t.currRot.set(r.x, r.y, r.z, r.w);
    }
  }

  private dispatchEvents(): void {
    const events: CollisionEvent[] = [];
    this.eventQueue.drainCollisionEvents((h1, h2, started) => {
      const a = this.colliderOwners.get(h1);
      const b = this.colliderOwners.get(h2);
      if (a === undefined || b === undefined) return;
      const c1 = this.world.getCollider(h1);
      const c2 = this.world.getCollider(h2);
      events.push({ a, b, started, sensor: (c1?.isSensor() ?? false) || (c2?.isSensor() ?? false) });
    });
    // 先收集再分派：回呼裡銷毀實體不會影響後續事件
    if (events.length === 0) return;
    // 複製一次監聽者（回呼裡可以取消監聽），不要每個事件都複製
    const listeners = [...this.listeners];
    for (const ev of events) {
      this._collisions.push(ev);
      for (const listener of listeners) listener(ev);
    }
  }

  // ───────── 內部：Worker ─────────

  /** 記一個要送給 Worker 的操作（在主執行緒上模擬時不用） */
  private op(o: PhysicsOp): void {
    this.remote?.ops.push(o);
  }

  private attachWorker(worker: Worker): void {
    const remote: Remote = {
      worker,
      ops: [],
      steps: [],
      inflight: false,
      result: null,
      nextId: 0,
      settings: new Map(),
      props: new Map(),
    };
    this.remote = remote;
    worker.addEventListener('message', (e: MessageEvent<PhysicsResponse>) => {
      if (this.remote !== remote) return;
      const msg = e.data;
      if (msg.type === 'result') {
        remote.inflight = false;
        remote.result = msg;
      } else if (msg.type === 'error') this.detachWorker(msg.message);
    });
    worker.addEventListener('error', (e) => {
      e.preventDefault();
      if (this.remote === remote) this.detachWorker(e.message || 'Worker 錯誤');
    });
  }

  /**
   * Worker 出錯：改在主執行緒上模擬。查詢用的世界結構和 Worker 一樣、姿態是最近一次的結果，
   * 直接拿來繼續模擬（還沒送出的施力會遺失）
   */
  private detachWorker(why: string): void {
    const remote = this.remote;
    if (!remote) return;
    this.remote = null;
    remote.worker.terminate();
    log.warn(`物理的 Worker 出錯，改在主執行緒上模擬：${why}`);
  }

  /** 把做完的步送給 Worker（上一批還沒回來時先等） */
  private pump(): void {
    const r = this.remote;
    if (!r || r.inflight || r.steps.length === 0) return;
    const msg: PhysicsRequest = { type: 'steps', id: ++r.nextId, steps: r.steps };
    r.steps = [];
    r.inflight = true;
    r.worker.postMessage(msg);
  }

  /** 套用 Worker 回來的結果：動態剛體的姿態、速度（查詢用的世界也更新）、碰撞事件 */
  private applyRemote(): void {
    const r = this.remote;
    const res = r?.result;
    if (!r || !res) return;
    r.result = null;
    const b = res.bodies;
    for (let o = 0; o < b.length; o += BODY_STRIDE) {
      const t = this.bodies.get(b[o] as Entity);
      if (t?.type !== 'dynamic') continue;
      t.currPos.set(b[o + 1], b[o + 2], b[o + 3]);
      t.currRot.set(b[o + 4], b[o + 5], b[o + 6], b[o + 7]);
      t.prevPos.set(b[o + 14], b[o + 15], b[o + 16]);
      t.prevRot.set(b[o + 17], b[o + 18], b[o + 19], b[o + 20]);
      t.body.setTranslation(t.currPos, false);
      t.body.setRotation(t.currRot, false);
      t.body.setLinvel({ x: b[o + 8], y: b[o + 9], z: b[o + 10] }, false);
      t.body.setAngvel({ x: b[o + 11], y: b[o + 12], z: b[o + 13] }, false);
    }
    this.world.propagateModifiedBodyPositionsToColliders();
    this.world.updateSceneQueries();
    const events: CollisionEvent[] = [];
    const ev = res.events;
    for (let i = 0; i < ev.length; i += 4) {
      const a = ev[i] as Entity;
      const bb = ev[i + 1] as Entity;
      // 結果回來之前已經移除的實體：不送
      if (!this.ecs.isAlive(a) || !this.ecs.isAlive(bb)) continue;
      events.push({ a, b: bb, started: ev[i + 2] === 1, sensor: ev[i + 3] === 1 });
    }
    if (events.length === 0) return;
    const listeners = [...this.listeners];
    for (const e of events) {
      this._collisions.push(e);
      for (const listener of listeners) listener(e);
    }
  }

  private resetInterpolation(t: BodyTracked, pos: THREE.Vector3, rot: THREE.Quaternion): void {
    t.prevPos.copy(pos);
    t.currPos.copy(pos);
    t.prevRot.copy(rot);
    t.currRot.copy(rot);
    t.written = { pos: pos.clone(), rot: rot.clone() };
  }

  private requireBody(e: Entity): RAPIER.RigidBody {
    this.flush();
    const body = this.bodies.get(e)?.body;
    if (!body) throw new Error(`實體 ${e} 沒有剛體`);
    return body;
  }

  private parentOf(e: Entity): Entity | null {
    const p = this.ecs.get(e, Parent);
    return p && this.ecs.isAlive(p.entity) ? p.entity : null;
  }

  /** 由 Transform 算出世界位置與旋轉（父節點用它已算好的世界矩陣） */
  private worldPose(e: Entity, pos: THREE.Vector3, rot: THREE.Quaternion): void {
    const t = this.ecs.get(e, Transform)!;
    const parent = this.parentOf(e);
    const pt = parent !== null ? this.ecs.get(parent, Transform) : undefined;
    if (!pt) {
      pos.copy(t.position);
      rot.copy(t.rotation);
      return;
    }
    _m.compose(t.position, t.rotation, t.scale).premultiply(pt.worldMatrix);
    _m.decompose(pos, rot, _scale);
  }

  /** 把世界姿態寫回 Transform（有父節點時換算成區域座標，保留原本的縮放） */
  private writeWorldPose(
    e: Entity,
    t: { position: THREE.Vector3; rotation: THREE.Quaternion; scale: THREE.Vector3 },
    pos: THREE.Vector3,
    rot: THREE.Quaternion,
  ): void {
    const parent = this.parentOf(e);
    const pt = parent !== null ? this.ecs.get(parent, Transform) : undefined;
    if (!pt) {
      t.position.copy(pos);
      t.rotation.copy(rot);
      return;
    }
    _m.compose(pos, rot, _scale.set(1, 1, 1));
    _m2.copy(pt.worldMatrix).invert().multiply(_m);
    const keepScale = t.scale.clone();
    _m2.decompose(t.position, t.rotation, _scale);
    t.scale.copy(keepScale);
  }
}

function bodySettings(d: RigidBodyData): BodySettings {
  return {
    linearDamping: d.linearDamping,
    angularDamping: d.angularDamping,
    gravityScale: d.gravityScale,
    ccd: d.ccd,
    rotations: [d.rotations.x, d.rotations.y, d.rotations.z],
    canSleep: d.canSleep,
  };
}

function colliderProps(d: ColliderData): ColliderProps {
  return { friction: d.friction, restitution: d.restitution, density: d.density, sensor: d.sensor, groups: d.groups };
}

function nearPos(a: THREE.Vector3, b: Vec3): boolean {
  return Math.abs(a.x - b.x) < 1e-5 && Math.abs(a.y - b.y) < 1e-5 && Math.abs(a.z - b.z) < 1e-5;
}

function nearRot(a: THREE.Quaternion, b: { x: number; y: number; z: number; w: number }): boolean {
  return Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w) > 1 - 1e-6;
}
