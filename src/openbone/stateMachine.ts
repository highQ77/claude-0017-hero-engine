/**
 * OpenBone 的狀態機：輸入（bool、number、trigger）、圖層、狀態（單一動畫、一維混合）、
 * 轉換（條件、交叉淡化、離開時間）、點擊監聽（插槽範圍 → 動作）與腳本（onUpdate）。
 */
import type { OBoneBone, OBoneSkeleton } from './skeleton';
import type {
  OBoneAnimationData,
  OBoneConditionData,
  OBoneDocument,
  OBoneLayerData,
  OBoneListenerAction,
  OBoneStateData,
  OBoneStateMachineData,
} from './types';

/** 輸入的值 */
export type OBoneInputValue = boolean | number;

/** 動畫裡觸發的事件 */
export interface OBoneFiredEvent {
  /** 事件名稱 */
  name: string;
  /** 事件 id */
  id: string;
  /** 觸發的動畫名稱 */
  animation: string;
  /** 在動畫裡的時間（秒） */
  time: number;
  /** 整數參數 */
  int: number;
  /** 小數參數 */
  float: number;
  /** 文字參數（例如 walker 的腳步事件是 front、back） */
  string: string;
  /** 要播放的音效 id */
  audio: string | null;
}

/** 一段正在播放的動畫（時間、是否循環） */
export class OBoneTrack {
  /** 從開始播放經過的時間（秒，不取餘數） */
  time = 0;
  /** 上一次推進前的時間（找這段期間經過的事件用） */
  private prev = 0;
  /** 播放的動畫 */
  readonly anim: OBoneAnimationData;
  /** 是否循環 */
  loop: boolean;

  /**
   * @param anim 播放的動畫
   * @param loop 是否循環
   */
  constructor(anim: OBoneAnimationData, loop: boolean) {
    this.anim = anim;
    this.loop = loop;
  }

  /** 播到第幾次（0 起算）之後的比例：例如 1.5 表示第二次播到一半 */
  get progress(): number {
    return this.anim.duration > 0 ? this.time / this.anim.duration : 1;
  }

  /** 取樣用的時間（循環時取餘數；不循環時停在結尾） */
  get sampleTime(): number {
    const d = this.anim.duration;
    if (d <= 0) return 0;
    return this.loop ? ((this.time % d) + d) % d : Math.min(this.time, d);
  }

  /**
   * 推進時間
   * @param dt 經過的秒數
   */
  advance(dt: number): void {
    this.prev = this.time;
    this.time += dt;
  }

  /**
   * 這次推進經過的事件
   * @param out 放結果的陣列
   */
  events(out: { time: number; index: number }[]): void {
    const evs = this.anim.events;
    if (!evs?.length) return;
    const d = this.anim.duration;
    const from = this.prev;
    const to = this.time;
    if (to <= from) return;
    if (!this.loop || d <= 0) {
      evs.forEach((e, index) => {
        if ((e.time > from || (from === 0 && e.time === 0)) && e.time <= to && e.time <= Math.max(d, 0))
          out.push({ time: e.time, index });
      });
      return;
    }
    // 循環：可能跨過好幾次結尾
    const start = Math.floor(from / d);
    const end = Math.floor(to / d);
    for (let lap = start; lap <= end; lap++) {
      evs.forEach((e, index) => {
        const t = lap * d + e.time;
        if ((t > from || (from === 0 && t === 0)) && t <= to) out.push({ time: e.time, index });
      });
    }
  }
}

/** 一個狀態的執行期：一或多段動畫與它們的權重 */
interface StateInstance {
  data: OBoneStateData;
  tracks: { track: OBoneTrack; weight: number }[];
  /** 進入這個狀態多久（秒） */
  elapsed: number;
}

interface LayerInstance {
  data: OBoneLayerData;
  current: StateInstance | null;
  /** 淡出中的狀態 */
  previous: StateInstance | null;
  /** 交叉淡化：已經過、總長（秒） */
  fade: number;
  fadeDuration: number;
}

/** 腳本看到的骨頭資訊 */
export interface OBoneScriptBone {
  name: string;
  x: number;
  y: number;
  rotation: number;
  scaleX: number;
  scaleY: number;
  worldX: number;
  worldY: number;
  worldRotation: number;
}

/** 腳本可以覆寫的骨頭屬性 */
export type OBoneBoneOverride = Partial<
  Pick<OBoneBone, 'x' | 'y' | 'rotation' | 'scaleX' | 'scaleY' | 'shearX' | 'shearY'>
>;

/** 腳本裡的 ob 物件 */
export interface OBoneScriptApi {
  input(name: string): OBoneInputValue | undefined;
  setInput(name: string, value: OBoneInputValue): void;
  fireTrigger(name: string): void;
  bone(name: string): OBoneScriptBone | null;
  setBone(name: string, props: OBoneBoneOverride): void;
  /** 目前的狀態名稱（第一個圖層） */
  state(): string | null;
  log(...args: unknown[]): void;
}

interface ScriptInstance {
  name: string;
  onUpdate?: (dt: number) => void;
  onEvent?: (e: OBoneFiredEvent) => void;
  failed: boolean;
}

/** 狀態機的執行期 */
export class OBoneStateMachine {
  /** 檔案裡的狀態機 */
  readonly data: OBoneStateMachineData;
  private readonly doc: OBoneDocument;
  private readonly skeleton: OBoneSkeleton;
  private readonly values = new Map<string, OBoneInputValue>();
  private readonly layers: LayerInstance[] = [];
  private readonly scripts: ScriptInstance[] = [];
  /** 腳本覆寫的骨頭屬性（每幀套用在動畫之後） */
  readonly overrides = new Map<OBoneBone, OBoneBoneOverride>();
  /** 點擊監聽執行了動作（例如把同一個動作轉給另一個播放器） */
  onAction: ((action: OBoneListenerAction) => void) | null = null;
  /** 腳本錯誤、console 輸出 */
  onLog: (level: 'log' | 'error', message: string) => void = () => {};

  /**
   * @param doc 動畫文件
   * @param skeleton 套用姿勢的骨架
   * @param data 狀態機
   * @param runScripts 執行狀態機的腳本（檔案內嵌的 JavaScript）
   */
  constructor(doc: OBoneDocument, skeleton: OBoneSkeleton, data: OBoneStateMachineData, runScripts = true) {
    this.doc = doc;
    this.skeleton = skeleton;
    this.data = data;
    for (const i of data.inputs) this.values.set(i.id, defaultValue(i.type, i.default));
    for (const l of data.layers) {
      const layer: LayerInstance = { data: l, current: null, previous: null, fade: 0, fadeDuration: 0 };
      layer.current = this.makeState(l.states.find((s) => s.id === l.entry) ?? l.states[0]);
      this.layers.push(layer);
    }
    if (runScripts) for (const id of data.scripts ?? []) this.loadScript(id);
  }

  /** 狀態機名稱 */
  get name(): string {
    return this.data.name;
  }

  /** 所有輸入：名稱、種類、目前的值 */
  get inputs(): { id: string; name: string; type: string; value: OBoneInputValue }[] {
    return this.data.inputs.map((i) => ({ id: i.id, name: i.name, type: i.type, value: this.values.get(i.id)! }));
  }

  /** 每個圖層目前的狀態名稱 */
  get stateNames(): string[] {
    return this.layers.map((l) => l.current?.data.name ?? '');
  }

  private inputId(nameOrId: string): string | undefined {
    return this.data.inputs.find((i) => i.id === nameOrId || i.name === nameOrId)?.id;
  }

  /**
   * 輸入的值
   * @param nameOrId 輸入的名稱或 id
   */
  input(nameOrId: string): OBoneInputValue | undefined {
    const id = this.inputId(nameOrId);
    return id ? this.values.get(id) : undefined;
  }

  /**
   * 設定輸入（名稱或 id）；trigger 設 true 等同 fireTrigger
   * @param nameOrId 輸入的名稱或 id
   * @param value 新的值
   */
  setInput(nameOrId: string, value: OBoneInputValue): void {
    const id = this.inputId(nameOrId);
    if (!id) return;
    const type = this.data.inputs.find((i) => i.id === id)!.type;
    this.values.set(id, type === 'number' ? Number(value) || 0 : !!value);
  }

  /**
   * 觸發 trigger 輸入（下一次更新時用掉）
   * @param nameOrId 輸入的名稱或 id
   */
  fireTrigger(nameOrId: string): void {
    this.setInput(nameOrId, true);
  }

  private makeState(data: OBoneStateData | undefined): StateInstance | null {
    if (!data) return null;
    const find = (id: string | undefined) => this.doc.animations.find((a) => a.id === id || a.name === id);
    const loop = data.loop ?? true;
    const tracks: StateInstance['tracks'] = [];
    if (data.type === 'blend1d') {
      for (const b of data.blend ?? []) {
        const anim = find(b.animation);
        if (anim) tracks.push({ track: new OBoneTrack(anim, loop), weight: 0 });
      }
    } else if (data.type !== 'empty') {
      const anim = find(data.animation);
      if (anim) tracks.push({ track: new OBoneTrack(anim, loop), weight: 1 });
    }
    return { data, tracks, elapsed: 0 };
  }

  /** blend1d：依輸入的值算出每段動畫的權重 */
  private updateWeights(state: StateInstance): void {
    const data = state.data;
    if (data.type !== 'blend1d') return;
    const points = data.blend ?? [];
    const v = Number(this.values.get(data.blendInput ?? '') ?? 0);
    const n = state.tracks.length;
    for (const t of state.tracks) t.weight = 0;
    if (!n) return;
    const order = points
      .map((p, i) => ({ v: p.value, i }))
      .filter((p) => p.i < n)
      .sort((a, b) => a.v - b.v);
    if (v <= order[0].v) state.tracks[order[0].i].weight = 1;
    else if (v >= order[order.length - 1].v) state.tracks[order[order.length - 1].i].weight = 1;
    else
      for (let k = 0; k < order.length - 1; k++) {
        const a = order[k];
        const b = order[k + 1];
        if (v >= a.v && v <= b.v) {
          const f = b.v === a.v ? 0 : (v - a.v) / (b.v - a.v);
          state.tracks[a.i].weight = 1 - f;
          state.tracks[b.i].weight = f;
          break;
        }
      }
  }

  private test(c: OBoneConditionData): boolean {
    const v = this.values.get(c.input);
    if (v === undefined) return false;
    const target = c.value ?? (typeof v === 'boolean' ? true : 0);
    const a = typeof v === 'boolean' ? Number(v) : v;
    const b = typeof target === 'boolean' ? Number(target) : Number(target);
    switch (c.op) {
      case '!=':
        return a !== b;
      case '<':
        return a < b;
      case '<=':
        return a <= b;
      case '>':
        return a > b;
      case '>=':
        return a >= b;
      default:
        return a === b;
    }
  }

  /** 狀態播放到的比例（離開時間用；混合狀態取權重最大的那段） */
  private progress(state: StateInstance): number {
    let best: { track: OBoneTrack; weight: number } | undefined;
    for (const t of state.tracks) if (!best || t.weight > best.weight) best = t;
    return best ? best.track.progress : state.elapsed > 0 ? 1 : 0;
  }

  /**
   * 推進時間：腳本 → 轉換 → 動畫時間；回傳這段期間觸發的事件
   * @param dt 經過的秒數
   */
  update(dt: number): OBoneFiredEvent[] {
    for (const s of this.scripts) this.callScript(s, () => s.onUpdate?.(dt));
    const fired: OBoneFiredEvent[] = [];
    const usedTriggers = new Set<string>();
    for (const layer of this.layers) {
      // 轉換（一次最多一個）
      const cur = layer.current;
      for (const tr of layer.data.transitions) {
        if (tr.from !== '@any' && tr.from !== cur?.data.id) continue;
        if (tr.from === '@any' && tr.to === cur?.data.id && !tr.conditions.length) continue;
        if (cur && tr.exitTime != null && this.progress(cur) < tr.exitTime) continue;
        if (!tr.conditions.every((c) => this.test(c))) continue;
        // 沒有條件、也沒有離開時間的轉換：不循環的狀態播完才走
        if (!tr.conditions.length && tr.exitTime == null && cur && this.progress(cur) < 1) continue;
        for (const c of tr.conditions) {
          const input = this.data.inputs.find((i) => i.id === c.input);
          if (input?.type === 'trigger') usedTriggers.add(c.input);
        }
        const next = this.makeState(layer.data.states.find((s) => s.id === tr.to));
        layer.previous = tr.duration > 0 ? cur : null;
        layer.fade = 0;
        layer.fadeDuration = tr.duration;
        layer.current = next;
        break;
      }
      // 轉換用掉的 trigger 不再觸發其他圖層
      for (const id of usedTriggers) this.values.set(id, false);
      // 推進時間
      const step = (st: StateInstance | null): void => {
        if (!st) return;
        this.updateWeights(st);
        st.elapsed += dt;
        const speed = st.data.speed ?? 1;
        // 混合狀態：讓每段動畫的「一輪」對齊（走路與待機一起交叉淡化時腳步才同步）
        let syncDuration = 0;
        if (st.data.type === 'blend1d') for (const t of st.tracks) syncDuration += t.track.anim.duration * t.weight;
        for (const t of st.tracks) {
          const d = t.track.anim.duration;
          const scale = st.data.type === 'blend1d' && syncDuration > 0 && d > 0 ? d / syncDuration : 1;
          t.track.advance(dt * speed * scale);
        }
      };
      step(layer.previous);
      step(layer.current);
      if (layer.previous) {
        layer.fade += dt;
        if (layer.fade >= layer.fadeDuration) layer.previous = null;
      }
      // 事件：權重過半的動畫才觸發（混合時不會兩段動畫各觸發一次）
      const evs: { time: number; index: number }[] = [];
      for (const t of layer.current?.tracks ?? []) {
        if (t.weight < 0.5) continue;
        evs.length = 0;
        t.track.events(evs);
        for (const e of evs) fired.push(this.makeEvent(t.track.anim, e.index));
      }
    }
    // trigger 只維持一次更新（沒被任何轉換用到也一樣）
    for (const i of this.data.inputs) if (i.type === 'trigger') this.values.set(i.id, false);
    for (const e of fired) for (const s of this.scripts) this.callScript(s, () => s.onEvent?.(e));
    return fired;
  }

  private makeEvent(anim: OBoneAnimationData, index: number): OBoneFiredEvent {
    const ae = anim.events[index];
    const data = this.doc.events.find((d) => d.id === ae.event || d.name === ae.event);
    return {
      name: data?.name ?? ae.event,
      id: data?.id ?? ae.event,
      animation: anim.name,
      time: ae.time,
      int: ae.int ?? data?.int ?? 0,
      float: ae.float ?? data?.float ?? 0,
      string: ae.string ?? data?.string ?? '',
      audio: data?.audio ?? null,
    };
  }

  /** 把目前的姿勢套到骨架（之後要呼叫 skeleton.update()） */
  apply(): void {
    const sk = this.skeleton;
    for (const layer of this.layers) {
      const applyState = (st: StateInstance | null, alpha: number): void => {
        if (!st || alpha <= 0) return;
        // 混合狀態：第一段直接套用，後面的依累積權重混合
        let total = 0;
        for (const t of st.tracks) {
          if (t.weight <= 0) continue;
          total += t.weight;
          sk.applyAnimation(t.track.anim, t.track.sampleTime, (t.weight / total) * alpha);
        }
      };
      if (layer.previous && layer.fadeDuration > 0) {
        applyState(layer.previous, 1);
        applyState(layer.current, Math.min(1, layer.fade / layer.fadeDuration));
      } else applyState(layer.current, 1);
    }
    for (const [bone, o] of this.overrides) Object.assign(bone, o);
  }

  /**
   * 點擊、按下、放開：執行對應插槽的監聽動作。回傳有沒有點到任何監聽的範圍
   * @param event click、down、up
   * @param x 世界 X
   * @param y 世界 Y
   */
  pointer(event: string, x: number, y: number): boolean {
    let hit = false;
    for (const l of this.data.listeners ?? []) {
      if (l.event !== event) continue;
      const slot = this.skeleton.findSlot(l.slot);
      if (!slot || !this.skeleton.hitSlot(slot, x, y)) continue;
      hit = true;
      for (const a of l.actions) {
        this.runAction(a);
        this.onAction?.(a);
      }
    }
    return hit;
  }

  /**
   * 世界座標的點上有沒有任何監聽（滑鼠游標用）
   * @param x 世界 X
   * @param y 世界 Y
   */
  hitsListener(x: number, y: number): boolean {
    return (this.data.listeners ?? []).some((l) => {
      const slot = this.skeleton.findSlot(l.slot);
      return !!slot && this.skeleton.hitSlot(slot, x, y);
    });
  }

  /**
   * 執行監聽的動作（fireTrigger、toggleInput、setInput）
   * @param a 動作
   */
  runAction(a: OBoneListenerAction): void {
    if (a.type === 'fireTrigger') this.fireTrigger(a.input);
    else if (a.type === 'toggleInput') this.setInput(a.input, !this.input(a.input));
    else if (a.type === 'setInput' && a.value !== undefined) this.setInput(a.input, a.value);
  }

  // ───────── 腳本 ─────────

  private loadScript(id: string): void {
    const data = this.doc.scripts.find((s) => s.id === id || s.name === id);
    if (!data) return;
    const api = this.scriptApi(data.name);
    const inst: ScriptInstance = { name: data.name, failed: false };
    try {
      // 腳本寫的是函式宣告（function onUpdate(dt) {…}）；在自己的範圍執行，只拿到 ob
      const factory = new Function(
        'ob',
        `"use strict";\n${data.code}\n;return {` +
          'onUpdate: typeof onUpdate === "function" ? onUpdate : undefined,' +
          'onEvent: typeof onEvent === "function" ? onEvent : undefined,' +
          'onStart: typeof onStart === "function" ? onStart : undefined };',
      ) as (ob: OBoneScriptApi) => {
        onUpdate?: (dt: number) => void;
        onEvent?: (e: OBoneFiredEvent) => void;
        onStart?: () => void;
      };
      const hooks = factory(api);
      inst.onUpdate = hooks.onUpdate;
      inst.onEvent = hooks.onEvent;
      this.scripts.push(inst);
      if (hooks.onStart) this.callScript(inst, hooks.onStart);
    } catch (error) {
      this.onLog('error', `腳本「${data.name}」載入失敗：${(error as Error).message}`);
    }
  }

  private callScript(s: ScriptInstance, fn: () => void): void {
    if (s.failed) return;
    try {
      fn();
    } catch (error) {
      // 出錯的腳本停掉（不要每幀都丟同一個錯誤）
      s.failed = true;
      this.onLog('error', `腳本「${s.name}」錯誤：${(error as Error).message}（已停止執行）`);
    }
  }

  private scriptApi(name: string): OBoneScriptApi {
    const sk = this.skeleton;
    return {
      input: (n) => this.input(n),
      setInput: (n, v) => this.setInput(n, v),
      fireTrigger: (n) => this.fireTrigger(n),
      bone: (n) => {
        const b = sk.findBone(n);
        if (!b) return null;
        return {
          name: b.name,
          x: b.x,
          y: b.y,
          rotation: b.rotation,
          scaleX: b.scaleX,
          scaleY: b.scaleY,
          worldX: b.worldX,
          worldY: b.worldY,
          worldRotation: b.worldRotation,
        };
      },
      setBone: (n, props) => {
        const b = sk.findBone(n);
        if (!b) return;
        const o: OBoneBoneOverride = {};
        for (const k of ['x', 'y', 'rotation', 'scaleX', 'scaleY', 'shearX', 'shearY'] as const)
          if (typeof props[k] === 'number' && Number.isFinite(props[k])) o[k] = props[k];
        this.overrides.set(b, { ...this.overrides.get(b), ...o });
      },
      state: () => this.layers[0]?.current?.data.name ?? null,
      log: (...args) => this.onLog('log', `[${name}] ${args.map(String).join(' ')}`),
    };
  }
}

function defaultValue(type: string, value: unknown): OBoneInputValue {
  if (type === 'number') return Number(value) || 0;
  if (type === 'trigger') return false;
  return !!value;
}
