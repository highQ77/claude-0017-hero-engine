/**
 * 粒子特效元件（ParticleFx）：實體指向一個粒子特效檔（粒子編輯器存的 public/particles/*.particle.json），
 * 載入後在它底下產生特效的發射器（執行期才有的子實體，不會存進場景檔）。
 *
 * 場景檔：<Entity><ParticleFx src="particles/fire.particle.json" repeat="true" /></Entity>
 * 程式：  world.spawn(Transform, ParticleFx.with({ src: 'particles/fire.particle.json' }))
 *
 * - 改 src：換成另一個特效（舊的發射器移除）
 * - repeat：一次性的特效（爆炸）播完後重新播放；循環的特效本來就一直播
 * - play.particleFx(world, e)：從頭再播一次（例如腳本觸發爆炸）
 * - 開發時特效檔存檔後自動重新載入
 */
import type { Entity, World } from '../ecs';
import { defineComponent } from '../ecs/Component';
import { Transform } from '../scene';
import { type ComponentCodec, plainCodec } from '../scene/SceneFile';
import { type ParticleEffect, loadParticleEffect, spawnParticleEffect } from './effectFile';

/** 粒子特效元件的資料 */
export interface ParticleFxData {
  /** 特效檔的網址（相對網站根目錄，例如 'particles/fire.particle.json'）；空字串是沒有特效 */
  src: string;
  /** 一次性的特效（不循環，例如爆炸）播完後重新播放 */
  repeat: boolean;
}

/** 粒子特效：載入粒子編輯器做的特效檔，在這個實體的位置播放 */
export const ParticleFx = defineComponent<ParticleFxData>('ParticleFx', () => ({ src: '', repeat: false }));

/** ParticleFx 的場景檔存讀規則：src（特效檔的網址）、repeat（ParticlePlugin 安裝時登記） */
export const particleFxCodec: ComponentCodec<ParticleFxData> = plainCodec(ParticleFx);

/** repeat 時，播完後等多久重播（秒） */
const REPEAT_DELAY = 0.5;

interface FxState {
  /** 目前載入的網址 */
  src: string;
  effect: ParticleEffect | null;
  /** 特效的原點實體（spawnParticleEffect 回傳的，掛在這個實體下面） */
  root: Entity | null;
  /** 第幾次載入（換網址後舊的載入結果作廢） */
  serial: number;
  /** 播完後等了多久 */
  idle: number;
}

/** 每個世界的控制器（replayParticleFx 用；開發時特效檔存檔後通知它們重新載入） */
const controllers = new Map<World, ParticleFxController>();

/**
 * 粒子特效元件的系統（ParticlePlugin 安裝）：載入特效檔、產生與移除發射器、重播
 */
export class ParticleFxController {
  private readonly states = new Map<Entity, FxState>();
  private readonly offs: (() => void)[] = [];
  private serial = 0;

  /**
   * @param world ECS 世界
   * @param onError 載入失敗時（預設 console.warn）
   */
  constructor(
    private readonly world: World,
    private readonly onError: (message: string) => void = (m) => console.warn(m),
  ) {
    this.offs.push(world.onRemove(ParticleFx, (e) => this.clear(e)));
    controllers.set(world, this);
  }

  /** 每幀：網址改了就重新載入；repeat 的一次性特效播完後重播 */
  update(dt: number): void {
    // 沒有 Transform 的（例如手寫場景檔時漏了）自動加上：特效的發射器要掛在有位置的實體下面
    const missing: Entity[] = [];
    this.world.query([ParticleFx]).each((e) => {
      if (!this.world.has(e, Transform)) missing.push(e);
    });
    for (const e of missing) this.world.add(e, Transform);
    this.world.query([ParticleFx, Transform]).each((e, fx) => {
      let st = this.states.get(e);
      if (!st) this.states.set(e, (st = { src: '', effect: null, root: null, serial: 0, idle: 0 }));
      if (st.src !== fx.src) {
        this.removeRoot(st);
        st.src = fx.src;
        st.effect = null;
        if (fx.src) this.load(e, st);
        return;
      }
      if (!st.effect) return;
      const finished = st.root === null || !this.world.isAlive(st.root);
      if (!finished) {
        st.idle = 0;
        return;
      }
      st.root = null;
      if (!fx.repeat) return;
      st.idle += dt;
      if (st.idle >= REPEAT_DELAY) this.spawn(e, st);
    });
  }

  /**
   * 從頭再播一次
   * @param e 有 ParticleFx 的實體
   */
  replay(e: Entity): void {
    const st = this.states.get(e);
    if (st?.effect) this.spawn(e, st);
  }

  /**
   * 重新載入用到這個網址的特效（開發時存檔後自動呼叫）
   * @param url 特效檔的網址
   */
  reload(url: string): void {
    const norm = (u: string) => u.replace(/^\.?\//, '');
    for (const [e, st] of this.states) {
      if (norm(st.src) !== norm(url) || !this.world.isAlive(e)) continue;
      this.load(e, st);
    }
  }

  /** 移除所有特效 */
  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const e of [...this.states.keys()]) this.clear(e);
    if (controllers.get(this.world) === this) controllers.delete(this.world);
  }

  private load(e: Entity, st: FxState): void {
    const serial = (st.serial = ++this.serial);
    const src = st.src;
    loadParticleEffect(src).then(
      (effect) => {
        if (st.serial !== serial || this.states.get(e) !== st || !this.world.isAlive(e)) return;
        st.effect = effect;
        this.spawn(e, st);
      },
      (error: Error) => {
        if (st.serial === serial) this.onError(`ParticleFx：${error.message}`);
      },
    );
  }

  private spawn(e: Entity, st: FxState): void {
    this.removeRoot(st);
    st.idle = 0;
    st.root = spawnParticleEffect(this.world, st.effect!, { parent: e });
  }

  private removeRoot(st: FxState): void {
    if (st.root !== null && this.world.isAlive(st.root)) this.world.destroy(st.root);
    st.root = null;
  }

  private clear(e: Entity): void {
    const st = this.states.get(e);
    if (!st) return;
    st.serial = -1;
    this.removeRoot(st);
    this.states.delete(e);
  }
}

/**
 * 從頭再播一次實體上的粒子特效（例如腳本觸發爆炸）。特效檔還沒載入完時不做事（載入後會自動播放）。
 * @param world ECS 世界
 * @param e 有 ParticleFx 的實體
 */
export function replayParticleFx(world: World, e: Entity): void {
  controllers.get(world)?.replay(e);
}

// Vite 開發伺服器：tools/particle-files-plugin.ts 在特效檔存檔時送出（打包後整段會被去掉）
if (import.meta.hot) {
  import.meta.hot.on('hero:file-changed', (data: { path: string }) => {
    if (data.path.endsWith('.particle.json')) for (const c of controllers.values()) c.reload(data.path);
  });
}
