import * as THREE from 'three';
import type { Entity, World } from '../ecs';
import { createLogger } from '../core/Logger';
import { AssetsKey } from '../assets/keys';
import { Model } from '../assets/Model';
import { Collider, Joint, RigidBody } from '../physics/components';
import { PhysicsKey } from '../physics/keys';
import type { Physics, Vec3 } from '../physics/Physics';
import { collisionGroups } from '../physics/components';
import { SceneObject } from '../render/components';
import { HierarchyKey } from '../scene';
import { Transform, updateTransforms } from '../scene/Transform';
import { autoRagdoll } from './autoRagdoll';
import { Ragdoll, type RagdollData, RagdollPart } from './components';
import { bonesOf, modelMatrix } from './pose';
import { type RagdollBone, type RagdollFile, loadRagdollFile } from './ragdollFile';

const log = createLogger('ragdoll');

interface Pose {
  p: THREE.Vector3;
  q: THREE.Quaternion;
}

interface Part {
  def: RagdollBone;
  node: THREE.Object3D;
  /** 剛體的實體 */
  body: Entity;
  /** rest 的四元數 */
  rest: THREE.Quaternion;
}

interface State {
  object: THREE.Object3D;
  /** 所有的骨頭（父在前） */
  bones: THREE.Bone[];
  /** 動畫算出來的姿勢：下一幀動畫更新前放回去，動畫不會看到物理的姿勢 */
  animated: Pose[];
  /** animated 是不是這一幀的（骨頭上現在是我們寫的姿勢） */
  overridden: boolean;
  /** 變成布娃娃那一刻的姿勢（沒有對應到的骨頭停在這裡）；恢復時是最後的姿勢 */
  frozen: Pose[];
  parts: Part[];
  /** 正在混回動畫：還剩幾秒 */
  blendLeft: number;
  blendTotal: number;
  /** 關掉視錐剔除的網格（骨頭離開原本的範圍時不會消失） */
  culled: THREE.Object3D[];
  /** 角色自己的碰撞體、剛體原本的值 */
  restore: (() => void)[];
}

interface Pending {
  impulse: Vec3;
  bone?: string;
}

const capture = (bones: readonly THREE.Object3D[]): Pose[] =>
  bones.map((b) => ({ p: b.position.clone(), q: b.quaternion.clone() }));
const store = (bones: readonly THREE.Object3D[], poses: Pose[]) =>
  bones.forEach((b, i) => {
    poses[i].p.copy(b.position);
    poses[i].q.copy(b.quaternion);
  });
const apply = (bones: readonly THREE.Object3D[], poses: readonly Pose[]) =>
  bones.forEach((b, i) => {
    b.position.copy(poses[i].p);
    b.quaternion.copy(poses[i].q);
  });

const Y = new THREE.Vector3(0, 1, 0);

/**
 * 布娃娃的控制（RagdollPlugin 建立）：看 Ragdoll 的 active，建立與移除每一段的剛體，每幀把物理的姿勢寫回骨頭。
 * 每一段是一般的實體（RigidBody、Collider、Joint），所以碰撞事件、射線、碰撞層、Worker 模式都照常有效。
 */
export class Ragdolls {
  private readonly states = new Map<Entity, State>();
  private readonly files = new Map<Entity, { src: string; url: string; file: RagdollFile | null }>();
  private readonly impulses = new Map<Entity, Pending[]>();
  private readonly off: () => void;

  /**
   * @param world ECS 世界
   */
  constructor(private readonly world: World) {
    this.off = world.onRemove(Ragdoll, (e) => this.drop(e));
  }

  /**
   * 推一下布娃娃（被打飛、爆炸）；同一幀剛設定 active 時會等建立好再推
   * @param e 有 Ragdoll 的實體
   * @param impulse 衝量（方向 × 大小，公斤·公尺／秒；整個人約 70 公斤）
   * @param bone 推哪一根骨頭；省略時依質量分給全身
   */
  applyImpulse(e: Entity, impulse: Vec3, bone?: string): void {
    const state = this.states.get(e);
    if (state?.parts.length) this.push(state, { impulse, bone });
    else {
      const list = this.impulses.get(e) ?? [];
      list.push({ impulse: { x: impulse.x, y: impulse.y, z: impulse.z }, bone });
      this.impulses.set(e, list);
    }
  }

  /**
   * 每一段的剛體實體（骨頭名稱 → 實體）；不是布娃娃時是空的
   * @param e 有 Ragdoll 的實體
   */
  partsOf(e: Entity): ReadonlyMap<string, Entity> {
    return new Map(this.states.get(e)?.parts.map((p) => [p.def.bone, p.body]));
  }

  /** 動畫更新之前：骨頭放回動畫的姿勢 */
  beforeAnimation(): void {
    for (const s of this.states.values()) {
      if (!s.overridden) continue;
      apply(s.bones, s.animated);
      s.overridden = false;
    }
  }

  /**
   * 動畫、物理、Transform 都更新之後：開始、結束布娃娃，寫骨頭
   * @param delta 這一幀的時間（秒）
   */
  update(delta: number): void {
    const { world } = this;
    for (const e of [...world.query([Ragdoll, SceneObject, Transform]).entities]) {
      const data = world.get(e, Ragdoll)!;
      const object = world.get(e, SceneObject)!.object;
      let s = this.states.get(e);
      // 換了模型：重來
      if (s && s.object !== object) {
        this.end(e, s);
        s = undefined;
      }
      if (data.active && !s?.parts.length && object) s = this.start(e, data, object, s) ?? s;
      if (!s) {
        if (!data.active) {
          this.impulses.delete(e);
          if (data.status !== 'error') data.status = 'idle';
        }
        continue;
      }
      store(s.bones, s.animated);
      s.overridden = true;
      if (s.parts.length) {
        if (data.active) {
          this.writeBones(e, s);
          continue;
        }
        this.release(e, s, data);
      }
      if (s.blendLeft > 0) {
        data.status = 'blending';
        const k = s.blendLeft / s.blendTotal;
        // 頭尾平滑
        const w = k * k * (3 - 2 * k);
        s.bones.forEach((b, i) => {
          b.position.copy(s!.animated[i].p).lerp(s!.frozen[i].p, w);
          b.quaternion.copy(s!.animated[i].q).slerp(s!.frozen[i].q, w);
        });
        s.blendLeft -= delta;
      } else {
        this.end(e, s);
        data.status = 'idle';
      }
    }
  }

  /** 移除全部 */
  dispose(): void {
    this.off();
    for (const e of [...this.states.keys()]) this.drop(e);
    this.files.clear();
  }

  // ───────── 內部 ─────────

  /** 布娃娃設定：載入中回傳 undefined */
  private fileOf(e: Entity, data: RagdollData): RagdollFile | null | undefined {
    const url = this.world.get(e, Model)?.url ?? '';
    const known = this.files.get(e);
    if (known && known.src === data.src && known.url === url) return known.file ?? undefined;
    const fail = (message: string) => {
      data.status = 'error';
      data.error = message;
      log.warn(`實體 ${e}：${message}`);
      return null;
    };
    if (!data.src) {
      // 用還沒播過動畫的原始模型：骨頭在原本的姿勢
      const source = url ? this.world.getResource(AssetsKey)?.get(url, 'gltf')?.scene : undefined;
      const result = source ? autoRagdoll(source, { model: url }) : null;
      if (!result?.file)
        return fail(
          result
            ? `看不懂模型的骨頭名稱（找不到${result.missing.join('、')}），請用物理編輯器做布娃娃設定`
            : '要有載入好的 Model，或指定布娃娃設定檔（src）',
        );
      this.files.set(e, { src: '', url, file: result.file });
      return result.file;
    }
    const entry = { src: data.src, url, file: null as RagdollFile | null };
    this.files.set(e, entry);
    data.status = 'loading';
    loadRagdollFile(data.src).then(
      (file) => {
        entry.file = file;
      },
      (error: Error) => {
        if (this.files.get(e) === entry && this.world.isAlive(e)) fail(error.message);
      },
    );
    return undefined;
  }

  private start(e: Entity, data: RagdollData, object: THREE.Object3D, old?: State): State | null {
    const { world } = this;
    const physics = world.getResource(PhysicsKey);
    if (!physics || data.status === 'error') return null;
    const file = this.fileOf(e, data);
    if (!file) return null;
    // 每次開始都重新要一次檔案（編輯器改過的話用新的；有快取，不會重新下載）
    if (data.src) this.files.delete(e);

    const bones = bonesOf(object);
    const byName = new Map(bones.map((b) => [b.name, b]));
    const defs = file.bones.filter((b) => byName.has(b.bone));
    if (!defs.length || defs[0] !== file.bones[0]) {
      data.status = 'error';
      data.error = `模型裡沒有骨頭「${file.bones[0].bone}」（布娃娃設定是給別的模型用的？）`;
      log.warn(`實體 ${e}：${data.error}`);
      return null;
    }
    const s: State = old ?? {
      object,
      bones,
      animated: capture(bones),
      overridden: false,
      frozen: capture(bones),
      parts: [],
      blendLeft: 0,
      blendTotal: 0,
      culled: [],
      restore: [],
    };
    s.blendLeft = 0;
    store(bones, s.frozen);
    const entity = this.entityPose(e);
    const velocity = this.disableCharacter(e, physics, s);
    this.spawnParts(e, file, defs, byName, s, entity);
    if (!old)
      object.traverse((o) => {
        if (!(o as THREE.SkinnedMesh).isSkinnedMesh || !o.frustumCulled) return;
        o.frustumCulled = false;
        s.culled.push(o);
      });
    this.states.set(e, s);
    data.status = 'active';
    data.error = null;
    if (velocity.lengthSq() > 0) for (const p of s.parts) physics.setLinearVelocity(p.body, velocity);
    for (const i of this.impulses.get(e) ?? []) this.push(s, i);
    this.impulses.delete(e);
    return s;
  }

  /** 角色自己的剛體、碰撞體：當布娃娃時不碰撞、不掉落；回傳原本的速度 */
  private disableCharacter(e: Entity, physics: Physics, s: State): THREE.Vector3 {
    const { world } = this;
    const velocity = new THREE.Vector3();
    const collider = world.get(e, Collider);
    if (collider) {
      const { groups } = collider;
      collider.groups = 0;
      s.restore.push(() => {
        if (world.isAlive(e) && world.get(e, Collider) === collider) collider.groups = groups;
      });
    }
    const body = world.get(e, RigidBody);
    if (body?.type === 'dynamic') {
      physics.getLinearVelocity(e, velocity);
      const { gravityScale } = body;
      body.gravityScale = 0;
      physics.setLinearVelocity(e, { x: 0, y: 0, z: 0 });
      physics.setAngularVelocity(e, { x: 0, y: 0, z: 0 });
      s.restore.push(() => {
        if (world.isAlive(e) && world.get(e, RigidBody) === body) body.gravityScale = gravityScale;
      });
    }
    return velocity;
  }

  private spawnParts(
    e: Entity,
    file: RagdollFile,
    defs: RagdollBone[],
    byName: Map<string, THREE.Bone>,
    s: State,
    entity: { p: THREE.Vector3; q: THREE.Quaternion; s: number; m: THREE.Matrix4 },
  ): void {
    const { world } = this;
    const hierarchy = world.requireResource(HierarchyKey);
    const masses = defs.reduce((n, d) => n + d.mass, 0);
    const bodies = new Map<string, Entity>();
    const rotations = new Map<Entity, THREE.Quaternion>();
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    /** 模型裡沒有的骨頭：接到更上面的那一段 */
    const parentOf = (d: RagdollBone): Entity | undefined => {
      for (let name = d.parent; name; name = file.bones.find((b) => b.bone === name)?.parent) {
        const found = bodies.get(name);
        if (found !== undefined) return found;
      }
      return undefined;
    };
    for (const def of defs) {
      const node = byName.get(def.bone)!;
      modelMatrix(node, s.object).decompose(p, q, scale);
      const rest = new THREE.Quaternion(...def.rest).normalize();
      // 剛體的旋轉：從原本的姿勢轉到現在的姿勢（原本的姿勢時和模型同一個方向，關節的 0 度就是那時候）
      const rotation = entity.q.clone().multiply(q).multiply(rest.clone().invert());
      const position = p.clone().applyMatrix4(entity.m);
      const parent = parentOf(def);
      const j = def.joint;
      if (parent !== undefined && j?.type === 'hinge') {
        // 動畫裡的手肘、膝蓋除了彎還會自轉一點，鉸鏈做不到：剛體只取繞著軸轉的部分，差的那一點記在 rest（畫面不會跳）
        const shown = rotation.clone().multiply(rest);
        const from = rotations.get(parent)!;
        rotation.copy(from).multiply(turnAround(from.clone().invert().multiply(rotation), j.axis));
        rest.copy(rotation).invert().multiply(shown);
      }
      const body = world.spawn(
        Transform.with({ position, rotation, scale: new THREE.Vector3().setScalar(entity.s) }),
        RigidBody.with({ linearDamping: 0.05, angularDamping: 0.6 }),
        RagdollPart.with({ owner: e, bone: def.bone }),
      );
      bodies.set(def.bone, body);
      rotations.set(body, rotation.clone());
      const shape = world.spawn(
        Transform.with({
          position: new THREE.Vector3(...(def.offset ?? [0, 0, 0])),
          rotation: new THREE.Quaternion().setFromUnitVectors(
            Y,
            new THREE.Vector3(...(def.direction ?? [0, 1, 0])).normalize(),
          ),
        }),
        RagdollPart.with({ owner: e, bone: def.bone }),
        Collider.with({
          shape: def.shape,
          radius: def.radius ?? 0.1,
          halfHeight: Math.max(0.001, (def.length ?? 0) / 2),
          halfExtents: { x: (def.size?.[0] ?? 0.1) / 2, y: (def.size?.[1] ?? 0.1) / 2, z: (def.size?.[2] ?? 0.1) / 2 },
          density: (file.totalMass * def.mass) / masses / (volumeOf(def) * entity.s ** 3),
          friction: 0.8,
          material: file.material ?? '',
          layer: file.layer ?? '',
          // 沒有指定碰撞層：用 15 號群組，和 15 號以外的都碰撞（各段之間不碰）
          ...(!file.layer && !file.selfCollision ? { groups: SELF_GROUPS } : {}),
        }),
      );
      hierarchy.setParent(shape, body);
      if (parent !== undefined && j) {
        const [min, max] = (j.type === 'hinge' ? j.limits : j.twist) ?? [-45, 45];
        world.add(body, Joint, {
          type: j.type,
          targetEntity: parent,
          axis: { x: j.axis[0], y: j.axis[1], z: j.axis[2] },
          limited: true,
          min,
          max,
          swing: j.swing ?? 45,
        });
      }
      s.parts.push({ def, node, body, rest });
    }
  }

  /** 物理的姿勢寫回骨頭 */
  private writeBones(e: Entity, s: State): void {
    const { world } = this;
    apply(s.bones, s.frozen);
    const entity = this.entityPose(e);
    const invQ = entity.q.clone().invert();
    const invM = entity.m.clone().invert();
    const parentM = new THREE.Matrix4();
    const pp = new THREE.Vector3();
    const pq = new THREE.Quaternion();
    const ps = new THREE.Vector3();
    s.parts.forEach((part, i) => {
      const t = world.get(part.body, Transform);
      if (!t || !part.node.parent) return;
      modelMatrix(part.node.parent, s.object, parentM).decompose(pp, pq, ps);
      // 剛體 → 模型空間 → 父骨頭的座標
      part.node.quaternion.copy(pq.invert()).multiply(invQ).multiply(t.rotation).multiply(part.rest).normalize();
      // 只有根會移動；其他的由關節接著，位置用骨架本來的長度（不會被拉長）
      if (i === 0) part.node.position.copy(t.position).applyMatrix4(invM).applyMatrix4(parentM.invert());
    });
  }

  /** 停止布娃娃：搬實體、記下最後的姿勢、移除剛體，開始混回動畫 */
  private release(e: Entity, s: State, data: RagdollData): void {
    const { world } = this;
    if (data.follow) {
      let ground = Infinity;
      for (const part of s.parts) {
        const t = world.get(part.body, Transform);
        if (t) ground = Math.min(ground, t.position.y - thinnest(part.def) * t.scale.y);
      }
      const root = world.get(s.parts[0].body, Transform);
      if (root && Number.isFinite(ground)) {
        world.getResource(PhysicsKey)?.teleport(e, { x: root.position.x, y: ground, z: root.position.z });
        updateTransforms(world);
      }
    }
    this.writeBones(e, s);
    store(s.bones, s.frozen);
    this.removeParts(s);
    for (const fn of s.restore.splice(0)) fn();
    s.blendTotal = s.blendLeft = Math.max(0, data.blend);
  }

  private removeParts(s: State): void {
    // 先記下來再刪：刪除時別的系統可能會問
    for (const p of s.parts.splice(0)) if (this.world.isAlive(p.body)) this.world.destroy(p.body);
  }

  /** 骨頭還給動畫 */
  private end(e: Entity, s: State): void {
    this.removeParts(s);
    if (s.overridden) apply(s.bones, s.animated);
    for (const o of s.culled) o.frustumCulled = true;
    for (const fn of s.restore.splice(0)) fn();
    this.states.delete(e);
  }

  private drop(e: Entity): void {
    const s = this.states.get(e);
    if (s) this.end(e, s);
    this.files.delete(e);
    this.impulses.delete(e);
  }

  private push(s: State, { impulse, bone }: Pending): void {
    const physics = this.world.getResource(PhysicsKey);
    if (!physics) return;
    if (bone) {
      const part = s.parts.find((p) => p.def.bone === bone);
      if (part) physics.applyImpulse(part.body, impulse);
      else log.warn(`布娃娃沒有「${bone}」這一段（有：${s.parts.map((p) => p.def.bone).join('、')}）`);
      return;
    }
    const total = s.parts.reduce((n, p) => n + p.def.mass, 0);
    for (const p of s.parts) {
      const k = p.def.mass / total;
      physics.applyImpulse(p.body, { x: impulse.x * k, y: impulse.y * k, z: impulse.z * k });
    }
  }

  private entityPose(e: Entity): { p: THREE.Vector3; q: THREE.Quaternion; s: number; m: THREE.Matrix4 } {
    const m = this.world.get(e, Transform)!.worldMatrix;
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    m.decompose(p, q, s);
    return { p, q, s: s.x, m };
  }
}

/** 只屬於 15 號群組，和 0～14 號碰撞 */
const SELF_GROUPS = /* @__PURE__ */ collisionGroups(
  [15],
  /* @__PURE__ */ Array.from({ length: 15 }, (_, i) => i),
);

/** 旋轉裡繞著 axis 轉的部分 */
function turnAround(q: THREE.Quaternion, axis: readonly number[]): THREE.Quaternion {
  const a = new THREE.Vector3(axis[0], axis[1], axis[2]).normalize();
  const k = q.x * a.x + q.y * a.y + q.z * a.z;
  const out = new THREE.Quaternion(a.x * k, a.y * k, a.z * k, q.w);
  return out.lengthSq() < 1e-8 ? out.identity() : out.normalize();
}

function volumeOf(d: RagdollBone): number {
  if (d.shape === 'box') return d.size![0] * d.size![1] * d.size![2];
  const r = d.radius!;
  return (4 / 3) * Math.PI * r ** 3 + (d.shape === 'capsule' ? Math.PI * r * r * d.length! : 0);
}

/** 躺平時離地面多高（最薄的一邊） */
const thinnest = (d: RagdollBone): number => (d.shape === 'box' ? Math.min(...d.size!) / 2 : d.radius!);
