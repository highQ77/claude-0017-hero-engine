/**
 * 物理編輯器的 3D 畫面：用引擎本身（RenderPlugin、PhysicsPlugin、RagdollPlugin）執行，看到的就是遊戲裡的結果。
 *
 * - 物理材質：斜坡上兩個箱子、兩顆落下的球，一邊用選的材質、一邊沒有材質，直接比較滑多遠、彈多高
 * - 布娃娃：模型擺在原本的姿勢，疊上每一段的形狀與選取那一段的關節範圍；試摔時用正在編輯的設定
 */
import * as THREE from 'three';
import { AssetPlugin, Model } from '../../assets';
import ktx2 from '../../assets/ktx2';
import { Engine } from '../../core';
import { EcsPlugin, type Entity, type World } from '../../ecs';
import { Collider, PhysicsPlugin, RigidBody } from '../../physics';
import type { PhysicsSettings } from '../../physics/physicsSettings';
import { Ragdoll, RagdollPlugin, registerRagdollFile } from '../../ragdoll';
import { bonesOf, modelMatrix } from '../../ragdoll/pose';
import type { RagdollBone, RagdollFile } from '../../ragdoll/ragdollFile';
import { Camera, OrbitControl, RenderPlugin, SceneObject } from '../../render';
import { setEnvironment } from '../../render/environment';
import { ScenePlugin, Transform, math } from '../../scene';
import { VIEWPORT_BG, viewportGrid } from '../shared/viewport';

export type StageMode = 'material' | 'ragdoll';

const CAMERA_PRIORITY = 1_000_000;
/** 正在編輯的布娃娃登記成這個網址 */
const PREVIEW_URL = 'editor/preview.ragdoll.json';
const TESTED = 0xff9230;
const PLAIN = 0x8f939c;
const SHAPE = 0x4fc3f7;
const SELECTED = 0xffb74d;
const RAD = Math.PI / 180;
const Y = new THREE.Vector3(0, 1, 0);

/** 測試場量到的數字 */
export interface BenchResult {
  /** 箱子沿斜坡滑了多遠（公尺） */
  slide: number;
  /** 球第一次彈起來的最高點（公尺，球底離地） */
  bounce: number;
}

interface BenchBody {
  entity: Entity;
  start: THREE.Vector3;
  /** 球：碰到地板之後最高到哪裡 */
  peak: number;
  landed: boolean;
}

export class PhysicsStage {
  readonly engine = new Engine({ pauseOnHidden: false });
  readonly world: World;
  readonly render: RenderPlugin;
  readonly assets = new AssetPlugin({ ktx2 });
  readonly physics: PhysicsPlugin;
  private readonly ragdollPlugin = new RagdollPlugin();
  private readonly camera: Entity;
  private mode: StageMode | null = null;
  /** 目前模式建立的實體 */
  private entities: Entity[] = [];

  // 物理材質
  private material = '';
  private ground = '';
  private slope = 20;
  private bench: { boxes: [BenchBody, BenchBody]; balls: [BenchBody, BenchBody] } | null = null;

  // 布娃娃
  private model: { url: string; entity: Entity; object: THREE.Object3D | null } | null = null;
  private file: RagdollFile | null = null;
  private selected = '';
  private readonly overlay = new THREE.Group();
  private readonly helpers = new THREE.Group();
  private readonly shapes = new Map<string, THREE.Group>();
  private readonly raycaster = new THREE.Raycaster();
  /** 試摔中 */
  private falling = false;
  /** 模型載入完成（error：失敗的原因） */
  onModel: ((error: string | null) => void) | null = null;
  /** 點到某一段 */
  onPick: ((bone: string | null) => void) | null = null;

  static async create(container: HTMLElement): Promise<PhysicsStage> {
    return new PhysicsStage(container, await PhysicsPlugin.create({ settings: false, worker: false }));
  }

  private constructor(container: HTMLElement, physics: PhysicsPlugin) {
    this.physics = physics;
    const ecs = new EcsPlugin();
    this.render = new RenderPlugin({ container, background: VIEWPORT_BG, shadows: true });
    this.engine.use(ecs).use(new ScenePlugin()).use(this.render).use(this.assets).use(physics).use(this.ragdollPlugin);
    this.world = ecs.world;
    this.camera = this.world.spawn(
      Camera.with({ fov: 40, near: 0.05, far: 200, priority: CAMERA_PRIORITY }),
      Transform,
    );
    this.world.add(this.camera, OrbitControl, { target: new THREE.Vector3(0, 1, 0), damping: 0.1 });

    const floor = new THREE.Mesh(
      new THREE.BoxGeometry(30, 0.2, 30),
      new THREE.MeshStandardMaterial({ color: 0x5a5c62, roughness: 0.95 }),
    );
    floor.position.y = -0.1;
    floor.receiveShadow = true;
    const grid = viewportGrid(30, 30);
    grid.position.y = 0.002;
    this.overlay.add(this.helpers);
    this.overlay.visible = false;
    this.render.scene.add(floor, grid, this.overlay);
    setEnvironment(this.render, {
      sky: false,
      skyMode: 'gradient',
      skyTop: '#5b6068',
      skyHorizon: '#c9ccd1',
      skyBottom: '#3a3a3e',
      hour: 9.5,
      azimuth: 40,
      sun: 3,
      ambient: 1,
      exposure: 0.7,
      fog: 0,
      shadowArea: 14,
    });
    ecs.addSystem({ name: 'physics-editor-stage', phase: 'lateUpdate', priority: 1020, run: () => this.frame() });
    this.listenPick();
    this.engine.start();
  }

  /** 每秒幀數 */
  get fps(): number {
    return this.engine.time.fps;
  }

  /** 看不到畫面時暫停，省顯示卡 */
  setPaused(paused: boolean): void {
    if (paused) this.engine.pause();
    else this.engine.resume();
  }

  /** 時間的快慢（1 是正常） */
  setSpeed(scale: number): void {
    this.engine.time.timeScale = scale;
  }

  /** 換成正在編輯的物理設定（馬上生效，不用重來） */
  setSettings(file: PhysicsSettings): void {
    const [x, y, z] = file.gravity ?? [0, -9.81, 0];
    this.physics.physics.settings = structuredClone(file);
    this.physics.physics.gravity = { x, y, z };
  }

  setMode(mode: StageMode): void {
    if (mode === this.mode) return;
    this.clear();
    this.mode = mode;
    this.overlay.visible = mode === 'ragdoll';
    if (mode === 'material') this.resetBench();
    else {
      this.spawnGround('');
      const url = this.model?.url;
      this.model = null;
      if (url) this.setModel(url);
    }
    this.resetView();
  }

  resetView(): void {
    const t = this.world.require(this.camera, Transform);
    const target = this.mode === 'material' ? new THREE.Vector3(-0.2, 0.6, 0) : new THREE.Vector3(0, 0.95, 0);
    if (this.mode === 'material') t.position.set(1.5, 4.6, 12.5);
    else t.position.set(1.8, 1.7, 4);
    math.lookAt(t, target);
    this.world.require(this.camera, OrbitControl).target = target;
  }

  private clear(): void {
    this.stopFall();
    for (const e of this.entities.splice(0)) if (this.world.isAlive(e)) this.world.destroy(e);
    this.bench = null;
  }

  private spawnGround(material: string): void {
    this.entities.push(
      this.world.spawn(
        Transform.with({ position: new THREE.Vector3(0, -0.5, 0) }),
        Collider.with({ halfExtents: { x: 15, y: 0.5, z: 15 }, friction: 0.6, material }),
      ),
    );
  }

  // ───────── 物理材質 ─────────

  /**
   * 測試場的設定；改了重新開始
   * @param o material：測試的材質；ground：地板與斜坡的材質（空字串是沒有）；slope：斜坡角度
   */
  setBench(o: { material?: string; ground?: string; slope?: number }): void {
    this.material = o.material ?? this.material;
    this.ground = o.ground ?? this.ground;
    this.slope = o.slope ?? this.slope;
    if (this.mode === 'material') this.resetBench();
  }

  /** 箱子、球放回原位 */
  resetBench(): void {
    if (this.mode !== 'material') return;
    this.clear();
    const { world } = this;
    this.spawnGround(this.ground);
    const angle = this.slope * RAD;
    const length = 5;
    const rotation = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -angle);
    // 斜坡的上緣高、下緣貼著地板
    const center = new THREE.Vector3(-1.6, (Math.sin(angle) * length) / 2, 0);
    const thick = 0.1;
    const normal = new THREE.Vector3(0, 1, 0).applyQuaternion(rotation);
    const along = new THREE.Vector3(1, 0, 0).applyQuaternion(rotation);
    const mesh = (geometry: THREE.BufferGeometry, color: number) => {
      const m = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color, roughness: 0.55 }));
      m.castShadow = m.receiveShadow = true;
      return SceneObject.with({ object: m });
    };
    this.entities.push(
      world.spawn(
        Transform.with({ position: center.clone().addScaledVector(normal, -thick / 2), rotation: rotation.clone() }),
        mesh(new THREE.BoxGeometry(length, thick, 2.6), 0x74777f),
        Collider.with({
          halfExtents: { x: length / 2, y: thick / 2, z: 1.3 },
          friction: 0.6,
          material: this.ground,
        }),
      ),
    );
    const box = (z: number, color: number, material: string): BenchBody => {
      const start = center
        .clone()
        .addScaledVector(along, -length / 2 + 0.4)
        .addScaledVector(normal, 0.201)
        .setZ(z);
      const entity = world.spawn(
        Transform.with({ position: start.clone(), rotation: rotation.clone() }),
        mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), color),
        RigidBody.with({}),
        Collider.with({ halfExtents: { x: 0.2, y: 0.2, z: 0.2 }, material }),
      );
      this.entities.push(entity);
      return { entity, start, peak: 0, landed: false };
    };
    const ball = (z: number, color: number, material: string): BenchBody => {
      const start = new THREE.Vector3(3.2, 2.25, z);
      const entity = world.spawn(
        Transform.with({ position: start.clone() }),
        mesh(new THREE.SphereGeometry(0.25, 32, 20), color),
        RigidBody.with({ ccd: true }),
        Collider.with({ shape: 'sphere', radius: 0.25, material }),
      );
      this.entities.push(entity);
      return { entity, start, peak: 0, landed: false };
    };
    this.bench = {
      boxes: [box(0.6, TESTED, this.material), box(-0.6, PLAIN, '')],
      balls: [ball(0.6, TESTED, this.material), ball(-0.6, PLAIN, '')],
    };
  }

  /** 量到的數字：[選的材質, 沒有材質] */
  benchResults(): [BenchResult, BenchResult] | null {
    const b = this.bench;
    if (!b) return null;
    const of = (i: 0 | 1): BenchResult => ({
      slide: this.world.require(b.boxes[i].entity, Transform).position.distanceTo(b.boxes[i].start),
      bounce: b.balls[i].peak,
    });
    return [of(0), of(1)];
  }

  // ───────── 布娃娃 ─────────

  /** 顯示模型（空字串是拿掉） */
  setModel(url: string): void {
    if (this.model?.url === url) return;
    this.stopFall();
    if (this.model && this.world.isAlive(this.model.entity)) this.world.destroy(this.model.entity);
    this.model = null;
    if (!url) return this.rebuildOverlay();
    const entity = this.world.spawn(Transform, Model.with({ url, castShadow: true, receiveShadow: true }));
    this.entities.push(entity);
    this.model = { url, entity, object: null };
  }

  /** 還沒播動畫的原始模型（自動產生用）；還沒載入時 null */
  get modelScene(): THREE.Object3D | null {
    return this.model?.object ? (this.assets.assets.get(this.model.url, 'gltf')?.scene ?? null) : null;
  }

  /** 模型的骨頭名稱 */
  get boneNames(): string[] {
    const scene = this.modelScene;
    return scene ? bonesOf(scene).map((b) => b.name) : [];
  }

  /** 正在編輯的設定、選取的那一段 */
  setRagdoll(file: RagdollFile | null, selected: string): void {
    this.file = file;
    this.selected = selected;
    this.rebuildOverlay();
  }

  /** 形狀要不要顯示 */
  setShapesVisible(on: boolean): void {
    for (const g of this.shapes.values()) g.visible = on;
    this.helpers.visible = on && !this.falling;
    this.shapesVisible = on;
  }
  private shapesVisible = true;

  /** 每一段在模型空間的位置（原本的姿勢） */
  private restPositions(): Map<string, THREE.Vector3> {
    const scene = this.modelScene;
    const out = new Map<string, THREE.Vector3>();
    if (scene)
      for (const b of bonesOf(scene)) out.set(b.name, new THREE.Vector3().setFromMatrixPosition(modelMatrix(b, scene)));
    return out;
  }

  private rebuildOverlay(): void {
    dispose(this.overlay, this.helpers);
    dispose(this.helpers);
    this.shapes.clear();
    if (!this.file) return;
    const rest = this.restPositions();
    for (const def of this.file.bones) {
      const at = rest.get(def.bone);
      if (!at) continue;
      const group = new THREE.Group();
      group.position.copy(at);
      group.userData.bone = def.bone;
      group.userData.rest = at;
      const on = def.bone === this.selected;
      const material = (o: Partial<THREE.MeshBasicMaterialParameters>) =>
        new THREE.MeshBasicMaterial({ color: on ? SELECTED : SHAPE, transparent: true, depthTest: false, ...o });
      const geometry = shapeGeometry(def);
      const solid = new THREE.Mesh(geometry, material({ opacity: on ? 0.35 : 0.14 }));
      const wire = new THREE.LineSegments(
        new THREE.EdgesGeometry(geometry, 20),
        new THREE.LineBasicMaterial({
          color: on ? SELECTED : SHAPE,
          transparent: true,
          opacity: on ? 1 : 0.55,
          depthTest: false,
        }),
      );
      for (const o of [solid, wire]) {
        o.position.fromArray(def.offset ?? [0, 0, 0]);
        o.quaternion.setFromUnitVectors(Y, new THREE.Vector3(...(def.direction ?? [0, 1, 0])).normalize());
        o.renderOrder = on ? 11 : 10;
        group.add(o);
      }
      group.visible = this.shapesVisible;
      this.shapes.set(def.bone, group);
      this.overlay.add(group);
      if (on && def.joint) this.drawJoint(def, at);
    }
    this.helpers.visible = this.shapesVisible && !this.falling;
  }

  /** 選取的那一段：關節的軸與活動範圍 */
  private drawJoint(def: RagdollBone, at: THREE.Vector3): void {
    const j = def.joint!;
    const axis = new THREE.Vector3(...j.axis).normalize();
    const size = Math.max(0.12, (def.length ?? def.size?.[1] ?? 0.1) * 0.9);
    const lines: THREE.Vector3[] = [];
    const color = j.type === 'hinge' ? 0x66e08a : 0xc792ff;
    if (j.type === 'hinge') {
      lines.push(axis.clone().multiplyScalar(-size * 0.5), axis.clone().multiplyScalar(size * 0.5));
      // 骨頭伸出去的方向繞著軸轉的範圍
      const dir = new THREE.Vector3(...(def.direction ?? def.offset ?? [0, -1, 0])).normalize().multiplyScalar(size);
      const [min, max] = j.limits ?? [-45, 45];
      const turn = (deg: number) => dir.clone().applyAxisAngle(axis, deg * RAD);
      lines.push(new THREE.Vector3(), turn(min), new THREE.Vector3(), turn(max));
      for (let i = 0; i < 24; i++)
        lines.push(turn(min + ((max - min) * i) / 24), turn(min + ((max - min) * (i + 1)) / 24));
    } else {
      const side = new THREE.Vector3(1, 0, 0).cross(axis);
      if (side.lengthSq() < 0.01) side.set(0, 0, 1).cross(axis);
      side.normalize();
      const edge = axis
        .clone()
        .applyAxisAngle(side, (j.swing ?? 45) * RAD)
        .multiplyScalar(size);
      const ring = (i: number) => edge.clone().applyAxisAngle(axis, (i / 32) * Math.PI * 2);
      lines.push(new THREE.Vector3(), axis.clone().multiplyScalar(size * 1.1));
      for (let i = 0; i < 32; i++) {
        lines.push(ring(i), ring(i + 1));
        if (i % 4 === 0) lines.push(new THREE.Vector3(), ring(i));
      }
    }
    const seg = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints(lines),
      new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true }),
    );
    seg.renderOrder = 12;
    seg.position.copy(at);
    this.helpers.add(seg);
  }

  /** 正在試摔 */
  get isFalling(): boolean {
    return this.falling;
  }

  /**
   * 用正在編輯的設定試摔
   * @param push 往前推的衝量（公斤·公尺／秒）
   * @param height 從多高的地方掉下來
   */
  fall(push: number, height: number): void {
    const m = this.model;
    if (!m?.object || !this.file) return;
    this.stopFall();
    registerRagdollFile(PREVIEW_URL, this.file);
    this.world.require(m.entity, Transform).position.y = height;
    this.world.add(m.entity, Ragdoll, { src: PREVIEW_URL, active: true, blend: 0, follow: false });
    this.falling = true;
    this.helpers.visible = false;
    if (push) this.ragdollPlugin.ragdolls.applyImpulse(m.entity, { x: 0, y: push * 0.15, z: push });
  }

  /** 推一下胸口（試摔中） */
  push(x: number, y: number, z: number): void {
    if (this.falling && this.model) this.ragdollPlugin.ragdolls.applyImpulse(this.model.entity, { x, y, z });
  }

  /** 回到原本的姿勢 */
  stopFall(): void {
    if (!this.falling) return;
    this.falling = false;
    const m = this.model;
    if (m && this.world.isAlive(m.entity)) {
      // 移除元件時骨頭會放回原本的姿勢
      this.world.remove(m.entity, Ragdoll);
      this.world.require(m.entity, Transform).position.set(0, 0, 0);
    }
    for (const g of this.shapes.values()) {
      g.position.copy(g.userData.rest as THREE.Vector3);
      g.quaternion.identity();
    }
    this.helpers.visible = this.shapesVisible;
  }

  // ───────── 每一幀 ─────────

  private frame(): void {
    if (this.bench)
      for (const b of this.bench.balls) {
        const y = this.world.require(b.entity, Transform).position.y - 0.25;
        if (y < 0.05) b.landed = true;
        else if (b.landed) b.peak = Math.max(b.peak, y);
      }
    const m = this.model;
    if (!m) return;
    if (!m.object) {
      const data = this.world.get(m.entity, Model);
      if (data?.status === 'ready') {
        m.object = this.world.get(m.entity, SceneObject)?.object ?? null;
        if (m.object) {
          this.rebuildOverlay();
          this.onModel?.(null);
        }
      } else if (data?.status === 'error') {
        const error = data.error?.message ?? '載入失敗';
        this.world.destroy(m.entity);
        this.model = null;
        this.onModel?.(error);
      }
    }
    if (!this.falling) return;
    this.followFall(m.entity);
    // 形狀跟著物理
    for (const [bone, body] of this.ragdollPlugin.ragdolls.partsOf(m.entity)) {
      const t = this.world.get(body, Transform);
      const g = this.shapes.get(bone);
      if (!t || !g) continue;
      g.position.copy(t.position);
      g.quaternion.copy(t.rotation);
    }
  }

  /** 試摔時攝影機慢慢看向身體（使用者還是可以轉、可以拉近） */
  private followFall(e: Entity): void {
    const root = [...this.ragdollPlugin.ragdolls.partsOf(e).values()][0];
    const at = root !== undefined ? this.world.get(root, Transform)?.position : undefined;
    if (!at) return;
    const target = this.world.require(this.camera, OrbitControl).target;
    if (!target) return;
    const move = at
      .clone()
      .sub(target)
      .multiplyScalar(1 - Math.exp(-this.engine.time.unscaledDelta * 3));
    target.add(move);
    this.world.require(this.camera, Transform).position.add(move);
  }

  private listenPick(): void {
    const canvas = this.render.renderer.domElement as HTMLCanvasElement;
    let down: { x: number; y: number } | null = null;
    canvas.addEventListener('pointerdown', (e) => {
      down = { x: e.clientX, y: e.clientY };
    });
    canvas.addEventListener('pointerup', (e) => {
      const moved = !down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4;
      down = null;
      const cam = this.render.activeCameraObject;
      if (moved || this.mode !== 'ragdoll' || !cam) return;
      const r = canvas.getBoundingClientRect();
      const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2);
      this.raycaster.setFromCamera(ndc, cam);
      const meshes = [...this.shapes.values()].filter((g) => g.visible).map((g) => g.children[0]);
      const hit = this.raycaster.intersectObjects(meshes, false)[0];
      this.onPick?.((hit?.object.parent?.userData.bone as string) ?? null);
    });
  }
}

function shapeGeometry(d: RagdollBone): THREE.BufferGeometry {
  if (d.shape === 'box') return new THREE.BoxGeometry(...(d.size ?? [0.1, 0.1, 0.1]));
  if (d.shape === 'sphere') return new THREE.SphereGeometry(d.radius ?? 0.1, 12, 8);
  return new THREE.CapsuleGeometry(d.radius ?? 0.05, d.length ?? 0.1, 4, 10);
}

/** 移除並釋放子物件（keep 留著） */
function dispose(group: THREE.Group, keep?: THREE.Object3D): void {
  for (const c of [...group.children]) {
    if (c === keep) continue;
    group.remove(c);
    c.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose();
      (m.material as THREE.Material | undefined)?.dispose();
    });
  }
}
