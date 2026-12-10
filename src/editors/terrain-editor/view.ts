/**
 * 地形編輯器的 3D 畫面：用引擎本身（TerrainPlugin 的 Terrain 元件）顯示正在編輯的地形，和遊戲裡一樣。
 *
 * 操作：左鍵拖曳用筆刷畫；Alt＋左鍵拖曳轉動視角；右鍵拖曳平移；滾輪縮放。
 * 筆刷的位置：從攝影機沿著滑鼠的方向一步一步往前，找到穿過地面的地方（比對網格的三角形快很多，大地形也順）。
 */
import * as THREE from 'three';
import { AssetPlugin } from '../../assets';
import { Engine } from '../../core';
import { EcsPlugin, type Entity, type World } from '../../ecs';
import { Camera, OrbitControl, RenderPlugin, SceneObject, spawn } from '../../render';
import { ScenePlugin, Transform } from '../../scene';
import { lookAt } from '../../scene/Transform';
import { type GridRect, Terrain, type TerrainData, TerrainPlugin } from '../../terrain';
import { VIEWPORT_BG } from '../shared/viewport';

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
  /** 按著左鍵時每幀呼叫（first：這一筆的第一次） */
  onStroke: ((p: TerrainPoint, dt: number, first: boolean) => void) | null = null;
  /** 地形建立好了（換了地形、層數變了…之後；植被的數量這時才有） */
  onBuilt: (() => void) | null = null;
  private lastView: unknown = null;
  /** 放開左鍵（一筆畫完：記錄復原） */
  onStrokeEnd: (() => void) | null = null;
  private strokeFirst = false;

  constructor(private readonly container: HTMLElement) {
    const ecs = new EcsPlugin();
    this.render = new RenderPlugin({ container, background: VIEWPORT_BG, shadows: true });
    this.engine.use(ecs).use(new ScenePlugin()).use(this.render).use(new AssetPlugin()).use(this.terrainPlugin);
    this.world = ecs.world;
    const w = this.world;
    spawn.defaultLights(w, { shadows: true });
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

    // 左鍵拖曳是筆刷：在攝影機控制之前攔下來（捕獲階段）；Alt＋左鍵、右鍵照常給攝影機
    container.addEventListener(
      'pointerdown',
      (e) => {
        if (e.button !== 0 || e.altKey || e.shiftKey || e.metaKey || e.ctrlKey) return;
        e.stopPropagation();
        container.setPointerCapture(e.pointerId);
        this.lastPointer = { x: e.clientX, y: e.clientY };
        this.updateHover();
        this.stroking = true;
        this.strokeFirst = true;
      },
      true,
    );
    container.addEventListener('pointermove', (e) => {
      this.lastPointer = { x: e.clientX, y: e.clientY };
      this.updateHover();
    });
    const end = () => {
      if (!this.stroking) return;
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

    ecs.addSystem({
      name: 'terrain-editor',
      phase: 'lateUpdate',
      run: (_w, t) => {
        const v = this.terrainPlugin.controller.viewOf(this.entity);
        if (v !== this.lastView) {
          this.lastView = v;
          if (v) this.onBuilt?.();
        }
        // 攝影機在動時，滑鼠底下的位置也跟著變
        if (this.lastPointer) this.updateHover();
        if (this.stroking && this.hover) {
          this.onStroke?.(this.hover, Math.min(0.05, t.delta), this.strokeFirst);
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
  }

  /** 植被密度改了（rect 是密度圖的範圍）或植被種類改了（不給 rect）：重建植被 */
  refreshFoliage(rect?: GridRect | null): void {
    this.terrainPlugin.controller.refreshFoliage(this.entity, rect);
  }

  /** 每種植被幾棵 */
  foliageCounts(): number[] {
    return this.terrainPlugin.controller.foliageCounts(this.entity);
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

  /** 筆刷的半徑（畫圓用） */
  setBrushRadius(r: number): void {
    this.radius = r;
    this.updateRing();
  }

  /** 鏡頭對準整塊地形 */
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
    const { origin: o, direction: d } = this.ray.ray;
    const hm = data.heights;
    const [lo, hi] = hm.range();
    // 先算射線進出地形外框的範圍，只在裡面找
    const box = new THREE.Box3(
      new THREE.Vector3(-hm.sizeX / 2, lo - 0.01, -hm.sizeZ / 2),
      new THREE.Vector3(hm.sizeX / 2, hi + 0.01, hm.sizeZ / 2),
    );
    const enter = this.ray.ray.intersectBox(box, new THREE.Vector3());
    if (!enter) return null;
    let t0 = enter.distanceTo(o);
    const step = Math.min(hm.cellX, hm.cellZ) * 0.5;
    const above = (t: number) => o.y + d.y * t - hm.sample(o.x + d.x * t, o.z + d.z * t);
    if (above(t0) < 0) return null; // 從地面下面看
    const far = t0 + Math.hypot(hm.sizeX, hm.sizeZ, hi - lo) + step;
    for (let t1 = t0 + step; t1 <= far; t1 += step) {
      const x = o.x + d.x * t1;
      const z = o.z + d.z * t1;
      if (!hm.contains(x, z) && t1 > t0 + step * 2 && (Math.abs(x) > hm.sizeX || Math.abs(z) > hm.sizeZ)) break;
      if (above(t1) <= 0) {
        // 二分法找交點
        let a = t0;
        let b = t1;
        for (let i = 0; i < 12; i++) {
          const m = (a + b) / 2;
          if (above(m) > 0) a = m;
          else b = m;
        }
        const x2 = o.x + d.x * b;
        const z2 = o.z + d.z * b;
        if (!hm.contains(x2, z2)) return null;
        return { x: x2, z: z2, y: hm.sample(x2, z2) };
      }
      t0 = t1;
    }
    return null;
  }

  private updateRing(): void {
    const p = this.hover;
    const data = this.data;
    this.ring.visible = !!p && !!data;
    if (!p || !data) return;
    const pos = this.ring.geometry.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i <= this.ringPoints; i++) {
      const a = (i / this.ringPoints) * Math.PI * 2;
      const x = p.x + Math.cos(a) * this.radius;
      const z = p.z + Math.sin(a) * this.radius;
      pos.setXYZ(i, x, data.heights.sample(x, z) + 0.05, z);
    }
    pos.needsUpdate = true;
  }
}
