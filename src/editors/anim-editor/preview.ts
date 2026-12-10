/**
 * 動畫編輯器的預覽：用引擎本身（AssetPlugin 的 Model、AnimationPlugin 的 Animator 與 AnimationStateMachine）
 * 載入模型、執行正在編輯的狀態機，和遊戲裡完全一樣。
 *
 * - 定義有錯誤時繼續用上一次正確的內容（不中斷預覽）
 * - 暫停：時間縮放 0（畫面照常更新，可以轉動鏡頭）；單步：前進一個固定步長
 * - 事件模式（setClip）：不跑狀態機，只循環播一個片段；seek 停在某一格
 * - 動畫事件：編輯中的事件放在 Animator.clipEvents，兩個模式都會觸發；有音效時播放（AudioPlugin）
 */
import * as THREE from 'three';
import {
  AnimationClipEvent,
  AnimationPlugin,
  AnimationStateChanged,
  AnimationStateMachine,
  Animator,
  type AnimationClipEvents,
  play,
} from '../../animation';
import { AudioKey, AudioPlugin } from '../../audio';
import { checkAnimationStateMachine, type AnimationStateMachineDef } from '../../animation/StateMachine';
import { AssetPlugin, Model } from '../../assets';
import { Engine } from '../../core';
import { EcsPlugin, type Entity, type World } from '../../ecs';
import { OrbitControl, RenderPlugin, SceneObject, spawn } from '../../render';
import { ScenePlugin, Transform } from '../../scene';
import { GRID_CENTER_COLOR, GRID_COLOR, VIEWPORT_BG } from '../shared/viewport';

/** 狀態換了（預覽的時間、從哪裡、到哪裡、因為第幾個轉換） */
export interface PreviewChange {
  time: number;
  from: string | null;
  to: string;
  transition: number | null;
  /** 哪一層（0 是基本的狀態） */
  layer: number;
}

/** 圖層這一幀的狀態 */
export interface PreviewLayerFrame {
  name: string;
  state: string | null;
  /** 目前片段播到的比例 */
  progress: number;
  /** 這一幀的權重 */
  weight: number;
}

/** 模型骨架裡的一個節點（遮罩用） */
export interface PreviewBone {
  name: string;
  /** 在樹裡的深度 */
  depth: number;
  /** 子節點的名稱 */
  children: string[];
}

/** 動畫事件觸發了 */
export interface PreviewEvent {
  /** 預覽的時間 */
  at: number;
  clip: string;
  name: string;
  /** 事件標在片段的第幾秒 */
  time: number;
  string: string;
}

/** 每幀的執行狀態 */
export interface PreviewFrame {
  state: string | null;
  /** 目前的片段 */
  clip: string | null;
  /** 目前片段的時間、長度（秒） */
  time: number;
  duration: number;
  /** 目前片段播到的比例（循環時取小數部分） */
  progress: number;
  /** 輸入的目前值 */
  params: Record<string, number | boolean>;
  /** 播放速度（含速度輸入） */
  speed: number;
  /** 圖層的狀態 */
  layers: PreviewLayerFrame[];
}

const UP = new THREE.Vector3(0, 1, 0);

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
  /** 地面、格線（根骨骼位移時跟著動） */
  private readonly floor: Entity[];
  /** 根骨骼位移：角色走到哪裡（地面往反方向動，角色留在畫面中間） */
  private readonly walked = { x: 0, z: 0, yaw: 0 };
  private readonly animation = new AnimationPlugin();
  /** 事件模式：只播這個片段（null：照狀態機） */
  private clipMode: string | null = null;
  /** 模型載入好了（片段名稱與長度）；載入失敗時 error 有值 */
  onModel: ((clips: { name: string; duration: number }[] | null, error: string | null) => void) | null = null;
  /** 動畫事件觸發了 */
  onEvent: ((event: PreviewEvent) => void) | null = null;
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
      .use(new RenderPlugin({ container, background: VIEWPORT_BG, shadows: true }))
      .use(new AssetPlugin())
      .use(this.animation)
      .use(new AudioPlugin()); // 動畫事件的音效
    this.world = ecs.world;
    const w = this.world;
    spawn.defaultLights(w, { shadows: true });
    const ground = spawn.mesh(w, {
      geometry: { box: [12, 0.1, 12] },
      material: '#414144',
      position: [0, -0.05, 0],
      receiveShadow: true,
      name: '地面',
    });
    const grid = spawn.grid(w, {
      size: 12,
      divisions: 12,
      color: GRID_COLOR,
      centerColor: GRID_CENTER_COLOR,
      position: [0, 0.01, 0],
    });
    this.floor = [ground, grid];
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
    w.events.on(AnimationStateChanged, ({ entity, from, to, transition, layer }) => {
      if (entity === this.entity) this.onChange?.({ time: this.elapsed, from, to, transition, layer });
    });
    w.events.on(AnimationClipEvent, ({ entity, clip, name, time, string }) => {
      if (entity === this.entity) this.onEvent?.({ at: this.elapsed, clip, name, time, string });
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
    if (this.clipMode === null) this.sm.definition = this.def;
  }

  /**
   * 換成編輯中的動畫事件（兩個模式都會觸發）
   * @param clips 片段名稱 → 事件
   */
  setEvents(clips: AnimationClipEvents): void {
    this.animator.clipEvents = structuredClone(clips);
  }

  /**
   * 事件模式：不跑狀態機，只循環播這個片段（null：回到狀態機，從頭開始）
   * @param clip 片段名稱
   */
  setClip(clip: string | null): void {
    if (clip === this.clipMode) return;
    this.clipMode = clip;
    const a = this.animator;
    if (clip === null) {
      a.fade = Animator.create().fade; // 狀態機沒有指定淡入時用預設值
      this.sm.definition = this.def;
      this.restart();
      return;
    }
    const sm = this.sm;
    sm.definition = null;
    sm.state = null;
    sm.layers = [];
    a.layers.length = 0;
    a.play = clip;
    a.loop = true;
    a.speed = 1;
    a.fade = 0;
    a.token++;
  }

  /**
   * 事件模式：停在片段的這個時間（暫停預覽）
   * @param time 秒
   */
  seek(time: number): void {
    const clipName = this.clipMode;
    if (clipName === null) return;
    if (this.playing) this.pause();
    const clip = this.world.get(this.entity, Model)?.animations.find((c) => c.name === clipName);
    const action = clip ? this.animation.animators.mixerOf(this.entity)?.existingAction(clip) : null;
    if (action) action.time = Math.min(time, clip!.duration);
  }

  /**
   * 試聽音效
   * @param url 音效網址（相對 public）
   * @param volume 音量
   */
  playSound(url: string, volume = 1): void {
    this.world.getResource(AudioKey)?.play(url, { volume });
  }

  /** 從頭開始：輸入回到預設值、從一開始的狀態開始 */
  /**
   * 根骨骼位移：開的時候片段裡的移動、轉向讓角色在地面上走（地面跟著動、角色留在中間）；關的時候在原地
   * @param on 是否開啟
   */
  setRootMotion(on: boolean): void {
    this.animator.rootMotion = on ? 'delta' : 'off';
    this.resetFloor();
  }

  private resetFloor(): void {
    this.walked.x = this.walked.z = this.walked.yaw = 0;
    this.moveFloor();
  }

  /** 地面 = 角色走過的位置的反向（格線每 1 公尺重複，所以位置取 1 的餘數） */
  private moveFloor(): void {
    const { x, z, yaw } = this.walked;
    const frac = (v: number) => v - Math.floor(v);
    const off = new THREE.Vector3(-frac(x), 0, -frac(z)).applyAxisAngle(UP, -yaw);
    this.floor.forEach((f, i) => {
      const tr = this.world.get(f, Transform);
      if (!tr) return;
      tr.position.set(off.x, i === 0 ? -0.05 : 0.01, off.z);
      tr.rotation.setFromAxisAngle(UP, -yaw);
    });
  }

  restart(): void {
    this.resetFloor();
    if (this.clipMode !== null) {
      // 事件模式：片段從頭播
      this.elapsed = 0;
      this.animator.token++;
      return;
    }
    const sm = this.sm;
    sm.params = {};
    sm.triggers.clear();
    sm.state = null;
    sm.previous = null;
    sm.time = 0;
    sm.layers = [];
    this.elapsed = 0;
    const a = this.animator;
    a.play = null;
    a.token++;
    for (const l of a.layers) {
      l.play = null;
      l.token++;
    }
  }

  /** 模型的骨架（有骨骼時只列骨骼，沒有時列所有節點），依樹的順序 */
  skeleton(): PreviewBone[] {
    const root = this.world.get(this.entity, SceneObject)?.object;
    if (!root) return [];
    let hasBones = false;
    root.traverse((o: THREE.Object3D) => {
      if ((o as THREE.Bone).isBone) hasBones = true;
    });
    const keep = (o: THREE.Object3D) => (hasBones ? (o as THREE.Bone).isBone === true : o !== root) && o.name !== '';
    const out: PreviewBone[] = [];
    const walk = (o: THREE.Object3D, depth: number) => {
      const me = keep(o);
      if (me) {
        const kids: string[] = [];
        const collect = (c: THREE.Object3D) => {
          if (keep(c)) kids.push(c.name);
          else for (const cc of c.children) collect(cc);
        };
        for (const c of o.children) collect(c);
        out.push({ name: o.name, depth, children: kids });
      }
      for (const c of o.children) walk(c, me ? depth + 1 : depth);
    };
    walk(root, 0);
    return out;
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
    const anim = this.animator;
    if (anim.rootMotion !== 'off' && (anim.rootDelta.lengthSq() > 0 || anim.rootYaw !== 0)) {
      // rootDelta 是角色自己的方向（實體沒有轉）→ 換到地面上走的方向
      const d = anim.rootDelta.clone().applyAxisAngle(UP, this.walked.yaw);
      this.walked.x += d.x;
      this.walked.z += d.z;
      this.walked.yaw += anim.rootYaw;
      this.moveFloor();
    }
    const model = this.world.get(this.entity, Model)!;
    if (this.modelUrl && this.framedUrl !== this.modelUrl && (model.status === 'ready' || model.status === 'error')) {
      this.framedUrl = this.modelUrl;
      if (model.status === 'ready') {
        this.frameModel();
        this.onModel?.(
          model.animations.map((c) => ({ name: c.name, duration: c.duration })),
          null,
        );
      } else this.onModel?.(null, model.error?.message ?? '載入失敗');
    }
    const sm = this.sm;
    const a = this.animator;
    const progress = a.duration > 0 && a.current ? (a.time / a.duration) % 1 : 0;
    this.onFrame?.({
      state: sm.state,
      clip: a.current,
      time: a.time,
      duration: a.duration,
      progress,
      params: sm.params,
      speed: a.speed,
      layers: sm.layers.map((l, i) => {
        const al = a.layers[i];
        return {
          name: l.name,
          state: l.state,
          weight: l.weight,
          progress: al && al.duration > 0 && al.current ? (al.time / al.duration) % 1 : 0,
        };
      }),
    });
  }
}
