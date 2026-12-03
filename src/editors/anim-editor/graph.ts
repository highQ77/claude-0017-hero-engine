/**
 * 狀態機的節點圖：狀態是方塊、轉換是箭頭（箭頭上寫條件摘要），位置存在檔案的 editor.positions。
 *
 * - 拖曳方塊：移動；從方塊右邊的圓點拖到另一個方塊：新增轉換（放回自己：重新進入自己）
 * - 點方塊或箭頭：選取；雙擊方塊：改名；雙擊空白處：新增狀態
 * - 拖曳空白處平移、滾輪或觸控板縮放
 * - 預覽執行時 setLive 只更新顏色與進度（不重畫）
 */
import type { AnimSMFile } from '../../animation/smFile';
import { h } from '../shared/dom';
import { ANY, type Issue, NODE_H, NODE_W, blendText, nodePositions, transitionText } from './model';

/** 選取的東西 */
export type Selection =
  | { kind: 'state'; name: string }
  /** 好幾個狀態（框選、Shift+點） */
  | { kind: 'states'; names: string[] }
  | { kind: 'transition'; index: number }
  | { kind: 'input'; name: string }
  /** 事件模式：片段的第幾個事件 */
  | { kind: 'event'; clip: string; index: number }
  | null;

export interface GraphEvents {
  select(sel: Selection): void;
  /** 拖曳方塊放開（位置已經對齊格線） */
  moveNode(name: string, x: number, y: number): void;
  /** 一起拖曳好幾個方塊放開 */
  moveNodes(moves: [name: string, x: number, y: number][]): void;
  /** 從 from 拉一條轉換到 to */
  connect(from: string, to: string): void;
  /** 在這個位置新增狀態 */
  addState(x: number, y: number): void;
  /** 雙擊：改名 */
  rename(name: string): void;
}

const SVG = 'http://www.w3.org/2000/svg';
const GRID = 10;
const snap = (v: number) => Math.round(v / GRID) * GRID;

/** 選取的狀態名稱 */
export function selectedStates(sel: Selection): string[] {
  if (sel?.kind === 'state') return [sel.name];
  if (sel?.kind === 'states') return sel.names;
  return [];
}

/** 狀態名稱清單 → 選取（0 個是 null、1 個是單一狀態） */
export function statesSelection(names: readonly string[]): Selection {
  if (!names.length) return null;
  return names.length === 1 ? { kind: 'state', name: names[0] } : { kind: 'states', names: [...names] };
}

export class GraphView {
  /** 狀態沒有片段時節點上的文字（圖層的狀態可以不播） */
  emptyText = '（還沒選片段）';
  private readonly world: HTMLDivElement;
  private readonly svg: SVGSVGElement;
  private readonly edgeLayer: SVGGElement;
  private readonly tempPath: SVGPathElement;
  private file: AnimSMFile | null = null;
  private selection: Selection = null;
  private positions = new Map<string, [number, number]>();
  private nodes = new Map<string, HTMLDivElement>();
  private edges: { path: SVGPathElement; hit: SVGPathElement; label: HTMLDivElement }[] = [];
  private pan = { x: 60, y: 60 };
  private zoom = 1;
  private fitted = false;
  private live: { state: string | null; fired: number | null } = { state: null, fired: null };

  constructor(
    private readonly root: HTMLElement,
    private readonly events: GraphEvents,
  ) {
    root.classList.add('graph-viewport');
    this.world = h('div', 'graph-world');
    this.svg = document.createElementNS(SVG, 'svg');
    this.svg.classList.add('graph-edges');
    this.svg.innerHTML =
      '<defs>' +
      '<marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="arrow-head"/></marker>' +
      '<marker id="arrow-sel" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="arrow-head sel"/></marker>' +
      '<marker id="arrow-live" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="arrow-head live"/></marker>' +
      '<marker id="arrow-bad" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="arrow-head bad"/></marker>' +
      '</defs>';
    this.edgeLayer = document.createElementNS(SVG, 'g');
    this.tempPath = document.createElementNS(SVG, 'path');
    this.tempPath.classList.add('temp-edge');
    this.svg.append(this.edgeLayer, this.tempPath);
    this.world.append(this.svg);
    root.append(this.world);
    this.bindPanZoom();
    root.addEventListener('dblclick', (e) => {
      if (e.target !== root && e.target !== this.world && e.target !== this.svg) return;
      const [x, y] = this.toWorld(e.clientX, e.clientY);
      this.events.addState(snap(x - NODE_W / 2), snap(y - NODE_H / 2));
    });
  }

  /**
   * 重畫整張圖
   * @param file 動畫狀態機檔案
   * @param selection 選取的東西
   * @param issues 檢查出的問題
   */
  render(file: AnimSMFile, selection: Selection, issues: readonly Issue[]): void {
    this.file = file;
    this.selection = selection;
    this.positions = nodePositions(file);
    for (const el of this.nodes.values()) el.remove();
    for (const e of this.edges) e.label.remove();
    this.nodes.clear();
    this.edges = [];
    this.edgeLayer.replaceChildren();

    const stateIssues = new Map<string, Issue[]>();
    const edgeIssues = new Map<number, Issue[]>();
    for (const i of issues) {
      if (i.state) stateIssues.set(i.state, [...(stateIssues.get(i.state) ?? []), i]);
      if (i.transition !== undefined) edgeIssues.set(i.transition, [...(edgeIssues.get(i.transition) ?? []), i]);
    }
    this.world.append(this.nodeEl(ANY, []));
    for (const name of Object.keys(file.states)) this.world.append(this.nodeEl(name, stateIssues.get(name) ?? []));
    file.transitions.forEach((_t, i) => this.edgeEl(i, edgeIssues.get(i) ?? []));
    this.drawEdges();
    this.applyLive();
    if (!this.fitted) {
      this.fitted = true;
      requestAnimationFrame(() => this.fit());
    }
  }

  /** 換檔案時：下次重畫時重新縮放到看得到全部 */
  resetView(): void {
    this.fitted = false;
  }

  /** 縮放到看得到全部 */
  fit(): void {
    if (!this.positions.size) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of this.positions.values()) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + NODE_W);
      maxY = Math.max(maxY, y + NODE_H);
    }
    const r = this.root.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const pad = 60;
    this.zoom = Math.min(
      1.25,
      Math.max(0.3, Math.min((r.width - pad * 2) / (maxX - minX), (r.height - pad * 2) / (maxY - minY))),
    );
    this.pan.x = (r.width - (maxX - minX) * this.zoom) / 2 - minX * this.zoom;
    this.pan.y = (r.height - (maxY - minY) * this.zoom) / 2 - minY * this.zoom;
    this.apply();
  }

  /** 新增狀態時放在畫面中間（世界座標，已經對齊格線） */
  centerPosition(): [number, number] {
    const r = this.root.getBoundingClientRect();
    const [x, y] = this.toWorld(r.left + r.width / 2, r.top + r.height / 2);
    return [snap(x - NODE_W / 2), snap(y - NODE_H / 2)];
  }

  /**
   * 預覽執行的狀態：目前的狀態、最後一次發生的轉換（閃一下）、目前片段播到的比例
   * @param state 目前的狀態（還沒開始是 null）
   * @param fired 剛發生的轉換（沒有是 null）
   * @param progress 目前片段播到的比例（循環時取小數部分）
   */
  setLive(state: string | null, fired: number | null, progress: number): void {
    const changed = state !== this.live.state || fired !== this.live.fired;
    this.live = { state, fired };
    if (changed) this.applyLive();
    const bar = state ? this.nodes.get(state)?.querySelector<HTMLElement>('.sm-progress') : null;
    if (bar) bar.style.width = `${Math.round(Math.min(1, Math.max(0, progress)) * 100)}%`;
  }

  private applyLive(): void {
    for (const [name, el] of this.nodes) {
      el.classList.toggle('live', name === this.live.state);
      const bar = el.querySelector<HTMLElement>('.sm-progress');
      if (bar && name !== this.live.state) bar.style.width = '0';
    }
    this.edges.forEach((e, i) => {
      const fired = i === this.live.fired;
      e.path.classList.toggle('fired', fired);
      e.label.classList.toggle('fired', fired);
      if (fired) {
        // 重新觸發閃爍的動畫
        e.label.style.animation = 'none';
        void e.label.offsetWidth;
        e.label.style.animation = '';
      }
      this.updateMarker(i);
    });
  }

  private updateMarker(i: number): void {
    const e = this.edges[i];
    const sel = this.selection?.kind === 'transition' && this.selection.index === i;
    const bad = e.path.classList.contains('issue-error');
    const live = e.path.classList.contains('fired');
    e.path.setAttribute('marker-end', `url(#${sel ? 'arrow-sel' : live ? 'arrow-live' : bad ? 'arrow-bad' : 'arrow'})`);
  }

  private nodeEl(name: string, issues: Issue[]): HTMLDivElement {
    const file = this.file!;
    const isAny = name === ANY;
    const [x, y] = this.positions.get(name)!;
    const el = h('div', `sm-node${isAny ? ' any' : ''}`);
    el.dataset.name = name;
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.style.width = `${NODE_W}px`;
    el.style.height = `${NODE_H}px`;
    if (selectedStates(this.selection).includes(name)) el.classList.add('selected');
    const level = issues.some((i) => i.level === 'error') ? 'error' : issues.length ? 'warn' : '';
    if (level) el.classList.add(`issue-${level}`);
    const head = h('div', 'sm-head');
    if (isAny) {
      head.append(h('span', 'sm-name', '任何狀態'));
      el.append(head, h('div', 'sm-sub', '從這裡出去的轉換，在每個狀態都會檢查'));
      el.title = '任何狀態（*）：從這裡拉出去的轉換，不管目前在哪個狀態都會檢查（例如受傷、死亡）';
    } else {
      const s = file.states[name];
      if (file.initial === name) head.append(h('span', 'sm-start', '開始'));
      head.append(h('span', 'sm-name', name));
      if (level) head.append(h('span', `sm-issue ${level}`, level === 'error' ? '✖' : '⚠'));
      const sub = h('div', 'sm-sub');
      sub.append(h('span', 'clip', s.blend ? blendText(s.blend) : s.clip || this.emptyText));
      const flags: string[] = [];
      if (s.loop === false) flags.push('一次');
      if (s.speedInput) flags.push(`×${s.speedInput}`);
      else if (s.speed !== undefined && s.speed !== 1) flags.push(`×${s.speed}`);
      if (flags.length) sub.append(h('span', 'flags', flags.join(' ')));
      el.append(head, sub, h('div', 'sm-progress'));
      if (issues.length) el.title = issues.map((i) => i.message).join('\n');
    }
    const port = h('div', 'sm-port');
    port.title = '拖到另一個狀態：新增轉換';
    el.append(port);
    port.addEventListener('pointerdown', (e) => this.startConnect(e, name));
    el.addEventListener('pointerdown', (e) => this.startNodeDrag(e, name));
    if (!isAny)
      el.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        this.events.rename(name);
      });
    this.nodes.set(name, el);
    return el;
  }

  private edgeEl(i: number, issues: Issue[]): void {
    const file = this.file!;
    const t = file.transitions[i];
    const path = document.createElementNS(SVG, 'path');
    path.classList.add('edge');
    const hit = document.createElementNS(SVG, 'path');
    hit.classList.add('edge-hit');
    const sel = this.selection?.kind === 'transition' && this.selection.index === i;
    if (sel) path.classList.add('selected');
    const level = issues.some((x) => x.level === 'error') ? 'error' : issues.length ? 'warn' : '';
    if (level) path.classList.add(`issue-${level}`);
    const label = h('div', `edge-label${sel ? ' selected' : ''}${level ? ` issue-${level}` : ''}`);
    label.textContent = `${i + 1}. ${transitionText(t, file.inputs)}`;
    label.title = [
      `第 ${i + 1} 個轉換：${t.from === ANY ? '任何狀態' : t.from} → ${t.to}`,
      ...issues.map((x) => x.message),
    ].join('\n');
    const pick = (e: Event) => {
      e.stopPropagation();
      this.events.select({ kind: 'transition', index: i });
    };
    hit.addEventListener('pointerdown', pick);
    label.addEventListener('pointerdown', pick);
    this.edgeLayer.append(hit, path);
    this.world.append(label);
    this.edges.push({ path, hit, label });
  }

  /** 重新計算所有箭頭的位置（拖曳方塊時也呼叫） */
  private drawEdges(): void {
    const file = this.file!;
    // 同一對狀態之間的轉換錯開（兩個方向、同一個方向好幾個）
    const groups = new Map<string, number[]>();
    file.transitions.forEach((t, i) => {
      const key = [t.from, t.to].sort().join('\u0000');
      groups.set(key, [...(groups.get(key) ?? []), i]);
    });
    file.transitions.forEach((t, i) => {
      const e = this.edges[i];
      const a = this.positions.get(t.from);
      const b = this.positions.get(t.to);
      if (!a || !b) {
        e.path.setAttribute('d', '');
        e.hit.setAttribute('d', '');
        e.label.hidden = true;
        return;
      }
      e.label.hidden = false;
      let d: string;
      let mx: number;
      let my: number;
      if (t.from === t.to) {
        // 回到自己：方塊上面的一個圈
        const cx = a[0] + NODE_W / 2;
        const top = a[1];
        d = `M${cx - 24},${top} C${cx - 40},${top - 54} ${cx + 40},${top - 54} ${cx + 24},${top - 2}`;
        mx = cx;
        my = top - 48;
      } else {
        const list = groups.get([t.from, t.to].sort().join('\u0000'))!;
        const rank = list.indexOf(i);
        // 依排序後的方向決定法線，兩個方向的箭頭自然分開
        const [p, q] = t.from < t.to ? [a, b] : [b, a];
        const dx0 = q[0] - p[0];
        const dy0 = q[1] - p[1];
        const len0 = Math.hypot(dx0, dy0) || 1;
        const nx = -dy0 / len0;
        const ny = dx0 / len0;
        const off = (rank - (list.length - 1) / 2) * 16;
        const ax = a[0] + NODE_W / 2 + nx * off;
        const ay = a[1] + NODE_H / 2 + ny * off;
        const bx = b[0] + NODE_W / 2 + nx * off;
        const by = b[1] + NODE_H / 2 + ny * off;
        const [sx, sy] = clipToBox(ax, ay, bx, by, a);
        const [ex, ey] = clipToBox(bx, by, ax, ay, b);
        d = `M${sx},${sy} L${ex},${ey}`;
        // 同一對狀態之間有好幾個轉換：文字沿著線錯開，不會疊在一起
        const f =
          list.length > 1 ? 0.5 + (rank - (list.length - 1) / 2) * (0.5 / list.length) * (t.from < t.to ? 1 : -1) : 0.5;
        mx = sx + (ex - sx) * f;
        my = sy + (ey - sy) * f;
      }
      e.path.setAttribute('d', d);
      e.hit.setAttribute('d', d);
      e.label.style.left = `${mx}px`;
      e.label.style.top = `${my}px`;
      this.updateMarker(i);
    });
  }

  private startNodeDrag(e: PointerEvent, name: string): void {
    if (e.button !== 0 || (e.target as HTMLElement).classList.contains('sm-port')) return;
    e.stopPropagation();
    const el = this.nodes.get(name)!;
    const sel = selectedStates(this.selection);
    // 拖曳選取中的方塊：選取的方塊一起移動
    const group = sel.length > 1 && sel.includes(name) ? sel.filter((n) => this.nodes.has(n)) : [name];
    const starts = new Map(group.map((n) => [n, this.positions.get(n)!]));
    const sx = e.clientX;
    const sy = e.clientY;
    let moved = false;
    capture(el, e.pointerId);
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - sx) / this.zoom;
      const dy = (ev.clientY - sy) / this.zoom;
      if (!moved && Math.hypot(dx, dy) < 3) return;
      moved = true;
      for (const [n, start] of starts) {
        const p: [number, number] = [snap(start[0] + dx), snap(start[1] + dy)];
        this.positions.set(n, p);
        const nel = this.nodes.get(n)!;
        nel.style.left = `${p[0]}px`;
        nel.style.top = `${p[1]}px`;
      }
      this.drawEdges();
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      if (moved) {
        if (group.length === 1) {
          const [x, y] = this.positions.get(name)!;
          this.events.moveNode(name, x, y);
        } else this.events.moveNodes(group.map((n) => [n, ...this.positions.get(n)!]));
      } else if (name !== ANY && e.shiftKey) {
        // Shift+點：加入或拿掉
        const next = sel.includes(name) ? sel.filter((n) => n !== name) : [...sel, name];
        this.events.select(statesSelection(next));
      } else if (name !== ANY) this.events.select({ kind: 'state', name });
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  private startConnect(e: PointerEvent, from: string): void {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const p = this.positions.get(from)!;
    const ox = p[0] + NODE_W;
    const oy = p[1] + NODE_H / 2;
    let target: string | null = null;
    const move = (ev: PointerEvent) => {
      const [x, y] = this.toWorld(ev.clientX, ev.clientY);
      const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('.sm-node');
      target = hit?.dataset.name && hit.dataset.name !== ANY ? hit.dataset.name : null;
      for (const [n, el] of this.nodes) el.classList.toggle('drop-target', n === target);
      this.tempPath.setAttribute('d', `M${ox},${oy} L${x},${y}`);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      this.tempPath.setAttribute('d', '');
      for (const el of this.nodes.values()) el.classList.remove('drop-target');
      if (target) this.events.connect(from, target);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  private toWorld(clientX: number, clientY: number): [number, number] {
    const r = this.root.getBoundingClientRect();
    return [(clientX - r.left - this.pan.x) / this.zoom, (clientY - r.top - this.pan.y) / this.zoom];
  }

  private bindPanZoom(): void {
    this.root.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.button !== 1) return;
      if (e.button === 0 && e.shiftKey) return this.boxSelect(e);
      const sx = e.clientX;
      const sy = e.clientY;
      const start = { ...this.pan };
      let moved = false;
      capture(this.root, e.pointerId);
      const move = (ev: PointerEvent) => {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) > 3) moved = true;
        this.pan = { x: start.x + ev.clientX - sx, y: start.y + ev.clientY - sy };
        this.apply();
      };
      const up = () => {
        this.root.removeEventListener('pointermove', move);
        this.root.removeEventListener('pointerup', up);
        if (!moved) this.events.select(null);
      };
      this.root.addEventListener('pointermove', move);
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

  /** Shift+拖曳空白處：框選狀態（加到目前選取的狀態上） */
  private boxSelect(e: PointerEvent): void {
    e.preventDefault();
    const [x0, y0] = this.toWorld(e.clientX, e.clientY);
    const before = selectedStates(this.selection);
    const box = h('div', 'box-select');
    this.world.append(box);
    capture(this.root, e.pointerId);
    let names: string[] = [];
    const move = (ev: PointerEvent) => {
      const [x1, y1] = this.toWorld(ev.clientX, ev.clientY);
      const l = Math.min(x0, x1);
      const t = Math.min(y0, y1);
      const r = Math.max(x0, x1);
      const b = Math.max(y0, y1);
      Object.assign(box.style, { left: `${l}px`, top: `${t}px`, width: `${r - l}px`, height: `${b - t}px` });
      names = [];
      for (const [n, [px, py]] of this.positions)
        if (n !== ANY && px < r && px + NODE_W > l && py < b && py + NODE_H > t) names.push(n);
      for (const [n, el] of this.nodes) el.classList.toggle('boxed', names.includes(n));
    };
    const up = () => {
      this.root.removeEventListener('pointermove', move);
      this.root.removeEventListener('pointerup', up);
      this.root.removeEventListener('pointercancel', up);
      box.remove();
      for (const el of this.nodes.values()) el.classList.remove('boxed');
      this.events.select(statesSelection([...new Set([...before, ...names])]));
    };
    this.root.addEventListener('pointermove', move);
    this.root.addEventListener('pointerup', up);
    this.root.addEventListener('pointercancel', up);
  }

  private apply(): void {
    this.world.style.transform = `translate(${this.pan.x}px, ${this.pan.y}px) scale(${this.zoom})`;
  }
}

/** 從 (x1, y1) 往 (x2, y2) 的線，和方塊 box 的邊相交的點（線的起點在方塊裡） */
function clipToBox(x1: number, y1: number, x2: number, y2: number, box: [number, number]): [number, number] {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const pad = 3;
  const left = box[0] - pad;
  const right = box[0] + NODE_W + pad;
  const top = box[1] - pad;
  const bottom = box[1] + NODE_H + pad;
  let t = 1;
  if (dx > 0) t = Math.min(t, (right - x1) / dx);
  if (dx < 0) t = Math.min(t, (left - x1) / dx);
  if (dy > 0) t = Math.min(t, (bottom - y1) / dy);
  if (dy < 0) t = Math.min(t, (top - y1) / dy);
  return [x1 + dx * Math.max(0, t), y1 + dy * Math.max(0, t)];
}

/** 抓住指標（拖到元素外面也收得到）；指標已經放開時略過 */
function capture(el: Element, pointerId: number): void {
  try {
    el.setPointerCapture(pointerId);
  } catch {
    /* 指標已經不在了 */
  }
}
