/**
 * 動畫狀態機的即時除錯（只在開發時）：開著遊戲的分頁和動畫編輯器（/anim-editor.html）在同一個瀏覽器時，
 * 編輯器可以列出遊戲裡所有的 AnimationStateMachine，選一個看它目前的狀態、轉換、輸入，也可以直接改輸入。
 *
 * BroadcastChannel('hero-anim-debug')：
 *   編輯器 → 遊戲：hello（請回報清單）、watch（開始看一個）、unwatch、input（設定輸入）、trigger（觸發）
 *   遊戲 → 編輯器：machines（清單）、definition（開始看時，狀態機不是檔案的話送它的定義）、
 *                  state（每秒最多 10 次）、change（換狀態時）、bye
 * 打包後的遊戲不會有這段（AnimationPlugin 只在 import.meta.hot 存在時建立）。
 */
import type { Entity, World } from '../ecs';
import { Name } from '../scene/Name';
import { DebugBridge, type DebugListItem, type DebugWatchCommand } from '../scene/debugBridge';
import { Animator, type AnimatorData } from './Animator';
import {
  AnimationStateChanged,
  AnimationStateMachine,
  type AnimationStateMachineData,
  type AnimationStateMachineDef,
  setAnimationInput,
  triggerAnimation,
} from './StateMachine';

/** 頻道名稱 */
export const ANIM_DEBUG_CHANNEL = 'hero-anim-debug';

/** 狀態機這一刻的樣子（編輯器的預覽也用它） */
export interface AnimDebugFrame {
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
  layers: { name: string; state: string | null; progress: number; weight: number }[];
}

/** 換了狀態 */
export interface AnimDebugChange {
  /** 開始看之後過了幾秒（遊戲的時間） */
  time: number;
  from: string | null;
  to: string;
  transition: number | null;
  layer: number;
}

/** 編輯器 ↔ 遊戲的訊息 */
export type AnimDebugMessage =
  | DebugWatchCommand
  | { type: 'input'; game: string; entity: number; name: string; value: number | boolean }
  | { type: 'trigger'; game: string; entity: number; name: string }
  | { type: 'machines'; game: string; title: string; url: string; list: DebugListItem[] }
  | { type: 'definition'; game: string; entity: number; definition: AnimationStateMachineDef }
  | { type: 'state'; game: string; entity: number; frame: AnimDebugFrame }
  | { type: 'change'; game: string; entity: number; change: AnimDebugChange }
  | { type: 'bye'; game: string };

/** 狀態機與 Animator 的資料 → 這一刻的樣子 */
export function animDebugFrame(sm: AnimationStateMachineData, a: AnimatorData | undefined): AnimDebugFrame {
  const progress = (t: { time: number; duration: number; current: string | null } | undefined) =>
    t && t.duration > 0 && t.current ? (t.time / t.duration) % 1 : 0;
  return {
    state: sm.state,
    clip: a?.current ?? null,
    time: a?.time ?? 0,
    duration: a?.duration ?? 0,
    progress: progress(a),
    params: sm.params,
    speed: a?.speed ?? 1,
    layers: sm.layers.map((l, i) => ({
      name: l.name,
      state: l.state,
      weight: l.weight,
      progress: progress(a?.layers[i]),
    })),
  };
}

/**
 * 可以傳送的定義：程式寫的條件（when）傳不過去，拿掉；沒有宣告輸入時，從參數、觸發器與條件補上
 */
export function portableDefinition(sm: AnimationStateMachineData): AnimationStateMachineDef | null {
  if (!sm.definition) return null;
  const def = JSON.parse(JSON.stringify(sm.definition)) as AnimationStateMachineDef;
  const inputs = (def.inputs ??= {});
  for (const [name, v] of Object.entries(sm.params))
    inputs[name] ??= { type: typeof v === 'boolean' ? 'bool' : 'number' };
  for (const graph of [def, ...(def.layers ?? [])])
    for (const t of graph.transitions) {
      if (t.trigger) inputs[t.trigger] ??= { type: 'trigger' };
      for (const c of t.conditions ?? [])
        inputs[c.input] ??= {
          type: c.value === undefined ? 'trigger' : typeof c.value === 'number' ? 'number' : 'bool',
        };
    }
  return def;
}

/** 遊戲這一端（AnimationPlugin 在開發時建立） */
export class AnimDebugBridge extends DebugBridge<AnimDebugMessage> {
  private readonly off: () => void;
  private time = 0;

  constructor(world: World) {
    super(world, ANIM_DEBUG_CHANNEL);
    this.off = world.events.on(AnimationStateChanged, ({ entity, from, to, transition, layer }) => {
      if (entity !== this.watching) return;
      const change = { time: this.time, from, to, transition, layer };
      this.post({ type: 'change', game: this.game, entity: entity as number, change });
    });
    this.sendList(true);
  }

  override update(dt: number): void {
    this.time += dt;
    super.update(dt);
  }

  override dispose(): void {
    this.off();
    super.dispose();
  }

  protected list(): DebugListItem[] {
    const list: DebugListItem[] = [];
    this.world.query([AnimationStateMachine]).each((e, sm) => {
      list.push({ entity: e as number, name: this.world.get(e, Name)?.value ?? '', src: sm.src });
    });
    return list;
  }

  protected listMessage(list: DebugListItem[]): AnimDebugMessage {
    const page = typeof document !== 'undefined';
    return {
      type: 'machines',
      game: this.game,
      title: page ? document.title : '',
      url: page ? location.pathname : '',
      list,
    };
  }

  protected byeMessage(): AnimDebugMessage {
    return { type: 'bye', game: this.game };
  }

  protected stateMessage(e: Entity): AnimDebugMessage | null {
    const sm = this.world.get(e, AnimationStateMachine);
    if (!sm) return null;
    return {
      type: 'state',
      game: this.game,
      entity: e as number,
      frame: animDebugFrame(sm, this.world.get(e, Animator)),
    };
  }

  protected override onWatch(e: Entity): void {
    this.time = 0;
    const sm = this.world.isAlive(e) ? this.world.get(e, AnimationStateMachine) : undefined;
    const definition = sm && !sm.src ? portableDefinition(sm) : null;
    if (definition) this.post({ type: 'definition', game: this.game, entity: e as number, definition });
  }

  protected override onMessage(m: AnimDebugMessage): void {
    if ((m.type !== 'input' && m.type !== 'trigger') || m.game !== this.game) return;
    const e = m.entity as Entity;
    const sm = this.world.isAlive(e) ? this.world.get(e, AnimationStateMachine) : undefined;
    if (!sm) return;
    if (m.type === 'input') setAnimationInput(sm, m.name, m.value);
    else triggerAnimation(sm, m.name);
  }
}
