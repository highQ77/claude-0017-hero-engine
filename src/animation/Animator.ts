import * as THREE from 'three';
import type { Entity, World } from '../ecs';
import { defineComponent } from '../ecs/Component';
import { Model } from '../assets/Model';
import { createLogger } from '../core/Logger';
import { defineEvent } from '../ecs/Events';
import type { AnimationClipEvents, AnimationEventDef } from './eventsFile';

const log = createLogger('animation');

/**
 * 動畫播放器：播放模型裡的動畫片段（骨架、子節點、變形目標）。
 *
 * 只要把 play 設成片段名稱，系統就會交叉淡入淡出到該片段。
 * 片段來源：clips 有給就用 clips，否則自動使用 Model 載入的動畫。
 *
 * 動畫事件：clipEvents（或 events 檔案）標在片段上的時間點，播到時發出 AnimationClipEvent。
 *
 * 注意：根物件本身的位置由 Transform 決定，片段裡對根物件位移的動畫不會生效；
 * 要移動整個實體請用 Tween 改 Transform。
 */
export interface AnimatorData {
  /** 自訂片段；null 代表使用 Model 的動畫 */
  clips: THREE.AnimationClip[] | null;
  /** 想播放的片段名稱；null 代表淡出停止 */
  play: string | null;
  /** 是否重複播放 */
  loop: boolean;
  /** 播放速度 */
  speed: number;
  /** 切換時的淡入淡出秒數 */
  fade: number;
  /** 暫停 */
  paused: boolean;
  /** 遞增此值可強制從頭播放（用 playAnimation 的 restart 選項即可） */
  token: number;
  /** 動畫事件檔案的網址（例如 'anims/soldier.animev.json'；AnimationPlugin 自動載入到 clipEvents） */
  events: string;
  /** 片段名稱 → 事件（events 檔案載入後放在這裡；程式也可以直接給） */
  clipEvents: AnimationClipEvents | null;

  // ── 以下由系統填寫 ──
  /** 目前播放中的片段 */
  current: string | null;
  /** 目前片段的播放時間（秒） */
  time: number;
  /** 目前片段長度（秒） */
  duration: number;
  /** 不循環的片段是否已播完 */
  finished: boolean;
}

/** 模型動畫元件：播放 glTF 模型內含的動畫（搭配 Model 元件） */
export const Animator = defineComponent<AnimatorData>('Animator', () => ({
  clips: null,
  play: null,
  loop: true,
  speed: 1,
  fade: 0.25,
  paused: false,
  token: 0,
  events: '',
  clipEvents: null,
  current: null,
  time: 0,
  duration: 0,
  finished: false,
}));

/** 播放模型動畫的設定 */
export interface PlayAnimationOptions {
  /** 是否重複（預設 true） */
  loop?: boolean;
  /** 播放速度（1 為原速） */
  speed?: number;
  /** 和前一個動畫交叉淡化的秒數 */
  fade?: number;
  /** 即使正在播放同一個片段，也從頭播放 */
  restart?: boolean;
}

/**
 * 播放片段的便利函式
 * @param animator Animator 元件的資料
 * @param name 動畫片段名稱（null 停止播放）
 * @param options 淡入秒數、速度、是否循環
 */
export function playAnimation(animator: AnimatorData, name: string | null, options: PlayAnimationOptions = {}): void {
  animator.play = name;
  if (options.loop !== undefined) animator.loop = options.loop;
  if (options.speed !== undefined) animator.speed = options.speed;
  if (options.fade !== undefined) animator.fade = options.fade;
  if (options.restart) animator.token++;
}

/**
 * 片段播到標了事件的時間點：world.events.on(AnimationClipEvent, ({ entity, clip, name, int, float, string }) => …)
 * - 只有目前的片段（Animator.play）會觸發；交叉淡化時淡出中的片段不觸發
 * - 循環、速度（含倒著播）、一幀跨好幾圈都會正確觸發；暫停時不觸發
 * - sound：有 AudioPlugin 時已經在角色的位置播放，這裡只是告訴你
 */
export const AnimationClipEvent = defineEvent<{
  entity: Entity;
  /** 片段名稱 */
  clip: string;
  /** 事件名稱 */
  name: string;
  /** 事件標在片段的第幾秒 */
  time: number;
  /** 附帶的整數（沒有時 0） */
  int: number;
  /** 附帶的小數（沒有時 0） */
  float: number;
  /** 附帶的文字（沒有時空字串） */
  string: string;
  /** 音效網址（沒有時 null） */
  sound: string | null;
}>('AnimationClipEvent');

/** 事件要播音效時（AnimationPlugin 提供：有 AudioPlugin 時在角色的位置播放） */
export type AnimationSoundHandler = (entity: Entity, root: THREE.Object3D, event: AnimationEventDef) => void;

/** 一幀最多觸發幾圈的事件（時間跳很多時，例如分頁在背景很久） */
const MAX_LOOPS_PER_FRAME = 8;

interface Tracked {
  root: THREE.Object3D;
  clips: readonly THREE.AnimationClip[];
  mixer: THREE.AnimationMixer;
  name: string | null;
  token: number;
  action: THREE.AnimationAction | null;
  finishedAction: THREE.AnimationAction | null;
  warned: Set<string>;
  /** 剛開始播（換片段、重新播放）：0 秒的事件也要觸發 */
  fresh: boolean;
}

/**
 * 管理每個實體的 AnimationMixer。
 * getRoot 決定動畫作用在哪個 three.js 物件上（由 AnimationPlugin 提供）。
 */
export class AnimatorController {
  private readonly tracked = new Map<Entity, Tracked>();
  private readonly off: () => void;

  /**
   * @param world ECS 世界
   * @param getRoot 取得實體的 three.js 物件（模型的根節點）
   * @param onSound 事件要播音效時（省略時不播）
   */
  constructor(
    private readonly world: World,
    private readonly getRoot: (e: Entity) => THREE.Object3D | null | undefined,
    private readonly onSound: AnimationSoundHandler | null = null,
  ) {
    this.off = world.onRemove(Animator, (e) => this.release(e));
  }

  /**
   * 取得實體的 mixer（進階用途，例如直接操作 AnimationAction）
   * @param e 實體
   */
  mixerOf(e: Entity): THREE.AnimationMixer | undefined {
    return this.tracked.get(e)?.mixer;
  }

  /**
   * 更新所有模型動畫（每幀由外掛呼叫）
   * @param delta 經過的時間（秒）
   */
  update(delta: number): void {
    this.world.query([Animator]).each((e, a) => {
      const root = this.getRoot(e) ?? null;
      const clips = a.clips ?? this.world.get(e, Model)?.animations ?? EMPTY;
      let t = this.tracked.get(e);

      // 根物件或片段清單換了（例如模型重新載入）→ 重建
      if (t && (t.root !== root || t.clips !== clips)) {
        this.release(e);
        t = undefined;
      }
      if (!root) {
        a.current = null;
        a.time = a.duration = 0;
        a.finished = false;
        return;
      }
      if (!t) t = this.create(e, root, clips);

      if (a.play !== t.name || a.token !== t.token) this.transition(t, a);

      if (t.action) {
        t.action.setLoop(a.loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
        t.action.clampWhenFinished = !a.loop;
      }
      t.mixer.timeScale = a.paused ? 0 : a.speed;
      const action = t.action;
      const from = action?.time ?? 0;
      const running = action !== null && t.finishedAction !== action && action.enabled && !action.paused;
      // 用 action.timeScale：getEffectiveTimeScale 要等 mixer 更新後才算（剛重新播放時還是 0）；引擎不用 warp
      const scale = running ? action.timeScale * t.mixer.timeScale : 0;
      t.mixer.update(delta);
      if (action && scale !== 0 && delta > 0) {
        this.fireEvents(e, a, t, action, root, from, delta * scale);
        t.fresh = false;
      }

      a.current = t.action ? t.name : null;
      a.time = t.action?.time ?? 0;
      a.duration = t.action?.getClip().duration ?? 0;
      a.finished = t.action !== null && t.finishedAction === t.action;
    });
  }

  /** 停止並移除所有模型動畫 */
  dispose(): void {
    this.off();
    for (const e of [...this.tracked.keys()]) this.release(e);
  }

  /**
   * 觸發這一幀經過的事件
   * @param from 這一幀開始時片段的時間
   * @param advance 這一幀前進的秒數（倒著播是負的）
   */
  private fireEvents(
    e: Entity,
    a: AnimatorData,
    t: Tracked,
    action: THREE.AnimationAction,
    root: THREE.Object3D,
    from: number,
    advance: number,
  ): void {
    const clip = action.getClip();
    const list = a.clipEvents?.[clip.name];
    const d = clip.duration;
    if (!list?.length || !(d > 0)) return;
    const loop = action.loop === THREE.LoopRepeat;
    const forward = advance > 0;
    let to = from + advance;
    if (!loop) to = Math.min(d, Math.max(0, to));
    // 觸發的範圍：往前播 (from, to]、倒著播 [to, from)；剛開始播時包含 from
    const lo = forward ? from : to;
    const hi = forward ? to : from;
    const includeLo = !forward || t.fresh;
    const includeHi = forward || t.fresh;
    const hits: { at: number; ev: AnimationEventDef }[] = [];
    for (const ev of list) {
      if (!loop) {
        if ((ev.time > lo || (includeLo && ev.time === lo)) && (ev.time < hi || (includeHi && ev.time === hi)))
          hits.push({ at: ev.time, ev });
        continue;
      }
      // 循環：ev.time + k × 長度 落在範圍裡的每一圈
      let k = Math.ceil((lo - ev.time) / d);
      for (let n = 0; n <= MAX_LOOPS_PER_FRAME; n++, k++) {
        const at = ev.time + k * d;
        if (at > hi || (at === hi && !includeHi)) break;
        if (at < lo || (at === lo && !includeLo)) continue;
        hits.push({ at, ev });
      }
    }
    if (!hits.length) return;
    hits.sort((x, y) => (forward ? x.at - y.at : y.at - x.at));
    for (const { ev } of hits) {
      if (ev.sound) this.onSound?.(e, root, ev);
      this.world.events.emit(AnimationClipEvent, {
        entity: e,
        clip: clip.name,
        name: ev.name,
        time: ev.time,
        int: ev.int ?? 0,
        float: ev.float ?? 0,
        string: ev.string ?? '',
        sound: ev.sound ?? null,
      });
    }
  }

  private create(e: Entity, root: THREE.Object3D, clips: readonly THREE.AnimationClip[]): Tracked {
    const mixer = new THREE.AnimationMixer(root);
    const t: Tracked = {
      root,
      clips,
      mixer,
      name: null,
      token: -1,
      action: null,
      finishedAction: null,
      warned: new Set(),
      fresh: false,
    };
    mixer.addEventListener('finished', (ev) => {
      t.finishedAction = ev.action;
    });
    this.tracked.set(e, t);
    return t;
  }

  private transition(t: Tracked, a: AnimatorData): void {
    const prev = t.action;
    t.name = a.play;
    t.token = a.token;
    t.finishedAction = null;

    const clip = a.play === null ? undefined : t.clips.find((c) => c.name === a.play);
    if (a.play !== null && !clip && !t.warned.has(a.play)) {
      t.warned.add(a.play);
      log.warn(`找不到動畫片段「${a.play}」，可用的有：${t.clips.map((c) => c.name).join('、') || '（無）'}`);
    }
    if (!clip) {
      if (prev) a.fade > 0 ? prev.fadeOut(a.fade) : prev.stop();
      t.action = null;
      return;
    }

    const next = t.mixer.clipAction(clip);
    next.reset();
    next.setLoop(a.loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
    next.clampWhenFinished = !a.loop;
    if (prev && prev !== next) {
      if (a.fade > 0) {
        prev.fadeOut(a.fade);
        next.fadeIn(a.fade);
      } else {
        prev.stop();
      }
    }
    next.play();
    t.action = next;
    t.fresh = true;
  }

  private release(e: Entity): void {
    const t = this.tracked.get(e);
    if (!t) return;
    t.mixer.stopAllAction();
    t.mixer.uncacheRoot(t.root);
    this.tracked.delete(e);
  }
}

const EMPTY: readonly THREE.AnimationClip[] = Object.freeze([]);
