/**
 * 動畫編輯器：決定角色「什麼時候、怎麼播」哪個動作（動作本身在 Blender 做），
 * 存成 public/anims/<名稱>.animsm.json，遊戲用 <AnimationStateMachine src="…"/> 載入（src/animation/smFile.ts）。
 *
 * - 左：輸入（數字、開關、觸發）與預覽時的即時控制、狀態變化紀錄
 * - 中上：狀態圖（方塊是狀態、箭頭是轉換）；中下：用引擎本身執行的 3D 預覽
 * - 右：選取的狀態、轉換、輸入的屬性；沒有選取時是整個檔案的設定與在遊戲裡使用的程式
 */
import {
  ANIMATION_CONDITION_OPS,
  type AnimationConditionDef,
  type AnimationConditionOp,
  type AnimationInputType,
  type AnimationTransitionDef,
} from '../../animation/StateMachine';
import { type AnimSMFile, checkAnimSMName, stringifyAnimSMFile } from '../../animation/smFile';
import { dialogOpen, showAlert, showConfirm, showPrompt } from '../shared/dialog';
import { h } from '../shared/dom';
import { storage } from '../shared/storage';
import {
  type AnimSMFileInfo,
  deleteAnimSMFile,
  fileNameOf,
  listAnimSMFiles,
  listModels,
  readAnimSMFile,
  smNameOf,
  writeAnimSMFile,
} from './files';
import { GraphView, type Selection } from './graph';
import {
  ANY,
  type Issue,
  checkFile,
  conditionText,
  deleteInput,
  deleteState,
  inputUsage,
  newFile,
  renameInput,
  renameState,
  setInputType,
  transitionText,
  uniqueName,
  usageCode,
} from './model';
import { AnimPreview } from './preview';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const LAST_FILE_KEY = 'hero-anim-editor/last-file';
const VIEW_KEY = 'hero-anim-editor/view';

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

let file: AnimSMFile = newFile();
let fileName: string | null = null;
let savedText = stringifyAnimSMFile(file);
let files: AnimSMFileInfo[] = [];
let models: string[] = [];
let selection: Selection = null;
let issues: Issue[] = [];
/** 預覽模型裡的片段（還沒載入是 null） */
let clips: string[] | null = null;
/** 上次顯示在左邊控制上的輸入值（變了才更新） */
let lastParams = '';

const undoStack: string[] = [];
const redoStack: string[] = [];
const snapshot = () => JSON.stringify({ file, selection });
const isDirty = () => stringifyAnimSMFile(file) !== savedText;

const graph = new GraphView($('graph'), {
  select: (sel) => select(sel),
  moveNode: (name, x, y) => change(() => setPos(name, x, y), { keepProps: true }),
  connect: (from, to) => addTransition(from, to),
  addState: (x, y) => addState([x, y]),
  rename: (name) => promptRenameState(name),
});

const preview = new AnimPreview($('view'));

/**
 * 修改：先記錄復原，再執行 fn，之後重畫。fn 回傳文字代表失敗（顯示訊息、還原，不記錄）
 */
function change(fn: () => string | null | void, options: { keepProps?: boolean } = {}): boolean {
  const before = snapshot();
  const error = fn();
  if (typeof error === 'string') {
    file = (JSON.parse(before) as { file: AnimSMFile }).file;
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
  const s = JSON.parse(text) as { file: AnimSMFile; selection: Selection };
  file = s.file;
  selection = s.selection;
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
  if (sel.kind === 'state') return file.states[sel.name] ? sel : null;
  if (sel.kind === 'transition') return file.transitions[sel.index] ? sel : null;
  return file.inputs[sel.name] ? sel : null;
}

/** 整份重畫（keepProps：不重畫屬性面板，例如正在輸入時） */
function refresh(keepProps = false): void {
  selection = validSelection(selection);
  issues = checkFile(file, clips);
  graph.render(file, selection, issues);
  preview.setDefinition(file);
  renderInputs();
  if (!keepProps) renderProps();
  refreshUI();
}

function select(sel: Selection): void {
  selection = validSelection(sel);
  graph.render(file, selection, issues);
  renderInputs();
  renderProps();
}

function setPos(name: string, x: number, y: number): void {
  file.editor ??= {};
  file.editor.positions ??= {};
  file.editor.positions[name] = [x, y];
}

// ───────── 狀態、轉換、輸入的操作 ─────────

function addState(pos?: [number, number]): void {
  const name = uniqueName('state', Object.keys(file.states));
  // 預設用模型裡還沒用到的第一個片段
  const usedClips = new Set(Object.values(file.states).map((s) => s.clip));
  const clip = clips?.find((c) => !usedClips.has(c)) ?? clips?.[0] ?? '';
  const stateName =
    clip && !file.states[clip.toLowerCase()] && !checkAnimSMName(clip.toLowerCase()) ? clip.toLowerCase() : name;
  const ok = change(() => {
    file.states[stateName] = { clip };
    if (!file.initial || !file.states[file.initial]) file.initial = stateName;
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
    file.transitions.push(t);
    index = file.transitions.length - 1;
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
    validate: (v) => (v === name ? null : (checkAnimSMName(v) ?? (file.states[v] ? '已經有這個名稱了' : null))),
  });
  if (next === null || next === name) return;
  if (change(() => renameState(file, name, next))) select({ kind: 'state', name: next });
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
    const n = file.transitions.filter((t) => t.from === sel.name || t.to === sel.name).length;
    if (n && !(await showConfirm(`刪除狀態「${sel.name}」和連到它的 ${n} 個轉換？`, { danger: true, ok: '刪除' })))
      return;
    change(() => deleteState(file, sel.name));
  } else if (sel.kind === 'transition') {
    change(() => void file.transitions.splice(sel.index, 1));
  } else {
    const use = inputUsage(file, sel.name);
    const n = use.transitions.length + use.states.length;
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
  if (j < 0 || j >= file.transitions.length) return;
  const keep = selection?.kind === 'transition' && selection.index === index;
  change(() => {
    [file.transitions[index], file.transitions[j]] = [file.transitions[j], file.transitions[index]];
    if (keep) selection = { kind: 'transition', index: j };
  });
}

function duplicateSelected(): void {
  const sel = selection;
  if (sel?.kind === 'state') {
    const name = uniqueName(sel.name, Object.keys(file.states));
    const pos = file.editor?.positions?.[sel.name];
    if (
      change(() => {
        file.states[name] = structuredClone(file.states[sel.name]);
        if (pos) setPos(name, pos[0] + 40, pos[1] + 40);
      })
    )
      select({ kind: 'state', name });
  } else if (sel?.kind === 'transition') {
    let index = -1;
    if (
      change(() => {
        file.transitions.splice(sel.index + 1, 0, structuredClone(file.transitions[sel.index]));
        index = sel.index + 1;
      })
    )
      select({ kind: 'transition', index });
  }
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
    const t = file.transitions[i];
    const item = h('div', 't-item');
    const ord = h('span', 'ord');
    const up = button('▲', () => moveTransition(i, -1), 'ghost', '往前（先檢查）');
    const down = button('▼', () => moveTransition(i, 1), 'ghost', '往後');
    up.disabled = i === 0;
    down.disabled = i === file.transitions.length - 1;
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
  props.replaceChildren();
  const sel = selection;
  if (sel?.kind === 'state') renderStateProps(sel.name);
  else if (sel?.kind === 'transition') renderTransitionProps(sel.index);
  else if (sel?.kind === 'input') renderInputProps(sel.name);
  else renderFileProps();
}

function head(title: string, chip: string): HTMLDivElement {
  const d = h('div', 'p-head');
  d.append(h('span', 't', title), h('span', 'chip', chip));
  return d;
}

function renderFileProps(): void {
  $('propsTitle').textContent = '檔案';
  props.append(head(fileName ? smNameOf(fileName) : '未命名', '動畫狀態機'));
  props.append(
    h(
      'div',
      'p-desc',
      '方塊是「狀態」（播哪個片段、怎麼播），箭頭是「轉換」（什麼條件下換到另一個狀態）。遊戲程式只要設定輸入的值，該播哪個動作由這裡決定。',
    ),
  );
  const fileIssues = issueList(issues.filter((i) => !i.state && i.transition === undefined && !i.input));
  if (fileIssues) props.append(fileIssues);
  const names = Object.keys(file.states);
  props.append(
    row(
      '一開始',
      '一開始（或重新開始時）進入的狀態',
      selectInput(names.length ? names.map((n) => [n, n]) : [['', '（還沒有狀態）']], file.initial, (v) =>
        change(() => void (file.initial = v)),
      ),
    ),
  );
  const ms = section('全部的轉換');
  ms.append(
    h('div', 'p-desc', '同一個狀態有好幾個轉換同時成立時，編號小的先發生。'),
    transitionList(
      file.transitions.map((_, i) => i),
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
  box.append(h('pre', '', usageCode(file, `anims/${fileName ?? '名稱.animsm.json'}`, file.editor?.model ?? '')));
  use.append(box);
  props.append(use);
}

function renderStateProps(name: string): void {
  const s = file.states[name];
  $('propsTitle').textContent = '狀態';
  props.append(head(name, file.initial === name ? '一開始的狀態' : '狀態'));
  const list = issueList(issues.filter((i) => i.state === name));
  if (list) props.append(list);
  props.append(
    row(
      '名稱',
      '程式裡用 sm.state 讀到的名稱',
      textInput(name, (v) => void renameStateTo(name, v)),
    ),
  );

  // 片段：模型裡的片段清單；檔案裡的片段不在清單裡時也列出來
  const options: [string, string][] = (clips ?? []).map((c) => [c, c]);
  if (s.clip && !options.some(([c]) => c === s.clip)) options.unshift([s.clip, `${s.clip}（模型裡沒有）`]);
  if (!s.clip) options.unshift(['', '（選擇片段）']);
  const clipField = clips
    ? selectInput(options, s.clip, (v) => change(() => void (s.clip = v)))
    : textInput(s.clip, (v) => change(() => void (s.clip = v.trim())));
  props.append(row('片段', '播放模型裡的哪個動畫片段（在 Blender 做好、匯出成 glb）', clipField));
  if (!clips) props.append(h('div', 'p-hint', '選了預覽的模型之後可以從清單選片段'));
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
  const startBtn = button('設為一開始', () => change(() => void (file.initial = name)), '', '一開始進入這個狀態');
  startBtn.disabled = file.initial === name;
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
      file.transitions.map((t, i) => (t.from === name ? i : -1)).filter((i) => i >= 0),
      false,
    ),
  );
  props.append(out);
  const anyIn = file.transitions.map((t, i) => (t.from === ANY ? i : -1)).filter((i) => i >= 0);
  if (anyIn.length) {
    const any = section('任何狀態的轉換（這裡也會檢查）');
    any.append(transitionList(anyIn, false));
    props.append(any);
  }
  const inc = section('進來的轉換');
  inc.append(
    transitionList(
      file.transitions.map((t, i) => (t.to === name && t.from !== name ? i : -1)).filter((i) => i >= 0),
      true,
    ),
  );
  props.append(inc);
}

function renameStateTo(from: string, to: string): void {
  if (change(() => renameState(file, from, to.trim()))) select({ kind: 'state', name: to.trim() });
}

async function pickTarget(from: string): Promise<void> {
  const names = Object.keys(file.states);
  const to = await showPrompt(`從「${stateLabel(from)}」轉換到哪個狀態？（${names.join('、')}）`, '', {
    validate: (v) => (file.states[v] ? null : '沒有這個狀態'),
  });
  if (to !== null) addTransition(from, to);
}

function renderTransitionProps(index: number): void {
  const t = file.transitions[index];
  $('propsTitle').textContent = '轉換';
  props.append(head(`${stateLabel(t.from)} → ${t.to}`, `第 ${index + 1} 個`));
  props.append(h('div', 'p-desc', '下面設定的條件全部成立時，就從來源狀態換到目標狀態。'));
  const list = issueList(issues.filter((i) => i.transition === index));
  if (list) props.append(list);
  const names = Object.keys(file.states);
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
  const target = file.states[t.to];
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
  down.disabled = index === file.transitions.length - 1;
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
  const t = file.transitions[index];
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
  const use = inputUsage(file, name);
  const us = section('用到的地方');
  if (use.states.length) us.append(h('div', 'p-desc', `速度跟著：${use.states.join('、')}`));
  us.append(transitionList(use.transitions, true));
  props.append(us);
  const actions = h('div', 'p-actions');
  actions.append(button('刪除', () => void deleteSelected(), 'danger', 'Delete'));
  props.append(actions);
}

function renameInputTo(from: string, to: string): void {
  if (change(() => renameInput(file, from, to.trim()))) select({ kind: 'input', name: to.trim() });
}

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
        preview.setInput(name, v);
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
      box.addEventListener('change', () => preview.setInput(name, box.checked));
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
        preview.fireTrigger(name);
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
function addLog(time: number, from: string | null, to: string, transition: number | null): void {
  const r = h('div', 'log-row');
  r.append(h('span', 't', `${time.toFixed(2)}s`), h('span', '', `${from === null ? '開始' : from} → ${to}`));
  const t = transition === null ? null : file.transitions[transition];
  r.append(
    h(
      'span',
      'why',
      transition === null ? '一開始的狀態' : `${transition + 1}. ${t ? transitionText(t, file.inputs) : ''}`,
    ),
  );
  r.title = '點一下選取';
  r.addEventListener('click', () =>
    select(
      transition === null || !file.transitions[transition]
        ? { kind: 'state', name: to }
        : { kind: 'transition', index: transition },
    ),
  );
  logEl.prepend(r);
  while (logEl.childElementCount > 200) logEl.lastElementChild?.remove();
}
$('clearLogBtn').addEventListener('click', () => logEl.replaceChildren());

// ───────── 預覽 ─────────

const viewMsg = $('viewMsg');
let modelError: string | null = null;
let defError: string | null = null;
function showViewMsg(): void {
  const msg = defError
    ? `定義有錯誤，預覽用上一次正確的內容：${defError}`
    : modelError
      ? `模型載入失敗：${modelError}`
      : !file.editor?.model
        ? '在上面選一個預覽用的模型（專案 public 裡的 .glb）'
        : null;
  viewMsg.hidden = !msg;
  viewMsg.textContent = msg ?? '';
  viewMsg.className = `view-msg ${defError || modelError ? 'error' : 'info'}`;
}

preview.onModel = (list, error) => {
  clips = list;
  modelError = error;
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
preview.onChange = ({ time, from, to, transition }) => {
  addLog(time, from, to, transition);
  fired = transition;
  clearTimeout(firedTimer);
  firedTimer = window.setTimeout(() => (fired = null), 900);
};
const liveState = $('liveState');
preview.onFrame = ({ state, progress, params, speed }) => {
  graph.setLive(state, fired, progress);
  liveState.textContent = state ? `● ${state}  ×${speed.toFixed(2)}` : '';
  const key = JSON.stringify(params);
  if (key !== lastParams) {
    lastParams = key;
    for (const [name, set] of liveControls) set(params[name] as number | boolean | undefined);
  }
};

const modelSelect = $<HTMLSelectElement>('modelSelect');
function renderModelSelect(): void {
  modelSelect.replaceChildren();
  const cur = file.editor?.model ?? '';
  const none = h('option', '', models.length ? '（預覽的模型）' : '（public 裡沒有 .glb）');
  none.value = '';
  modelSelect.append(none);
  const list = cur && !models.includes(cur) ? [cur, ...models] : models;
  for (const m of list) {
    const o = h('option', '', models.includes(m) ? m : `${m}（找不到）`);
    o.value = m;
    modelSelect.append(o);
  }
  modelSelect.value = cur;
}
function applyModel(): void {
  const url = file.editor?.model ?? '';
  if (!url) clips = null;
  modelError = null;
  preview.setModel(url);
  logEl.replaceChildren();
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
  if (preview.isPlaying) preview.pause();
  else preview.play();
  updatePlayBtn();
}
function step(): void {
  preview.step();
  updatePlayBtn();
}
function restartPreview(): void {
  preview.restart();
  logEl.replaceChildren();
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
$('fitBtn').addEventListener('click', () => graph.fit());
$('addStateBtn').addEventListener('click', () => addState());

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

const fileSelect = $<HTMLSelectElement>('fileSelect');
function renderFileSelect(): void {
  fileSelect.replaceChildren();
  const head = h('option', '', files.length ? '開啟…' : '（public/anims 還沒有檔案）');
  head.value = '';
  fileSelect.append(head);
  for (const f of files) {
    const o = h('option', '', smNameOf(f.name));
    o.value = f.name;
    fileSelect.append(o);
  }
  fileSelect.value = fileName && files.some((f) => f.name === fileName) ? fileName : '';
}

async function refreshFiles(): Promise<void> {
  try {
    files = await listAnimSMFiles();
  } catch (error) {
    toast(`讀不到檔案清單：${(error as Error).message}`, true);
    files = [];
  }
  renderFileSelect();
}

async function refreshModels(): Promise<void> {
  try {
    models = await listModels();
  } catch {
    models = [];
  }
  renderModelSelect();
}

function loadDoc(next: AnimSMFile, name: string | null): void {
  file = next;
  fileName = name;
  savedText = stringifyAnimSMFile(file);
  undoStack.length = 0;
  redoStack.length = 0;
  selection = null;
  graph.resetView();
  renderFileSelect();
  renderModelSelect();
  restartPreview();
  applyModel();
  refresh();
  const url = new URL(location.href);
  if (name) url.searchParams.set('file', smNameOf(name));
  else url.searchParams.delete('file');
  url.searchParams.delete('model');
  history.replaceState(null, '', url);
}

async function openFile(name: string): Promise<void> {
  try {
    loadDoc(await readAnimSMFile(name), name);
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
  let name = fileName;
  if (!name) {
    const input = await showPrompt('檔案名稱（存在 public/anims/名稱.animsm.json）', '', {
      placeholder: '例如 soldier',
      validate: (v) => (fileNameOf(v) ? null : '只能用英數字、-、_'),
    });
    if (input === null) return;
    name = fileNameOf(input)!;
    if (
      files.some((f) => f.name === name) &&
      !(await showConfirm(`已經有 ${name}，要覆蓋嗎？`, { danger: true, ok: '覆蓋' }))
    )
      return;
  }
  const errors = issues.filter((i) => i.level === 'error');
  if (
    errors.length &&
    !(await showConfirm(`還有 ${errors.length} 個錯誤（遊戲載入時會失敗），仍然要儲存嗎？`, { ok: '仍然儲存' }))
  )
    return;
  try {
    await writeAnimSMFile(name, file);
    fileName = name;
    savedText = stringifyAnimSMFile(file);
    storage.set(LAST_FILE_KEY, name);
    await refreshFiles();
    refreshUI();
    if (selection === null) renderProps();
    const url = new URL(location.href);
    url.searchParams.set('file', smNameOf(name));
    history.replaceState(null, '', url);
    toast(`已儲存 public/anims/${name}（執行中的遊戲會自動套用）`);
  } catch (error) {
    toast(`儲存失敗：${(error as Error).message}`, true);
  }
}

async function createFile(): Promise<void> {
  if (!(await confirmDiscard())) return;
  const input = await showPrompt('新動畫狀態機的名稱（存在 public/anims/名稱.animsm.json）', '', {
    placeholder: '例如 soldier',
    validate: (v) =>
      !fileNameOf(v) ? '只能用英數字、-、_' : files.some((f) => f.name === fileNameOf(v)) ? '已經有這個名稱了' : null,
  });
  if (input === null) return;
  const name = fileNameOf(input)!;
  const next = newFile(clips?.find((c) => /idle/i.test(c)) ?? clips?.[0] ?? 'Idle');
  // 沿用目前預覽的模型
  if (file.editor?.model) next.editor!.model = file.editor.model;
  loadDoc(next, null);
  fileName = name;
  await save();
}

async function deleteFile(): Promise<void> {
  if (!fileName) return toast('這份還沒存成檔案');
  if (
    !(await showConfirm(`刪除 public/anims/${fileName}？用到它的場景與程式會載入失敗。`, { danger: true, ok: '刪除' }))
  )
    return;
  try {
    await deleteAnimSMFile(fileName);
    storage.remove(LAST_FILE_KEY);
    await refreshFiles();
    const model = file.editor?.model;
    const next = newFile();
    if (model) next.editor!.model = model;
    loadDoc(next, null);
    toast('已刪除');
  } catch (error) {
    toast(`刪除失敗：${(error as Error).message}`, true);
  }
}

function codeText(): string {
  return usageCode(file, `anims/${fileName ?? '名稱.animsm.json'}`, file.editor?.model ?? '');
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
  doc.textContent = fileName ? `anims/${fileName}` : '（未儲存）';
  doc.classList.toggle('dirty', isDirty());
  $<HTMLButtonElement>('undoBtn').disabled = !undoStack.length;
  $<HTMLButtonElement>('redoBtn').disabled = !redoStack.length;
  $<HTMLButtonElement>('deleteBtn').disabled = !fileName;
  const errors = issues.filter((i) => i.level === 'error').length;
  const warns = issues.length - errors;
  const ic = $('issueCount');
  ic.textContent = errors
    ? `✖ ${errors} 個錯誤${warns ? `、${warns} 個提醒` : ''}`
    : warns
      ? `⚠ ${warns} 個提醒`
      : '✓ 沒有問題';
  ic.className = `bar-label ${errors ? 'error' : warns ? 'warn' : ''}`;
  document.title = `${isDirty() ? '● ' : ''}${fileName ? smNameOf(fileName) : '未命名'} - 動畫編輯器`;
}

$('newBtn').addEventListener('click', createFile);
$('deleteBtn').addEventListener('click', deleteFile);
$('saveBtn').addEventListener('click', save);
$('undoBtn').addEventListener('click', undo);
$('redoBtn').addEventListener('click', redo);
$('copyBtn').addEventListener('click', copyCode);
fileSelect.addEventListener('change', async () => {
  const name = fileSelect.value;
  if (!name || name === fileName) return;
  if (!(await confirmDiscard())) return renderFileSelect();
  await openFile(name);
});
$('issueCount').addEventListener('click', () => {
  const first = issues.find((i) => i.level === 'error') ?? issues[0];
  if (!first) return;
  if (first.state) select({ kind: 'state', name: first.state });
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
  else if (e.key === 'f' || e.key === 'F') graph.fit();
  else if (e.key === 'Enter' && selection?.kind === 'state') void promptRenameState(selection.name);
  else if (e.key === 'Enter' && selection?.kind === 'input') void promptRenameInput(selection.name);
  else if (e.key === 'Escape') select(null);
});
window.addEventListener('beforeunload', (e) => {
  if (isDirty()) e.preventDefault();
});

// ───────── 開始 ─────────

refresh();
updatePlayBtn();
await Promise.all([refreshFiles(), refreshModels()]);
{
  const params = new URLSearchParams(location.search);
  const fromUrl = params.get('file');
  const want = fromUrl ? fileNameOf(fromUrl) : storage.get(LAST_FILE_KEY);
  if (want && files.some((f) => f.name === want)) await openFile(want);
  else {
    if (fromUrl) toast(`找不到 public/anims/${fromUrl}.animsm.json`, true);
    // 沒有檔案時：用網址的 model 或第一個模型預覽
    const model = params.get('model') ?? models[0];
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
  if (model && fileName && file.editor?.model !== model) {
    file.editor ??= {};
    file.editor.model = model;
    renderModelSelect();
    applyModel();
    refreshUI();
  }
}
showViewMsg();

// 外部改了檔案（例如在別的分頁存檔）：沒有修改時自動重新載入
if (import.meta.hot) {
  import.meta.hot.on('hero:file-changed', async (data: { path: string }) => {
    if (data.path.endsWith('.animsm.json')) await refreshFiles();
    else if (/\.(glb|gltf)$/i.test(data.path)) await refreshModels();
    if (!fileName || data.path !== `anims/${fileName}`) return;
    try {
      const next = await readAnimSMFile(fileName);
      if (stringifyAnimSMFile(next) === savedText) return;
      if (isDirty()) return toast(`anims/${fileName} 在別的地方被修改了（目前的修改還沒存，沒有重新載入）`, true);
      loadDoc(next, fileName);
    } catch {
      /* 讀不到：略過 */
    }
  });
}
