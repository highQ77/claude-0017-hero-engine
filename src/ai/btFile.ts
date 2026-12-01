/**
 * 行為樹檔案（public/ai/<名稱>.bt.json，行為樹編輯器 /bt-editor.html 存的檔案）。
 *
 * 檔案格式：
 *   {
 *     "format": "hero-bt",
 *     "version": 1,
 *     "blackboard": {                                   黑板欄位：名稱 → 型別與初始值
 *       "points": { "type": "vec3[]", "default": [[-4, 0, -4], [4, 0, -4]] },
 *       "target": { "type": "entity", "default": null }
 *     },
 *     "root": {                                         根節點
 *       "type": "selector", "id": "n1", "label": "守衛",
 *       "children": [
 *         { "type": "canSee", "id": "n2", "params": { "target": "Player", "store": "target" } },
 *         { "type": "patrol", "id": "n3", "params": { "points": "points" }, "disabled": true }
 *       ]
 *     }
 *   }
 * - 節點種類與參數見 btNodes.ts；省略的參數用預設值；參數值 '$名稱' 代表讀黑板的值
 * - disabled: true 的節點不會產生（編輯時暫時關掉）；collapsed 只給編輯器用（摺疊）
 * - 黑板型別：number、boolean、string、vec3（[x, y, z]，執行時是 Vector3）、vec3[]、entity（執行時才知道，初始值是 null）
 *
 * 遊戲裡：
 *   const guardAI = await loadBehaviorTree('ai/guard.bt.json');
 *   world.add(e, Brain, { tree: guardAI.create(), blackboard: guardAI.blackboard() });
 * 或在場景檔：<Brain src="ai/guard.bt.json" />（AIPlugin 自動載入；vars 可以覆蓋黑板的初始值）
 */
import * as THREE from 'three';
import { BehaviorTree, type BTContext, BTNode, type BTStatus } from './BehaviorTree';
import {
  type BTLeafContext,
  BTLeaf,
  type BTNodeDef,
  type BTParamDef,
  type BTValueType,
  btNodeDef,
  childLimits,
} from './btNodes';

/** 檔案的 format 欄位 */
export const BT_FILE_FORMAT = 'hero-bt';
/** 目前的檔案版本 */
export const BT_FILE_VERSION = 1;
/** 黑板欄位的型別 */
export const BT_VALUE_TYPES: readonly BTValueType[] = ['number', 'boolean', 'string', 'vec3', 'vec3[]', 'entity'];

/** 黑板的一個欄位（檔案寫法） */
export interface BTBlackboardField {
  /** 型別：number、boolean、string、vec3、vec3[]、entity */
  type: BTValueType;
  /** 初始值（vec3 是 [x, y, z]；entity 一律是 null） */
  default: unknown;
}

/** 檔案裡的一個節點 */
export interface BTNodeData {
  /** 節點種類（btNodes.ts 的內建種類，或 registerBTNode 註冊的） */
  type: string;
  /** 在這個檔案裡唯一的 id（編輯器用來對應執行狀態） */
  id: string;
  /** 顯示名稱（省略時用種類的名稱） */
  label?: string;
  /** 參數（省略的用預設值） */
  params?: Record<string, unknown>;
  /** 子節點（流程節點一到多個、裝飾節點一個） */
  children?: BTNodeData[];
  /** true：不產生這個節點（和它的子節點） */
  disabled?: boolean;
  /** 編輯器：摺疊子節點 */
  collapsed?: boolean;
  /** 編輯器：註解 */
  comment?: string;
}

/** 行為樹檔案 */
export interface BTFile {
  /** 固定是 'hero-bt'（用來認出這是行為樹檔案） */
  format: typeof BT_FILE_FORMAT;
  /** 檔案版本（目前是 1；比引擎支援的新時讀取會失敗） */
  version: number;
  /** 黑板欄位（依序） */
  blackboard: Record<string, BTBlackboardField>;
  /** 根節點（還沒有任何節點時是 null） */
  root: BTNodeData | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isVec3 = (v: unknown): v is [number, number, number] =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));
/** 黑板欄位名稱：英文字母或 _ 開頭的英數字 */
export const VALID_KEY = /^[A-Za-z_]\w*$/;

/** 型別的預設初始值 */
export function defaultValueOf(type: BTValueType): unknown {
  switch (type) {
    case 'number':
      return 0;
    case 'boolean':
      return false;
    case 'string':
      return '';
    case 'vec3':
      return [0, 0, 0];
    case 'vec3[]':
      return [];
    default:
      return null;
  }
}

/** 檢查黑板值符不符合型別（vec3 也可以是 null：還沒有值） */
export function checkBlackboardValue(type: BTValueType, v: unknown): string | null {
  switch (type) {
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) ? null : '要是數字';
    case 'boolean':
      return typeof v === 'boolean' ? null : '要是 true 或 false';
    case 'string':
      return typeof v === 'string' ? null : '要是文字';
    case 'vec3':
      return v === null || isVec3(v) ? null : '要是 [x, y, z] 或 null';
    case 'vec3[]':
      return Array.isArray(v) && v.every(isVec3) ? null : '要是 [[x, y, z], …]';
    case 'entity':
      return v === null ? null : '的初始值要是 null（實體執行時才知道）';
  }
}

function parseNode(raw: unknown, where: string, ids: Set<string>, warn: (m: string) => void): BTNodeData {
  if (!isObject(raw)) throw new Error(`${where}要是物件`);
  if (typeof raw.type !== 'string' || !raw.type) throw new Error(`${where}缺少 type（節點種類）`);
  let id = typeof raw.id === 'string' && raw.id ? raw.id : '';
  if (!id || ids.has(id)) {
    if (id) warn(`${where}的 id「${id}」重複，換成新的`);
    let n = ids.size + 1;
    while (ids.has(`n${n}`)) n++;
    id = `n${n}`;
  }
  ids.add(id);
  const name = `${where}（${raw.type}${typeof raw.label === 'string' && raw.label ? `「${raw.label}」` : ''}）`;
  if (raw.label !== undefined && typeof raw.label !== 'string') throw new Error(`${name}的 label 要是文字`);
  if (raw.params !== undefined && !isObject(raw.params)) throw new Error(`${name}的 params 要是物件`);
  if (raw.children !== undefined && !Array.isArray(raw.children)) throw new Error(`${name}的 children 要是陣列`);
  for (const k of ['disabled', 'collapsed'] as const)
    if (raw[k] !== undefined && typeof raw[k] !== 'boolean') throw new Error(`${name}的 ${k} 要是 true 或 false`);
  if (raw.comment !== undefined && typeof raw.comment !== 'string') throw new Error(`${name}的 comment 要是文字`);
  const children = (raw.children as unknown[] | undefined)?.map((c, i) =>
    parseNode(c, `${name}的第 ${i + 1} 個子節點`, ids, warn),
  );
  return {
    type: raw.type,
    id,
    ...(typeof raw.label === 'string' && raw.label ? { label: raw.label } : {}),
    ...(raw.params && Object.keys(raw.params).length ? { params: { ...(raw.params as Record<string, unknown>) } } : {}),
    ...(children?.length ? { children } : {}),
    ...(raw.disabled ? { disabled: true } : {}),
    ...(raw.collapsed ? { collapsed: true } : {}),
    ...(typeof raw.comment === 'string' && raw.comment ? { comment: raw.comment } : {}),
  };
}

/**
 * 檢查並讀取行為樹檔案（只檢查格式；節點種類要到 buildBehaviorTree 才檢查，自訂節點可以晚一點註冊）
 * @param input 檔案文字，或已經解析的物件
 * @param warn 記錄警告（不會中斷）
 */
export function parseBTFile(input: unknown, warn: (message: string) => void = () => {}): BTFile {
  const data = typeof input === 'string' ? (JSON.parse(input) as unknown) : input;
  if (!isObject(data)) throw new Error('行為樹檔案要是物件');
  if (data.format !== BT_FILE_FORMAT) throw new Error(`不是行為樹檔案（format 要是 "${BT_FILE_FORMAT}"）`);
  const version = data.version ?? BT_FILE_VERSION;
  if (typeof version !== 'number' || version > BT_FILE_VERSION)
    throw new Error(`行為樹檔案的版本 ${String(version)} 比引擎支援的新（${BT_FILE_VERSION}），請更新引擎`);
  const bb = data.blackboard ?? {};
  if (!isObject(bb)) throw new Error('blackboard 要是物件（欄位名稱 → { type, default }）');
  const blackboard: Record<string, BTBlackboardField> = {};
  for (const [key, raw] of Object.entries(bb)) {
    if (!VALID_KEY.test(key)) throw new Error(`黑板欄位名稱「${key}」不合法：要是英文字母或 _ 開頭的英數字`);
    if (!isObject(raw)) throw new Error(`黑板欄位「${key}」要是 { type, default }`);
    const type = raw.type as BTValueType;
    if (!BT_VALUE_TYPES.includes(type))
      throw new Error(`黑板欄位「${key}」的 type 要是 ${BT_VALUE_TYPES.join('、')} 其中之一`);
    const value = raw.default === undefined ? defaultValueOf(type) : raw.default;
    const problem = checkBlackboardValue(type, value);
    if (problem) throw new Error(`黑板欄位「${key}」（${type}）的 default ${problem}`);
    blackboard[key] = { type, default: value };
  }
  const root = data.root === null || data.root === undefined ? null : parseNode(data.root, '根節點', new Set(), warn);
  return { format: BT_FILE_FORMAT, version: BT_FILE_VERSION, blackboard, root };
}

/**
 * 行為樹檔案 → 文字（兩格縮排、結尾換行；存檔用）
 * @param file 行為樹檔案
 */
export function stringifyBTFile(file: BTFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

// ───────── 檢查 ─────────

/** 檢查出的問題 */
export interface BTIssue {
  /** 哪個節點（黑板的問題是 null） */
  id: string | null;
  /** error：會讓 buildBehaviorTree 失敗；warn：可以執行但可能不是想要的 */
  level: 'error' | 'warn';
  /** 問題的說明 */
  message: string;
}

/** 參數值符不符合定義（回傳問題，沒問題是 null） */
function checkParam(def: BTParamDef, v: unknown, file: BTFile): { level: 'error' | 'warn'; message: string } | null {
  if (typeof v === 'string' && v.startsWith('$') && def.type !== 'key') {
    const key = v.slice(1);
    return file.blackboard[key] ? null : { level: 'warn', message: `${def.label}：黑板沒有「${key}」欄位` };
  }
  switch (def.type) {
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) ? null : { level: 'error', message: `${def.label}要是數字` };
    case 'boolean':
      return typeof v === 'boolean' ? null : { level: 'error', message: `${def.label}要是 true 或 false` };
    case 'string':
      return typeof v === 'string' ? null : { level: 'error', message: `${def.label}要是文字` };
    case 'select':
      return def.options?.some(([o]) => o === v)
        ? null
        : { level: 'error', message: `${def.label}要是 ${def.options?.map(([o]) => o).join('、')} 其中之一` };
    case 'key': {
      if (v === '' || v === undefined || v === null)
        return def.optional ? null : { level: 'error', message: `請選擇${def.label}（黑板欄位）` };
      if (typeof v !== 'string') return { level: 'error', message: `${def.label}要是黑板欄位名稱` };
      const field = file.blackboard[v];
      if (!field) return { level: 'error', message: `${def.label}：黑板沒有「${v}」欄位` };
      if (def.keyTypes && !def.keyTypes.includes(field.type))
        return { level: 'warn', message: `${def.label}：「${v}」是 ${field.type}，這裡要 ${def.keyTypes.join('／')}` };
      return null;
    }
    case 'target':
      return typeof v === 'string' && v ? null : { level: 'error', message: `${def.label}要是實體名稱或 $黑板欄位` };
    case 'position':
      return isVec3(v) || (typeof v === 'string' && v)
        ? null
        : { level: 'error', message: `${def.label}要是 [x, y, z]、實體名稱或 $黑板欄位` };
    default:
      return null;
  }
}

/** 子樹節點的種類名稱 */
export const SUBTREE_TYPE = 'subtree';

/**
 * 網址的寫法統一（'./ai/a.bt.json'、'/ai/a.bt.json' → 'ai/a.bt.json'）
 * @param u 行為樹檔案的網址
 */
export const normalizeTreeUrl = (u: string) => u.trim().replace(/^\.?\//, '');

/** 找子樹檔案的函式：網址 → 檔案（沒有時是 undefined） */
export type SubtreeResolver = (src: string) => BTFile | undefined;

/** loadBehaviorTree 載入過的檔案（子樹用：buildBehaviorTree 沒有給 subtrees 時從這裡找） */
const loadedFiles = new Map<string, BTFile>();
const defaultResolver: SubtreeResolver = (src) => loadedFiles.get(normalizeTreeUrl(src));

/**
 * 檔案裡（沒有停用的）子樹節點引用的網址
 * @param file 行為樹檔案
 */
export function subtreeSources(file: BTFile): string[] {
  const out = new Set<string>();
  const walk = (n: BTNodeData) => {
    if (n.disabled) return;
    if (n.type === SUBTREE_TYPE && typeof n.params?.src === 'string' && n.params.src.trim())
      out.add(normalizeTreeUrl(n.params.src));
    for (const c of n.children ?? []) walk(c);
  };
  if (file.root) walk(file.root);
  return [...out];
}

/** validateBTFile 的選項 */
export interface ValidateOptions {
  /** 找子樹檔案：有給時檢查子樹找不找得到、有沒有循環引用 */
  subtrees?: SubtreeResolver;
  /** 這個檔案自己的網址（檢查子樹有沒有引用自己） */
  self?: string;
}

/**
 * 檢查行為樹：未知的節點種類、子節點數量、參數、引用的黑板欄位（編輯器標示在節點上）
 * @param file 行為樹檔案
 * @param options 找子樹檔案的方法、自己的網址
 */
export function validateBTFile(file: BTFile, options: ValidateOptions = {}): BTIssue[] {
  const issues: BTIssue[] = [];
  if (!file.root) issues.push({ id: null, level: 'error', message: '還沒有任何節點' });
  // 子樹的黑板欄位也算這棵樹的（子樹和主樹共用同一份黑板）
  const merged: BTFile = options.subtrees ? { ...file, blackboard: collectBlackboard(file, options.subtrees) } : file;
  const walk = (n: BTNodeData) => {
    if (n.disabled) return;
    const def = btNodeDef(n.type);
    const children = (n.children ?? []).filter((c) => !c.disabled);
    if (!def) {
      issues.push({
        id: n.id,
        level: 'error',
        message: `沒有「${n.type}」這種節點（自訂節點要先用 registerBTNode 註冊）`,
      });
    } else {
      const [min, max] = childLimits(def.category);
      if (children.length < min)
        issues.push({
          id: n.id,
          level: 'error',
          message: def.category === 'decorator' ? '需要一個子節點' : '至少需要一個子節點',
        });
      if (children.length > max)
        issues.push({
          id: n.id,
          level: 'error',
          message: max === 0 ? '條件、動作節點不能有子節點' : `只能有 ${max} 個子節點（現在 ${children.length} 個）`,
        });
      for (const k of Object.keys(n.params ?? {}))
        if (!def.params[k]) issues.push({ id: n.id, level: 'warn', message: `不認識的參數「${k}」（會被忽略）` });
      for (const [k, pd] of Object.entries(def.params)) {
        const v = n.params?.[k] ?? pd.default;
        const problem = checkParam(pd, v, merged);
        if (problem) issues.push({ id: n.id, ...problem });
      }
      if (n.type === SUBTREE_TYPE) {
        const src = typeof n.params?.src === 'string' ? normalizeTreeUrl(n.params.src) : '';
        if (!src) issues.push({ id: n.id, level: 'error', message: '請選擇子樹的行為樹檔案' });
        else if (options.self && src === normalizeTreeUrl(options.self))
          issues.push({ id: n.id, level: 'error', message: '子樹不能引用自己' });
        else if (options.subtrees) {
          const sub = options.subtrees(src);
          if (!sub) issues.push({ id: n.id, level: 'error', message: `找不到子樹 ${src}` });
          else if (options.self && reaches(sub, normalizeTreeUrl(options.self), options.subtrees))
            issues.push({ id: n.id, level: 'error', message: `子樹 ${src} 又引用回這個檔案（循環引用）` });
        }
      }
    }
    for (const c of n.children ?? []) walk(c);
  };
  if (file.root) walk(file.root);
  return issues;
}

/** file 的子樹（一層一層往下）有沒有引用 target */
function reaches(file: BTFile, target: string, resolve: SubtreeResolver, seen = new Set<string>()): boolean {
  for (const src of subtreeSources(file)) {
    if (src === target) return true;
    if (seen.has(src)) continue;
    seen.add(src);
    const sub = resolve(src);
    if (sub && reaches(sub, target, resolve, seen)) return true;
  }
  return false;
}

/** 主樹加上所有子樹的黑板欄位（主樹的優先） */
function collectBlackboard(file: BTFile, resolve: SubtreeResolver, seen = new Set<string>()): BTFile['blackboard'] {
  const out = { ...file.blackboard };
  for (const src of subtreeSources(file)) {
    if (seen.has(src)) continue;
    seen.add(src);
    const sub = resolve(src);
    if (!sub) continue;
    for (const [k, f] of Object.entries(collectBlackboard(sub, resolve, seen))) if (!(k in out)) out[k] = f;
  }
  return out;
}

// ───────── 建立 ─────────

/** buildBehaviorTree 的選項 */
export interface BuildOptions {
  /**
   * 沒有註冊的節點種類：回傳一個函式代替它（編輯器預覽自訂節點時用）；不給或回傳 undefined 時拋出錯誤
   */
  stub?: (node: BTNodeData) => ((ctx: BTLeafContext) => BTStatus) | undefined;
  /** 找子樹檔案（省略時用 loadBehaviorTree 載入過的檔案） */
  subtrees?: SubtreeResolver;
}

/** 假的節點定義（stub 用） */
function stubDef(n: BTNodeData): BTNodeDef {
  return {
    type: n.type,
    category: n.children?.length ? 'composite' : 'action',
    title: n.type,
    description: '',
    params: {},
  };
}

/** 子樹：執行另一個檔案的根節點（共用同一份黑板） */
class SubtreeNode extends BTNode<Record<string, unknown>> {
  constructor(
    label: string,
    readonly inner: BTNode<Record<string, unknown>>,
  ) {
    super(label);
  }
  get children(): readonly BTNode<Record<string, unknown>>[] {
    return [this.inner];
  }
  protected run(ctx: BTContext<Record<string, unknown>>): BTStatus {
    return this.inner.tick(ctx);
  }
  override reset(): void {
    super.reset();
    this.inner.reset();
  }
}

/**
 * 用檔案建立一棵行為樹（每個實體要有自己的一棵：節點記錄了執行進度）。
 * 子樹裡的節點 id 是「子樹節點的 id/子樹檔案裡的 id」。
 * @param file 行為樹檔案
 * @param options 選項
 */
export function buildBehaviorTree(file: BTFile, options: BuildOptions = {}): BehaviorTree<Record<string, unknown>> {
  const resolve = options.subtrees ?? defaultResolver;
  const build = (f: BTFile, prefix: string, stack: string[]): BTNode<Record<string, unknown>> => {
    const where = stack.length ? `子樹 ${stack[stack.length - 1]}` : '行為樹';
    if (!f.root || f.root.disabled) throw new Error(`${where}沒有任何節點`);
    // 子樹的黑板欄位也算（主樹的節點可以用子樹定義的欄位）
    const errors = validateBTFile(f, { subtrees: resolve }).filter(
      (i) => i.level === 'error' && !(options.stub && i.message.startsWith('沒有「')),
    );
    if (errors.length) {
      const label = (id: string | null) => {
        let found: BTNodeData | null = null;
        const find = (n: BTNodeData) => {
          if (n.id === id) found = n;
          n.children?.forEach(find);
        };
        if (f.root && id) find(f.root);
        const x = found as BTNodeData | null;
        return x ? `${x.label || x.type}（${x.id}）` : where;
      };
      throw new Error(
        `${stack.length ? `${where}：` : ''}${errors.map((e) => `${label(e.id)}：${e.message}`).join('；')}`,
      );
    }
    const node = (n: BTNodeData): BTNode<Record<string, unknown>> => {
      const def = btNodeDef(n.type);
      const children = (n.children ?? []).filter((c) => !c.disabled).map(node);
      const params: Record<string, unknown> = {};
      if (def) for (const [k, pd] of Object.entries(def.params)) params[k] = n.params?.[k] ?? pd.default;
      let out: BTNode<Record<string, unknown>>;
      if (n.type === SUBTREE_TYPE) {
        const src = normalizeTreeUrl(String(params.src));
        if (stack.includes(src)) throw new Error(`子樹循環引用：${[...stack, src].join(' → ')}`);
        const sub = resolve(src);
        if (!sub) throw new Error(`找不到子樹 ${src}（用 loadBehaviorTree 載入主樹時會一起載入子樹）`);
        out = new SubtreeNode(n.label || def?.title || n.type, build(sub, `${prefix}${n.id}/`, [...stack, src]));
      } else if (!def) {
        const fn = options.stub?.(n);
        if (!fn) throw new Error(`沒有「${n.type}」這種節點`);
        out = new BTLeaf(stubDef(n), { ...n.params }, n.label || n.type, fn);
      } else if (def.compose) {
        out = def.compose(params, children);
      } else {
        out = new BTLeaf(def, params, n.label || def.title);
      }
      out.label = n.label || def?.title || n.type;
      out.id = `${prefix}${n.id}`;
      return out;
    };
    return node(f.root);
  };
  return new BehaviorTree(build(file, '', []));
}

/** 黑板的初始值（檔案寫法 → 執行時的值：vec3 變成 Vector3） */
function runtimeValue(type: BTValueType, v: unknown): unknown {
  if (type === 'vec3') return isVec3(v) ? new THREE.Vector3(v[0], v[1], v[2]) : null;
  if (type === 'vec3[]')
    return Array.isArray(v) ? v.filter(isVec3).map((p) => new THREE.Vector3(p[0], p[1], p[2])) : [];
  if (type === 'entity') return typeof v === 'number' ? v : null;
  return v;
}

/**
 * 建立黑板（每個實體一份）：檔案（和它的子樹）的初始值，再套上 overrides（例如場景檔 Brain 的 vars、程式給的巡邏點）
 * @param file 行為樹檔案
 * @param overrides 覆蓋的值（vec3 可以寫 [x, y, z]）
 * @param subtrees 找子樹檔案（省略時用 loadBehaviorTree 載入過的檔案）
 */
export function createBlackboard(
  file: BTFile,
  overrides: Record<string, unknown> = {},
  subtrees: SubtreeResolver = defaultResolver,
): Record<string, unknown> {
  const fields = collectBlackboard(file, subtrees);
  const bb: Record<string, unknown> = {};
  for (const [k, f] of Object.entries(fields)) bb[k] = runtimeValue(f.type, f.default);
  for (const [k, v] of Object.entries(overrides)) {
    const f = fields[k];
    bb[k] = f && (Array.isArray(v) || v === null) ? runtimeValue(f.type, v) : v;
  }
  return bb;
}

/** loadBehaviorTree 載入的行為樹 */
export interface BehaviorTreeAsset {
  /** 網址 */
  readonly url: string;
  /** 檔案內容 */
  readonly file: BTFile;
  /** 用到的子樹檔案（一層一層往下，全部） */
  readonly dependencies: readonly string[];
  /** 建立一棵新的樹（每個實體一棵） */
  create(): BehaviorTree<Record<string, unknown>>;
  /**
   * 建立新的黑板（每個實體一份）
   * @param overrides 覆蓋的初始值（例如這個角色自己的巡邏點；vec3 可以寫 [x, y, z]）
   */
  blackboard(overrides?: Record<string, unknown>): Record<string, unknown>;
}

/**
 * 包成 BehaviorTreeAsset（create、blackboard）
 * @param file 行為樹檔案
 * @param url 網址（除錯訊息用）
 * @param subtrees 找子樹檔案（省略時用 loadBehaviorTree 載入過的檔案）
 */
export function behaviorTreeAsset(
  file: BTFile,
  url = '',
  subtrees: SubtreeResolver = defaultResolver,
): BehaviorTreeAsset {
  // 先建一次：檔案有錯時馬上知道（不要等到第一個實體）
  buildBehaviorTree(file, { subtrees });
  const deps = new Set<string>();
  const collect = (f: BTFile) => {
    for (const src of subtreeSources(f)) {
      if (deps.has(src)) continue;
      deps.add(src);
      const sub = subtrees(src);
      if (sub) collect(sub);
    }
  };
  collect(file);
  return {
    url,
    file,
    dependencies: [...deps],
    create: () => buildBehaviorTree(file, { subtrees }),
    blackboard: (overrides) => createBlackboard(file, overrides, subtrees),
  };
}

/** 抓一個檔案並解析 */
async function fetchTree(url: string): Promise<BTFile> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`載入行為樹 ${url} 失敗（HTTP ${res.status}）`);
  try {
    return parseBTFile(await res.text(), (m) => console.warn(`行為樹 ${url}：${m}`));
  } catch (error) {
    throw new Error(`行為樹 ${url}：${(error as Error).message}`);
  }
}

/**
 * 載入行為樹檔案（相對網址從網站根目錄算，例如 'ai/guard.bt.json'），用到的子樹也一起載入。
 * 自訂節點要在這之前註冊。
 * @param url 檔案的網址
 */
export async function loadBehaviorTree(url: string): Promise<BehaviorTreeAsset> {
  const file = await fetchTree(url);
  const local = new Map<string, BTFile>([[normalizeTreeUrl(url), file]]);
  const pending = [...subtreeSources(file)];
  while (pending.length) {
    const src = pending.shift()!;
    if (local.has(src)) continue;
    const sub = await fetchTree(src);
    local.set(src, sub);
    pending.push(...subtreeSources(sub));
  }
  for (const [k, f] of local) loadedFiles.set(k, f);
  const resolve: SubtreeResolver = (src) => local.get(normalizeTreeUrl(src));
  try {
    return behaviorTreeAsset(file, url, resolve);
  } catch (error) {
    throw new Error(`行為樹 ${url}：${(error as Error).message}`);
  }
}
