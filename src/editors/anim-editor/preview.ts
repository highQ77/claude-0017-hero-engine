/**
 * 動畫編輯器的預覽：用引擎本身（AssetPlugin 的 Model、AnimationPlugin 的 Animator 與 AnimationStateMachine）
 * 載入模型、執行正在編輯的狀態機，和遊戲裡完全一樣。
 *
 * - 定義有錯誤時繼續用上一次正確的內容（不中斷預覽）
 * - 暫停：時間縮放 0（畫面照常更新，可以轉動鏡頭）；單步：前進一個固定步長
 */
import * as THREE from 'three';
import { AnimationPlugin, AnimationStateChanged, AnimationStateMachine, Animator, play } from '../../animation';
import { checkAnimationStateMachine, type AnimationStateMachineDef } from '../../animation/StateMachine';
import { AssetPlugin, Model } from '../../assets';
import { Engine } from '../../core';
import { EcsPlugin, type Entity, type World } from '../../ecs';
import { OrbitControl, RenderPlugin, SceneObject, spawn } from '../../render';
import { ScenePlugin, Transform } from '../../scene';

/** 狀態換了（預覽的時間、從哪裡、到哪裡、因為第幾個轉換） */
export interface PreviewChange {
  time: number;
  from: string | null;
  to: string;
  transition: number | null;
}

/** 每幀的執行狀態 */
export interface PreviewFrame {
  state: string | null;
  /** 目前片段播到的比例（循環時取小數部分） */
  progress: number;
  /** 輸入的目前值 */
  params: Record<string, number | boolean>;
  /** 播放速度（含速度輸入） */
  speed: number;
}

export class AnimPreview {
  readonly engine = new Engine({ pauseOnHidden: false });
  private readonly world: World;
  private readonly entity: Entity;
  private readonly camera: Entity;
  private modelUrl = '';
  private def: AnimationStateMachineDef | null = null;
  private playing = true;
  private _speed = 1;
  private elapsed = 0;
  private framedUrl = '';
  /** 模型載入好了（片段名稱）；載入失敗時 error 有值 */
  onModel: ((clips: string[] | null, error: string | null) => void) | null = null;
  /** 狀態換了 */
  onChange: ((change: PreviewChange) => void) | null = null;
  /** 每幀 */
  onFrame: ((frame: PreviewFrame) => void) | null = null;
  /** 定義有錯誤時（預覽用上一次正確的內容）；沒有錯誤是 null */
  onError: ((message: string | null) => void) | null = null;

  constructor(container: HTMLElement) {
    const ecs = new EcsPlugin();
    this.engine
      .use(ecs)
      .use(new ScenePlugin())
      .use(new RenderPlugin({ container, background: 0x171a16, shadows: true }))
      .use(new AssetPlugin())
      .use(new AnimationPlugin());
    this.world = ecs.world;
    const w = this.world;
    spawn.defaultLights(w, { shadows: true });
    spawn.mesh(w, {
      geometry: { box: [12, 0.1, 12] },
      material: '#262c22',
      position: [0, -0.05, 0],
      receiveShadow: true,
      name: '地面',
    });
    spawn.grid(w, { size: 12, divisions: 12, color: '#343c2f', position: [0, 0.01, 0] });
    this.camera = spawn.camera(w, { position: [2.6, 1.8, 3.6], target: [0, 0.9, 0], fov: 40 });
    w.add(this.camera, OrbitControl, {
      target: new THREE.Vector3(0, 0.9, 0),
      minDistance: 0.5,
      maxDistance: 40,
      maxPolarAngle: Math.PI / 2 - 0.02,
      damping: 0.08,
    });
    this.entity = w.spawn(
      Transform,
      Model.with({ castShadow: true }),
      Animator,
      AnimationStateMachine.with({ definition: null }),
    );
    w.events.on(AnimationStateChanged, ({ entity, from, to, transition }) => {
      if (entity === this.entity) this.onChange?.({ time: this.elapsed, from, to, transition });
    });
    ecs.addSystem({
      name: 'anim-preview',
      phase: 'lateUpdate',
      priority: 900,
      run: (_w, t) => this.frame(t.delta),
    });
    this.engine.start();
  }

  private get sm() {
    return this.world.get(this.entity, AnimationStateMachine)!;
  }

  private get animator() {
    return this.world.get(this.entity, Animator)!;
  }

  /**
   * 換預覽的模型（相對網站根目錄，例如 models/Soldier.glb；空字串：沒有模型）
   * @param url 模型網址
   */
  setModel(url: string): void {
    if (url === this.modelUrl) return;
    this.modelUrl = url;
    this.framedUrl = '';
    this.world.get(this.entity, Model)!.url = url;
    if (!url) this.onModel?.(null, null);
    this.restart();
  }

  /**
   * 換成新的定義：沒有錯誤才換（目前的狀態還在就保留，片段改了馬上套用）
   * @param def 狀態機的定義（直接用檔案）
   */
  setDefinition(def: AnimationStateMachineDef): void {
    const errors = checkAnimationStateMachine(def);
    if (errors.length) {
      this.onError?.(errors[0]);
      return;
    }
    this.onError?.(null);
    // 複製一份：編輯器之後修改檔案不會直接改到執行中的定義
    this.def = structuredClone(def);
    this.sm.definition = this.def;
  }

  /** 從頭開始：輸入回到預設值、從一開始的狀態開始 */
  restart(): void {
    const sm = this.sm;
    sm.params = {};
    sm.triggers.clear();
    sm.state = null;
    sm.previous = null;
    sm.time = 0;
    this.elapsed = 0;
    const a = this.animator;
    a.play = null;
    a.token++;
  }

  /**
   * 設定輸入（bool、number）
   * @param name 輸入名稱
   * @param value 值
   */
  setInput(name: string, value: boolean | number): void {
    play.setInput(this.sm, name, value);
  }

  /**
   * 觸發觸發器
   * @param name 輸入名稱
   */
  fireTrigger(name: string): void {
    play.fireTrigger(this.sm, name);
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  play(): void {
    this.playing = true;
    this.engine.time.timeScale = this._speed;
  }

  pause(): void {
    this.playing = false;
    this.engine.time.timeScale = 0;
  }

  /** 暫停中前進一個固定步長（1/60 秒） */
  step(): void {
    if (this.playing) this.pause();
    this.engine.time.timeScale = 1;
    this.stepping = true;
  }
  private stepping = false;

  /** 播放速度（0.1～2） */
  set speed(v: number) {
    this._speed = v;
    if (this.playing) this.engine.time.timeScale = v;
  }

  get speed(): number {
    return this._speed;
  }

  /** 鏡頭對準模型（載入好時自動做一次） */
  frameModel(): void {
    const obj = this.world.get(this.entity, SceneObject)?.object;
    if (!obj) return;
    obj.updateMatrixWorld(true);
    // precise：骨架動畫的模型要算上骨頭（否則用的是綁定前的網格，常常差很多）
    const box = new THREE.Box3().setFromObject(obj, true);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const r = Math.max(size.x, size.y, size.z) || 1;
    const orbit = this.world.get(this.camera, OrbitControl)!;
    orbit.target = center.clone();
    const t = this.world.get(this.camera, Transform)!;
    t.position.set(center.x + r * 1.1, center.y + r * 0.45, center.z + r * 1.6);
    t.rotation.setFromRotationMatrix(new THREE.Matrix4().lookAt(t.position, center, new THREE.Vector3(0, 1, 0)));
  }

  private frame(delta: number): void {
    if (this.stepping) {
      this.stepping = false;
      this.engine.time.timeScale = 0;
    }
    this.elapsed += delta;
    const model = this.world.get(this.entity, Model)!;
    if (this.modelUrl && this.framedUrl !== this.modelUrl && (model.status === 'ready' || model.status === 'error')) {
      this.framedUrl = this.modelUrl;
      if (model.status === 'ready') {
        this.frameModel();
        this.onModel?.(
          model.animations.map((c) => c.name),
          null,
        );
      } else this.onModel?.(null, model.error?.message ?? '載入失敗');
    }
    const sm = this.sm;
    const a = this.animator;
    const progress = a.duration > 0 && a.current ? (a.time / a.duration) % 1 : 0;
    this.onFrame?.({ state: sm.state, progress, params: sm.params, speed: a.speed });
  }
}
