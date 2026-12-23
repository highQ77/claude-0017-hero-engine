/**
 * 行為樹編輯器：做 AI 的行為樹，存成 public/ai/<名稱>.bt.json，
 * 遊戲用 loadBehaviorTree 或場景檔的 <Brain src="…"/> 載入（src/ai/btFile.ts）。
 *
 * - 左：節點清單（流程、裝飾、條件、動作、專案程式裡註冊的自訂節點）：點一下加到選取的節點，或拖到樹上
 * - 中上：樹（由上往下，子節點由左到右就是執行順序）；中下：用引擎本身執行的預覽
 * - 右：選取節點的參數、黑板欄位
 * - 執行時每個節點依這一次的結果上色（黃：執行中、綠：成功、紅：失敗、淡：這次沒執行到）
 */
import { BT_VALUE_TYPES, VALID_KEY, defaultValueOf } from '../../ai/btFile';
import { BT_DEBUG_CHANNEL, type BTDebugBrain, type BTDebugMessage } from '../../ai/btDebug';
import {
  type BTFile,
  type BTIssue,
  type BTNodeData,
  type BTParamDef,
  type BTStatus,
  type BTValueType,
  SUBTREE_TYPE,
  btNodeDefs,
  normalizeTreeUrl,
  stringifyBTFile,
  subtreeSources,
  validateBTFile,
} from '../../ai';
import { showAlert, showConfirm, showPrompt, dialogOpen } from '../shared/dialog';
import { h } from '../shared/dom';
import { type LiveTarget, exposeLiveEditor, liveKey, parseLive, setupEmbed } from '../shared/liveEditor';
import { storage } from '../shared/storage';
import { BT_NODE_MIME, type DropTarget, TreeView } from './canvas';
import {
  type BTFileInfo,
  deleteBTFile,
  fileNameOf,
  listBTFiles,
  listCustomNodes,
  readBTFile,
  treeNameOf,
  writeBTFile,
} from './files';
import {
  CATEGORY_INFO,
  EXAMPLES,
  canAcceptChild,
  categoryKey,
  cloneWithNewIds,
  createNode,
  customNodeDefs,
  defOf,
  findNode,
  formatValue,
  insert,
  keyUsage,
  keysOfType,
  move,
  newFile,
  parentOf,
  remove,
  renameKey,
  setCustomNodes,
  unwrap,
  walk,
  wrap,
} from './model';
import { BTPreview } from './preview';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const LAST_FILE_KEY = 'hero-bt-editor/last-file';
const VIEW_KEY = 'hero-bt-editor/view';

// ───────── 狀態 ─────────

let file: BTFile = newFile();
let fileName: string | null = null;
let savedText = stringifyBTFile(file);
let files: BTFileInfo[] = [];
let selected: string | null = file.root?.id ?? null;
/** 嵌在執行期檢查器裡：只看遊戲的狀態（shared/liveEditor.ts） */
const embedded = setupEmbed();
let tab: 'node' | 'board' = embedded ? 'board' : 'node';
let issues: BTIssue[] = [];
let clipboard: BTNodeData | null = null;
const breakpoints = new Set<string>();

const undoStack: string[] = [];
const redoStack: string[] = [];
const snapshot = () => JSON.stringify({ file, selected });
const isDirty = () => stringifyBTFile(file) !== savedText;

const tree = new TreeView($('tree'), {
  select: (id) => select(id),
  move: (id, to) => moveNode(id, to),
  add: (type, to) => addNode(type, to),
  rename: (id) => renameNode(id),
  toggleCollapse: (id) =>
    change(() => {
      const n = findNode(file, id);
      if (n) n.collapsed = !n.collapsed || undefined;
      if (n && !n.collapsed) delete n.collapsed;
    }),
});

const preview = new BTPreview($('view'));
preview.breakpoints = breakpoints;

/**
 * 修改：先記錄復原，再執行 fn，之後重畫。fn 回傳文字代表失敗（顯示訊息，不記錄）
 */
function change(fn: () => string | null | void, options: { keepProps?: boolean } = {}): boolean {
  const before = snapshot();
  const error = fn();
  if (typeof error === 'string') {
    file = (JSON.parse(before) as { file: BTFile }).file;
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
  const s = JSON.parse(text) as { file: BTFile; selected: string | null };
  file = s.file;
  selected = s.selected;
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

/** 整份重畫（keepProps：不重畫屬性面板，例如正在輸入時） */
function refresh(keepProps = false): void {
  if (selected && !findNode(file, selected)) selected = null;
  ensureSubtrees();
  issues = validateBTFile(file, { subtrees: subtreeOf, self: fileName ? `ai/${fileName}` : undefined });
  tree.render(file, selected, issues, breakpoints);
  preview.setFile(file);
  if (!keepProps) renderProps();
  refreshUI();
}

// ───────── 子樹 ─────────

/** 讀進來的子樹檔案：網址（ai/名稱.bt.json）→ 內容；null 代表讀不到 */
const subtreeFiles = new Map<string, BTFile | null>();
const subtreeLoading = new Set<string>();
/** 找子樹檔案（目前編輯中的檔案用編輯中的內容） */
const subtreeOf = (src: string): BTFile | undefined => {
  const u = normalizeTreeUrl(src);
  if (fileName && u === `ai/${fileName}`) return file;
  return subtreeFiles.get(u) ?? undefined;
};
preview.subtrees = subtreeOf;

/** 讀進用到的子樹（一層一層往下）；讀完後重畫 */
function ensureSubtrees(): void {
  const want = new Set<string>();
  const walkFile = (f: BTFile) => {
    for (const src of subtreeSources(f)) {
      if (want.has(src)) continue;
      want.add(src);
      const sub = subtreeFiles.get(src);
      if (sub) walkFile(sub);
    }
  };
  walkFile(file);
  for (const src of want) {
    if (subtreeFiles.has(src) || subtreeLoading.has(src)) continue;
    const m = /^ai\/([^/]+\.bt\.json)$/.exec(src);
    if (!m) {
      subtreeFiles.set(src, null);
      continue;
    }
    subtreeLoading.add(src);
    readBTFile(m[1])
      .then(
        (f) => subtreeFiles.set(src, f),
        () => subtreeFiles.set(src, null),
      )
      .finally(() => {
        subtreeLoading.delete(src);
        refresh(true);
      });
  }
}

function select(id: string | null): void {
  if (id === selected) return;
  selected = id;
  if (id) tab = 'node';
  tree.render(file, selected, issues, breakpoints);
  lastStates && tree.setStatus(lastStates);
  renderProps();
  if (id) tree.reveal(id);
}

// ───────── 節點操作 ─────────

function addNode(type: string, to?: DropTarget): void {
  let created: BTNodeData | null = null;
  const ok = change(() => {
    const node = createNode(file, type);
    created = node;
    if (to) return insert(file, node, to.parentId, to.index);
    if (!file.root) return insert(file, node, null);
    // 加到選取的節點：能放子節點就放進去，否則放在它後面；沒有選取時放進根節點
    const target = selected ? findNode(file, selected) : file.root;
    if (target && canAcceptChild(target)) return insert(file, node, target.id);
    const parent = target ? parentOf(file, target.id) : null;
    if (target && parent && canAcceptChild(parent)) {
      const i = parent.children!.findIndex((c) => c.id === target.id);
      return insert(file, node, parent.id, i + 1);
    }
    if (target === file.root && file.root) return insert(file, node, null);
    return '選取的節點放不下新的子節點：先選一個流程節點（依序執行、優先選擇…）';
  });
  if (ok && created) select((created as BTNodeData).id);
}

function moveNode(id: string, to: DropTarget): void {
  if (to.parentId === null) return;
  change(() => move(file, id, to.parentId!, to.index));
}

async function renameNode(id: string): Promise<void> {
  const n = findNode(file, id);
  if (!n) return;
  const def = defOf(n.type);
  const name = await showPrompt('節點的顯示名稱（留空用種類的名稱）', n.label ?? '', {
    placeholder: def?.title ?? n.type,
  });
  if (name === null) return;
  change(() => {
    if (name.trim()) n.label = name.trim();
    else delete n.label;
  });
}

function deleteSelected(): void {
  if (!selected) return;
  const id = selected;
  const parent = parentOf(file, id);
  change(() => remove(file, id));
  select(parent?.id ?? null);
}

function copySelected(): void {
  const n = selected ? findNode(file, selected) : null;
  if (!n) return;
  clipboard = JSON.parse(JSON.stringify(n)) as BTNodeData;
  toast(`已複製「${n.label || defOf(n.type)?.title || n.type}」`);
}

function paste(): void {
  if (!clipboard) return toast('還沒有複製任何節點');
  const copy = cloneWithNewIds(file, clipboard);
  let target: DropTarget | undefined;
  const sel = selected ? findNode(file, selected) : null;
  if (sel && canAcceptChild(sel)) target = { parentId: sel.id, index: Infinity };
  else if (sel) {
    const p = parentOf(file, sel.id);
    if (p) target = { parentId: p.id, index: p.children!.findIndex((c) => c.id === sel.id) + 1 };
  }
  const ok = change(() => (target ? insert(file, copy, target.parentId, target.index) : insert(file, copy, null)));
  if (ok) select(copy.id);
}

function duplicate(): void {
  const n = selected ? findNode(file, selected) : null;
  const p = n ? parentOf(file, n.id) : null;
  if (!n || !p) return toast('根節點不能複製一份（要先包進流程節點）');
  const copy = cloneWithNewIds(file, n);
  const ok = change(() => insert(file, copy, p.id, p.children!.findIndex((c) => c.id === n.id) + 1));
  if (ok) select(copy.id);
}

/** 和左右的兄弟交換位置 */
function shift(dir: -1 | 1): void {
  const n = selected ? findNode(file, selected) : null;
  const p = n ? parentOf(file, n.id) : null;
  if (!n || !p?.children) return;
  const i = p.children.findIndex((c) => c.id === n.id);
  const j = i + dir;
  if (j < 0 || j >= p.children.length) return;
  change(() => {
    [p.children![i], p.children![j]] = [p.children![j], p.children![i]];
  });
}

/** 方向鍵：上 = 父節點、下 = 第一個子節點、左右 = 兄弟 */
function navigate(key: string): void {
  if (!file.root) return;
  const n = selected ? findNode(file, selected) : null;
  if (!n) return select(file.root.id);
  if (key === 'ArrowUp') {
    const p = parentOf(file, n.id);
    if (p) select(p.id);
  } else if (key === 'ArrowDown') {
    if (n.collapsed) change(() => void delete n.collapsed);
    if (n.children?.length) select(n.children[0].id);
  } else {
    const p = parentOf(file, n.id);
    if (!p?.children) return;
    const i = p.children.findIndex((c) => c.id === n.id) + (key === 'ArrowLeft' ? -1 : 1);
    if (i >= 0 && i < p.children.length) select(p.children[i].id);
  }
}

function toggleBreakpoint(): void {
  if (!selected) return;
  if (breakpoints.has(selected)) breakpoints.delete(selected);
  else breakpoints.add(selected);
  refresh(false);
}

// ───────── 屬性面板 ─────────

const props = $('props');

function renderProps(): void {
  for (const b of document.querySelectorAll<HTMLButtonElement>('.tabs .tab'))
    b.classList.toggle('active', b.dataset.tab === tab);
  props.innerHTML = '';
  if (tab === 'board') return renderBoard();
  const n = selected ? findNode(file, selected) : null;
  if (!n) return renderOverview();
  renderNode(n);
}

function rowLabel(text: string, hint?: string): HTMLLabelElement {
  const l = h('label', '', text);
  if (hint) l.title = hint;
  return l;
}

function row(label: string, hint: string | undefined, ...content: HTMLElement[]): HTMLDivElement {
  const r = h('div', 'p-row');
  const f = h('div', 'p-field');
  f.append(...content);
  r.append(rowLabel(label, hint), f);
  return r;
}

function section(title: string, ...extra: HTMLElement[]): HTMLDivElement {
  const s = h('div', 'p-section');
  const t = h('div', 'p-title', title);
  if (extra.length) t.append(h('span', 'spacer'), ...extra);
  s.append(t);
  return s;
}

function numberInput(value: number, def: BTParamDef | null, onChange: (v: number) => void): HTMLInputElement {
  const input = h('input');
  input.type = 'number';
  input.value = String(value);
  if (def?.min !== undefined) input.min = String(def.min);
  if (def?.max !== undefined) input.max = String(def.max);
  input.step = String(def?.step ?? 0.1);
  input.addEventListener('change', () => {
    const v = Number(input.value);
    if (input.value.trim() === '' || !Number.isFinite(v)) {
      input.value = String(value);
      return;
    }
    onChange(def?.min !== undefined ? Math.max(def.min, def.max !== undefined ? Math.min(def.max, v) : v) : v);
  });
  return input;
}

function textInput(value: string, onChange: (v: string) => void, placeholder = ''): HTMLInputElement {
  const input = h('input');
  input.type = 'text';
  input.value = value;
  input.placeholder = placeholder;
  input.addEventListener('change', () => onChange(input.value));
  return input;
}

function selectInput(
  options: readonly (readonly [string, string])[],
  value: string,
  onChange: (v: string) => void,
): HTMLSelectElement {
  const sel = h('select');
  for (const [v, label] of options) {
    const o = h('option', '', label);
    o.value = v;
    sel.append(o);
  }
  sel.value = value;
  sel.addEventListener('change', () => onChange(sel.value));
  return sel;
}

/** 黑板欄位的下拉選單（types：只列這些型別；可以新增欄位） */
function keySelect(
  value: string,
  types: readonly BTValueType[] | undefined,
  optional: boolean,
  onChange: (v: string) => void,
): HTMLSelectElement {
  const keys = keysOfType(file, types);
  const opts: [string, string][] = [];
  if (optional || !value) opts.push(['', optional ? '（不使用）' : '（請選擇）']);
  for (const k of keys) opts.push([k, `${k}　${file.blackboard[k].type}`]);
  if (value && !keys.includes(value))
    opts.push([value, `${value}（${file.blackboard[value] ? '型別不符' : '不存在'}）`]);
  opts.push(['__new', '＋ 新增黑板欄位…']);
  const sel = selectInput(opts, value, async (v) => {
    if (v !== '__new') return onChange(v);
    sel.value = value;
    const type = types?.[0] ?? 'number';
    const name = await askKeyName(type);
    if (!name) return;
    change(() => {
      file.blackboard[name] = { type, default: defaultValueOf(type) };
    });
    onChange(name);
  });
  return sel;
}

async function askKeyName(type: BTValueType): Promise<string | null> {
  const name = await showPrompt(`新的黑板欄位名稱（型別 ${type}）`, '', {
    placeholder: '例如 target、lastSeen、points',
    validate: (v) =>
      !VALID_KEY.test(v.trim())
        ? '要是英文字母或 _ 開頭的英數字'
        : file.blackboard[v.trim()]
          ? '已經有這個欄位了'
          : null,
  });
  return name?.trim() || null;
}

/** 參數值是不是 $黑板欄位 */
const isRef = (v: unknown): v is string => typeof v === 'string' && v.startsWith('$');

/** 一個參數的輸入欄位 */
function paramRow(n: BTNodeData, key: string, def: BTParamDef): HTMLDivElement | null {
  const value = n.params?.[key] ?? def.default;
  const set = (v: unknown) =>
    change(() => {
      const params = { ...n.params };
      if (JSON.stringify(v) === JSON.stringify(def.default)) delete params[key];
      else params[key] = v;
      if (Object.keys(params).length) n.params = params;
      else delete n.params;
    });
  const unit = def.unit ? h('span', 'unit', def.unit) : null;
  const withUnit = (...els: HTMLElement[]) => (unit ? [...els, unit] : els);

  /** 模式切換（固定值／黑板…）＋ 對應的輸入 */
  const modal = (modes: [string, string][], mode: string, onMode: (m: string) => void, ...content: HTMLElement[]) => {
    const sel = selectInput(modes, mode, onMode);
    sel.classList.add('mode');
    return row(def.label, def.hint, sel, ...content);
  };
  const refTypes = (): BTValueType[] | undefined => {
    switch (def.type) {
      case 'number':
        return ['number'];
      case 'boolean':
        return ['boolean'];
      case 'string':
        return ['string'];
      case 'target':
        return ['entity'];
      case 'position':
        return ['vec3', 'entity'];
      default:
        return undefined;
    }
  };
  const refSelect = () =>
    keySelect(isRef(value) ? value.slice(1) : '', refTypes(), false, (k) => set(k ? `$${k}` : def.default));

  if (n.type === SUBTREE_TYPE && key === 'src') {
    const box = h('div', 'p-sub');
    const opts: [string, string][] = [['', '（選擇行為樹檔案）']];
    for (const f of files) if (f.name !== fileName) opts.push([`ai/${f.name}`, treeNameOf(f.name)]);
    const cur = typeof value === 'string' ? normalizeTreeUrl(value) : '';
    if (cur && !opts.some(([v]) => v === cur)) opts.push([cur, `${cur}（找不到）`]);
    const sel = selectInput(opts, cur, (v) => set(v));
    const open = h('button', '', '開啟');
    open.title = '在新分頁用行為樹編輯器打開這棵子樹';
    open.disabled = !cur.startsWith('ai/');
    open.addEventListener('click', () =>
      window.open(`/bt-editor.html?file=${encodeURIComponent(treeNameOf(cur.slice(3)))}`, '_blank'),
    );
    box.append(sel, open);
    return row(def.label, '子樹和這棵樹共用同一份黑板；子樹的黑板欄位會加進來', box);
  }
  switch (def.type) {
    case 'number':
    case 'boolean':
    case 'string': {
      const mode = isRef(value) ? 'ref' : 'value';
      const fixed =
        def.type === 'number'
          ? numberInput(typeof value === 'number' ? value : Number(def.default), def, set)
          : def.type === 'boolean'
            ? (() => {
                const c = h('input');
                c.type = 'checkbox';
                c.checked = value === true;
                c.addEventListener('change', () => set(c.checked));
                return c;
              })()
            : textInput(typeof value === 'string' && !isRef(value) ? value : '', set);
      if (def.type === 'string') return row(def.label, def.hint, fixed);
      return modal(
        [
          ['value', '固定'],
          ['ref', '黑板'],
        ],
        mode,
        (m) => set(m === 'ref' ? `$${keysOfType(file, refTypes())[0] ?? ''}` : def.default),
        ...(mode === 'ref' ? [refSelect()] : withUnit(fixed)),
      );
    }
    case 'select':
      return row(def.label, def.hint, selectInput(def.options ?? [], String(value), set));
    case 'key':
      return row(def.label, def.hint, keySelect(String(value ?? ''), def.keyTypes, !!def.optional, set));
    case 'target': {
      const mode = isRef(value) ? 'ref' : value === 'self' ? 'self' : 'name';
      return modal(
        [
          ['name', '名稱'],
          ['ref', '黑板'],
          ['self', '自己'],
        ],
        mode,
        (m) => set(m === 'ref' ? `$${keysOfType(file, ['entity'])[0] ?? ''}` : m === 'self' ? 'self' : 'Player'),
        ...(mode === 'ref' ? [refSelect()] : mode === 'name' ? [nameInput(String(value), set)] : []),
      );
    }
    case 'position': {
      const mode = isRef(value) ? 'ref' : Array.isArray(value) ? 'xyz' : 'name';
      const content =
        mode === 'ref'
          ? [refSelect()]
          : mode === 'xyz'
            ? [vecInput(value as number[], set)]
            : [nameInput(String(value), set)];
      return modal(
        [
          ['xyz', '座標'],
          ['name', '實體'],
          ['ref', '黑板'],
        ],
        mode,
        (m) =>
          set(m === 'ref' ? `$${keysOfType(file, ['vec3', 'entity'])[0] ?? ''}` : m === 'xyz' ? [0, 0, 0] : 'Player'),
        ...content,
      );
    }
    case 'value': {
      const mode = isRef(value)
        ? 'ref'
        : value === null
          ? 'null'
          : typeof value === 'number'
            ? 'number'
            : typeof value === 'boolean'
              ? 'bool'
              : Array.isArray(value)
                ? 'xyz'
                : 'text';
      const content: HTMLElement[] = [];
      if (mode === 'ref') content.push(refSelect());
      else if (mode === 'number') content.push(numberInput(value as number, null, set));
      else if (mode === 'bool')
        content.push(
          selectInput(
            [
              ['true', '是（true）'],
              ['false', '否（false）'],
            ],
            String(value),
            (v) => set(v === 'true'),
          ),
        );
      else if (mode === 'xyz') content.push(vecInput(value as number[], set));
      else if (mode === 'text') content.push(textInput(String(value), set));
      return modal(
        [
          ['number', '數字'],
          ['bool', '是非'],
          ['text', '文字'],
          ['xyz', '座標'],
          ['null', '空'],
          ['ref', '黑板'],
        ],
        mode,
        (m) =>
          set(
            m === 'ref'
              ? `$${Object.keys(file.blackboard)[0] ?? ''}`
              : m === 'number'
                ? 0
                : m === 'bool'
                  ? true
                  : m === 'xyz'
                    ? [0, 0, 0]
                    : m === 'null'
                      ? null
                      : '',
          ),
        ...content,
      );
    }
  }
  return null;
}

/** 實體名稱輸入（建議清單：Player、預覽裡的其他名稱） */
function nameInput(value: string, set: (v: string) => void): HTMLInputElement {
  const input = textInput(value, (v) => set(v.trim() || 'Player'), 'Player');
  input.setAttribute('list', 'entityNames');
  let list = document.getElementById('entityNames');
  if (!list) {
    list = h('datalist');
    list.id = 'entityNames';
    document.body.append(list);
  }
  list.innerHTML = '';
  const names = new Set(['Player']);
  walk(file.root, (n) => {
    for (const v of Object.values(n.params ?? {})) if (typeof v === 'string' && /^[A-Z]/.test(v)) names.add(v);
  });
  for (const nm of names) {
    const o = h('option');
    o.value = nm;
    list.append(o);
  }
  return input;
}

function vecInput(v: readonly number[], set: (v: number[]) => void): HTMLDivElement {
  const wrapEl = h('div', 'p-vec');
  const cur = [v[0] ?? 0, v[1] ?? 0, v[2] ?? 0];
  ['x', 'y', 'z'].forEach((axis, i) => {
    const input = h('input');
    input.type = 'number';
    input.step = '0.5';
    input.title = axis;
    input.value = String(cur[i]);
    input.addEventListener('change', () => {
      const next = [...cur];
      next[i] = Number(input.value) || 0;
      set(next);
    });
    wrapEl.append(input);
  });
  return wrapEl;
}

const WRAP_TYPES: [string, string][] = [
  ['', '包進…'],
  ['sequence', '依序執行'],
  ['reactive', '條件依序'],
  ['selector', '優先選擇'],
  ['parallel', '同時執行'],
  ['invert', '反轉'],
  ['succeed', '一定成功'],
  ['repeat', '重複'],
  ['cooldown', '冷卻'],
  ['timeout', '逾時'],
];

function renderNode(n: BTNodeData): void {
  const def = defOf(n.type);
  const cat = categoryKey(n);
  const head = h('div', `p-head cat-${cat}`);
  head.append(
    h('span', 'ic', def?.icon ?? '?'),
    h('span', 't', def?.title ?? n.type),
    h('span', 'chip', CATEGORY_INFO[cat]?.title ?? ''),
  );
  props.append(head);
  props.append(
    h(
      'div',
      'p-desc',
      def
        ? def.description || '（自訂節點）'
        : `不認識的節點種類「${n.type}」：專案程式裡沒有用 registerBTNode 註冊（或寫法掃描不到）。`,
    ),
  );
  const mine = issues.filter((i) => i.id === n.id);
  if (mine.length) {
    const ul = h('ul', 'p-issues');
    for (const i of mine) ul.append(h('li', i.level, `${i.level === 'error' ? '✖' : '⚠'} ${i.message}`));
    props.append(ul);
  }

  const basic = section('節點');
  basic.append(
    row(
      '名稱',
      '顯示在樹上的名稱（例如「看得到玩家？」）；留空用種類的名稱',
      textInput(
        n.label ?? '',
        (v) =>
          change(() => {
            if (v.trim()) n.label = v.trim();
            else delete n.label;
          }),
        def?.title ?? n.type,
      ),
    ),
  );
  const off = h('label', 'p-check');
  const offBox = h('input');
  offBox.type = 'checkbox';
  offBox.checked = !!n.disabled;
  offBox.addEventListener('change', () =>
    change(() => {
      if (offBox.checked) n.disabled = true;
      else delete n.disabled;
    }),
  );
  off.append(offBox, '停用（連同子節點都不產生，遊戲裡也是）');
  const bp = h('label', 'p-check');
  const bpBox = h('input');
  bpBox.type = 'checkbox';
  bpBox.checked = breakpoints.has(n.id);
  bpBox.addEventListener('change', () => toggleBreakpoint());
  bp.append(bpBox, '中斷點（F9）：預覽執行到這裡就暫停');
  basic.append(off, bp);
  props.append(basic);

  if (def && Object.keys(def.params).length) {
    const ps = section('參數');
    for (const [k, p] of Object.entries(def.params)) {
      const r = paramRow(n, k, p);
      if (r) ps.append(r);
    }
    props.append(ps);
  } else if (!def && n.params) {
    const ps = section('參數（不認識這個節點，只能直接看）');
    ps.append(h('div', 'bb-live', JSON.stringify(n.params)));
    props.append(ps);
  }
  if (!def?.builtin) {
    const sim = section('預覽時');
    const current = preview.stubs.get(n.id) ?? 'success';
    sim.append(
      row(
        '模擬結果',
        '自訂節點的程式在遊戲裡，預覽時用這個結果代替',
        selectInput(
          [
            ['success', '成功'],
            ['failure', '失敗'],
            ['running', '執行中'],
          ],
          current,
          (v) => {
            preview.stubs.set(n.id, v as BTStatus);
          },
        ),
      ),
    );
    props.append(sim);
  }

  const note = section('註解');
  const ta = h('textarea', 'p-comment');
  ta.value = n.comment ?? '';
  ta.placeholder = '給自己或隊友看的說明（不影響執行）';
  ta.addEventListener('change', () =>
    change(() => {
      if (ta.value.trim()) n.comment = ta.value.trim();
      else delete n.comment;
    }),
  );
  note.append(ta);
  props.append(note);

  const acts = section('操作');
  const box = h('div', 'p-actions');
  const btn = (label: string, title: string, fn: () => void, cls = '') => {
    const b = h('button', cls, label);
    b.title = title;
    b.addEventListener('click', fn);
    box.append(b);
    return b;
  };
  const wrapSel = selectInput(WRAP_TYPES, '', (v) => {
    if (!v) return;
    change(() => wrap(file, n.id, v));
  });
  wrapSel.title = '把這個節點包進一個流程或裝飾節點（例如包進「反轉」、加上「逾時」）';
  box.append(wrapSel);
  btn('拆開', '刪掉這個節點但保留子節點（放回原本的位置）', () => change(() => unwrap(file, n.id))).disabled =
    !n.children?.length;
  btn('◀', '和左邊的兄弟交換（Alt+←）', () => shift(-1));
  btn('▶', '和右邊的兄弟交換（Alt+→）', () => shift(1));
  btn('複製一份', '在右邊複製一份（⌘/Ctrl+D）', duplicate);
  btn('刪除', '刪除這個節點與子節點（Delete）', deleteSelected, 'danger');
  acts.append(box);
  props.append(acts);
}

function renderOverview(): void {
  const empty = h('div', 'p-empty');
  empty.innerHTML = `
    <p>點樹上的節點看它的參數。</p>
    <ul>
      <li>左邊的節點清單：點一下加到選取的節點下面，或拖到樹上（放在節點中間變成子節點，左、右兩側插到前、後面）</li>
      <li>拖曳節點搬移；雙擊改名稱；拖曳空白處平移、滾輪縮放</li>
      <li><kbd>↑</kbd><kbd>↓</kbd><kbd>←</kbd><kbd>→</kbd> 選父、子、兄弟節點；<kbd>Alt</kbd>+<kbd>←</kbd><kbd>→</kbd> 調整順序</li>
      <li><kbd>Delete</kbd> 刪除、<kbd>⌘C</kbd>／<kbd>⌘V</kbd> 複製貼上、<kbd>⌘D</kbd> 複製一份、<kbd>F9</kbd> 中斷點</li>
      <li><kbd>空白鍵</kbd> 執行／暫停、<kbd>.</kbd> 單步、<kbd>R</kbd> 重設、<kbd>F</kbd> 全部顯示</li>
    </ul>
    <p>子節點由左到右執行。<b>優先選擇</b>每次都從最左邊重新判斷（看到玩家會中斷巡邏）；<b>依序執行</b>會記得做到哪一步；<b>條件依序</b>每次重新檢查前面的條件，條件不成立時中斷後面的動作。</p>`;
  props.append(empty);
  props.append(usageBox());
}

function usageBox(): HTMLDivElement {
  const box = h('div', 'usage');
  const url = `ai/${fileName ?? '名稱.bt.json'}`;
  box.append('在遊戲裡使用（「複製程式碼」複製這段）：');
  box.append(h('code', '', codeFor(url)));
  return box;
}

function codeFor(url: string): string {
  return `import { Brain, loadBehaviorTree } from '@engine/ai';

const ai = await loadBehaviorTree('${url}');
// 每個角色一棵自己的樹（角色要有 SteeringAgent，找路再加 PathFollower）
world.add(enemy, Brain, { tree: ai.create(), blackboard: ai.blackboard() });

// 或在場景檔（3D 場景編輯器的「AI 大腦」元件）：
// <Brain src="${url}" />`;
}

// ───────── 黑板 ─────────

const markerColor = (key: string) => {
  const colors = ['#ffd166', '#8ecae6', '#f4a261', '#c39bd3', '#90be6d', '#ff6b9a'];
  const i = Object.entries(file.blackboard)
    .filter(([, f]) => f.type === 'vec3' || f.type === 'vec3[]')
    .findIndex(([k]) => k === key);
  return i < 0 ? '' : colors[i % colors.length];
};

let liveCells = new Map<string, HTMLElement>();

function renderBoard(): void {
  liveCells = new Map();
  const head = section('黑板欄位');
  head.append(
    h(
      'div',
      'p-desc',
      '黑板是這棵樹的記憶（每個角色一份）：節點之間共用的資料，例如巡邏點、看到的目標、最後看到的位置。參數可以選「黑板」讀這裡的值。',
    ),
  );
  props.append(head);
  const entries = Object.entries(file.blackboard);
  if (!entries.length) props.append(h('div', 'p-empty', '還沒有欄位。'));
  for (const [key, f] of entries) {
    const r = h('div', 'bb-row');
    const top = h('div', 'bb-top');
    const color = markerColor(key);
    if (color) {
      const sw = h('span', 'bb-swatch');
      sw.style.background = color;
      sw.title = '預覽裡這個顏色的標記';
      top.append(sw);
    }
    const name = textInput(key, async (v) => {
      const to = v.trim();
      if (to === key) return;
      if (!VALID_KEY.test(to) || file.blackboard[to]) {
        name.value = key;
        return toast(!VALID_KEY.test(to) ? '名稱要是英文字母或 _ 開頭的英數字' : '已經有這個欄位了', true);
      }
      change(() => renameKey(file, key, to));
    });
    name.title = '欄位名稱（改名時，用到它的節點一起改）';
    const type = selectInput(
      BT_VALUE_TYPES.map((t) => [t, t] as [string, string]),
      f.type,
      (t) =>
        change(() => {
          file.blackboard[key] = { type: t as BTValueType, default: defaultValueOf(t as BTValueType) };
        }),
    );
    type.title =
      'number 數字、boolean 是非、string 文字、vec3 位置、vec3[] 位置清單（巡邏點）、entity 實體（執行時才知道）';
    const del = h('button', 'danger del', '✕');
    del.title = '刪除這個欄位';
    del.addEventListener('click', async () => {
      const used = keyUsage(file, key);
      if (used && !(await showConfirm(`有 ${used} 個節點用到「${key}」，確定要刪除？`, { danger: true, ok: '刪除' })))
        return;
      change(() => {
        delete file.blackboard[key];
      });
    });
    top.append(name, type, del);
    r.append(top);
    r.append(defaultEditor(key, f.type, f.default));
    const meta = h('div', 'bb-meta');
    meta.append(h('span', '', `${keyUsage(file, key)} 個節點用到`));
    const live = h('span', 'bb-live', '');
    meta.append(live);
    liveCells.set(key, live);
    r.append(meta);
    props.append(r);
  }
  // 子樹帶進來的欄位（在子樹的檔案裡修改）
  const inherited: string[] = [];
  const seen = new Set<string>();
  const collect = (f: BTFile) => {
    for (const src of subtreeSources(f)) {
      if (seen.has(src)) continue;
      seen.add(src);
      const sub = subtreeOf(src);
      if (!sub) continue;
      for (const [k, fd] of Object.entries(sub.blackboard))
        if (!(k in file.blackboard)) inherited.push(`${k}（${fd.type}，${src}）`);
      collect(sub);
    }
  };
  collect(file);
  if (inherited.length) {
    const inh = section('子樹的欄位');
    inh.append(h('div', 'p-desc', `${inherited.join('、')}：和這棵樹共用，在子樹的檔案裡修改。`));
    props.append(inh);
  }
  // 新增欄位
  const add = section('新增欄位');
  const box = h('div', 'bb-add');
  const nm = h('input');
  nm.type = 'text';
  nm.placeholder = '名稱，例如 target';
  const tp = selectInput(
    BT_VALUE_TYPES.map((t) => [t, t] as [string, string]),
    'number',
    () => {},
  );
  const ok = h('button', 'primary', '新增');
  const doAdd = () => {
    const k = nm.value.trim();
    if (!VALID_KEY.test(k)) return toast('名稱要是英文字母或 _ 開頭的英數字', true);
    if (file.blackboard[k]) return toast('已經有這個欄位了', true);
    const t = tp.value as BTValueType;
    change(() => {
      file.blackboard[k] = { type: t, default: defaultValueOf(t) };
    });
  };
  ok.addEventListener('click', doAdd);
  nm.addEventListener('keydown', (e) => e.key === 'Enter' && doAdd());
  box.append(nm, tp, ok);
  add.append(box);
  props.append(add);
  updateLive();
}

function defaultEditor(key: string, type: BTValueType, value: unknown): HTMLDivElement {
  const box = h('div', 'bb-default');
  const set = (v: unknown) =>
    change(() => {
      file.blackboard[key] = { type, default: v };
    });
  const r = (label: string, ...el: HTMLElement[]) => {
    const f = h('div', 'p-field');
    f.append(h('span', 'unit', label), ...el);
    return f;
  };
  switch (type) {
    case 'number':
      box.append(r('初始值', numberInput(Number(value) || 0, null, set)));
      break;
    case 'boolean': {
      box.append(
        r(
          '初始值',
          selectInput(
            [
              ['false', '否（false）'],
              ['true', '是（true）'],
            ],
            String(value === true),
            (v) => set(v === 'true'),
          ),
        ),
      );
      break;
    }
    case 'string':
      box.append(r('初始值', textInput(String(value ?? ''), set)));
      break;
    case 'vec3': {
      if (value === null) {
        const b = h('button', '', '設定位置');
        b.addEventListener('click', () => set([0, 0, 0]));
        box.append(r('初始值：空（還沒有值）', b));
      } else {
        const clear = h('button', '', '清空');
        clear.title = '初始值改成空（例如「最後看到玩家的地方」一開始沒有值）';
        clear.addEventListener('click', () => set(null));
        box.append(r('初始值', vecInput(value as number[], set), clear));
      }
      break;
    }
    case 'vec3[]': {
      const pts = (value as number[][]) ?? [];
      pts.forEach((p, i) => {
        const line = h('div', 'bb-pt');
        line.append(h('span', 'idx', i));
        line.append(
          vecInput(p, (v) => {
            const next = pts.map((q) => [...q]);
            next[i] = v;
            set(next);
          }),
        );
        const x = h('button', '', '✕');
        x.title = '刪除這一點';
        x.addEventListener('click', () => set(pts.filter((_q, j) => j !== i)));
        line.append(x);
        box.append(line);
      });
      const addPt = h('button', '', '＋ 加一點');
      addPt.title = '加在最後一點旁邊（之後可以在預覽裡拖曳）';
      addPt.addEventListener('click', () => {
        const last = pts[pts.length - 1] ?? [0, 0, 0];
        set([...pts, [Math.min(9, last[0] + 2), 0, last[2]]]);
      });
      box.append(addPt);
      break;
    }
    case 'entity':
      box.append(h('div', 'p-desc', '執行時才知道（例如「看得到」節點把看到的實體存進來）；初始值是空。'));
      break;
  }
  return box;
}

function liveText(v: unknown, type?: BTValueType): string {
  if (type === 'entity' && typeof v === 'number') return `實體 #${v}`;
  if (v && typeof v === 'object' && 'x' in v && 'z' in v) {
    const p = v as { x: number; y: number; z: number };
    return formatValue([p.x, p.y, p.z]);
  }
  if (Array.isArray(v)) return `${v.length} 項`;
  if (typeof v === 'number' && Number.isInteger(v) === false) return formatValue(v);
  return formatValue(v);
}

function updateLive(): void {
  if (tab !== 'board') return;
  const bb = liveBlackboard ?? preview.currentBlackboard;
  for (const [k, el] of liveCells) el.textContent = k in bb ? `目前：${liveText(bb[k], file.blackboard[k]?.type)}` : '';
}

// ───────── 節點清單 ─────────

const palette = $('palette');
const search = $<HTMLInputElement>('paletteSearch');

function renderPalette(): void {
  palette.innerHTML = '';
  const q = search.value.trim().toLowerCase();
  const groups: [string, ReturnType<typeof btNodeDefs>][] = [
    ['composite', btNodeDefs().filter((d) => d.builtin && d.category === 'composite')],
    ['decorator', btNodeDefs().filter((d) => d.builtin && d.category === 'decorator')],
    ['condition', btNodeDefs().filter((d) => d.builtin && d.category === 'condition')],
    ['action', btNodeDefs().filter((d) => d.builtin && d.category === 'action')],
    ['custom', customNodeDefs()],
  ];
  for (const [cat, defs] of groups) {
    const list = defs.filter(
      (d) =>
        !q ||
        d.type.toLowerCase().includes(q) ||
        d.title.toLowerCase().includes(q) ||
        d.description.toLowerCase().includes(q),
    );
    if (!list.length && (q || cat !== 'custom')) continue;
    const g = h('div', 'pal-group');
    const title = h('div', 'pal-title');
    const dot = h('i');
    dot.style.background = CATEGORY_INFO[cat].color;
    title.append(dot, CATEGORY_INFO[cat].title);
    g.append(title);
    if (!list.length) g.append(h('div', 'pal-empty', '專案程式裡用 registerBTNode 註冊的節點會列在這裡（↻ 重新掃描）'));
    for (const d of list) {
      const item = h('div', 'pal-item');
      item.draggable = true;
      item.title = `${d.description}\n\n點一下：加到選取的節點；也可以拖到樹上`;
      const ic = h('span', 'ic', d.icon ?? '•');
      ic.style.color = CATEGORY_INFO[cat].color;
      const t = h('span', 't', d.title);
      t.append(h('small', '', d.type));
      item.append(ic, t);
      item.addEventListener('click', () => addNode(d.type));
      item.addEventListener('dragstart', (e) => {
        e.dataTransfer?.setData(BT_NODE_MIME, d.type);
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
      });
      g.append(item);
    }
    palette.append(g);
  }
}

async function scanCustom(showResult = false): Promise<void> {
  try {
    const list = await listCustomNodes();
    setCustomNodes(
      list,
      (id, category) => preview.stubs.get(id ?? '') ?? (category === 'condition' ? 'success' : 'success'),
    );
    renderPalette();
    refresh(true);
    renderProps();
    if (showResult) toast(list.length ? `找到 ${list.length} 個自訂節點` : '專案程式裡沒有 registerBTNode');
  } catch (error) {
    if (showResult) toast(`掃描自訂節點失敗：${(error as Error).message}`, true);
  }
}

// ───────── 檔案 ─────────

const fileSelect = $<HTMLSelectElement>('fileSelect');

function renderFileSelect(): void {
  fileSelect.innerHTML = '';
  const head = h('option', '', files.length ? '開啟檔案…' : '（還沒有檔案）');
  head.value = '';
  fileSelect.append(head);
  for (const f of files) {
    const o = h('option', '', treeNameOf(f.name));
    o.value = f.name;
    fileSelect.append(o);
  }
  fileSelect.value = fileName && files.some((f) => f.name === fileName) ? fileName : '';
}

async function refreshFiles(): Promise<void> {
  try {
    files = await listBTFiles();
  } catch (error) {
    files = [];
    toast(`讀取檔案清單失敗：${(error as Error).message}`, true);
  }
  renderFileSelect();
}

async function confirmDiscard(): Promise<boolean> {
  return !isDirty() || showConfirm('目前的修改還沒存，要放棄嗎？', { danger: true, ok: '放棄修改' });
}

function loadDoc(next: BTFile, name: string | null): void {
  file = next;
  fileName = name;
  savedText = name ? stringifyBTFile(file) : '';
  selected = null;
  undoStack.length = 0;
  redoStack.length = 0;
  breakpoints.clear();
  preview.stubs.clear();
  tree.resetView();
  preview.reset();
  refresh();
  renderFileSelect();
  if (name) {
    storage.set(LAST_FILE_KEY, name);
    const url = new URL(location.href);
    url.searchParams.set('file', treeNameOf(name));
    history.replaceState(null, '', url);
  }
}

async function openFile(name: string): Promise<void> {
  try {
    loadDoc(await readBTFile(name), name);
  } catch (error) {
    toast(`開啟 ${name} 失敗：${(error as Error).message}`, true);
  }
}

async function save(): Promise<void> {
  let name = fileName;
  if (!name) {
    const input = await showPrompt('檔案名稱（存在 public/ai/名稱.bt.json）', '', {
      placeholder: '例如 guard',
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
    await writeBTFile(name, file);
    fileName = name;
    savedText = stringifyBTFile(file);
    storage.set(LAST_FILE_KEY, name);
    await refreshFiles();
    refreshUI();
    toast(`已儲存 public/ai/${name}`);
  } catch (error) {
    toast(`儲存失敗：${(error as Error).message}`, true);
  }
}

async function createFile(): Promise<void> {
  if (!(await confirmDiscard())) return;
  const input = await showPrompt('新行為樹的名稱（存在 public/ai/名稱.bt.json）', '', {
    placeholder: '例如 guard',
    validate: (v) =>
      !fileNameOf(v) ? '只能用英數字、-、_' : files.some((f) => f.name === fileNameOf(v)) ? '已經有這個名稱了' : null,
  });
  if (input === null) return;
  const name = fileNameOf(input)!;
  loadDoc(newFile(), null);
  fileName = name;
  await save();
}

async function deleteFile(): Promise<void> {
  if (!fileName) return toast('這份還沒存成檔案');
  if (!(await showConfirm(`刪除 public/ai/${fileName}？用到它的場景與程式會載入失敗。`, { danger: true, ok: '刪除' })))
    return;
  try {
    await deleteBTFile(fileName);
    storage.remove(LAST_FILE_KEY);
    await refreshFiles();
    loadDoc(newFile(), null);
    toast('已刪除');
  } catch (error) {
    toast(`刪除失敗：${(error as Error).message}`, true);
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
  doc.textContent = fileName ? `ai/${fileName}` : '（未儲存）';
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
  document.title = `${isDirty() ? '● ' : ''}${fileName ? treeNameOf(fileName) : '未命名'} - 行為樹編輯器`;
}

const examples = $<HTMLSelectElement>('exampleSelect');
{
  const head = h('option', '', '範例…');
  head.value = '';
  examples.append(head);
  for (const ex of EXAMPLES) {
    const o = h('option', '', ex.title);
    o.value = ex.name;
    o.title = ex.description;
    examples.append(o);
  }
  examples.addEventListener('change', async () => {
    const ex = EXAMPLES.find((e) => e.name === examples.value);
    examples.value = '';
    if (!ex) return;
    if (!(await confirmDiscard())) return;
    const keepName = fileName;
    loadDoc(ex.make(), null);
    fileName = keepName;
    savedText = '';
    refreshUI();
    toast(`載入範例「${ex.title}」：${ex.description}`);
  });
}

$('newBtn').addEventListener('click', createFile);
$('deleteBtn').addEventListener('click', deleteFile);
$('saveBtn').addEventListener('click', save);
$('undoBtn').addEventListener('click', undo);
$('redoBtn').addEventListener('click', redo);
$('fitBtn').addEventListener('click', () => tree.fit());
$('rescanBtn').addEventListener('click', () => scanCustom(true));
$('copyBtn').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(codeFor(`ai/${fileName ?? '名稱.bt.json'}`));
    toast('已複製程式碼');
  } catch {
    showAlert(codeFor(`ai/${fileName ?? '名稱.bt.json'}`), { title: '程式碼' });
  }
});
fileSelect.addEventListener('change', async () => {
  const name = fileSelect.value;
  if (!name || name === fileName) return;
  if (!(await confirmDiscard())) return renderFileSelect();
  stopLive(); // 圖不再是連到的角色用的
  await openFile(name);
});
search.addEventListener('input', renderPalette);
for (const b of document.querySelectorAll<HTMLButtonElement>('.tabs .tab'))
  b.addEventListener('click', () => {
    tab = b.dataset.tab as 'node' | 'board';
    renderProps();
  });

// 預覽控制
const playBtn = $<HTMLButtonElement>('playBtn');
const togglePlay = () => {
  if (embedded) return;
  stopLive();
  if (preview.isPlaying) preview.pause();
  else preview.play();
};
playBtn.addEventListener('click', togglePlay);
$('stepBtn').addEventListener('click', () => {
  stopLive();
  preview.step();
});
$('resetBtn').addEventListener('click', () => {
  preview.reset();
  lastStates = null;
  tree.setStatus(null);
});
$<HTMLSelectElement>('speedSelect').addEventListener('change', (e) => {
  preview.speed = Number((e.target as HTMLSelectElement).value);
});
const toggleBtn = (id: string, apply: (on: boolean) => void) => {
  const b = $<HTMLButtonElement>(id);
  b.addEventListener('click', () => {
    b.classList.toggle('on');
    apply(b.classList.contains('on'));
    saveView();
  });
  return b;
};
const wallsBtn = toggleBtn('wallsBtn', (on) => (preview.showWalls = on));
const pathBtn = toggleBtn('pathBtn', (on) => (preview.pathfinding = on));
const sightBtn = toggleBtn('sightBtn', (on) => (preview.showSight = on));

let lastStates: Parameters<TreeView['setStatus']>[0] = null;
let lastLive = 0;
preview.onPlayingChange = (playing) => {
  playBtn.textContent = playing ? '❚❚ 暫停' : '▶ 執行';
};
preview.onTick = (info) => {
  if (live) return; // 連到遊戲時顯示遊戲的狀態
  lastStates = info.states.size ? info.states : null;
  tree.setStatus(lastStates);
  const st = $('runStatus');
  st.innerHTML = '';
  if (info.states.size) {
    const label = { running: '執行中', success: '成功', failure: '失敗' }[info.status];
    const color = { running: 'var(--yellow)', success: 'var(--green)', failure: 'var(--error)' }[info.status];
    const s = h('span', 'st', label);
    s.style.color = color;
    st.append(s, info.path.join(' › '));
  }
  const now = performance.now();
  if (now - lastLive > 200) {
    lastLive = now;
    updateLive();
  }
};
preview.onBreak = (id) => {
  const n = findNode(file, id);
  toast(`中斷點：${n?.label || defOf(n?.type ?? '')?.title || id}`);
  select(id);
};
preview.onError = (message) => {
  const el = $('previewError');
  el.hidden = !message;
  el.textContent = message ? `無法執行：${message}` : '';
};
preview.onMarkerMoved = (key, index, pos) => {
  const f = file.blackboard[key];
  if (!f) return;
  change(() => {
    if (index < 0) f.default = pos;
    else {
      const pts = (f.default as number[][]).map((p) => [...p]);
      pts[index] = pos;
      f.default = pts;
    }
  });
};

// ───────── 連到遊戲（即時除錯） ─────────

/** 每個開著的遊戲分頁：game → { title, list } */
const games = new Map<string, { title: string; list: BTDebugBrain[] }>();
/** 正在看的大腦 */
let live: LiveTarget | null = null;
/** 要連、但清單裡還沒有的大腦（網址的 ?live=、檢查器指定的）：遊戲回報時再連 */
let wanted = parseLive(new URLSearchParams(location.search).get('live'));
/** 檔案清單讀好了才能打開大腦用的檔案 */
let started = false;
let liveBlackboard: Record<string, unknown> | null = null;
const liveSelect = $<HTMLSelectElement>('liveSelect');
const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(BT_DEBUG_CHANNEL) : null;
const postDebug = (m: BTDebugMessage) => channel?.postMessage(m);

function renderLiveSelect(): void {
  liveSelect.innerHTML = '';
  const none = h('option', '', live ? '■ 中斷連線（回到預覽）' : '連到遊戲…');
  none.value = '';
  liveSelect.append(none);
  let count = 0;
  for (const [game, g] of games) {
    if (!g.list.length) continue;
    const group = h('optgroup');
    group.label = g.title || '遊戲';
    for (const b of g.list) {
      const o = h(
        'option',
        '',
        `${b.name || '（沒有名稱）'} #${b.entity}${b.src ? `　${b.src}` : '　（程式設定的樹）'}`,
      );
      o.value = `${game}|${b.entity}`;
      group.append(o);
      count++;
    }
    liveSelect.append(group);
  }
  if (!count) {
    const o = h('option', '', '（沒有開著的遊戲：在同一個瀏覽器打開遊戲的分頁）');
    o.disabled = true;
    liveSelect.append(o);
  }
  liveSelect.value = live ? liveKey(live) : '';
  liveSelect.classList.toggle('on', live !== null);
  $('tree').classList.toggle('live', live !== null);
}

function stopLive(message?: string): void {
  if (!live) return;
  live = null;
  liveBlackboard = null;
  postDebug({ type: 'unwatch' });
  lastStates = null;
  tree.setStatus(null);
  $('runStatus').textContent = '';
  renderLiveSelect();
  updateLive();
  if (message) toast(message);
}

async function startLive(game: string, entity: number): Promise<void> {
  const info = games.get(game)?.list.find((b) => b.entity === entity);
  if (!info || !started) {
    wanted = { game, entity };
    postDebug({ type: 'hello' });
    return;
  }
  wanted = null;
  // 大腦用的是行為樹檔案：打開那個檔案（節點 id 才對得上）
  const m = /^\/?ai\/([^/]+\.bt\.json)$/.exec(info.src);
  if (m && m[1] !== fileName) {
    if (!(await confirmDiscard())) return renderLiveSelect();
    await openFile(m[1]);
    if (fileName !== m[1]) return renderLiveSelect(); // 讀不到
  } else if (!m) toast('這個角色的樹是用程式建立的（不是行為樹檔案），只顯示目前執行中的節點路徑與黑板', false);
  preview.pause();
  live = { game, entity };
  postDebug({ type: 'watch', game, entity });
  lastStates = null;
  liveBlackboard = null;
  tree.setStatus(null);
  renderLiveSelect();
  if (!embedded) toast(`已連到 ${info.name || `#${entity}`}：樹上顯示遊戲裡每個節點這一次的結果`);
}

if (channel) {
  channel.onmessage = (ev: MessageEvent<BTDebugMessage>) => {
    const msg = ev.data;
    if (msg.type === 'brains') {
      games.set(msg.game, { title: msg.title, list: msg.list });
      if (live?.game === msg.game && !msg.list.some((b) => b.entity === live!.entity)) stopLive('連線的角色已經不在了');
      renderLiveSelect();
      if (wanted?.game === msg.game && msg.list.some((b) => b.entity === wanted!.entity))
        void startLive(wanted.game, wanted.entity);
    } else if (msg.type === 'bye') {
      games.delete(msg.game);
      if (live?.game === msg.game) stopLive('遊戲的分頁關掉或重新整理了');
      renderLiveSelect();
    } else if (msg.type === 'state' && live && msg.game === live.game && msg.entity === live.entity) {
      const states = new Map<string, { status: BTStatus; fresh: boolean }>();
      for (const [id, st, fresh] of msg.states)
        if (!id.includes('/')) states.set(id, { status: st as BTStatus, fresh });
      lastStates = states.size ? states : null;
      tree.setStatus(lastStates);
      liveBlackboard = msg.blackboard;
      const el = $('runStatus');
      el.innerHTML = '';
      const tag = h('span', 'st', '遊戲');
      tag.style.color = 'var(--pink)';
      el.append(tag, msg.path.join(' › ') || '—');
      updateLive();
    }
  };
  postDebug({ type: 'hello' });
  window.addEventListener('beforeunload', () => live && postDebug({ type: 'unwatch' }));
}
liveSelect.addEventListener('mousedown', () => postDebug({ type: 'hello' }));
liveSelect.addEventListener('change', () => {
  const v = liveSelect.value;
  if (!v) return stopLive('已中斷連線');
  const [game, e] = v.split('|');
  startLive(game, Number(e));
});
renderLiveSelect();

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
    walls: wallsBtn.classList.contains('on'),
    path: pathBtn.classList.contains('on'),
    sight: sightBtn.classList.contains('on'),
  });
}
{
  const v = storage.getJson<{ height?: string; walls?: boolean; path?: boolean; sight?: boolean }>(VIEW_KEY, {});
  if (v.height) viewWrap.style.setProperty('--view-h', v.height);
  const set = (b: HTMLButtonElement, on: boolean | undefined, apply: (on: boolean) => void) => {
    if (on === undefined) return;
    b.classList.toggle('on', on);
    apply(on);
  };
  set(wallsBtn, v.walls, (on) => (preview.showWalls = on));
  set(pathBtn, v.path, (on) => (preview.pathfinding = on));
  set(sightBtn, v.sight, (on) => (preview.showSight = on));
}

// ───────── 快速鍵 ─────────

window.addEventListener('keydown', (e) => {
  if (dialogOpen()) return;
  const mod = e.metaKey || e.ctrlKey;
  const typing = (e.target as HTMLElement).closest('input, textarea, select');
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
  } else if (mod && e.key.toLowerCase() === 'c') copySelected();
  else if (mod && e.key.toLowerCase() === 'x') {
    copySelected();
    deleteSelected();
  } else if (mod && e.key.toLowerCase() === 'v') paste();
  else if (mod && e.key.toLowerCase() === 'd') {
    e.preventDefault();
    duplicate();
  } else if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    deleteSelected();
  } else if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    e.preventDefault();
    shift(e.key === 'ArrowLeft' ? -1 : 1);
  } else if (e.key.startsWith('Arrow')) {
    e.preventDefault();
    navigate(e.key);
  } else if (e.key === ' ') {
    e.preventDefault();
    togglePlay();
  } else if (e.key === '.' && !embedded) preview.step();
  else if ((e.key === 'r' || e.key === 'R') && !embedded) $('resetBtn').click();
  else if (e.key === 'f' || e.key === 'F') tree.fit();
  else if (e.key === 'F9') {
    e.preventDefault();
    toggleBreakpoint();
  } else if (e.key === 'Enter' && selected) renameNode(selected);
  else if (e.key === '/') {
    e.preventDefault();
    search.focus();
  } else if (e.key === 'Escape') select(null);
});
$('issueCount').addEventListener('click', () => {
  const first = issues.find((i) => i.id);
  if (first?.id) select(first.id);
});
window.addEventListener('beforeunload', (e) => {
  if (isDirty()) e.preventDefault();
});

// ───────── 開始 ─────────

renderPalette();
refresh();
await refreshFiles();
scanCustom();
{
  const fromUrl = new URLSearchParams(location.search).get('file');
  const want = fromUrl ? fileNameOf(fromUrl) : wanted ? null : storage.get(LAST_FILE_KEY);
  if (want && files.some((f) => f.name === want)) await openFile(want);
  else if (fromUrl) toast(`找不到 public/ai/${fromUrl}.bt.json`, true);
}

started = true;
if (wanted) void startLive(wanted.game, wanted.entity);
if (embedded) preview.sleep();
exposeLiveEditor({ connect: (game, entity) => void startLive(game, entity), isDirty });

// 外部改了檔案（例如在別的分頁存檔）：沒有修改時自動重新載入
if (import.meta.hot) {
  import.meta.hot.on('hero:file-changed', async (data: { path: string }) => {
    if (data.path.endsWith('.bt.json')) {
      await refreshFiles();
      // 子樹改了：重新讀
      if (subtreeFiles.has(normalizeTreeUrl(data.path))) {
        subtreeFiles.delete(normalizeTreeUrl(data.path));
        refresh(true);
      }
    }
    if (!fileName || data.path !== `ai/${fileName}`) return;
    try {
      const next = await readBTFile(fileName);
      if (stringifyBTFile(next) === savedText) return;
      if (isDirty()) return toast(`ai/${fileName} 在別的地方被修改了（目前的修改還沒存，沒有重新載入）`, true);
      loadDoc(next, fileName);
    } catch {
      /* 讀不到：略過 */
    }
  });
}
