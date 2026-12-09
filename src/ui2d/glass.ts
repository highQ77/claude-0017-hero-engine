/**
 * 毛玻璃：有 backdropBlur 屬性的元件，後面的 3D 畫面變模糊（元件半透明的底色疊在上面）。
 * Liquid Glass：refraction 屬性讓邊緣像透鏡一樣折射（邊緣看到的是外面一點的畫面，被擠進來、彎曲），
 * 可以單獨用（backdropBlur 不寫：幾乎透明，只有低解析度的輕微模糊）。
 * 每次繪製前找出這些元件的範圍，交給 RenderPlugin.setBackdropBlur（UIPlugin 呼叫）。
 */
import type { RenderPlugin, ScreenHole } from '../render/RenderPlugin';
import type { UI2D } from './UI2D';
import { UIScrollView, type Rect, type UIElement } from './elements';
import { num } from './draw';

/** 兩個矩形的交集（沒有交集時寬或高是 0） */
export function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y),
  };
}

/**
 * 元件畫在畫面上的範圍：套用它和上層元件的顯示縮放（scale，以各自的中心為準；開關視窗的動畫用）
 * @param el 元件
 * @returns 範圍與累計的縮放倍率
 */
export function visualRect(el: UIElement): Rect & { scale: number } {
  let r = el.absoluteRect;
  let k = 1;
  for (let p: UIElement | null = el; p; p = p.parent) {
    if (p.scale === 1) continue;
    const s = Math.max(0, p.scale);
    const c = p.absoluteRect;
    const cx = c.x + c.width / 2;
    const cy = c.y + c.height / 2;
    r = { x: cx + (r.x - cx) * s, y: cy + (r.y - cy) * s, width: r.width * s, height: r.height * s };
    k *= s;
  }
  return { ...r, scale: k };
}

/**
 * 依繪製順序走訪看得到的元件（網頁元件、毛玻璃共用：順序一致，才能比較誰畫在上面）
 * @param ui 介面
 * @param fn 每個看得到的元件：元件、累計的透明度、列表的裁切範圍（沒有時 null）、繪製順序（越大越晚畫）
 */
export function walkVisible(
  ui: UI2D,
  fn: (el: UIElement, opacity: number, clip: Rect | null, order: number) => void,
): void {
  let order = 0;
  const visit = (el: UIElement, opacity: number, clip: Rect | null): void => {
    if (!el.visible) return;
    const o = opacity * (el.attrs.opacity !== undefined ? num(el.attrs.opacity, 1) : 1) * Math.max(0, el.alpha);
    if (o <= 0.001) return;
    fn(el, o, clip, order++);
    const childClip = el instanceof UIScrollView ? (clip ? intersect(clip, el.absoluteRect) : el.absoluteRect) : clip;
    for (const c of el.children) visit(c, o, childClip);
  };
  if (ui.root) visit(ui.root, 1, null);
}

/**
 * 找出介面裡的毛玻璃範圍（介面座標，含繪製順序）與模糊半徑（所有元件裡最大的）
 * @param ui 介面
 */
export function collectBackdropBlur(ui: UI2D): { regions: ScreenHole[]; blur: number } {
  const regions: ScreenHole[] = [];
  let blur = 0;
  walkVisible(ui, (el, o, clip, order) => {
    const amount = num(el.attrs.backdropBlur, 0);
    const refraction = Math.max(0, num(el.attrs.refraction, 0));
    if (amount <= 0 && refraction <= 0) return;
    const vr = visualRect(el);
    const rect = { x: vr.x, y: vr.y, width: vr.width, height: vr.height };
    const v = clip ? intersect(rect, clip) : rect;
    if (v.width <= 0 || v.height <= 0) return;
    const clipped = v.width < rect.width || v.height < rect.height;
    regions.push({
      ...v,
      radius: clipped ? 0 : num(el.attrs.radius, 0) * vr.scale,
      strength: o,
      order,
      // 這個元件自己的模糊（很小時看得到清楚的畫面）
      blur: Math.max(0, amount),
      // 被列表裁切時邊緣不是元件真正的邊緣：不折射
      ...(refraction > 0 && !clipped ? { refraction: refraction * vr.scale } : {}),
    });
    blur = Math.max(blur, amount);
  });
  return { regions, blur };
}

/**
 * 每次繪製前更新毛玻璃（只在改變時通知繪製外掛）
 */
export class BackdropBlurSync {
  private key = '';

  /**
   * @param ui 介面
   * @param render 繪製外掛
   */
  constructor(
    private readonly ui: UI2D,
    private readonly render: RenderPlugin,
  ) {}

  /** 找出毛玻璃範圍，換算成繪製的 CSS 像素後交給繪製外掛 */
  update(): void {
    const { regions, blur } = collectBackdropBlur(this.ui);
    const sx = this.render.size.width / Math.max(1, this.ui.size.width);
    const sy = this.render.size.height / Math.max(1, this.ui.size.height);
    const scaled = regions.map((r) => ({
      x: r.x * sx,
      y: r.y * sy,
      width: r.width * sx,
      height: r.height * sy,
      radius: (r.radius ?? 0) * sx,
      strength: r.strength,
      order: r.order,
      blur: (r.blur ?? blur) * sx,
      ...(r.refraction ? { refraction: r.refraction * sx } : {}),
    }));
    const key = `${blur}|${JSON.stringify(scaled)}`;
    if (key === this.key) return;
    this.key = key;
    this.render.setBackdropBlur(scaled, blur * sx);
  }
}
