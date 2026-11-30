/**
 * 2D 介面的網頁層：<UIWeb> 元件的真正 HTML 元素放在畫布下面的一層，跟著元件的排版位置移動；
 * 介面在元件的位置挖洞（元件自己清掉下面畫的東西，3D 畫面用 RenderPlugin.setScreenHoles 變透明），網頁就露出來。
 * 之後畫的元件（對話框、通知、下拉選單）照樣蓋在網頁上面。
 */
import type { RenderPlugin, ScreenHole } from '../render/RenderPlugin';
import type { UI2D } from './UI2D';
import type { Rect, UIElement } from './elements';
import { collectBackdropBlur, intersect, visualRect, walkVisible } from './glass';
import { num } from './draw';
import { UIWeb } from './widgets/web';
import { createWebFrame, setFrameVisible, webKeys } from './webFrames';
import { createLogger } from '../core/Logger';

const log = createLogger('ui2d');

/** 網頁元件被點到（或裡面取得焦點）：通知它和所有上層（視窗會移到最上層） */
function pressedInside(el: UIElement): void {
  for (let p: UIElement | null = el; p; p = p.parent) p.pressedInside?.();
}

/** 一個網頁元件的 HTML 元素 */
interface WebBox {
  /** 外層元素（位置、大小、裁切、圓角） */
  box: HTMLDivElement;
  /** 目前的內容（換 src、html 時重建） */
  key: string;
}

/**
 * 管理 <UIWeb> 的 HTML 元素（UIPlugin 建立；每次繪製前呼叫 update）。
 * 介面裡沒有 <UIWeb> 時什麼都不做（不會動到畫布的樣式）。
 */
export class UIWebLayer {
  private layer: HTMLDivElement | null = null;
  private readonly boxes = new Map<UIWeb, WebBox>();
  private holesKey = '';
  private layerKey = '';
  /** 滑鼠目前所在的網頁元件（這時畫布不接收滑鼠） */
  private active: UIWeb | null = null;
  private readonly cleanup: (() => void)[] = [];
  /** 上一次檢查時取得焦點的元素（點 iframe 裡面時焦點會移到 iframe 上） */
  private lastFocus: Element | null = null;
  private warnedHoles = false;
  /** 毛玻璃蓋在網頁上的地方：用 CSS backdrop-filter 模糊下面的網頁（引擎模糊不到畫布下面的 HTML） */
  private readonly frosts: HTMLDivElement[] = [];

  /**
   * @param ui 介面
   * @param render 繪製外掛（畫布、畫面上的洞）
   */
  constructor(
    private readonly ui: UI2D,
    private readonly render: RenderPlugin,
  ) {}

  /** 滑鼠目前所在的網頁元件（沒有時是 null） */
  get activeElement(): UIWeb | null {
    return this.active;
  }

  /** 每次繪製前：網頁元素跟著元件的位置、可見性、裁切；更新畫面上的洞 */
  update(): void {
    const ui = this.ui;
    const found: {
      el: UIWeb;
      rect: Rect;
      scale: number;
      visible: Rect;
      opacity: number;
      clipped: boolean;
      order: number;
    }[] = [];
    walkVisible(ui, (el, o, clip, order) => {
      if (!(el instanceof UIWeb)) return;
      // 畫在畫面上的範圍（開關視窗的動畫會縮放）
      const vr = visualRect(el);
      const rect = { x: vr.x, y: vr.y, width: vr.width, height: vr.height };
      const visible = clip ? intersect(rect, clip) : rect;
      if (visible.width > 0 && visible.height > 0)
        found.push({
          el,
          rect,
          scale: vr.scale,
          visible,
          opacity: o,
          clipped: visible.width < rect.width || visible.height < rect.height,
          order,
        });
    });
    // 洞的數量有上限（RenderPlugin 的 maxScreenHoles）：超過時只顯示最上面的幾個（繪製順序最後的）
    const max = this.render.maxScreenHoles;
    if (found.length > max) {
      if (!this.warnedHoles) {
        this.warnedHoles = true;
        log.warn(`同時顯示的網頁元件超過 ${max} 個，下面的先隱藏（RenderPlugin 的 maxScreenHoles 可以調高）`);
      }
      found.splice(0, found.length - max);
    }
    const shown = new Set(found.map((f) => f.el));
    // 移除已經不在介面裡的元件；暫時看不到的（例如在別的分頁）只隱藏，iframe 的內容保留
    for (const [el, b] of this.boxes) {
      if (el.isDestroyed || el.ctx !== ui.root?.ctx) {
        if (el.iframe) webKeys().unwatch(el.iframe);
        b.box.remove();
        this.boxes.delete(el);
        el.element = el.iframe = null;
        if (this.active === el) this.leave();
      } else if (!shown.has(el)) {
        b.box.style.display = 'none';
        setFrameVisible(el.iframe, false); // iframe 裡的 Hero 遊戲會暫停
      }
    }
    this.checkFocus();
    if (found.length === 0 && !this.layer) return;
    const layer = this.ensureLayer();
    const canvas = this.canvas;
    const r = canvas.getBoundingClientRect();
    const layerKey = `${r.left}|${r.top}|${r.width}|${r.height}`;
    if (layerKey !== this.layerKey) {
      this.layerKey = layerKey;
      Object.assign(layer.style, {
        left: `${r.left}px`,
        top: `${r.top}px`,
        width: `${r.width}px`,
        height: `${r.height}px`,
      });
    }
    // 介面座標 → 畫布的 CSS 像素（畫面上）與繪製的 CSS 像素（洞）
    const sx = r.width / Math.max(1, ui.size.width);
    const sy = r.height / Math.max(1, ui.size.height);
    const hx = this.render.size.width / Math.max(1, ui.size.width);
    const hy = this.render.size.height / Math.max(1, ui.size.height);
    const holes: ScreenHole[] = [];
    for (const [i, f] of found.entries()) {
      const b = this.boxOf(f.el, layer);
      const s = b.box.style;
      const radius = num(f.el.attrs.radius, 0);
      s.display = '';
      // 上下順序跟著介面的繪製順序（後畫的在上面）：重疊的視窗，露出的才是上面那個的網頁
      // （雙數：單數留給蓋在網頁上的毛玻璃）
      s.zIndex = String(2 * (i + 1));
      setFrameVisible(f.el.iframe, true);
      // 用 transform 移動（拖曳視窗時每幀都在動：改 left、top 會讓瀏覽器重新排版，Safari 會卡）
      // 大小是縮放前的（iframe 裡的網頁排版不變），縮放用 scale
      const k = f.scale;
      const w = `${f.rect.width / k}px`;
      const h = `${f.rect.height / k}px`;
      if (s.width !== w) s.width = w;
      if (s.height !== h) s.height = h;
      const transform = `translate(${f.rect.x * sx}px, ${f.rect.y * sy}px)${sx === 1 && sy === 1 && k === 1 ? '' : ` scale(${sx * k}, ${sy * k})`}`;
      if (s.transform !== transform) s.transform = transform;
      s.borderRadius = `${radius}px`;
      s.background = f.el.attrs.background ?? '';
      s.opacity = f.opacity >= 0.999 ? '' : String(f.opacity);
      s.pointerEvents = f.el.attrs.pointerEvents === 'none' ? 'none' : 'auto';
      // 在列表裡被裁掉的部分（元件自己的座標）
      const top = (f.visible.y - f.rect.y) / k;
      const left = (f.visible.x - f.rect.x) / k;
      const bottom = (f.rect.y + f.rect.height - (f.visible.y + f.visible.height)) / k;
      const right = (f.rect.x + f.rect.width - (f.visible.x + f.visible.width)) / k;
      s.clipPath = f.clipped ? `inset(${top}px ${right}px ${bottom}px ${left}px)` : '';
      holes.push({
        x: f.visible.x * hx,
        y: f.visible.y * hy,
        width: f.visible.width * hx,
        height: f.visible.height * hy,
        radius: f.clipped ? 0 : radius * k * hx,
        strength: f.opacity,
        order: f.order, // 之後畫的毛玻璃蓋在網頁上時，那裡不挖洞（RenderPlugin 比較順序）
        fill: f.el.attrs.background, // 毛玻璃模糊時代替網頁的顏色
      });
    }
    this.updateFrosts(found, layer, sx, sy);
    const key = JSON.stringify(holes);
    if (key !== this.holesKey) {
      this.holesKey = key;
      this.render.setScreenHoles(holes);
    }
  }

  /**
   * 毛玻璃蓋在網頁上（網頁沒有底色時）：在網頁的上面放一塊 CSS 模糊（backdrop-filter），畫布在那裡照樣挖洞，
   * 看到的就是模糊的網頁，上面再疊毛玻璃元件半透明的底色。只對比毛玻璃早畫的網頁
   */
  private updateFrosts(
    found: readonly { visible: Rect; order: number; el: UIElement }[],
    layer: HTMLDivElement,
    sx: number,
    sy: number,
  ): void {
    let used = 0;
    if (found.length) {
      const { regions, blur } = collectBackdropBlur(this.ui);
      for (const g of regions) {
        let top = -1;
        found.forEach((f, i) => {
          const hit = intersect(g, f.visible);
          if (f.order < (g.order ?? 0) && hit.width > 0 && hit.height > 0) top = i;
        });
        // 有底色（代表顏色）的網頁：繪製外掛直接模糊（用底色代替網頁），不用 CSS 模糊
        if (top >= 0 && isFill(found[top].el.attrs.background)) continue;
        if (top < 0) continue;
        let d = this.frosts[used];
        if (!d) {
          d = document.createElement('div');
          d.className = 'hero-web-frost-2d';
          Object.assign(d.style, {
            position: 'absolute',
            left: '0',
            top: '0',
            pointerEvents: 'none',
            transformOrigin: '0 0',
          });
          this.frosts.push(d);
        }
        if (d.parentElement !== layer) layer.appendChild(d);
        used++;
        const s = d.style;
        const filter = `blur(${Math.max(1, Math.round(blur / 2))}px) saturate(1.2)`;
        s.display = '';
        s.zIndex = String(2 * (top + 1) + 1);
        s.transform = `translate(${g.x * sx}px, ${g.y * sy}px)`;
        s.width = `${g.width * sx}px`;
        s.height = `${g.height * sy}px`;
        s.borderRadius = `${(g.radius ?? 0) * sx}px`;
        s.opacity = String(g.strength ?? 1);
        if (s.backdropFilter !== filter) {
          s.backdropFilter = filter;
          s.setProperty('-webkit-backdrop-filter', filter);
        }
      }
    }
    for (let i = used; i < this.frosts.length; i++) this.frosts[i].style.display = 'none';
  }

  /** 移除所有網頁元素、還原畫布 */
  dispose(): void {
    for (const fn of this.cleanup.splice(0)) fn();
    for (const [el, b] of this.boxes) {
      if (el.iframe) webKeys().unwatch(el.iframe);
      b.box.remove();
      el.element = el.iframe = null;
    }
    this.boxes.clear();
    for (const d of this.frosts.splice(0)) d.remove();
    this.layer = null;
    if (this.holesKey) this.render.setScreenHoles([]);
    this.holesKey = '';
  }

  // ───────── 內部 ─────────

  private get canvas(): HTMLCanvasElement {
    return this.render.renderer.domElement as HTMLCanvasElement;
  }

  /** 第一次有網頁元件時才建立網頁層（放在畫布下面）與滑鼠處理 */
  private ensureLayer(): HTMLDivElement {
    if (this.layer) return this.layer;
    const canvas = this.canvas;
    const layer = (this.layer = document.createElement('div'));
    layer.className = 'hero-web-layer-2d';
    // clip：不能被捲動（iframe 裡點錨點連結時，瀏覽器會連外層的捲動區域一起捲，網頁會移出洞外）
    Object.assign(layer.style, { position: 'fixed', overflow: 'clip', zIndex: '0', pointerEvents: 'none' });
    layer.addEventListener('scroll', () => layer.scrollTo(0, 0));
    // 點到網頁元件（html 內容）：所在的視窗移到最上層（iframe 裡面的點擊看焦點，見 checkFocus）
    layer.addEventListener(
      'pointerdown',
      (e) => {
        for (const [el, b] of this.boxes) if (e.target instanceof Node && b.box.contains(e.target)) pressedInside(el);
      },
      true,
    );
    canvas.parentElement?.insertBefore(layer, canvas);
    this.cleanup.push(() => layer.remove());
    // 畫布在上面（洞的地方透明，露出網頁）
    const prev = { position: canvas.style.position, zIndex: canvas.style.zIndex };
    if (getComputedStyle(canvas).position === 'static') canvas.style.position = 'relative';
    canvas.style.zIndex = '1';
    this.cleanup.push(() => {
      Object.assign(canvas.style, prev);
      canvas.style.pointerEvents = '';
    });
    // 滑鼠移到露出的網頁上：畫布暫時不接收滑鼠，事件直接到網頁；離開網頁元素時還原
    const onMove = (e: PointerEvent) => {
      // 已經在網頁上：主頁面又收到移動、而且不在那個網頁元素裡，表示滑鼠已經離開網頁
      // （別的網域的 iframe（例如 YouTube）在獨立的程序裡，離開時 pointerleave 不一定會送到）
      if (this.active) {
        const box = this.boxes.get(this.active)?.box;
        if (!box || !(e.target instanceof Node && box.contains(e.target))) this.leave();
        return;
      }
      if (e.target !== canvas || e.buttons !== 0) return;
      const r = canvas.getBoundingClientRect();
      const x = ((e.clientX - r.left) * this.ui.size.width) / Math.max(1, r.width);
      const y = ((e.clientY - r.top) * this.ui.size.height) / Math.max(1, r.height);
      const hit = this.ui.hitTest(x, y);
      if (hit instanceof UIWeb && this.boxes.get(hit)?.box.style.display === '') this.enter(hit);
    };
    window.addEventListener('pointermove', onMove, true);
    this.cleanup.push(() => window.removeEventListener('pointermove', onMove, true));
    return layer;
  }

  private enter(el: UIWeb): void {
    const b = this.boxes.get(el);
    if (!b) return;
    this.active = el;
    this.ui.handlePointer('leave', 0, 0); // 介面的滑鼠移入效果收起來
    this.canvas.style.pointerEvents = 'none';
    b.box.addEventListener('pointerleave', this.onBoxLeave);
  }

  /** 離開網頁元素的範圍：還給介面與遊戲 */
  private readonly onBoxLeave = (): void => this.leave();

  private leave(): void {
    if (this.active) this.boxes.get(this.active)?.box.removeEventListener('pointerleave', this.onBoxLeave);
    this.active = null;
    this.canvas.style.pointerEvents = '';
  }

  /** 焦點移到某個網頁元件的 iframe（點了 iframe 裡面）：所在的視窗移到最上層 */
  private checkFocus(): void {
    if (typeof document === 'undefined') return;
    const focus = document.activeElement;
    if (focus === this.lastFocus) return;
    this.lastFocus = focus;
    if (!focus) return;
    // 只在滑鼠正在那個網頁上時才算「點了它」：網頁自己用程式取得焦點（例如載入時 focus 輸入框）不算
    for (const [el, b] of this.boxes) if (b.box.contains(focus) && this.active === el) pressedInside(el);
  }

  /** 元件的 HTML 元素（沒有就建立）；內容改變時重建 */
  private boxOf(el: UIWeb, layer: HTMLDivElement): WebBox {
    let b = this.boxes.get(el);
    if (!b) {
      const box = document.createElement('div');
      box.className = 'hero-web-2d';
      Object.assign(box.style, { position: 'absolute', left: '0', top: '0', overflow: 'clip', transformOrigin: '0 0' });
      box.addEventListener('scroll', () => box.scrollTo(0, 0));
      layer.appendChild(box);
      b = { box, key: '' };
      this.boxes.set(el, b);
      el.element = box;
    }
    const key = `${el.src}\u0000${el.html}`;
    if (b.key !== key) {
      b.key = key;
      b.box.replaceChildren();
      if (el.iframe) webKeys().unwatch(el.iframe);
      el.iframe = null;
      if (el.src) {
        // 和其他元件的 src 一樣：以介面檔所在的資料夾為準
        const iframe = createWebFrame(el.ctx.resolveUrl(el.src, el));
        webKeys().watch(iframe); // iframe 裡按的快捷鍵轉給遊戲
        b.box.appendChild(iframe);
        el.iframe = iframe;
      } else if (el.html) b.box.innerHTML = el.html;
    }
    return b;
  }
}

/** 有沒有看得到的底色（網頁的代表顏色；透明、幾乎透明的不算） */
function isFill(css: string | undefined): boolean {
  if (!css) return false;
  const v = css.trim().toLowerCase();
  if (v === 'transparent' || v === 'none') return false;
  const rgba = /^rgba?\(([^)]*)\)$/.exec(v);
  if (rgba) {
    const parts = rgba[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length >= 4)
      return (parts[3].endsWith('%') ? Number.parseFloat(parts[3]) / 100 : Number(parts[3])) >= 0.05;
  }
  if (/^#[0-9a-f]{8}$/.test(v)) return Number.parseInt(v.slice(7), 16) / 255 >= 0.05;
  return true;
}
