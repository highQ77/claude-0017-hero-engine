/**
 * 動畫編輯器的資料處理（不碰畫面）：新檔案、檢查問題、條件與轉換的摘要文字、改名與刪除時更新所有引用。
 * 檔案格式見 src/animation/smFile.ts；規則和引擎的 checkAnimationStateMachine 一致（另外加上提醒）。
 */
import {
  ANIMATION_CONDITION_OPS,
  type AnimationBlendDef,
  type AnimationConditionDef,
  type AnimationInputDef,
  type AnimationStateDef,
  type AnimationTransitionDef,
} from '../../animation/StateMachine';
import { ANIMSM_FILE_FORMAT, ANIMSM_FILE_VERSION, type AnimSMFile, checkAnimSMName } from '../../animation/smFile';

/** 任何狀態（轉換的 from） */
export const ANY = '*';

/** 節點的大小（畫布與自動排列共用） */
export const NODE_W = 168;
export const NODE_H = 58;

/** 新的檔案：一個待機狀態 */
export function newFile(clip = 'Idle'): AnimSMFile {
  return {
    format: ANIMSM_FILE_FORMAT,
    version: ANIMSM_FILE_VERSION,
    initial: 'idle',
    inputs: {},
    states: { idle: { clip } },
    transitions: [],
    editor: { positions: { [ANY]: [0, 160], idle: [240, 0] } },
  };
}

/** 檢查出的問題：error 會讓遊戲載入失敗，warn 只是提醒 */
export interface Issue {
  level: 'error' | 'warn';
  message: string;
  /** 問題在哪個狀態 */
  state?: string;
  /** 問題在第幾個轉換 */
  transition?: number;
  /** 問題在哪個輸入 */
  input?: string;
  /** 問題在哪個片段（事件模式） */
  clip?: string;
  /** 問題在片段的第幾個事件（事件模式） */
  event?: number;
  /** 問題在哪一層（0 或省略是基本的狀態，1 是 layers[0]…） */
  layer?: number;
}

/** 轉換有沒有任何會讓它等待的條件（沒有的話一進來就轉換） */
export function hasGate(t: AnimationTransitionDef): boolean {
  return !!(
    t.conditions?.length ||
    t.trigger ||
    t.onFinish ||
    t.when ||
    (t.exitTime !== undefined && t.exitTime !== null)
  );
}

/** 狀態是二維混合 */
export const isBlend2D = (b: AnimationBlendDef) => b.inputY !== undefined;

/** 狀態用到的片段（單一片段或混合裡的全部） */
export function stateClips(s: AnimationStateDef): string[] {
  return s.blend ? s.blend.clips.map((c) => c.clip) : s.clip ? [s.clip] : [];
}

/** 混合在節點上的說明文字 */
export function blendText(b: AnimationBlendDef): string {
  const names = b.clips.map((c) => c.clip || '？');
  return `${isBlend2D(b) ? '二維' : '一維'}混合：${names.length ? names.join('、') : '（沒有片段）'}`;
}

function checkBlend(
  file: AnimSMFile,
  name: string,
  b: AnimationBlendDef,
  clips: readonly string[] | null,
  err: (message: string, at: Omit<Issue, 'level' | 'message'>) => void,
  warn: (message: string, at: Omit<Issue, 'level' | 'message'>) => void,
): void {
  const at = { state: name };
  const twoD = isBlend2D(b);
  for (const [axis, label] of twoD
    ? ([
        [b.input, '橫軸'],
        [b.inputY!, '縱軸'],
      ] as const)
    : ([[b.input, '']] as const)) {
    if (!axis) err(`混合還沒選${label}輸入`, at);
    else if (!file.inputs[axis]) err(`混合的${label}輸入「${axis}」不存在`, at);
    else if (file.inputs[axis].type !== 'number') err(`混合的${label}輸入「${axis}」不是數字（number）輸入`, at);
  }
  if (twoD && b.input && b.input === b.inputY) warn('橫軸和縱軸用同一個輸入', at);
  if (!b.clips.length) err('混合還沒有片段', at);
  else if (b.clips.length === 1) warn('混合只有一個片段，不會混合', at);
  const seen = new Set<string>();
  for (const c of b.clips) {
    if (!c.clip) err('混合裡有片段還沒選', at);
    else if (clips && !clips.includes(c.clip)) warn(`預覽的模型裡沒有片段「${c.clip}」`, at);
    const ok = twoD ? Array.isArray(c.at) : typeof c.at === 'number';
    if (!ok) {
      err(`「${c.clip}」的位置要是${twoD ? ' [x, y]' : '數字'}`, at);
      continue;
    }
    const key = String(c.at);
    if (seen.has(key)) err(`兩個片段在同一個位置（${twoD ? `${key.replace(',', ', ')}` : key}）`, at);
    seen.add(key);
  }
}

/**
 * 檢查整個檔案
 * @param file 動畫狀態機檔案
 * @param clips 預覽模型裡的片段名稱（還沒載入模型時是 null：不檢查片段）
 */
export function checkFile(
  file: AnimSMFile,
  clips: readonly string[] | null,
  options: { layer?: boolean } = {},
): Issue[] {
  const isLayer = options.layer === true;
  const out: Issue[] = [];
  const err = (message: string, at: Omit<Issue, 'level' | 'message'> = {}) =>
    out.push({ level: 'error', message, ...at });
  const warn = (message: string, at: Omit<Issue, 'level' | 'message'> = {}) =>
    out.push({ level: 'warn', message, ...at });
  const names = Object.keys(file.states);
  if (!names.length) err('還沒有任何狀態');
  else if (!file.states[file.initial]) err(`一開始的狀態「${file.initial}」不存在`);

  for (const [name, input] of isLayer ? [] : Object.entries(file.inputs)) {
    const bad = checkAnimSMName(name);
    if (bad) err(`輸入「${name}」：${bad}`, { input: name });
    if (input.type === 'bool' && input.default !== undefined && typeof input.default !== 'boolean')
      err(`輸入「${name}」的預設值要是 true 或 false`, { input: name });
    if (input.type === 'number' && input.default !== undefined && typeof input.default !== 'number')
      err(`輸入「${name}」的預設值要是數字`, { input: name });
  }

  for (const [name, s] of Object.entries(file.states)) {
    const bad = checkAnimSMName(name);
    if (bad) err(`狀態「${name}」：${bad}`, { state: name });
    if (s.blend) checkBlend(file, name, s.blend, clips, err, warn);
    else if (!s.clip) {
      if (!isLayer) err('還沒選片段', { state: name });
    } else if (clips && !clips.includes(s.clip)) warn(`預覽的模型裡沒有片段「${s.clip}」`, { state: name });
    if (s.blend && s.clip) err('片段和混合只能有一個', { state: name });
    if (s.speedInput && file.inputs[s.speedInput]?.type !== 'number')
      err(`速度輸入「${s.speedInput}」不是數字（number）輸入`, { state: name });
  }

  const used = new Set<string>();
  file.transitions.forEach((t, i) => {
    const at = { transition: i };
    if (t.from !== ANY && !file.states[t.from]) err(`來源狀態「${t.from}」不存在`, at);
    if (!file.states[t.to]) err(`目標狀態「${t.to}」不存在`, at);
    if (t.exitTime !== undefined && t.exitTime !== null && !(t.exitTime >= 0)) err('離開時間要是 0 以上', at);
    if (t.fade !== undefined && !(t.fade >= 0)) err('淡入淡出秒數要是 0 以上', at);
    for (const c of t.conditions ?? []) {
      used.add(c.input);
      const input = file.inputs[c.input];
      if (!input) {
        err(`條件用了不存在的輸入「${c.input}」`, at);
        continue;
      }
      if (c.op !== undefined && !ANIMATION_CONDITION_OPS.includes(c.op)) err(`條件「${c.input}」的比較方式不對`, at);
      if (input.type === 'bool' && c.value !== undefined && typeof c.value !== 'boolean')
        err(`條件「${c.input}」要和 true 或 false 比較`, at);
      if (input.type === 'number' && c.value !== undefined && typeof c.value !== 'number')
        err(`條件「${c.input}」要和數字比較`, at);
    }
    if (t.trigger) used.add(t.trigger);
    if (!hasGate(t)) {
      if (t.from === ANY && t.allowSelf) err('沒有任何條件又允許重新進入自己：每一幀都會重新開始', at);
      else if (t.from === ANY) warn('沒有任何條件：所有狀態都會馬上轉到這裡', at);
      else warn('沒有任何條件：一進入就馬上轉換', at);
    }
  });
  for (const s of Object.values(file.states)) {
    if (s.speedInput) used.add(s.speedInput);
    if (s.blend?.input) used.add(s.blend.input);
    if (s.blend?.inputY) used.add(s.blend.inputY);
  }

  // 同一個來源，排在「沒有條件的轉換」後面的永遠不會發生（任何狀態的轉換會先被檢查到時也是）
  file.transitions.forEach((t, i) => {
    const earlier = file.transitions
      .slice(0, i)
      .findIndex((p) => !hasGate(p) && (p.from === t.from || (p.from === ANY && (p.to !== t.from || p.allowSelf))));
    if (earlier >= 0 && t.from !== ANY)
      warn(`前面的第 ${earlier + 1} 個轉換沒有條件，這個轉換永遠不會發生`, { transition: i });
  });

  // 走不到的狀態、出不去的狀態
  if (file.states[file.initial]) {
    const reach = new Set([file.initial]);
    const anyTargets = file.transitions.filter((t) => t.from === ANY).map((t) => t.to);
    for (const to of anyTargets) if (file.states[to]) reach.add(to);
    let grew = true;
    while (grew) {
      grew = false;
      for (const t of file.transitions)
        if (reach.has(t.from) && file.states[t.to] && !reach.has(t.to)) {
          reach.add(t.to);
          grew = true;
        }
    }
    const hasAnyExit = file.transitions.some((t) => t.from === ANY);
    for (const name of names) {
      if (!reach.has(name)) warn('從一開始的狀態走不到這裡', { state: name });
      else if (!hasAnyExit && !file.transitions.some((t) => t.from === name) && names.length > 1)
        warn('沒有離開這個狀態的轉換（進來之後就一直停在這裡）', { state: name });
    }
  }
  if (!isLayer) {
    // 圖層也會用到輸入
    for (const l of file.layers ?? []) {
      for (const t of l.transitions) {
        for (const c of t.conditions ?? []) used.add(c.input);
        if (t.trigger) used.add(t.trigger);
      }
      for (const st of Object.values(l.states)) {
        if (st.speedInput) used.add(st.speedInput);
        if (st.blend?.input) used.add(st.blend.input);
        if (st.blend?.inputY) used.add(st.blend.inputY);
      }
      if (l.weightInput) used.add(l.weightInput);
    }
    for (const name of Object.keys(file.inputs)) if (!used.has(name)) warn('沒有任何轉換用到這個輸入', { input: name });
  }
  return out;
}

/**
 * 檢查圖層本身的設定（名稱、權重、權重輸入、遮罩）；狀態與轉換用 checkFile(…, { layer: true })
 * @param file 動畫狀態機檔案
 * @param index 第幾個圖層（file.layers 的索引）
 * @param bones 預覽模型的骨骼名稱（還沒載入是 null：不檢查遮罩）
 */
export function checkLayer(file: AnimSMFile, index: number, bones: readonly string[] | null): Issue[] {
  const l = file.layers?.[index];
  if (!l) return [];
  const out: Issue[] = [];
  const at = { layer: index + 1 };
  const bad = checkAnimSMName(l.name);
  if (bad) out.push({ level: 'error', message: `圖層的名稱：${bad}`, ...at });
  if (file.layers!.some((o, i) => i !== index && o.name === l.name))
    out.push({ level: 'error', message: `有兩個圖層都叫「${l.name}」`, ...at });
  if (l.weight !== undefined && !(l.weight >= 0 && l.weight <= 1))
    out.push({ level: 'error', message: '權重要在 0～1 之間', ...at });
  if (l.weightInput && file.inputs[l.weightInput]?.type !== 'number')
    out.push({ level: 'error', message: `權重輸入「${l.weightInput}」不是數字（number）輸入`, ...at });
  if (!l.mask?.length && l.mode !== 'additive')
    out.push({ level: 'warn', message: '沒有遮罩：這層會蓋過全身的動作', ...at });
  if (bones && l.mask)
    for (const b of l.mask)
      if (!bones.includes(b)) out.push({ level: 'warn', message: `預覽的模型裡沒有骨骼「${b}」`, ...at });
  if ((l.weight ?? 1) === 0 && !l.weightInput) out.push({ level: 'warn', message: '權重是 0：這層沒有作用', ...at });
  return out;
}

/** 檔案裡所有的狀態圖（基本的狀態與每個圖層） */
function graphs(file: AnimSMFile): Pick<AnimSMFile, 'states' | 'transitions'>[] {
  return [file, ...(file.layers ?? [])];
}

const fmt = (n: number) => String(Math.round(n * 1000) / 1000);

/**
 * 條件的摘要：speed > 0.1、grounded、!grounded、⚡attack
 * @param c 條件
 * @param inputs 檔案的輸入
 */
export function conditionText(c: AnimationConditionDef, inputs: Record<string, AnimationInputDef>): string {
  const input = inputs[c.input];
  if (input?.type === 'trigger') return `⚡${c.input}`;
  if (input?.type === 'bool' || typeof c.value === 'boolean' || (!input && c.value === undefined)) {
    const want = (c.value ?? true) === true;
    const positive = (c.op ?? '==') === '==' ? want : !want;
    return positive ? c.input : `!${c.input}`;
  }
  return `${c.input} ${c.op ?? '=='} ${fmt(Number(c.value ?? 0))}`;
}

/**
 * 轉換的摘要（畫在箭頭上）：所有條件，加上離開時間、播完
 * @param t 轉換
 * @param inputs 檔案的輸入
 */
export function transitionText(t: AnimationTransitionDef, inputs: Record<string, AnimationInputDef>): string {
  const parts = (t.conditions ?? []).map((c) => conditionText(c, inputs));
  if (t.trigger) parts.push(`⚡${t.trigger}`);
  if (t.exitTime !== undefined && t.exitTime !== null) parts.push(`播到 ${Math.round(t.exitTime * 100)}%`);
  if (t.onFinish) parts.push('播完');
  return parts.join(' 且 ') || '（馬上）';
}

/** 不重複的名稱：base、base2、base3… */
export function uniqueName(base: string, taken: Iterable<string>): string {
  const set = new Set(taken);
  if (!set.has(base)) return base;
  let i = 2;
  while (set.has(`${base}${i}`)) i++;
  return `${base}${i}`;
}

/** 物件的鍵改名，順序不變 */
function renameKey<T>(obj: Record<string, T>, from: string, to: string): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(obj)) out[k === from ? to : k] = v;
  return out;
}

/**
 * 狀態改名：轉換、一開始的狀態、節點位置都跟著改。回傳錯誤訊息（成功時 null）
 * @param file 動畫狀態機檔案（直接修改）
 * @param from 原本的名稱
 * @param to 新的名稱
 */
export function renameState(file: AnimSMFile, from: string, to: string): string | null {
  if (from === to) return null;
  const bad = checkAnimSMName(to);
  if (bad) return bad;
  if (file.states[to]) return `已經有狀態「${to}」`;
  file.states = renameKey(file.states, from, to);
  if (file.initial === from) file.initial = to;
  for (const t of file.transitions) {
    if (t.from === from) t.from = to;
    if (t.to === from) t.to = to;
  }
  const pos = file.editor?.positions;
  if (pos?.[from]) file.editor!.positions = renameKey(pos, from, to);
  return null;
}

/**
 * 刪除狀態：連到它的轉換也刪掉；刪掉的是一開始的狀態時，改成剩下的第一個
 * @param file 動畫狀態機檔案（直接修改）
 * @param name 狀態名稱
 */
export function deleteState(file: AnimSMFile, name: string): void {
  delete file.states[name];
  file.transitions = file.transitions.filter((t) => t.from !== name && t.to !== name);
  if (file.initial === name) file.initial = Object.keys(file.states)[0] ?? '';
  if (file.editor?.positions) delete file.editor.positions[name];
}

/**
 * 輸入改名：條件、速度輸入跟著改。回傳錯誤訊息（成功時 null）
 * @param file 動畫狀態機檔案（直接修改）
 * @param from 原本的名稱
 * @param to 新的名稱
 */
export function renameInput(file: AnimSMFile, from: string, to: string): string | null {
  if (from === to) return null;
  const bad = checkAnimSMName(to);
  if (bad) return bad;
  if (file.inputs[to]) return `已經有輸入「${to}」`;
  file.inputs = renameKey(file.inputs, from, to);
  for (const g of graphs(file)) {
    for (const t of g.transitions) {
      for (const c of t.conditions ?? []) if (c.input === from) c.input = to;
      if (t.trigger === from) t.trigger = to;
    }
    for (const s of Object.values(g.states)) {
      if (s.speedInput === from) s.speedInput = to;
      if (s.blend?.input === from) s.blend.input = to;
      if (s.blend?.inputY === from) s.blend.inputY = to;
    }
  }
  for (const l of file.layers ?? []) if (l.weightInput === from) l.weightInput = to;
  return null;
}

/**
 * 刪除輸入：用到它的條件刪掉、速度輸入清掉
 * @param file 動畫狀態機檔案（直接修改）
 * @param name 輸入名稱
 */
export function deleteInput(file: AnimSMFile, name: string): void {
  delete file.inputs[name];
  for (const g of graphs(file)) {
    for (const t of g.transitions) {
      if (t.conditions) {
        t.conditions = t.conditions.filter((c) => c.input !== name);
        if (!t.conditions.length) delete t.conditions;
      }
      if (t.trigger === name) delete t.trigger;
    }
    for (const s of Object.values(g.states)) {
      if (s.speedInput === name) delete s.speedInput;
      // 混合的軸清空（保留片段與位置，換一個輸入就好）
      if (s.blend?.input === name) s.blend.input = '';
      if (s.blend?.inputY === name) s.blend.inputY = '';
    }
  }
  for (const l of file.layers ?? []) if (l.weightInput === name) delete l.weightInput;
}

/**
 * 換輸入的型別：預設值、用到它的條件改成新型別合理的寫法
 * @param file 動畫狀態機檔案（直接修改）
 * @param name 輸入名稱
 * @param type 新的型別
 */
export function setInputType(file: AnimSMFile, name: string, type: AnimationInputDef['type']): void {
  const input = file.inputs[name];
  if (!input || input.type === type) return;
  file.inputs[name] = type === 'trigger' ? { type } : { type, default: type === 'bool' ? false : 0 };
  for (const t of graphs(file).flatMap((g) => g.transitions))
    for (const c of t.conditions ?? [])
      if (c.input === name) {
        delete c.op;
        delete c.value;
        if (type === 'number') {
          c.op = '>';
          c.value = 0;
        }
      }
  if (type !== 'number') {
    for (const g of graphs(file))
      for (const s of Object.values(g.states)) if (s.speedInput === name) delete s.speedInput;
    for (const l of file.layers ?? []) if (l.weightInput === name) delete l.weightInput;
  }
}

/** 輸入在哪裡用到（屬性面板顯示）：轉換的索引、速度輸入的狀態 */
export function inputUsage(
  file: AnimSMFile,
  name: string,
): { transitions: number[]; states: string[]; layers: string[] } {
  const usesIn = (g: Pick<AnimSMFile, 'states' | 'transitions'>) =>
    g.transitions.some((t) => t.conditions?.some((c) => c.input === name) || t.trigger === name) ||
    Object.values(g.states).some((s) => s.speedInput === name || s.blend?.input === name || s.blend?.inputY === name);
  return {
    layers: (file.layers ?? []).filter((l) => l.weightInput === name || usesIn(l)).map((l) => l.name),
    transitions: file.transitions
      .map((t, i) => (t.conditions?.some((c) => c.input === name) || t.trigger === name ? i : -1))
      .filter((i) => i >= 0),
    states: Object.entries(file.states)
      .filter(([, s]) => s.speedInput === name || s.blend?.input === name || s.blend?.inputY === name)
      .map(([k]) => k),
  };
}

/**
 * 節點位置：檔案裡有就用，沒有的依序排成格子（不和已經有位置的重疊）
 * @param file 動畫狀態機檔案
 */
export function nodePositions(file: AnimSMFile): Map<string, [number, number]> {
  const saved = file.editor?.positions ?? {};
  const out = new Map<string, [number, number]>();
  const taken: [number, number][] = [];
  const free = (x: number, y: number) =>
    !taken.some(([px, py]) => Math.abs(px - x) < NODE_W + 20 && Math.abs(py - y) < NODE_H + 30);
  for (const name of [ANY, ...Object.keys(file.states)]) {
    const p = saved[name];
    if (p) {
      out.set(name, [p[0], p[1]]);
      taken.push([p[0], p[1]]);
    }
  }
  let slot = 0;
  for (const name of [ANY, ...Object.keys(file.states)]) {
    if (out.has(name)) continue;
    let x: number;
    let y: number;
    do {
      x = (slot % 4) * (NODE_W + 80);
      y = Math.floor(slot / 4) * (NODE_H + 90);
      slot++;
    } while (!free(x, y));
    out.set(name, [x, y]);
    taken.push([x, y]);
  }
  return out;
}

/**
 * 「在遊戲裡使用」的範例程式（依這個檔案的輸入名稱產生）
 * @param file 動畫狀態機檔案
 * @param path 檔案的網址（anims/soldier.animsm.json）
 * @param model 預覽的模型
 */
export function usageCode(file: AnimSMFile, path: string, model: string): string {
  const lines = [
    '// 場景檔（3D 場景編輯器加上「動畫狀態機」元件也可以）：',
    `// <Model url="${model || 'models/角色.glb'}"/><Animator/><AnimationStateMachine src="${path}"/>`,
    '',
    "import { AnimationStateChanged, AnimationStateMachine, play } from '@engine/animation';",
    '',
    'const sm = world.get(角色, AnimationStateMachine)!;',
  ];
  for (const [name, input] of Object.entries(file.inputs)) {
    if (input.type === 'number') lines.push(`play.setInput(sm, '${name}', 3); // 數字`);
    else if (input.type === 'bool') lines.push(`play.setInput(sm, '${name}', true); // 開關`);
    else lines.push(`play.fireTrigger(sm, '${name}'); // 觸發一次`);
  }
  const first = Object.keys(file.states).find((s) => s !== file.initial) ?? file.initial;
  lines.push(
    '',
    '// 進入、離開狀態時做事（播音效、開關攻擊判定…）',
    'world.events.on(AnimationStateChanged, ({ entity, from, to, layer }) => {',
    `  if (entity === 角色 && layer === 0 && to === '${first}') console.log('從', from, '進入 ${first}');`,
    '});',
  );
  const layers = file.layers ?? [];
  if (layers.length) {
    lines.push('', '// 圖層的目前狀態（AnimationStateChanged 的 layer：0 是基本的狀態，1 起是圖層）');
    layers.forEach((l, i) => lines.push(`console.log(sm.layers[${i}].state); // ${l.name}`));
  }
  lines.push(
    '',
    '// 片段裡有根骨骼的移動（不是原地的動作）時，讓角色跟著走：',
    '// <Animator rootMotion="apply"/>，或 rootMotion="delta" 再用 animator.rootDelta 交給角色控制器',
  );
  return lines.join('\n');
}
