import type { Attrs, OverlayPainter, Rect } from './elements';
import { atlasSprite } from '../core/atlas';
import {
  UIButton,
  UICheckBox,
  UICheckIndicator,
  type UIElement,
  UIImage,
  UILabel,
  UIRadioButton,
  UIScrollView,
  UISelect,
  UISlider,
} from './elements';
import { fontString } from './text';
import { refractionBand, refractionOffset } from '../render/refraction';
import { bool, isVisibleColor, num, roundRectPath, type Context2D } from './draw';
import { UIToggle } from './widgets';
import { createLogger } from '../core/Logger';
import { sharpSvg, svgSize } from './svgRaster';

const log = createLogger('ui2d');

export type { Context2D };

/** 互動狀態（決定按鈕外觀） */
export interface PaintState {
  /** 滑鼠移到的元件 */
  hover: UIElement | null;
  /** 按著的元件 */
  pressed: UIElement | null;
  /** 展開中的下拉選單（畫在最上層） */
  openSelect?: UISelect | null;
  /** 畫在所有元件之上的東西（拖曳中的圖示、浮動說明） */
  overlays?: OverlayPainter[];
  /**
   * 蓋帽模式（畫布圖層用）：只畫比這個元件晚畫的東西（之後的元件、捲軸、浮動說明、下拉選單）。
   * UICanvas 直接疊在介面上時，這些東西要再蓋回畫布上面
   */
  paintAfter?: UIElement | null;
  /** 畫布左上角對應的介面座標（只畫一小塊到小畫布上時用；預設 0, 0） */
  origin?: { x: number; y: number };
  /**
   * 分層繪製：只畫這個元件和它的子元件（畫到它自己的貼圖上）。
   * 它自己的透明度、縮放不畫進去（由顯示層在 GPU 上處理）
   */
  subtree?: UIElement | null;
  /** 分層繪製：這些元件（圖層）連同子元件都不畫 */
  skip?: ((el: UIElement) => boolean) | null;
  /** 分層繪製：走到這個元件就停止（它和之後的都不畫） */
  paintBefore?: UIElement | null;
  /** 不畫最上層的東西（下拉選單、拖曳中的圖示、浮動說明；分層繪製時只有最上面的一層畫） */
  noOverlays?: boolean;
  /** 分層繪製：圖層本身的陰影不畫（由顯示層在 GPU 上畫，貼圖不用留陰影的空間） */
  gpuShadow?: boolean;
  /** 鍵盤焦點所在的元件（外面畫一圈焦點框） */
  focus?: UIElement | null;
}

/** 已載入的圖片（給繪圖用） */
export type ImageSourceLookup = (url: string) => CanvasImageSource | undefined;

interface Shadow {
  x: number;
  y: number;
  blur: number;
  color: string;
}

/**
 * 解析 "0 4px 12px rgba(0,0,0,0.5)" 這類陰影寫法
 * @param v 陰影文字："x y 模糊 顏色"
 */
export function parseShadow(v: string | undefined): Shadow | null {
  if (!v) return null;
  const nums: number[] = [];
  let rest = v.trim();
  while (nums.length < 3) {
    const m = /^(-?[\d.]+)(px)?\s*/.exec(rest);
    if (!m) break;
    nums.push(parseFloat(m[1]));
    rest = rest.slice(m[0].length);
  }
  if (nums.length < 2) return null;
  return { x: nums[0], y: nums[1], blur: nums[2] ?? 0, color: rest || 'rgba(0,0,0,0.5)' };
}

/**
 * 介面繪圖器：把整棵介面樹畫到 2D 畫布上（引擎內繪製，不使用 HTML 元素）。
 * 位置與大小完全來自 Yoga 的排版結果。
 */
export class UIPainter {
  /** 最後才畫的東西（數值提示等），確保在所有元件之上 */
  private overlays: (() => void)[] = [];
  /** 蓋帽模式：還沒走過 paintAfter 指定的元件（只走訪、不畫） */
  private skipping = false;
  /** 分層繪製：已經走到 paintBefore 指定的元件 */
  private stopped = false;
  /** 分層繪製：圖層本身（透明度、縮放由顯示層處理） */
  private plainRoot: UIElement | null = null;
  /** 上一次 paint() 在重畫範圍內畫了幾樣東西（蓋帽模式判斷是不是空的） */
  paintedCount = 0;
  private region: Rect | null = null;
  /**
   * 在畫布上直接做毛玻璃（backdropBlur：模糊已經畫在元件下面的東西）。獨立畫布顯示層（CanvasUIRenderer）開啟；
   * 疊在 3D 畫面上時由 RenderPlugin 在顯示卡上做，這裡不做
   */
  canvasBackdrop = false;
  private blurCanvas: HTMLCanvasElement | OffscreenCanvas | null = null;
  private blurCanvas2: HTMLCanvasElement | OffscreenCanvas | null = null;

  /**
   * @param images 依網址取得已載入圖片的函式
   */
  constructor(private readonly images: ImageSourceLookup) {}

  /**
   * 畫介面（width、height 為 CSS 像素，pixelRatio 為裝置像素比）。
   * 有給 region 時只重畫該範圍（局部重畫）：先清除再在裁切範圍內重畫。
   * @param ctx 2D 繪圖環境
   * @param root 根元件
   * @param width 寬（CSS 像素）
   * @param height 高（CSS 像素）
   * @param pixelRatio 裝置像素比
   * @param state 滑鼠下、按著、展開中的元件與最上層的東西
   * @param region 只重畫這個範圍（局部重畫）；省略時整張
   */
  paint(
    ctx: Context2D,
    root: UIElement,
    width: number,
    height: number,
    pixelRatio: number,
    state: PaintState,
    region?: Rect,
  ): void {
    ctx.save();
    const tx = -(state.origin?.x ?? 0) * pixelRatio;
    const ty = -(state.origin?.y ?? 0) * pixelRatio;
    ctx.setTransform(pixelRatio, 0, 0, pixelRatio, tx, ty);
    this.region = region ?? null;
    if (region) {
      ctx.beginPath();
      ctx.rect(region.x, region.y, region.width, region.height);
      ctx.clip();
      ctx.clearRect(region.x, region.y, region.width, region.height);
    } else {
      ctx.clearRect(0, 0, width, height);
    }
    ctx.globalAlpha = 1;
    this.overlays = [];
    this.skipping = !!state.paintAfter;
    this.stopped = false;
    this.paintedCount = 0;
    const sub = state.subtree;
    if (sub) {
      // 只畫一個圖層：從它的父元件的位置開始（不在捲動列表裡，absoluteRect 就是畫的位置）
      const abs = sub.absoluteRect;
      this.plainRoot = sub;
      this.paintElement(
        ctx,
        sub,
        abs.x - sub.layout.x - sub.offsetX,
        abs.y - sub.layout.y - sub.offsetY,
        pixelRatio,
        state,
      );
      this.plainRoot = null;
    } else this.paintElement(ctx, root, 0, 0, pixelRatio, state);
    this.skipping = false;
    this.stopped = false;
    ctx.setTransform(pixelRatio, 0, 0, pixelRatio, tx, ty);
    ctx.globalAlpha = 1;
    const top = !state.noOverlays;
    this.paintedCount +=
      this.overlays.length + (top && state.openSelect ? 1 : 0) + (top ? (state.overlays?.length ?? 0) : 0);
    for (const draw of this.overlays.splice(0)) draw();
    if (top && state.openSelect) this.paintPopup(ctx, state.openSelect, height, pixelRatio);
    for (const draw of top ? (state.overlays ?? []) : []) {
      ctx.save();
      draw(ctx);
      ctx.restore();
    }
    ctx.restore();
  }

  private paintElement(ctx: Context2D, el: UIElement, ox: number, oy: number, pr: number, state: PaintState): void {
    if (!el.visible || this.stopped) return;
    // 分層繪製：圖層畫在自己的貼圖上，這裡不畫
    if (state.skip?.(el) && el !== this.plainRoot) {
      if (el === state.paintBefore) this.stopped = true;
      if (el === state.paintAfter) this.skipping = false;
      return;
    }
    const a = el.attrs;
    const { width: w, height: h } = el.layout;
    const x = ox + el.layout.x + el.offsetX;
    const y = oy + el.layout.y + el.offsetY;

    ctx.save();
    // 圖層本身的透明度、縮放由顯示層處理（改了不用重畫）
    const plain = el === this.plainRoot;
    if (a.opacity !== undefined && !plain) ctx.globalAlpha *= num(a.opacity, 1);
    if (el.alpha !== 1 && !plain) ctx.globalAlpha *= Math.max(0, el.alpha);
    if (ctx.globalAlpha <= 0.001) {
      ctx.restore();
      return;
    }
    if (el.scale !== 1 && !plain) {
      // 以中心縮放（連同子元件）
      const s = Math.max(0, el.scale);
      ctx.translate(x + w / 2, y + h / 2);
      ctx.scale(s, s);
      ctx.translate(-(x + w / 2), -(y + h / 2));
    }

    const radius = num(a.radius, 0);
    // 局部重畫：自己畫的東西（含陰影、超出框的文字）完全在重畫範圍外時不畫（裁切範圍外的繪圖也有成本，
    // 尤其是文字與陰影）；子元件可能超出自己的框，照樣往下走
    const r = this.region;
    const touches = !r || intersectsInk(el, x, y, w, h, r);
    // 蓋帽模式：還沒走過指定的元件時只走訪子元件、不畫自己
    if (!this.skipping && touches) {
      if (!r || (x < r.x + r.width && x + w > r.x && y < r.y + r.height && y + h > r.y)) this.paintedCount++;
      // 按鈕、下拉選單、勾選框的狀態（背景顏色與背景圖片一起決定）
      let background = a.background;
      let bgImage = a.bgImage;
      const hovered = state.hover === el || (el instanceof UISelect && state.openSelect === el);
      const pressed = state.pressed === el;
      const disabled = (el as { disabled?: boolean }).disabled === true;
      if (disabled && a.disabledBgImage) bgImage = a.disabledBgImage;
      else if (pressed && a.pressedBgImage) bgImage = a.pressedBgImage;
      else if ((hovered || pressed) && a.hoverBgImage) bgImage = a.hoverBgImage;
      if ((el instanceof UISelect || el instanceof UICheckBox || el instanceof UISlider) && el.disabled)
        ctx.globalAlpha *= 0.5;
      else if (el instanceof UISelect && (state.hover === el || state.openSelect === el))
        background = a.hoverBackground ?? background;
      else if (!(el instanceof UIButton) && a.hoverBackground !== undefined) {
        // 其他元件（例如表格的列）也可以有滑鼠移入、按下的背景
        if (state.pressed === el && a.pressedBackground !== undefined) background = a.pressedBackground;
        else if (state.hover === el || state.pressed === el) background = a.hoverBackground;
      }
      if (el instanceof UIButton) {
        if (el.disabled) {
          background = a.disabledBackground ?? background;
          ctx.globalAlpha *= 0.5;
        } else if (state.pressed === el) {
          background = a.pressedBackground ?? background;
          // 按下時稍微縮小
          ctx.translate(x + w / 2, y + h / 2);
          ctx.scale(0.97, 0.97);
          ctx.translate(-(x + w / 2), -(y + h / 2));
        } else if (state.hover === el) {
          background = a.hoverBackground ?? background;
        }
      }

      if (this.canvasBackdrop && (a.backdropBlur !== undefined || a.refraction !== undefined))
        this.paintBackdrop(ctx, x, y, w, h, radius, num(a.backdropBlur, 0), num(a.refraction, 0));
      if (isVisibleColor(background)) {
        const shadow = state.gpuShadow && el === this.plainRoot ? null : parseShadow(a.shadow);
        if (shadow) {
          // 陰影參數不受座標轉換影響，要自己乘上像素比
          ctx.shadowOffsetX = shadow.x * pr;
          ctx.shadowOffsetY = shadow.y * pr;
          ctx.shadowBlur = shadow.blur * pr;
          ctx.shadowColor = shadow.color;
        }
        ctx.fillStyle = background;
        roundRectPath(ctx, x, y, w, h, radius);
        ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.shadowBlur = 0;
        ctx.shadowOffsetX = ctx.shadowOffsetY = 0;
      }
      if (bgImage && bgImage !== 'none') this.paintBackgroundImage(ctx, el, bgImage, x, y, w, h, radius);
      if (el.isEmptyContainer) this.paintEmptyHint(ctx, el, x, y, w, h, radius);
      if (a.border) {
        const [bw, ...color] = a.border.split(/\s+/);
        const lw = num(bw, 1);
        if (lw > 0) {
          ctx.lineWidth = lw;
          ctx.strokeStyle = color.join(' ') || '#ffffff';
          roundRectPath(ctx, x + lw / 2, y + lw / 2, w - lw, h - lw, Math.max(0, radius - lw / 2));
          ctx.stroke();
        }
      }
      if (a.specular !== undefined) this.paintSpecular(ctx, x, y, w, h, radius, num(a.specular, 0));

      // 元件自己的內容（還沒排版、大小為 0 時不畫：有些圖形會算出負的半徑）
      if (w > 0 && h > 0) {
        try {
          if (el instanceof UILabel) {
            const p = el.padding;
            this.paintText(ctx, el, x + p.left, y + p.top, w - p.left - p.right, pr);
          }
          if (el instanceof UIImage) this.paintImage(ctx, el, x, y, w, h);
          if (el instanceof UICheckIndicator) this.paintIndicator(ctx, el, x, y, w, h, state);
          if (el instanceof UISelect) this.paintArrow(ctx, el, x, y, w, h, state.openSelect === el);
          if (el instanceof UISlider) this.paintSlider(ctx, el, x, y, w, h, state, pr);
          if (el.paintContent) {
            ctx.save();
            try {
              el.paintContent(ctx, x, y, w, h);
            } finally {
              ctx.restore();
            }
          }
        } catch (error) {
          // 一個元件畫壞了不要讓整個介面都畫不出來（每種元件只回報一次）
          if (!reportedPaintErrors.has(el.type)) {
            reportedPaintErrors.add(el.type);
            log.error(`繪製 <${el.type}> 時發生錯誤（第 ${el.line} 行）：`, error);
          }
        }
      }
    }

    if (el instanceof UIScrollView) {
      // 列表：內容裁切在框裡。整個框都在重畫範圍外時，裡面的東西都不用走（蓋帽模式要走訪才能找到指定的元件，不略過）
      if (r && !state.paintAfter && !(x < r.x + r.width && x + w > r.x && y < r.y + r.height && y + h > r.y)) {
        ctx.restore();
        return;
      }
      // 列表：裁切範圍外的內容，並套用捲動位置
      ctx.save();
      roundRectPath(ctx, x, y, w, h, radius);
      ctx.clip();
      for (const c of el.children) this.paintElement(ctx, c, x - el.scrollLeft, y - el.scrollTop, pr, state);
      ctx.restore();
      if (!this.skipping && !this.stopped) this.paintScrollbar(ctx, el, x, y, w, h);
    } else {
      for (const c of el.children) this.paintElement(ctx, c, x, y, pr, state);
    }
    // 鍵盤焦點框：元件外面 2 px 的一圈（屬性 focusColor，預設藍色）
    if (state.focus === el && !this.skipping && !this.stopped) {
      ctx.save();
      ctx.strokeStyle = a.focusColor ?? '#4c9aff';
      ctx.lineWidth = 2;
      roundRectPath(ctx, x - 2, y - 2, w + 4, h + 4, radius + 2);
      ctx.stroke();
      ctx.restore();
    }
    // 蓋帽模式：走過指定的元件（含子元件）之後的東西都要畫
    if (el === state.paintAfter) this.skipping = false;
    ctx.restore();
  }

  /**
   * 背景圖片：bgImage（狀態：hoverBgImage、pressedBgImage、disabledBgImage）
   * bgFit：cover（預設，填滿裁切）、contain、fill（拉伸）、tile（重複）、none（原尺寸）
   * bgPosition：center（預設）、top、bottom、left、right，或組合如 "top left"
   * bgSlice：九宮格切割（圖片像素，"16" 或 "上 右 下 左"），四角不變形、邊與中間延伸，適合做框、按鈕
   * bgSliceWidth：九宮格邊框在畫面上的寬度（預設和 bgSlice 相同）
   * bgOpacity：透明度；bgFilter：濾鏡（例如 grayscale(1)、brightness(1.2)）
   * 都會依 radius 裁成圓角。
   */
  /**
   * 毛玻璃（畫布版）：把元件範圍下面已經畫好的畫面模糊後畫回去（裁成圓角），再畫半透明的底色。
   * 支援 ctx.filter 時用 blur()；不支援（舊的 Safari）時先縮小再放大，效果接近
   */
  /**
   * Liquid Glass 邊緣的高光（specular 屬性，0～1）：沿著圓角邊緣一圈亮邊，迎光的左上最亮、右下次亮、中間幾乎看不到，
   * 一條清楚的細線加上一條比較淡、比較寬的光暈，看起來像玻璃的厚度在反光
   */
  private paintSpecular(
    ctx: Context2D,
    x: number,
    y: number,
    w: number,
    h: number,
    radius: number,
    amount: number,
  ): void {
    const s = Math.min(1, Math.max(0, amount));
    if (s <= 0 || w <= 2 || h <= 2) return;
    const white = (k: number) => `rgba(255,255,255,${Math.round(s * k * 1000) / 1000})`;
    const g = ctx.createLinearGradient(x, y, x + w, y + h);
    g.addColorStop(0, white(1));
    g.addColorStop(0.28, white(0.22));
    g.addColorStop(0.5, white(0.06));
    g.addColorStop(0.75, white(0.2));
    g.addColorStop(1, white(0.65));
    ctx.save();
    ctx.strokeStyle = g;
    // 寬而淡的光暈
    ctx.globalAlpha *= 0.35;
    ctx.lineWidth = 3;
    roundRectPath(ctx, x + 1.5, y + 1.5, w - 3, h - 3, Math.max(0, radius - 1.5));
    ctx.stroke();
    ctx.restore();
    ctx.save();
    ctx.strokeStyle = g;
    // 清楚的細線
    ctx.lineWidth = 1;
    roundRectPath(ctx, x + 0.5, y + 0.5, w - 1, h - 1, Math.max(0, radius - 0.5));
    ctx.stroke();
    ctx.restore();
  }

  private paintBackdrop(
    ctx: Context2D,
    x: number,
    y: number,
    w: number,
    h: number,
    radius: number,
    amount: number,
    refraction = 0,
  ): void {
    const refr = Math.max(0, refraction);
    if ((amount <= 0 && refr <= 0) || w <= 0 || h <= 0) return;
    const m = ctx.getTransform();
    const k = Math.abs(m.a) || 1;
    const blur = Math.max(0, amount) * k;
    // 折射會取到範圍外面一點的畫面：多留折射的距離
    const pad = Math.ceil(blur * 2 + refr * k);
    const cw = ctx.canvas.width;
    const ch = ctx.canvas.height;
    const sx = Math.max(0, Math.floor(m.a * x + m.e) - pad);
    const sy = Math.max(0, Math.floor(m.d * y + m.f) - pad);
    const ex = Math.min(cw, Math.ceil(m.a * (x + w) + m.e) + pad);
    const ey = Math.min(ch, Math.ceil(m.d * (y + h) + m.f) + pad);
    const sw = ex - sx;
    const sh = ey - sy;
    if (sw <= 0 || sh <= 0) return;
    const make = () =>
      typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
    if (!this.blurCanvas) this.blurCanvas = make();
    const t = this.blurCanvas;
    const g = t.getContext('2d') as Context2D | null;
    if (!g) return;
    if (t.width < sw || t.height < sh) {
      t.width = Math.max(t.width, sw);
      t.height = Math.max(t.height, sh);
    }
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    const tw = sw;
    const th = sh;
    if (blur <= 0) {
      // 只有折射：不模糊，直接複製
      g.clearRect(0, 0, sw, sh);
      g.drawImage(ctx.canvas as CanvasImageSource, sx, sy, sw, sh, 0, 0, sw, sh);
    } else if (typeof (g as { filter?: unknown }).filter === 'string') {
      g.clearRect(0, 0, sw, sh);
      (g as { filter: string }).filter = `blur(${blur}px)`;
      g.drawImage(ctx.canvas as CanvasImageSource, sx, sy, sw, sh, 0, 0, sw, sh);
    } else {
      // 不支援 filter（舊的 Safari）：每次縮小一半（2×2 平均）到約 1/(blur/2)，再每次放大一倍（平滑插值），近似高斯模糊
      if (!this.blurCanvas2) this.blurCanvas2 = make();
      const t2 = this.blurCanvas2;
      const g2 = t2.getContext('2d') as Context2D | null;
      if (!g2) {
        g.restore();
        return;
      }
      if (t2.width < sw || t2.height < sh) {
        t2.width = Math.max(t2.width, sw);
        t2.height = Math.max(t2.height, sh);
      }
      g2.setTransform(1, 0, 0, 1, 0, 0);
      g2.imageSmoothingEnabled = true;
      g2.imageSmoothingQuality = 'high';
      g.clearRect(0, 0, sw, sh);
      g.drawImage(ctx.canvas as CanvasImageSource, sx, sy, sw, sh, 0, 0, sw, sh);
      const steps = Math.max(1, Math.round(Math.log2(Math.max(2, blur / 2))) + 1);
      const sizes: [number, number][] = [[sw, sh]];
      for (let n = 0; n < steps; n++) {
        const [pw, ph] = sizes[sizes.length - 1];
        sizes.push([Math.max(1, Math.round(pw / 2)), Math.max(1, Math.round(ph / 2))]);
      }
      // 來回在兩張畫布之間畫：縮小到最小，再放大回原本的大小（結果留在 t）
      let src: Context2D = g;
      let dst: Context2D = g2;
      const pass = (from: [number, number], to: [number, number]) => {
        // 整張清掉：平滑取樣會取到範圍外一點點，不能留著上一次比較大的畫面
        dst.clearRect(0, 0, sw, sh);
        dst.drawImage(src.canvas as CanvasImageSource, 0, 0, from[0], from[1], 0, 0, to[0], to[1]);
        [src, dst] = [dst, src];
      };
      for (let n = 1; n < sizes.length; n++) pass(sizes[n - 1], sizes[n]);
      for (let n = sizes.length - 1; n > 0; n--) pass(sizes[n], sizes[n - 1]);
      if (src !== g) {
        g.clearRect(0, 0, sw, sh);
        g.drawImage(src.canvas as CanvasImageSource, 0, 0, sw, sh, 0, 0, sw, sh);
      }
    }
    g.restore();
    const { band } = refractionBand(refr, w / 2, h / 2, radius);
    if (band <= 0) {
      ctx.save();
      roundRectPath(ctx, x, y, w, h, radius);
      ctx.clip();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(t as CanvasImageSource, 0, 0, tw, th, sx, sy, sw, sh);
      ctx.restore();
      return;
    }
    // Liquid Glass 的折射（和繪製外掛的著色器一樣的偏移）：從邊緣往內一圈一圈畫，每一圈以中心放大取樣的範圍，
    // 那一圈的位置剛好往外偏移 refractionOffset；裡面的圈蓋在外面的圈上，最後中間不偏移
    const cx = m.a * (x + w / 2) + m.e;
    const cy = m.d * (y + h / 2) + m.f;
    const draw = (inset: number, fx: number, fy: number) => {
      ctx.save();
      roundRectPath(ctx, x + inset, y + inset, w - inset * 2, h - inset * 2, Math.max(0, radius - inset));
      ctx.clip();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.imageSmoothingEnabled = true;
      // 目的地 [sx, sx+sw] 對應的來源：以中心 (cx, cy) 放大 fx、fy 倍
      const srcX = cx + (sx - cx) * fx - sx;
      const srcY = cy + (sy - cy) * fy - sy;
      ctx.drawImage(t as CanvasImageSource, srcX, srcY, sw * fx, sh * fy, sx, sy, sw, sh);
      ctx.restore();
    };
    // 圈數：每圈約 1.5 個裝置像素（太少會看得到一階一階），最多 32 圈
    const RINGS = Math.min(32, Math.max(8, Math.ceil((band * k) / 1.5)));
    for (let j = 0; j < RINGS; j++) {
      const inset = (band * j) / RINGS;
      const mid = (band * (j + 0.5)) / RINGS;
      const off = refractionOffset(mid, refr, band);
      draw(inset, 1 + off / Math.max(1, w / 2 - mid), 1 + off / Math.max(1, h / 2 - mid));
    }
    draw(band, 1, 1);
  }

  private paintBackgroundImage(
    ctx: Context2D,
    el: UIElement,
    src: string,
    x: number,
    y: number,
    w: number,
    h: number,
    radius: number,
  ): void {
    const url = el.ctx.resolveUrl(src, el);
    let img = this.images(url);
    if (!img || w <= 0 || h <= 0) return;
    const size = imageSize(img);
    if (!size.width || !size.height) return;
    const a = backgroundSlice(el.attrs, url);
    const k = deviceScale(ctx);
    ctx.save();
    roundRectPath(ctx, x, y, w, h, radius);
    ctx.clip();
    if (a.bgOpacity !== undefined) ctx.globalAlpha *= Math.min(1, Math.max(0, num(a.bgOpacity, 1)));
    if (a.bgFilter && 'filter' in ctx) ctx.filter = a.bgFilter;
    if (a.bgSlice) {
      img = sharpSvg(img, k * nineSliceScale(a.bgSlice, a.bgSliceWidth));
      drawNineSlice(ctx, img, size, a.bgSlice, a.bgSliceWidth, x, y, w, h);
    } else {
      const fit = a.bgFit ?? 'cover';
      if (fit === 'fill') {
        ctx.drawImage(sharpSvg(img, k * Math.max(w / size.width, h / size.height)), x, y, w, h);
      } else if (fit === 'tile') {
        const pattern = createTilePattern(ctx, sharpSvg(img, k), size);
        if (pattern) {
          const [px, py] = bgOffset(a.bgPosition, w, h, size.width, size.height);
          ctx.translate(x + px, y + py);
          ctx.fillStyle = pattern;
          ctx.fillRect(-px, -py, w, h);
        }
      } else {
        const scale =
          fit === 'contain'
            ? Math.min(w / size.width, h / size.height)
            : fit === 'none'
              ? 1
              : Math.max(w / size.width, h / size.height);
        const dw = size.width * scale;
        const dh = size.height * scale;
        const [ox, oy] = bgOffset(a.bgPosition, w, h, dw, dh);
        ctx.drawImage(sharpSvg(img, k * scale), x + ox, y + oy, dw, dh);
      }
    }
    ctx.restore();
  }

  /** 編輯器：空的容器畫虛線框與提示文字 */
  private paintEmptyHint(
    ctx: Context2D,
    el: UIElement,
    x: number,
    y: number,
    w: number,
    h: number,
    radius: number,
  ): void {
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(154,205,50,0.55)';
    ctx.fillStyle = 'rgba(154,205,50,0.06)';
    roundRectPath(ctx, x + 0.5, y + 0.5, w - 1, h - 1, Math.max(4, radius));
    ctx.fill();
    ctx.stroke();
    ctx.setLineDash([]);
    const size = Math.max(9, Math.min(12, h * 0.28));
    ctx.font = `normal ${size}px system-ui, -apple-system, "PingFang TC", "Noto Sans TC", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(200,240,122,0.8)';
    const dir = el.attrs.dir === 'h' ? '水平' : '';
    const text = w > 150 ? `空的 ${el.type}${dir ? `（${dir}）` : ''} · 把元件拖進來` : `空的 ${el.type}`;
    ctx.fillText(text, x + w / 2, y + h / 2, w - 8);
    ctx.restore();
  }

  private paintText(ctx: Context2D, el: UILabel, x: number, y: number, w: number, pr: number): void {
    const f = el.font;
    const lh = f.size * f.lineHeight;
    ctx.font = fontString(f);
    ctx.fillStyle = el.attrs.color ?? '#ffffff';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const shadow = parseShadow(el.attrs.textShadow);
    if (shadow) {
      ctx.shadowOffsetX = shadow.x * pr;
      ctx.shadowOffsetY = shadow.y * pr;
      ctx.shadowBlur = shadow.blur * pr;
      ctx.shadowColor = shadow.color;
    }
    const align = el.attrs.textAlign ?? 'left';
    // 打字機效果：只畫前 revealed 個字（位置以完整文字計算）
    let budget = el.revealed;
    for (let i = 0; i < el.metrics.lines.length && budget > 0; i++) {
      const full = el.metrics.lines[i];
      const chars = [...full];
      const line = chars.length > budget ? chars.slice(0, budget).join('') : full;
      budget -= chars.length;
      const lw = align === 'left' ? 0 : ctx.measureText(full).width;
      const lx = align === 'center' ? x + (w - lw) / 2 : align === 'right' ? x + w - lw : x;
      ctx.fillText(line, lx, y + lh * (i + 0.5));
    }
  }

  private paintImage(ctx: Context2D, el: UIImage, x: number, y: number, w: number, h: number): void {
    const src = el.src;
    let img = src ? this.images(src) : undefined;
    const n = el.natural;
    if (!img || !n || n.width === 0 || n.height === 0 || w <= 0 || h <= 0) return;
    const fit = el.attrs.fit ?? 'contain';
    const sx = w / n.width;
    const sy = h / n.height;
    img = sharpSvg(img, deviceScale(ctx) * (fit === 'contain' ? Math.min(sx, sy) : Math.max(sx, sy)));
    if (el.attrs.tint && 'filter' in ctx) ctx.filter = el.attrs.tint; // 例如 grayscale(1)
    if (fit === 'fill') {
      ctx.drawImage(img, x, y, w, h);
    } else {
      const scale = fit === 'cover' ? Math.max(w / n.width, h / n.height) : Math.min(w / n.width, h / n.height);
      const dw = n.width * scale;
      const dh = n.height * scale;
      if (fit === 'cover') {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, y, w, h);
        ctx.clip();
      }
      ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
      if (fit === 'cover') ctx.restore();
    }
    if (el.attrs.tint && 'filter' in ctx) ctx.filter = 'none';
  }

  /** 勾選框的方塊與勾勾、單選按鈕的圓圈與圓點 */
  private paintIndicator(
    ctx: Context2D,
    el: UICheckIndicator,
    x: number,
    y: number,
    w: number,
    h: number,
    state: PaintState,
  ): void {
    const owner = el.parent;
    if (!(owner instanceof UICheckBox)) return;
    if (owner instanceof UIToggle) {
      this.paintSwitch(ctx, owner, x, y, w, h, state);
      return;
    }
    const checked = owner.checked;
    const accent = owner.attrs.accent ?? '#3a7bfd';
    const hover = state.hover === owner && !owner.disabled;
    const radio = owner instanceof UIRadioButton;
    const size = Math.min(w, h);
    const lw = Math.max(1.5, size * 0.1);
    const cx = x + w / 2;
    const cy = y + h / 2;
    const path = () => {
      if (radio) {
        ctx.beginPath();
        ctx.arc(cx, cy, size / 2 - lw / 2, 0, Math.PI * 2);
      } else {
        roundRectPath(ctx, cx - size / 2 + lw / 2, cy - size / 2 + lw / 2, size - lw, size - lw, size * 0.22);
      }
    };
    if (checked && !radio) {
      ctx.fillStyle = accent;
      path();
      ctx.fill();
    } else {
      ctx.fillStyle = 'rgba(255,255,255,0.06)';
      path();
      ctx.fill();
    }
    ctx.lineWidth = lw;
    ctx.strokeStyle = checked ? accent : hover ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.55)';
    path();
    ctx.stroke();
    if (!checked) return;
    if (radio) {
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(cx, cy, size * 0.24, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // 勾勾
      ctx.strokeStyle = owner.attrs.checkColor ?? '#ffffff';
      ctx.lineWidth = Math.max(2, size * 0.12);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(cx - size * 0.24, cy + size * 0.02);
      ctx.lineTo(cx - size * 0.06, cy + size * 0.2);
      ctx.lineTo(cx + size * 0.26, cy - size * 0.18);
      ctx.stroke();
    }
  }

  /** 開關：圓角軌道與圓鈕（開啟時軌道為強調色） */
  private paintSwitch(
    ctx: Context2D,
    owner: UIToggle,
    x: number,
    y: number,
    w: number,
    h: number,
    state: PaintState,
  ): void {
    const k = owner.knob;
    const r = h / 2;
    ctx.fillStyle = owner.attrs.offColor ?? 'rgba(255,255,255,0.18)';
    roundRectPath(ctx, x, y, w, h, r);
    ctx.fill();
    if (k > 0) {
      ctx.save();
      ctx.globalAlpha *= k;
      ctx.fillStyle = owner.attrs.accent ?? '#3a7bfd';
      roundRectPath(ctx, x, y, w, h, r);
      ctx.fill();
      ctx.restore();
    }
    if (state.hover === owner && !owner.disabled) {
      ctx.strokeStyle = 'rgba(255,255,255,0.35)';
      ctx.lineWidth = 1.5;
      roundRectPath(ctx, x + 0.75, y + 0.75, w - 1.5, h - 1.5, r);
      ctx.stroke();
    }
    const knobR = Math.max(1, r - 3);
    const cx = x + r + (w - h) * k;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.35)';
    ctx.shadowBlur = 3;
    ctx.shadowOffsetY = 1;
    ctx.fillStyle = owner.attrs.knobColor ?? '#ffffff';
    ctx.beginPath();
    ctx.arc(cx, y + r, knobR, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  /** 滑桿：軌道、已填滿的部分、圓點；拖曳或滑鼠移入時在圓點上方顯示數值 */
  private paintSlider(
    ctx: Context2D,
    el: UISlider,
    x: number,
    y: number,
    w: number,
    h: number,
    state: PaintState,
    pr: number,
  ): void {
    const a = el.attrs;
    const vertical = el.vertical;
    const thumb = Math.min(num(a.thumbSize, 18), vertical ? w : h);
    const track = Math.min(num(a.trackHeight, 6), thumb);
    const half = thumb / 2;
    const ratio = el.ratio;
    const active = state.pressed === el;
    const hover = state.hover === el && !el.disabled;

    // 軌道（和 UISlider.trackRange 的範圍一致）
    const tx = vertical ? x + (w - track) / 2 : x + half - track / 2;
    const ty = vertical ? y + half - track / 2 : y + (h - track) / 2;
    const tw = vertical ? track : w - thumb + track;
    const th = vertical ? h - thumb + track : track;
    ctx.fillStyle = a.trackColor ?? 'rgba(255,255,255,0.18)';
    roundRectPath(ctx, tx, ty, tw, th, track / 2);
    ctx.fill();

    // 圓點中心
    const cx = vertical ? x + w / 2 : x + half + (w - thumb) * ratio;
    const cy = vertical ? y + h - half - (h - thumb) * ratio : y + h / 2;

    // 已填滿的部分（最小值到圓點）
    ctx.fillStyle = a.accent ?? '#3a7bfd';
    if (vertical) roundRectPath(ctx, tx, cy - track / 2, track, y + h - half + track / 2 - (cy - track / 2), track / 2);
    else roundRectPath(ctx, tx, ty, cx + track / 2 - tx, track, track / 2);
    ctx.fill();

    // 圓點
    const radius = half * (active ? 1.08 : 1);
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.35)';
    ctx.shadowBlur = 4 * pr;
    ctx.shadowOffsetY = 1 * pr;
    ctx.fillStyle = a.thumbColor ?? '#ffffff';
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    if (active || hover) {
      ctx.lineWidth = 2;
      ctx.strokeStyle = a.accent ?? '#3a7bfd';
      ctx.beginPath();
      ctx.arc(cx, cy, radius - 1, 0, Math.PI * 2);
      ctx.stroke();
    }

    // 數值提示：最後才畫，避免被後面的元件蓋住
    // （列表捲動、按下縮放等座標轉換在這裡就要算好）
    if (bool(a.showValue) && (active || hover)) {
      const m = ctx.getTransform?.();
      this.overlays.push(() => {
        ctx.save();
        if (m) ctx.setTransform(m);
        this.paintSliderTooltip(ctx, el, cx, cy, half, vertical);
        ctx.restore();
      });
    }
  }

  /** 滑桿的數值提示（水平：圓點上方；直立：圓點右側） */
  private paintSliderTooltip(
    ctx: Context2D,
    el: UISlider,
    cx: number,
    cy: number,
    half: number,
    vertical: boolean,
  ): void {
    const a = el.attrs;
    const text = el.displayValue;
    const size = num(a.fontSize, 12);
    ctx.font = `bold ${size}px system-ui, -apple-system, "PingFang TC", "Noto Sans TC", sans-serif`;
    const bw = ctx.measureText(text).width + 12;
    const bh = size + 10;
    const bx = vertical ? cx + half + 6 : cx - bw / 2;
    const by = vertical ? cy - bh / 2 : cy - half - bh - 6;
    ctx.fillStyle = 'rgba(15,18,24,0.92)';
    roundRectPath(ctx, bx, by, bw, bh, 6);
    ctx.fill();
    ctx.fillStyle = a.color ?? '#ffffff';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText(text, bx + 6, by + bh / 2);
  }

  /** 下拉選單右側的箭頭（展開時朝上） */
  private paintArrow(ctx: Context2D, el: UISelect, x: number, y: number, w: number, h: number, open: boolean): void {
    const cx = x + w - 16;
    const cy = y + h / 2;
    const s = 4;
    ctx.fillStyle = el.attrs.color ?? '#ffffff';
    ctx.beginPath();
    if (open) {
      ctx.moveTo(cx - s, cy + s / 2);
      ctx.lineTo(cx + s, cy + s / 2);
      ctx.lineTo(cx, cy - s / 2);
    } else {
      ctx.moveTo(cx - s, cy - s / 2);
      ctx.lineTo(cx + s, cy - s / 2);
      ctx.lineTo(cx, cy + s / 2);
    }
    ctx.closePath();
    ctx.fill();
  }

  /** 展開的下拉選單（畫在所有介面之上） */
  private paintPopup(ctx: Context2D, el: UISelect, viewportHeight: number, pr: number): void {
    const p = el.popupLayout(viewportHeight);
    const a = el.attrs;
    const radius = num(a.radius, 8);
    const font = el.label.font;
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 16 * pr;
    ctx.shadowOffsetY = 6 * pr;
    ctx.fillStyle = a.popupBackground ?? '#1f242d';
    roundRectPath(ctx, p.x, p.y, p.width, p.height, radius);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    roundRectPath(ctx, p.x + 0.5, p.y + 0.5, p.width - 1, p.height - 1, radius);
    ctx.stroke();

    // 選項（超出範圍的裁掉）
    ctx.save();
    ctx.beginPath();
    ctx.rect(p.x, p.y + p.padding, p.width, p.height - p.padding * 2);
    ctx.clip();
    ctx.font = fontString(font);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const accent = a.accent ?? '#3a7bfd';
    const selected = el.selectedIndex;
    el.options.forEach((option, i) => {
      const iy = p.y + p.padding + i * p.itemHeight - el.popupScroll;
      if (iy + p.itemHeight < p.y || iy > p.y + p.height) return;
      if (i === el.hoverIndex) {
        ctx.fillStyle = 'rgba(255,255,255,0.10)';
        roundRectPath(ctx, p.x + 4, iy, p.width - 8, p.itemHeight, 6);
        ctx.fill();
      }
      if (i === selected) {
        ctx.fillStyle = accent;
        roundRectPath(ctx, p.x + 6, iy + p.itemHeight * 0.25, 3, p.itemHeight * 0.5, 1.5);
        ctx.fill();
      }
      ctx.fillStyle = i === selected ? '#ffffff' : (a.color ?? '#ffffff');
      ctx.fillText(option.label, p.x + 16, iy + p.itemHeight / 2);
    });
    ctx.restore();

    // 捲軸
    const total = el.options.length * p.itemHeight;
    const view = p.visible * p.itemHeight;
    if (total > view) {
      const thumb = Math.max(16, (view * view) / total);
      const ty = p.y + p.padding + (el.popupScroll / (total - view)) * (view - thumb);
      ctx.fillStyle = 'rgba(255,255,255,0.3)';
      roundRectPath(ctx, p.x + p.width - 6, ty, 3, thumb, 1.5);
      ctx.fill();
    }
    ctx.restore();
  }

  private paintScrollbar(ctx: Context2D, el: UIScrollView, x: number, y: number, w: number, h: number): void {
    ctx.fillStyle = el.attrs.scrollbarColor ?? 'rgba(255,255,255,0.35)';
    const axis = el.scrollAxis;
    if (axis !== 'x' && el.contentHeight > h + 0.5) {
      const thumb = Math.max(20, (h * h) / el.contentHeight);
      const ty = y + (el.scrollTop / (el.contentHeight - h)) * (h - thumb);
      roundRectPath(ctx, x + w - 5, ty, 3, thumb, 1.5);
      ctx.fill();
    }
    if (axis !== 'y' && el.contentWidth > w + 0.5) {
      const thumb = Math.max(20, (w * w) / el.contentWidth);
      const tx = x + (el.scrollLeft / (el.contentWidth - w)) * (w - thumb);
      roundRectPath(ctx, tx, y + h - 5, thumb, 3, 1.5);
      ctx.fill();
    }
  }
}

const reportedPaintErrors = new Set<string>();

/** 圖片原始尺寸（HTMLImageElement、ImageBitmap、畫布都適用） */
/** 陰影往外延伸多少（CSS 像素） */
function shadowReach(v: string | undefined): number {
  const sh = parseShadow(v);
  return sh ? sh.blur * 2 + Math.max(Math.abs(sh.x), Math.abs(sh.y)) : 0;
}

/**
 * 元件自己畫的東西（背景、框線、陰影、文字、內容）會不會碰到範圍 r。
 * 往外多留一點：陰影、框線、按下時的縮放、滑桿的把手、超出框的文字
 */
function intersectsInk(el: UIElement, x: number, y: number, w: number, h: number, r: Rect): boolean {
  const a = el.attrs;
  let m = 8 + Math.max(shadowReach(a.shadow), shadowReach(a.textShadow));
  if (a.border) m += num(a.border.split(/\s+/)[0], 1);
  let mx = m;
  // 文字比框寬（不換行、置中時兩邊都會超出）
  if (el instanceof UILabel) mx += Math.max(0, el.metrics.width - w);
  return x - mx < r.x + r.width && x + w + mx > r.x && y - m < r.y + r.height && y + h + m > r.y;
}

/** 圖片的大小（SVG 點陣圖回傳 SVG 原本的大小） */
function imageSize(img: CanvasImageSource): { width: number; height: number } {
  return svgSize(img) ?? pixelSize(img);
}

/** 圖片實際的像素大小（drawImage 的來源座標以這個為準） */
function pixelSize(img: CanvasImageSource): { width: number; height: number } {
  const i = img as {
    naturalWidth?: number;
    naturalHeight?: number;
    width?: number | { baseVal: { value: number } };
    height?: number | { baseVal: { value: number } };
  };
  const read = (v: unknown) =>
    typeof v === 'number' ? v : ((v as { baseVal?: { value: number } } | undefined)?.baseVal?.value ?? 0);
  return { width: i.naturalWidth || read(i.width), height: i.naturalHeight || read(i.height) };
}

/** 重複底紋用的點陣圖快取（圖片 → 依縮放倍率） */
const tileCache = new WeakMap<object, Map<number, HTMLCanvasElement | OffscreenCanvas>>();

/**
 * 建立重複底紋（bgFit="tile"）。
 * Safari（WebKit）直接把 SVG 圖片拿去 createPattern 會把整張畫布標成「被污染」，
 * 之後介面貼圖再也無法上傳到 GPU（SecurityError），畫面就停在舊的樣子（例如背包關不掉）。
 * 所以先把圖片畫到一般畫布（drawImage 不會污染），再用那張畫布做圖樣；依目前縮放倍率點陣化，維持清晰。
 */
function createTilePattern(
  ctx: Context2D,
  img: CanvasImageSource,
  size: { width: number; height: number },
): CanvasPattern | null {
  const t = typeof ctx.getTransform === 'function' ? ctx.getTransform() : null;
  const scale = Math.min(4, Math.max(1, t ? Math.hypot(t.a, t.b) : 1));
  const w = Math.max(1, Math.round(size.width * scale));
  const h = Math.max(1, Math.round(size.height * scale));
  let tile: HTMLCanvasElement | OffscreenCanvas | undefined;
  let byScale = tileCache.get(img);
  tile = byScale?.get(scale);
  if (!tile) {
    tile =
      typeof document !== 'undefined'
        ? document.createElement('canvas')
        : typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(w, h)
          : undefined;
    const tctx = tile?.getContext('2d') as Context2D | null | undefined;
    if (!tile || !tctx) return ctx.createPattern(img, 'repeat'); // 沒有畫布可用（例如測試環境）
    tile.width = w;
    tile.height = h;
    tctx.drawImage(img, 0, 0, w, h);
    if (!byScale) tileCache.set(img, (byScale = new Map()));
    byScale.set(scale, tile);
  }
  const pattern = ctx.createPattern(tile, 'repeat');
  if (pattern && scale !== 1 && typeof DOMMatrix !== 'undefined')
    pattern.setTransform(new DOMMatrix().scale(1 / scale, 1 / scale));
  return pattern;
}

/** 目前的繪圖倍率（1 個 CSS 像素佔幾個裝置像素） */
function deviceScale(ctx: Context2D): number {
  const t = typeof ctx.getTransform === 'function' ? ctx.getTransform() : null;
  return t ? Math.hypot(t.a, t.b) || 1 : 1;
}

/**
 * 九宮格的預設值：元件沒寫 bgSlice（也沒寫 bgFit）時，用圖集設定檔裡這張圖的九宮格（src/core/atlas.ts）；
 * bgSlice="none" 不切
 */
function backgroundSlice(attrs: Attrs, url: string): Attrs {
  if (attrs.bgSlice === 'none') {
    const { bgSlice: _none, ...rest } = attrs;
    return rest;
  }
  if (attrs.bgSlice || attrs.bgFit) return attrs;
  const sprite = atlasSprite(url);
  if (!sprite?.slice) return attrs;
  const width = attrs.bgSliceWidth ?? sprite.sliceWidth;
  return { ...attrs, bgSlice: sprite.slice, ...(width ? { bgSliceWidth: width } : {}) };
}

/** 九宮格四角放大的倍率（畫面寬度 ÷ 切割寬度，取最大） */
function nineSliceScale(slice: string, sliceWidth: string | undefined): number {
  if (!sliceWidth) return 1;
  const parse = (v: string) => {
    const [t, r = t, b = t, l = r] = v
      .trim()
      .split(/\s+/)
      .map((p) => Math.max(0, parseFloat(p) || 0));
    return [t, r, b, l];
  };
  const s = parse(slice);
  const d = parse(sliceWidth);
  return Math.max(1, ...s.map((v, i) => (v > 0 ? d[i] / v : 1)));
}

/** bgPosition 關鍵字 → 圖片左上角相對於元件的位移 */
function bgOffset(position: string | undefined, w: number, h: number, dw: number, dh: number): [number, number] {
  const words = (position ?? 'center').toLowerCase().split(/\s+/);
  const has = (k: string) => words.includes(k);
  const ox = has('left') ? 0 : has('right') ? w - dw : (w - dw) / 2;
  const oy = has('top') ? 0 : has('bottom') ? h - dh : (h - dh) / 2;
  return [ox, oy];
}

/**
 * 九宮格（bgSlice）：四角原尺寸、四邊單向延伸、中間雙向延伸；編輯器的九宮格預覽也用它
 * @param ctx 2D 繪圖環境
 * @param img 圖片
 * @param size 圖片大小
 * @param slice 四邊切幾像素（bgSlice，"上 右 下 左" 簡寫）
 * @param sliceWidth 四邊畫多寬（省略時同 slice）
 * @param x 左
 * @param y 上
 * @param w 寬
 * @param h 高
 */
export function drawNineSlice(
  ctx: Context2D,
  img: CanvasImageSource,
  size: { width: number; height: number },
  slice: string,
  sliceWidth: string | undefined,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  const edges = (v: string) => {
    const n = v
      .trim()
      .split(/\s+/)
      .map((p) => Math.max(0, parseFloat(p) || 0));
    const [t, r = t, b = t, l = r] = n;
    return [t, r, b, l];
  };
  const [st, sr, sb, sl] = edges(slice);
  let [dt, dr, db, dl] = sliceWidth ? edges(sliceWidth) : [st, sr, sb, sl];
  // 元件比邊框還小時等比縮小邊框
  const k = Math.min(1, w / Math.max(1, dl + dr), h / Math.max(1, dt + db));
  [dt, dr, db, dl] = [dt * k, dr * k, db * k, dl * k];
  // 來源座標換成圖片實際的像素（SVG 點陣圖比 SVG 本身大）
  const px = pixelSize(img);
  const fx = px.width && size.width ? px.width / size.width : 1;
  const fy = px.height && size.height ? px.height / size.height : 1;
  const sw = size.width;
  const sh = size.height;
  const scx = Math.max(0, sw - sl - sr);
  const scy = Math.max(0, sh - st - sb);
  const dcx = Math.max(0, w - dl - dr);
  const dcy = Math.max(0, h - dt - db);
  const cols: [number, number, number, number][] = [
    [0, sl, x, dl],
    [sl, scx, x + dl, dcx],
    [sw - sr, sr, x + w - dr, dr],
  ];
  const rows: [number, number, number, number][] = [
    [0, st, y, dt],
    [st, scy, y + dt, dcy],
    [sh - sb, sb, y + h - db, db],
  ];
  for (const [sy, shh, dy, dhh] of rows) {
    for (const [sx, sww, dx, dww] of cols) {
      if (sww <= 0 || shh <= 0 || dww <= 0 || dhh <= 0) continue;
      ctx.drawImage(img, sx * fx, sy * fy, sww * fx, shh * fy, dx, dy, dww, dhh);
    }
  }
}
