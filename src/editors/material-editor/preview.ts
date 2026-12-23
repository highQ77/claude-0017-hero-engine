/**
 * 材質編輯器的預覽：用引擎本身（RenderPlugin、真實光影、AssetPlugin 載入模型）畫，看到的就是遊戲裡的樣子。
 *
 * - 形狀：球、方塊、平面、圓柱、圓環、環結，或專案的模型（套到模型的所有網格，原本的材質記下來，換模型時恢復）
 * - 環境：攝影棚（漸層天空）、真實光影的時段、專案的全景圖（.hdr）、外觀預設檔（.postfx.json 的 environment）
 * - 背景：天空、深色、棋盤格（看透明：放在物體後面、永遠面向攝影機的棋盤格看板）；地板可開關（接收陰影）
 * - 材質和材質描述 { material } 一樣用 applyMaterialFile 套用：拖滑桿不重新編譯；換了種類（基本、卡通、節點圖）才換材質物件
 * - 貼圖：同一個網址＋色彩空間只載入一張，重複／位移／旋轉直接改在那張貼圖上（拖滑桿時不會一直載入新的）
 */
import * as THREE from 'three';
import { AssetPlugin, Model } from '../../assets';
import ktx2 from '../../assets/ktx2';
import { Engine } from '../../core';
import { EcsPlugin, type Entity, type World } from '../../ecs';
import { Camera, OrbitControl, RenderPlugin, SceneObject } from '../../render';
import { applyMaterialFile, blankFileMaterial, type TextureOptions } from '../../render/descriptors';
import { setEnvironment } from '../../render/environment';
import type { EnvironmentSettings } from '../../render/environmentSettings';
import type { MaterialFile } from '../../render/materialFile';
import { ScenePlugin, Transform, math } from '../../scene';
import { ShaderPlugin } from '../../shaders';
import { shaderGraphMaterial } from '../../shaders/graph/material';
import { VIEWPORT_BG } from '../shared/viewport';

/** 預覽的形狀 */
export type PreviewShape = 'sphere' | 'box' | 'plane' | 'cylinder' | 'torus' | 'knot' | 'model';
/** 預覽的形狀（選單） */
export const PREVIEW_SHAPES: readonly (readonly [PreviewShape, string])[] = [
  ['sphere', '球'],
  ['box', '方塊'],
  ['plane', '平面'],
  ['cylinder', '圓柱'],
  ['torus', '圓環'],
  ['knot', '環結'],
  ['model', '模型…'],
];

/** 背景 */
export type PreviewBackground = 'sky' | 'dark' | 'checker';

/** 內建的環境 */
export const BUILTIN_ENVIRONMENTS: Record<string, { label: string; env: Partial<EnvironmentSettings> }> = {
  studio: {
    label: '攝影棚',
    env: {
      skyMode: 'gradient',
      skyTop: '#4b4f57',
      skyHorizon: '#c9ccd1',
      skyBottom: '#2c2c30',
      // 太陽在攝影機的左上方、高度約 45°（主光），陰影落在右後方
      hour: 8.7,
      azimuth: 55,
      sun: 3.5,
      ambient: 1,
      exposure: 0.6,
      fog: 0,
    },
  },
  day: { label: '白天', env: { skyMode: 'physical', hour: 13.5, clouds: 0.3 } },
  sunset: { label: '黃昏', env: { skyMode: 'physical', hour: 18.1, clouds: 0.3 } },
  night: { label: '夜晚', env: { skyMode: 'physical', hour: 21.5, clouds: 0.2, stars: 1, nightAmbient: 0.4 } },
};

/** 編輯器攝影機的優先度 */
const CAMERA_PRIORITY = 1_000_000;
/** 畫完這一幀之後（RenderPlugin 的 render-draw 是 1000） */
const AFTER_DRAW_PRIORITY = 1100;
/** 模型縮放到這個大小（最長的邊，公尺） */
const MODEL_SIZE = 1.8;

const WRAPS = { repeat: THREE.RepeatWrapping, clamp: THREE.ClampToEdgeWrapping, mirror: THREE.MirroredRepeatWrapping };

function geometryOf(shape: Exclude<PreviewShape, 'model'>): THREE.BufferGeometry {
  switch (shape) {
    case 'sphere':
      return new THREE.SphereGeometry(0.9, 96, 64);
    case 'box':
      return new THREE.BoxGeometry(1.3, 1.3, 1.3);
    case 'plane': {
      const g = new THREE.PlaneGeometry(1.8, 1.8);
      g.rotateX(-Math.PI / 2);
      g.translate(0, -0.6, 0);
      return g;
    }
    case 'cylinder':
      return new THREE.CylinderGeometry(0.7, 0.7, 1.6, 96);
    case 'torus':
      return new THREE.TorusGeometry(0.7, 0.28, 64, 128);
    case 'knot':
      return new THREE.TorusKnotGeometry(0.6, 0.2, 256, 32);
  }
}

/** 棋盤格貼圖 */
function checkerTexture(light: string, dark: string): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  g.fillStyle = light;
  g.fillRect(0, 0, 64, 64);
  g.fillStyle = dark;
  g.fillRect(0, 0, 32, 32);
  g.fillRect(32, 32, 32, 32);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.NearestFilter;
  return t;
}

export class MaterialPreview {
  readonly engine = new Engine({ pauseOnHidden: false });
  readonly world: World;
  readonly render: RenderPlugin;
  /** 正在編輯的材質 */
  material: THREE.Material = blankFileMaterial();
  /** 目前的材質物件是哪一種（MeshPhysicalMaterial、MeshToonMaterial… 或節點圖的網址） */
  private materialKind = 'MeshPhysicalMaterial';
  private readonly shaders = new ShaderPlugin();
  private readonly camera: Entity;
  private readonly group = new THREE.Group();
  private readonly mesh: THREE.Mesh;
  private readonly floor: THREE.Mesh;
  private readonly backdrop: THREE.Mesh;
  private shape: PreviewShape = 'sphere';
  /** 模型：實體、網址、套用的網格與原本的材質 */
  private model: {
    entity: Entity;
    url: string;
    target: string;
    meshes: Map<THREE.Mesh, THREE.Material | THREE.Material[]>;
  } | null = null;
  /** 資源外掛（模型；從模型匯出材質也用它讀） */
  readonly assets = new AssetPlugin({ ktx2 });
  /** 模型載入後通知（材質名稱清單） */
  onModelReady: ((materialNames: string[], error: string | null) => void) | null = null;
  /** 下載中的貼圖 */
  private readonly loading = new Set<Promise<void>>();
  /** 貼圖：網址|色彩空間 → 貼圖 */
  private readonly textures = new Map<string, THREE.Texture>();
  private readonly afterDraw: ((canvas: HTMLCanvasElement) => void)[] = [];
  private autoRotate = false;
  private background: PreviewBackground = 'sky';
  private env: Partial<EnvironmentSettings> = BUILTIN_ENVIRONMENTS.studio.env;
  private lightAngle = 0;

  constructor(container: HTMLElement) {
    const ecs = new EcsPlugin();
    this.render = new RenderPlugin({ container, background: VIEWPORT_BG, shadows: true });
    this.engine.use(ecs).use(new ScenePlugin()).use(this.render).use(this.assets).use(this.shaders);
    this.world = ecs.world;

    this.camera = this.world.spawn(
      Camera.with({ fov: 35, near: 0.05, far: 500, priority: CAMERA_PRIORITY }),
      Transform,
    );
    this.world.add(this.camera, OrbitControl, { target: new THREE.Vector3(0, 0, 0), damping: 0.1 });
    this.resetView();

    this.mesh = new THREE.Mesh(geometryOf('sphere'), this.material);
    this.mesh.castShadow = this.mesh.receiveShadow = true;
    this.group.add(this.mesh);

    const floorTex = checkerTexture('#a4a4aa', '#96969c');
    floorTex.repeat.set(8, 8);
    this.floor = new THREE.Mesh(
      new THREE.CircleGeometry(8, 64).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ roughness: 0.95, map: floorTex }),
    );
    this.floor.position.y = -1.0;
    this.floor.receiveShadow = true;
    this.group.add(this.floor);

    const backTex = checkerTexture('#9a9aa0', '#5c5c62');
    backTex.repeat.set(16, 16);
    this.backdrop = new THREE.Mesh(
      new THREE.PlaneGeometry(14, 14),
      new THREE.MeshBasicMaterial({ map: backTex, fog: false, toneMapped: false }),
    );
    this.backdrop.visible = false;
    this.group.add(this.backdrop);
    this.render.scene.add(this.group);

    ecs.addSystem({
      name: 'material-editor-frame',
      phase: 'update',
      run: (_w, time) => this.frame(time.delta),
    });
    ecs.addSystem({
      name: 'material-editor-after-draw',
      phase: 'render',
      priority: AFTER_DRAW_PRIORITY,
      run: () => {
        if (!this.afterDraw.length) return;
        const canvas = this.render.renderer.domElement as HTMLCanvasElement;
        for (const fn of this.afterDraw.splice(0)) fn(canvas);
      },
    });
    this.applyEnvironment();
    this.engine.start();
  }

  /** 每秒幀數 */
  get fps(): number {
    return this.engine.time.fps;
  }

  /** 攝影機回到預設角度 */
  /**
   * 讀模型（從模型匯出材質用）；用完呼叫 release
   * @param url 模型網址
   */
  async loadModel(url: string): Promise<{ scene: THREE.Object3D; release: () => void }> {
    const gltf = await this.assets.assets.load(url, 'gltf');
    let released = false;
    return {
      scene: gltf.scene,
      release: () => {
        if (!released) this.assets.assets.release(url, 'gltf');
        released = true;
      },
    };
  }

  /**
   * 暫停／恢復畫面（嵌入時預覽關著就暫停，省顯示卡）
   * @param paused 暫停
   */
  setPaused(paused: boolean): void {
    if (paused) this.engine.pause();
    else this.engine.resume();
  }

  /** 暫停中 */
  get paused(): boolean {
    return this.engine.state === 'paused';
  }

  resetView(): void {
    const t = this.world.get(this.camera, Transform)!;
    t.position.set(2.6, 1.5, 3.6);
    math.lookAt(t, new THREE.Vector3(0, 0, 0));
    const orbit = this.world.get(this.camera, OrbitControl);
    if (orbit) orbit.target = new THREE.Vector3(0, 0, 0);
  }

  /**
   * 套用材質檔的內容（只改數值時不重新編譯）
   * @param file 材質檔（params 只有和預設不同的）
   */
  setMaterial(file: Pick<MaterialFile, 'params' | 'type' | 'shader'>): void {
    if (file.type === 'shaderGraph') {
      const url = file.shader ?? '';
      if (this.materialKind !== url)
        this.replaceMaterial(shaderGraphMaterial(this.shaders.library, url, file.params), url);
      else
        (this.material as { setGraphParams?(p: Readonly<Record<string, unknown>>): void }).setGraphParams?.(
          file.params,
        );
      return;
    }
    const blank = blankFileMaterial(file.type);
    if (this.materialKind === blank.type) blank.dispose();
    else this.replaceMaterial(blank, blank.type);
    applyMaterialFile(this.material, file, (url, o) => this.texture(url, o));
  }

  /** 換成另一種材質物件（網格、模型一起換） */
  private replaceMaterial(next: THREE.Material, kind: string): void {
    const old = this.material;
    this.material = next;
    this.materialKind = kind;
    this.mesh.material = next;
    this.applyModelMaterial();
    old.dispose();
  }

  /** 取得貼圖：同一張圖片＋色彩空間只載入一次，重複／位移／旋轉直接改在貼圖上 */
  private texture(url: string, o: TextureOptions): THREE.Texture {
    const key = `${url}|${o.colorSpace}`;
    let tex = this.textures.get(key);
    if (!tex) {
      let done = () => {};
      const loading = new Promise<void>((r) => {
        done = r;
      });
      tex = new THREE.TextureLoader().load(url, done, undefined, done);
      this.loading.add(loading);
      void loading.then(() => this.loading.delete(loading));
      tex.colorSpace = o.colorSpace === 'srgb' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      tex.anisotropy = 8;
      this.textures.set(key, tex);
    }
    const wrapName = o.wrap ?? (o.repeat ? 'repeat' : null);
    const wrap = wrapName ? WRAPS[wrapName] : THREE.ClampToEdgeWrapping;
    if (tex.wrapS !== wrap || tex.wrapT !== wrap) {
      tex.wrapS = tex.wrapT = wrap;
      if (tex.image) tex.needsUpdate = true;
    }
    tex.repeat.set(o.repeat?.[0] ?? 1, o.repeat?.[1] ?? 1);
    tex.offset.set(o.offset?.[0] ?? 0, o.offset?.[1] ?? 0);
    tex.rotation = o.rotation ?? 0;
    tex.center.set(0.5, 0.5);
    return tex;
  }

  /** 等目前在下載的貼圖都下載完（畫縮圖前用；最多等 timeout 毫秒） */
  async texturesLoaded(timeout = 5000): Promise<void> {
    const all = Promise.all([...this.loading]);
    await Promise.race([all, new Promise((r) => setTimeout(r, timeout))]);
    // 節點圖材質：節點圖載入後才顯示
    const end = performance.now() + timeout;
    while (!this.material.visible && performance.now() < end) await new Promise((r) => setTimeout(r, 50));
  }

  /** 已經不用的貼圖（貼圖槽換了圖片）在換檔案時釋放 */
  releaseTextures(): void {
    const used = new Set<THREE.Texture>();
    const m = this.material as unknown as Record<string, unknown>;
    for (const v of Object.values(m)) if (v instanceof THREE.Texture) used.add(v);
    for (const [key, tex] of this.textures)
      if (!used.has(tex)) {
        tex.dispose();
        this.textures.delete(key);
      }
  }

  /**
   * 預覽的形狀
   * @param shape 形狀
   * @param modelUrl 選 'model' 時的模型網址
   * @param target 套在模型的哪個材質（'*'：全部）
   */
  setShape(shape: PreviewShape, modelUrl = '', target = '*'): void {
    this.shape = shape;
    if (shape === 'model') {
      this.mesh.visible = false;
      if (this.model && this.model.url === modelUrl) {
        this.model.target = target;
        this.applyModelMaterial();
        return;
      }
      this.clearModel();
      if (!modelUrl) return;
      const entity = this.world.spawn(Model.with({ url: modelUrl, castShadow: true, receiveShadow: true }), Transform);
      this.model = { entity, url: modelUrl, target, meshes: new Map() };
      return;
    }
    this.clearModel();
    this.mesh.visible = true;
    const old = this.mesh.geometry;
    this.mesh.geometry = geometryOf(shape);
    old.dispose();
  }

  /** 模型裡的材質名稱（還沒載入時是空的） */
  get modelMaterialNames(): string[] {
    const names = new Set<string>();
    for (const original of this.model?.meshes.values() ?? [])
      for (const m of Array.isArray(original) ? original : [original]) names.add(m.name || '（沒有名稱）');
    return [...names];
  }

  private clearModel(): void {
    if (!this.model) return;
    for (const [mesh, original] of this.model.meshes) mesh.material = original;
    this.world.destroy(this.model.entity);
    this.model = null;
  }

  /** 模型載入完成：縮放到固定大小、放在中間，記下原本的材質 */
  private modelLoaded(object: THREE.Object3D): void {
    const m = this.model!;
    object.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(object);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const scale = MODEL_SIZE / Math.max(size.x, size.y, size.z, 1e-6);
    const t = this.world.get(m.entity, Transform)!;
    t.scale.setScalar(scale);
    t.position.set(-center.x * scale, -center.y * scale, -center.z * scale);
    object.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh) m.meshes.set(mesh, mesh.material);
    });
    this.applyModelMaterial();
    this.onModelReady?.(this.modelMaterialNames, null);
  }

  private applyModelMaterial(): void {
    const m = this.model;
    if (!m) return;
    const named = (mat: THREE.Material) => (mat.name || '（沒有名稱）') === m.target;
    for (const [mesh, original] of m.meshes) {
      if (Array.isArray(original))
        mesh.material = original.map((o) => (m.target === '*' || named(o) ? this.material : o));
      else mesh.material = m.target === '*' || named(original) ? this.material : original;
    }
  }

  /**
   * 環境（光線、天空）
   * @param env 真實光影的設定（內建的環境、外觀預設檔、全景圖）
   */
  setEnvironment(env: Partial<EnvironmentSettings>): void {
    this.env = env;
    this.applyEnvironment();
  }

  /**
   * 燈光方向（度）：太陽的方位；全景圖時是全景圖的旋轉
   * @param degrees 角度
   */
  setLightAngle(degrees: number): void {
    this.lightAngle = degrees;
    this.applyEnvironment();
  }

  /**
   * 背景
   * @param bg 天空、深色、棋盤格
   */
  setBackground(bg: PreviewBackground): void {
    this.background = bg;
    this.backdrop.visible = bg === 'checker';
    this.applyEnvironment();
  }

  /**
   * 地板（接收陰影）
   * @param on 開或關
   */
  setFloor(on: boolean): void {
    this.floor.visible = on;
  }

  /**
   * 自動旋轉物體
   * @param on 開或關
   */
  setAutoRotate(on: boolean): void {
    this.autoRotate = on;
  }

  private applyEnvironment(): void {
    const env: Partial<EnvironmentSettings> = { ...this.env, sky: this.background === 'sky', shadowArea: 8 };
    if (env.skyMode === 'hdr') env.hdrRotation = (env.hdrRotation ?? 0) + this.lightAngle;
    else env.azimuth = (env.azimuth ?? 0) + this.lightAngle;
    setEnvironment(this.render, env);
  }

  private frame(dt: number): void {
    if (this.model && !this.model.meshes.size) {
      const data = this.world.get(this.model.entity, Model);
      if (data?.status === 'ready') {
        const object = this.world.get(this.model.entity, SceneObject)?.object;
        if (object) this.modelLoaded(object);
      } else if (data?.status === 'error') {
        const error = data.error?.message ?? '載入失敗';
        this.clearModel();
        this.onModelReady?.([], error);
      }
    }
    const target = this.shape === 'model' && this.model ? this.world.get(this.model.entity, Transform) : null;
    if (this.autoRotate) {
      this.mesh.rotation.y += dt * 0.5;
      if (target)
        target.rotation.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), dt * 0.5));
    }
    // 棋盤格看板：放在物體後面、面向攝影機
    if (this.backdrop.visible) {
      const cam = this.world.get(this.camera, Transform)!;
      const dir = cam.position.clone().normalize();
      this.backdrop.position.copy(dir).multiplyScalar(-4);
      this.backdrop.lookAt(cam.position);
    }
  }

  /**
   * 下一幀畫完後拍一張正方形縮圖（取畫面中間）
   * @param size 邊長（像素）
   */
  capture(size: number): Promise<HTMLCanvasElement> {
    return new Promise((resolve) => {
      this.afterDraw.push((src) => {
        const side = Math.min(src.width, src.height) * 0.8;
        const c = document.createElement('canvas');
        c.width = c.height = size;
        c.getContext('2d')!.drawImage(
          src,
          (src.width - side) / 2,
          (src.height - side) / 2,
          side,
          side,
          0,
          0,
          size,
          size,
        );
        resolve(c);
      });
    });
  }
}
