/**
 * 混合樹的圖：一維是一條線、二維是一個平面。
 *
 * - 點：混合裡的片段（拖曳改位置，對齊 0.05；按住 Alt 不對齊）
 * - 紅點：預覽時輸入目前的值（拖曳空白處設定預覽的輸入）
 * - 每個片段旁的圓（一維是長條）：目前的權重
 */
import { type AnimationBlendDef, blendWeights } from '../../animation/StateMachine';
import { h } from '../shared/dom';

const NS = 'http://www.w3.org/2000/svg';
const W = 300;
const H1 = 84;
const H2 = 260;
const PAD = 26;

export interface BlendViewEvents {
  /** 片段拖到新的位置（放開時） */
  move(index: number, at: number | [number, number]): void;
  /** 拖曳空白處：設定預覽的輸入 */
  setInput(x: number, y: number | null): void;
}

const svg = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}) => {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
};
const snap = (v: number, on: boolean) => (on ? Math.round(v * 20) / 20 : Math.round(v * 1000) / 1000);
const fmt = (v: number) => String(Math.round(v * 100) / 100);

export class BlendView {
  /** 放進屬性面板的元素 */
  readonly el: HTMLDivElement;
  private readonly root: SVGSVGElement;
  private blend: AnimationBlendDef | null = null;
  private live: [number, number] | null = null;
  /** 座標範圍：一維 [min, max]；二維 ±r */
  private min = 0;
  private max = 1;
  private dragging = false;
  private readonly weightEls: { circle: SVGElement; label: SVGTextElement; index: number }[] = [];
  private liveEl: SVGElement | null = null;
  private readonly note: HTMLDivElement;

  constructor(private readonly events: BlendViewEvents) {
    this.el = h('div', 'blend-view');
    this.root = svg('svg') as SVGSVGElement;
    this.note = h('div', 'blend-note');
    this.el.append(this.root, this.note);
    this.root.addEventListener('pointerdown', (e) => this.dragLive(e));
  }

  private get twoD(): boolean {
    return this.blend?.inputY !== undefined;
  }

  /**
   * 畫混合樹
   * @param blend 混合樹
   */
  render(blend: AnimationBlendDef): void {
    if (this.dragging) return;
    this.blend = blend;
    const pts = blend.clips.map((c) => c.at);
    if (this.twoD) {
      const r = Math.max(1, ...pts.flatMap((p) => (Array.isArray(p) ? p.map(Math.abs) : [])));
      this.min = -r * 1.15;
      this.max = r * 1.15;
    } else {
      const xs = pts.filter((p): p is number => typeof p === 'number');
      const lo = Math.min(0, ...xs);
      const hi = Math.max(lo + 1, ...xs);
      const pad = (hi - lo) * 0.08;
      this.min = lo - pad;
      this.max = hi + pad;
    }
    this.draw();
  }

  /**
   * 預覽時輸入目前的值（每幀呼叫；沒有預覽時 null）
   * @param x 橫軸的值
   * @param y 縱軸的值
   */
  setLive(x: number | undefined, y: number | undefined): void {
    const next: [number, number] | null = x === undefined ? null : [x, y ?? 0];
    if (next && this.live && next[0] === this.live[0] && next[1] === this.live[1]) return;
    this.live = next;
    this.drawLive();
  }

  private sx(v: number): number {
    return PAD + ((v - this.min) / (this.max - this.min)) * (W - PAD * 2);
  }
  private sy(v: number): number {
    // 二維：上面是 +y
    return PAD + ((this.max - v) / (this.max - this.min)) * (H2 - PAD * 2);
  }
  private fromScreen(e: PointerEvent): [number, number] {
    const ctm = this.root.getScreenCTM();
    const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm?.inverse());
    const x = this.min + ((pt.x - PAD) / (W - PAD * 2)) * (this.max - this.min);
    const y = this.max - ((pt.y - PAD) / (H2 - PAD * 2)) * (this.max - this.min);
    return [x, y];
  }

  private draw(): void {
    const b = this.blend;
    const root = this.root;
    root.replaceChildren();
    this.weightEls.length = 0;
    if (!b) return;
    const twoD = this.twoD;
    root.setAttribute('viewBox', `0 0 ${W} ${twoD ? H2 : H1}`);
    if (twoD) {
      // 格線與軸
      root.append(svg('rect', { x: PAD, y: PAD, width: W - PAD * 2, height: H2 - PAD * 2, class: 'bv-area' }));
      root.append(svg('line', { x1: this.sx(0), y1: PAD, x2: this.sx(0), y2: H2 - PAD, class: 'bv-axis' }));
      root.append(svg('line', { x1: PAD, y1: this.sy(0), x2: W - PAD, y2: this.sy(0), class: 'bv-axis' }));
      // 軸的名稱放在區域外面（不和片段的名稱重疊）
      const t1 = svg('text', { x: W - PAD, y: H2 - 8, class: 'bv-axis-label', 'text-anchor': 'end' });
      t1.textContent = `${b.input || '（橫軸）'} →`;
      const t2 = svg('text', { x: PAD, y: PAD - 8, class: 'bv-axis-label' });
      t2.textContent = `↑ ${b.inputY || '（縱軸）'}`;
      root.append(t1, t2);
    } else {
      const y = 48;
      root.append(svg('line', { x1: PAD, y1: y, x2: W - PAD, y2: y, class: 'bv-axis' }));
      const t = svg('text', { x: PAD, y: 12, class: 'bv-axis-label' });
      t.textContent = `${b.input || '（輸入）'} →`;
      root.append(t);
    }
    b.clips.forEach((c, index) => {
      const at = c.at;
      const [px, py] = twoD
        ? Array.isArray(at)
          ? [this.sx(at[0]), this.sy(at[1])]
          : [this.sx(0), this.sy(0)]
        : [this.sx(typeof at === 'number' ? at : 0), 48];
      const g = svg('g', { class: 'bv-point' });
      const weight = twoD
        ? svg('circle', { cx: px, cy: py, r: 0, class: 'bv-weight' })
        : svg('rect', { x: px - 5, y: 48, width: 10, height: 0, class: 'bv-weight' });
      const dot = svg('circle', { cx: px, cy: py, r: 6, class: 'bv-dot' });
      const label = svg('text', {
        x: px,
        y: twoD ? py - 10 : 70,
        class: 'bv-label',
        'text-anchor': 'middle',
      }) as SVGTextElement;
      label.textContent = c.clip || '？';
      const title = svg('title');
      title.textContent = `${c.clip}　${Array.isArray(at) ? `[${at.map(fmt).join(', ')}]` : fmt(Number(at))}\n拖曳改位置（Alt：不對齊）`;
      g.append(weight, dot, label, title);
      g.addEventListener('pointerdown', (e) => this.dragPoint(e, index, g));
      root.append(g);
      this.weightEls.push({ circle: weight, label, index });
    });
    this.liveEl = svg('g', { class: 'bv-live' });
    root.append(this.liveEl);
    this.drawLive();
  }

  private drawLive(): void {
    const b = this.blend;
    const live = this.liveEl;
    if (!b || !live) return;
    live.replaceChildren();
    const twoD = this.twoD;
    if (!this.live) {
      for (const w of this.weightEls) setWeight(w.circle, 0, twoD);
      this.note.textContent = '預覽時紅點是輸入目前的值；拖曳空白處設定預覽的輸入';
      return;
    }
    const [x, y] = this.live;
    const weights = blendWeights(b, x, y);
    for (const w of this.weightEls) setWeight(w.circle, weights[b.clips[w.index].clip] ?? 0, twoD);
    const cx = this.sx(Math.min(this.max, Math.max(this.min, x)));
    const cy = twoD ? this.sy(Math.min(this.max, Math.max(this.min, y))) : 48;
    live.append(svg('circle', { cx, cy, r: 5, class: 'bv-live-dot' }));
    const parts = Object.entries(weights)
      .filter(([, w]) => w > 0.005)
      .sort((p, q) => q[1] - p[1])
      .map(([n, w]) => `${n} ${Math.round(w * 100)}%`);
    this.note.textContent = `${twoD ? `(${fmt(x)}, ${fmt(y)})` : fmt(x)}　${parts.join('、') || '—'}`;
  }

  /** 拖曳片段的點 */
  private dragPoint(e: PointerEvent, index: number, g: SVGGElement): void {
    if (e.button !== 0 || !this.blend) return;
    e.stopPropagation();
    e.preventDefault();
    try {
      g.setPointerCapture(e.pointerId);
    } catch {
      /* 指標已經不在了 */
    }
    this.dragging = true;
    const twoD = this.twoD;
    let at: number | [number, number] = this.blend.clips[index].at;
    let moved = false;
    const move = (ev: PointerEvent) => {
      moved = true;
      const [x, y] = this.fromScreen(ev);
      at = twoD ? [snap(x, !ev.altKey), snap(y, !ev.altKey)] : snap(x, !ev.altKey);
      const px = this.sx(Array.isArray(at) ? at[0] : at);
      const py = twoD ? this.sy((at as [number, number])[1]) : 48;
      for (const c of g.querySelectorAll('circle')) {
        c.setAttribute('cx', String(px));
        c.setAttribute('cy', String(py));
      }
      const rect = g.querySelector('rect');
      rect?.setAttribute('x', String(px - 5));
      const label = g.querySelector('text');
      label?.setAttribute('x', String(px));
      if (twoD) label?.setAttribute('y', String(py - 10));
      this.note.textContent = `${this.blend?.clips[index].clip}：${Array.isArray(at) ? `[${at.map(fmt).join(', ')}]` : fmt(at)}`;
    };
    const up = () => {
      g.removeEventListener('pointermove', move);
      g.removeEventListener('pointerup', up);
      g.removeEventListener('pointercancel', up);
      this.dragging = false;
      if (moved) this.events.move(index, at);
    };
    g.addEventListener('pointermove', move);
    g.addEventListener('pointerup', up);
    g.addEventListener('pointercancel', up);
  }

  /** 拖曳空白處：設定預覽的輸入 */
  private dragLive(e: PointerEvent): void {
    if (e.button !== 0 || !this.blend) return;
    e.preventDefault();
    try {
      this.root.setPointerCapture(e.pointerId);
    } catch {
      /* 指標已經不在了 */
    }
    const twoD = this.twoD;
    const set = (ev: PointerEvent) => {
      const [x, y] = this.fromScreen(ev);
      const cx = Math.round(Math.min(this.max, Math.max(this.min, x)) * 100) / 100;
      const cy = Math.round(Math.min(this.max, Math.max(this.min, y)) * 100) / 100;
      this.events.setInput(cx, twoD ? cy : null);
    };
    set(e);
    const up = () => {
      this.root.removeEventListener('pointermove', set);
      this.root.removeEventListener('pointerup', up);
    };
    this.root.addEventListener('pointermove', set);
    this.root.addEventListener('pointerup', up);
  }
}

function setWeight(el: SVGElement, w: number, twoD: boolean): void {
  if (twoD) el.setAttribute('r', String(w > 0.001 ? 7 + w * 22 : 0));
  else {
    const hgt = w * 34;
    el.setAttribute('y', String(48 - hgt));
    el.setAttribute('height', String(hgt));
  }
}
