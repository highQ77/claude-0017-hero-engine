/**
 * 粒子編輯器的預覽：用引擎本身（ParticlePlugin、後製的光暈）播放特效，看到的就是遊戲裡的樣子。
 *
 * - 修改數值時直接改正在播放的發射器（模擬不中斷）；加入、刪除、開關發射器時才重新產生
 * - 產生特效用 spawnParticleEffect（和遊戲同一條路），只是關掉 autoDestroy（預覽要自己重播）
 * - 不循環的特效（爆炸、揚塵）播完後自動重播；「移動」讓特效繞圈，看世界空間的拖尾
 */
import * as THREE from 'three';
import { Engine } from '../../core';
import { EcsPlugin, type Entity, type World } from '../../ecs';
import { ParticleEmitter, type ParticleEmitterData, ParticlePlugin, play, spawnParticleEffect } from '../../particles';
import { type ParticleFramesSpec, loadParticleFrames, particleFramesIfReady } from '../../particles/textures';
import { PostProcessingPlugin } from '../../postfx';
import { Camera, OrbitControl, RenderPlugin } from '../../render';
import { HierarchyKey, ScenePlugin, Transform, math } from '../../scene';
import { type EffectModel, effectToFile, emitterToData } from './model';
import { VIEWPORT_BG, viewportGrid } from '../shared/viewport';

/** 背景色 */
export const BACKGROUNDS = { dark: VIEWPORT_BG, gray: 0x4a4a4e, light: 0xdcdcdf } as const;
export type BackgroundName = keyof typeof BACKGROUNDS;

/** 不循環的特效播完後，等多久重播（秒） */
const REPLAY_DELAY = 0.6;

export class ParticlePreview {
  readonly engine = new Engine({ pauseOnHidden: false });
  private readonly world: World;
  private readonly render: RenderPlugin;
  private readonly postfx: PostProcessingPlugin;
  private readonly grid = viewportGrid(20, 20);
  private readonly reference: THREE.Group;
  private model: EffectModel = { emitters: [] };
  /** 特效的原點實體 */
  private root: Entity | null = null;
  /** 每個發射器的實體（和 model.emitters 對齊；關掉的是 null） */
  private entities: (Entity | null)[] = [];
  /** 發射器的組成（數量與開關）：不同時要重新產生 */
  private structure = '';
  /** 這次播放經過的時間（秒） */
  private elapsed = 0;
  /** 播完之後等了多久 */
  private idle = 0;
  /** 播完自動重播 */
  autoReplay = true;
  /** 特效繞圈移動 */
  moving = false;

  constructor(container: HTMLElement) {
    const ecs = new EcsPlugin();
    this.render = new RenderPlugin({ container, background: BACKGROUNDS.dark });
    this.postfx = new PostProcessingPlugin({ bloom: { enabled: true, strength: 0.7, radius: 0.4, threshold: 0.9 } });
    this.engine.use(ecs).use(new ScenePlugin()).use(this.render).use(new ParticlePlugin()).use(this.postfx);
    this.world = ecs.world;

    const cam = this.world.spawn(Camera.with({ fov: 50, near: 0.05, far: 500 }), Transform);
    this.world.add(cam, OrbitControl, { target: new THREE.Vector3(0, 1, 0), damping: 0.08 });
    const t = this.world.get(cam, Transform)!;
    t.position.set(4.5, 3, 6.5);
    math.lookAt(t, new THREE.Vector3(0, 1, 0));

    // 地面格線、比例參考（1.7 公尺高的人形）、燈光（只照比例參考）
    const scene = this.render.scene;
    scene.add(this.grid);
    this.reference = new THREE.Group();
    const body = new THREE.Mesh(
      new THREE.CapsuleGeometry(0.25, 1.2, 4, 12),
      new THREE.MeshStandardMaterial({ color: 0x6b7280, roughness: 0.8 }),
    );
    body.position.y = 0.85;
    this.reference.add(body);
    this.reference.position.set(-1.6, 0, 0);
    this.reference.visible = false;
    scene.add(this.reference, new THREE.HemisphereLight(0xffffff, 0x404040, 1.2));
    const sun = new THREE.DirectionalLight(0xffffff, 1.5);
    sun.position.set(3, 5, 2);
    scene.add(sun);

    ecs.addSystem({ name: 'p-editor-preview', priority: 150, run: (_w, time) => this.tick(time.delta) });
    this.engine.start();
  }

  /** 目前存活的粒子數 */
  get alive(): number {
    let n = 0;
    for (const e of this.entities) if (e !== null) n += this.world.get(e, ParticleEmitter)?.aliveCount ?? 0;
    return n;
  }

  /** 每秒幀數 */
  get fps(): number {
    return this.engine.time.fps;
  }

  /**
   * 換成新的設定：組成相同時直接改正在播放的發射器，否則重新產生
   * @param model 特效
   * @param restart true：一定從頭播放
   */
  setModel(model: EffectModel, restart = false): void {
    this.model = model;
    const structure = model.emitters.map((m) => (m.enabled ? '1' : '0')).join('');
    if (restart || structure !== this.structure || this.root === null) return this.restart();
    model.emitters.forEach((m, i) => {
      const e = this.entities[i];
      if (e === null || e === undefined) return;
      const em = this.world.get(e, ParticleEmitter);
      if (em) {
        Object.assign(em, emitterToData(m), { autoDestroy: false });
        this.setTexture(e, em, m.texture, m.frames);
      }
      this.world.get(e, Transform)?.position.set(m.offset[0], m.offset[1], m.offset[2]);
    });
  }

  /** 從頭播放（重新產生特效） */
  restart(): void {
    if (this.root !== null && this.world.isAlive(this.root)) this.world.destroy(this.root);
    this.root = spawnParticleEffect(this.world, effectToFile(this.model), { override: { autoDestroy: false } });
    const children = [...this.world.requireResource(HierarchyKey).childrenOf(this.root)];
    this.entities = this.model.emitters.map((m) => (m.enabled ? (children.shift() ?? null) : null));
    this.structure = this.model.emitters.map((m) => (m.enabled ? '1' : '0')).join('');
    this.elapsed = 0;
    this.idle = 0;
    this.placeRoot();
  }

  /** 每個有設定「開始噴發」的發射器再噴一次；都沒有設定時每個噴 30 顆 */
  burst(): void {
    const any = this.model.emitters.some((m) => m.enabled && m.burst > 0);
    this.model.emitters.forEach((m, i) => {
      const e = this.entities[i];
      const em = e === null || e === undefined ? undefined : this.world.get(e, ParticleEmitter);
      if (em) play.burst(em, any ? m.burst : 30);
    });
    this.idle = 0;
  }

  /** 播放速度（0 暫停、0.25 慢動作、1 正常） */
  set speed(v: number) {
    this.engine.time.timeScale = v;
  }
  get speed(): number {
    return this.engine.time.timeScale;
  }

  set bloom(on: boolean) {
    this.postfx.settings.bloom.enabled = on;
  }

  set background(name: BackgroundName) {
    this.render.scene.background = new THREE.Color(BACKGROUNDS[name]);
    // 淺色背景：格線改深色
    const light = name === 'light';
    for (const m of [this.grid.material].flat() as THREE.LineBasicMaterial[]) m.color.set(light ? 0xa0a0a0 : 0xffffff);
  }

  set showGrid(on: boolean) {
    this.grid.visible = on;
  }

  set showReference(on: boolean) {
    this.reference.visible = on;
  }

  // ───────── 內部 ─────────

  /** 換貼圖與影格：內建或載入過的馬上換；圖片載入後再換（期間保持原本的貼圖） */
  private setTexture(e: Entity, em: ParticleEmitterData, ref: string, frames: ParticleFramesSpec | null): void {
    const spec = frames ?? undefined;
    if (!ref && !spec) {
      em.texture = null;
      em.frames = null;
      return;
    }
    const ready = particleFramesIfReady(ref || undefined, spec);
    if (ready) {
      em.texture = ready.texture;
      em.frames = ready.frames;
      return;
    }
    const key = JSON.stringify([ref, frames]);
    loadParticleFrames(ref || undefined, spec).then(
      (src) => {
        const cur = this.world.isAlive(e) ? this.world.get(e, ParticleEmitter) : undefined;
        const i = this.entities.indexOf(e);
        const m = i >= 0 ? this.model.emitters[i] : undefined;
        if (cur && m && JSON.stringify([m.texture, m.frames]) === key) {
          cur.texture = src.texture;
          cur.frames = src.frames;
        }
      },
      (error: Error) => this.onTextureError?.(error.message),
    );
  }

  /** 貼圖載入失敗時呼叫（編輯器顯示訊息） */
  onTextureError: ((message: string) => void) | null = null;

  /** 移動預覽：特效繞半徑 2 的圓移動 */
  private placeRoot(): void {
    if (this.root === null) return;
    const t = this.world.get(this.root, Transform);
    if (!t) return;
    if (!this.moving) t.position.set(0, 0, 0);
    else {
      const a = this.engine.time.elapsed * 1.6;
      t.position.set(Math.cos(a) * 2, 0, Math.sin(a) * 2);
    }
  }

  private tick(dt: number): void {
    this.placeRoot();
    this.elapsed += dt;
    // 不循環的特效：全部發完、粒子跑完後重播
    const active = this.model.emitters.filter((m) => m.enabled);
    if (!this.autoReplay || !active.length || active.some((m) => m.loop || m.infinite)) return;
    const end = Math.max(...active.map((m) => m.duration));
    if (this.elapsed < end || this.alive > 0) {
      this.idle = 0;
      return;
    }
    this.idle += dt;
    if (this.idle >= REPLAY_DELAY) this.restart();
  }
}
