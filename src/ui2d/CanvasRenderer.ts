import type { Rect, UICanvasLayers } from './elements';
import { collectBackdropBlur } from './glass';
import type { UI2D } from './UI2D';
import { UIPainter, type Context2D } from './UIPainter';

/**
 * 顯示層介面：UI2D 排版或互動狀態改變後呼叫 render()。
 */
export interface UIRenderer {
  /**
   * 連接到介面
   * @param ui 介面
   */
  attach(ui: UI2D): void;
  /** 重畫 */
  render(): void;
  /** 釋放 */
  dispose(): void;
  /** 畫布分層（引擎內的介面才有）：UICanvas 的內容由顯示層疊上去，不複製進介面畫布 */
  readonly canvasLayers?: UICanvasLayers | null;
  /** 蓋在整個畫面（含介面）上的單色層，改透明度不用重畫介面（場景轉場的淡入淡出用；沒有時用介面圖層代替） */
  readonly fader?: ScreenFader;
  /**
   * 支援分層繪製（引擎內的介面才有）：layer="true" 的元件畫在自己的貼圖上，
   * 移動、縮放、淡入淡出只改貼圖的位置與透明度，不用重畫
   */
  readonly layered?: boolean;
  /**
   * 圖層裡的捲動區捲動時，平移已經畫好的內容、只重畫露出來的部分（顯示層用 UI2D.consumeScrollShifts 取出平移量）。
   * 沒有時捲動整個捲動區重畫
   */
  readonly scrollShift?: boolean;
}

/** 全螢幕單色層：opacity 0（看不到）～ 1（完全蓋住） */
export interface ScreenFader {
  /**
   * 設定透明度（0 看不到 ~ 1 完全蓋住）與顏色
   * @param opacity 透明度：0 看不到 ~ 1 完全蓋住
   * @param color 顏色（CSS 顏色）
   */
  set(opacity: number, color?: string): void;
}

/**
 * 局部重畫碰到毛玻璃時，把範圍擴大到整個毛玻璃加上模糊的範圍：
 * 模糊會取周圍的畫面，範圍外是上一次畫的（包含毛玻璃自己），不擴大的話邊緣會越畫越不對
 * @param ui 介面
 * @param regions 重畫的範圍
 */
function withBackdrop(ui: UI2D, regions: Rect[]): Rect[] {
  const { regions: glass, blur } = collectBackdropBlur(ui);
  if (!glass.length) return regions;
  // 折射會取到範圍外面一點的畫面
  const pad = blur * 2 + 2 + Math.max(0, ...glass.map((g) => g.refraction ?? 0));
  const hit = (a: Rect, b: Rect) =>
    a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
  return regions.map((r) => {
    let out = r;
    for (const g of glass) {
      const e = { x: g.x - pad, y: g.y - pad, width: g.width + pad * 2, height: g.height + pad * 2 };
      if (!hit(out, e)) continue;
      const x = Math.min(out.x, e.x);
      const y = Math.min(out.y, e.y);
      out = {
        x,
        y,
        width: Math.max(out.x + out.width, e.x + e.width) - x,
        height: Math.max(out.y + out.height, e.y + e.height) - y,
      };
    }
    return out;
  });
}

/**
 * 獨立畫布顯示層（編輯器預覽、沒有 3D 引擎時使用）：
 * 在容器裡放一張畫布，用 UIPainter 繪製；滑鼠事件轉給 UI2D 處理。
 * 遊戲中請用 UIPlugin（把介面疊在 3D 畫面上）。
 */
export class CanvasUIRenderer implements UIRenderer {
  /** 繪製介面的畫布 */
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: Context2D;
  private ui: UI2D | null = null;
  private painter: UIPainter | null = null;
  private readonly cleanup: (() => void)[] = [];

  /**
   * @param container 放畫布的元素
   */
  constructor(container: HTMLElement) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'ui2d-canvas';
    Object.assign(this.canvas.style, {
      position: 'absolute',
      left: '0',
      top: '0',
      width: '100%',
      height: '100%',
      touchAction: 'none',
    });
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    container.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d')!;
  }

  /**
   * 連接到介面
   * @param ui 介面
   */
  attach(ui: UI2D): void {
    this.ui = ui;
    this.painter = new UIPainter((url) => ui.imageSource(url));
    this.painter.canvasBackdrop = true;
    const local = (e: { clientX: number; clientY: number }) => {
      const r = this.canvas.getBoundingClientRect();
      // 容器可能被縮放（例如編輯器預覽），換算回介面座標
      const sx = r.width / (this.canvas.clientWidth || 1);
      const sy = r.height / (this.canvas.clientHeight || 1);
      return { x: (e.clientX - r.left) / sx, y: (e.clientY - r.top) / sy };
    };
    const on = <K extends keyof HTMLElementEventMap>(
      type: K,
      fn: (e: HTMLElementEventMap[K]) => void,
      opts?: AddEventListenerOptions,
    ) => {
      this.canvas.addEventListener(type, fn as EventListener, opts);
      this.cleanup.push(() => this.canvas.removeEventListener(type, fn as EventListener, opts));
    };
    on('pointerdown', (e) => {
      const p = local(e);
      if (ui.handlePointer('down', p.x, p.y)) this.canvas.setPointerCapture(e.pointerId);
    });
    on('pointermove', (e) => {
      const p = local(e);
      ui.handlePointer('move', p.x, p.y);
      this.canvas.style.cursor = ui.cursor;
    });
    on('pointerup', (e) => {
      const p = local(e);
      ui.handlePointer('up', p.x, p.y);
    });
    on('pointerleave', () => ui.handlePointer('leave', 0, 0));
    // 收不到放開事件（觸控被取消、視窗失去焦點）：中斷拖曳
    on('pointercancel', () => ui.cancelPointer());
    const onBlur = () => ui.cancelPointer();
    window.addEventListener('blur', onBlur);
    this.cleanup.push(() => window.removeEventListener('blur', onBlur));
    on(
      'wheel',
      (e) => {
        const p = local(e);
        if (ui.handleWheel(e.deltaX, e.deltaY, p.x, p.y)) e.preventDefault();
      },
      { passive: false },
    );
  }

  /** 重畫 */
  render(): void {
    const ui = this.ui;
    if (!ui?.root || !this.painter) return;
    const { width, height } = ui.size;
    const pr = ui.pixelRatio;
    const w = Math.max(1, Math.round(width * pr));
    const h = Math.max(1, Math.round(height * pr));
    const regions = ui.consumeDamage();
    const resized = this.canvas.width !== w || this.canvas.height !== h;
    if (resized) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    if (regions && !resized) {
      // 局部重畫
      for (const r of withBackdrop(ui, regions))
        this.painter.paint(this.ctx, ui.root, width, height, pr, ui.paintState, r);
      return;
    }
    this.painter.paint(this.ctx, ui.root, width, height, pr, ui.paintState);
  }

  /** 移除畫布並釋放 */
  dispose(): void {
    for (const fn of this.cleanup.splice(0)) fn();
    this.canvas.remove();
  }
}
