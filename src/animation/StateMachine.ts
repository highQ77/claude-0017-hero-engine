import type { Entity, World } from '../ecs';
import { defineComponent } from '../ecs/Component';
import { defineEvent } from '../ecs/Events';
import { createLogger } from '../core/Logger';
import { Model } from '../assets/Model';
import {
  type AnimationLayerMode,
  Animator,
  type AnimatorData,
  type AnimatorLayerData,
  animatorLayer,
  playAnimation,
} from './Animator';

const log = createLogger('animation');

/** 狀態機的參數：名稱 → 數字或布林（轉換條件用；輸入的目前值也存在這裡） */
export type AnimationParams = Record<string, number | boolean>;

/** 輸入的型別：bool（開關）、number（數字）、trigger（觸發一次就消失） */
export type AnimationInputType = 'bool' | 'number' | 'trigger';

/** 所有輸入型別（檢查、編輯器用） */
export const ANIMATION_INPUT_TYPES: readonly AnimationInputType[] = ['bool', 'number', 'trigger'];

/** 狀態機的輸入：遊戲程式用 setAnimationInput／fireAnimationTrigger 設定，轉換條件依它判斷 */
export interface AnimationInputDef {
  /** bool、number、trigger */
  type: AnimationInputType;
  /** 一開始的值（bool 預設 false、number 預設 0；trigger 沒有值） */
  default?: boolean | number;
}

/** 條件的比較方式 */
export type AnimationConditionOp = '==' | '!=' | '<' | '<=' | '>' | '>=';

/** 所有比較方式（檢查、編輯器用） */
export const ANIMATION_CONDITION_OPS: readonly AnimationConditionOp[] = ['==', '!=', '<', '<=', '>', '>='];

/**
 * 轉換的條件（資料，可以存成檔案）：輸入 op 值。
 * - bool：{ input: 'grounded' } 等於 { input: 'grounded', op: '==', value: true }
 * - number：{ input: 'speed', op: '>', value: 0.1 }
 * - trigger：{ input: 'attack' }（這一幀觸發了才成立，轉換時用掉）
 */
export interface AnimationConditionDef {
  /** 輸入名稱 */
  input: string;
  /** 比較方式（預設 ==） */
  op?: AnimationConditionOp;
  /** 比較的值（預設：bool 是 true、number 是 0） */
  value?: boolean | number;
}

/** 混合樹裡的一個片段：在輸入的哪個位置是這個片段 */
export interface AnimationBlendClipDef {
  /** 片段名稱 */
  clip: string;
  /** 位置：一維混合是數字（例如速度 0、1.5、4），二維混合是 [x, y]（例如 [0, 1] 往前、[1, 0] 往右） */
  at: number | [number, number];
}

/**
 * 混合樹：依輸入的值同時播好幾個片段、調整權重（走路到跑步依速度、八方向移動）。
 * - 一維：只有 input；相鄰兩個片段線性內插，超出兩端用最近的片段
 * - 二維：有 inputY；用 gradient band（freeform cartesian）算權重，輸入剛好在片段的位置時只播那個片段
 * 混合中的片段共用播放進度，長度不同時調整速度對齊（腳步一致）。
 */
export interface AnimationBlendDef {
  /** 橫軸（一維時唯一的軸）的 number 輸入 */
  input: string;
  /** 縱軸的 number 輸入（有的話是二維混合） */
  inputY?: string;
  /** 片段與位置（至少一個） */
  clips: AnimationBlendClipDef[];
}

/** 動畫狀態：播放哪個動畫、怎麼播 */
export interface AnimationStateDef {
  /** 播放的片段名稱（用 blend 時不用） */
  clip?: string;
  /** 混合樹：依輸入混合好幾個片段（和 clip 擇一） */
  blend?: AnimationBlendDef;
  /** 預設 true */
  loop?: boolean;
  /** 播放速度（1 為原速） */
  speed?: number;
  /** 速度再乘上這個 number 輸入的值（例如跑步動畫的速度跟著移動速度）；每幀更新 */
  speedInput?: string;
  /** 進入此狀態的淡入秒數（轉換上沒有指定時使用） */
  fade?: number;
}

/** 狀態之間的轉換（什麼條件下從哪個狀態切到哪個狀態）；所有設定的條件都成立才轉換 */
export interface AnimationTransitionDef {
  /** 來源狀態；'*' 代表任何狀態 */
  from: string | '*';
  /** 轉換到的狀態 */
  to: string;
  /** 條件（資料）：全部成立才轉換 */
  conditions?: AnimationConditionDef[];
  /** 條件（程式）：根據參數判斷 */
  when?: (params: AnimationParams) => boolean;
  /** 觸發器：呼叫 fireAnimationTrigger(name) 的那一幀才成立（用一次就消失） */
  trigger?: string;
  /** 目前片段播完才成立（搭配 loop: false 的狀態） */
  onFinish?: boolean;
  /**
   * 離開時間：來源狀態的片段播到這個比例才能轉換（0.5 是播到一半；循環的片段可以大於 1，例如 2 是播兩次）。
   * 沒有其他條件時，播到這個比例就自動轉換。
   */
  exitTime?: number | null;
  /** 這次轉換的淡入淡出秒數 */
  fade?: number;
  /** 從任何狀態（'*'）轉換時，目標就是目前的狀態也重新進入（預設只有觸發器會） */
  allowSelf?: boolean;
}

/** 動畫狀態機的定義（全部是資料時可以存成 .animsm.json） */
export interface AnimationStateMachineDef {
  /** 一開始的狀態 */
  initial: string;
  /** 輸入：名稱 → 型別與預設值（沒有宣告時，條件直接讀 params） */
  inputs?: Record<string, AnimationInputDef>;
  /** 所有狀態：名稱 → 設定 */
  states: Record<string, AnimationStateDef>;
  /** 依順序檢查，第一個成立的生效 */
  transitions: AnimationTransitionDef[];
  /**
   * 疊在上面的圖層（例如上半身攻擊、下半身繼續跑）：每層有自己的狀態與轉換，輸入共用。
   * 依順序套用，後面的蓋過前面的。
   */
  layers?: AnimationLayerDef[];
}

/**
 * 狀態機的一個圖層：自己的狀態、轉換，加上權重、覆蓋或疊加、遮罩。
 * 圖層的狀態可以什麼都不播（沒有 clip 也沒有 blend）：這時下面的圖層照常（例如上半身平常不做事）。
 */
export interface AnimationLayerDef {
  /** 圖層名稱（顯示、AnimationStateMachineData.layers 的 name） */
  name: string;
  /** 覆蓋（預設）或疊加 */
  mode?: AnimationLayerMode;
  /** 權重（0～1，預設 1） */
  weight?: number;
  /** 權重再乘上這個 number 輸入的值（0～1；例如瞄準時才舉槍） */
  weightInput?: string;
  /** 遮罩：只影響這些骨骼（名稱）；省略是全部 */
  mask?: string[];
  /** 遮罩包含子骨骼（預設 true） */
  maskChildren?: boolean;
  /** 一開始的狀態 */
  initial: string;
  /** 這層的狀態 */
  states: Record<string, AnimationStateDef>;
  /** 這層的轉換（依順序檢查，第一個成立的生效） */
  transitions: AnimationTransitionDef[];
}

/** 圖層執行時的狀態（由系統填寫） */
export interface AnimationLayerState {
  /** 圖層名稱 */
  name: string;
  /** 目前狀態 */
  state: string | null;
  /** 上一個狀態 */
  previous: string | null;
  /** 進入目前狀態後，片段播放的時間（秒） */
  time: number;
  /** 這一幀的權重（含權重輸入） */
  weight: number;
}

/**
 * 動畫狀態機：依輸入、觸發器、播放進度自動切換 Animator 的片段。
 * 需要同一個實體上也有 Animator。
 * @example
 * world.add(e, AnimationStateMachine, { definition: {
 *   initial: 'idle',
 *   inputs: { speed: { type: 'number' }, attack: { type: 'trigger' } },
 *   states: { idle: { clip: 'Idle' }, run: { clip: 'Run' }, attack: { clip: 'Attack', loop: false } },
 *   transitions: [
 *     { from: 'idle', to: 'run', conditions: [{ input: 'speed', op: '>', value: 0.1 }] },
 *     { from: 'run', to: 'idle', conditions: [{ input: 'speed', op: '<=', value: 0.1 }] },
 *     { from: '*', to: 'attack', conditions: [{ input: 'attack' }] },
 *     { from: 'attack', to: 'idle', exitTime: 1 },
 *   ],
 * }});
 * const sm = world.get(e, AnimationStateMachine)!;
 * play.setInput(sm, 'speed', 3);
 * play.fireTrigger(sm, 'attack');
 */
export interface AnimationStateMachineData {
  /** 狀態機檔案（例如 'anims/soldier.animsm.json'，相對網站根目錄）：AnimationPlugin 自動載入成 definition；空字串表示不用檔案 */
  src: string;
  /** 狀態機的定義（src 有值時由載入系統填寫） */
  definition: AnimationStateMachineDef | null;
  /** 輸入（參數）的目前值（用 setAnimationInput 設定；直接改 params.speed 也可以） */
  params: AnimationParams;
  /** 本幀的觸發器（請用 fireAnimationTrigger） */
  triggers: Set<string>;
  /** 目前狀態（由系統填寫） */
  state: string | null;
  /** 上一個狀態（由系統填寫） */
  previous: string | null;
  /** 進入目前狀態後，片段播放的時間（秒，乘過播放速度；循環時不取餘數）（由系統填寫） */
  time: number;
  /** 圖層的目前狀態（定義有 layers 時，由系統填寫；layers[0] 是定義的 layers[0]） */
  layers: AnimationLayerState[];
}

/** 動畫狀態機元件：依輸入與觸發器自動切換模型動畫（搭配 Animator） */
export const AnimationStateMachine = defineComponent<AnimationStateMachineData>('AnimationStateMachine', () => ({
  src: '',
  definition: null,
  params: {},
  triggers: new Set(),
  state: null,
  previous: null,
  time: 0,
  layers: [],
}));

/**
 * 動畫狀態換了：world.events.on(AnimationStateChanged, ({ entity, from, to, transition, layer }) => …)
 * - from：原本的狀態（null 表示剛開始）
 * - transition：因為那一層的第幾個轉換（從 0 算；剛開始是 null）
 * - layer：哪一層（0 是基本的狀態，1 是 layers[0]…）
 */
export const AnimationStateChanged = defineEvent<{
  entity: Entity;
  from: string | null;
  to: string;
  transition: number | null;
  layer: number;
}>('AnimationStateChanged');

/**
 * 觸發觸發器（trigger 型別的輸入，或轉換的 trigger）：只在這一幀有效
 * @param sm 動畫狀態機元件的資料
 * @param name 觸發器名稱
 */
export function triggerAnimation(sm: AnimationStateMachineData, name: string): void {
  sm.triggers.add(name);
}

/**
 * 設定輸入的值（bool、number）；trigger 型別的輸入會改成觸發（value 是 true 時）
 * @param sm 動畫狀態機元件的資料
 * @param name 輸入名稱
 * @param value 新的值
 */
export function setAnimationInput(sm: AnimationStateMachineData, name: string, value: boolean | number): void {
  const input = sm.definition?.inputs?.[name];
  if (sm.definition?.inputs && !input) warnOnce(sm.definition, `動畫狀態機沒有輸入「${name}」`);
  if (input?.type === 'trigger') {
    if (value) sm.triggers.add(name);
    return;
  }
  sm.params[name] = input?.type === 'number' ? Number(value) : input?.type === 'bool' ? Boolean(value) : value;
}

/**
 * 讀取輸入的目前值（還沒設定時是宣告的預設值；trigger 是這一幀有沒有觸發）
 * @param sm 動畫狀態機元件的資料
 * @param name 輸入名稱
 */
export function getAnimationInput(sm: AnimationStateMachineData, name: string): boolean | number | undefined {
  const input = sm.definition?.inputs?.[name];
  if (input?.type === 'trigger') return sm.triggers.has(name);
  return sm.params[name] ?? (input ? inputDefault(input) : undefined);
}

function inputDefault(input: AnimationInputDef): boolean | number | undefined {
  if (input.type === 'bool') return Boolean(input.default ?? false);
  if (input.type === 'number') return Number(input.default ?? 0);
  return undefined;
}

const warned = new WeakMap<object, Set<string>>();
function warnOnce(key: object, message: string): void {
  let set = warned.get(key);
  if (!set) warned.set(key, (set = new Set()));
  if (set.has(message)) return;
  set.add(message);
  log.warn(message);
}

/**
 * 檢查狀態機的定義，回傳所有錯誤（空的表示沒問題）
 * @param def 狀態機的定義
 */
export function checkAnimationStateMachine(def: AnimationStateMachineDef): string[] {
  const errors: string[] = [];
  const inputs = def.inputs;
  for (const [name, input] of Object.entries(inputs ?? {})) {
    if (!ANIMATION_INPUT_TYPES.includes(input.type)) errors.push(`輸入「${name}」的型別「${input.type}」不對`);
    else if (input.type === 'bool' && input.default !== undefined && typeof input.default !== 'boolean')
      errors.push(`輸入「${name}」的預設值要是 true 或 false`);
    else if (input.type === 'number' && input.default !== undefined && typeof input.default !== 'number')
      errors.push(`輸入「${name}」的預設值要是數字`);
  }
  errors.push(...checkGraph('', def, inputs, false));
  const names = new Set<string>();
  for (const layer of def.layers ?? []) {
    const where = `圖層「${layer.name}」`;
    if (!layer.name) errors.push('圖層要有名稱');
    else if (names.has(layer.name)) errors.push(`有兩個圖層都叫「${layer.name}」`);
    names.add(layer.name);
    if (layer.mode !== undefined && layer.mode !== 'override' && layer.mode !== 'additive')
      errors.push(`${where}的 mode 要是 override 或 additive`);
    if (layer.weight !== undefined && !(layer.weight >= 0 && layer.weight <= 1))
      errors.push(`${where}的權重要在 0～1 之間`);
    if (layer.weightInput && inputs && inputs[layer.weightInput]?.type !== 'number')
      errors.push(`${where}的權重輸入「${layer.weightInput}」不是 number 輸入`);
    errors.push(...checkGraph(where, layer, inputs, true));
  }
  return errors;
}

/** 一層的狀態圖（基本的狀態，或一個圖層） */
interface StateGraph {
  initial: string;
  states: Record<string, AnimationStateDef>;
  transitions: AnimationTransitionDef[];
}

/**
 * 檢查一層的狀態與轉換
 * @param where 錯誤訊息的開頭（圖層名稱；基本的狀態是空字串）
 * @param allowEmpty 狀態可以不播（圖層）
 */
function checkGraph(
  where: string,
  graph: StateGraph,
  inputs: Record<string, AnimationInputDef> | undefined,
  allowEmpty: boolean,
): string[] {
  const errors: string[] = [];
  const pre = where ? `${where}的` : '';
  if (!graph.states[graph.initial]) errors.push(`${pre || '狀態機的'}初始狀態「${graph.initial}」不存在`);
  for (const [name, state] of Object.entries(graph.states)) {
    if (state.speedInput && inputs && inputs[state.speedInput]?.type !== 'number')
      errors.push(`${pre}狀態「${name}」的速度輸入「${state.speedInput}」不是 number 輸入`);
    if (state.blend && state.clip) errors.push(`${pre}狀態「${name}」的 clip 和 blend 只能有一個`);
    else if (!state.blend && !state.clip && !allowEmpty) errors.push(`${pre}狀態「${name}」沒有片段`);
    if (state.blend) errors.push(...checkBlend(`${pre}狀態「${name}」的混合`, state.blend, inputs));
  }
  graph.transitions.forEach((t, i) => {
    const at = `${pre}第 ${i + 1} 個轉換（${t.from} → ${t.to}）`;
    if (t.from !== '*' && !graph.states[t.from]) errors.push(`轉換的來源狀態「${t.from}」不存在（${at}）`);
    if (!graph.states[t.to]) errors.push(`轉換的目標狀態「${t.to}」不存在（${at}）`);
    if (t.exitTime !== undefined && t.exitTime !== null && !(t.exitTime >= 0))
      errors.push(`${at}的離開時間要是 0 以上的數字`);
    for (const c of t.conditions ?? []) {
      const input = inputs?.[c.input];
      if (inputs && !input) errors.push(`${at}的條件用了不存在的輸入「${c.input}」`);
      if (c.op !== undefined && !ANIMATION_CONDITION_OPS.includes(c.op))
        errors.push(`${at}的條件「${c.input}」的比較方式「${c.op}」不對`);
      if (input?.type === 'bool' && c.value !== undefined && typeof c.value !== 'boolean')
        errors.push(`${at}的條件「${c.input}」要和 true 或 false 比較`);
      if (input?.type === 'number' && c.value !== undefined && typeof c.value !== 'number')
        errors.push(`${at}的條件「${c.input}」要和數字比較`);
    }
  });
  return errors;
}

function checkBlend(
  where: string,
  blend: AnimationBlendDef,
  inputs: Record<string, AnimationInputDef> | undefined,
): string[] {
  const errors: string[] = [];
  const twoD = blend.inputY !== undefined;
  for (const axis of twoD ? [blend.input, blend.inputY!] : [blend.input]) {
    if (!axis) errors.push(`${where}沒有選輸入`);
    else if (inputs && inputs[axis]?.type !== 'number') errors.push(`${where}的輸入「${axis}」不是 number 輸入`);
  }
  if (!blend.clips.length) errors.push(`${where}至少要有一個片段`);
  const seen = new Set<string>();
  for (const c of blend.clips) {
    if (!c.clip) errors.push(`${where}有片段沒有名稱`);
    const ok = twoD
      ? Array.isArray(c.at) && c.at.length === 2 && c.at.every(Number.isFinite)
      : typeof c.at === 'number' && Number.isFinite(c.at);
    if (!ok) {
      errors.push(`${where}的「${c.clip}」位置要是${twoD ? ' [x, y]' : '數字'}`);
      continue;
    }
    const key = String(c.at);
    if (seen.has(key)) errors.push(`${where}有兩個片段在同一個位置（${twoD ? `[${key}]` : key}）`);
    seen.add(key);
  }
  return errors;
}

/**
 * 混合樹的權重：片段名稱 → 權重（加起來是 1）。編輯器也用它畫目前的權重。
 * @param blend 混合樹
 * @param x 橫軸輸入的值
 * @param y 縱軸輸入的值（一維時不用）
 */
export function blendWeights(blend: AnimationBlendDef, x: number, y = 0): Record<string, number> {
  const out: Record<string, number> = {};
  const clips = blend.clips;
  for (const c of clips) out[c.clip] = 0;
  if (!clips.length) return out;
  if (blend.inputY === undefined) {
    const pts = clips
      .filter((c) => typeof c.at === 'number')
      .map((c) => ({ clip: c.clip, at: c.at as number }))
      .sort((a, b) => a.at - b.at);
    if (!pts.length) return out;
    if (x <= pts[0].at) out[pts[0].clip] = 1;
    else if (x >= pts[pts.length - 1].at) out[pts[pts.length - 1].clip] = 1;
    else {
      const i = pts.findIndex((p) => p.at > x);
      const a = pts[i - 1];
      const b = pts[i];
      const f = (x - a.at) / (b.at - a.at);
      out[a.clip] += 1 - f;
      out[b.clip] += f;
    }
    return out;
  }
  // 二維：gradient band（每個片段的影響 = 和其他每個片段比較時，輸入離它多近的最小值）
  const pts = clips.filter((c) => Array.isArray(c.at)).map((c) => ({ clip: c.clip, p: c.at as [number, number] }));
  if (pts.length === 1) {
    out[pts[0].clip] = 1;
    return out;
  }
  const ws = pts.map((pi, i) => {
    let w = Number.POSITIVE_INFINITY;
    const ix = x - pi.p[0];
    const iy = y - pi.p[1];
    for (let j = 0; j < pts.length; j++) {
      if (j === i) continue;
      const dx = pts[j].p[0] - pi.p[0];
      const dy = pts[j].p[1] - pi.p[1];
      const len2 = dx * dx + dy * dy;
      if (len2 === 0) continue;
      w = Math.min(w, 1 - (ix * dx + iy * dy) / len2);
    }
    return Math.max(0, Number.isFinite(w) ? w : 0);
  });
  const sum = ws.reduce((a, b) => a + b, 0);
  if (sum <= 0) {
    // 不會發生（gradient band 至少有一個正的）；保險起見用最近的片段
    let best = 0;
    let bd = Number.POSITIVE_INFINITY;
    pts.forEach((pt, i) => {
      const d = (x - pt.p[0]) ** 2 + (y - pt.p[1]) ** 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    });
    out[pts[best].clip] = 1;
    return out;
  }
  pts.forEach((pt, i) => {
    out[pt.clip] += ws[i] / sum;
  });
  return out;
}

/** number 輸入的目前值（沒有設定時用預設值） */
function numberParam(sm: AnimationStateMachineData, def: AnimationStateMachineDef, name: string): number {
  const input = def.inputs?.[name];
  return Number(sm.params[name] ?? (input ? inputDefault(input) : 0) ?? 0) || 0;
}

/** 狀態目前的混合權重（不是混合時 undefined） */
function stateBlend(
  sm: AnimationStateMachineData,
  def: AnimationStateMachineDef,
  state: AnimationStateDef,
): Record<string, number> | undefined {
  const b = state.blend;
  if (!b) return undefined;
  return blendWeights(b, numberParam(sm, def, b.input), b.inputY !== undefined ? numberParam(sm, def, b.inputY) : 0);
}

/** 狀態在 Animator 上的名稱（Animator.play、current）：混合時是狀態名稱，否則是片段名稱 */
function motionName(name: string, state: AnimationStateDef): string | null {
  return state.blend ? name : state.clip || null;
}

/** 狀態用到的所有片段 */
function stateClips(state: AnimationStateDef): string[] {
  return state.blend ? state.blend.clips.map((c) => c.clip) : state.clip ? [state.clip] : [];
}

const validated = new WeakSet<AnimationStateMachineDef>();
function validate(def: AnimationStateMachineDef): void {
  if (validated.has(def)) return;
  const errors = checkAnimationStateMachine(def);
  if (errors.length) throw new Error(errors.join('；'));
  validated.add(def);
}

/** 條件是不是在看觸發器 */
function isTriggerInput(def: AnimationStateMachineDef, sm: AnimationStateMachineData, name: string): boolean {
  const input = def.inputs?.[name];
  return input ? input.type === 'trigger' : sm.params[name] === undefined && sm.triggers.has(name);
}

function testCondition(
  def: AnimationStateMachineDef,
  sm: AnimationStateMachineData,
  c: AnimationConditionDef,
): boolean {
  if (isTriggerInput(def, sm, c.input)) return sm.triggers.has(c.input);
  const input = def.inputs?.[c.input];
  const v = sm.params[c.input] ?? (input ? inputDefault(input) : undefined);
  if (v === undefined) return false;
  const target = c.value ?? (typeof v === 'boolean' ? true : 0);
  const a = Number(v);
  const b = Number(target);
  switch (c.op ?? '==') {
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

/** 目前狀態的片段播到的比例（離開時間用；循環時會超過 1） */
function progress(
  rt: { time: number },
  target: Pick<AnimatorData, 'current' | 'duration'>,
  name: string,
  state: AnimationStateDef,
): number {
  if (target.current !== motionName(name, state) || !(target.duration > 0)) return 0;
  return rt.time / target.duration;
}

/** 狀態的播放速度（含速度輸入） */
function stateSpeed(sm: AnimationStateMachineData, def: AnimationStateMachineDef, state: AnimationStateDef): number {
  const base = state.speed ?? 1;
  if (!state.speedInput) return base;
  const input = def.inputs?.[state.speedInput];
  const v = sm.params[state.speedInput] ?? (input ? inputDefault(input) : 1) ?? 1;
  return base * Number(v);
}

/** 上一幀用的定義（定義換了、目前的狀態還在時，套用這個狀態的新設定） */
const lastDef = new WeakMap<AnimationStateMachineData, AnimationStateMachineDef>();

/** 檢查過片段名稱的組合（定義 → 片段清單） */
const clipsChecked = new WeakMap<AnimationStateMachineDef, WeakSet<readonly unknown[]>>();
/** 狀態用到的片段不在模型裡時警告一次（列出全部，不用等播到那個狀態） */
function checkClips(
  def: AnimationStateMachineDef,
  sm: AnimationStateMachineData,
  clips: readonly { name: string }[] | undefined,
): void {
  if (!clips?.length) return; // 模型還沒載入
  let seen = clipsChecked.get(def);
  if (!seen) clipsChecked.set(def, (seen = new WeakSet()));
  if (seen.has(clips)) return;
  seen.add(clips);
  const names = new Set(clips.map((c) => c.name));
  const all = [def, ...(def.layers ?? [])].flatMap((g) => Object.values(g.states).flatMap(stateClips));
  const missing = [...new Set(all)].filter((c) => !names.has(c));
  if (missing.length)
    log.warn(
      `動畫狀態機${sm.src ? ` ${sm.src}` : ''}：模型裡沒有片段 ${missing.map((c) => `「${c}」`).join('、')}，可用的有：${[...names].join('、')}`,
    );
}

/** 圖層這一幀的權重（含權重輸入，0～1） */
function layerWeight(sm: AnimationStateMachineData, def: AnimationStateMachineDef, layer: AnimationLayerDef): number {
  let w = layer.weight ?? 1;
  if (layer.weightInput) w *= numberParam(sm, def, layer.weightInput);
  return Math.min(1, Math.max(0, w));
}

/** 一層執行時的狀態（基本的狀態用狀態機元件本身） */
type LayerRuntime = Pick<AnimationLayerState, 'state' | 'previous' | 'time'>;
/** 一層播放的目標（Animator 本身或它的圖層） */
type LayerTarget = AnimatorData | AnimatorLayerData;

/**
 * 跑一層：剛開始進入一開始的狀態，之後依轉換換狀態
 * @param graph 這一層的狀態與轉換
 * @param prev 上一幀用的這一層（定義換了時套用目前狀態的新設定）
 * @param layer 第幾層（0 是基本的狀態）
 */
function runLayer(
  world: World,
  entity: Entity,
  sm: AnimationStateMachineData,
  def: AnimationStateMachineDef,
  graph: StateGraph,
  rt: LayerRuntime,
  target: LayerTarget,
  prev: StateGraph | undefined,
  paused: boolean,
  delta: number,
  layer: number,
): void {
  if (prev && prev !== graph && rt.state && graph.states[rt.state] && prev.states[rt.state]) {
    // 定義換了（例如開發時存檔重新載入）、目前的狀態還在：片段、循環、速度改了就馬上套用（不重新進入、不發事件）
    const before = prev.states[rt.state];
    const now = graph.states[rt.state];
    if (JSON.stringify(before) !== JSON.stringify(now))
      playAnimation(target, motionName(rt.state, now), {
        loop: now.loop ?? true,
        speed: stateSpeed(sm, def, now),
        fade: now.fade,
        blend: stateBlend(sm, def, now),
      });
  }
  /** 片段時間照實際播放速度累加（和 Animator 這一幀前進的一樣多） */
  const advance = () => {
    if (!paused) rt.time += delta * target.speed;
  };
  let entered = false;
  const enter = (name: string, fade: number | undefined, transition: number | null) => {
    entered = true;
    const state = graph.states[name];
    const from = rt.state;
    rt.previous = from;
    rt.state = name;
    rt.time = 0;
    playAnimation(target, motionName(name, state), {
      loop: state.loop ?? true,
      speed: stateSpeed(sm, def, state),
      fade: fade ?? state.fade ?? target.fade,
      restart: true, // 進入狀態一律從頭播放（例如連續攻擊）
      blend: stateBlend(sm, def, state),
    });
    world.events.emit(AnimationStateChanged, { entity, from, to: name, transition, layer });
  };
  // 剛開始：進入一開始的狀態，同一幀接著檢查轉換（之前送出的觸發器、已經成立的條件不用等一幀）
  const starting = rt.state === null || !graph.states[rt.state];
  if (starting) enter(graph.initial, 0, null);
  if (rt.state !== null && graph.states[rt.state]) {
    const current = graph.states[rt.state];
    // 速度輸入每幀更新；先算這一幀播到哪裡，再判斷離開時間
    if (current.speedInput) target.speed = stateSpeed(sm, def, current);
    // 混合的權重每幀依輸入更新
    if (current.blend) target.blend = stateBlend(sm, def, current)!;
    if (!starting) advance();
    for (const [index, t] of graph.transitions.entries()) {
      if (t.from !== '*' && t.from !== rt.state) continue;
      const triggers = t.conditions?.filter((c) => isTriggerInput(def, sm, c.input)).map((c) => c.input) ?? [];
      if (t.trigger) triggers.push(t.trigger);
      // 避免「任何狀態」一直重新進入自己（觸發器、allowSelf 例外）
      if (t.from === '*' && t.to === rt.state && !triggers.length && !t.allowSelf) continue;
      if (t.trigger && !sm.triggers.has(t.trigger)) continue;
      // 剛進入的狀態，Animator 還沒更新 → 不能用上一個片段的 finished 判斷
      if (t.onFinish && !(target.finished && target.current === motionName(rt.state, current))) continue;
      if (t.exitTime !== undefined && t.exitTime !== null && progress(rt, target, rt.state, current) < t.exitTime)
        continue;
      if (t.conditions && !t.conditions.every((c) => testCondition(def, sm, c))) continue;
      if (t.when && !t.when(sm.params)) continue;
      for (const name of triggers) sm.triggers.delete(name);
      enter(t.to, t.fade, index);
      break;
    }
  }
  // 這一幀剛進入的狀態：Animator 這一幀從頭播放、也會前進
  if (entered) advance();
}

/**
 * 每幀評估所有狀態機（在 Animator 更新之前）：先跑基本的狀態，再依順序跑圖層
 * @param world ECS 世界
 * @param delta 經過的時間（秒；離開時間用。立刻更新時可以不給）
 */
export function updateStateMachines(world: World, delta = 0): void {
  world.query([AnimationStateMachine, Animator]).each((entity, sm, animator) => {
    const def = sm.definition;
    if (!def) return;
    validate(def);
    checkClips(def, sm, animator.clips ?? world.get(entity, Model)?.animations);
    const prevDef = lastDef.get(sm);
    lastDef.set(sm, def);
    if (sm.state === null || !def.states[sm.state]) {
      // 剛開始：沒設定過的輸入用預設值
      for (const [name, input] of Object.entries(def.inputs ?? {})) {
        const v = inputDefault(input);
        if (v !== undefined && sm.params[name] === undefined) sm.params[name] = v;
      }
    }
    runLayer(world, entity, sm, def, def, sm, animator, prevDef, animator.paused, delta, 0);

    // 圖層：Animator 的圖層由狀態機管理（數量、遮罩、模式、權重）
    const layers = def.layers ?? [];
    if (layers.length || prevDef?.layers?.length) {
      while (animator.layers.length < layers.length) animator.layers.push(animatorLayer());
      animator.layers.length = layers.length;
      // 圖層換了名稱或順序：從頭開始
      sm.layers = layers.map((l, i) =>
        sm.layers[i]?.name === l.name
          ? sm.layers[i]
          : { name: l.name, state: null, previous: null, time: 0, weight: 0 },
      );
      layers.forEach((l, i) => {
        const target = animator.layers[i];
        const rt = sm.layers[i];
        target.mode = l.mode ?? 'override';
        target.mask = l.mask?.length ? l.mask : null;
        target.maskChildren = l.maskChildren ?? true;
        target.weight = rt.weight = layerWeight(sm, def, l);
        const prev = prevDef?.layers?.find((p) => p.name === l.name);
        runLayer(world, entity, sm, def, l, rt, target, prev, animator.paused, delta, i + 1);
      });
    }
    // 沒被用掉的觸發器只保留一幀
    sm.triggers.clear();
  });
}
