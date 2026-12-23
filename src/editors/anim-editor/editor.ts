/**
 * 動畫編輯器：決定角色「什麼時候、怎麼播」哪個動作（動作本身在 Blender 做）。一個名稱兩個檔案：
 * - 狀態機模式：public/anims/<名稱>.animsm.json，遊戲用 <AnimationStateMachine src="…"/> 載入（src/animation/smFile.ts）
 * - 事件模式：public/anims/<名稱>.animev.json，遊戲用 <Animator events="…"/> 載入（src/animation/eventsFile.ts）
 *
 * 狀態機模式：
 * - 左：輸入（數字、開關、觸發）與預覽時的即時控制、狀態變化紀錄
 * - 中上：狀態圖（方塊是狀態、箭頭是轉換）；中下：用引擎本身執行的 3D 預覽
 * - 右：選取的狀態、轉換、輸入的屬性；沒有選取時是整個檔案的設定與在遊戲裡使用的程式
 * 事件模式：
 * - 左：模型裡的片段與事件紀錄；中上：選取片段的時間軸（播放位置、事件標記）；預覽只循環播這個片段
 * - 右：選取事件的資料（名稱、時間、整數、小數、文字、音效）
 */
import {
  ANIMATION_CONDITION_OPS,
  type AnimationBlendDef,
  type AnimationConditionDef,
  type AnimationConditionOp,
  type AnimationInputType,
  type AnimationStateDef,
  type AnimationTransitionDef,
} from '../../animation/StateMachine';
import { type AnimEventsFile, type AnimationEventDef, stringifyAnimEventsFile } from '../../animation/eventsFile';
import { type AnimSMFile, checkAnimSMName, stringifyAnimSMFile } from '../../animation/smFile';
import { dialogOpen, showAlert, showConfirm, showPrompt } from '../shared/dialog';
import { h } from '../shared/dom';
import { type LiveTarget, exposeLiveEditor, liveKey, parseLive, setupEmbed } from '../shared/liveEditor';
import type { DebugListItem } from '../../scene/debugBridge';
import {
  ANIM_DEBUG_CHANNEL,
  type AnimDebugChange,
  type AnimDebugFrame,
  type AnimDebugMessage,
} from '../../animation/animDebug';
import { storage } from '../shared/storage';
import {
  type ClipInfo,
  FPS,
  addEvent,
  checkEvents,
  eventLabel,
  eventsOf,
  eventsUsageCode,
  fmtTime,
  newEventsFile,
  pruneEmpty,
  snapTime,
  sortEvents,
} from './events';
import {
  deleteAnimEventsFile,
  deleteAnimSMFile,
  eventsFileOf,
  fileNameOf,
  listAnimEventsFiles,
  listAnimSMFiles,
  listModels,
  listSounds,
  readAnimEventsFile,
  readAnimSMFile,
  smFileOf,
  smNameOf,
  writeAnimEventsFile,
  writeAnimSMFile,
} from './files';
import { GraphView, type Selection, statesSelection } from './graph';
import soldierUrl from './Soldier.glb?url';
import {
  ANY,
  type Issue,
  checkFile,
  checkLayer,
  conditionText,
  deleteInput,
  deleteState,
  inputUsage,
  newFile,
  renameInput,
  renameState,
  setInputType,
  stateClips,
  transitionText,
  uniqueName,
  usageCode,
} from './model';
import { BlendView } from './blendView';
import { AnimPreview, type PreviewBone } from './preview';
import { TimelineView } from './timeline';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const LAST_FILE_KEY = 'hero-anim-editor/last-file';
const VIEW_KEY = 'hero-anim-editor/view';
const MODE_KEY = 'hero-anim-editor/mode';

const TYPE_LABEL: Record<AnimationInputType, string> = { number: '數字', bool: '開關', trigger: '觸發' };
const OP_LABEL: Record<AnimationConditionOp, string> = {
  '==': '=',
  '!=': '≠',
  '<': '<',
  '<=': '≤',
  '>': '>',
  '>=': '≥',
};

// ───────── 狀態 ─────────

/** 狀態機 */
let file: AnimSMFile = newFile();
/** 動畫事件 */
let events: AnimEventsFile = newEventsFile();
/** 名稱（soldier → soldier.animsm.json、soldier.animev.json）；還沒存是 null */
let docName: string | null = null;
/** 兩個檔案在磁碟上有沒有（沒有的那個，內容有改才存） */
let smOnDisk = false;
let evOnDisk = false;
let savedText = stringifyAnimSMFile(file);
let savedEvText = stringifyAnimEventsFile(events);
/** public/anims 裡有的名稱（兩種檔案） */
let smNames: string[] = [];
let evNames: string[] = [];
let models: string[] = [];
/** 專案裡的音效（還沒讀到是 null） */
let sounds: string[] | null = null;
let selection: Selection = null;
let issues: Issue[] = [];
/** 預覽模型裡的片段名稱、長度（還沒載入是 null） */
let clipInfos: ClipInfo[] | null = null;
let clips: string[] | null = null;
/** 上次顯示在左邊控制上的輸入值（變了才更新） */
let lastParams = '';
/** 狀態機模式或事件模式 */
/** 嵌在執行期檢查器裡：只看遊戲的狀態（shared/liveEditor.ts） */
const embedded = setupEmbed();
let mode: 'sm' | 'events' = embedded ? 'sm' : storage.get(MODE_KEY) === 'events' ? 'events' : 'sm';
/** 事件模式選取的片段 */
let clipSel: string | null = null;

/** 正在編輯第幾層（0 是基本的狀態，1 是 file.layers[0]…） */
let layerIdx = 0;

/**
 * 某一層看起來像一個狀態機檔案：states、transitions、initial、節點位置是那一層的，
 * 輸入、預覽的模型、圖層清單是整個檔案的（狀態圖、屬性面板的程式不用知道有圖層）
 * @param index 第幾層（0 是整個檔案本身）
 */
function layerView(index: number): AnimSMFile {
  const layer = () => file.layers?.[index - 1];
  if (index === 0 || !layer()) return file;
  const editor = new Proxy({} as NonNullable<AnimSMFile['editor']>, {
    get: (_, k) =>
      k === 'positions' ? file.editor?.layers?.[layer()!.name] : k === 'model' ? file.editor?.model : undefined,
    set: (_, k, v) => {
      file.editor ??= {};
      if (k === 'positions') {
        file.editor.layers ??= {};
        file.editor.layers[layer()!.name] = v;
      } else if (k === 'model') file.editor.model = v;
      return true;
    },
    deleteProperty: (_, k) => {
      if (k === 'positions' && file.editor?.layers) delete file.editor.layers[layer()!.name];
      return true;
    },
  });
  const SHARED = new Set<PropertyKey>(['inputs', 'format', 'version', 'layers']);
  return new Proxy({} as AnimSMFile, {
    get: (_, k) => (SHARED.has(k) ? file[k as keyof AnimSMFile] : k === 'editor' ? editor : layer()![k as 'states']),
    set: (_, k, v) => {
      if (k === 'inputs') file.inputs = v;
      else if (k !== 'editor' && !SHARED.has(k)) (layer() as unknown as Record<PropertyKey, unknown>)[k] = v;
      return true;
    },
  });
}
/** 正在編輯的那一層 */
const g = () => layerView(layerIdx);
/** 正在編輯的圖層（基本的狀態時 undefined） */
const curLayer = () => (layerIdx > 0 ? file.layers?.[layerIdx - 1] : undefined);
/** 預覽模型的骨架（遮罩用；還沒載入是空的） */
let bones: PreviewBone[] = [];

/** 所有的問題：基本的狀態、每個圖層（狀態圖與圖層本身的設定） */
function allIssues(): Issue[] {
  const boneNames = bones.length ? bones.map((b) => b.name) : null;
  return [
    ...checkFile(file, clips),
    ...(file.layers ?? []).flatMap((_, i) => [
      ...checkFile(layerView(i + 1), clips, { layer: true }).map((x) => ({ ...x, layer: i + 1 })),
      ...checkLayer(file, i, boneNames),
    ]),
  ];
}

const undoStack: string[] = [];
const redoStack: string[] = [];
const snapshot = () => JSON.stringify({ file, events, selection, clipSel, layerIdx });
/** 不含 editor（預覽的模型、節點位置）的內容 */
const coreText = (f: object) => JSON.stringify({ ...f, editor: undefined });
/** 狀態機要不要存（還沒有檔案時：只改了預覽的模型、位置不算） */
const smNeedsSave = () =>
  smOnDisk
    ? stringifyAnimSMFile(file) !== savedText
    : coreText(JSON.parse(stringifyAnimSMFile(file))) !== coreText(JSON.parse(savedText));
/** 事件要不要存（還沒有檔案時：有事件才存） */
const evNeedsSave = () =>
  evOnDisk ? stringifyAnimEventsFile(evToSave()) !== savedEvText : Object.values(events.clips).some((l) => l.length);
const isDirty = () => smNeedsSave() || evNeedsSave();
/** 要存的事件檔案（拿掉空的片段、預覽的模型跟狀態機一樣） */
function evToSave(): AnimEventsFile {
  const out = structuredClone(events);
  pruneEmpty(out);
  if (file.editor?.model) out.editor = { model: file.editor.model };
  else delete out.editor;
  return out;
}

const graph = new GraphView($('graph'), {
  select: (sel) => select(sel),
  moveNode: (name, x, y) => change(() => setPos(name, x, y), { keepProps: true }),
  moveNodes: (moves) => change(() => moves.forEach(([n, x, y]) => setPos(n, x, y)), { keepProps: true }),
  connect: (from, to) => addTransition(from, to),
  addState: (x, y) => addState([x, y]),
  rename: (name) => promptRenameState(name),
});

const preview = new AnimPreview($('view'));

const timeline = new TimelineView($('timeline'), {
  select: (index) => select(index === null || !clipSel ? null : { kind: 'event', clip: clipSel, index }),
  seek: (time) => {
    preview.seek(time);
    updatePlayBtn();
  },
  moveEvent: (index, time) => moveEvent(index, time),
  addEvent: (time) => addEventAt(time),
});

/**
 * 修改：先記錄復原，再執行 fn，之後重畫。fn 回傳文字代表失敗（顯示訊息、還原，不記錄）
 */
function change(fn: () => string | null | void, options: { keepProps?: boolean } = {}): boolean {
  const before = snapshot();
  const error = fn();
  if (typeof error === 'string') {
    ({ file, events } = JSON.parse(before) as { file: AnimSMFile; events: AnimEventsFile });
    toast(error, true);
    refresh();
    return false;
  }
  if (snapshot() !== before) {
    undoStack.push(before);
    if (undoStack.length > 300) undoStack.shift();
    redoStack.length = 0;
  }
  refresh(options.keepProps);
  return true;
}

function restore(text: string): void {
  const s = JSON.parse(text) as {
    file: AnimSMFile;
    events: AnimEventsFile;
    selection: Selection;
    clipSel: string;
    layerIdx: number;
  };
  file = s.file;
  events = s.events;
  selection = s.selection;
  layerIdx = s.layerIdx && file.layers?.[s.layerIdx - 1] ? s.layerIdx : 0;
  if (mode === 'events' && s.clipSel && s.clipSel !== clipSel) selectClip(s.clipSel, selection);
  refresh();
}
function undo(): void {
  const prev = undoStack.pop();
  if (prev === undefined) return toast('沒有可復原的動作');
  redoStack.push(snapshot());
  restore(prev);
}
function redo(): void {
  const next = redoStack.pop();
  if (next === undefined) return;
  undoStack.push(snapshot());
  restore(next);
}

/** 選取的東西還在不在 */
function validSelection(sel: Selection): Selection {
  if (!sel) return null;
  if (sel.kind === 'state') return g().states[sel.name] ? sel : null;
  if (sel.kind === 'states') return statesSelection(sel.names.filter((n) => g().states[n]));
  if (sel.kind === 'transition') return g().transitions[sel.index] ? sel : null;
  if (sel.kind === 'event') return events.clips[sel.clip]?.[sel.index] ? sel : null;
  return file.inputs[sel.name] ? sel : null;
}

/** 整份重畫（keepProps：不重畫屬性面板，例如正在輸入時） */
function refresh(keepProps = false): void {
  selection = validSelection(selection);
  if (layerIdx > 0 && !curLayer()) layerIdx = 0;
  issues = mode === 'sm' ? allIssues() : checkEvents(events, clipInfos, sounds);
  renderMain();
  preview.setDefinition(file);
  preview.setEvents(events.clips);
  if (!keepProps) renderProps();
  refreshUI();
}

/** 依模式畫左邊與中間（狀態圖或時間軸） */
function renderMain(): void {
  if (mode === 'sm') {
    renderLayerTabs();
    graph.emptyText = layerIdx > 0 ? '（不播：下面的動作照常）' : '（還沒選片段）';
    graph.render(
      g(),
      selection,
      issues.filter((i) => (i.layer ?? 0) === layerIdx),
    );
    renderInputs();
  } else {
    renderClipList();
    renderTimeline();
  }
}

function select(sel: Selection): void {
  selection = validSelection(sel);
  if (selection?.kind === 'event' && selection.clip !== clipSel) return selectClip(selection.clip, selection);
  if (mode === 'sm') graph.emptyText = layerIdx > 0 ? '（不播：下面的動作照常）' : '（還沒選片段）';
  renderMain();
  renderProps();
}

function setPos(name: string, x: number, y: number): void {
  const v = g();
  v.editor ??= {};
  v.editor.positions ??= {};
  v.editor.positions[name] = [x, y];
}

// ───────── 狀態、轉換、輸入的操作 ─────────

function addState(pos?: [number, number]): void {
  const name = uniqueName('state', Object.keys(g().states));
  // 預設用模型裡還沒用到的第一個片段
  const usedClips = new Set(Object.values(g().states).flatMap(stateClips));
  const clip = clips?.find((c) => !usedClips.has(c)) ?? clips?.[0] ?? '';
  const stateName =
    clip && !g().states[clip.toLowerCase()] && !checkAnimSMName(clip.toLowerCase()) ? clip.toLowerCase() : name;
  const ok = change(() => {
    g().states[stateName] = { clip };
    if (!g().initial || !g().states[g().initial]) g().initial = stateName;
    const [x, y] = pos ?? graph.centerPosition();
    setPos(stateName, x, y);
  });
  if (ok) select({ kind: 'state', name: stateName });
}

function addTransition(from: string, to: string): void {
  const t: AnimationTransitionDef = { from, to };
  // 預設給一個條件：有輸入時用第一個（數字 > 0、開關 = true、觸發），沒有時等片段播完
  const first = Object.entries(file.inputs)[0];
  if (first) t.conditions = [defaultCondition(first[0])];
  else t.exitTime = 1;
  let index = -1;
  const ok = change(() => {
    g().transitions.push(t);
    index = g().transitions.length - 1;
  });
  if (ok) select({ kind: 'transition', index });
}

function defaultCondition(input: string): AnimationConditionDef {
  const type = file.inputs[input]?.type;
  if (type === 'number') return { input, op: '>', value: 0 };
  if (type === 'bool') return { input, value: true };
  return { input };
}

async function promptRenameState(name: string): Promise<void> {
  const next = await showPrompt('狀態的名稱', name, {
    validate: (v) => (v === name ? null : (checkAnimSMName(v) ?? (g().states[v] ? '已經有這個名稱了' : null))),
  });
  if (next === null || next === name) return;
  if (change(() => renameState(g(), name, next))) select({ kind: 'state', name: next });
}

async function promptRenameInput(name: string): Promise<void> {
  const next = await showPrompt('輸入的名稱（程式用 play.setInput(sm, 名稱, 值) 設定）', name, {
    validate: (v) => (v === name ? null : (checkAnimSMName(v) ?? (file.inputs[v] ? '已經有這個名稱了' : null))),
  });
  if (next === null || next === name) return;
  if (change(() => renameInput(file, name, next))) select({ kind: 'input', name: next });
}

function addInput(name: string, type: AnimationInputType): boolean {
  const bad = checkAnimSMName(name) ?? (file.inputs[name] ? `已經有輸入「${name}」` : null);
  if (bad) {
    toast(bad, true);
    return false;
  }
  return change(() => {
    file.inputs[name] = type === 'trigger' ? { type } : { type, default: type === 'bool' ? false : 0 };
  });
}

async function deleteSelected(): Promise<void> {
  const sel = selection;
  if (!sel) return;
  if (sel.kind === 'state') {
    const n = g().transitions.filter((t) => t.from === sel.name || t.to === sel.name).length;
    if (n && !(await showConfirm(`刪除狀態「${sel.name}」和連到它的 ${n} 個轉換？`, { danger: true, ok: '刪除' })))
      return;
    change(() => deleteState(g(), sel.name));
  } else if (sel.kind === 'states') {
    const set = new Set(sel.names);
    const n = g().transitions.filter((t) => set.has(t.from) || set.has(t.to)).length;
    if (
      !(await showConfirm(`刪除 ${set.size} 個狀態${n ? `和連到它們的 ${n} 個轉換` : ''}？`, {
        danger: true,
        ok: '刪除',
      }))
    )
      return;
    change(() => {
      for (const name of set) deleteState(g(), name);
    });
  } else if (sel.kind === 'transition') {
    change(() => void g().transitions.splice(sel.index, 1));
  } else if (sel.kind === 'event') {
    change(() => void events.clips[sel.clip]?.splice(sel.index, 1));
  } else {
    const use = inputUsage(file, sel.name);
    const n = use.transitions.length + use.states.length + use.layers.length;
    if (
      n &&
      !(await showConfirm(`刪除輸入「${sel.name}」？用到它的 ${n} 個地方會一起拿掉。`, { danger: true, ok: '刪除' }))
    )
      return;
    change(() => deleteInput(file, sel.name));
  }
  select(null);
}

/** 轉換往前、往後移（同一個狀態有好幾個轉換時，排在前面的先檢查） */
function moveTransition(index: number, dir: -1 | 1): void {
  const j = index + dir;
  if (j < 0 || j >= g().transitions.length) return;
  const keep = selection?.kind === 'transition' && selection.index === index;
  change(() => {
    [g().transitions[index], g().transitions[j]] = [g().transitions[j], g().transitions[index]];
    if (keep) selection = { kind: 'transition', index: j };
  });
}

function duplicateSelected(): void {
  const sel = selection;
  if (sel?.kind === 'state') {
    const name = uniqueName(sel.name, Object.keys(g().states));
    const pos = g().editor?.positions?.[sel.name];
    if (
      change(() => {
        g().states[name] = structuredClone(g().states[sel.name]);
        if (pos) setPos(name, pos[0] + 40, pos[1] + 40);
      })
    )
      select({ kind: 'state', name });
  } else if (sel?.kind === 'states') {
    // 複製好幾個狀態：它們之間的轉換一起複製
    const map = new Map<string, string>();
    if (
      change(() => {
        const v = g();
        for (const n of sel.names) {
          const name = uniqueName(n, [...Object.keys(v.states), ...map.values()]);
          map.set(n, name);
          v.states[name] = structuredClone(v.states[n]);
          const pos = v.editor?.positions?.[n];
          if (pos) setPos(name, pos[0] + 40, pos[1] + 40);
        }
        for (const t of [...v.transitions])
          if (map.has(t.from) && map.has(t.to))
            v.transitions.push({ ...structuredClone(t), from: map.get(t.from)!, to: map.get(t.to)! });
      })
    )
      select(statesSelection([...map.values()]));
  } else if (sel?.kind === 'event') {
    const list = eventsOf(events, sel.clip);
    const copy = { ...list[sel.index], time: snapTime(list[sel.index].time + 2 / FPS) };
    let index = -1;
    if (
      change(() => {
        list.push(copy);
        index = sortEvents(list, copy);
      })
    )
      select({ kind: 'event', clip: sel.clip, index });
  } else if (sel?.kind === 'transition') {
    let index = -1;
    if (
      change(() => {
        g().transitions.splice(sel.index + 1, 0, structuredClone(g().transitions[sel.index]));
        index = sel.index + 1;
      })
    )
      select({ kind: 'transition', index });
  }
}

/** 選了好幾個狀態：清單、一開始的狀態、刪除、複製 */
function renderStatesProps(names: string[]): void {
  $('propsTitle').textContent = '狀態';
  props.append(head(`${names.length} 個狀態`, '多選'));
  props.append(
    h('div', 'p-desc', '拖曳其中一個方塊一起移動；Shift+點加入或拿掉；Shift+拖曳空白處框選；⌘/Ctrl+A 全選。'),
  );
  const list = h('div', 't-list');
  for (const n of names) {
    const r = h('div', 't-row');
    r.append(h('span', '', n), h('span', 'why', g().states[n]?.clip ?? ''));
    r.title = '點一下只選這個狀態';
    r.addEventListener('click', () => select({ kind: 'state', name: n }));
    list.append(r);
  }
  props.append(list);
  const actions = h('div', 'p-actions');
  actions.append(
    button('複製一份', duplicateSelected, '', '⌘/Ctrl+D：連同它們之間的轉換'),
    button('刪除', () => void deleteSelected(), 'danger', 'Delete'),
  );
  props.append(actions);
}

// ───────── 小元件 ─────────

function textInput(value: string, onChange: (v: string) => void): HTMLInputElement {
  const el = h('input');
  el.type = 'text';
  el.value = value;
  el.spellcheck = false;
  el.addEventListener('change', () => onChange(el.value));
  return el;
}

function numberInput(
  value: number,
  onChange: (v: number) => void,
  opts: { min?: number; max?: number; step?: number } = {},
): HTMLInputElement {
  const el = h('input');
  el.type = 'number';
  el.value = String(value);
  el.step = String(opts.step ?? 0.1);
  if (opts.min !== undefined) el.min = String(opts.min);
  if (opts.max !== undefined) el.max = String(opts.max);
  el.addEventListener('change', () => {
    const v = Number(el.value);
    if (el.value.trim() === '' || !Number.isFinite(v)) {
      el.value = String(value);
      return;
    }
    onChange(v);
  });
  return el;
}

function selectInput(options: [string, string][], value: string, onChange: (v: string) => void): HTMLSelectElement {
  const el = h('select');
  for (const [v, label] of options) {
    const o = h('option', '', label);
    o.value = v;
    el.append(o);
  }
  el.value = value;
  el.addEventListener('change', () => onChange(el.value));
  return el;
}

function checkbox(label: string, checked: boolean, onChange: (v: boolean) => void): HTMLLabelElement {
  const box = h('label', 'p-check');
  const el = h('input');
  el.type = 'checkbox';
  el.checked = checked;
  el.addEventListener('change', () => onChange(el.checked));
  box.append(el, label);
  return box;
}

/** 屬性的一列：標籤（有說明時滑過顯示）＋欄位 */
function row(label: string, help: string, ...fields: (HTMLElement | string)[]): HTMLDivElement {
  const r = h('div', 'p-row');
  const l = h('label', '', label);
  if (help) l.title = help;
  const f = h('div', 'p-field');
  f.append(...fields);
  r.append(l, f);
  return r;
}

function section(title: string, ...tools: HTMLElement[]): HTMLDivElement {
  const s = h('div', 'p-section');
  const t = h('div', 'p-title');
  t.append(title, h('span', 'spacer'), ...tools);
  s.append(t);
  return s;
}

function button(label: string, onClick: () => void, cls = '', title = ''): HTMLButtonElement {
  const b = h('button', cls, label);
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

function issueList(list: Issue[]): HTMLElement | null {
  if (!list.length) return null;
  const ul = h('ul', 'p-issues');
  for (const i of list) ul.append(h('li', i.level, `${i.level === 'error' ? '✖' : '⚠'} ${i.message}`));
  return ul;
}

const stateLabel = (name: string) => (name === ANY ? '任何狀態' : name);

/** 轉換清單（點一下選取、可以調整順序） */
function transitionList(indexes: number[], showFrom: boolean): HTMLElement {
  const list = h('div', 't-list');
  if (!indexes.length) list.append(h('div', 'p-empty', '（沒有）'));
  for (const i of indexes) {
    const t = g().transitions[i];
    const item = h('div', 't-item');
    const ord = h('span', 'ord');
    const up = button('▲', () => moveTransition(i, -1), 'ghost', '往前（先檢查）');
    const down = button('▼', () => moveTransition(i, 1), 'ghost', '往後');
    up.disabled = i === 0;
    down.disabled = i === g().transitions.length - 1;
    for (const b of [up, down]) b.addEventListener('click', (e) => e.stopPropagation());
    ord.append(up, down);
    const where = showFrom ? `${stateLabel(t.from)} → ${t.to}` : `→ ${t.to}`;
    item.append(h('span', 'n', `${i + 1}.`), h('span', 's', `${where}：${transitionText(t, file.inputs)}`), ord);
    item.title = '點一下選取這個轉換';
    item.addEventListener('click', () => select({ kind: 'transition', index: i }));
    list.append(item);
  }
  return list;
}

// ───────── 屬性面板 ─────────

const props = $('props');

function renderProps(): void {
  document.body.classList.toggle('has-selection', selection !== null);
  props.replaceChildren();
  blendView = null;
  const sel = selection;
  if (mode === 'events') {
    if (sel?.kind === 'event') renderEventProps(sel.clip, sel.index);
    else renderClipProps();
  } else if (!sel && layerIdx > 0) renderLayerProps();
  else if (sel?.kind === 'state') renderStateProps(sel.name);
  else if (sel?.kind === 'states') renderStatesProps(sel.names);
  else if (sel?.kind === 'transition') renderTransitionProps(sel.index);
  else if (sel?.kind === 'input') renderInputProps(sel.name);
  else renderFileProps();
}

function head(title: string, chip: string): HTMLDivElement {
  const d = h('div', 'p-head');
  d.append(h('span', 't', title), h('span', 'chip', chip));
  return d;
}

// ───────── 圖層 ─────────

const layerTabs = $('layerTabs');
/** 換到第幾層（0 是基本的狀態） */
function setLayer(index: number): void {
  if (index === layerIdx) return;
  layerIdx = index > 0 && file.layers?.[index - 1] ? index : 0;
  selection = null;
  fired = null;
  graph.resetView();
  renderMain();
  renderProps();
  graph.fit();
}

function renderLayerTabs(): void {
  layerTabs.replaceChildren();
  const tab = (label: string, index: number, title: string) => {
    const level = issues.some((i) => (i.layer ?? 0) === index && i.level === 'error')
      ? ' issue-error'
      : issues.some((i) => (i.layer ?? 0) === index && !i.input)
        ? ' issue-warn'
        : '';
    const b = button(label, () => setLayer(index), `layer-tab${index === layerIdx ? ' active' : ''}${level}`, title);
    layerTabs.append(b);
  };
  tab('基本', 0, '基本的狀態（全身）');
  (file.layers ?? []).forEach((l, i) =>
    tab(
      l.name,
      i + 1,
      `圖層「${l.name}」：${l.mode === 'additive' ? '疊加' : '覆蓋'}，${l.mask?.length ? `遮罩 ${l.mask.join('、')}` : '沒有遮罩（全身）'}`,
    ),
  );
  layerTabs.append(button('＋ 圖層', addLayer, 'layer-tab add', '加一個圖層（例如上半身攻擊、下半身繼續跑）'));
}

function addLayer(): void {
  const names = (file.layers ?? []).map((l) => l.name);
  const name = uniqueName(names.includes('upper') ? 'layer' : 'upper', names);
  let index = 0;
  if (
    change(() => {
      file.layers ??= [];
      file.layers.push({ name, initial: 'none', states: { none: {} }, transitions: [] });
      index = file.layers.length;
    })
  )
    setLayer(index);
}

/** 圖層改名：節點位置跟著搬 */
function renameLayer(index: number, to: string): void {
  const l = file.layers?.[index - 1];
  if (!l || l.name === to) return;
  const bad = checkAnimSMName(to) ?? (file.layers!.some((o) => o.name === to) ? `已經有圖層「${to}」` : null);
  if (bad) {
    toast(bad, true);
    renderProps();
    return;
  }
  change(() => {
    const pos = file.editor?.layers?.[l.name];
    if (pos && file.editor?.layers) {
      delete file.editor.layers[l.name];
      file.editor.layers[to] = pos;
    }
    l.name = to;
  });
}

async function deleteLayer(index: number): Promise<void> {
  const l = file.layers?.[index - 1];
  if (!l) return;
  if (
    !(await showConfirm(`刪除圖層「${l.name}」和它的 ${Object.keys(l.states).length} 個狀態？`, {
      danger: true,
      ok: '刪除',
    }))
  )
    return;
  change(() => {
    file.layers!.splice(index - 1, 1);
    if (!file.layers!.length) delete file.layers;
    if (file.editor?.layers) {
      delete file.editor.layers[l.name];
      if (!Object.keys(file.editor.layers).length) delete file.editor.layers;
    }
    layerIdx = 0;
  });
  selection = null;
  refresh();
}

function moveLayer(index: number, dir: -1 | 1): void {
  const list = file.layers;
  const j = index - 1 + dir;
  if (!list || j < 0 || j >= list.length) return;
  change(() => {
    [list[index - 1], list[j]] = [list[j], list[index - 1]];
    layerIdx = j + 1;
  });
}

function renderLayerProps(): void {
  const l = curLayer()!;
  const index = layerIdx;
  $('propsTitle').textContent = '圖層';
  props.append(head(l.name, `第 ${index} 層`));
  props.append(
    h(
      'div',
      'p-desc',
      '圖層疊在下面的動作上：有自己的狀態與轉換（輸入共用）。用遮罩選它影響哪些骨骼，例如上半身攻擊、下半身繼續跑。狀態可以「不播」，這時下面的動作照常。',
    ),
  );
  const own = issueList(issues.filter((i) => i.layer === index && !i.state && i.transition === undefined));
  if (own) props.append(own);
  props.append(
    row(
      '名稱',
      '程式裡 sm.layers[i].name',
      textInput(l.name, (v) => renameLayer(index, v.trim())),
    ),
  );
  props.append(
    row(
      '合成',
      '覆蓋：依權重取代下面的動作；疊加：加在下面的動作上（片段和第一格的差值，例如呼吸、受傷抖動）',
      selectInput(
        [
          ['override', '覆蓋'],
          ['additive', '疊加'],
        ],
        l.mode ?? 'override',
        (v) =>
          change(() => {
            if (v === 'additive') l.mode = 'additive';
            else delete l.mode;
          }),
      ),
    ),
  );
  props.append(
    row(
      '權重',
      '0～1：覆蓋時 0.5 是一半這層、一半下面的',
      numberInput(
        l.weight ?? 1,
        (v) =>
          change(() => {
            const w = Math.min(1, Math.max(0, v));
            if (w === 1) delete l.weight;
            else l.weight = w;
          }),
        { min: 0, max: 1, step: 0.05 },
      ),
    ),
  );
  const numberInputs = Object.entries(file.inputs).filter(([, d]) => d.type === 'number');
  props.append(
    row(
      '權重跟著',
      '權重再乘上這個數字輸入的值（0～1；例如瞄準時才舉槍）',
      selectInput(
        [['', '（不跟著）'], ...numberInputs.map(([k]): [string, string] => [k, `× ${k}`])],
        l.weightInput ?? '',
        (v) =>
          change(() => {
            if (v) l.weightInput = v;
            else delete l.weightInput;
          }),
      ),
    ),
  );
  const names = Object.keys(l.states);
  props.append(
    row(
      '一開始',
      '一開始（或重新開始時）這層的狀態',
      selectInput(names.length ? names.map((n) => [n, n]) : [['', '（還沒有狀態）']], l.initial, (v) =>
        change(() => void (l.initial = v)),
      ),
    ),
  );
  renderMaskSection(l);
  const actions = h('div', 'p-actions');
  const up = button('▲ 往下面放', () => moveLayer(index, -1), '', '先套用（被後面的圖層蓋過）');
  up.disabled = index === 1;
  const down = button('▼ 往上面放', () => moveLayer(index, 1), '', '後套用（蓋過前面的圖層）');
  down.disabled = index === (file.layers?.length ?? 0);
  actions.append(
    up,
    down,
    button('刪除圖層', () => void deleteLayer(index), 'danger'),
  );
  props.append(actions);
  const ts = section('這層的轉換');
  ts.append(
    h('div', 'p-desc', '同一個狀態有好幾個轉換同時成立時，編號小的先發生。'),
    transitionList(
      l.transitions.map((_, i) => i),
      true,
    ),
  );
  props.append(ts);
}

/** 遮罩：模型的骨架樹，勾選這層影響的骨骼 */
function renderMaskSection(l: NonNullable<AnimSMFile['layers']>[number]): void {
  const sec = section('遮罩（影響的骨骼）');
  const mask = new Set(l.mask ?? []);
  const children = l.maskChildren !== false;
  sec.append(
    h(
      'div',
      'p-desc',
      mask.size
        ? `${mask.size} 根骨骼${children ? '（包含子骨骼）' : ''}`
        : '沒有勾選：影響全身（覆蓋時會蓋過整個下面的動作）',
    ),
    checkbox('包含子骨骼（勾上臂就包含前臂、手）', children, (v) =>
      change(() => {
        if (v) delete l.maskChildren;
        else l.maskChildren = false;
      }),
    ),
  );
  const setMask = (next: Set<string>) =>
    change(() => {
      if (next.size) l.mask = [...next];
      else delete l.mask;
    });
  if (!bones.length) {
    // 還沒有模型：直接打骨骼名稱
    const input = textInput([...mask].join(', '), (v) =>
      setMask(
        new Set(
          v
            .split(/[,，\s]+/)
            .map((x) => x.trim())
            .filter(Boolean),
        ),
      ),
    );
    input.placeholder = '骨骼名稱，用逗號分開';
    sec.append(row('骨骼', '選了預覽的模型之後可以從骨架勾選', input));
    props.append(sec);
    return;
  }
  // 被勾選的骨骼的子骨骼（包含子骨骼時顯示成已包含）
  const included = new Set<string>();
  if (children) {
    const byName = new Map(bones.map((b) => [b.name, b]));
    const add = (n: string) => {
      for (const c of byName.get(n)?.children ?? []) {
        included.add(c);
        add(c);
      }
    };
    for (const n of mask) add(n);
  }
  const tools = h('div', 'p-actions');
  tools.append(button('全部清除', () => setMask(new Set()), 'ghost'));
  sec.append(tools);
  const tree = h('div', 'mask-tree');
  for (const b of bones) {
    const r = h('label', `mask-row${mask.has(b.name) ? ' on' : included.has(b.name) ? ' inc' : ''}`);
    r.style.paddingLeft = `${4 + b.depth * 12}px`;
    const cb = h('input');
    cb.type = 'checkbox';
    cb.checked = mask.has(b.name) || included.has(b.name);
    cb.indeterminate = !mask.has(b.name) && included.has(b.name);
    cb.addEventListener('change', () => {
      const next = new Set(mask);
      if (mask.has(b.name)) next.delete(b.name);
      else next.add(b.name);
      setMask(next);
    });
    r.append(cb, h('span', '', b.name));
    r.title = included.has(b.name) && !mask.has(b.name) ? '已經包含在勾選的骨骼裡' : b.name;
    tree.append(r);
  }
  for (const n of mask)
    if (!bones.some((b) => b.name === n)) {
      const r = h('div', 'mask-row missing', `⚠ ${n}（模型裡沒有）`);
      tree.append(r);
    }
  sec.append(tree);
  props.append(sec);
}

function renderFileProps(): void {
  $('propsTitle').textContent = '檔案';
  props.append(head(docName ?? '未命名', '動畫狀態機'));
  props.append(
    h(
      'div',
      'p-desc',
      '方塊是「狀態」（播哪個片段、怎麼播），箭頭是「轉換」（什麼條件下換到另一個狀態）。遊戲程式只要設定輸入的值，該播哪個動作由這裡決定。',
    ),
  );
  const fileIssues = issueList(issues.filter((i) => !i.state && i.transition === undefined && !i.input));
  if (fileIssues) props.append(fileIssues);
  const names = Object.keys(g().states);
  props.append(
    row(
      '一開始',
      '一開始（或重新開始時）進入的狀態',
      selectInput(names.length ? names.map((n) => [n, n]) : [['', '（還沒有狀態）']], g().initial, (v) =>
        change(() => void (g().initial = v)),
      ),
    ),
  );
  const ms = section('全部的轉換');
  ms.append(
    h('div', 'p-desc', '同一個狀態有好幾個轉換同時成立時，編號小的先發生。'),
    transitionList(
      g().transitions.map((_, i) => i),
      true,
    ),
  );
  props.append(ms);

  const help = section('操作');
  const ul = h('div', 'p-empty');
  ul.innerHTML =
    '<ul><li>雙擊空白處：新增狀態</li><li>從方塊右邊的圓點拖到另一個方塊：新增轉換（拖回自己：重新進入自己）</li>' +
    '<li>從「任何狀態」拉出的轉換：不管在哪個狀態都會檢查（受傷、死亡）</li>' +
    '<li>雙擊方塊或 Enter：改名；Delete：刪除；⌘D：複製一份</li><li>空白鍵：播放／暫停；.：單步；R：從頭</li></ul>';
  help.append(ul);
  props.append(help);

  const use = section('在遊戲裡使用', button('複製', copyCode, 'ghost'));
  const box = h('div', 'usage');
  box.append(h('pre', '', codeText()));
  use.append(box);
  props.append(use);
}

function renderStateProps(name: string): void {
  const s = g().states[name];
  $('propsTitle').textContent = '狀態';
  props.append(head(name, g().initial === name ? '一開始的狀態' : '狀態'));
  const list = issueList(issues.filter((i) => i.state === name));
  if (list) props.append(list);
  props.append(
    row(
      '名稱',
      '程式裡用 sm.state 讀到的名稱',
      textInput(name, (v) => void renameStateTo(name, v)),
    ),
  );

  const kind = !s.blend ? 'clip' : s.blend.inputY !== undefined ? '2d' : '1d';
  props.append(
    row(
      '動作',
      '單一片段；一維混合：依一個數字輸入混合好幾個片段（走路到跑步依速度）；二維混合：依兩個數字輸入（八方向移動）',
      selectInput(
        [
          ['clip', '單一片段'],
          ['1d', '一維混合（一個輸入）'],
          ['2d', '二維混合（兩個輸入）'],
        ],
        kind,
        (v) => change(() => setStateKind(s, v as 'clip' | '1d' | '2d')),
      ),
    ),
  );
  if (s.blend) renderBlendSection(name, s.blend);
  else {
    props.append(
      row(
        '片段',
        '播放模型裡的哪個動畫片段（在 Blender 做好、匯出成 glb）',
        clipField(
          s.clip ?? '',
          (v) =>
            change(() => {
              if (v) s.clip = v;
              else delete s.clip;
            }),
          layerIdx > 0,
        ),
      ),
    );
    if (!clips) props.append(h('div', 'p-hint', '選了預覽的模型之後可以從清單選片段'));
  }
  props.append(
    row(
      '循環',
      '播完從頭再播（待機、走路、跑步）；不循環時停在最後一格（攻擊、死亡，可以搭配「播完」轉換）',
      checkbox('播完從頭再播', s.loop !== false, (v) =>
        change(() => {
          if (v) delete s.loop;
          else s.loop = false;
        }),
      ),
    ),
  );
  props.append(
    row(
      '速度',
      '播放速度（1 是原速）',
      numberInput(
        s.speed ?? 1,
        (v) =>
          change(() => {
            if (v === 1) delete s.speed;
            else s.speed = v;
          }),
        { min: 0, step: 0.05 },
      ),
      h('span', 'unit', '倍'),
    ),
  );
  const numberInputs = Object.entries(file.inputs).filter(([, d]) => d.type === 'number');
  props.append(
    row(
      '速度跟著',
      '速度再乘上這個數字輸入的值（例如跑步動畫跟著移動速度，腳步才不會滑），每幀更新',
      selectInput(
        [['', '（不跟著）'], ...numberInputs.map(([k]): [string, string] => [k, `× ${k}`])],
        s.speedInput ?? '',
        (v) =>
          change(() => {
            if (v) s.speedInput = v;
            else delete s.speedInput;
          }),
      ),
    ),
  );
  props.append(
    row(
      '淡入',
      '進入這個狀態時，和上一個動作混合的秒數（轉換上有設定時用轉換的）',
      numberInput(
        s.fade ?? 0.25,
        (v) =>
          change(() => {
            if (v === 0.25) delete s.fade;
            else s.fade = v;
          }),
        { min: 0, step: 0.05 },
      ),
      h('span', 'unit', '秒'),
    ),
  );
  const actions = h('div', 'p-actions');
  const startBtn = button('設為一開始', () => change(() => void (g().initial = name)), '', '一開始進入這個狀態');
  startBtn.disabled = g().initial === name;
  actions.append(
    startBtn,
    button('＋ 轉換到…', () => void pickTarget(name), '', '新增從這個狀態出去的轉換'),
    button('複製一份', duplicateSelected, 'ghost', '⌘/Ctrl+D'),
    button('刪除', () => void deleteSelected(), 'danger', 'Delete'),
  );
  props.append(actions);

  const out = section('出去的轉換');
  out.append(
    transitionList(
      g()
        .transitions.map((t, i) => (t.from === name ? i : -1))
        .filter((i) => i >= 0),
      false,
    ),
  );
  props.append(out);
  const anyIn = g()
    .transitions.map((t, i) => (t.from === ANY ? i : -1))
    .filter((i) => i >= 0);
  if (anyIn.length) {
    const any = section('任何狀態的轉換（這裡也會檢查）');
    any.append(transitionList(anyIn, false));
    props.append(any);
  }
  const inc = section('進來的轉換');
  inc.append(
    transitionList(
      g()
        .transitions.map((t, i) => (t.to === name && t.from !== name ? i : -1))
        .filter((i) => i >= 0),
      true,
    ),
  );
  props.append(inc);
}

/** 選片段的欄位：模型裡的片段清單；檔案裡的片段不在清單裡時也列出來；還沒有模型時是文字欄位 */
function clipField(value: string, onChange: (v: string) => void, allowNone = false): HTMLElement {
  if (!clips) return textInput(value, (v) => onChange(v.trim()));
  const options: [string, string][] = clips.map((c) => [c, c]);
  if (value && !options.some(([c]) => c === value)) options.unshift([value, `${value}（模型裡沒有）`]);
  if (allowNone) options.unshift(['', '（不播：下面的動作照常）']);
  else if (!value) options.unshift(['', '（選擇片段）']);
  return selectInput(options, value, onChange);
}

/** 第 n 個數字輸入（沒有時空字串） */
const numberInputName = (n: number) => Object.entries(file.inputs).filter(([, d]) => d.type === 'number')[n]?.[0] ?? '';

/** 換狀態的動作種類：單一片段、一維混合、二維混合（片段與位置盡量保留） */
function setStateKind(s: AnimationStateDef, kind: 'clip' | '1d' | '2d'): void {
  const b = s.blend;
  if (kind === 'clip') {
    if (!b) return;
    s.clip = b.clips[0]?.clip ?? clips?.[0] ?? '';
    delete s.blend;
    return;
  }
  if (!b) {
    const clip = s.clip || clips?.[0] || '';
    delete s.clip;
    s.blend =
      kind === '1d'
        ? { input: numberInputName(0), clips: [{ clip, at: 0 }] }
        : { input: numberInputName(0), inputY: numberInputName(1), clips: [{ clip, at: [0, 0] }] };
    return;
  }
  if (kind === '2d' && b.inputY === undefined) {
    b.inputY = numberInputName(1) === b.input ? numberInputName(0) : numberInputName(1);
    b.clips = b.clips.map((c) => ({ clip: c.clip, at: [typeof c.at === 'number' ? c.at : 0, 0] }));
  } else if (kind === '1d' && b.inputY !== undefined) {
    delete b.inputY;
    b.clips = b.clips.map((c) => ({ clip: c.clip, at: Array.isArray(c.at) ? c.at[0] : c.at }));
  }
}

/** 目前屬性面板上的混合圖（預覽時每幀更新紅點） */
let blendView: { name: string; view: BlendView } | null = null;

function renderBlendSection(name: string, b: AnimationBlendDef): void {
  const twoD = b.inputY !== undefined;
  const numberInputs = Object.entries(file.inputs).filter(([, d]) => d.type === 'number');
  const axisSelect = (value: string, onChange: (v: string) => void) =>
    selectInput(
      [
        ['', numberInputs.length ? '（選擇數字輸入）' : '（還沒有數字輸入）'],
        ...numberInputs.map(([k]): [string, string] => [k, k]),
        ...(value && !numberInputs.some(([k]) => k === value)
          ? [[value, `${value}（不是數字輸入）`] as [string, string]]
          : []),
      ],
      value,
      onChange,
    );
  const sec = section(twoD ? '二維混合' : '一維混合');
  sec.append(
    h(
      'div',
      'p-desc',
      twoD
        ? '依兩個數字輸入的值，混合最接近的幾個片段（例如 [0, 1] 往前、[1, 0] 往右、[0, 0] 待機）。'
        : '依數字輸入的值，混合位置最接近的兩個片段（例如速度 0 待機、1.5 走路、4 跑步）。',
    ),
    row(
      twoD ? '橫軸' : '輸入',
      '數字（number）輸入；在左邊新增',
      axisSelect(b.input, (v) => change(() => void (b.input = v))),
    ),
  );
  if (twoD)
    sec.append(
      row(
        '縱軸',
        '數字（number）輸入',
        axisSelect(b.inputY ?? '', (v) => change(() => void (b.inputY = v))),
      ),
    );

  const view = new BlendView({
    move: (index, at) =>
      change(() => {
        const c = b.clips[index];
        if (c) c.at = at;
      }),
    setInput: (x, y) => {
      if (b.input) preview.setInput(b.input, x);
      if (y !== null && b.inputY) preview.setInput(b.inputY, y);
    },
  });
  view.render(b);
  blendView = { name, view };
  sec.append(view.el);

  const list = h('div', 'blend-list');
  b.clips.forEach((c, i) => {
    const r = h('div', `blend-row${twoD ? ' two' : ''}`);
    const pos = twoD
      ? (['x', 'y'] as const).map((_, k) =>
          numberInput(
            Array.isArray(c.at) ? c.at[k] : 0,
            (v) =>
              change(() => {
                const at: [number, number] = Array.isArray(c.at) ? [c.at[0], c.at[1]] : [0, 0];
                at[k] = v;
                c.at = at;
              }),
            { step: 0.1 },
          ),
        )
      : [numberInput(typeof c.at === 'number' ? c.at : 0, (v) => change(() => void (c.at = v)), { step: 0.1 })];
    const del = button('✕', () => change(() => void b.clips.splice(i, 1)), 'ghost', '從混合拿掉');
    r.append(
      clipField(c.clip, (v) => change(() => void (c.clip = v))),
      ...pos,
      del,
    );
    list.append(r);
  });
  const head2 = h('div', `blend-row head${twoD ? ' two' : ''}`);
  head2.append(
    h('span', '', '片段'),
    ...(twoD ? [h('span', '', 'x'), h('span', '', 'y')] : [h('span', '', '位置')]),
    h('span'),
  );
  sec.append(head2, list);
  sec.append(
    button(
      '＋ 片段',
      () =>
        change(() => {
          const used = new Set(b.clips.map((c) => c.clip));
          const clip = clips?.find((n) => !used.has(n)) ?? clips?.[0] ?? '';
          if (twoD) {
            // 放在還沒用到的方向
            const dirs: [number, number][] = [
              [0, 0],
              [0, 1],
              [1, 0],
              [-1, 0],
              [0, -1],
              [1, 1],
              [-1, 1],
              [1, -1],
              [-1, -1],
            ];
            const taken = new Set(b.clips.map((c) => String(c.at)));
            b.clips.push({ clip, at: dirs.find((d) => !taken.has(String(d))) ?? [0, 2] });
          } else {
            const xs = b.clips.map((c) => (typeof c.at === 'number' ? c.at : 0));
            b.clips.push({ clip, at: xs.length ? Math.max(...xs) + 1 : 0 });
          }
        }),
      'ghost',
      '加一個片段到混合',
    ),
  );
  props.append(sec);
}

function renameStateTo(from: string, to: string): void {
  if (change(() => renameState(g(), from, to.trim()))) select({ kind: 'state', name: to.trim() });
}

async function pickTarget(from: string): Promise<void> {
  const names = Object.keys(g().states);
  const to = await showPrompt(`從「${stateLabel(from)}」轉換到哪個狀態？（${names.join('、')}）`, '', {
    validate: (v) => (g().states[v] ? null : '沒有這個狀態'),
  });
  if (to !== null) addTransition(from, to);
}

function renderTransitionProps(index: number): void {
  const t = g().transitions[index];
  $('propsTitle').textContent = '轉換';
  props.append(head(`${stateLabel(t.from)} → ${t.to}`, `第 ${index + 1} 個`));
  props.append(h('div', 'p-desc', '下面設定的條件全部成立時，就從來源狀態換到目標狀態。'));
  const list = issueList(issues.filter((i) => i.transition === index));
  if (list) props.append(list);
  const names = Object.keys(g().states);
  props.append(
    row(
      '從',
      '來源狀態；「任何狀態」：不管目前在哪個狀態都會檢查',
      selectInput([[ANY, '任何狀態'], ...names.map((n): [string, string] => [n, n])], t.from, (v) =>
        change(() => void (t.from = v)),
      ),
    ),
  );
  props.append(
    row(
      '到',
      '目標狀態',
      selectInput(
        names.map((n) => [n, n]),
        t.to,
        (v) => change(() => void (t.to = v)),
      ),
    ),
  );

  // 條件
  const inputNames = Object.keys(file.inputs);
  const add = button(
    '＋ 條件',
    () =>
      change(() => {
        const used = new Set(t.conditions?.map((c) => c.input));
        const name = inputNames.find((n) => !used.has(n)) ?? inputNames[0];
        (t.conditions ??= []).push(defaultCondition(name));
      }),
    'ghost',
    '加上一個用輸入判斷的條件',
  );
  add.disabled = !inputNames.length;
  const cs = section('條件（全部成立才轉換）', add);
  if (!inputNames.length)
    cs.append(h('div', 'p-empty', '先在左邊新增輸入（例如 speed、grounded、attack），才能用來當條件。'));
  (t.conditions ?? []).forEach((c, ci) => cs.append(conditionRow(t, c, ci)));
  if (t.trigger) {
    const r = h('div', 'cond');
    r.append(h('span', '', `⚡${t.trigger}`), h('span', 'only', '觸發（舊寫法 trigger）'), h('span'));
    r.append(button('✕', () => change(() => void delete t.trigger), 'ghost', '拿掉'));
    cs.append(r);
  }
  props.append(cs);

  // 時間
  const ts = section('時間');
  const hasExit = t.exitTime !== undefined && t.exitTime !== null;
  const exitNum = numberInput(
    Math.round((t.exitTime ?? 1) * 100),
    (v) => change(() => void (t.exitTime = Math.max(0, v) / 100)),
    { min: 0, step: 5 },
  );
  exitNum.disabled = !hasExit;
  ts.append(
    row(
      '離開時間',
      '片段播到這個比例之後條件才算數（100% = 播完一次；循環的片段可以大於 100%，例如 200% = 播完兩次）',
      checkbox('等播到', hasExit, (v) =>
        change(() => {
          if (v) t.exitTime = 1;
          else delete t.exitTime;
        }),
      ),
      exitNum,
      h('span', 'unit', '%'),
    ),
  );
  ts.append(
    row(
      '播完',
      '不循環的片段播完時（舊寫法 onFinish；新的檔案建議用離開時間 100%）',
      checkbox('等不循環的片段播完', !!t.onFinish, (v) =>
        change(() => {
          if (v) t.onFinish = true;
          else delete t.onFinish;
        }),
      ),
    ),
  );
  const target = g().states[t.to];
  ts.append(
    row(
      '淡入',
      '和上一個動作混合的秒數（留空：用目標狀態的設定）',
      fadeInput(t, target?.fade ?? 0.25),
      h('span', 'unit', '秒'),
    ),
  );
  if (t.from === ANY)
    ts.append(
      row(
        '重新進入',
        '已經在目標狀態時也轉換（從頭播；例如連續受傷）。沒勾時在目標狀態裡不會檢查這個轉換',
        checkbox('已經在目標狀態也重新開始', !!t.allowSelf, (v) =>
          change(() => {
            if (v) t.allowSelf = true;
            else delete t.allowSelf;
          }),
        ),
      ),
    );
  props.append(ts);

  const actions = h('div', 'p-actions');
  const up = button('▲ 往前', () => moveTransition(index, -1), '', '同一個狀態的轉換，前面的先檢查');
  const down = button('▼ 往後', () => moveTransition(index, 1));
  up.disabled = index === 0;
  down.disabled = index === g().transitions.length - 1;
  actions.append(
    up,
    down,
    button('反過來', () => reverseTransition(index), 'ghost', '新增一個反方向的轉換'),
    button('複製一份', duplicateSelected, 'ghost', '⌘/Ctrl+D'),
    button('刪除', () => void deleteSelected(), 'danger', 'Delete'),
  );
  props.append(actions);
}

function fadeInput(t: AnimationTransitionDef, fallback: number): HTMLInputElement {
  const el = h('input');
  el.type = 'number';
  el.step = '0.05';
  el.min = '0';
  el.placeholder = String(fallback);
  el.value = t.fade === undefined ? '' : String(t.fade);
  el.addEventListener('change', () =>
    change(() => {
      const v = Number(el.value);
      if (el.value.trim() === '' || !Number.isFinite(v)) delete t.fade;
      else t.fade = Math.max(0, v);
    }),
  );
  return el;
}

function reverseTransition(index: number): void {
  const t = g().transitions[index];
  if (t.from === ANY) return toast('從「任何狀態」出發的轉換不能反過來', true);
  addTransition(t.to, t.from);
}

function conditionRow(t: AnimationTransitionDef, c: AnimationConditionDef, ci: number): HTMLElement {
  const r = h('div', 'cond');
  const names = Object.keys(file.inputs);
  const inputSel = selectInput(
    (names.includes(c.input) ? names : [c.input, ...names]).map((n): [string, string] => [
      n,
      file.inputs[n] ? `${n}（${TYPE_LABEL[file.inputs[n].type]}）` : `${n}（不存在）`,
    ]),
    c.input,
    (v) => change(() => void (t.conditions![ci] = defaultCondition(v))),
  );
  r.append(inputSel);
  const type = file.inputs[c.input]?.type;
  if (type === 'number') {
    r.append(
      selectInput(
        ANIMATION_CONDITION_OPS.map((op) => [op, OP_LABEL[op]]),
        c.op ?? '==',
        (v) => change(() => void (c.op = v as AnimationConditionOp)),
      ),
      numberInput(Number(c.value ?? 0), (v) => change(() => void (c.value = v)), { step: 0.1 }),
    );
  } else if (type === 'bool') {
    const want = (c.op ?? '==') === '==' ? (c.value ?? true) === true : (c.value ?? true) !== true;
    const s = selectInput(
      [
        ['true', '是'],
        ['false', '否'],
      ],
      String(want),
      (v) =>
        change(() => {
          delete c.op;
          c.value = v === 'true';
        }),
    );
    s.style.gridColumn = '2 / 4';
    r.append(s);
  } else r.append(h('span', 'only', type === 'trigger' ? '觸發時（用掉一次）' : '（輸入不存在）'));
  r.append(
    button(
      '✕',
      () =>
        change(() => {
          t.conditions!.splice(ci, 1);
          if (!t.conditions!.length) delete t.conditions;
        }),
      'ghost',
      '拿掉這個條件',
    ),
  );
  r.title = conditionText(c, file.inputs);
  return r;
}

function renderInputProps(name: string): void {
  const input = file.inputs[name];
  $('propsTitle').textContent = '輸入';
  props.append(head(name, TYPE_LABEL[input.type]));
  props.append(
    h(
      'div',
      'p-desc',
      input.type === 'trigger'
        ? `遊戲程式呼叫 play.fireTrigger(sm, '${name}') 觸發一次（只在那一幀有效，例如攻擊、跳躍）。`
        : `遊戲程式呼叫 play.setInput(sm, '${name}', 值) 設定（${input.type === 'number' ? '例如移動速度' : '例如是否在地上'}）。`,
    ),
  );
  const list = issueList(issues.filter((i) => i.input === name));
  if (list) props.append(list);
  props.append(
    row(
      '名稱',
      '',
      textInput(name, (v) => void renameInputTo(name, v)),
    ),
  );
  props.append(
    row(
      '型別',
      '數字：大小比較；開關：是或否；觸發：觸發一次就用掉',
      selectInput(
        (['number', 'bool', 'trigger'] as const).map((t) => [t, TYPE_LABEL[t]]),
        input.type,
        (v) => change(() => setInputType(file, name, v as AnimationInputType)),
      ),
    ),
  );
  if (input.type === 'number')
    props.append(
      row(
        '預設值',
        '一開始的值',
        numberInput(Number(input.default ?? 0), (v) => change(() => void (input.default = v))),
      ),
    );
  else if (input.type === 'bool')
    props.append(
      row(
        '預設值',
        '一開始的值',
        selectInput(
          [
            ['false', '否（false）'],
            ['true', '是（true）'],
          ],
          String(input.default === true),
          (v) => change(() => void (input.default = v === 'true')),
        ),
      ),
    );
  // 轉換的編號是正在看的那一層的
  const use = inputUsage(g(), name);
  const us = section(layerIdx > 0 ? `用到的地方（圖層「${curLayer()?.name}」）` : '用到的地方');
  if (use.states.length) us.append(h('div', 'p-desc', `狀態：${use.states.join('、')}`));
  us.append(transitionList(use.transitions, true));
  const others = inputUsage(file, name).layers.filter((n) => n !== curLayer()?.name);
  const base = inputUsage(layerView(0), name);
  if (layerIdx > 0 && base.transitions.length + base.states.length) others.unshift('基本');
  if (others.length) us.append(h('div', 'p-desc', `也用在：${others.join('、')}`));
  props.append(us);
  const actions = h('div', 'p-actions');
  actions.append(button('刪除', () => void deleteSelected(), 'danger', 'Delete'));
  props.append(actions);
}

function renameInputTo(from: string, to: string): void {
  if (change(() => renameInput(file, from, to.trim()))) select({ kind: 'input', name: to.trim() });
}

// ───────── 事件模式 ─────────

/** 事件模式的預覽播放位置（片段的秒數） */
let playTime = 0;

/** 片段的長度：模型裡有就用模型的，沒有時用最後一個事件之後一點 */
function clipDuration(clip: string): number {
  const info = clipInfos?.find((c) => c.name === clip);
  if (info) return info.duration;
  const list = events.clips[clip] ?? [];
  return Math.max(1, ...list.map((e) => e.time + 0.25));
}

/** 事件模式的所有片段：模型裡的，加上檔案裡有事件、模型裡沒有的 */
function clipNames(): string[] {
  const names = clipInfos?.map((c) => c.name) ?? [];
  for (const [clip, list] of Object.entries(events.clips)) if (list.length && !names.includes(clip)) names.push(clip);
  return names;
}

/**
 * 換到事件模式的某個片段（預覽改成循環播這個片段）
 * @param clip 片段名稱
 * @param sel 換過去之後選取的東西
 */
function selectClip(clip: string | null, sel: Selection = null): void {
  clipSel = clip;
  selection = validSelection(sel);
  playTime = 0;
  if (mode === 'events') {
    preview.setClip(clip);
    eventLog.replaceChildren();
  }
  renderMain();
  renderProps();
}

function renderTimeline(): void {
  const clip = clipSel;
  const index = selection?.kind === 'event' && selection.clip === clip ? selection.index : null;
  timeline.render(
    clip,
    clip ? clipDuration(clip) : 0,
    clip ? (events.clips[clip] ?? []) : [],
    index,
    issues.filter((i) => i.clip === clip),
  );
}

const clipListEl = $('clipList');
function renderClipList(): void {
  clipListEl.replaceChildren();
  const names = clipNames();
  if (!names.length) {
    clipListEl.append(
      h('div', 'p-empty', clipInfos ? '這個模型沒有動畫片段' : '在預覽上方選一個模型，這裡會列出它的動畫片段'),
    );
    return;
  }
  for (const name of names) {
    const info = clipInfos?.find((c) => c.name === name);
    const n = events.clips[name]?.length ?? 0;
    const level = issues.some((i) => i.clip === name && i.level === 'error')
      ? 'error'
      : issues.some((i) => i.clip === name)
        ? 'warn'
        : '';
    const item = h('div', `clip-item${name === clipSel ? ' selected' : ''}${level ? ` issue-${level}` : ''}`);
    item.append(
      h('span', 'name', name),
      h('span', 'meta', info ? `${fmtTime(info.duration)}s` : '模型裡沒有'),
      h('span', `count${n ? '' : ' zero'}`, String(n)),
    );
    item.title = `${name}${info ? `　${fmtTime(info.duration)} 秒` : '（預覽的模型裡沒有這個片段）'}　${n} 個事件`;
    item.addEventListener('click', () => selectClip(name));
    clipListEl.append(item);
  }
}

/** 在這個時間加一個事件（選取的片段） */
function addEventAt(time: number): void {
  const clip = clipSel;
  if (!clip) return toast('先在左邊選一個片段');
  let index = -1;
  if (change(() => void (index = addEvent(events, clip, Math.min(snapTime(time), clipDuration(clip))))))
    select({ kind: 'event', clip, index });
}

/** 事件拖到新的時間 */
function moveEvent(index: number, time: number): void {
  const clip = clipSel;
  if (!clip) return;
  const list = eventsOf(events, clip);
  const ev = list[index];
  if (!ev) return;
  let next = index;
  change(() => {
    ev.time = Math.round(time * 1000) / 1000;
    next = sortEvents(list, ev);
  });
  select({ kind: 'event', clip, index: next });
}

/** 可以清空的數字欄位（空白：拿掉這個欄位） */
function optNumberInput(
  value: number | undefined,
  onChange: (v: number | undefined) => void,
  opts: { step?: number; min?: number; max?: number; placeholder?: string; integer?: boolean } = {},
): HTMLInputElement {
  const el = h('input');
  el.type = 'number';
  el.value = value === undefined ? '' : String(value);
  el.step = String(opts.step ?? 0.1);
  el.placeholder = opts.placeholder ?? '（沒有）';
  if (opts.min !== undefined) el.min = String(opts.min);
  if (opts.max !== undefined) el.max = String(opts.max);
  el.addEventListener('change', () => {
    if (el.value.trim() === '') return onChange(undefined);
    let v = Number(el.value);
    if (!Number.isFinite(v)) {
      el.value = value === undefined ? '' : String(value);
      return;
    }
    if (opts.integer) v = Math.round(v);
    if (opts.min !== undefined) v = Math.max(opts.min, v);
    if (opts.max !== undefined) v = Math.min(opts.max, v);
    onChange(v);
  });
  return el;
}

/** 改事件的一個欄位（undefined、空字串：拿掉） */
function setEventField<K extends keyof AnimationEventDef>(
  clip: string,
  index: number,
  key: K,
  value: AnimationEventDef[K] | undefined,
): void {
  change(() => {
    const ev = events.clips[clip]?.[index];
    if (!ev) return;
    if (value === undefined || value === '') delete ev[key];
    else ev[key] = value;
  });
}

const soundList = h('datalist');
soundList.id = 'soundList';
document.body.append(soundList);
function renderSoundList(): void {
  soundList.replaceChildren(
    ...(sounds ?? []).map((s) => {
      const o = h('option');
      o.value = s;
      return o;
    }),
  );
}

function renderEventProps(clip: string, index: number): void {
  const list = events.clips[clip] ?? [];
  const ev = list[index];
  $('propsTitle').textContent = '事件';
  props.append(head(ev.name || '（沒有名稱）', `${clip} · 第 ${index + 1} 個`));
  const own = issueList(issues.filter((i) => i.clip === clip && i.event === index));
  if (own) props.append(own);

  const nameEl = textInput(ev.name, (v) => setEventField(clip, index, 'name', v.trim()));
  nameEl.placeholder = '例如 step、hit';
  props.append(row('名稱', '遊戲收到 AnimationClipEvent 時用 name 判斷是哪個事件', nameEl));

  const frame = h('span', 'unit', `第 ${Math.round(ev.time * FPS)} 格`);
  const timeEl = numberInput(
    ev.time,
    (v) => {
      const t = Math.min(Math.max(0, v), clipDuration(clip));
      let next = index;
      change(() => {
        const e = events.clips[clip][index];
        e.time = Math.round(t * 1000) / 1000;
        next = sortEvents(events.clips[clip], e);
      });
      select({ kind: 'event', clip, index: next });
      preview.seek(t);
      updatePlayBtn();
    },
    { min: 0, max: clipDuration(clip), step: Math.round((1 / FPS) * 10000) / 10000 },
  );
  props.append(
    row(
      '時間（秒）',
      `片段播到這裡時觸發（0 是開頭）；時間軸上拖曳會對齊每秒 ${FPS} 格`,
      timeEl,
      frame,
      button(
        '用播放位置',
        () => {
          const t = snapTime(playTime);
          let next = index;
          change(() => {
            const e = events.clips[clip][index];
            e.time = Math.min(t, clipDuration(clip));
            next = sortEvents(events.clips[clip], e);
          });
          select({ kind: 'event', clip, index: next });
        },
        'ghost',
        '把時間設成時間軸上紅線的位置',
      ),
    ),
  );

  const data = section('附帶的資料');
  data.append(
    h('div', 'p-desc', '都可以不填。遊戲收到的事件裡：int、float 沒填是 0，string 沒填是空字串。'),
    row(
      '整數 int',
      '例如傷害、第幾隻腳',
      optNumberInput(ev.int, (v) => setEventField(clip, index, 'int', v), { step: 1, integer: true }),
    ),
    row(
      '小數 float',
      '例如力道',
      optNumberInput(ev.float, (v) => setEventField(clip, index, 'float', v)),
    ),
    row(
      '文字 string',
      '例如 left、right、特效的名稱',
      textInput(ev.string ?? '', (v) => setEventField(clip, index, 'string', v)),
    ),
  );
  props.append(data);

  const snd = section('音效');
  const soundEl = textInput(ev.sound ?? '', (v) => setEventField(clip, index, 'sound', v.trim()));
  soundEl.setAttribute('list', 'soundList');
  soundEl.placeholder = sounds?.length ? '選或輸入 public 裡的音效' : '（public 裡沒有 .mp3／.ogg／.wav）';
  snd.append(
    h('div', 'p-desc', '遊戲裝了 AudioPlugin 時，觸發的同時在角色的位置播放。預覽時也會播。'),
    row('音效', '相對 public 的路徑，例如 sounds/step.wav', soundEl),
    row(
      '音量',
      '0～1（預設 1）',
      optNumberInput(ev.volume, (v) => setEventField(clip, index, 'volume', v), {
        min: 0,
        max: 1,
        step: 0.05,
        placeholder: '1',
      }),
      button(
        '▶ 試聽',
        () => {
          if (!ev.sound) return toast('還沒選音效');
          preview.playSound(ev.sound, ev.volume ?? 1);
        },
        'ghost',
      ),
    ),
  );
  props.append(snd);

  const tools = h('div', 'p-actions');
  tools.append(
    button('複製一份', duplicateSelected, '', '⌘D'),
    button('刪除', () => void deleteSelected(), 'danger', 'Delete'),
  );
  props.append(tools);
}

function renderClipProps(): void {
  const clip = clipSel;
  $('propsTitle').textContent = clip ? '片段' : '事件';
  props.append(head(clip ?? docName ?? '未命名', clip ? '片段的事件' : '動畫事件'));
  props.append(
    h(
      'div',
      'p-desc',
      '事件標在片段的某個時間點，播到那裡時通知遊戲（腳步聲、攻擊打中的那一格、特效）。動作本身在 Blender 做，這裡只標時間。',
    ),
  );
  if (clip) {
    const list = events.clips[clip] ?? [];
    const own = issueList(issues.filter((i) => i.clip === clip && i.event === undefined));
    if (own) props.append(own);
    const s = section(
      '事件',
      button('＋ 在播放位置', () => addEventAt(playTime), 'ghost', 'E'),
    );
    if (!list.length) s.append(h('div', 'p-empty', '還沒有事件：在時間軸上雙擊，或按「＋ 在播放位置」。'));
    const ul = h('div', 't-list');
    list.forEach((ev, i) => {
      const it = h('div', 't-item ev-item');
      it.append(h('span', 'n', `${fmtTime(ev.time)}s`), h('span', 's', eventLabel(ev)));
      it.addEventListener('click', () => {
        select({ kind: 'event', clip, index: i });
        preview.seek(ev.time);
        updatePlayBtn();
      });
      ul.append(it);
    });
    s.append(ul);
    props.append(s);
  }

  const help = section('操作');
  const ul = h('div', 'p-empty');
  ul.innerHTML =
    '<ul><li>點、拖曳時間軸：移動播放位置（預覽停在那一格）；←／→：前後一格</li>' +
    '<li>雙擊時間軸空白處、E：加事件（對齊每秒 30 格，按住 Alt 不對齊）</li>' +
    '<li>拖曳標記：改時間；Delete：刪除；⌘D：複製一份</li><li>空白鍵：播放／暫停</li></ul>';
  help.append(ul);
  props.append(help);

  const use = section('在遊戲裡使用', button('複製', copyCode, 'ghost'));
  const box = h('div', 'usage');
  box.append(h('pre', '', codeText()));
  use.append(box);
  props.append(use);
}

/** 事件觸發紀錄 */
const eventLog = $('eventLog');
function addEventLog(at: number, clip: string, name: string, time: number, str: string): void {
  const line = h('div', 'log-row');
  line.append(
    h('span', 't', at.toFixed(2)),
    h('span', '', `${clip} · ${name}${str ? `（${str}）` : ''} @${fmtTime(time)}`),
  );
  eventLog.prepend(line);
  while (eventLog.childElementCount > 60) eventLog.lastElementChild?.remove();
}

/** 換模式（狀態機／事件） */
function setMode(next: 'sm' | 'events'): void {
  if (next === 'events') stopLive();
  if (next === mode) return;
  mode = next;
  storage.set(MODE_KEY, mode);
  document.body.dataset.mode = mode;
  for (const b of document.querySelectorAll<HTMLButtonElement>('#modeSwitch button'))
    b.classList.toggle('active', b.dataset.mode === mode);
  selection = null;
  if (mode === 'events') {
    if (!clipSel || !clipNames().includes(clipSel)) clipSel = clipNames()[0] ?? null;
    preview.setClip(clipSel);
  } else {
    preview.setClip(null);
    logEl.replaceChildren();
    lastParams = '';
  }
  eventLog.replaceChildren();
  refresh();
  if (mode === 'sm') graph.fit();
}
for (const b of document.querySelectorAll<HTMLButtonElement>('#modeSwitch button'))
  b.addEventListener('click', () => setMode(b.dataset.mode as 'sm' | 'events'));

// ───────── 左：輸入與即時控制 ─────────

const inputsEl = $('inputs');
/** 即時控制的元件（每幀更新顯示的值） */
const liveControls = new Map<string, (v: number | boolean | undefined) => void>();
/** 數字輸入的滑桿範圍（只記在畫面上） */
const sliderMax = new Map<string, number>();

function renderInputs(): void {
  inputsEl.replaceChildren();
  liveControls.clear();
  lastParams = ''; // 重畫後下一幀重新填入目前的值
  const entries = Object.entries(file.inputs);
  if (!entries.length)
    inputsEl.append(
      h(
        'div',
        'in-empty',
        '輸入是遊戲程式告訴狀態機的資料（移動速度、是否在地上、攻擊…）。在下面新增，轉換的條件就能用它。',
      ),
    );
  for (const [name, def] of entries) {
    const level = issues.some((i) => i.input === name && i.level === 'error')
      ? 'error'
      : issues.some((i) => i.input === name)
        ? 'warn'
        : '';
    const sel = selection?.kind === 'input' && selection.name === name;
    const r = h('div', `in-row${sel ? ' selected' : ''}${level ? ` issue-${level}` : ''}`);
    const top = h('div', 'in-top');
    top.append(h('span', 'in-name', name), h('span', 'in-type', TYPE_LABEL[def.type]));
    r.append(top);
    r.title = '點一下編輯這個輸入；下面的控制是預覽時的值（不會存進檔案）';
    r.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.in-ctl')) return;
      select({ kind: 'input', name });
    });
    r.addEventListener('dblclick', (e) => {
      if (!(e.target as HTMLElement).closest('.in-ctl')) void promptRenameInput(name);
    });
    const ctl = h('div', 'in-ctl');
    if (def.type === 'number') {
      const max = sliderMax.get(name) ?? Math.max(1, Math.abs(Number(def.default ?? 0)) * 2, 10);
      const range = h('input');
      range.type = 'range';
      range.min = '0';
      range.max = String(max);
      range.step = String(max / 200);
      const num = h('input');
      num.type = 'number';
      num.step = '0.1';
      const set = (v: number) => {
        if (v > Number(range.max)) {
          sliderMax.set(name, v);
          range.max = String(v);
        }
        setInput(name, v);
      };
      range.addEventListener('input', () => {
        num.value = range.value;
        set(Number(range.value));
      });
      num.addEventListener('change', () => Number.isFinite(Number(num.value)) && set(Number(num.value)));
      ctl.append(range, num);
      liveControls.set(name, (v) => {
        const n = typeof v === 'number' ? v : Number(def.default ?? 0);
        if (document.activeElement !== range) range.value = String(n);
        if (document.activeElement !== num) num.value = String(Math.round(n * 1000) / 1000);
      });
    } else if (def.type === 'bool') {
      const box = h('input');
      box.type = 'checkbox';
      const val = h('span', 'val');
      box.addEventListener('change', () => setInput(name, box.checked));
      const lab = h('label', 'p-check');
      lab.append(box, val);
      ctl.append(lab);
      liveControls.set(name, (v) => {
        const b = typeof v === 'boolean' ? v : def.default === true;
        box.checked = b;
        val.textContent = b ? 'true' : 'false';
      });
    } else {
      const b = h('button', '', '⚡ 觸發');
      b.title = `play.fireTrigger(sm, '${name}')`;
      b.addEventListener('click', () => {
        if (live) postDebug({ type: 'trigger', ...live, name });
        else preview.fireTrigger(name);
        b.classList.add('fired');
        setTimeout(() => b.classList.remove('fired'), 250);
      });
      ctl.append(b);
    }
    r.append(ctl);
    inputsEl.append(r);
  }
}

const newInputName = $<HTMLInputElement>('newInputName');
const newInputType = $<HTMLSelectElement>('newInputType');
function addInputFromForm(): void {
  const name = newInputName.value.trim();
  if (!name) return newInputName.focus();
  if (addInput(name, newInputType.value as AnimationInputType)) {
    newInputName.value = '';
    select({ kind: 'input', name });
  }
}
$('addInputBtn').addEventListener('click', addInputFromForm);
newInputName.addEventListener('keydown', (e) => e.key === 'Enter' && addInputFromForm());

// ───────── 左下：狀態變化紀錄 ─────────

const logEl = $('log');
function addLog(time: number, from: string | null, to: string, transition: number | null, layer = 0): void {
  const r = h('div', 'log-row');
  const lname = layer > 0 ? `［${file.layers?.[layer - 1]?.name ?? layer}］` : '';
  r.append(h('span', 't', `${time.toFixed(2)}s`), h('span', '', `${lname}${from === null ? '開始' : from} → ${to}`));
  const view = layerView(layer);
  const t = transition === null ? null : view.transitions[transition];
  r.append(
    h(
      'span',
      'why',
      transition === null ? '一開始的狀態' : `${transition + 1}. ${t ? transitionText(t, file.inputs) : ''}`,
    ),
  );
  r.title = '點一下選取';
  r.addEventListener('click', () => {
    if (layer !== layerIdx) setLayer(layer);
    select(
      transition === null || !layerView(layer).transitions[transition]
        ? { kind: 'state', name: to }
        : { kind: 'transition', index: transition },
    );
  });
  logEl.prepend(r);
  while (logEl.childElementCount > 200) logEl.lastElementChild?.remove();
}
$('clearLogBtn').addEventListener('click', () => logEl.replaceChildren());

// ───────── 預覽 ─────────

const viewMsg = $('viewMsg');
let modelError: string | null = null;
let defError: string | null = null;
function showViewMsg(): void {
  const msg =
    defError && mode === 'sm'
      ? `定義有錯誤，預覽用上一次正確的內容：${defError}`
      : modelError
        ? `模型載入失敗：${modelError}`
        : !file.editor?.model
          ? '在上面選一個預覽用的模型（專案 public 裡的 .glb，或內建的士兵）'
          : null;
  viewMsg.hidden = !msg;
  viewMsg.textContent = msg ?? '';
  viewMsg.className = `view-msg ${(defError && mode === 'sm') || modelError ? 'error' : 'info'}`;
}

preview.onModel = (list, error) => {
  clipInfos = list;
  clips = list?.map((c) => c.name) ?? null;
  modelError = error;
  bones = list ? preview.skeleton() : [];
  // 事件模式：還沒選片段（或模型裡沒有）時選第一個
  if (mode === 'events' && (!clipSel || !clipNames().includes(clipSel))) {
    clipSel = clipNames()[0] ?? null;
    selection = null;
  }
  if (mode === 'events') preview.setClip(clipSel);
  showViewMsg();
  refresh(true);
  renderProps();
};
preview.onError = (message) => {
  defError = message;
  showViewMsg();
};
let fired: number | null = null;
let firedTimer = 0;
preview.onChange = (change) => {
  if (!live) showChange(change);
};
/** 換了狀態（預覽的，或連到的遊戲的） */
function showChange({ time, from, to, transition, layer }: AnimDebugChange): void {
  if (mode !== 'sm') return;
  addLog(time, from, to, transition, layer);
  if (layer !== layerIdx) return;
  fired = transition;
  clearTimeout(firedTimer);
  firedTimer = window.setTimeout(() => {
    fired = null;
    if (live && lastFrame) showFrame(lastFrame); // 遊戲暫停時不會再送狀態來
  }, 900);
}
preview.onEvent = ({ at, clip, name, time, string }) => {
  addEventLog(at, clip, name, time, string);
  if (mode === 'events' && clip === clipSel) {
    const list = events.clips[clip] ?? [];
    const i = list.findIndex((e) => e.name === name && Math.abs(e.time - time) < 1e-6);
    if (i >= 0) timeline.flash(i);
  }
};
const liveState = $('liveState');
preview.onFrame = (frame) => {
  if (!live) showFrame(frame);
};
/** 顯示這一刻的狀態（預覽的，或連到的遊戲的） */
function showFrame({ state, clip, time, duration, progress, params, speed, layers }: AnimDebugFrame): void {
  if (mode === 'events') {
    if (clip && clip === clipSel) {
      playTime = time;
      timeline.setTime(time);
    }
    liveState.textContent = clip ? `● ${clip}  ${fmtTime(time)} / ${fmtTime(duration)}s` : '';
    return;
  }
  const cur = layerIdx > 0 ? layers.find((l) => l.name === curLayer()?.name) : null;
  if (layerIdx > 0) graph.setLive(cur?.state ?? null, fired, cur?.progress ?? 0);
  else graph.setLive(state, fired, progress);
  if (blendView) {
    const b = g().states[blendView.name]?.blend;
    if (b) {
      const v = (k: string | undefined) => (k ? (params[k] as number | undefined) : undefined);
      blendView.view.setLive(v(b.input) ?? 0, b.inputY !== undefined ? (v(b.inputY) ?? 0) : undefined);
    }
  }
  const layerText = layers
    .map((l) => `［${l.name}］${l.state ?? '—'}${l.weight < 1 ? ` ${Math.round(l.weight * 100)}%` : ''}`)
    .join(' ');
  liveState.textContent = state ? `● ${state}  ×${speed.toFixed(2)}${layerText ? `  ${layerText}` : ''}` : '';
  const key = JSON.stringify(params);
  if (key !== lastParams) {
    lastParams = key;
    for (const [name, set] of liveControls) set(params[name] as number | boolean | undefined);
  }
}

// ───────── 連到遊戲（即時除錯） ─────────

/** 每個開著的遊戲：代號 → 裡面的狀態機 */
const games = new Map<string, { title: string; list: DebugListItem[] }>();
/** 正在看的角色 */
let live: LiveTarget | null = null;
let lastFrame: AnimDebugFrame | null = null;
/** 要連、但清單裡還沒有的角色（網址的 ?live=、檢查器指定的）：遊戲回報時再連 */
let wanted = parseLive(new URLSearchParams(location.search).get('live'));
/** 檔案清單讀好了才能打開角色用的檔案 */
let started = false;
const liveSelect = $<HTMLSelectElement>('liveSelect');
const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(ANIM_DEBUG_CHANNEL) : null;
const postDebug = (m: AnimDebugMessage) => channel?.postMessage(m);

/** 左邊的控制：連到遊戲時改遊戲裡的值 */
function setInput(name: string, value: number | boolean): void {
  if (live) postDebug({ type: 'input', ...live, name, value });
  else preview.setInput(name, value);
}

function renderLiveSelect(): void {
  const none = h('option', '', live ? '■ 中斷連線（回到預覽）' : '連到遊戲…');
  none.value = '';
  liveSelect.replaceChildren(none);
  let count = 0;
  for (const [game, info] of games) {
    if (!info.list.length) continue;
    const group = h('optgroup');
    group.label = info.title || '遊戲';
    for (const m of info.list) {
      const o = h('option', '', `${m.name || '（沒有名稱）'} #${m.entity}　${m.src || '（程式設定的狀態機）'}`);
      o.value = liveKey({ game, entity: m.entity });
      group.append(o);
      count++;
    }
    liveSelect.append(group);
  }
  if (!count) {
    const o = h('option', '', '（沒有開著的遊戲：在同一個瀏覽器打開遊戲）');
    o.disabled = true;
    liveSelect.append(o);
  }
  liveSelect.value = live ? liveKey(live) : '';
  liveSelect.classList.toggle('on', live !== null);
  $('graph').classList.toggle('live', live !== null);
  for (const id of ['playBtn', 'stepBtn', 'restartBtn']) $<HTMLButtonElement>(id).disabled = live !== null;
}

function stopLive(message?: string): void {
  if (!live) return;
  live = lastFrame = null;
  postDebug({ type: 'unwatch' });
  fired = null;
  lastParams = '';
  graph.setLive(null, null, 0);
  liveState.textContent = '';
  if (!embedded) preview.play();
  updatePlayBtn();
  renderLiveSelect();
  if (message) toast(message);
}

async function startLive(game: string, entity: number): Promise<void> {
  const info = games.get(game)?.list.find((m) => m.entity === entity);
  if (!info || !started) {
    wanted = { game, entity };
    postDebug({ type: 'hello' });
    return;
  }
  wanted = null;
  // 角色用的是狀態機檔案：打開那個檔案；不是檔案時遊戲會把定義送過來（definition）
  const name = /^\/?anims\/([^/]+)\.animsm\.json$/.exec(info.src)?.[1];
  if (name !== docName || !name) {
    if (!(await confirmDiscard())) return renderLiveSelect();
    if (name) {
      await openFile(name);
      if (docName !== name) return renderLiveSelect(); // 讀不到
    }
  }
  if (info.src && !name) toast(`${info.src} 不在 public/anims 裡，圖上只顯示對得上的狀態`, true);
  if (mode !== 'sm') setMode('sm');
  preview.pause();
  updatePlayBtn();
  live = { game, entity };
  lastFrame = null;
  fired = null;
  lastParams = '';
  logEl.replaceChildren();
  graph.setLive(null, null, 0);
  postDebug({ type: 'watch', game, entity });
  renderLiveSelect();
  if (!embedded) toast(`已連到 ${info.name || `#${entity}`}：左邊的輸入改的是遊戲裡的值`);
}

if (channel) {
  channel.onmessage = (ev: MessageEvent<AnimDebugMessage>) => {
    const msg = ev.data;
    if (msg.type === 'machines') {
      if (msg.url === location.pathname) return; // 動畫編輯器自己的預覽
      games.set(msg.game, { title: msg.title, list: msg.list });
      if (live?.game === msg.game && !msg.list.some((m) => m.entity === live!.entity)) stopLive('連線的角色已經不在了');
      renderLiveSelect();
      if (wanted?.game === msg.game && msg.list.some((m) => m.entity === wanted!.entity))
        void startLive(wanted.game, wanted.entity);
      return;
    }
    if (msg.type === 'bye') {
      games.delete(msg.game);
      if (live?.game === msg.game) stopLive('遊戲關掉或重新整理了');
      return renderLiveSelect();
    }
    if (!('game' in msg) || !live || msg.game !== live.game || msg.entity !== live.entity) return;
    if (msg.type === 'state') {
      lastFrame = msg.frame;
      showFrame(msg.frame);
    } else if (msg.type === 'change') showChange(msg.change);
    else if (msg.type === 'definition') {
      // 程式寫的狀態機：當成還沒存的新檔案顯示
      loadDoc({ ...newFile(), editor: undefined, ...msg.definition, inputs: msg.definition.inputs ?? {} }, null, null);
      smOnDisk = false;
    }
  };
  window.addEventListener('beforeunload', () => live && postDebug({ type: 'unwatch' }));
}
liveSelect.addEventListener('mousedown', () => postDebug({ type: 'hello' }));
liveSelect.addEventListener('change', () => {
  const t = parseLive(liveSelect.value);
  if (!t) return stopLive('已中斷連線');
  void startLive(t.game, t.entity);
});

const modelSelect = $<HTMLSelectElement>('modelSelect');
/**
 * 內建的預覽模型（專案裡還沒有模型時也能試）：檔案裡存 builtin:Soldier，不存開發伺服器的路徑，
 * 遊戲不會去讀它（editor.model 只給編輯器用）
 */
const BUILTIN_MODEL = 'builtin:Soldier';
/** 檔案裡的模型 → 預覽用的網址 */
const modelUrl = (m: string) => (m === BUILTIN_MODEL ? soldierUrl : m);

function renderModelSelect(): void {
  modelSelect.replaceChildren();
  const cur = file.editor?.model ?? '';
  const none = h('option', '', models.length ? '（預覽的模型）' : '（public 裡沒有 .glb）');
  none.value = '';
  modelSelect.append(none);
  const builtin = h('option', '', '內建：士兵（Idle、Walk、Run、TPose）');
  builtin.value = BUILTIN_MODEL;
  modelSelect.append(builtin);
  const list = cur && cur !== BUILTIN_MODEL && !models.includes(cur) ? [cur, ...models] : models;
  for (const m of list) {
    const o = h('option', '', models.includes(m) ? m : `${m}（找不到）`);
    o.value = m;
    modelSelect.append(o);
  }
  modelSelect.value = cur;
}
function applyModel(): void {
  const url = modelUrl(file.editor?.model ?? '');
  if (!url) {
    clips = null;
    clipInfos = null;
  }
  modelError = null;
  preview.setModel(url);
  logEl.replaceChildren();
  eventLog.replaceChildren();
  showViewMsg();
}
modelSelect.addEventListener('change', () => {
  change(() => {
    file.editor ??= {};
    if (modelSelect.value) file.editor.model = modelSelect.value;
    else delete file.editor.model;
  });
  applyModel();
});

const playBtn = $<HTMLButtonElement>('playBtn');
function updatePlayBtn(): void {
  playBtn.textContent = preview.isPlaying ? '⏸ 暫停' : '▶ 播放';
}
function togglePlay(): void {
  if (live || embedded) return;
  if (preview.isPlaying) preview.pause();
  else preview.play();
  updatePlayBtn();
}
function step(): void {
  if (live || embedded) return;
  preview.step();
  updatePlayBtn();
}
/** 事件模式：播放位置前後移一格 */
function stepFrame(dir: -1 | 1): void {
  if (!clipSel) return;
  const d = clipDuration(clipSel);
  const t = Math.min(d, Math.max(0, snapTime(playTime) + dir / FPS));
  preview.seek(t);
  updatePlayBtn();
}
function restartPreview(): void {
  if (live) return; // 圖與紀錄是遊戲的
  preview.restart();
  logEl.replaceChildren();
  eventLog.replaceChildren();
  lastParams = '';
}
playBtn.addEventListener('click', togglePlay);
$('stepBtn').addEventListener('click', step);
$('restartBtn').addEventListener('click', restartPreview);
$<HTMLSelectElement>('speedSelect').addEventListener('change', (e) => {
  preview.speed = Number((e.target as HTMLSelectElement).value);
  saveView();
});
$('frameBtn').addEventListener('click', () => preview.frameModel());
// 根骨骼位移（只影響預覽；遊戲裡在 Animator 的 rootMotion 設定）
const ROOT_MOTION_KEY = 'hero-anim-editor/root-motion';
function setRootMotion(on: boolean): void {
  preview.setRootMotion(on);
  $('rootMotionBtn').classList.toggle('on', on);
  localStorage.setItem(ROOT_MOTION_KEY, on ? '1' : '0');
}
$('rootMotionBtn').addEventListener('click', () => setRootMotion(!$('rootMotionBtn').classList.contains('on')));
setRootMotion(localStorage.getItem(ROOT_MOTION_KEY) === '1');
$('fitBtn').addEventListener('click', () => graph.fit());
$('addStateBtn').addEventListener('click', () => addState());
$('addEventBtn').addEventListener('click', () => addEventAt(playTime));
$('clearEvLogBtn').addEventListener('click', () => eventLog.replaceChildren());

// 預覽高度
const viewWrap = $('viewWrap');
$('splitter').addEventListener('pointerdown', (e) => {
  const center = $('center').getBoundingClientRect();
  const el = e.currentTarget as HTMLElement;
  el.setPointerCapture(e.pointerId);
  const moveFn = (ev: PointerEvent) => {
    const h2 = Math.min(center.height - 140, Math.max(120, center.bottom - ev.clientY));
    viewWrap.style.setProperty('--view-h', `${h2}px`);
  };
  const up = () => {
    el.removeEventListener('pointermove', moveFn);
    el.removeEventListener('pointerup', up);
    saveView();
  };
  el.addEventListener('pointermove', moveFn);
  el.addEventListener('pointerup', up);
});
function saveView(): void {
  storage.setJson(VIEW_KEY, {
    height: viewWrap.style.getPropertyValue('--view-h'),
    speed: $<HTMLSelectElement>('speedSelect').value,
  });
}
{
  const v = storage.getJson<{ height?: string; speed?: string }>(VIEW_KEY, {});
  if (v.height) viewWrap.style.setProperty('--view-h', v.height);
  if (v.speed) {
    $<HTMLSelectElement>('speedSelect').value = v.speed;
    preview.speed = Number(v.speed) || 1;
  }
}

// ───────── 檔案 ─────────
// 一個名稱兩個檔案：soldier.animsm.json（狀態機）、soldier.animev.json（事件），一起開、一起存

/** 使用者輸入的名稱 → 名稱（不合法時 null） */
const nameOf = (input: string) => {
  const f = fileNameOf(input.replace(/\.animev\.json$/, ''));
  return f ? smNameOf(f) : null;
};
const evNameOf = (file: string) => file.replace(/\.animev\.json$/, '');
/** 所有名稱（兩種檔案合起來） */
const allNames = () => [...new Set([...smNames, ...evNames])].sort();

const fileSelect = $<HTMLSelectElement>('fileSelect');
function renderFileSelect(): void {
  fileSelect.replaceChildren();
  const names = allNames();
  const head = h('option', '', names.length ? '開啟…' : '（public/anims 還沒有檔案）');
  head.value = '';
  fileSelect.append(head);
  for (const n of names) {
    const kinds = [smNames.includes(n) ? '狀態機' : '', evNames.includes(n) ? '事件' : ''].filter(Boolean).join('＋');
    const o = h('option', '', `${n}（${kinds}）`);
    o.value = n;
    fileSelect.append(o);
  }
  fileSelect.value = docName && names.includes(docName) ? docName : '';
}

async function refreshFiles(): Promise<void> {
  try {
    const [sm, ev] = await Promise.all([listAnimSMFiles(), listAnimEventsFiles()]);
    smNames = sm.map((f) => smNameOf(f.name));
    evNames = ev.map((f) => evNameOf(f.name));
  } catch (error) {
    toast(`讀不到檔案清單：${(error as Error).message}`, true);
    smNames = [];
    evNames = [];
  }
  renderFileSelect();
}

async function refreshAssets(): Promise<void> {
  try {
    [models, sounds] = await Promise.all([listModels(), listSounds()]);
  } catch {
    models = [];
    sounds = null;
  }
  renderModelSelect();
  renderSoundList();
}

/**
 * 換成新的內容
 * @param sm 狀態機（null：這個名稱還沒有狀態機檔案）
 * @param ev 事件（null：還沒有事件檔案）
 * @param name 名稱
 */
function loadDoc(sm: AnimSMFile | null, ev: AnimEventsFile | null, name: string | null): void {
  smOnDisk = sm !== null;
  evOnDisk = ev !== null;
  file = sm ?? newFile();
  events = ev ?? newEventsFile();
  // 只有事件檔案時：預覽的模型用事件檔案存的
  if (!sm && ev?.editor?.model) file.editor = { ...file.editor, model: ev.editor.model };
  docName = name;
  savedText = stringifyAnimSMFile(file);
  savedEvText = stringifyAnimEventsFile(evToSave());
  undoStack.length = 0;
  redoStack.length = 0;
  selection = null;
  if (clipSel && !clipNames().includes(clipSel)) clipSel = null;
  graph.resetView();
  renderFileSelect();
  renderModelSelect();
  restartPreview();
  applyModel();
  refresh();
  const url = new URL(location.href);
  if (name) url.searchParams.set('file', name);
  else url.searchParams.delete('file');
  url.searchParams.delete('model');
  history.replaceState(null, '', url);
}

async function openFile(name: string): Promise<void> {
  try {
    const [sm, ev] = await Promise.all([
      smNames.includes(name) ? readAnimSMFile(smFileOf(name)) : null,
      evNames.includes(name) ? readAnimEventsFile(eventsFileOf(name)) : null,
    ]);
    loadDoc(sm, ev, name);
    storage.set(LAST_FILE_KEY, name);
  } catch (error) {
    toast(`打不開 ${name}：${(error as Error).message}`, true);
    renderFileSelect();
  }
}

async function confirmDiscard(): Promise<boolean> {
  return !isDirty() || showConfirm('目前的修改還沒儲存，要放棄嗎？', { danger: true, ok: '放棄修改' });
}

async function save(): Promise<void> {
  let name = docName;
  if (!name) {
    const input = await showPrompt('名稱（存在 public/anims/名稱.animsm.json、名稱.animev.json）', '', {
      placeholder: '例如 soldier',
      validate: (v) => (nameOf(v) ? null : '只能用英數字、-、_'),
    });
    if (input === null) return;
    name = nameOf(input)!;
    if (allNames().includes(name) && !(await showConfirm(`已經有 ${name}，要覆蓋嗎？`, { danger: true, ok: '覆蓋' })))
      return;
  }
  // 有修改的才存；都沒有修改時存目前模式的那個
  const smDirty = smNeedsSave();
  const evDirty = evNeedsSave();
  const writeSm = smDirty || (!evDirty && mode === 'sm');
  const writeEv = evDirty || (!smDirty && mode === 'events');
  const errors = [...(writeSm ? allIssues() : []), ...(writeEv ? checkEvents(events, clipInfos, sounds) : [])].filter(
    (i) => i.level === 'error',
  );
  if (
    errors.length &&
    !(await showConfirm(`還有 ${errors.length} 個錯誤（遊戲載入時會失敗），仍然要儲存嗎？`, { ok: '仍然儲存' }))
  )
    return;
  try {
    const saved: string[] = [];
    if (writeSm) {
      await writeAnimSMFile(smFileOf(name), file);
      smOnDisk = true;
      savedText = stringifyAnimSMFile(file);
      saved.push(smFileOf(name));
    }
    if (writeEv) {
      const ev = evToSave();
      await writeAnimEventsFile(eventsFileOf(name), ev);
      evOnDisk = true;
      savedEvText = stringifyAnimEventsFile(ev);
      saved.push(eventsFileOf(name));
    }
    docName = name;
    storage.set(LAST_FILE_KEY, name);
    await refreshFiles();
    refreshUI();
    if (selection === null) renderProps();
    const url = new URL(location.href);
    url.searchParams.set('file', name);
    history.replaceState(null, '', url);
    toast(`已儲存 public/anims/${saved.join('、')}（執行中的遊戲會自動套用）`);
  } catch (error) {
    toast(`儲存失敗：${(error as Error).message}`, true);
  }
}

async function createFile(): Promise<void> {
  if (!(await confirmDiscard())) return;
  const input = await showPrompt('新的名稱（存在 public/anims/名稱.animsm.json、名稱.animev.json）', '', {
    placeholder: '例如 soldier',
    validate: (v) => (!nameOf(v) ? '只能用英數字、-、_' : allNames().includes(nameOf(v)!) ? '已經有這個名稱了' : null),
  });
  if (input === null) return;
  const name = nameOf(input)!;
  const next = newFile(clips?.find((c) => /idle/i.test(c)) ?? clips?.[0] ?? 'Idle');
  // 沿用目前預覽的模型
  if (file.editor?.model) next.editor!.model = file.editor.model;
  loadDoc(next, null, null);
  smOnDisk = false;
  docName = name;
  await save();
}

async function deleteFile(): Promise<void> {
  if (!docName || (!smOnDisk && !evOnDisk)) return toast('這份還沒存成檔案');
  const list = [smOnDisk ? smFileOf(docName) : '', evOnDisk ? eventsFileOf(docName) : ''].filter(Boolean);
  if (
    !(await showConfirm(`刪除 public/anims/${list.join('、')}？用到它的場景與程式會載入失敗。`, {
      danger: true,
      ok: '刪除',
    }))
  )
    return;
  try {
    if (smOnDisk) await deleteAnimSMFile(smFileOf(docName));
    if (evOnDisk) await deleteAnimEventsFile(eventsFileOf(docName));
    storage.remove(LAST_FILE_KEY);
    await refreshFiles();
    const model = file.editor?.model;
    const next = newFile();
    if (model) next.editor!.model = model;
    loadDoc(next, null, null);
    toast('已刪除');
  } catch (error) {
    toast(`刪除失敗：${(error as Error).message}`, true);
  }
}

function codeText(): string {
  const name = docName ?? '名稱';
  return mode === 'sm'
    ? usageCode(file, `anims/${smFileOf(name)}`, file.editor?.model === BUILTIN_MODEL ? '' : (file.editor?.model ?? ''))
    : eventsUsageCode(events, `anims/${eventsFileOf(name)}`);
}
async function copyCode(): Promise<void> {
  try {
    await navigator.clipboard.writeText(codeText());
    toast('已複製程式碼');
  } catch {
    showAlert(codeText(), { title: '在遊戲裡使用' });
  }
}

// ───────── 工具列 ─────────

let toastTimer = 0;
function toast(message: string, error = false): void {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', error);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), error ? 4500 : 2200);
}

function refreshUI(): void {
  const doc = $('docName');
  const cur = docName ? (mode === 'sm' ? smFileOf(docName) : eventsFileOf(docName)) : null;
  doc.textContent = cur ? `anims/${cur}` : '（未儲存）';
  doc.title = docName ? `public/anims/${smFileOf(docName)}、${eventsFileOf(docName)}（一起存）` : '';
  doc.classList.toggle('dirty', isDirty());
  $<HTMLButtonElement>('undoBtn').disabled = !undoStack.length;
  $<HTMLButtonElement>('redoBtn').disabled = !redoStack.length;
  $<HTMLButtonElement>('deleteBtn').disabled = !docName || (!smOnDisk && !evOnDisk);
  const errors = issues.filter((i) => i.level === 'error').length;
  const warns = issues.length - errors;
  const ic = $('issueCount');
  ic.textContent = errors
    ? `✖ ${errors} 個錯誤${warns ? `、${warns} 個提醒` : ''}`
    : warns
      ? `⚠ ${warns} 個提醒`
      : '✓ 沒有問題';
  ic.className = `bar-label ${errors ? 'error' : warns ? 'warn' : ''}`;
  document.title = `${isDirty() ? '● ' : ''}${docName ?? '未命名'} - 動畫編輯器`;
}

$('newBtn').addEventListener('click', createFile);
$('deleteBtn').addEventListener('click', deleteFile);
$('saveBtn').addEventListener('click', save);
$('undoBtn').addEventListener('click', undo);
$('redoBtn').addEventListener('click', redo);
$('copyBtn').addEventListener('click', copyCode);
fileSelect.addEventListener('change', async () => {
  const name = fileSelect.value;
  if (!name || name === docName) return;
  if (!(await confirmDiscard())) return renderFileSelect();
  stopLive(); // 圖不再是連到的角色用的
  await openFile(name);
});
$('issueCount').addEventListener('click', () => {
  const first = issues.find((i) => i.level === 'error') ?? issues[0];
  if (!first) return;
  if (first.clip !== undefined)
    select(first.event !== undefined ? { kind: 'event', clip: first.clip, index: first.event } : null);
  else if (first.state) select({ kind: 'state', name: first.state });
  else if (first.transition !== undefined) select({ kind: 'transition', index: first.transition });
  else if (first.input) select({ kind: 'input', name: first.input });
  else select(null);
});

window.addEventListener('keydown', (e) => {
  if (dialogOpen()) return;
  const mod = e.metaKey || e.ctrlKey;
  const typing = (e.target as HTMLElement).closest?.('input, textarea, select');
  if (mod && e.key.toLowerCase() === 's') {
    e.preventDefault();
    save();
    return;
  }
  if (typing) return;
  if (mod && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
  } else if (mod && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    redo();
  } else if (mod && e.key.toLowerCase() === 'a' && mode === 'sm') {
    e.preventDefault();
    select(statesSelection(Object.keys(g().states)));
  } else if (mod && e.key.toLowerCase() === 'd') {
    e.preventDefault();
    duplicateSelected();
  } else if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    void deleteSelected();
  } else if (e.key === ' ') {
    e.preventDefault();
    togglePlay();
  } else if (e.key === '.') step();
  else if (e.key === 'r' || e.key === 'R') restartPreview();
  else if (e.key === 'Escape') select(null);
  else if (mode === 'events') {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      stepFrame(e.key === 'ArrowLeft' ? -1 : 1);
    } else if (e.key === 'e' || e.key === 'E') addEventAt(playTime);
  } else if (e.key === 'f' || e.key === 'F') graph.fit();
  else if (e.key === 'Enter' && selection?.kind === 'state') void promptRenameState(selection.name);
  else if (e.key === 'Enter' && selection?.kind === 'input') void promptRenameInput(selection.name);
});
window.addEventListener('beforeunload', (e) => {
  if (isDirty()) e.preventDefault();
});

// ───────── 開始 ─────────

document.body.dataset.mode = mode;
for (const b of document.querySelectorAll<HTMLButtonElement>('#modeSwitch button'))
  b.classList.toggle('active', b.dataset.mode === mode);
refresh();
updatePlayBtn();
await Promise.all([refreshFiles(), refreshAssets()]);
{
  const params = new URLSearchParams(location.search);
  const wantMode = params.get('mode');
  if (wantMode === 'events' || wantMode === 'sm') setMode(wantMode);
  const fromUrl = params.get('file');
  const last = storage.get(LAST_FILE_KEY);
  const want = fromUrl ? nameOf(fromUrl) : last && !wanted ? nameOf(last) : null;
  if (want && allNames().includes(want)) await openFile(want);
  else {
    if (fromUrl) toast(`找不到 public/anims/${fromUrl}.animsm.json`, true);
    // 沒有檔案時：用網址的 model 或第一個模型預覽（專案裡沒有模型時用內建的士兵）
    const model = params.get('model') ?? models[0] ?? BUILTIN_MODEL;
    if (model) {
      file.editor ??= {};
      file.editor.model = model;
      savedText = stringifyAnimSMFile(file);
      renderModelSelect();
      applyModel();
    }
  }
  // 從 3D 場景編輯器打開時可以指定預覽的模型（不改檔案裡存的）
  const model = params.get('model');
  if (model && docName && file.editor?.model !== model) {
    file.editor ??= {};
    file.editor.model = model;
    renderModelSelect();
    applyModel();
    refreshUI();
  }
}
showViewMsg();
started = true;
renderLiveSelect();
if (wanted) void startLive(wanted.game, wanted.entity);
else postDebug({ type: 'hello' });
if (embedded) preview.sleep();
exposeLiveEditor({ connect: (game, entity) => void startLive(game, entity), isDirty });

// 外部改了檔案（例如在別的分頁存檔）：沒有修改時自動重新載入
if (import.meta.hot) {
  import.meta.hot.on('hero:file-changed', async (data: { path: string }) => {
    if (/\.anim(sm|ev)\.json$/.test(data.path)) await refreshFiles();
    else if (/\.(glb|gltf|mp3|ogg|wav|m4a)$/i.test(data.path)) await refreshAssets();
    if (!docName) return;
    try {
      if (data.path === `anims/${smFileOf(docName)}` && smNames.includes(docName)) {
        const next = await readAnimSMFile(smFileOf(docName));
        if (stringifyAnimSMFile(next) === savedText) return;
        if (isDirty()) return toast(`${data.path} 在別的地方被修改了（目前的修改還沒存，沒有重新載入）`, true);
        loadDoc(next, evOnDisk ? JSON.parse(savedEvText) : null, docName);
      } else if (data.path === `anims/${eventsFileOf(docName)}` && evNames.includes(docName)) {
        const next = await readAnimEventsFile(eventsFileOf(docName));
        if (stringifyAnimEventsFile(next) === savedEvText) return;
        if (isDirty()) return toast(`${data.path} 在別的地方被修改了（目前的修改還沒存，沒有重新載入）`, true);
        loadDoc(smOnDisk ? JSON.parse(savedText) : null, next, docName);
      }
    } catch {
      /* 讀不到：略過 */
    }
  });
}
