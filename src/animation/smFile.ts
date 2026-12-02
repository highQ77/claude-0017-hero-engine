/**
 * 動畫狀態機檔案（public/anims/<名稱>.animsm.json，動畫編輯器 /anim-editor.html 存的檔案）。
 *
 * 檔案格式（內容就是 AnimationStateMachineDef，加上 format、version 與編輯器用的 editor）：
 *   {
 *     "format": "hero-animsm",
 *     "version": 1,
 *     "initial": "idle",
 *     "inputs": { "speed": { "type": "number", "default": 0 }, "jump": { "type": "trigger" } },
 *     "states": {
 *       "idle": { "clip": "Idle" },
 *       "run": { "clip": "Run", "speed": 0.3, "speedInput": "speed" },
 *       "move": { "blend": { "input": "speed", "clips": [{ "clip": "Walk", "at": 1 }, { "clip": "Run", "at": 4 }] } }
 *     },
 *     "transitions": [
 *       { "from": "idle", "to": "run", "conditions": [{ "input": "speed", "op": ">", "value": 0.1 }], "fade": 0.2 },
 *       { "from": "run", "to": "idle", "conditions": [{ "input": "speed", "op": "<=", "value": 0.1 }] }
 *     ],
 *     "editor": { "model": "models/Soldier.glb", "positions": { "idle": [0, 0], "run": [240, 0] } }
 *   }
 * - 欄位的意思見 StateMachine.ts（AnimationStateDef、AnimationTransitionDef、AnimationConditionDef）
 * - 檔案裡不能有程式（when 函式）；需要時在程式裡另外加
 * - editor 只給動畫編輯器用（預覽的模型、節點位置），遊戲不讀
 *
 * 遊戲裡：
 *   world.add(e, AnimationStateMachine, { src: 'anims/soldier.animsm.json' })   （AnimationPlugin 自動載入）
 * 或場景檔：<AnimationStateMachine src="anims/soldier.animsm.json" />
 * 或自己載入：const def = await loadAnimationStateMachine('anims/soldier.animsm.json');
 */
import { compactJson } from './jsonFormat';
import {
  ANIMATION_CONDITION_OPS,
  ANIMATION_INPUT_TYPES,
  type AnimationConditionDef,
  type AnimationInputDef,
  type AnimationLayerDef,
  type AnimationBlendDef,
  type AnimationStateDef,
  type AnimationStateMachineDef,
  type AnimationTransitionDef,
  checkAnimationStateMachine,
} from './StateMachine';

/** 檔案的 format 欄位 */
export const ANIMSM_FILE_FORMAT = 'hero-animsm';
/** 目前的檔案版本 */
export const ANIMSM_FILE_VERSION = 1;

/** 動畫編輯器用的資料（遊戲不讀） */
export interface AnimSMEditorData {
  /** 預覽用的模型（相對網站根目錄，例如 models/Soldier.glb） */
  model?: string;
  /** 狀態節點在圖上的位置：狀態名稱 → [x, y]（'*' 是「任何狀態」節點） */
  positions?: Record<string, [number, number]>;
  /** 圖層的節點位置：圖層名稱 → 狀態名稱 → [x, y] */
  layers?: Record<string, Record<string, [number, number]>>;
}

/** 動畫狀態機檔案（也是可以直接用的 AnimationStateMachineDef） */
export interface AnimSMFile extends AnimationStateMachineDef {
  /** 固定是 'hero-animsm'（用來認出這是動畫狀態機檔案） */
  format: typeof ANIMSM_FILE_FORMAT;
  /** 檔案版本（目前是 1；比引擎支援的新時讀取會失敗） */
  version: number;
  /** 輸入（依序） */
  inputs: Record<string, AnimationInputDef>;
  /** 動畫編輯器用的資料 */
  editor?: AnimSMEditorData;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** 狀態、輸入的名稱：不能是空的、前後不能有空白、不能是 *（任何狀態） */
export function checkAnimSMName(name: string): string | null {
  if (!name) return '名稱不能是空的';
  if (name !== name.trim()) return '名稱前後不能有空白';
  if (name === '*') return '名稱不能是 *（* 代表任何狀態）';
  if (name.length > 64) return '名稱最多 64 個字';
  return null;
}

function parseInput(name: string, raw: unknown): AnimationInputDef {
  const where = `輸入「${name}」`;
  if (!isObject(raw)) throw new Error(`${where}要是 { type, default }`);
  const type = raw.type as AnimationInputDef['type'];
  if (!ANIMATION_INPUT_TYPES.includes(type))
    throw new Error(`${where}的 type 要是 ${ANIMATION_INPUT_TYPES.join('、')}`);
  const out: AnimationInputDef = { type };
  if (raw.default !== undefined && raw.default !== null && type !== 'trigger') {
    if (type === 'bool' && typeof raw.default !== 'boolean') throw new Error(`${where}的 default 要是 true 或 false`);
    if (type === 'number' && !isNum(raw.default)) throw new Error(`${where}的 default 要是數字`);
    out.default = raw.default as boolean | number;
  }
  return out;
}

function parseState(name: string, raw: unknown): AnimationStateDef {
  const where = `狀態「${name}」`;
  if (!isObject(raw)) throw new Error(`${where}要是物件（{ clip, … }）`);
  const out: AnimationStateDef = {};
  if (raw.blend !== undefined) out.blend = parseBlend(`${where}的 blend`, raw.blend);
  else if (raw.clip !== undefined && typeof raw.clip !== 'string')
    throw new Error(`${where}的 clip（片段名稱）要是文字`);
  if (typeof raw.clip === 'string' && (raw.clip || !out.blend)) out.clip = raw.clip;
  if (raw.loop !== undefined) {
    if (typeof raw.loop !== 'boolean') throw new Error(`${where}的 loop 要是 true 或 false`);
    out.loop = raw.loop;
  }
  for (const k of ['speed', 'fade'] as const) {
    if (raw[k] === undefined) continue;
    if (!isNum(raw[k]) || (k === 'fade' && (raw[k] as number) < 0))
      throw new Error(`${where}的 ${k} 要是${k === 'fade' ? ' 0 以上的' : ''}數字`);
    out[k] = raw[k] as number;
  }
  if (raw.speedInput !== undefined && raw.speedInput !== '') {
    if (typeof raw.speedInput !== 'string') throw new Error(`${where}的 speedInput 要是輸入名稱`);
    out.speedInput = raw.speedInput;
  }
  return out;
}

function parseBlend(where: string, raw: unknown): AnimationBlendDef {
  if (!isObject(raw)) throw new Error(`${where}要是物件（{ input, clips }）`);
  if (typeof raw.input !== 'string') throw new Error(`${where}的 input 要是輸入名稱`);
  const out: AnimationBlendDef = { input: raw.input, clips: [] };
  if (raw.inputY !== undefined && raw.inputY !== null) {
    if (typeof raw.inputY !== 'string') throw new Error(`${where}的 inputY 要是輸入名稱`);
    out.inputY = raw.inputY;
  }
  if (!Array.isArray(raw.clips)) throw new Error(`${where}的 clips 要是陣列`);
  raw.clips.forEach((c, i) => {
    const at = `${where}的第 ${i + 1} 個片段`;
    if (!isObject(c) || typeof c.clip !== 'string') throw new Error(`${at}要是 { clip, at }`);
    const pos = c.at;
    const ok = isNum(pos) || (Array.isArray(pos) && pos.length === 2 && pos.every(isNum));
    if (!ok) throw new Error(`${at}的 at 要是數字或 [x, y]`);
    out.clips.push({ clip: c.clip, at: isNum(pos) ? pos : ([pos[0], pos[1]] as [number, number]) });
  });
  return out;
}

function parseCondition(where: string, raw: unknown): AnimationConditionDef {
  if (!isObject(raw) || typeof raw.input !== 'string') throw new Error(`${where}要是 { input, op, value }`);
  const out: AnimationConditionDef = { input: raw.input };
  if (raw.op !== undefined) {
    if (!ANIMATION_CONDITION_OPS.includes(raw.op as never))
      throw new Error(`${where}的 op 要是 ${ANIMATION_CONDITION_OPS.join(' ')} 其中之一`);
    out.op = raw.op as AnimationConditionDef['op'];
  }
  if (raw.value !== undefined && raw.value !== null) {
    if (typeof raw.value !== 'boolean' && !isNum(raw.value)) throw new Error(`${where}的 value 要是數字或 true／false`);
    out.value = raw.value;
  }
  return out;
}

function parseTransition(i: number, raw: unknown): AnimationTransitionDef {
  const where = `第 ${i + 1} 個轉換`;
  if (!isObject(raw)) throw new Error(`${where}要是物件（{ from, to, … }）`);
  if (typeof raw.from !== 'string' || typeof raw.to !== 'string') throw new Error(`${where}的 from、to 要是狀態名稱`);
  if (raw.when !== undefined) throw new Error(`${where}：檔案裡不能有 when（程式）；請用 conditions`);
  const out: AnimationTransitionDef = { from: raw.from, to: raw.to };
  if (raw.conditions !== undefined) {
    if (!Array.isArray(raw.conditions)) throw new Error(`${where}的 conditions 要是陣列`);
    if (raw.conditions.length)
      out.conditions = raw.conditions.map((c, j) => parseCondition(`${where}的第 ${j + 1} 個條件`, c));
  }
  if (raw.trigger !== undefined && raw.trigger !== '') {
    if (typeof raw.trigger !== 'string') throw new Error(`${where}的 trigger 要是觸發器名稱`);
    out.trigger = raw.trigger;
  }
  for (const k of ['onFinish', 'allowSelf'] as const) {
    if (raw[k] === undefined) continue;
    if (typeof raw[k] !== 'boolean') throw new Error(`${where}的 ${k} 要是 true 或 false`);
    if (raw[k]) out[k] = true;
  }
  if (raw.exitTime !== undefined && raw.exitTime !== null) {
    if (!isNum(raw.exitTime) || raw.exitTime < 0) throw new Error(`${where}的 exitTime 要是 0 以上的數字或 null`);
    out.exitTime = raw.exitTime;
  }
  if (raw.fade !== undefined) {
    if (!isNum(raw.fade) || raw.fade < 0) throw new Error(`${where}的 fade 要是 0 以上的數字`);
    out.fade = raw.fade;
  }
  return out;
}

/** 節點位置（只留還在的狀態） */
function parsePositions(raw: unknown, states: Record<string, unknown>): Record<string, [number, number]> | undefined {
  if (!isObject(raw)) return undefined;
  const positions: Record<string, [number, number]> = {};
  for (const [k, p] of Object.entries(raw))
    if ((k in states || k === '*') && Array.isArray(p) && p.length === 2 && p.every(isNum)) positions[k] = [p[0], p[1]];
  return Object.keys(positions).length ? positions : undefined;
}

function parseEditor(
  raw: unknown,
  states: Record<string, unknown>,
  layers: readonly AnimationLayerDef[],
): AnimSMEditorData | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) throw new Error('editor 要是物件');
  const out: AnimSMEditorData = {};
  if (typeof raw.model === 'string' && raw.model) out.model = raw.model;
  const positions = parsePositions(raw.positions, states);
  if (positions) out.positions = positions;
  if (isObject(raw.layers)) {
    const byLayer: Record<string, Record<string, [number, number]>> = {};
    for (const layer of layers) {
      const p = parsePositions(raw.layers[layer.name], layer.states);
      if (p) byLayer[layer.name] = p;
    }
    if (Object.keys(byLayer).length) out.layers = byLayer;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 狀態（名稱 → 設定） */
function parseStates(where: string, raw: unknown): Record<string, AnimationStateDef> {
  if (!isObject(raw)) throw new Error(`${where}states 要是物件（狀態名稱 → { clip, … }）`);
  const states: Record<string, AnimationStateDef> = {};
  for (const [name, def] of Object.entries(raw)) {
    const bad = checkAnimSMName(name);
    if (bad) throw new Error(`${where}狀態「${name}」：${bad}`);
    try {
      states[name] = parseState(name, def);
    } catch (error) {
      throw new Error(`${where}${(error as Error).message}`);
    }
  }
  return states;
}

function parseTransitions(where: string, raw: unknown): AnimationTransitionDef[] {
  const list = raw ?? [];
  if (!Array.isArray(list)) throw new Error(`${where}transitions 要是陣列`);
  return list.map((t, i) => {
    try {
      return parseTransition(i, t);
    } catch (error) {
      throw new Error(`${where}${(error as Error).message}`);
    }
  });
}

function parseLayer(i: number, raw: unknown): AnimationLayerDef {
  if (!isObject(raw)) throw new Error(`第 ${i + 1} 個圖層要是物件（{ name, initial, states, transitions }）`);
  if (typeof raw.name !== 'string' || !raw.name.trim()) throw new Error(`第 ${i + 1} 個圖層要有名稱（name）`);
  const where = `圖層「${raw.name}」的`;
  if (typeof raw.initial !== 'string') throw new Error(`${where}initial（一開始的狀態）要是狀態名稱`);
  const out: AnimationLayerDef = {
    name: raw.name,
    initial: raw.initial,
    states: parseStates(where, raw.states),
    transitions: parseTransitions(where, raw.transitions),
  };
  if (raw.mode !== undefined) {
    if (raw.mode !== 'override' && raw.mode !== 'additive') throw new Error(`${where}mode 要是 override 或 additive`);
    out.mode = raw.mode;
  }
  if (raw.weight !== undefined) {
    if (!isNum(raw.weight)) throw new Error(`${where}weight 要是 0～1 的數字`);
    out.weight = raw.weight;
  }
  if (raw.weightInput !== undefined && raw.weightInput !== '') {
    if (typeof raw.weightInput !== 'string') throw new Error(`${where}weightInput 要是輸入名稱`);
    out.weightInput = raw.weightInput;
  }
  if (raw.mask !== undefined) {
    if (!Array.isArray(raw.mask) || !raw.mask.every((b) => typeof b === 'string'))
      throw new Error(`${where}mask 要是骨骼名稱的陣列`);
    if (raw.mask.length) out.mask = [...raw.mask];
  }
  if (raw.maskChildren !== undefined) {
    if (typeof raw.maskChildren !== 'boolean') throw new Error(`${where}maskChildren 要是 true 或 false`);
    out.maskChildren = raw.maskChildren;
  }
  return out;
}

/** parseAnimSMFile 的設定 */
export interface ParseAnimSMOptions {
  /**
   * 也檢查內容（找不到的狀態、沒宣告的輸入…），有錯誤就拋出例外（預設 true）。
   * false 時只檢查格式：編輯器存還沒做完的檔案用，遊戲載入時才檢查內容。
   */
  check?: boolean;
}

/**
 * 檢查並讀取動畫狀態機檔案
 * @param input 檔案文字，或已經解析的物件
 * @param options 要不要檢查內容
 */
export function parseAnimSMFile(input: unknown, options: ParseAnimSMOptions = {}): AnimSMFile {
  const data = typeof input === 'string' ? (JSON.parse(input) as unknown) : input;
  if (!isObject(data)) throw new Error('動畫狀態機檔案要是物件');
  if (data.format !== ANIMSM_FILE_FORMAT) throw new Error(`不是動畫狀態機檔案（format 要是 "${ANIMSM_FILE_FORMAT}"）`);
  const version = data.version ?? ANIMSM_FILE_VERSION;
  if (typeof version !== 'number' || version > ANIMSM_FILE_VERSION)
    throw new Error(`動畫狀態機檔案的版本 ${String(version)} 比引擎支援的新（${ANIMSM_FILE_VERSION}），請更新引擎`);
  if (typeof data.initial !== 'string') throw new Error('initial（一開始的狀態）要是狀態名稱');

  const rawInputs = data.inputs ?? {};
  if (!isObject(rawInputs)) throw new Error('inputs 要是物件（輸入名稱 → { type, default }）');
  const inputs: Record<string, AnimationInputDef> = {};
  for (const [name, raw] of Object.entries(rawInputs)) {
    const bad = checkAnimSMName(name);
    if (bad) throw new Error(`輸入「${name}」：${bad}`);
    inputs[name] = parseInput(name, raw);
  }

  const states = parseStates('', data.states);
  const transitions = parseTransitions('', data.transitions);
  let layers: AnimationLayerDef[] | undefined;
  if (data.layers !== undefined) {
    if (!Array.isArray(data.layers)) throw new Error('layers 要是陣列');
    layers = data.layers.map((l, i) => parseLayer(i, l));
  }

  const file: AnimSMFile = {
    format: ANIMSM_FILE_FORMAT,
    version: ANIMSM_FILE_VERSION,
    initial: data.initial,
    inputs,
    states,
    transitions,
  };
  if (layers?.length) file.layers = layers;
  const editor = parseEditor(data.editor, states, layers ?? []);
  if (editor) file.editor = editor;
  if (options.check !== false) {
    const errors = checkAnimationStateMachine(file);
    if (errors.length) throw new Error(errors.join('；'));
  }
  return file;
}

/**
 * 動畫狀態機檔案 → 文字（兩格縮排，短的物件、陣列寫成一行；結尾換行；存檔用）
 * @param file 動畫狀態機檔案
 */
export function stringifyAnimSMFile(file: AnimSMFile): string {
  return `${compactJson(JSON.parse(JSON.stringify(file)), '')}\n`;
}

/** 網址的寫法統一（'./anims/a.animsm.json' 和 'anims/a.animsm.json' 是同一個） */
export const normalizeAnimSMUrl = (u: string) => u.trim().replace(/^\.?\//, '');

/**
 * 載入動畫狀態機檔案（相對網址從網站根目錄算，例如 'anims/soldier.animsm.json'）
 * @param url 檔案的網址
 */
export async function loadAnimationStateMachine(url: string): Promise<AnimSMFile> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`載入動畫狀態機 ${url} 失敗（HTTP ${res.status}）`);
  try {
    return parseAnimSMFile(await res.text());
  } catch (error) {
    throw new Error(`動畫狀態機 ${url}：${(error as Error).message}`);
  }
}
