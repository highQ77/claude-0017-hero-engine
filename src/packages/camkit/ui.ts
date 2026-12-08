/**
 * 介面元件：<UICamView>（攝影機畫面）、<UICamButton>（體感按鈕）。
 * 安裝套件時用 ctx.api.ui2d 的 UICanvas、UIButton 建立（套件不自己打包介面模組）。
 *
 * 座標換算：攝影機座標（畫面座標 0～1，已鏡像）↔ 介面座標。有 <UICamView> 時對齊它的顯示範圍
 * （預設 fit="contain"：整個畫面放進框裡、比例不變、多的地方留邊；cover 鋪滿並裁掉一部分；fill 拉伸鋪滿、不裁切）；
 * 沒有 <UICamView> 時假設攝影機畫面放在整個介面裡，方式照 <UICamButton> 的 fit（預設 contain）。
 */
import type { Attrs, Rect, UIButton, UICanvas, UIContext, UIElement, UIEvent } from '../../ui2d';
import type { CamButtonImpl } from './buttons';
import type { CamKitImpl } from './camkit';
import type { CamAnchor, CamButton, CamDebugLayer, CamTrigger } from './types';

/** 影像怎麼放進框裡：contain 完整顯示並留邊、cover 鋪滿並裁切、fill 拉伸鋪滿（比例會變，不裁切） */
export type CamFit = 'contain' | 'cover' | 'fill';

/** 介面檔的 fit 屬性（不認得的當作 contain） */
export function parseFit(value: unknown): CamFit {
  return value === 'cover' || value === 'fill' ? value : 'contain';
}

/** 影像在框裡的顯示範圍（介面座標）：cover 鋪滿並裁切、contain 完整顯示並留邊、fill 就是整個框 */
export function fitRect(box: Rect, aspect: number, fit: CamFit): Rect {
  if (fit === 'fill') return { x: box.x, y: box.y, width: box.width, height: box.height };
  const boxAspect = box.width / Math.max(1e-6, box.height);
  const wide = aspect > boxAspect;
  const byWidth = fit === 'cover' ? !wide : wide;
  const width = byWidth ? box.width : box.height * aspect;
  const height = byWidth ? box.width / aspect : box.height;
  return { x: box.x + (box.width - width) / 2, y: box.y + (box.height - height) / 2, width, height };
}

/** 攝影機座標 → 介面座標 */
export function camToUI(rect: Rect, x: number, y: number): { x: number; y: number } {
  return { x: rect.x + x * rect.width, y: rect.y + y * rect.height };
}

/** 介面座標 → 攝影機座標 */
export function uiToCam(rect: Rect, x: number, y: number): { x: number; y: number } {
  return { x: (x - rect.x) / rect.width, y: (y - rect.y) / rect.height };
}

const bool = (v: string | undefined, d: boolean) => (v === undefined ? d : v !== 'false' && v !== '0');
const numAttr = (v: string | undefined, d: number) => {
  const n = Number.parseFloat(v ?? '');
  return Number.isFinite(n) ? n : d;
};
const hasDom = () => typeof document !== 'undefined';

/** <UICamView> 的公開介面 */
export interface CamViewElement extends UIElement {
  /** 攝影機畫面在介面上的顯示範圍（介面座標，cover 時比元件大） */
  readonly videoRect: Rect;
}

/** 剪影以外變暗用的圖片（每格重新填） */
function dimImage(
  cam: CamKitImpl,
  cache: { canvas: HTMLCanvasElement | null; image: ImageData | null },
  alpha: number,
): HTMLCanvasElement | null {
  const mask = cam.silhouette;
  const { width: W, height: H } = cam.processSize;
  if (!mask || !W || !H || !hasDom()) return null;
  if (!cache.canvas || !cache.image || cache.image.width !== W || cache.image.height !== H) {
    cache.canvas = Object.assign(document.createElement('canvas'), { width: W, height: H });
    cache.image = new ImageData(W, H);
  }
  const px = cache.image.data;
  const a = Math.round(alpha * 255);
  for (let i = 0, j = 0; i < mask.length; i++, j += 4) px[j + 3] = mask[i] ? 0 : a;
  cache.canvas.getContext('2d')?.putImageData(cache.image, 0, 0);
  return cache.canvas;
}

/**
 * 建立 UICamView 類別
 * @param Base UICanvas 類別（ctx.api.ui2d.UICanvas）
 * @param cam CamKit
 */
export function createCamViewClass(Base: typeof UICanvas, cam: CamKitImpl) {
  return class UICamView extends Base implements CamViewElement {
    private readonly dimCache = { canvas: null as HTMLCanvasElement | null, image: null as ImageData | null };
    /** 按鈕觸發時閃一下：id → 閃到什麼時候（performance.now()） */
    private readonly flashes = new Map<string, number>();
    private readonly offButton: () => void;

    constructor(ctx: UIContext, type: string, raw: Attrs = {}) {
      super(ctx, type, raw);
      this.offButton = cam.on('button', (e) => this.flashes.set(e.id, performance.now() + 400));
      ctx.animate?.(this);
    }

    override destroy(): void {
      this.offButton();
      super.destroy();
    }

    /** 程式加上的按鈕（cam.addButton、範例影片的按鈕）：<UICamButton> 自己畫，這裡不畫 */
    private drawButtons(ctx: ReturnType<UICanvas['getContext']>, r: Rect): void {
      const now = performance.now();
      for (const btn of cam.buttons as readonly CamButtonImpl[]) {
        if (btn.fromUI || !btn.active || !Number.isFinite(btn.x) || !Number.isFinite(btn.y)) continue;
        const cx = r.x + btn.x * r.width;
        const cy = r.y + btn.y * r.height;
        const circle = btn.def.radius !== undefined;
        const rad = (btn.def.radius ?? 0) * r.width;
        const bw = circle ? rad * 2 : (btn.def.width ?? 0.2) * r.width;
        const bh = circle ? rad * 2 : (btn.def.height ?? 0.2) * r.height;
        const flash = (this.flashes.get(btn.id) ?? 0) > now;
        ctx.save();
        ctx.beginPath();
        if (circle) ctx.arc(cx, cy, rad, 0, Math.PI * 2);
        else ctx.roundRect(cx - bw / 2, cy - bh / 2, bw, bh, Math.min(14, bw / 4, bh / 4));
        ctx.fillStyle = flash
          ? 'rgba(255, 210, 63, 0.75)'
          : btn.hover
            ? 'rgba(42, 58, 85, 0.75)'
            : 'rgba(28, 36, 51, 0.55)';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = flash ? '#ffd23f' : 'rgba(255, 255, 255, 0.85)';
        ctx.stroke();
        // 進度：圓形是外圈的圓弧，方形是底下的長條
        if (btn.progress > 0 && !flash) {
          ctx.strokeStyle = '#ffd23f';
          ctx.fillStyle = '#ffd23f';
          if (circle) {
            ctx.lineWidth = 5;
            ctx.beginPath();
            ctx.arc(cx, cy, rad + 4, -Math.PI / 2, -Math.PI / 2 + btn.progress * Math.PI * 2);
            ctx.stroke();
          } else ctx.fillRect(cx - bw / 2 + 6, cy + bh / 2 - 10, (bw - 12) * Math.min(1, btn.progress), 4);
        }
        if (btn.def.label) {
          ctx.fillStyle = flash ? '#141a07' : '#ffffff';
          ctx.font = `bold ${Math.round(Math.max(11, Math.min(20, bh * 0.28)))}px system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(btn.def.label, cx, cy, bw - 8);
        }
        ctx.restore();
      }
    }

    override defaults(): Attrs {
      return {
        ...super.defaults(),
        position: 'absolute',
        left: '0',
        top: '0',
        width: '100%',
        height: '100%',
        background: '#000000FF',
        pointerEvents: 'none',
      };
    }

    get fit(): CamFit {
      return parseFit(this.attrs.fit);
    }

    get videoRect(): Rect {
      return fitRect(this.absoluteRect, cam.aspect, this.fit);
    }

    override tick(): boolean {
      if (this.isDestroyed) return false;
      if (hasDom()) this.redraw();
      return true;
    }

    /** 畫一格：攝影機畫面（鏡像）、剪影或偵錯圖層、提示 */
    redraw(): void {
      const ctx = this.getContext();
      const w = this.width;
      const h = this.height;
      ctx.clearRect(0, 0, w, h);
      const r = fitRect({ x: 0, y: 0, width: w, height: h }, cam.aspect, this.fit);
      const video = cam.video;
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, w, h);
      ctx.clip();
      if (video && (!('readyState' in video) || video.readyState >= 2)) {
        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, numAttr(this.attrs.videoOpacity, 1)));
        if (cam.mirror) {
          ctx.translate(r.x * 2 + r.width, 0);
          ctx.scale(-1, 1);
        }
        ctx.drawImage(video, r.x, r.y, r.width, r.height);
        ctx.restore();
      }
      const dim = numAttr(this.attrs.dim, 0);
      if (dim > 0) {
        const img = dimImage(cam, this.dimCache, Math.min(1, dim));
        if (img) ctx.drawImage(img, r.x, r.y, r.width, r.height);
      }
      const overlay = this.attrs.overlay ?? 'none';
      const drawButtons = bool(this.attrs.buttons, true);
      if (overlay === 'silhouette' || overlay === 'debug') {
        // 有畫按鈕時，偵錯圖層就不再畫按鈕的外框
        const layers: CamDebugLayer[] =
          overlay === 'silhouette'
            ? ['silhouette']
            : [
                'silhouette',
                'head',
                'baseline',
                'sides',
                'hand',
                'skeleton',
                ...(drawButtons ? [] : (['buttons'] as const)),
              ];
        ctx.save();
        ctx.translate(r.x, r.y);
        cam.drawDebug(ctx, r.width, r.height, layers);
        ctx.restore();
      }
      if (drawButtons) this.drawButtons(ctx, r);
      ctx.restore();
      // 學背景前的倒數：畫面中間的大數字
      if (bool(this.attrs.prompts, true) && cam.countdown > 0) {
        ctx.save();
        ctx.fillStyle = 'rgba(10, 14, 22, 0.55)';
        ctx.fillRect(0, 0, w, h);
        ctx.fillStyle = '#ffffff';
        ctx.font = `bold ${Math.round(Math.min(w, h) * 0.32)}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(Math.ceil(cam.countdown)), w / 2, h / 2);
        ctx.restore();
      }
      if (bool(this.attrs.prompts, true) && cam.prompt) this.drawPrompt(ctx, cam.prompt, w, h);
    }

    private drawPrompt(ctx: ReturnType<UICanvas['getContext']>, text: string, w: number, h: number): void {
      const size = Math.max(14, Math.min(28, Math.round(Math.min(w, h) / 18)));
      ctx.save();
      ctx.font = `bold ${size}px system-ui, sans-serif`;
      const tw = ctx.measureText(text).width;
      const pad = size * 0.6;
      const bw = Math.min(w - 16, tw + pad * 2);
      const bh = size + pad * 1.4;
      const bx = (w - bw) / 2;
      const by = h - bh - Math.max(12, h * 0.06);
      ctx.fillStyle = 'rgba(10, 14, 22, 0.78)';
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, bh / 2);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, w / 2, by + bh / 2, bw - pad);
      ctx.restore();
    }
  };
}

let autoId = 0;

/** <UICamButton> 的公開介面 */
export interface CamButtonElement extends UIButton {
  /** 對應的 CamKit 虛擬按鈕 */
  readonly camButton: CamButton;
  /** 觸發（和攝影機觸發一樣：press 事件、cam 的 button 事件、'Cam:button:<id>'）；滑鼠、觸控按下時也呼叫這個 */
  press(): void;
}

/**
 * 建立 UICamButton 類別
 * @param Base UIButton 類別（ctx.api.ui2d.UIButton）
 * @param cam CamKit
 * @param isView 判斷元件是不是 <UICamView>
 */
export function createCamButtonClass(
  Base: typeof UIButton,
  cam: CamKitImpl,
  isView: (el: UIElement) => el is CamViewElement,
) {
  return class UICamButton extends Base implements CamButtonElement {
    readonly camButton: CamButton;
    private flash = 0;
    private lastProgress = 0;
    private lastHover = false;
    private readonly offs: (() => void)[] = [];

    constructor(ctx: UIContext, type: string, raw: Attrs = {}, text = '') {
      super(ctx, type, raw, raw.label ?? text);
      const id = raw.id ?? `ui-cam-button-${++autoId}`;
      this.camButton = cam.addButton({ id, ...this.camDef(raw), x: Number.NaN, y: Number.NaN });
      (this.camButton as CamButtonImpl).fromUI = true;
      this.offs.push(
        this.camButton.on('press', () => this.pressed()),
        this.camButton.on('enter', () => this.emit('enter')),
        this.camButton.on('leave', () => this.emit('leave')),
      );
      ctx.animate?.(this);
    }

    override defaults(): Attrs {
      const d = { ...super.defaults(), background: '#1c2433cc', hoverBackground: '#2a3a55dd', radius: '14' };
      return this.raw.shape === 'circle' ? { ...d, radius: '999', padding: '0' } : d;
    }

    /** XML 屬性 → 按鈕設定（位置之外） */
    private camDef(a: Attrs) {
      const trigger = (['touch', 'wave', 'dwell', 'pinch'] as CamTrigger[]).includes(a.trigger as CamTrigger)
        ? (a.trigger as CamTrigger)
        : 'dwell';
      return {
        trigger,
        anchor: (a.anchor || undefined) as CamAnchor | undefined,
        dwell: a.dwell !== undefined ? numAttr(a.dwell, 1.2) : undefined,
        cooldown: a.cooldown !== undefined ? numAttr(a.cooldown, 1) : undefined,
        enabled: !bool(a.disabled, false),
      };
    }

    /** 找同一個介面裡的 <UICamView> */
    private view(): CamViewElement | null {
      let root: UIElement = this;
      while (root.parent) root = root.parent;
      let found: CamViewElement | null = null;
      root.walk((el) => {
        if (!found && isView(el) && el.visible) found = el;
      });
      return found;
    }

    /** 攝影機畫面在介面上的範圍 */
    private camRect(): Rect {
      const v = this.view();
      if (v) return v.videoRect;
      const vp = this.ctx.viewport?.() ?? { width: 0, height: 0 };
      return fitRect({ x: 0, y: 0, width: vp.width, height: vp.height }, cam.aspect, parseFit(this.attrs.fit));
    }

    override tick(): boolean {
      if (this.isDestroyed) return false;
      this.sync();
      // 進度、閃爍改變時重畫。showProgress="false"：不畫進度（遊戲自己畫在分層的畫布上），進度改變時不用重畫介面
      //（停留時進度每秒變 40 次，每次都要重畫按鈕那一塊；Safari 用 CPU 畫介面，很耗時間）
      const p = bool(this.attrs.showProgress, true) ? Math.round(this.camButton.progress * 50) / 50 : 0;
      if (p !== this.lastProgress || this.camButton.hover !== this.lastHover || this.flash > 0) {
        this.lastProgress = p;
        this.lastHover = this.camButton.hover;
        if (this.flash > 0 && performance.now() > this.flash) this.flash = 0;
        this.invalidate();
      }
      return true;
    }

    /** 自己（hidden 屬性）與所有上層都顯示中：藏起來的按鈕（例如沒選到的分頁裡）不會被攝影機觸發 */
    private shown(): boolean {
      if (bool(this.attrs.hidden, false)) return false;
      for (let p = this.parent; p; p = p.parent) if (!p.visible) return false;
      return true;
    }

    /** 位置：有 anchor 時跟著玩家（攝影機 → 介面）；沒有時照排版（介面 → 攝影機） */
    private sync(): void {
      const rect = this.camRect();
      if (!rect.width || !rect.height) return;
      const def = this.camDef(this.attrs);
      const own = this.absoluteRect;
      const shape = this.attrs.shape === 'circle';
      const size = shape
        ? { radius: own.width / 2 / rect.width }
        : { width: own.width / rect.width, height: own.height / rect.height };
      if (def.anchor) {
        const at = cam.anchor(def.anchor);
        // 校正前沒有位置：先不顯示
        if (this.forceHidden !== !at) {
          this.forceHidden = !at;
          this.ctx.requestLayout(true);
        }
        this.camButton.set({ ...def, ...size, enabled: def.enabled && this.shown() });
        if (!at) return;
        const p = camToUI(rect, at.x, at.y);
        const parent = this.parent?.absoluteRect ?? { x: 0, y: 0 };
        const left = Math.round(p.x - own.width / 2 - parent.x);
        const top = Math.round(p.y - own.height / 2 - parent.y);
        if (this.attrs.position !== 'absolute') this.set('position', 'absolute');
        if (Math.abs(numAttr(this.attrs.left, Number.NaN) - left) >= 1 || this.attrs.left === undefined)
          this.set('left', left);
        if (Math.abs(numAttr(this.attrs.top, Number.NaN) - top) >= 1 || this.attrs.top === undefined)
          this.set('top', top);
        return;
      }
      if (!own.width || !own.height) return;
      const c = uiToCam(rect, own.x + own.width / 2, own.y + own.height / 2);
      this.camButton.set({ ...def, ...size, anchor: undefined, x: c.x, y: c.y, enabled: def.enabled && this.shown() });
    }

    /** 攝影機觸發 */
    private pressed(): void {
      this.flash = performance.now() + 400;
      this.emit('press');
    }

    press(): void {
      cam.pressButton(this.camButton.id);
    }

    override emit(type: string, extra: Partial<UIEvent> = {}): void {
      // 滑鼠、觸控按：和攝影機觸發一樣
      if (type === 'click' && !this.disabled) {
        super.emit(type, extra);
        this.press();
        return;
      }
      super.emit(type, extra);
    }

    override paintContent(
      ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
      x: number,
      y: number,
      w: number,
      h: number,
    ): void {
      const b = this.camButton;
      ctx.save();
      if (this.flash > 0) {
        ctx.fillStyle = 'rgba(255, 61, 127, 0.55)';
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, Math.min(numAttr(this.attrs.radius, 14), w / 2, h / 2));
        ctx.fill();
      }
      if (b.progress > 0 && !b.coolingDown && bool(this.attrs.showProgress, true)) {
        ctx.strokeStyle = this.attrs.progressColor ?? '#ffd23f';
        ctx.fillStyle = this.attrs.progressColor ?? '#ffd23f';
        if (b.trigger === 'dwell') {
          // 停留：圓環
          const r = Math.min(w, h) / 2 + 4;
          ctx.lineWidth = 5;
          ctx.beginPath();
          ctx.arc(x + w / 2, y + h / 2, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * b.progress);
          ctx.stroke();
        } else {
          // 揮動、碰：能量條
          ctx.fillRect(x + 6, y + h - 8, (w - 12) * b.progress, 4);
        }
      }
      ctx.restore();
    }

    override get paintBleed(): number {
      return 24;
    }

    override destroy(): void {
      for (const off of this.offs.splice(0)) off();
      if (cam.button(this.camButton.id) === this.camButton) cam.removeButton(this.camButton.id);
      super.destroy();
    }
  };
}
