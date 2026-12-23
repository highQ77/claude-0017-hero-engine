/**
 * 地形編輯器的 3D 畫面：用引擎本身（TerrainPlugin 的 Terrain 元件）顯示正在編輯的地形，和遊戲裡一樣。
 *
 * 操作：左鍵拖曳用筆刷畫；Alt＋左鍵或中鍵拖曳轉動視角；右鍵拖曳平移；滾輪縮放；左上角的視角導覽點一個軸轉到那一邊看、拖曳轉動。
 * 筆刷的位置：從攝影機沿著滑鼠的方向一步一步往前，找到穿過地面的地方（比對網格的三角形快很多，大地形也順）。
 */
import * as THREE from 'three';
import { AssetPlugin } from '../../assets';
import ktx2 from '../../assets/ktx2';
import { Engine } from '../../core';
import { EcsPlugin, type Entity, type World } from '../../ecs';
import { Camera, Light, OrbitControl, RenderPlugin, SceneObject, spawn } from '../../render';
import { ScenePlugin, Transform } from '../../scene';
import { lookAt } from '../../scene/Transform';
import {
  type GridRect,
  Terrain,
  type TerrainData,
  type TerrainLakeDef,
  TerrainPlugin,
  waterLevelAt,
} from '../../terrain';
import { defaultTerrainWater } from '../../terrain/terrainFile';
import type { TerrainController as TerrainPluginController } from '../../terrain/Terrain';
import { intersectTerrain, setTerrainOverlay, type TerrainOverlay, updateWaterMesh } from '../../terrain/mesh';
import { type EnvironmentSettings, setEnvironment } from '../../render/environment';
import { createNavGizmo } from '../shared/navGizmo';
import { PostProcessingPlugin } from '../../postfx';
import { VIEWPORT_BG } from '../shared/viewport';
import { Walker } from './playtest';

/** 試玩的狀態（時間：秒、距離：公尺、速度：公尺／秒） */
export interface PlayStats {
  time: number;
  distance: number;
  speed: number;
  firstPerson: boolean;
  swimming: boolean;
}

/** 路線最多記幾個點（每半公尺一點） */
const TRAIL_MAX = 20000;

/** 滑鼠在地形上的位置 */
export interface TerrainPoint {
  x: number;
  z: number;
  /** 地面高度 */
  y: number;
}

export class TerrainView3D {
  readonly engine = new Engine({ pauseOnHidden: false });
  private readonly world: World;
  private readonly render: RenderPlugin;
  private readonly terrainPlugin = new TerrainPlugin();
  private readonly entity: Entity;
  private readonly camera: Entity;
  private readonly ring: THREE.Line;
  private readonly ringPoints = 96;
  private data: TerrainData | null = null;
  private radius = 5;
  private hover: TerrainPoint | null = null;
  private stroking = false;
  private lastPointer: { x: number; y: number } | null = null;
  /** 滑鼠移到地形上（離開時 null） */
  onHover: ((p: TerrainPoint | null) => void) | null = null;
  /**
   * 按著左鍵時每幀呼叫（first：這一筆的第一次；pressure：數位板的筆壓 0～1，滑鼠是 1；
   * mod：按著 ⌘／Ctrl 開始的（modStrokes 回傳 true 時才會有，例如吸取高度、框選）
   */
  onStroke: ((p: TerrainPoint, dt: number, first: boolean, pressure: number, mod: boolean) => void) | null = null;
  /** ⌘／Ctrl＋左鍵也算畫（不給攝影機）：回傳 true 時 */
  modStrokes: (() => boolean) | null = null;
  /** 這一筆是按著 ⌘／Ctrl 開始的 */
  private strokeMod = false;
  /** 對稱繪製：筆刷的圓也畫在鏡像的位置 */
  private symmetry: 'none' | 'x' | 'z' | 'xz' = 'none';
  private readonly mirrorRings: THREE.Line[] = [];
  /** 對稱軸（貼著地面的線） */
  private readonly axisLines: THREE.LineSegments;
  /** 區塊的格線（大地圖） */
  private readonly tileLines: THREE.LineSegments;
  private tileXs: number[] = [];
  private tileZs: number[] = [];
  /** 地形建立好了（換了地形、層數變了…之後；植被的數量這時才有） */
  onBuilt: (() => void) | null = null;
  private lastView: unknown = null;
  /** 放開左鍵（一筆畫完：記錄復原） */
  onStrokeEnd: (() => void) | null = null;
  private strokeFirst = false;
  /** 數位板的筆壓（滑鼠、觸控是 1） */
  private pressure = 1;
  /** 筆刷是形狀圖（畫旋轉的正方形）與旋轉 */
  private brushSquare = false;
  private brushAngle = 0;
  /** 輔助線（坡道、路、河的曲線）：貼著地面 */
  private readonly guide: THREE.Line;
  private guidePoints: { x: number; z: number }[] | null = null;
  /** 疊加顯示（地形重建後再套用一次） */
  private overlay: TerrainOverlay = { mode: 'none' };
  /** 植被碰撞體的外框（疊加顯示「碰撞」） */
  private readonly colliderLines: THREE.LineSegments;
  private showColliders = false;
  /** 曲線的控制點（路／河模式） */
  private readonly markers: THREE.LineSegments;
  /** 左上角的視角導覽 */
  private readonly gizmo: ReturnType<typeof createNavGizmo>;
  /** 視角轉過去的動畫（viewFrom） */
  private viewAnim: { from: THREE.Spherical; to: THREE.Spherical; t: number; duration: number } | null = null;
  /** 3D 場景編輯器的物件（唯讀的參考） */
  private readonly sceneRefs = new THREE.Group();
  private markerPoints: { x: number; z: number }[] = [];
  private markerSelected: ReadonlySet<number> = new Set();
  /** 環境光、太陽（光線預覽改它們） */
  private readonly lights: { ambient: Entity; sun: Entity };
  /** 光線預覽之前的設定（第一次改時記下來） */
  private lightBase: { sun: THREE.Vector3; sunIntensity: number; ambientIntensity: number } | null = null;
  /** 試玩中：角色、按著的鍵、攝影機的角度；離開時恢復的攝影機 */
  private play: {
    walker: Walker;
    body: THREE.Object3D;
    bodyEntity: Entity;
    /** 角色的原點在腳下（模型）或中間（膠囊） */
    bodyOffset: number;
    keys: Set<string>;
    jump: boolean;
    yaw: number;
    pitch: number;
    distance: number;
    /** 第一人稱（V 切換） */
    firstPerson: boolean;
    /** 計時（秒）、走了多遠（公尺） */
    time: number;
    walked: number;
    /** 上一幀的位置（算距離、角色的面向） */
    last: { x: number; y: number; z: number };
    heading: number;
    restore: { position: [number, number, number]; target: [number, number, number] };
    orbit: Record<string, unknown>;
    off: () => void;
  } | null = null;
  /** 試玩的角色（一直留著：先編譯好著色器，按試玩時不卡） */
  private playBody: THREE.Object3D = (() => {
    const m = new THREE.Mesh(
      new THREE.CapsuleGeometry(0.35, 1.1, 4, 12),
      new THREE.MeshStandardMaterial({ color: 0xff8a3d, roughness: 0.6 }),
    );
    m.castShadow = true;
    return m;
  })();

  /** 試玩的角色模型（專案的 glb；null 時用膠囊） */
  private playModel: {
    object: THREE.Object3D;
    mixer: THREE.AnimationMixer | null;
    idle: THREE.AnimationAction | null;
    walk: THREE.AnimationAction | null;
  } | null = null;
  /** 試玩走過的路線（離開試玩之後還留著，下次試玩時清掉） */
  private readonly trail: THREE.Line = (() => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(TRAIL_MAX * 3), 3));
    g.setDrawRange(0, 0);
    const line = new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0xffd166 }));
    line.frustumCulled = false;
    line.visible = false;
    return line;
  })();
  private trailCount = 0;
  /** 試玩中每一幀：時間、距離、速度、第一人稱 */
  onPlayTick: ((s: PlayStats) => void) | null = null;

  /**
   * 試玩的角色換成模型（glTF；高度縮放成 1.8 公尺、腳底在原點；有 idle、walk 動畫時會播）；null：用膠囊
   * @param gltf 讀進來的模型
   */
  setPlayModel(gltf: { scene: THREE.Object3D; animations: THREE.AnimationClip[] } | null): void {
    if (!gltf) {
      this.playModel = null;
      return;
    }
    const inner = gltf.scene;
    const box = new THREE.Box3().setFromObject(inner);
    const size = box.getSize(new THREE.Vector3());
    const k = size.y > 1e-3 ? 1.8 / size.y : 1;
    inner.scale.multiplyScalar(k);
    const center = box.getCenter(new THREE.Vector3());
    inner.position.set(-center.x * k, -box.min.y * k, -center.z * k);
    inner.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) o.castShadow = true;
    });
    const object = new THREE.Group();
    object.name = 'playtest-model';
    object.add(inner);
    const clips = gltf.animations;
    const mixer = clips.length ? new THREE.AnimationMixer(inner) : null;
    const find = (re: RegExp) => clips.find((c) => re.test(c.name)) ?? null;
    const idleClip = find(/idle|stand|wait/i) ?? (clips.length === 1 ? clips[0] : null);
    const walkClip = find(/walk|run|jog|move/i);
    const idle = mixer && idleClip ? mixer.clipAction(idleClip) : null;
    const walk = mixer && walkClip ? mixer.clipAction(walkClip) : null;
    idle?.play();
    if (walk) {
      walk.play();
      walk.setEffectiveWeight(0);
    }
    this.playModel = { object, mixer, idle, walk };
    this.precompile(object);
  }

  /** 先編譯物件的著色器（一般的畫面與陰影） */
  private precompile(obj: THREE.Object3D): void {
    const r = this.render.renderer as unknown as {
      compileAsync?: (o: THREE.Object3D, c: THREE.Camera, s: THREE.Scene) => Promise<void>;
    };
    const cam = this.render.activeCameraObject;
    if (!r.compileAsync || !cam) return;
    // compileAsync 要物件在場景裡：暫時放進去
    const holder = new THREE.Group();
    holder.add(obj);
    this.render.scene.add(holder);
    r.compileAsync(holder, cam, this.render.scene)
      .catch(() => {})
      .finally(() => {
        holder.removeFromParent();
        holder.remove(obj);
      });
  }

  /** 試玩結束（按 Esc）時通知編輯器 */
  onPlayEnd: ((s: PlayStats) => void) | null = null;

  constructor(private readonly container: HTMLElement) {
    const ecs = new EcsPlugin();
    this.render = new RenderPlugin({ container, background: VIEWPORT_BG, shadows: true });
    this.engine.use(ecs).use(new ScenePlugin()).use(this.render).use(new AssetPlugin({ ktx2 })).use(this.terrainPlugin);
    this.world = ecs.world;
    // 洞的工具：材質一開始就能挖洞（第一次挖洞不卡）
    this.terrainPlugin.controller.holesReady = true;
    const w = this.world;
    this.lights = spawn.defaultLights(w, { shadows: true });
    this.camera = spawn.camera(w, { position: [0, 60, 90], target: [0, 0, 0], fov: 50 });
    w.add(this.camera, OrbitControl, {
      target: new THREE.Vector3(0, 0, 0),
      minDistance: 2,
      maxDistance: 3000,
      maxPolarAngle: Math.PI / 2 - 0.02,
      damping: 0.08,
    });
    this.entity = w.spawn(Transform, Terrain.with({ receiveShadow: true }));
    // 筆刷的圓：貼著地面，永遠畫在最上面
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array((this.ringPoints + 1) * 3), 3));
    // WebGPU 不支援 LineLoop：用 Line，最後一點回到第一點
    this.ring = new THREE.Line(
      geo,
      new THREE.LineBasicMaterial({ color: 0xffd166, depthTest: false, transparent: true }),
    );
    this.ring.renderOrder = 999;
    this.ring.frustumCulled = false;
    this.ring.visible = false;
    w.spawn(Transform, SceneObject.with({ object: this.ring }));
    for (let k = 0; k < 3; k++) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array((this.ringPoints + 1) * 3), 3));
      const ring = new THREE.Line(
        g,
        new THREE.LineBasicMaterial({ color: 0xffd166, depthTest: false, transparent: true, opacity: 0.55 }),
      );
      ring.renderOrder = 999;
      ring.frustumCulled = false;
      ring.visible = false;
      this.mirrorRings.push(ring);
      w.spawn(Transform, SceneObject.with({ object: ring }));
    }
    this.axisLines = new THREE.LineSegments(
      emptyGeometry(),
      new THREE.LineBasicMaterial({ color: 0xff8fd0, depthTest: false, transparent: true, opacity: 0.7 }),
    );
    this.axisLines.renderOrder = 998;
    this.axisLines.frustumCulled = false;
    this.axisLines.visible = false;
    w.spawn(Transform, SceneObject.with({ object: this.axisLines }));
    this.tileLines = new THREE.LineSegments(
      emptyGeometry(),
      new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true, opacity: 0.35 }),
    );
    this.tileLines.renderOrder = 997;
    this.tileLines.frustumCulled = false;
    this.tileLines.visible = false;
    w.spawn(Transform, SceneObject.with({ object: this.tileLines }));
    this.guide = new THREE.Line(
      emptyGeometry(),
      new THREE.LineBasicMaterial({ color: 0x5ee0ff, depthTest: false, transparent: true }),
    );
    this.guide.renderOrder = 998;
    this.guide.frustumCulled = false;
    this.guide.visible = false;
    w.spawn(Transform, SceneObject.with({ object: this.guide }));
    this.colliderLines = new THREE.LineSegments(
      emptyGeometry(),
      new THREE.LineBasicMaterial({ color: 0xff5a5a, transparent: true, opacity: 0.9 }),
    );
    this.colliderLines.frustumCulled = false;
    this.markers = new THREE.LineSegments(
      emptyGeometry(),
      new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true }),
    );
    this.markers.renderOrder = 999;
    this.markers.frustumCulled = false;
    this.markers.visible = false; // 沒有點時不畫（空的幾何）
    w.spawn(Transform, SceneObject.with({ object: this.markers }));
    this.colliderLines.visible = false;
    w.spawn(Transform, SceneObject.with({ object: this.colliderLines }));
    this.sceneRefs.name = 'sceneRefs';
    w.spawn(Transform, SceneObject.with({ object: this.sceneRefs }));

    // 左鍵拖曳是筆刷：在攝影機控制之前攔下來（捕獲階段）；Alt＋左鍵、右鍵照常給攝影機
    container.addEventListener(
      'pointerdown',
      (e) => {
        // 只管按在 3D 畫布上的：畫面上面的說明、小地圖、按鈕要自己收到點擊（捕獲階段比它們先拿到事件）
        if (!(e.target instanceof HTMLCanvasElement && e.target.parentElement === container)) return;
        this.viewAnim = null;
        if (this.play) {
          // 試玩：拖曳轉攝影機
          e.stopPropagation();
          container.setPointerCapture(e.pointerId);
          this.lastPointer = { x: e.clientX, y: e.clientY };
          return;
        }
        const mod = e.metaKey || e.ctrlKey;
        if (e.button !== 0 || e.altKey || e.shiftKey || (mod && !this.modStrokes?.())) return;
        e.stopPropagation();
        this.strokeMod = mod;
        container.setPointerCapture(e.pointerId);
        this.lastPointer = { x: e.clientX, y: e.clientY };
        this.pressure = penPressure(e);
        this.updateHover();
        this.stroking = true;
        this.strokeFirst = true;
      },
      true,
    );
    container.addEventListener('pointermove', (e) => {
      if (this.play) {
        if (e.buttons && this.lastPointer) {
          this.play.yaw -= (e.clientX - this.lastPointer.x) * 0.006;
          this.play.pitch = Math.max(-0.4, Math.min(1.2, this.play.pitch + (e.clientY - this.lastPointer.y) * 0.004));
        }
        this.lastPointer = { x: e.clientX, y: e.clientY };
        return;
      }
      this.lastPointer = { x: e.clientX, y: e.clientY };
      this.pressure = penPressure(e);
      this.updateHover();
    });
    const end = () => {
      if (!this.stroking) return;
      // 很快的點一下（按下、放開在同一幀裡）：每幀的筆刷還沒跑過，先畫一下（蓋章、放一棵、吸取高度才不會漏掉）
      if (this.strokeFirst && this.hover) this.onStroke?.(this.hover, 1 / 60, true, this.pressure, this.strokeMod);
      this.strokeFirst = false;
      this.stroking = false;
      this.onStrokeEnd?.();
    };
    container.addEventListener('pointerup', end);
    container.addEventListener('pointercancel', end);
    container.addEventListener('pointerleave', () => {
      if (this.stroking) return;
      this.lastPointer = null;
      this.setHover(null);
    });
    container.addEventListener('contextmenu', (e) => e.preventDefault());

    this.gizmo = createNavGizmo(container, {
      view: () => {
        const t = this.world.require(this.camera, Transform);
        return { position: t.position, target: this.orbitTarget() };
      },
      orbit: (dTheta, dPhi) => {
        this.viewAnim = null;
        const s = this.cameraSpherical();
        s.theta += dTheta;
        s.phi += dPhi;
        this.setCameraSpherical(s);
      },
      viewFrom: (dir) => this.viewFrom(dir),
      // 不能從地面下往上看（和滑鼠轉動的限制一樣）
      allowed: (dir) => dir.y > -0.5,
    });

    ecs.addSystem({
      name: 'terrain-editor',
      phase: 'lateUpdate',
      run: (_w, t) => {
        const v = this.terrainPlugin.controller.viewOf(this.entity);
        if (v !== this.lastView) {
          this.lastView = v;
          if (v) {
            setTerrainOverlay(v.material, this.overlay);
            this.onBuilt?.();
            // 先編譯 GPU 筆刷（第一筆不卡）；下一幀做，地形先畫出來
            requestAnimationFrame(() => {
              if (!this.stroking) void this.terrainPlugin.controller.prewarmBrush(this.entity);
              if (!this.play) this.precompile(this.playBody);
            });
          }
        }
        if (this.play) {
          this.stepPlay(Math.min(0.05, t.delta));
          return;
        }
        this.stepViewAnim(t.delta);
        this.gizmo.update();
        // 攝影機在動時，滑鼠底下的位置也跟著變
        if (this.lastPointer) this.updateHover();
        if (this.stroking && this.hover) {
          this.onStroke?.(this.hover, Math.min(0.05, t.delta), this.strokeFirst, this.pressure, this.strokeMod);
          this.strokeFirst = false;
          this.updateRing();
        }
      },
    });
    this.engine.start();
  }

  /** 換成另一塊地形（重新建立網格、材質；第一次時鏡頭對準整塊地形） */
  setData(data: TerrainData, frame: boolean): void {
    this.data = data;
    this.updateAxis();
    this.tileXs = [];
    this.tileZs = [];
    this.updateTileLines();
    this.world.require(this.entity, Terrain).data = data;
    if (frame) this.frameAll();
  }

  /** 材質要重新建立（貼圖換了、層數變了） */
  rebuild(): void {
    if (!this.data) return;
    // 換成新的物件，Terrain 才會重新建立
    this.data = { ...this.data };
    this.world.require(this.entity, Terrain).data = this.data;
  }

  /** 高度或貼圖混合改了：更新網格（只更新 rect）與貼圖 */
  refresh(rect?: GridRect | null): void {
    this.terrainPlugin.controller.refresh(this.entity, rect);
    this.updateRing();
    if (this.symmetry !== 'none') this.updateAxis();
    this.updateGuide();
    this.updateMarkers();
  }

  /** 開始畫一筆（碰撞體、植被放開滑鼠才更新） */
  beginStroke(): void {
    this.terrainPlugin.controller.beginStroke(this.entity);
  }

  /** 高度筆刷畫一下（WebGPU 時在 GPU 上算） */
  paintHeights(
    ...args: Parameters<TerrainPluginController['paintHeights']> extends [unknown, ...infer R] ? R : never
  ): GridRect | null {
    const rect = this.terrainPlugin.controller.paintHeights(this.entity, ...args);
    if (rect) this.updateRing();
    return rect;
  }

  /**
   * 某一點現在的高度：GPU 筆刷正在畫時從 GPU 讀回（CPU 的高度圖放開滑鼠才更新）
   * @param x 地形座標的 x
   * @param z 地形座標的 z
   */
  peekHeight(x: number, z: number): Promise<number | null> {
    return this.terrainPlugin.controller.peekHeight(this.entity, x, z);
  }

  /** 正在畫（按著左鍵） */
  get isStroking(): boolean {
    return this.stroking;
  }

  /**
   * 對稱繪製：筆刷的圓也畫在鏡像的位置，畫出對稱軸（地形的中心線）
   * @param mode none：不對稱；x：左右（對 x = 0 鏡像）；z：前後；xz：四向
   */
  setSymmetry(mode: 'none' | 'x' | 'z' | 'xz'): void {
    this.symmetry = mode;
    this.updateRing();
    this.updateAxis();
  }

  /**
   * 區塊的格線（大地圖）：x 固定的線與 z 固定的線，貼著地面；都空的時候不畫
   * @param xs 每一條直線的 x
   * @param zs 每一條橫線的 z
   */
  setTileLines(xs: number[], zs: number[]): void {
    this.tileXs = xs;
    this.tileZs = zs;
    this.updateTileLines();
  }

  private updateTileLines(): void {
    const data = this.data;
    this.tileLines.visible = !!data && (this.tileXs.length > 0 || this.tileZs.length > 0);
    if (!data || !this.tileLines.visible) return;
    const hm = data.heights;
    const out: number[] = [];
    const step = Math.max(0.5, Math.min(hm.cellX, hm.cellZ) * 2);
    const line = (fixed: number, alongX: boolean) => {
      const len = alongX ? hm.sizeX : hm.sizeZ;
      const n = Math.max(2, Math.ceil(len / step));
      for (let i = 0; i < n; i++)
        for (const t of [i / n, (i + 1) / n]) {
          const a = -len / 2 + t * len;
          const x = alongX ? a : fixed;
          const z = alongX ? fixed : a;
          out.push(x, hm.sample(x, z) + 0.12, z);
        }
    };
    for (const x of this.tileXs) line(x, false);
    for (const z of this.tileZs) line(z, true);
    this.tileLines.geometry.dispose();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(out), 3));
    this.tileLines.geometry = g;
  }

  private updateAxis(): void {
    const data = this.data;
    const mode = this.symmetry;
    this.axisLines.visible = !!data && mode !== 'none';
    if (!data || mode === 'none') return;
    const hm = data.heights;
    const out: number[] = [];
    const line = (horizontal: boolean) => {
      const len = horizontal ? hm.sizeX : hm.sizeZ;
      const n = Math.max(2, Math.ceil(len / Math.max(0.5, Math.min(hm.cellX, hm.cellZ))));
      for (let i = 0; i < n; i++)
        for (const t of [i / n, (i + 1) / n]) {
          const a = -len / 2 + t * len;
          const x = horizontal ? a : 0;
          const z = horizontal ? 0 : a;
          out.push(x, hm.sample(x, z) + 0.1, z);
        }
    };
    // 左右鏡像：對稱軸是 x = 0（沿著 z 的線）；前後鏡像：z = 0
    if (mode === 'x' || mode === 'xz') line(false);
    if (mode === 'z' || mode === 'xz') line(true);
    this.axisLines.geometry.dispose();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(out), 3));
    this.axisLines.geometry = g;
  }

  /** 放開滑鼠：GPU 上畫的高度讀回來，更新碰撞體、植被 */
  endStroke(): Promise<GridRect | null> {
    return this.terrainPlugin.controller.endStroke(this.entity);
  }

  /** 植被密度改了（rect 是密度圖的範圍）或植被種類改了（不給 rect）：重建植被 */
  refreshFoliage(rect?: GridRect | null): void {
    this.terrainPlugin.controller.refreshFoliage(this.entity, rect);
  }

  /** 植被在這個範圍（地形座標）重建（擺放的位置改了、規則用到的貼圖改了） */
  refreshFoliageArea(rect: { x0: number; z0: number; x1: number; z1: number }): void {
    this.terrainPlugin.controller.refreshFoliageArea(this.entity, rect);
  }

  /** 每種植被幾棵 */
  foliageCounts(): number[] {
    return this.terrainPlugin.controller.foliageCounts(this.entity);
  }

  /**
   * 即時改第 i 個湖的水位、顏色（拖拉滑桿時）
   * @param i 第幾個湖
   * @param lake 設定
   */
  updateLake(i: number, lake: TerrainLakeDef): void {
    const v = this.terrainPlugin.controller.viewOf(this.entity);
    const m = v?.lakes.children[i] as THREE.Mesh | undefined;
    if (!v || !m) return;
    const w = v.data.file.water;
    updateWaterMesh(m, {
      ...defaultTerrainWater(lake.level),
      ...(w ?? {}),
      ...lake,
    });
  }

  /** 湖、池塘改了：重建它們的水面 */
  refreshLakes(): void {
    this.terrainPlugin.controller.refreshLakes(this.entity);
  }

  /** 擺在地形上的模型移動、轉向、縮放了（數量、模型沒變）：只重新擺放 */
  updateProps(): void {
    this.terrainPlugin.controller.updateProps(this.entity);
  }

  /** 植被的碰撞體（尋路預覽避開樹幹、石頭） */
  foliageColliders(): ReturnType<TerrainPluginController['foliageColliders']> {
    return this.terrainPlugin.controller.foliageColliders(this.entity);
  }

  /** 擺在地形上的模型改了：重新放上去 */
  refreshProps(): void {
    this.terrainPlugin.controller.refreshProps(this.entity);
  }

  /**
   * 顯示 3D 場景編輯器的物件（唯讀；半透明、不擋滑鼠）：每個是模型與它在地形區域座標裡的矩陣
   * @param list 模型（null：不顯示）
   */
  setSceneRefs(list: { object: THREE.Object3D; matrix: THREE.Matrix4 }[] | null): void {
    for (const c of [...this.sceneRefs.children]) c.removeFromParent();
    for (const { object, matrix } of list ?? []) {
      const holder = new THREE.Group();
      holder.matrixAutoUpdate = false;
      holder.matrix.copy(matrix);
      const obj = object.clone(true);
      obj.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh) return;
        m.raycast = () => {};
        const mats = (Array.isArray(m.material) ? m.material : [m.material]).map((mat) => {
          const c = mat.clone();
          c.transparent = true;
          c.opacity = 0.55;
          c.depthWrite = false;
          return c;
        });
        m.material = Array.isArray(m.material) ? mats : mats[0];
      });
      holder.add(obj);
      this.sceneRefs.add(holder);
    }
  }

  /** 貼花改了（新增、刪掉、換種類）：重建 */
  refreshDecals(): void {
    this.terrainPlugin.controller.refreshDecals(this.entity);
  }

  /** 貼花的位置、大小、轉向、顏色改了：只重新貼 */
  updateDecals(): void {
    this.terrainPlugin.controller.updateDecals(this.entity);
  }

  /**
   * 光線預覽（只在編輯器裡，不存進地形檔案）：太陽的時間與方位、亮度、霧
   * @param o hour：幾點（0～24，太陽從東邊升起，12 點最高）；azimuth：方位（度，轉動整個太陽的路徑）；
   *   intensity：亮度倍率；fog：霧的濃度（0：沒有霧）與顏色；null：回到預設的光線
   */
  setLighting(o: { hour: number; azimuth: number; intensity: number; fog: number; fogColor: string } | null): void {
    const w = this.world;
    const sunT = w.require(this.lights.sun, Transform);
    const sunL = w.require(this.lights.sun, Light);
    const ambL = w.require(this.lights.ambient, Light);
    this.lightBase ??= {
      sun: sunT.position.clone(),
      sunIntensity: sunL.intensity,
      ambientIntensity: ambL.intensity,
    };
    const base = this.lightBase;
    const scene = this.render.scene;
    if (!o) {
      sunT.position.copy(base.sun);
      sunL.intensity = base.sunIntensity;
      sunL.color = 0xffffff;
      ambL.intensity = base.ambientIntensity;
      ambL.color = 0xffffff;
      scene.fog = null;
      return;
    }
    // 太陽的高度：6 點從地平線升起、12 點最高（70°）、18 點落下
    const t = (o.hour - 6) / 12;
    const elev = Math.sin(Math.PI * t) * 70;
    const day = Math.max(0, Math.min(1, (elev + 4) / 14));
    // 方位：早上在東（+x）、傍晚在西，中午偏南；azimuth 轉動整條路徑
    const az = ((o.azimuth + 90 - t * 180) * Math.PI) / 180;
    const e = (Math.max(-10, elev) * Math.PI) / 180;
    const dist = base.sun.length() || 10;
    sunT.position.set(
      Math.cos(az) * Math.cos(e) * dist,
      Math.max(0.2, Math.sin(e) * dist),
      Math.sin(az) * Math.cos(e) * dist,
    );
    // 低角度時偏暖色；夜晚是很暗的藍色
    const warm = 1 - Math.min(1, Math.max(0, elev) / 25);
    const sun = new THREE.Color(1, 1 - warm * 0.35, 1 - warm * 0.6);
    sunL.color = sun.getHex();
    sunL.intensity = base.sunIntensity * o.intensity * day;
    ambL.color = new THREE.Color()
      .lerpColors(new THREE.Color(0.35, 0.42, 0.65), new THREE.Color(1, 1, 1), day)
      .getHex();
    ambL.intensity = base.ambientIntensity * o.intensity * (0.25 + 0.75 * day);
    scene.fog = o.fog > 0 ? new THREE.FogExp2(o.fogColor, o.fog * 0.02) : null;
  }

  /**
   * 真實光影（物理天空、天空光、太陽陰影；見 src/render/environment.ts）；null 關掉
   * @param s 設定
   */
  setEnvironment(s: Partial<EnvironmentSettings> | null): void {
    setEnvironment(this.render, s);
  }

  /**
   * 環境光遮蔽（AO，螢幕空間的 GTAO）：山谷、坡腳、樹根、物件和地面的交界變暗，地形的起伏更立體。
   * 開的時候才裝後製外掛（關掉時移除，平常的編輯不多花效能）；色調映射照舊（開真實光影時用它的）
   * @param o radius：取樣半徑（公尺）；intensity：強度；null 關掉
   */
  setAO(o: { radius: number; intensity: number } | null): void {
    let fx = this.engine.getPlugin<PostProcessingPlugin>('postfx');
    if (!o) {
      if (fx) this.engine.removePlugin('postfx');
      return;
    }
    if (!fx) {
      // 編輯器原本不做色調映射：後製也不做（開著真實光影時後製會改用它的）
      fx = new PostProcessingPlugin({ toneMapping: 'none' });
      this.engine.use(fx);
    }
    fx.settings.ao.enabled = true;
    fx.settings.ao.radius = o.radius;
    fx.settings.ao.intensity = o.intensity;
  }

  /** 即時改水面的水位、顏色（拖拉滑桿時） */
  updateWater(water: NonNullable<TerrainData['file']['water']>): void {
    const w = this.terrainPlugin.controller.viewOf(this.entity)?.water;
    if (w) updateWaterMesh(w, water);
  }

  /** 改一層的顏色（馬上生效） */
  setLayerColor(i: number, color: string): void {
    this.terrainPlugin.controller.viewOf(this.entity)?.material.colors[i]?.set(color);
  }

  /** 改一層的重複次數（馬上生效） */
  setLayerTile(i: number, tile: number): void {
    const u = this.terrainPlugin.controller.viewOf(this.entity)?.material.tiles[i];
    if (u) u.value = tile;
  }

  /**
   * 疊加顯示：坡度、等高線、能不能走；colliders 為 true 時畫出植被的碰撞體
   * @param overlay 設定
   * @param colliders 顯示植被的碰撞體
   */
  setOverlay(overlay: TerrainOverlay, colliders: boolean): void {
    this.overlay = overlay;
    const v = this.terrainPlugin.controller.viewOf(this.entity);
    if (v) setTerrainOverlay(v.material, overlay);
    this.showColliders = colliders;
    this.updateColliders();
  }

  /** 植被的碰撞體外框重畫（植被改了之後） */
  updateColliders(): void {
    this.colliderLines.visible = this.showColliders;
    if (!this.showColliders) return;
    const list = this.terrainPlugin.controller.foliageColliders(this.entity);
    const out: number[] = [];
    const seg = 12;
    const p = new THREE.Vector3();
    const q = new THREE.Vector3();
    for (const c of list) {
      // 圓柱（膠囊也畫成圓柱）：上下兩個圓與四條直線；球：三個圓
      const rings: [number, THREE.Vector3, THREE.Vector3][] =
        c.shape === 'ball'
          ? [
              [0, new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, 1)],
              [0, new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0)],
              [0, new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)],
            ]
          : [
              [-c.halfHeight, new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, 1)],
              [c.halfHeight, new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, 1)],
            ];
      for (const [y, a, b] of rings)
        for (let i = 0; i < seg; i++) {
          const t0 = (i / seg) * Math.PI * 2;
          const t1 = ((i + 1) / seg) * Math.PI * 2;
          for (const [t, v] of [
            [t0, p],
            [t1, q],
          ] as const) {
            v.set(0, y, 0)
              .addScaledVector(a, Math.cos(t) * c.radius)
              .addScaledVector(b, Math.sin(t) * c.radius)
              .applyQuaternion(c.rotation)
              .add(c.position);
          }
          out.push(p.x, p.y, p.z, q.x, q.y, q.z);
        }
      if (c.shape !== 'ball')
        for (let i = 0; i < 4; i++) {
          const t = (i / 4) * Math.PI * 2;
          const dx = Math.cos(t) * c.radius;
          const dz = Math.sin(t) * c.radius;
          p.set(dx, -c.halfHeight, dz).applyQuaternion(c.rotation).add(c.position);
          q.set(dx, c.halfHeight, dz).applyQuaternion(c.rotation).add(c.position);
          out.push(p.x, p.y, p.z, q.x, q.y, q.z);
        }
    }
    this.colliderLines.geometry.dispose();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(out), 3));
    this.colliderLines.geometry = g;
  }

  /** 試玩中 */
  get playing(): boolean {
    return !!this.play;
  }

  /**
   * 開始試玩：角色放在 (x, z)（省略時放在攝影機看的地方）
   * @param maxSlope 走得上去的最大坡度（度）
   */
  startPlay(maxSlope: number, at?: { x: number; z: number }): void {
    const data = this.data;
    if (!data || this.play) return;
    const w = this.world;
    const restore = this.getCamera();
    const spot = at ?? { x: restore.target[0], z: restore.target[2] };
    const hm = data.heights;
    const holes = () => this.data?.holes;
    // 站得上去的東西：橋、隧道口、模型（從腳上面一點往下找，比地面高時站在上面）
    const tv = this.terrainPlugin.controller.viewOf(this.entity);
    const solids = tv ? [tv.roads, tv.props] : [];
    const downDir = new THREE.Vector3(0, -1, 0);
    const from = new THREE.Vector3();
    const ray = new THREE.Raycaster();
    let ref: Walker | null = null;
    const groundAt = (x: number, z: number) => {
      const g = (holes()?.sample(x, z, 0) ?? 0) >= 0.5 ? Number.NaN : this.data!.heights.sample(x, z);
      if (!ref || !solids.some((o) => o.children.length)) return g;
      from.set(x, ref.y + 0.8, z);
      ray.set(from, downDir);
      ray.far = 50;
      const hit = ray.intersectObjects(solids, true)[0];
      return hit && (!Number.isFinite(g) || hit.point.y > g) ? hit.point.y : g;
    };
    const walker = new Walker(groundAt, spot.x, spot.z, {
      maxSlope,
      water: (x, z) => (this.data ? waterLevelAt(this.data.file, x, z) : null),
      inside: (x, z) => hm.contains(x, z),
    });
    ref = walker;
    const body = this.playModel?.object ?? this.playBody;
    body.visible = true;
    const bodyEntity = w.spawn(Transform, SceneObject.with({ object: body }));
    // 路線重新開始
    this.trailCount = 0;
    this.trail.geometry.setDrawRange(0, 0);
    if (!this.trail.parent) this.render.scene.add(this.trail);
    this.trail.visible = true;
    // 拿掉攝影機控制（離開時加回去）
    const orbit = { ...w.require(this.camera, OrbitControl) } as Record<string, unknown>;
    w.remove(this.camera, OrbitControl);
    const keys = new Set<string>();
    const down = (e: KeyboardEvent) => {
      // 試玩時鍵盤都給角色（不觸發編輯器的快速鍵）
      e.stopImmediatePropagation();
      if (e.code === 'Escape') {
        e.preventDefault();
        this.stopPlay();
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        if (!e.repeat && this.play) this.play.jump = true;
      }
      if (!e.repeat && this.play && e.code === 'KeyV') this.play.firstPerson = !this.play.firstPerson;
      if (!e.repeat && this.play && e.code === 'KeyR') this.restartPlay();
      keys.add(e.code);
    };
    const up = (e: KeyboardEvent) => {
      e.stopImmediatePropagation();
      keys.delete(e.code);
    };
    const blur = () => keys.clear();
    const wheel = (e: WheelEvent) => {
      if (!this.play) return;
      e.preventDefault();
      e.stopPropagation();
      this.play.distance = Math.max(2, Math.min(30, this.play.distance * Math.exp(e.deltaY * 0.001)));
    };
    addEventListener('keydown', down, true);
    addEventListener('keyup', up, true);
    addEventListener('blur', blur);
    this.container.addEventListener('wheel', wheel, { capture: true, passive: false });
    const [px, , pz] = restore.position;
    this.viewAnim = null;
    this.gizmo.setVisible(false);
    this.play = {
      walker,
      body,
      bodyEntity,
      keys,
      jump: false,
      yaw: Math.atan2(px - spot.x, pz - spot.z),
      pitch: 0.35,
      distance: 7,
      bodyOffset: this.playModel ? 0 : 0.9,
      firstPerson: false,
      time: 0,
      walked: 0,
      last: { x: walker.x, y: walker.y, z: walker.z },
      heading: Math.atan2(px - spot.x, pz - spot.z) + Math.PI,
      restore,
      orbit,
      off: () => {
        removeEventListener('keydown', down, true);
        removeEventListener('keyup', up, true);
        removeEventListener('blur', blur);
        this.container.removeEventListener('wheel', wheel, { capture: true });
      },
    };
    this.ring.visible = false;
    this.lastPointer = null;
    this.setHover(null);
  }

  /** 結束試玩：攝影機回到原來的地方（走過的路線留在地上） */
  stopPlay(): void {
    const p = this.play;
    if (!p) return;
    this.play = null;
    p.off();
    p.body.visible = true;
    this.world.destroy(p.bodyEntity);
    this.world.add(this.camera, OrbitControl, p.orbit as never);
    this.setCamera(p.restore);
    this.gizmo.setVisible(true);
    this.onPlayEnd?.(this.playStats(p));
  }

  /** 回到起點、重新計時（R） */
  private restartPlay(): void {
    const p = this.play;
    if (!p) return;
    p.walker.respawn();
    p.time = 0;
    p.walked = 0;
    p.last = { x: p.walker.x, y: p.walker.y, z: p.walker.z };
    this.trailCount = 0;
    this.trail.geometry.setDrawRange(0, 0);
  }

  /** 清掉試玩走過的路線 */
  clearTrail(): void {
    this.trailCount = 0;
    this.trail.geometry.setDrawRange(0, 0);
    this.trail.visible = false;
  }

  private playStats(p: NonNullable<typeof this.play>): PlayStats {
    return { time: p.time, distance: p.walked, speed: 0, firstPerson: p.firstPerson, swimming: p.walker.swimming };
  }

  /** 路線加一點（離上一點超過半公尺才加） */
  private addTrailPoint(x: number, y: number, z: number): void {
    const pos = this.trail.geometry.getAttribute('position') as THREE.BufferAttribute;
    const n = this.trailCount;
    if (n > 0) {
      const dx = pos.getX(n - 1) - x;
      const dz = pos.getZ(n - 1) - z;
      if (dx * dx + dz * dz < 0.25) return;
    }
    if (n >= TRAIL_MAX) return;
    pos.setXYZ(n, x, y + 0.15, z);
    pos.needsUpdate = true;
    this.trailCount = n + 1;
    this.trail.geometry.setDrawRange(0, this.trailCount);
  }

  private stepPlay(dt: number): void {
    const p = this.play!;
    const k = p.keys;
    const axis = (a: string[], b: string[]) => (a.some((c) => k.has(c)) ? 1 : 0) - (b.some((c) => k.has(c)) ? 1 : 0);
    p.walker.step(
      {
        forward: axis(['KeyW', 'ArrowUp'], ['KeyS', 'ArrowDown']),
        right: axis(['KeyD', 'ArrowRight'], ['KeyA', 'ArrowLeft']),
        jump: p.jump,
        run: k.has('ShiftLeft') || k.has('ShiftRight'),
        yaw: p.yaw,
      },
      dt,
    );
    p.jump = false;
    const w = p.walker;
    // 計時、距離、面向移動的方向
    const dx = w.x - p.last.x;
    const dz = w.z - p.last.z;
    const moved = Math.hypot(dx, dz);
    // 掉下去重生（一下子移動很遠）不算距離
    if (moved < 5) p.walked += Math.hypot(moved, w.y - p.last.y);
    p.time += dt;
    const speed = dt > 0 ? moved / dt : 0;
    if (moved > 1e-4 && moved < 5) {
      const target = Math.atan2(dx, dz);
      let d = target - p.heading;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      p.heading += d * Math.min(1, dt * 12);
    }
    p.last = { x: w.x, y: w.y, z: w.z };
    this.addTrailPoint(w.x, w.y, w.z);
    const t = this.world.require(p.bodyEntity, Transform);
    t.position.set(w.x, w.y + p.bodyOffset, w.z);
    t.rotation.setFromAxisAngle(new THREE.Vector3(0, 1, 0), p.heading);
    // 模型的動畫：走路時換成走路的動作
    const model = this.playModel;
    if (model?.mixer && p.body === model.object) {
      const walking = speed > 0.5 && !w.swimming ? 1 : 0;
      if (model.walk) {
        const cur = model.walk.getEffectiveWeight();
        const next = cur + (walking - cur) * Math.min(1, dt * 8);
        model.walk.setEffectiveWeight(next);
        model.walk.timeScale = Math.max(0.6, speed / 2.5);
        model.idle?.setEffectiveWeight(1 - next);
      }
      model.mixer.update(dt);
    }
    p.body.visible = !p.firstPerson;
    this.onPlayTick?.({ ...this.playStats(p), speed });
    const cam = this.world.require(this.camera, Transform);
    if (p.firstPerson) {
      // 第一人稱：眼睛的高度，往 yaw 的反方向看（和第三人稱的攝影機一樣用滑鼠拖曳轉）
      const eye = new THREE.Vector3(w.x, w.y + 1.65, w.z);
      cam.position.copy(eye);
      const cp = Math.cos(p.pitch);
      lookAt(
        cam,
        new THREE.Vector3(eye.x - Math.sin(p.yaw) * cp, eye.y - Math.sin(p.pitch), eye.z - Math.cos(p.yaw) * cp),
      );
      return;
    }
    // 攝影機在角色後上方
    const head = new THREE.Vector3(w.x, w.y + 1.6, w.z);
    const cp = Math.cos(p.pitch);
    cam.position.set(
      head.x + Math.sin(p.yaw) * cp * p.distance,
      head.y + Math.sin(p.pitch) * p.distance,
      head.z + Math.cos(p.yaw) * cp * p.distance,
    );
    // 不要鑽到地面下
    const data = this.data;
    if (data?.heights.contains(cam.position.x, cam.position.z))
      cam.position.y = Math.max(cam.position.y, data.heights.sample(cam.position.x, cam.position.z) + 0.4);
    lookAt(cam, head);
  }

  /** 攝影機的位置與看的點（相機書籤用） */
  getCamera(): { position: [number, number, number]; target: [number, number, number] } {
    const t = this.world.require(this.camera, Transform);
    const o = this.world.require(this.camera, OrbitControl);
    const target = o.target ?? new THREE.Vector3();
    return {
      position: t.position.toArray() as [number, number, number],
      target: target.toArray() as [number, number, number],
    };
  }

  /** 攝影機移到書籤的位置 */
  setCamera(c: { position: [number, number, number]; target: [number, number, number] }): void {
    const t = this.world.require(this.camera, Transform);
    const o = this.world.require(this.camera, OrbitControl);
    t.position.fromArray(c.position);
    o.target = new THREE.Vector3().fromArray(c.target);
    lookAt(t, o.target);
  }

  /** 攝影機平移到看著 (x, z)（小地圖點一下） */
  jumpTo(x: number, z: number): void {
    if (!this.data) return;
    const t = this.world.require(this.camera, Transform);
    const o = this.world.require(this.camera, OrbitControl);
    const y = this.data.heights.sample(x, z);
    const target = o.target ?? new THREE.Vector3();
    const d = new THREE.Vector3(x, y, z).sub(target);
    t.position.add(d);
    o.target = target.clone().add(d);
    lookAt(t, o.target);
  }

  /** 小地圖用：攝影機在地面上的位置與看的方向（弧度，從 +x 往 +z） */
  cameraOnMap(): { x: number; z: number; tx: number; tz: number } {
    const t = this.world.require(this.camera, Transform);
    const o = this.world.require(this.camera, OrbitControl);
    const target = o.target ?? new THREE.Vector3();
    return { x: t.position.x, z: t.position.z, tx: target.x, tz: target.z };
  }

  /** 筆刷的半徑（畫圓用） */
  setBrushRadius(r: number): void {
    this.radius = r;
    this.updateRing();
  }

  /**
   * 筆刷的外框：圓形，或形狀圖的正方形（旋轉 angle 弧度）
   * @param square 是形狀圖
   * @param angle 旋轉
   */
  setBrushShape(square: boolean, angle: number): void {
    this.brushSquare = square;
    this.brushAngle = angle;
    this.updateRing();
  }

  /**
   * 輔助線：貼著地面畫一條折線（坡道、路、河）；null 時不畫
   * @param points 地形座標的點
   * @param color 顏色
   */
  setGuide(points: { x: number; z: number }[] | null, color = 0x5ee0ff): void {
    this.guidePoints = points && points.length >= 2 ? points : null;
    (this.guide.material as THREE.LineBasicMaterial).color.set(color);
    this.updateGuide();
  }

  /**
   * 曲線的控制點（小圓圈；選取的那一點是黃色）
   * @param points 地形座標的點
   * @param selected 選取的是第幾點（-1：沒有；可以是好幾點）
   */
  setMarkers(points: { x: number; z: number }[], selected: number | ReadonlySet<number>): void {
    this.markerPoints = points;
    this.markerSelected = typeof selected === 'number' ? new Set(selected >= 0 ? [selected] : []) : selected;
    this.updateMarkers();
  }

  private updateMarkers(): void {
    const data = this.data;
    const pos: number[] = [];
    const col: number[] = [];
    if (data) {
      const seg = 16;
      this.markerPoints.forEach((p, k) => {
        const sel = this.markerSelected.has(k);
        const r = sel ? 1.1 : 0.8;
        const [cr, cg, cb] = sel ? [1, 0.82, 0.4] : [1, 1, 1];
        for (let i = 0; i < seg; i++) {
          for (const t of [i / seg, (i + 1) / seg]) {
            const x = p.x + Math.cos(t * Math.PI * 2) * r;
            const z = p.z + Math.sin(t * Math.PI * 2) * r;
            pos.push(x, data.heights.sample(x, z) + 0.2, z);
            col.push(cr, cg, cb);
          }
        }
      });
    }
    this.markers.geometry.dispose();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
    this.markers.visible = pos.length > 0;
    this.markers.geometry = g;
  }

  /** 洞改了：更新畫面與碰撞體（第一次有洞時重建材質） */
  refreshHoles(): void {
    this.terrainPlugin.controller.refreshHoles(this.entity);
  }

  /** 路與河改了：重建河的水面 */
  refreshPaths(): void {
    this.terrainPlugin.controller.refreshPaths(this.entity);
  }

  private updateGuide(): void {
    const pts = this.guidePoints;
    const data = this.data;
    this.guide.visible = !!pts && pts.length >= 2 && !!data;
    if (!pts || pts.length < 2 || !data) return;
    const out: number[] = [];
    const step = Math.max(0.25, Math.min(data.heights.cellX, data.heights.cellZ));
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / step));
      for (let k = 0; k <= n; k++) {
        if (i > 0 && k === 0) continue;
        const x = a.x + ((b.x - a.x) * k) / n;
        const z = a.z + ((b.z - a.z) * k) / n;
        out.push(x, data.heights.sample(x, z) + 0.15, z);
      }
    }
    this.guide.geometry.dispose();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(out), 3));
    this.guide.geometry = g;
  }

  /** 螢幕的位置（clientX、clientY）在地形上的點；滑鼠現在的位置用 hoverPoint */
  get hoverPoint(): TerrainPoint | null {
    return this.hover;
  }

  /** 鏡頭對準整塊地形 */
  /** 攝影機繞著轉的點 */
  private orbitTarget(): THREE.Vector3 {
    return this.world.require(this.camera, OrbitControl).target ?? new THREE.Vector3();
  }

  /** 攝影機相對看的點的球座標 */
  private cameraSpherical(): THREE.Spherical {
    const t = this.world.require(this.camera, Transform);
    return new THREE.Spherical().setFromVector3(t.position.clone().sub(this.orbitTarget()));
  }

  /** 攝影機放到看的點的球座標 s（上下的角度限制和滑鼠轉動一樣） */
  private setCameraSpherical(s: THREE.Spherical): void {
    const o = this.world.require(this.camera, OrbitControl);
    const t = this.world.require(this.camera, Transform);
    s.phi = THREE.MathUtils.clamp(s.phi, Math.max(0.02, o.minPolarAngle), o.maxPolarAngle);
    s.makeSafe();
    const target = this.orbitTarget();
    t.position.copy(target).add(new THREE.Vector3().setFromSpherical(s));
    lookAt(t, target);
  }

  /**
   * 攝影機平滑地轉到從 dir 那一邊看（距離、看的點不變；正上方往下看時 -z 在畫面上面）
   * @param dir 從看的點指向攝影機的方向
   */
  viewFrom(dir: THREE.Vector3): void {
    if (this.play) return;
    const from = this.cameraSpherical();
    const to = new THREE.Spherical().setFromVector3(dir.clone().normalize());
    to.radius = from.radius;
    // 正上方：水平角度沒有意義，用 0（x 在右、-z 在上）
    if (to.phi < 0.05) to.theta = 0;
    // 水平角度走近的那一邊
    let d = to.theta - from.theta;
    d = Math.atan2(Math.sin(d), Math.cos(d));
    to.theta = from.theta + d;
    this.viewAnim = { from, to, t: 0, duration: 0.35 };
  }

  /** 視角動畫的一步 */
  private stepViewAnim(dt: number): void {
    const a = this.viewAnim;
    if (!a) return;
    a.t = Math.min(1, a.t + dt / a.duration);
    const k = a.t < 0.5 ? 4 * a.t ** 3 : 1 - (-2 * a.t + 2) ** 3 / 2;
    const s = new THREE.Spherical(
      a.from.radius,
      a.from.phi + (a.to.phi - a.from.phi) * k,
      a.from.theta + (a.to.theta - a.from.theta) * k,
    );
    this.setCameraSpherical(s);
    if (a.t >= 1) this.viewAnim = null;
  }

  frameAll(): void {
    if (!this.data) return;
    const { sizeX, sizeZ } = this.data.heights;
    const [, hi] = this.data.heights.range();
    const d = Math.max(sizeX, sizeZ);
    const t = this.world.require(this.camera, Transform);
    t.position.set(0, hi + d * 0.6, d * 0.85);
    const orbit = this.world.require(this.camera, OrbitControl);
    orbit.target = new THREE.Vector3(0, Math.max(0, hi * 0.3), 0);
    orbit.maxDistance = d * 4;
    this.world.require(this.camera, Camera).far = Math.max(1000, d * 6);
    // OrbitControl 下一幀從新的位置繼續
    lookAt(t, orbit.target);
  }

  private updateHover(): void {
    if (!this.lastPointer || !this.data) return this.setHover(null);
    this.setHover(this.pick(this.lastPointer.x, this.lastPointer.y));
  }

  private setHover(p: TerrainPoint | null): void {
    const changed =
      (p === null) !== (this.hover === null) || (p && this.hover && (p.x !== this.hover.x || p.z !== this.hover.z));
    this.hover = p;
    this.updateRing();
    if (changed) this.onHover?.(p);
  }

  private readonly ray = new THREE.Raycaster();

  /** 螢幕座標 → 地形上的點（沒有打到時 null） */
  pick(clientX: number, clientY: number): TerrainPoint | null {
    const data = this.data;
    const cam = this.render.activeCameraObject;
    if (!data || !cam) return null;
    const rect = this.container.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.ray.setFromCamera(ndc, cam);
    // 和地形網格的射線檢測同一個算法（mesh.ts 的 intersectTerrain）
    const hit = intersectTerrain(data.heights, this.ray.ray);
    return hit ? { x: hit.point.x, z: hit.point.z, y: hit.point.y } : null;
  }

  private updateRing(): void {
    const p = this.hover;
    const data = this.data;
    this.ring.visible = !!p && !!data;
    const mirrors: [number, number][] =
      this.symmetry === 'x'
        ? [[-1, 1]]
        : this.symmetry === 'z'
          ? [[1, -1]]
          : this.symmetry === 'xz'
            ? [
                [-1, 1],
                [1, -1],
                [-1, -1],
              ]
            : [];
    this.mirrorRings.forEach((r, k) => {
      r.visible = !!p && !!data && k < mirrors.length;
    });
    if (!p || !data) return;
    this.drawRing(this.ring, p.x, p.z, this.brushAngle);
    mirrors.forEach(([sx, sz], k) => {
      // 鏡像的形狀：一個方向鏡像時旋轉相反，兩個方向都鏡像時轉 180°
      const a = sx * sz < 0 ? -this.brushAngle : this.brushAngle + (sx < 0 ? Math.PI : 0);
      this.drawRing(this.mirrorRings[k], p.x * sx, p.z * sz, a);
    });
  }

  private drawRing(ring: THREE.Line, px: number, pz: number, angle: number): void {
    const data = this.data!;
    const p = { x: px, z: pz };
    const pos = ring.geometry.getAttribute('position') as THREE.BufferAttribute;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    for (let i = 0; i <= this.ringPoints; i++) {
      const t = i / this.ringPoints;
      let u: number;
      let v: number;
      if (this.brushSquare) {
        // 正方形的四個邊（每邊 1/4 的點）
        const side = Math.min(3, Math.floor(t * 4));
        const f = t * 4 - side;
        [u, v] = [
          [-1 + 2 * f, -1],
          [1, -1 + 2 * f],
          [1 - 2 * f, 1],
          [-1, 1 - 2 * f],
        ][side];
      } else {
        u = Math.cos(t * Math.PI * 2);
        v = Math.sin(t * Math.PI * 2);
      }
      // 和 brushWeightAt 一樣的旋轉（形狀圖的座標 → 地形座標）
      const x = p.x + (u * c - v * s) * this.radius;
      const z = p.z + (u * s + v * c) * this.radius;
      pos.setXYZ(i, x, data.heights.sample(x, z) + 0.05, z);
    }
    pos.needsUpdate = true;
  }
}

/** 數位板的筆壓（0～1）；滑鼠、觸控、不支援筆壓時 1 */
function penPressure(e: PointerEvent): number {
  return e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 1;
}

/** 空的線（還沒有點）：先放一個空的 position，著色器編譯時才找得到 */
function emptyGeometry(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
  return g;
}
