/**
 * 行為樹畫布：由上往下自動排列（子節點由左到右就是執行順序），可以平移（拖曳空白處）、縮放（滾輪）。
 *
 * - 點節點選取；雙擊改名稱；拖曳節點：放在節點中間 → 變成它的子節點；放在左、右兩側 → 插到它前面、後面
 * - 節點清單的種類也可以拖進來（HTML 拖放，資料型別 BT_NODE_MIME）
 * - 預覽執行時 setStatus 只更新顏色（不重畫）
 */
import type { BTFile, BTIssue, BTNodeData, BTStatus } from '../../ai';
import { h } from '../shared/dom';
import { canAcceptChild, categoryKey, defOf, findNode, isInside, parentOf, summaryOf } from './model';

/** 節點清單拖進畫布時，dataTransfer 裡的型別（值是節點種類） */
export const BT_NODE_MIME = 'application/x-bt-node';

const W = 184;
const H = 66;
const GAP_X = 18;
const GAP_Y = 52;

/** 放下的位置：放進 parentId 底下第 index 個（parentId 為 null：當根節點） */
export interface DropTarget {
  parentId: string | null;
  index: number;
}

export interface TreeViewEvents {
  select(id: string | null): void;
  /** 搬移節點 */
  move(id: string, to: DropTarget): void;
  /** 從節點清單拖進來 */
  add(type: string, to: DropTarget): void;
  /** 雙擊：改名稱 */
  rename(id: string): void;
  /** 摺疊、展開 */
  toggleCollapse(id: string): void;
}

interface Laid {
  node: BTNodeData;
  x: number;
  y: number;
  /** 子樹寬度 */
  width: number;
  children: Laid[];
}

/** 執行狀態：status 是這一次執行的結果；fresh：這一次有執行到 */
export type NodeRunState = { status: BTStatus; fresh: boolean };

export class TreeView {
  private readonly world: HTMLDivElement;
  private readonly svg: SVGSVGElement;
  private readonly dropMark: HTMLDivElement;
  private file: BTFile | null = null;
  private selected: string | null = null;
  private els = new Map<string, HTMLDivElement>();
  private edges = new Map<string, SVGPathElement>();
  private pan = { x: 40, y: 30 };
  private zoom = 1;
  private bounds = { width: 0, height: 0 };
  private fitted = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly events: TreeViewEvents,
  ) {
    root.classList.add('tree-viewport');
    this.world = h('div', 'tree-world');
    this.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.svg.classList.add('tree-edges');
    this.dropMark = h('div', 'drop-mark');
    this.dropMark.hidden = true;
    this.world.append(this.svg);
    root.append(this.world, this.dropMark);
    this.bindPanZoom();
    this.bindPaletteDrop();
  }

  /**
   * 重畫整棵樹
   * @param file 行為樹
   * @param selected 選取的節點
   * @param issues 檢查出的問題
   * @param breakpoints 有中斷點的節點
   */
  render(file: BTFile, selected: string | null, issues: readonly BTIssue[], breakpoints: ReadonlySet<string>): void {
    this.file = file;
    this.selected = selected;
    for (const el of this.els.values()) el.remove();
    this.els.clear();
    this.edges.clear();
    this.svg.innerHTML = '';
    const byNode = new Map<string, BTIssue[]>();
    for (const i of issues) if (i.id) byNode.set(i.id, [...(byNode.get(i.id) ?? []), i]);

    if (!file.root) {
      this.bounds = { width: 0, height: 0 };
      const hint = h('div', 'tree-empty', '從左邊的節點清單點一下或拖進來，開始建立行為樹');
      this.els.set('', hint as HTMLDivElement);
      this.root.append(hint);
      return;
    }
    const laid = layout(file.root, 0);
    let maxX = 0;
    let maxY = 0;
    const draw = (l: Laid, parent: Laid | null, index: number, parentDisabled: boolean) => {
      maxX = Math.max(maxX, l.x + W);
      maxY = Math.max(maxY, l.y + H);
      const disabled = parentDisabled || !!l.node.disabled;
      this.world.append(this.nodeEl(l, parent, index, byNode.get(l.node.id) ?? [], breakpoints, disabled));
      if (parent) {
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        const x1 = parent.x + W / 2;
        const y1 = parent.y + H;
        const x2 = l.x + W / 2;
        const y2 = l.y;
        const my = (y1 + y2) / 2;
        path.setAttribute('d', `M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`);
        if (disabled) path.classList.add('off');
        this.svg.append(path);
        this.edges.set(l.node.id, path);
      }
      l.children.forEach((c, i) => draw(c, l, i, disabled));
    };
    draw(laid, null, 0, false);
    this.bounds = { width: maxX, height: maxY };
    this.svg.setAttribute('width', String(maxX + 20));
    this.svg.setAttribute('height', String(maxY + 20));
    if (!this.fitted) {
      this.fitted = true;
      requestAnimationFrame(() => this.fit());
    }
    this.apply();
  }

  /** 換檔案時：下次重畫後自動縮放到看得到整棵樹 */
  resetView(): void {
    this.fitted = false;
  }

  /** 縮放、平移到看得到整棵樹 */
  fit(): void {
    const r = this.root.getBoundingClientRect();
    if (!this.bounds.width || !r.width) return;
    const z = Math.min(1.2, (r.width - 60) / this.bounds.width, (r.height - 50) / this.bounds.height);
    this.zoom = Math.max(0.25, z);
    this.pan = {
      x: (r.width - this.bounds.width * this.zoom) / 2,
      y: Math.max(20, (r.height - this.bounds.height * this.zoom) / 2),
    };
    this.apply();
  }

  /** 讓節點出現在畫面裡（鍵盤選取時） */
  reveal(id: string): void {
    const el = this.els.get(id);
    if (!el) return;
    const r = this.root.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    let dx = 0;
    let dy = 0;
    if (b.left < r.left + 10) dx = r.left + 10 - b.left;
    else if (b.right > r.right - 10) dx = r.right - 10 - b.right;
    if (b.top < r.top + 10) dy = r.top + 10 - b.top;
    else if (b.bottom > r.bottom - 10) dy = r.bottom - 10 - b.bottom;
    if (dx || dy) {
      this.pan.x += dx;
      this.pan.y += dy;
      this.apply();
    }
  }

  /**
   * 執行狀態（預覽）：這一次執行到的節點依結果上色，沒執行到的變淡；null 清除
   * @param states 節點 id → 狀態
   */
  setStatus(states: ReadonlyMap<string, NodeRunState> | null): void {
    this.root.classList.toggle('running', states !== null);
    for (const [id, el] of this.els) {
      const s = states?.get(id);
      el.classList.remove('st-running', 'st-success', 'st-failure', 'stale');
      const edge = this.edges.get(id);
      edge?.classList.remove('st-running', 'st-success', 'st-failure');
      if (!states) continue;
      if (!s?.fresh) {
        el.classList.add('stale');
        continue;
      }
      el.classList.add(`st-${s.status}`);
      edge?.classList.add(`st-${s.status}`);
    }
  }

  // ───────── 節點 ─────────

  private nodeEl(
    l: Laid,
    parent: Laid | null,
    index: number,
    issues: BTIssue[],
    breakpoints: ReadonlySet<string>,
    disabled: boolean,
  ): HTMLDivElement {
    const n = l.node;
    const def = defOf(n.type);
    const el = h('div', `bt-node cat-${categoryKey(n)}`);
    el.dataset.id = n.id;
    el.style.left = `${l.x}px`;
    el.style.top = `${l.y}px`;
    el.style.width = `${W}px`;
    el.style.height = `${H}px`;
    if (n.id === this.selected) el.classList.add('selected');
    if (disabled) el.classList.add('disabled');
    const level = issues.some((i) => i.level === 'error') ? 'error' : issues.length ? 'warn' : '';
    if (level) el.classList.add(`issue-${level}`);
    el.title = [
      `${def?.title ?? n.type}（${n.type}）`,
      n.comment ?? '',
      ...issues.map((i) => `${i.level === 'error' ? '✖' : '⚠'} ${i.message}`),
    ]
      .filter(Boolean)
      .join('\n');

    const head = h('div', 'bt-head');
    head.append(h('span', 'bt-icon', def?.icon ?? '?'), h('span', 'bt-label', n.label || def?.title || n.type));
    if (breakpoints.has(n.id)) head.append(h('span', 'bt-bp', '●'));
    if (level) head.append(h('span', `bt-issue ${level}`, level === 'error' ? '✖' : '⚠'));
    const sub = h('div', 'bt-type', n.label ? (def?.title ?? n.type) : n.type);
    if (n.comment) sub.append(h('span', 'bt-comment', ' 💬'));
    const summary = h('div', 'bt-sum', summaryOf(n).join(' · '));
    el.append(head, sub, summary);
    // 依序執行類的子節點：左上角顯示第幾個
    if (parent && (parent.node.children?.length ?? 0) > 1) el.append(h('span', 'bt-order', index + 1));
    const kids = n.children?.length ?? 0;
    if (kids) {
      const toggle = h('button', 'bt-collapse', n.collapsed ? `+${countAll(n) - 1}` : '−');
      toggle.title = n.collapsed ? '展開子節點' : '摺疊子節點';
      toggle.addEventListener('pointerdown', (e) => e.stopPropagation());
      toggle.addEventListener('click', (e) => {
        e.stopPropagation();
        this.events.toggleCollapse(n.id);
      });
      el.append(toggle);
    }
    el.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      this.events.rename(n.id);
    });
    el.addEventListener('pointerdown', (e) => this.startNodeDrag(e, n.id));
    this.els.set(n.id, el);
    return el;
  }

  // ───────── 拖曳 ─────────

  /** 滑鼠下的放置位置（沒有可以放的地方時是 null） */
  private dropAt(
    x: number,
    y: number,
    dragging: string | null,
  ): (DropTarget & { el: HTMLElement; zone: string }) | null {
    const file = this.file;
    if (!file) return null;
    if (!file.root) return { parentId: null, index: 0, el: this.root, zone: 'root' };
    const el = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>('.bt-node');
    const id = el?.dataset.id;
    if (!el || !id) return null;
    if (dragging && isInside(file, id, dragging)) return null;
    const node = findNode(file, id)!;
    const r = el.getBoundingClientRect();
    const fx = (x - r.left) / r.width;
    const parent = parentOf(file, id);
    const asChild = () =>
      canAcceptChild(node) || (dragging !== null && node.children?.some((c) => c.id === dragging))
        ? { parentId: id, index: node.children?.length ?? 0, el, zone: 'child' }
        : null;
    if (parent && (fx < 0.28 || fx > 0.72)) {
      const i = parent.children!.findIndex((c) => c.id === id);
      const sameParent = dragging !== null && parent.children!.some((c) => c.id === dragging);
      if (!sameParent && !canAcceptChild(parent)) return asChild();
      return { parentId: parent.id, index: fx < 0.28 ? i : i + 1, el, zone: fx < 0.28 ? 'before' : 'after' };
    }
    return asChild();
  }

  private showDrop(t: { el: HTMLElement; zone: string } | null): void {
    for (const el of this.root.querySelectorAll('.drop-into')) el.classList.remove('drop-into');
    this.dropMark.hidden = true;
    if (!t) return;
    if (t.zone === 'child' || t.zone === 'root') {
      t.el.classList.add('drop-into');
      return;
    }
    const r = t.el.getBoundingClientRect();
    const base = this.root.getBoundingClientRect();
    this.dropMark.hidden = false;
    this.dropMark.style.left = `${(t.zone === 'before' ? r.left - 9 : r.right + 5) - base.left}px`;
    this.dropMark.style.top = `${r.top - base.top}px`;
    this.dropMark.style.height = `${r.height}px`;
  }

  private startNodeDrag(e: PointerEvent, id: string): void {
    if (e.button !== 0) return;
    e.stopPropagation();
    const sx = e.clientX;
    const sy = e.clientY;
    let ghost: HTMLElement | null = null;
    let target: ReturnType<TreeView['dropAt']> = null;
    const isRoot = this.file?.root?.id === id;
    const moveFn = (ev: PointerEvent) => {
      if (!ghost) {
        if (isRoot || Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;
        ghost = this.els.get(id)!.cloneNode(true) as HTMLElement;
        ghost.classList.add('drag-ghost');
        ghost.style.transform = `scale(${this.zoom})`;
        document.body.append(ghost);
        this.els.get(id)?.classList.add('dragging');
      }
      ghost.style.left = `${ev.clientX + 8}px`;
      ghost.style.top = `${ev.clientY + 8}px`;
      target = this.dropAt(ev.clientX, ev.clientY, id);
      this.showDrop(target);
    };
    const up = () => {
      window.removeEventListener('pointermove', moveFn);
      window.removeEventListener('pointerup', up);
      if (!ghost) {
        this.events.select(id);
        return;
      }
      (ghost as HTMLElement).remove();
      this.els.get(id)?.classList.remove('dragging');
      this.showDrop(null);
      if (target) this.events.move(id, { parentId: target.parentId!, index: target.index });
    };
    window.addEventListener('pointermove', moveFn);
    window.addEventListener('pointerup', up);
  }

  private bindPaletteDrop(): void {
    const has = (e: DragEvent) => e.dataTransfer?.types.includes(BT_NODE_MIME);
    this.root.addEventListener('dragover', (e) => {
      if (!has(e)) return;
      const t = this.dropAt(e.clientX, e.clientY, null);
      this.showDrop(t);
      if (t) e.preventDefault();
    });
    this.root.addEventListener('dragleave', (e) => {
      if (!this.root.contains(e.relatedTarget as Node | null)) this.showDrop(null);
    });
    this.root.addEventListener('drop', (e) => {
      const type = e.dataTransfer?.getData(BT_NODE_MIME);
      const t = this.dropAt(e.clientX, e.clientY, null);
      this.showDrop(null);
      if (!type || !t) return;
      e.preventDefault();
      this.events.add(type, { parentId: t.parentId, index: t.index });
    });
  }

  private bindPanZoom(): void {
    this.root.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.button !== 1) return;
      const sx = e.clientX;
      const sy = e.clientY;
      const start = { ...this.pan };
      let moved = false;
      this.root.setPointerCapture(e.pointerId);
      const moveFn = (ev: PointerEvent) => {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) > 3) moved = true;
        this.pan = { x: start.x + ev.clientX - sx, y: start.y + ev.clientY - sy };
        this.apply();
      };
      const up = () => {
        this.root.removeEventListener('pointermove', moveFn);
        this.root.removeEventListener('pointerup', up);
        if (!moved) this.events.select(null);
      };
      this.root.addEventListener('pointermove', moveFn);
      this.root.addEventListener('pointerup', up);
    });
    this.root.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const r = this.root.getBoundingClientRect();
        const mx = e.clientX - r.left;
        const my = e.clientY - r.top;
        // 觸控板的捏合（ctrlKey）與滾輪縮放；觸控板兩指平移
        if (!e.ctrlKey && Math.abs(e.deltaX) > 0 && Math.abs(e.deltaY) < 40) {
          this.pan.x -= e.deltaX;
          this.pan.y -= e.deltaY;
        } else {
          const z = Math.min(2, Math.max(0.25, this.zoom * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015))));
          this.pan.x = mx - ((mx - this.pan.x) * z) / this.zoom;
          this.pan.y = my - ((my - this.pan.y) * z) / this.zoom;
          this.zoom = z;
        }
        this.apply();
      },
      { passive: false },
    );
  }

  private apply(): void {
    this.world.style.transform = `translate(${this.pan.x}px, ${this.pan.y}px) scale(${this.zoom})`;
  }
}

/** 子樹裡的節點數（含自己） */
function countAll(n: BTNodeData): number {
  return 1 + (n.children ?? []).reduce((s, c) => s + countAll(c), 0);
}

/** 由上往下排列：每個子樹的寬度是子節點寬度加總，父節點在子節點的正中間 */
function layout(node: BTNodeData, depth: number): Laid {
  const measure = (n: BTNodeData): number => {
    const kids = n.collapsed ? [] : (n.children ?? []);
    if (!kids.length) return W;
    return Math.max(W, kids.reduce((s, c) => s + measure(c), 0) + GAP_X * (kids.length - 1));
  };
  const place = (n: BTNodeData, left: number, d: number): Laid => {
    const width = measure(n);
    const kids = n.collapsed ? [] : (n.children ?? []);
    const children: Laid[] = [];
    const total = kids.reduce((s, c) => s + measure(c), 0) + GAP_X * Math.max(0, kids.length - 1);
    let x = left + (width - total) / 2;
    for (const c of kids) {
      const cl = place(c, x, d + 1);
      children.push(cl);
      x += cl.width + GAP_X;
    }
    return { node: n, x: left + (width - W) / 2, y: d * (H + GAP_Y), width, children };
  };
  return place(node, 0, depth);
}
