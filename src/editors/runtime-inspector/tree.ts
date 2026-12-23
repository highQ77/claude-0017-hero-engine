/** 實體清單 → 畫面上的一列一列（父子、搜尋、收合）；不碰畫面，方便測試 */
import type { DebugTree } from '../../scene/runtimeDebug';

export interface TreeRow {
  e: number;
  depth: number;
  label: string;
  /** 沒有名稱（顯示用的是元件名稱） */
  unnamed: boolean;
  children: number;
  collapsed: boolean;
  types: string[];
  scene: string;
  /** 搜尋時：自己不符合，因為底下有符合的才顯示 */
  dim: boolean;
}

/** 幾乎每個實體都有、認不出是什麼的元件 */
const GENERIC = new Set(['Name', 'Transform', 'Parent', 'SceneMember']);

/** 沒有名稱時用最有代表性的元件當名稱 */
export const labelOf = (name: string, types: readonly string[]): string =>
  name || types.find((t) => !GENERIC.has(t)) || '實體';

/**
 * @param tree 遊戲送來的清單
 * @param filter 搜尋：名稱、元件名稱、場景、編號（空白隔開時全部都要符合）
 * @param collapsed 收起來的實體（搜尋時不管）
 */
export function treeRows(tree: DebugTree, filter: string, collapsed: ReadonlySet<number>): TreeRow[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const known = new Set(tree.entities.map((x) => x.e));
  const children = new Map<number | null, DebugTree['entities']>();
  for (const x of tree.entities) {
    const p = x.parent !== null && known.has(x.parent) ? x.parent : null;
    const list = children.get(p);
    if (list) list.push(x);
    else children.set(p, [x]);
  }
  const rows: TreeRow[] = [];
  /** 回傳這一支有沒有符合的 */
  const visit = (x: DebugTree['entities'][number], depth: number, hidden: boolean): boolean => {
    const types = x.c.map((i) => tree.types[i]);
    const text = `${x.name} ${types.join(' ')} ${x.scene} #${x.e}`.toLowerCase();
    const match = words.every((w) => text.includes(w));
    const kids = children.get(x.e) ?? [];
    const closed = !words.length && collapsed.has(x.e);
    const at = rows.length;
    if (!hidden)
      rows.push({
        e: x.e,
        depth,
        label: labelOf(x.name, types),
        unnamed: !x.name,
        children: kids.length,
        collapsed: closed,
        types,
        scene: x.scene,
        dim: !match,
      });
    let any = match;
    for (const k of kids) any = visit(k, depth + 1, hidden || closed) || any;
    if (!any && !hidden) rows.length = at;
    return any;
  };
  for (const x of children.get(null) ?? []) visit(x, 0, false);
  return rows;
}
