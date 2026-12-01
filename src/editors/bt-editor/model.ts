/**
 * 行為樹編輯器的資料操作（不碰 DOM，測試可以直接用）：新檔案、範例、找節點、加入、刪除、搬移、複製、
 * 黑板欄位改名（連同引用的節點一起改）、節點的參數摘要。
 * 檔案格式本身在引擎的 src/ai/btFile.ts。
 */
import {
  type BTFile,
  type BTNodeData,
  type BTNodeDef,
  type BTParamDef,
  type BTStatus,
  type BTValueType,
  btNodeDef,
  btNodeDefs,
  registerBTNode,
} from '../../ai';
import { childLimits } from '../../ai/btNodes';

/** 自訂節點（專案程式裡 registerBTNode 的那些；編輯器掃描原始碼得到） */
export interface CustomNodeInfo {
  type: string;
  category: 'condition' | 'action';
  title: string;
  description: string;
  params: Record<string, BTParamDef>;
  /** 在哪個檔案 */
  file: string;
}

/** 掃描到的自訂節點登記到引擎（預覽時執行 simulate：專案的程式不在編輯器裡） */
let unregister: (() => void)[] = [];

/**
 * 設定掃描到的自訂節點：登記到引擎的節點清單，檢查與預覽就認得它們
 * @param list 掃描結果
 * @param simulate 預覽時這個節點回傳什麼（id：節點 id）
 */
export function setCustomNodes(
  list: readonly CustomNodeInfo[],
  simulate: (id: string | null, category: 'condition' | 'action') => BTStatus,
): void {
  for (const off of unregister) off();
  unregister = [];
  for (const c of list) {
    if (btNodeDef(c.type)?.builtin) continue;
    try {
      unregister.push(
        registerBTNode({
          type: c.type,
          category: c.category,
          title: c.title || c.type,
          description: c.description,
          params: c.params,
          icon: '★',
          tick: (ctx) => simulate(ctx.id, c.category),
        }),
      );
    } catch {
      /* 名稱不合法：略過 */
    }
  }
}

/** 節點種類（內建的、掃描到的自訂節點；都沒有是 undefined） */
export function defOf(type: string): BTNodeDef | undefined {
  return btNodeDef(type);
}

/** 掃描到的自訂節點 */
export function customNodeDefs(): BTNodeDef[] {
  return btNodeDefs().filter((d) => !d.builtin);
}

// ───────── 新檔案、範例 ─────────

let idCounter = 0;

/** 檔案裡沒用過的節點 id（extra：另外要避開的 id） */
export function nextId(file: BTFile, extra: ReadonlySet<string> = new Set()): string {
  const used = new Set<string>(extra);
  walk(file.root, (n) => used.add(n.id));
  let n = Math.max(idCounter, used.size);
  do n++;
  while (used.has(`n${n}`));
  idCounter = n;
  return `n${n}`;
}

/** 依序給 id 的小工具（範例用） */
function builder() {
  let n = 0;
  return (type: string, params?: Record<string, unknown>, children?: BTNodeData[], label?: string): BTNodeData => ({
    type,
    id: `n${++n}`,
    ...(label ? { label } : {}),
    ...(params ? { params } : {}),
    ...(children ? { children } : {}),
  });
}

const empty = (): BTFile => ({ format: 'hero-bt', version: 1, blackboard: {}, root: null });

/** 新檔案：每秒數一次的小範例 */
export function newFile(): BTFile {
  const n = builder();
  return {
    ...empty(),
    blackboard: { count: { type: 'number', default: 0 } },
    root: n(
      'sequence',
      undefined,
      [n('add', { key: 'count', amount: 1 }), n('log', { message: '第 {count} 次' }), n('wait', { seconds: 1 })],
      '每秒數一次',
    ),
  };
}

/** 範例（新增檔案時可以選） */
export const EXAMPLES: { name: string; title: string; description: string; make: () => BTFile }[] = [
  {
    name: 'guard',
    title: '守衛',
    description: '巡邏；看到玩家就追；追丟了去最後看到的地方找，再回去巡邏',
    make() {
      const n = builder();
      return {
        ...empty(),
        blackboard: {
          points: {
            type: 'vec3[]',
            default: [
              [-6, 0, -5],
              [5, 0, -5],
              [5, 0, 4],
              [-4, 0, 4],
            ],
          },
          index: { type: 'number', default: 0 },
          target: { type: 'entity', default: null },
          lastSeen: { type: 'vec3', default: null },
        },
        root: n(
          'selector',
          undefined,
          [
            n(
              'reactive',
              undefined,
              [
                n(
                  'canSee',
                  { target: 'Player', range: 8, fov: 110, occlusion: 'navgrid', store: 'target' },
                  undefined,
                  '看得到玩家？',
                ),
                n('chase', { target: '$target', speed: 3.2, remember: 'lastSeen' }, undefined, '追過去'),
              ],
              '追擊',
            ),
            n(
              'sequence',
              undefined,
              [
                n('check', { key: 'lastSeen', op: 'set' }, undefined, '有線索？'),
                n('succeed', undefined, [
                  n('timeout', { seconds: 8 }, [
                    n('moveTo', { target: '$lastSeen', speed: 2.2 }, undefined, '去最後看到的地方'),
                  ]),
                ]),
                n('wait', { seconds: 1.5 }, undefined, '四處看看'),
                n('set', { key: 'lastSeen', value: null }, undefined, '放棄'),
              ],
              '搜尋',
            ),
            n('patrol', { points: 'points', index: 'index', speed: 1.6, pause: 1 }, undefined, '巡邏'),
          ],
          '守衛',
        ),
      };
    },
  },
  {
    name: 'critter',
    title: '膽小的動物',
    description: '玩家靠近就逃跑；平常隨便走走、停下來休息',
    make() {
      const n = builder();
      return {
        ...empty(),
        root: n(
          'selector',
          undefined,
          [
            n(
              'reactive',
              undefined,
              [
                n('inRange', { target: 'Player', distance: 4 }, undefined, '玩家靠近？'),
                n('flee', { target: 'Player', speed: 4.5, distance: 7 }, undefined, '逃跑'),
              ],
              '逃跑',
            ),
            n(
              'sequence',
              undefined,
              [
                n('succeed', undefined, [n('timeout', { seconds: 3 }, [n('wander', { speed: 1.2 })])]),
                n('stop'),
                n('wait', { seconds: 1, max: 2.5 }, undefined, '休息'),
              ],
              '閒晃',
            ),
          ],
          '動物',
        ),
      };
    },
  },
  {
    name: 'turret',
    title: '砲塔',
    description: '不會移動；看到玩家就轉過去，每秒發出一次 shoot 事件（遊戲程式負責開火）',
    make() {
      const n = builder();
      return {
        ...empty(),
        blackboard: { target: { type: 'entity', default: null }, shots: { type: 'number', default: 0 } },
        root: n(
          'selector',
          undefined,
          [
            n(
              'reactive',
              undefined,
              [
                n(
                  'canSee',
                  { target: 'Player', range: 9, fov: 360, occlusion: 'navgrid', store: 'target' },
                  undefined,
                  '看得到玩家？',
                ),
                n('lookAt', { target: '$target' }, undefined, '瞄準'),
                n('cooldown', { seconds: 1 }, [
                  n('sequence', undefined, [
                    n('emit', { event: 'shoot', value: '$target' }, undefined, '開火'),
                    n('add', { key: 'shots', amount: 1 }),
                  ]),
                ]),
              ],
              '攻擊',
            ),
            n('wait', { seconds: 0.2 }, undefined, '待命'),
          ],
          '砲塔',
        ),
      };
    },
  },
  {
    name: 'follower',
    title: '跟班',
    description: '跟著玩家走，保持一點距離；跟上了就停下',
    make() {
      const n = builder();
      return {
        ...empty(),
        root: n(
          'selector',
          undefined,
          [
            n(
              'reactive',
              undefined,
              [
                n(
                  'invert',
                  undefined,
                  [n('inRange', { target: 'Player', distance: 3 }, undefined, '離玩家很近')],
                  '離玩家太遠？',
                ),
                n('moveTo', { target: 'Player', speed: 3.5, stopDistance: 1.8 }, undefined, '跟上'),
              ],
              '跟上玩家',
            ),
            n('sequence', undefined, [n('stop'), n('lookAt', { target: 'Player' })], '待在旁邊'),
          ],
          '跟班',
        ),
      };
    },
  },
];

// ───────── 走訪、尋找 ─────────

/** 依序走訪每個節點（先父後子） */
export function walk(
  node: BTNodeData | null,
  fn: (n: BTNodeData, parent: BTNodeData | null, depth: number) => void,
): void {
  const go = (n: BTNodeData, parent: BTNodeData | null, depth: number) => {
    fn(n, parent, depth);
    for (const c of n.children ?? []) go(c, n, depth + 1);
  };
  if (node) go(node, null, 0);
}

/** 依 id 找節點 */
export function findNode(file: BTFile, id: string | null): BTNodeData | null {
  let found: BTNodeData | null = null;
  if (id)
    walk(file.root, (n) => {
      if (n.id === id) found = n;
    });
  return found;
}

/** 父節點（根節點或找不到時是 null） */
export function parentOf(file: BTFile, id: string): BTNodeData | null {
  let found: BTNodeData | null = null;
  walk(file.root, (n, parent) => {
    if (n.id === id) found = parent;
  });
  return found;
}

/** a 是不是 b 本身或 b 的子孫 */
export function isInside(file: BTFile, a: string, b: string): boolean {
  const top = findNode(file, b);
  let inside = false;
  walk(top, (n) => {
    if (n.id === a) inside = true;
  });
  return inside;
}

/** 最多可以有幾個子節點（不認識的節點種類當作動作：0 個） */
export function capacityOf(n: BTNodeData): number {
  const def = defOf(n.type);
  return def ? childLimits(def.category)[1] : 0;
}

/** 放不進子節點的原因 */
function fullReason(parent: BTNodeData): string {
  const def = defOf(parent.type);
  return !def || def.category === 'condition' || def.category === 'action'
    ? '條件、動作節點不能有子節點'
    : '裝飾節點只能有一個子節點';
}

/** 還可以再放子節點嗎 */
export function canAcceptChild(n: BTNodeData): boolean {
  return (n.children?.length ?? 0) < capacityOf(n);
}

// ───────── 修改（都直接改 file） ─────────

/** 依種類建立一個新節點（參數先不填，用預設值） */
export function createNode(file: BTFile, type: string): BTNodeData {
  const node: BTNodeData = { type, id: nextId(file) };
  // 需要黑板欄位的參數：自動選第一個型別相符的
  const def = defOf(type);
  for (const [k, p] of Object.entries(def?.params ?? {})) {
    if (p.type !== 'key' || p.optional) continue;
    const key = Object.entries(file.blackboard).find(([, f]) => !p.keyTypes || p.keyTypes.includes(f.type))?.[0];
    if (key) node.params = { ...node.params, [k]: key };
  }
  return node;
}

/** 從父節點拿掉（不刪子節點；回傳拿掉的節點） */
export function detach(file: BTFile, id: string): BTNodeData | null {
  if (file.root?.id === id) {
    const r = file.root;
    file.root = null;
    return r;
  }
  const parent = parentOf(file, id);
  if (!parent?.children) return null;
  const i = parent.children.findIndex((c) => c.id === id);
  const [n] = parent.children.splice(i, 1);
  if (!parent.children.length) delete parent.children;
  return n;
}

/**
 * 放進樹裡：parentId 為 null 時當根節點（原本的根節點變成它的子節點，可以的話）。
 * @returns 失敗時的原因
 */
export function insert(file: BTFile, node: BTNodeData, parentId: string | null, index = Infinity): string | null {
  if (parentId === null) {
    if (file.root) {
      if (!canAcceptChild(node)) return '已經有根節點了：新節點要是流程或裝飾節點，才能把原本的樹放在它下面';
      node.children = [...(node.children ?? []), file.root];
    }
    file.root = node;
    return null;
  }
  const parent = findNode(file, parentId);
  if (!parent) return '找不到要放進去的節點';
  if (!canAcceptChild(parent)) return fullReason(parent);
  const children = (parent.children ??= []);
  children.splice(Math.max(0, Math.min(index, children.length)), 0, node);
  return null;
}

/**
 * 搬移節點到 parentId 底下的 index（同一個父節點時 index 是拿掉之前的位置）
 * @returns 失敗時的原因
 */
export function move(file: BTFile, id: string, parentId: string, index: number): string | null {
  if (isInside(file, parentId, id)) return '不能放進自己裡面';
  const oldParent = parentOf(file, id);
  const parent = findNode(file, parentId);
  if (!parent) return '找不到要放進去的節點';
  if (oldParent !== parent && !canAcceptChild(parent)) return fullReason(parent);
  let at = index;
  if (oldParent === parent) {
    const from = parent.children!.findIndex((c) => c.id === id);
    if (from < at) at--;
  }
  const node = detach(file, id);
  if (!node) return '只能搬移根節點以外的節點';
  return insert(file, node, parentId, at);
}

/** 刪除節點（連同子節點） */
export function remove(file: BTFile, id: string): void {
  detach(file, id);
}

/** 刪除節點，但保留子節點（放回原本的位置；父節點放不下時失敗） */
export function unwrap(file: BTFile, id: string): string | null {
  const node = findNode(file, id);
  if (!node) return '找不到節點';
  const kids = node.children ?? [];
  const parent = parentOf(file, id);
  if (!parent) {
    if (kids.length !== 1) return '根節點要剛好有一個子節點才能拆開';
    file.root = kids[0];
    return null;
  }
  const i = parent.children!.findIndex((c) => c.id === id);
  if (parent.children!.length - 1 + kids.length > capacityOf(parent)) return '父節點放不下這些子節點';
  parent.children!.splice(i, 1, ...kids);
  if (!parent.children!.length) delete parent.children;
  return null;
}

/** 用新節點把它包起來（例如包進「反轉」「逾時」或新的依序執行） */
export function wrap(file: BTFile, id: string, type: string): string | null {
  const node = findNode(file, id);
  if (!node) return '找不到節點';
  const outer = createNode(file, type);
  if (capacityOf(outer) < 1) return '只能用流程或裝飾節點包起來';
  const parent = parentOf(file, id);
  outer.children = [node];
  if (!parent) file.root = outer;
  else parent.children![parent.children!.findIndex((c) => c.id === id)] = outer;
  return null;
}

/** 深層複製並換成新的 id（複製、貼上用） */
export function cloneWithNewIds(file: BTFile, node: BTNodeData): BTNodeData {
  const copy = JSON.parse(JSON.stringify(node)) as BTNodeData;
  const reserved = new Set<string>();
  walk(copy, (n) => {
    n.id = nextId(file, reserved);
    reserved.add(n.id);
  });
  return copy;
}

/** 黑板欄位改名：參數裡的 '$舊名' 與黑板欄位參數一起改 */
export function renameKey(file: BTFile, from: string, to: string): void {
  if (from === to || !file.blackboard[from]) return;
  const entries = Object.entries(file.blackboard).map(([k, v]): [string, typeof v] => [k === from ? to : k, v]);
  file.blackboard = Object.fromEntries(entries);
  walk(file.root, (n) => {
    const def = defOf(n.type);
    for (const [k, v] of Object.entries(n.params ?? {})) {
      if (v === `$${from}`) n.params![k] = `$${to}`;
      else if (v === from && def?.params[k]?.type === 'key') n.params![k] = to;
    }
  });
}

/** 有多少節點引用這個黑板欄位 */
export function keyUsage(file: BTFile, key: string): number {
  let count = 0;
  walk(file.root, (n) => {
    const def = defOf(n.type);
    if (
      Object.entries(n.params ?? {}).some(([k, v]) => v === `$${key}` || (v === key && def?.params[k]?.type === 'key'))
    )
      count++;
  });
  return count;
}

/** 型別相符的黑板欄位名稱 */
export function keysOfType(file: BTFile, types?: readonly BTValueType[]): string[] {
  return Object.entries(file.blackboard)
    .filter(([, f]) => !types || types.includes(f.type))
    .map(([k]) => k);
}

// ───────── 顯示 ─────────

const fmt = (n: number) => String(Math.round(n * 100) / 100);

/** 參數值顯示成短文字 */
export function formatValue(v: unknown): string {
  if (v === null || v === undefined) return '空';
  if (typeof v === 'number') return fmt(v);
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (Array.isArray(v)) return `(${v.map((x) => (typeof x === 'number' ? fmt(x) : String(x))).join(', ')})`;
  if (typeof v === 'string') return v === '' ? '（空字串）' : v;
  return JSON.stringify(v);
}

/** 節點方塊上的參數摘要（最多三項） */
export function summaryOf(n: BTNodeData): string[] {
  const def = defOf(n.type);
  if (!def)
    return Object.entries(n.params ?? {})
      .slice(0, 3)
      .map(([k, v]) => `${k}: ${formatValue(v)}`);
  const out: string[] = [];
  for (const [k, p] of Object.entries(def.params)) {
    const v = n.params?.[k] ?? p.default;
    if (p.type === 'key') {
      if (v) out.push(`${p.label} ${v}`);
      continue;
    }
    if (p.type === 'select') {
      const label = p.options?.find(([o]) => o === v)?.[1] ?? String(v);
      if (v !== p.default || Object.keys(def.params).length <= 2) out.push(label);
      continue;
    }
    // 數字：0 代表「不使用」時不顯示
    if (p.type === 'number' && v === p.default && (v === 0 || Object.keys(def.params).length > 2)) continue;
    const unit =
      p.unit && typeof v === 'number'
        ? p.unit === '度'
          ? '°'
          : p.unit === '秒'
            ? 's'
            : p.unit === '公尺'
              ? 'm'
              : ''
        : '';
    out.push(
      `${p.type === 'target' || p.type === 'position' || p.type === 'string' || p.type === 'value' ? '' : `${p.label} `}${formatValue(v)}${unit}`,
    );
  }
  return out.slice(0, 3);
}

/** 分類的顯示名稱與顏色 */
export const CATEGORY_INFO: Record<string, { title: string; color: string }> = {
  composite: { title: '流程', color: '#8ecae6' },
  decorator: { title: '裝飾', color: '#c39bd3' },
  condition: { title: '條件', color: '#ffd166' },
  action: { title: '動作', color: '#9acd32' },
  custom: { title: '自訂', color: '#f4a261' },
  unknown: { title: '未知', color: '#ff6b6b' },
};

/** 節點的分類鍵（給顏色用） */
export function categoryKey(n: BTNodeData): string {
  const d = defOf(n.type);
  if (!d) return 'unknown';
  if (!d.builtin) return 'custom';
  return d.category;
}
