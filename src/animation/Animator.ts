import * as THREE from 'three';
import type { Entity, World } from '../ecs';
import { defineComponent } from '../ecs/Component';
import { Model } from '../assets/Model';
import { createLogger } from '../core/Logger';
import { defineEvent } from '../ecs/Events';
import type { AnimationClipEvents, AnimationEventDef } from './eventsFile';
import { Transform } from '../scene/Transform';
import { findRootBone, pinRootBone, type RootBone, type RootStep, rootStep } from './rootMotion';

const log = createLogger('animation');

/**
 * 動畫播放器：播放模型裡的動畫片段（骨架、子節點、變形目標）。
 *
 * 只要把 play 設成片段名稱，系統就會交叉淡入淡出到該片段。
 * 片段來源：clips 有給就用 clips，否則自動使用 Model 載入的動畫。
 *
 * 動畫事件：clipEvents（或 events 檔案）標在片段上的時間點，播到時發出 AnimationClipEvent。
 *
 * 混合：blend 給「片段名稱 → 權重」時同時播好幾個片段（play 是這組混合的名稱），權重每幀可以改。
 * 混合中的片段共用播放進度（播到幾成），長度不同的片段會調整速度對齊（走路、跑步的腳步一致）。
 *
 * 圖層：layers 是疊在上面的動作（例如上半身攻擊、下半身繼續跑）。每層有自己的片段、權重、
 * 覆蓋（override）或疊加（additive），以及遮罩（只影響哪些骨骼）。
 *
 * 根骨骼位移（rootMotion）：片段裡根骨骼（通常是 Hips）的水平位移與轉向套用到實體的 Transform
 * （'apply'），或只寫到 rootDelta、rootYaw 給角色控制器用（'delta'）；根骨骼本身留在原地。
 *
 * 注意：根物件本身的位置由 Transform 決定，片段裡對根物件位移的動畫不會生效。
 */
export interface AnimatorData {
  /** 自訂片段；null 代表使用 Model 的動畫 */
  clips: THREE.AnimationClip[] | null;
  /** 想播放的片段名稱（有 blend 時是這組混合的名稱）；null 代表淡出停止 */
  play: string | null;
  /** 混合：片段名稱 → 權重（會自動正規化；每幀可以改，不會重新開始）；null 代表只播 play 這個片段 */
  blend: Record<string, number> | null;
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
  /** 疊在上面的圖層（依順序套用，後面的蓋過前面的）；用 animatorLayer() 建立 */
  layers: AnimatorLayerData[];
  /** 根骨骼位移：'off' 不處理（預設）、'apply' 移動實體的 Transform、'delta' 只寫到 rootDelta、rootYaw */
  rootMotion: AnimationRootMotion;
  /** 根骨骼的名稱（'' 是自動：模型裡的第一根骨骼，通常是 Hips） */
  rootBone: string;

  // ── 以下由系統填寫 ──
  /** 目前播放中的片段（混合時是 play 的名稱） */
  current: string | null;
  /** 目前片段的播放時間（秒；混合時是加權平均長度上的時間） */
  time: number;
  /** 目前片段長度（秒；混合時是加權平均長度） */
  duration: number;
  /** 混合時權重最大的片段（動畫事件從它觸發）；不是混合時等於 current */
  clip: string | null;
  /** 不循環的片段是否已播完 */
  finished: boolean;
  /** 根骨骼這一幀的水平位移（實體的父座標，也就是加到 Transform.position 的量；rootMotion 是 'off' 時是 0） */
  rootDelta: THREE.Vector3;
  /** 根骨骼這一幀繞 y 軸的轉向（弧度；乘到 Transform.rotation 上） */
  rootYaw: number;
}

/** 根骨骼位移的處理方式：不處理、移動實體、只回報 */
export type AnimationRootMotion = 'off' | 'apply' | 'delta';

/** 圖層怎麼和下面的圖層合起來：覆蓋（依權重取代）或疊加（加在下面的動作上，例如呼吸、受傷抖動） */
export type AnimationLayerMode = 'override' | 'additive';

/** Animator 的一個圖層（疊在基本動作上面；欄位的意思和 Animator 的一樣） */
export interface AnimatorLayerData {
  /** 想播放的片段名稱（有 blend 時是這組混合的名稱）；null 代表這層不播（下面的圖層照常） */
  play: string | null;
  /** 混合：片段名稱 → 權重；null 代表只播 play 這個片段 */
  blend: Record<string, number> | null;
  /** 是否重複播放 */
  loop: boolean;
  /** 播放速度 */
  speed: number;
  /** 切換時的淡入淡出秒數 */
  fade: number;
  /** 遞增此值可強制從頭播放 */
  token: number;
  /** 這層的權重（0～1；覆蓋時 0.5 是一半這層、一半下面的） */
  weight: number;
  /** 覆蓋或疊加 */
  mode: AnimationLayerMode;
  /** 遮罩：只影響這些骨骼（名稱）；null 是全部 */
  mask: string[] | null;
  /** 遮罩包含子骨骼（預設 true：選上臂就包含前臂、手） */
  maskChildren: boolean;

  // ── 以下由系統填寫 ──
  /** 目前播放中的片段（混合時是 play 的名稱） */
  current: string | null;
  /** 目前片段的播放時間（秒） */
  time: number;
  /** 目前片段長度（秒） */
  duration: number;
  /** 權重最大的片段 */
  clip: string | null;
  /** 不循環的片段是否已播完 */
  finished: boolean;
}

/**
 * 建立 Animator 的圖層
 * @param options 圖層的設定（沒給的用預設值：不播、權重 1、覆蓋、沒有遮罩）
 */
export function animatorLayer(options: Partial<AnimatorLayerData> = {}): AnimatorLayerData {
  return {
    play: null,
    blend: null,
    loop: true,
    speed: 1,
    fade: 0.25,
    token: 0,
    weight: 1,
    mode: 'override',
    mask: null,
    maskChildren: true,
    current: null,
    time: 0,
    duration: 0,
    clip: null,
    finished: false,
    ...options,
  };
}

/** 模型動畫元件：播放 glTF 模型內含的動畫（搭配 Model 元件） */
export const Animator = defineComponent<AnimatorData>('Animator', () => ({
  clips: null,
  play: null,
  blend: null,
  loop: true,
  speed: 1,
  fade: 0.25,
  paused: false,
  token: 0,
  events: '',
  clipEvents: null,
  layers: [],
  rootMotion: 'off',
  rootBone: '',
  current: null,
  time: 0,
  duration: 0,
  clip: null,
  finished: false,
  rootDelta: new THREE.Vector3(),
  rootYaw: 0,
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
  /** 混合：片段名稱 → 權重（name 是這組混合的名稱）；省略時只播 name 這個片段 */
  blend?: Record<string, number> | null;
}

/**
 * 播放片段的便利函式
 * @param animator Animator 元件的資料（或它的一個圖層）
 * @param name 動畫片段名稱（null 停止播放）
 * @param options 淡入秒數、速度、是否循環
 */
export function playAnimation(
  animator: Pick<AnimatorData, 'play' | 'blend' | 'loop' | 'speed' | 'fade' | 'token'>,
  name: string | null,
  options: PlayAnimationOptions = {},
): void {
  animator.play = name;
  animator.blend = options.blend ?? null;
  if (options.loop !== undefined) animator.loop = options.loop;
  if (options.speed !== undefined) animator.speed = options.speed;
  if (options.fade !== undefined) animator.fade = options.fade;
  if (options.restart) animator.token++;
}

/**
 * 片段播到標了事件的時間點：world.events.on(AnimationClipEvent, ({ entity, clip, name, int, float, string }) => …)
 * - 只有目前的片段（Animator.play）會觸發；交叉淡化時淡出中的片段不觸發；混合時只有權重最大的片段觸發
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
  /** 哪個圖層（0 是基本的動作，1 是 layers[0]…） */
  layer: number;
}>('AnimationClipEvent');

/** 事件要播音效時（AnimationPlugin 提供：有 AudioPlugin 時在角色的位置播放） */
export type AnimationSoundHandler = (entity: Entity, root: THREE.Object3D, event: AnimationEventDef) => void;

/** 一幀最多觸發幾圈的事件（時間跳很多時，例如分頁在背景很久） */
const MAX_LOOPS_PER_FRAME = 8;

/** 一個圖層的播放狀態（基本動作也是一個） */
interface Channel {
  mixer: THREE.AnimationMixer;
  name: string | null;
  token: number;
  /** 觸發事件、回報時間的 action（混合時是權重最大的） */
  action: THREE.AnimationAction | null;
  /** 目前這組動作的所有 action（單一片段時只有一個） */
  motion: THREE.AnimationAction[];
  /** 混合：片段名稱 → action（不是混合時 null） */
  blendActions: Map<string, THREE.AnimationAction> | null;
  /** 混合的加權平均長度 */
  blendDuration: number;
  finishedAction: THREE.AnimationAction | null;
  /** 剛開始播（換片段、重新播放）：0 秒的事件也要觸發 */
  fresh: boolean;
  /** 遮罩與模式（換了就重建這個圖層） */
  key: string;
  /** 遮罩內的節點名稱（null 是全部） */
  nodes: Set<string> | null;
  additive: boolean;
  /** 原本的片段 → 這個圖層用的片段（遮罩過濾、轉成疊加） */
  processed: Map<THREE.AnimationClip, THREE.AnimationClip>;
}

/** 播放來源：Animator 本身（基本動作）或它的圖層 */
type Source = Pick<
  AnimatorLayerData,
  'play' | 'blend' | 'loop' | 'speed' | 'fade' | 'token' | 'current' | 'time' | 'duration' | 'clip' | 'finished'
>;

interface Tracked {
  root: THREE.Object3D;
  clips: readonly THREE.AnimationClip[];
  base: Channel;
  layers: Channel[];
  warned: Set<string>;
  /** 建立時每個節點的姿勢（根骨骼位移的原本姿勢） */
  rest: Map<THREE.Object3D, { pos: THREE.Vector3; quat: THREE.Quaternion }>;
  /** 根骨骼（rootMotion 不是 'off' 時才找；找不到是 null） */
  rootBone: RootBone | null | undefined;
  /** 找根骨骼時用的名稱 */
  rootKey: string;
  /** 上一幀有沒有處理根骨骼位移（關掉的那一幀讓基本動作重新寫回骨骼） */
  rootWas: boolean;
}

/** 這一幀播放中的 action 與它們更新前的時間（根骨骼位移用） */
type ActionSnap = { action: THREE.AnimationAction; from: number; advance: number };
type ActiveActions = { _actions: THREE.AnimationAction[]; _nActiveActions: number };
const _step: RootStep = { move: new THREE.Vector3(), yaw: 0 };
const _yawQ = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);

/**
 * three 的 mixer 內部（PropertyMixer）：
 * - saveOriginalState：圖層把「下面的圖層算出來的姿勢」當作原本的姿勢（覆蓋的權重小於 1 時和它混合）
 * - buffer、valueSize：mixer 只在值和上一幀不同時才寫回骨骼；有圖層時上一幀的值被圖層蓋過，
 *   所以每幀把「上一幀的值」設成 NaN，讓基本動作一定寫回
 */
type MixerInternals = { _bindings: { saveOriginalState(): void; buffer: Float64Array; valueSize: number }[] };

/** 讓 mixer 這一幀一定把值寫回骨骼 */
function forceWrite(mixer: THREE.AnimationMixer): void {
  for (const b of (mixer as unknown as MixerInternals)._bindings)
    b.buffer.fill(Number.NaN, b.valueSize, b.valueSize * 3);
}

/**
 * 管理每個實體的 AnimationMixer（每個圖層一個，依順序更新：後面的圖層蓋在前面的結果上）。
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
   * @param layer 第幾個圖層（0 是基本動作，1 是 layers[0]…；預設 0）
   */
  mixerOf(e: Entity, layer = 0): THREE.AnimationMixer | undefined {
    const t = this.tracked.get(e);
    return layer === 0 ? t?.base.mixer : t?.layers[layer - 1]?.mixer;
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
        for (const src of [a, ...a.layers]) {
          src.current = src.clip = null;
          src.time = src.duration = 0;
          src.finished = false;
        }
        return;
      }
      if (!t) {
        t = this.create(root, clips);
        this.tracked.set(e, t);
      }

      const rm = a.rootMotion === 'apply' || a.rootMotion === 'delta' ? this.rootOf(t, a) : null;
      if (a.layers.length || t.layers.length || rm || t.rootWas) forceWrite(t.base.mixer);
      t.rootWas = rm !== null;
      let snap: ActionSnap[] = [];
      this.updateChannel(e, a, t, t.base, a, 1, root, delta, a.paused, 0, (mixer) => {
        if (!rm) return;
        // 更新前的時間與這一幀前進的秒數
        const m = mixer as unknown as ActiveActions;
        snap = m._actions.slice(0, m._nActiveActions).map((action) => ({
          action,
          from: action.time,
          advance: action.enabled && !action.paused ? action.timeScale * mixer.timeScale * delta : 0,
        }));
      });
      if (rm) rootStep(root, rm, snap, _step);
      else {
        _step.move.set(0, 0, 0);
        _step.yaw = 0;
      }

      // 圖層：數量、遮罩、模式改了就重建那一層
      while (t.layers.length > a.layers.length) this.disposeChannel(t, t.layers.pop()!);
      a.layers.forEach((layer, i) => {
        const key = `${layer.mode}|${layer.maskChildren}|${layer.mask?.join(',') ?? '*'}`;
        let ch = t.layers[i];
        if (ch && ch.key !== key) {
          this.disposeChannel(t, ch);
          ch = undefined as unknown as Channel;
        }
        if (!ch) t.layers[i] = ch = this.createChannel(root, layer);
        // 下面的圖層這一幀的結果當作原本的姿勢
        for (const b of (ch.mixer as unknown as MixerInternals)._bindings) b.saveOriginalState();
        this.updateChannel(e, a, t, ch, layer, Math.min(1, Math.max(0, layer.weight)), root, delta, a.paused, i + 1);
      });

      // 根骨骼位移：骨骼固定在原地，位移交給實體
      if (rm) pinRootBone(root, rm);
      this.applyRoot(e, a, _step);
    });
  }

  /** 找根骨骼（名稱改了就重新找；找不到時記錄一次警告） */
  private rootOf(t: Tracked, a: AnimatorData): RootBone | null {
    if (t.rootBone !== undefined && t.rootKey === a.rootBone) return t.rootBone;
    t.rootKey = a.rootBone;
    t.rootBone = findRootBone(t.root, a.rootBone);
    if (t.rootBone) {
      // 原本的姿勢用建立時記下的（現在的骨骼可能已經在動）
      const rest = t.rest.get(t.rootBone.bone);
      if (rest) {
        t.rootBone.restPos.copy(rest.pos);
        t.rootBone.restQuat.copy(rest.quat);
      }
    } else
      log.warn(a.rootBone ? `Animator：找不到根骨骼「${a.rootBone}」` : 'Animator：模型裡沒有骨骼，不能用根骨骼位移');
    return t.rootBone;
  }

  /** 寫 rootDelta、rootYaw；'apply' 時移動實體 */
  private applyRoot(e: Entity, a: AnimatorData, step: RootStep): void {
    const tr = this.world.get(e, Transform);
    const d = a.rootDelta;
    d.copy(step.move);
    if (tr) d.multiply(tr.scale).applyQuaternion(tr.rotation);
    a.rootYaw = step.yaw;
    if (a.rootMotion !== 'apply' || !tr) return;
    tr.position.add(d);
    if (step.yaw !== 0) tr.rotation.multiply(_yawQ.setFromAxisAngle(_up, step.yaw));
  }

  /** 停止並移除所有模型動畫 */
  dispose(): void {
    this.off();
    for (const e of [...this.tracked.keys()]) this.release(e);
  }

  /** 更新一個圖層：換片段、混合權重、循環、前進、觸發事件，並寫回來源的系統欄位 */
  private updateChannel(
    e: Entity,
    a: AnimatorData,
    t: Tracked,
    ch: Channel,
    src: Source,
    weight: number,
    root: THREE.Object3D,
    delta: number,
    paused: boolean,
    layer: number,
    beforeUpdate?: (mixer: THREE.AnimationMixer) => void,
  ): void {
    if (src.play !== ch.name || src.token !== ch.token) this.transition(t, ch, src);
    if (ch.blendActions) this.applyBlend(t, ch, src, weight);
    else for (const act of ch.motion) act.weight = weight;
    for (const act of ch.motion) {
      act.setLoop(src.loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
      act.clampWhenFinished = !src.loop;
    }
    ch.mixer.timeScale = paused ? 0 : src.speed;
    const action = ch.action;
    const from = action?.time ?? 0;
    const running = action !== null && ch.finishedAction !== action && action.enabled && !action.paused;
    // 用 action.timeScale：getEffectiveTimeScale 要等 mixer 更新後才算（剛重新播放時還是 0）；引擎不用 warp
    const scale = running ? action.timeScale * ch.mixer.timeScale : 0;
    beforeUpdate?.(ch.mixer);
    ch.mixer.update(delta);
    if (action && scale !== 0 && delta > 0) {
      this.fireEvents(e, a, ch, action, root, from, delta * scale, layer);
      ch.fresh = false;
    }

    src.current = ch.action ? ch.name : null;
    src.clip = ch.action ? ch.action.getClip().name : null;
    const d = ch.action?.getClip().duration ?? 0;
    if (ch.blendActions && ch.action) {
      // 混合：共用的進度 × 加權平均長度
      src.duration = ch.blendDuration;
      src.time = d > 0 ? (ch.action.time / d) * ch.blendDuration : 0;
    } else {
      src.time = ch.action?.time ?? 0;
      src.duration = d;
    }
    src.finished = ch.action !== null && ch.finishedAction === ch.action;
  }

  /**
   * 混合：套用這一幀的權重（正規化，再乘上圖層的權重），片段組合改了時加入新的片段（接在目前的進度），
   * 每個片段的速度 × 自己長度／加權平均長度（進度一致）；權重最大的片段當作 ch.action
   */
  private applyBlend(t: Tracked, ch: Channel, src: Source, layerWeight: number): void {
    const actions = ch.blendActions!;
    const blend = src.blend ?? {};
    const phase = ch.action && ch.action.getClip().duration > 0 ? ch.action.time / ch.action.getClip().duration : 0;
    for (const name of Object.keys(blend)) {
      if (actions.has(name)) continue;
      const clip = this.findClip(t, ch, name);
      if (!clip) continue;
      const act = ch.mixer.clipAction(clip);
      act.reset();
      act.time = phase * clip.duration;
      act.play();
      actions.set(name, act);
      ch.motion.push(act);
    }
    let sum = 0;
    for (const [name] of actions) sum += Math.max(0, blend[name] ?? 0);
    let total = 0;
    let best: THREE.AnimationAction | null = null;
    let bestW = -1;
    const weights = new Map<THREE.AnimationAction, number>();
    for (const [name, act] of actions) {
      const w = sum > 0 ? Math.max(0, blend[name] ?? 0) / sum : act === ch.action ? 1 : 0;
      weights.set(act, w);
      total += w * act.getClip().duration;
      if (w > bestW) {
        bestW = w;
        best = act;
      }
    }
    ch.blendDuration = total;
    for (const [act, w] of weights) {
      // 直接改 weight（setEffectiveWeight 會停止淡入淡出）；淡入淡出的值會再乘上去
      act.weight = w * layerWeight;
      const d = act.getClip().duration;
      act.timeScale = total > 0 && d > 0 ? d / total : 1;
    }
    if (best) ch.action = best;
  }

  /** 找片段（找不到時警告一次），回傳這個圖層用的版本（遮罩過濾、疊加） */
  private findClip(t: Tracked, ch: Channel, name: string): THREE.AnimationClip | undefined {
    const clip = t.clips.find((c) => c.name === name);
    if (!clip) {
      if (!t.warned.has(name)) {
        t.warned.add(name);
        log.warn(`找不到動畫片段「${name}」，可用的有：${t.clips.map((c) => c.name).join('、') || '（無）'}`);
      }
      return undefined;
    }
    if (!ch.nodes && !ch.additive) return clip;
    let out = ch.processed.get(clip);
    if (!out) {
      const nodes = ch.nodes;
      const tracks = nodes
        ? clip.tracks.filter((tr) => nodes.has(THREE.PropertyBinding.parseTrackName(tr.name).nodeName))
        : clip.tracks;
      out = new THREE.AnimationClip(
        clip.name,
        clip.duration,
        tracks.map((tr) => tr.clone()),
      );
      if (ch.additive) THREE.AnimationUtils.makeClipAdditive(out);
      ch.processed.set(clip, out);
    }
    return out;
  }

  /**
   * 觸發這一幀經過的事件
   * @param from 這一幀開始時片段的時間
   * @param advance 這一幀前進的秒數（倒著播是負的）
   */
  private fireEvents(
    e: Entity,
    a: AnimatorData,
    t: Channel,
    action: THREE.AnimationAction,
    root: THREE.Object3D,
    from: number,
    advance: number,
    layer: number,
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
        layer,
      });
    }
  }

  private create(root: THREE.Object3D, clips: readonly THREE.AnimationClip[]): Tracked {
    const rest: Tracked['rest'] = new Map();
    root.traverse((o) => rest.set(o, { pos: o.position.clone(), quat: o.quaternion.clone() }));
    return {
      root,
      clips,
      base: this.createChannel(root, null),
      layers: [],
      warned: new Set(),
      rest,
      rootBone: undefined,
      rootKey: '',
      rootWas: false,
    };
  }

  /**
   * 建立一個圖層的播放狀態（自己的 mixer）
   * @param layer 圖層的設定（null 是基本動作）
   */
  private createChannel(root: THREE.Object3D, layer: AnimatorLayerData | null): Channel {
    const mixer = new THREE.AnimationMixer(root);
    let nodes: Set<string> | null = null;
    if (layer?.mask) {
      // 遮罩：選的骨骼（和它們的子骨骼）的節點名稱
      nodes = new Set();
      const want = new Set(layer.mask);
      const add = (o: THREE.Object3D, inside: boolean) => {
        const hit = inside || want.has(o.name);
        if (hit) nodes!.add(o.name);
        for (const c of o.children) add(c, hit && layer.maskChildren);
      };
      add(root, false);
    }
    const ch: Channel = {
      mixer,
      name: null,
      token: -1,
      action: null,
      motion: [],
      blendActions: null,
      blendDuration: 0,
      finishedAction: null,
      fresh: false,
      key: layer ? `${layer.mode}|${layer.maskChildren}|${layer.mask?.join(',') ?? '*'}` : '',
      nodes,
      additive: layer?.mode === 'additive',
      processed: new Map(),
    };
    mixer.addEventListener('finished', (ev) => {
      ch.finishedAction = ev.action;
    });
    return ch;
  }

  private transition(t: Tracked, ch: Channel, src: Source): void {
    const prev = ch.motion;
    ch.name = src.play;
    ch.token = src.token;
    ch.finishedAction = null;

    const names = src.play === null ? [] : src.blend ? Object.keys(src.blend) : [src.play];
    const found = names
      .map((n) => [n, this.findClip(t, ch, n)] as const)
      .filter((p): p is readonly [string, THREE.AnimationClip] => p[1] !== undefined);
    if (!found.length) {
      for (const p of prev) src.fade > 0 ? p.fadeOut(src.fade) : p.stop();
      ch.action = null;
      ch.motion = [];
      ch.blendActions = null;
      return;
    }

    const next = found.map(([, c]) => ch.mixer.clipAction(c));
    // 換成新的動作：舊的淡出（或停止），新的淡入；兩邊都有的片段從頭播、不淡入
    // 圖層從「不播」開始播時也淡入（和下面的圖層混合）
    const fading = src.fade > 0 && (prev.some((p) => !next.includes(p)) || (ch.key !== '' && !prev.length));
    for (const p of prev) {
      if (next.includes(p)) continue;
      src.fade > 0 ? p.fadeOut(src.fade) : p.stop();
    }
    for (const n of next) {
      n.reset();
      n.setLoop(src.loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
      n.clampWhenFinished = !src.loop;
      n.timeScale = 1;
      n.weight = 1;
      if (ch.additive) n.blendMode = THREE.AdditiveAnimationBlendMode;
      if (fading && !prev.includes(n)) n.fadeIn(src.fade);
      n.play();
    }
    ch.motion = next;
    ch.action = next[0];
    ch.blendActions = src.blend ? new Map(found.map(([n], i) => [n, next[i]])) : null;
    if (ch.blendActions) this.applyBlend(t, ch, src, 1);
    ch.fresh = true;
  }

  /** 停止一個圖層、還原它動過的骨骼 */
  private disposeChannel(t: Tracked, ch: Channel): void {
    ch.mixer.stopAllAction();
    ch.mixer.uncacheRoot(t.root);
  }

  private release(e: Entity): void {
    const t = this.tracked.get(e);
    if (!t) return;
    for (const ch of [...t.layers].reverse()) this.disposeChannel(t, ch);
    this.disposeChannel(t, t.base);
    this.tracked.delete(e);
  }
}

const EMPTY: readonly THREE.AnimationClip[] = Object.freeze([]);
