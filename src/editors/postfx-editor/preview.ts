/**
 * 後製編輯器的預覽：用引擎本身（RenderPlugin + PostProcessingPlugin + ShaderPlugin…）畫，看到的就是遊戲裡的樣子。
 *
 * 預覽的畫面有三種：
 * - 內建的測試場景（testScene.ts），可以切換真實光影的時段
 * - 專案的場景檔（public/scenes/*.xml）：和遊戲一樣載入，場景自己的 postfx 設定拿掉，換成正在編輯的
 * - 一張圖片（截圖）：只有畫面上的顏色，所以色調映射當作 none、曝光 1，環境光遮蔽與景深沒有深度、關掉
 *
 * 比較：postfx.compare（左邊是只有色調映射的原始畫面）；按住空白鍵時暫時關掉所有效果。
 */
import * as THREE from 'three';
import { Engine } from '../../core';
import { EcsPlugin, type Entity, type World } from '../../ecs';
import { AssetPlugin } from '../../assets';
import ktx2 from '../../assets/ktx2';
import { AnimationPlugin } from '../../animation';
import { ParticlePlugin } from '../../particles';
import { PostProcessingPlugin } from '../../postfx';
import {
  type DeepPartial,
  type PostFxSettings,
  assignSettings,
  cloneSettings,
  mergeSettings,
} from '../../postfx/settings';
import { Camera, OrbitControl, RenderPlugin } from '../../render';
import { setEnvironment, setSceneEnvironmentLayer } from '../../render/environment';
import type { PostFxPresetEnvironment } from '../../postfx/postfxFile';
import { ScenePlugin, Transform, applySceneSettings, loadSceneFile, math, spawnSceneFile } from '../../scene';
import { ShaderPlugin } from '../../shaders';
import { TerrainPlugin } from '../../terrain';
import { Text3DPlugin } from '../../text3d';
import { VIEWPORT_BG } from '../shared/viewport';
import { TEST_CAMERA, buildTestScene } from './testScene';

/** 內建測試場景的光線：自己的燈光，或真實光影的時段 */
export type Lighting = 'studio' | 'day' | 'sunset' | 'night';
const LIGHTING_HOUR: Record<Exclude<Lighting, 'studio'>, number> = { day: 13.5, sunset: 18.1, night: 21.5 };

/** 預覽的畫面 */
export type PreviewSource = { kind: 'chart' } | { kind: 'scene'; path: string } | { kind: 'image'; name: string };

/** 編輯器攝影機的優先度：比場景裡的攝影機都高 */
const EDITOR_CAMERA_PRIORITY = 1_000_000;
/** 畫完這一幀之後（RenderPlugin 的 render-draw 是 1000） */
const AFTER_DRAW_PRIORITY = 1100;

export class PostFxPreview {
  readonly engine = new Engine({ pauseOnHidden: false });
  readonly world: World;
  readonly render: RenderPlugin;
  readonly postfx: PostProcessingPlugin;
  private readonly camera: Entity;
  private readonly test = buildTestScene();
  private source: PreviewSource = { kind: 'chart' };
  private lighting: Lighting = 'studio';
  /** 專案場景：生成的實體、恢復場景設定 */
  private sceneEntities: Entity[] = [];
  private undoSceneSettings: (() => void) | null = null;
  private imageTexture: THREE.Texture | null = null;
  /** 正在編輯的設定（預覽實際畫的可能被圖片模式、按住空白鍵改掉） */
  private settings: PostFxSettings;
  /** 按住空白鍵：暫時關掉所有效果 */
  private bypass = false;
  /** 下一幀畫完後要做的事（縮圖、直方圖） */
  private readonly afterDraw: ((canvas: HTMLCanvasElement) => void)[] = [];
  /** 這一幀畫的時間（CPU，毫秒） */
  private drawStart = 0;
  drawMs = 0;
  private readonly raycaster = new THREE.Raycaster();

  constructor(container: HTMLElement) {
    const ecs = new EcsPlugin();
    this.render = new RenderPlugin({ container, background: VIEWPORT_BG, shadows: true });
    this.postfx = new PostProcessingPlugin();
    // 拖曳調色的滑桿、色輪經過中性值時不換著色器（不然每次都要重新編譯，會卡）
    this.postfx.gradeHold = 'wlsh';
    this.engine
      .use(ecs)
      .use(new ScenePlugin())
      .use(this.render)
      .use(new AssetPlugin({ ktx2 }))
      .use(new AnimationPlugin())
      .use(new ShaderPlugin())
      .use(new ParticlePlugin())
      .use(new Text3DPlugin())
      .use(new TerrainPlugin())
      .use(this.postfx);
    this.world = ecs.world;
    this.settings = cloneSettings(this.postfx.settings);

    this.camera = this.world.spawn(
      Camera.with({ fov: 50, near: 0.05, far: 3000, priority: EDITOR_CAMERA_PRIORITY }),
      Transform,
    );
    this.world.add(this.camera, OrbitControl, { target: TEST_CAMERA.target.clone(), damping: 0.1 });
    this.aim(TEST_CAMERA.position, TEST_CAMERA.target);
    this.render.scene.add(this.test.group);

    ecs.addSystem({
      name: 'postfx-editor-measure',
      phase: 'render',
      priority: 999,
      run: () => {
        this.drawStart = performance.now();
      },
    });
    ecs.addSystem({
      name: 'postfx-editor-after-draw',
      phase: 'render',
      priority: AFTER_DRAW_PRIORITY,
      run: () => {
        this.drawMs = this.drawMs * 0.9 + (performance.now() - this.drawStart) * 0.1;
        if (!this.afterDraw.length) return;
        const canvas = this.render.renderer.domElement as HTMLCanvasElement;
        for (const fn of this.afterDraw.splice(0)) fn(canvas);
      },
    });
    this.engine.start();
  }

  /** 每秒幀數 */
  get fps(): number {
    return this.engine.time.fps;
  }

  /** 目前的預覽畫面 */
  get current(): PreviewSource {
    return this.source;
  }

  /** 攝影機看向 target */
  aim(position: THREE.Vector3, target: THREE.Vector3): void {
    const t = this.world.get(this.camera, Transform)!;
    t.position.copy(position);
    math.lookAt(t, target);
    const orbit = this.world.get(this.camera, OrbitControl);
    if (orbit) orbit.target = target.clone();
  }

  /** 目前攝影機的位置與看的點（存進預設檔的 editor 欄位，下次打開一樣的角度） */
  get view(): { position: number[]; target: number[] } {
    const t = this.world.get(this.camera, Transform)!;
    const orbit = this.world.get(this.camera, OrbitControl);
    return { position: t.position.toArray(), target: (orbit?.target ?? TEST_CAMERA.target).toArray() };
  }

  // ───────── 設定 ─────────

  /**
   * 換成新的後製設定（下一幀生效）
   * @param settings 完整的設定
   */
  setSettings(settings: PostFxSettings): void {
    this.settings = cloneSettings(settings);
    this.applySettings();
  }

  /** 按住空白鍵時暫時關掉所有效果 */
  setBypass(on: boolean): void {
    if (this.bypass === on) return;
    this.bypass = on;
    this.applySettings();
  }

  /** 比較模式：split 時左右分割（position 是分隔線的位置 0~1） */
  setCompare(mode: 'off' | 'split', position = this.postfx.compare.position): void {
    this.postfx.compare.mode = mode;
    this.postfx.compare.position = Math.min(1, Math.max(0, position));
  }

  /** 實際交給後製外掛的設定（依預覽的畫面調整） */
  private applySettings(): void {
    let s = this.settings;
    const overrides: DeepPartial<PostFxSettings> = {};
    if (this.source.kind === 'image') {
      // 截圖已經是畫面上的顏色：不再做色調映射；沒有深度，環境光遮蔽與景深沒有意義
      Object.assign(overrides, { toneMapping: 'none', exposure: 1, ao: { enabled: false }, dof: { enabled: false } });
    }
    if (this.bypass) {
      Object.assign(overrides, {
        bloom: { enabled: false },
        ao: { enabled: false },
        dof: { enabled: false },
        film: { enabled: false },
        vignette: { enabled: false },
        color: { enabled: false },
        lut: { enabled: false },
        effects: [],
      });
    }
    if (Object.keys(overrides).length) s = mergeSettings(s, overrides);
    const focusOn = this.postfx.settings.dof.focusOn;
    assignSettings(this.postfx.settings, s);
    this.postfx.settings.dof.focusOn = focusOn;
  }

  // ───────── 預覽的畫面 ─────────

  /** 內建測試場景 */
  showChart(): void {
    this.clearSource();
    this.source = { kind: 'chart' };
    this.test.group.visible = true;
    this.setLighting(this.lighting);
    this.aim(TEST_CAMERA.position, TEST_CAMERA.target);
    this.applySettings();
  }

  /**
   * 內建測試場景的光線
   * @param lighting studio（自己的燈光）或真實光影的時段
   */
  setLighting(lighting: Lighting): void {
    this.lighting = lighting;
    if (this.source.kind !== 'chart') return;
    // 預設檔帶光線（外觀預設檔）時用它的光線
    const env = this.presetEnv;
    if (env !== null && env !== undefined) setEnvironment(this.render, env === false ? null : env);
    else setEnvironment(this.render, lighting === 'studio' ? null : { hour: LIGHTING_HOUR[lighting], clouds: 0.3 });
  }

  /** 正在編輯的預設檔的光線（null：沒有光線，用「燈光」選單） */
  private presetEnv: PostFxPresetEnvironment | null = null;
  private presetEnvJson = 'null';

  /**
   * 正在編輯的預設檔的光線：測試場景直接用它；專案場景放在「預設檔」那一層（場景自己的 environment 蓋在上面）
   * @param env 光線（null：預設檔沒有光線）
   */
  setPresetEnvironment(env: PostFxPresetEnvironment | null): void {
    const json = JSON.stringify(env);
    if (json === this.presetEnvJson) return;
    this.presetEnvJson = json;
    this.presetEnv = env === null ? null : structuredClone(env);
    if (this.source.kind === 'chart') this.setLighting(this.lighting);
    else if (this.source.kind === 'scene') setSceneEnvironmentLayer(this.render, 'preset', env ?? undefined);
  }

  /** 預設檔帶光線（「燈光」選單沒有作用） */
  get usesPresetEnvironment(): boolean {
    return this.presetEnv !== null;
  }

  /** 真實光影開著（色調映射與曝光以它為準） */
  get environmentOn(): boolean {
    if (this.presetEnv) return true;
    if (this.presetEnv === false) return false;
    if (this.source.kind === 'chart') return this.lighting !== 'studio';
    return this.source.kind === 'scene' && this.sceneHasEnvironment;
  }
  private sceneHasEnvironment = false;

  /**
   * 載入專案的場景檔（和遊戲一樣；場景自己的 postfx 設定不套用）
   * @param path 相對於 public 的路徑，例如 scenes/main.xml
   * @returns 載入時的警告
   */
  async showScene(path: string): Promise<string[]> {
    const data = await loadSceneFile(path);
    this.clearSource();
    this.source = { kind: 'scene', path };
    this.test.group.visible = false;
    setEnvironment(this.render, null);
    const spawned = spawnSceneFile(this.world, data);
    this.sceneEntities = [...spawned.entities.values()];
    const settings = { ...(data.settings ?? {}) };
    delete settings.postfx;
    this.sceneHasEnvironment = settings.environment !== undefined;
    const warnings = [...spawned.warnings];
    try {
      const r = applySceneSettings(this.world, settings);
      warnings.push(...r.warnings);
      // 預設檔的光線在下面那層（和遊戲裡的 <postfx src> 一樣）
      if (this.presetEnv !== null) setSceneEnvironmentLayer(this.render, 'preset', this.presetEnv);
      this.undoSceneSettings = () => {
        setSceneEnvironmentLayer(this.render, 'preset', undefined);
        r.undo();
      };
    } catch (error) {
      warnings.push((error as Error).message);
    }
    // 從場景的攝影機看（沒有時從上方斜看原點）
    let cam: Entity | null = null;
    for (const e of this.sceneEntities) if (this.world.has(e, Camera)) cam = cam ?? e;
    const ct = cam !== null ? this.world.get(cam, Transform) : undefined;
    if (ct) {
      const pos = new THREE.Vector3().setFromMatrixPosition(ct.worldMatrix);
      const dir = new THREE.Vector3(0, 0, -1).transformDirection(ct.worldMatrix);
      this.aim(pos, pos.clone().addScaledVector(dir, 10));
    } else this.aim(new THREE.Vector3(12, 9, 14), new THREE.Vector3(0, 0, 0));
    this.applySettings();
    return warnings;
  }

  /** 畫面上看得到的模型數量（測試場景不算）：場景檔的內容是程式產生的時候是 0 */
  meshCount(): number {
    let n = 0;
    this.render.scene.traverseVisible((o) => {
      if ((o as THREE.Mesh).isMesh && !this.isTestObject(o)) n++;
    });
    return n;
  }

  private isTestObject(o: THREE.Object3D): boolean {
    for (let p: THREE.Object3D | null = o; p; p = p.parent) if (p === this.test.group) return true;
    return false;
  }

  /**
   * 用一張圖片當畫面（截圖）
   * @param file 圖片檔
   */
  async showImage(file: Blob, name: string): Promise<void> {
    const bitmap = await createImageBitmap(file);
    this.clearSource();
    this.source = { kind: 'image', name };
    this.test.group.visible = false;
    setEnvironment(this.render, null);
    const tex = new THREE.Texture(bitmap as unknown as HTMLImageElement);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    this.imageTexture = tex;
    this.render.scene.background = tex;
    this.applySettings();
  }

  /** 拆掉目前的畫面（場景的實體、場景設定、圖片） */
  private clearSource(): void {
    this.undoSceneSettings?.();
    this.undoSceneSettings = null;
    for (const e of this.sceneEntities) if (this.world.isAlive(e)) this.world.destroy(e);
    this.sceneEntities = [];
    this.sceneHasEnvironment = false;
    if (this.imageTexture) {
      if (this.render.scene.background === this.imageTexture) this.render.scene.background = null;
      this.imageTexture.dispose();
      this.imageTexture = null;
    }
  }

  // ───────── 點選、截圖 ─────────

  /**
   * 畫面上一點到攝影機的距離（景深對焦用）；沒點到東西時回傳 null
   * @param x 畫面座標（相對預覽的左上角，像素）
   * @param y 畫面座標
   */
  distanceAt(x: number, y: number): number | null {
    const cam = this.render.activeCameraObject;
    if (!cam) return null;
    const { width, height } = this.render.size;
    this.raycaster.setFromCamera(new THREE.Vector2((x / width) * 2 - 1, -(y / height) * 2 + 1), cam);
    const hits = this.raycaster
      .intersectObjects(this.render.scene.children, true)
      .filter((h) => (h.object as THREE.Mesh).isMesh && h.object.visible);
    return hits.length ? hits[0].distance : null;
  }

  /**
   * 下一幀畫完後把畫面縮小複製到一張畫布（縮圖、直方圖用）
   * @param width 寬（像素）
   * @param height 高（省略時依畫面比例）
   */
  capture(width: number, height?: number): Promise<HTMLCanvasElement> {
    return new Promise((resolve) => {
      this.afterDraw.push((src) => {
        const h = height ?? Math.max(1, Math.round((width * src.height) / Math.max(1, src.width)));
        const c = document.createElement('canvas');
        c.width = width;
        c.height = h;
        c.getContext('2d')!.drawImage(src, 0, 0, width, h);
        resolve(c);
      });
    });
  }

  /**
   * 像素比：0 跟著螢幕；2 模擬高解析度螢幕（auto 反鋸齒改用 fxaa、後製的成本約 4 倍）
   * @param ratio 像素比
   */
  setPixelRatio(ratio: number): void {
    const renderer = this.render.renderer as unknown as { setPixelRatio(v: number): void };
    renderer.setPixelRatio(ratio > 0 ? ratio : Math.min(window.devicePixelRatio || 1, 2));
    const { width, height } = this.render.size;
    this.render.setSize(width, height);
  }
}
