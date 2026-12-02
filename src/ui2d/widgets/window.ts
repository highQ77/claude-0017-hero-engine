/** 進階介面元件：視窗 */
import {
  UIButton,
  UIElement,
  UIImage,
  UILabel,
  UILayout,
  inkReach,
  type Attrs,
  type PointerCapture,
  type UIContext,
} from '../elements';
import { bool, num, roundRectPath } from '../draw';

/** 邊框上可以拖曳縮放的寬度（介面座標） */
const EDGE = 6;
/** 兩次按下標題列算雙擊的間隔（毫秒） */
const DOUBLE_CLICK_MS = 350;

/** 縮放的方向：上下左右各一個字母（例如 'se' 是右下角） */
type ResizeEdge = '' | 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

/** 拖曳貼齊的位置：左半、右半、放大；'' 沒有 */
type SnapZone = '' | 'left' | 'right' | 'top';

const EDGE_CURSOR: Record<Exclude<ResizeEdge, ''>, string> = {
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  nw: 'nwse-resize',
  se: 'nwse-resize',
};

/** 標題列上的小按鈕（最小化、最大化、關閉）共用的外觀 */
function headerButton(ctx: UIContext, text: string, tooltip: string, hover: string): UIButton {
  return new UIButton(
    ctx,
    'UIButton',
    {
      text,
      width: '34',
      height: '34',
      padding: '0',
      background: 'rgba(255,255,255,0.06)',
      hoverBackground: hover,
      fontSize: '16',
      radius: '8',
      color: '#dfe5d6',
      shrink: '0',
      tooltip,
    },
    text,
  );
}

/**
 * 視窗：有標題列與關閉鈕的對話框，可以拖曳標題列移動（closable、draggable）。
 * 裡面寫的元件會放進內容區。
 *
 * - resizable：拖曳邊框與四角改變大小（不小於 minWidth、minHeight）；觸發 resize 事件
 * - minimizable：標題列有最小化鈕（隱藏視窗，觸發 minimize；open() 還原，觸發 restore）
 * - maximizable：標題列有最大化鈕、雙擊標題列也可以（佔滿所在的範圍：父元件，沒有時整個介面；再按一次還原）；觸發 maximize／restore
 * - raiseOnClick（預設 true）：點到視窗裡任何地方（包含網頁元件 UIWeb 裡面）就移到最上層（position="absolute" 的視窗）；觸發 front
 * - headerHeight：標題列的高度（像素）；按鈕、標題文字跟著縮放（沒寫時是原本的大小，約 48）
 * - icon：標題前面的小圖示（圖片網址）
 * - buttonBackground：標題列按鈕平常的背景（預設淡淡的白色）
 * - buttonWidth、buttonRadius：標題列按鈕的寬度與圓角（例如 Fluent 風格：寬 46、圓角 0、高度和標題列一樣）
 * - buttonHoverBackground、closeHoverBackground、buttonColor：按鈕滑鼠移入的背景（關閉鈕另外設定）與文字顏色
 * - titleFontSize、titleFontWeight：標題文字的大小與粗細
 * - snap（預設 true，可縮放的視窗）：拖到所在範圍的左右邊緣佔半邊、上緣放大；拖曳標題列還原
 * - controls="mac"：紅黃綠三個圓點在左邊、標題置中（macOS 的樣子）；預設是右邊的按鈕。
 *   滑鼠移到圓點上時三個一起顯示 × − ＋；inactive="true"（不是最上層的視窗）時圓點變灰
 * - 關閉、最小化的動畫：設定 hideAnimation（例如淡出縮小），動畫結束時呼叫 done 才真的隱藏
 * 事件：open、close、move、resize、minimize、maximize、restore、front
 * @example
 * <UIWindow id="notes" title="記事本" position="absolute" left="40" top="40" width="420" height="300"
 *           resizable="true" minimizable="true" maximizable="true">
 *   <UILabel>內容</UILabel>
 * </UIWindow>
 */
export class UIWindow extends UIElement {
  /** 標題列 */
  readonly header: UILayout;
  /** 標題文字 */
  readonly titleLabel: UILabel;
  /** 標題前面的小圖示（icon 屬性；沒有時隱藏） */
  readonly iconImage: UIImage;
  /**
   * 關閉、最小化之前的動畫（選擇性）：kind 是 'close' 或 'minimize'，動畫結束時呼叫 done 才真的隱藏。
   * 動畫進行中再呼叫一次 close()、minimize() 不會重複
   */
  hideAnimation: ((kind: 'close' | 'minimize', done: () => void) => void) | null = null;
  /** 正在播放關閉、最小化的動畫 */
  private hiding = false;
  /** controls="mac" 時標題右邊的空白（和左邊的圓點一樣寬，標題才會置中） */
  private readonly macSpacer: UILayout;
  /** 目前標題列是不是 mac 的排法 */
  private macOrder = false;
  /** 滑鼠在 mac 的圓點上 */
  private macHover = false;
  /** 最小化鈕（minimizable 時顯示） */
  readonly minimizeButton: UIButton;
  /** 最大化／還原鈕（maximizable 時顯示） */
  readonly maximizeButton: UIButton;
  /** 關閉鈕 */
  readonly closeButton: UIButton;
  /** 內容區 */
  readonly body: UILayout;
  /** 最大化之前的位置與大小（還原用；沒有最大化時是 null） */
  private restoreState: { offsetX: number; offsetY: number; width?: string; height?: string } | null = null;
  private _minimized = false;
  /** 上一次在標題列按下的時間（判斷雙擊） */
  private lastHeaderDown = Number.NEGATIVE_INFINITY;

  /**
   * @param ctx 所屬介面的環境（排版引擎、樣式、圖片載入…；UI2D 建立元件時給）
   * @param type 元件類型（XML 標籤名稱）
   * @param raw XML 寫的屬性
   */
  constructor(ctx: UIContext, type: string, raw: Attrs = {}, _text = '') {
    super(ctx, type, raw);
    this.header = new UILayout(ctx, 'UIWindowHeader', {
      dir: 'h',
      align: 'center',
      justify: 'between',
      padding: '7 8 7 16',
      gap: '8',
    });
    this.titleLabel = new UILabel(ctx, 'UILabel', { fontSize: '16', fontWeight: 'bold', flex: '1' }, raw.title ?? '');
    this.iconImage = new UIImage(ctx, 'UIImage', { width: '18', height: '18', shrink: '0', hidden: 'true' });
    // 標題列的按鈕：至少 34×34，看得出是按鈕（點擊範圍夠大，不會誤點到標題列）
    this.minimizeButton = headerButton(ctx, '—', '最小化', 'rgba(255,255,255,0.14)');
    this.maximizeButton = headerButton(ctx, '□', '最大化', 'rgba(255,255,255,0.14)');
    this.closeButton = headerButton(ctx, '✕', '關閉（Esc）', 'rgba(255,107,107,0.22)');
    this.closeButton.raw.pressedBackground = 'rgba(255,107,107,0.36)';
    // mac 的圓點：滑鼠移到任何一個上面，三個一起顯示符號
    for (const b of [this.closeButton, this.minimizeButton, this.maximizeButton])
      b.on('hoverchange', (e) => {
        if (this.attrs.controls !== 'mac') return;
        this.macHover = e.value === true;
        this.paintMacGlyphs();
      });
    this.minimizeButton.on('click', () => this.minimize());
    this.maximizeButton.on('click', () => this.toggleMaximize());
    this.closeButton.on('click', () => this.close());
    this.macSpacer = new UILayout(ctx, 'UILayout', { hidden: 'true', shrink: '0' });
    this.header.add(this.iconImage);
    this.header.add(this.titleLabel);
    this.header.add(this.minimizeButton);
    this.header.add(this.maximizeButton);
    this.header.add(this.closeButton);
    this.body = new UILayout(ctx, 'UIWindowBody', { dir: 'v', padding: '4 16 16', gap: '10', grow: '1' });
    this.add(this.header);
    this.add(this.body);
  }

  override defaults(): Attrs {
    return {
      dir: 'v',
      minWidth: '220',
      background: 'rgba(20,24,18,0.96)',
      radius: '12',
      border: '1 rgba(255,255,255,0.12)',
      shadow: '0 12 36 rgba(0,0,0,0.5)',
      headerBackground: 'rgba(255,255,255,0.04)',
      color: '#ffffff',
      closable: 'true',
      draggable: 'true',
      resizable: 'false',
      minimizable: 'false',
      maximizable: 'false',
      raiseOnClick: 'true',
    };
  }

  override get contentParent(): UIElement {
    return this.body;
  }

  override resolve(): void {
    super.resolve();
    // 子元件在之後才 resolve：先把設定寫進它們的屬性
    const a = this.attrs;
    const r = num(a.radius, 12);
    this.header.raw.background = a.headerBackground ?? 'transparent';
    this.header.raw.radius = String(r);
    this.titleLabel.raw.color = a.titleColor ?? a.color ?? '#ffffff';
    this.closeButton.raw.hidden = bool(a.closable) ? 'false' : 'true';
    this.minimizeButton.raw.hidden = bool(a.minimizable) ? 'false' : 'true';
    this.maximizeButton.raw.hidden = bool(a.maximizable) ? 'false' : 'true';
    if (this.titleLabel.text !== (a.title ?? '')) this.titleLabel.setText(a.title ?? '');
    // 標題列高度：按鈕、文字、圖示、間距跟著縮放
    const hh = num(a.headerHeight, 0);
    const buttons = [this.minimizeButton, this.maximizeButton, this.closeButton];
    if (hh > 0) {
      const b = Math.max(18, Math.round(hh - 10));
      this.header.raw.height = String(hh);
      this.header.raw.padding = `0 ${Math.round((hh - b) / 2 + 1)} 0 ${Math.round(hh * 0.38)}`;
      this.header.raw.gap = String(Math.max(4, Math.round(hh * 0.18)));
      this.titleLabel.raw.fontSize = String(Math.min(16, Math.max(11, Math.round(hh * 0.4))));
      for (const btn of buttons) {
        btn.raw.width = btn.raw.height = String(b);
        btn.raw.fontSize = String(Math.max(10, Math.round(b * 0.5)));
        btn.raw.radius = String(Math.round(b * 0.32));
      }
      this.iconImage.raw.width = this.iconImage.raw.height = String(Math.round(hh * 0.5));
    }
    if (a.buttonBackground !== undefined) for (const btn of buttons) btn.raw.background = a.buttonBackground;
    // 長方形的按鈕（Fluent）：寬度另外指定時，高度和標題列一樣、靠右貼齊
    if (a.buttonWidth !== undefined) {
      for (const btn of buttons) {
        btn.raw.width = a.buttonWidth;
        if (hh > 0) btn.raw.height = String(hh);
      }
      if (hh > 0) this.header.raw.padding = `0 0 0 ${Math.round(hh * 0.38)}`;
      this.header.raw.gap = '0';
      // 按鈕之間不留空，圖示和標題之間留一點
      this.titleLabel.raw.padding = `0 0 0 ${a.icon ? Math.max(6, Math.round(hh * 0.3)) : 0}`;
    }
    if (a.titleFontSize !== undefined) this.titleLabel.raw.fontSize = a.titleFontSize;
    if (a.titleFontWeight !== undefined) this.titleLabel.raw.fontWeight = a.titleFontWeight;
    if (a.buttonRadius !== undefined) for (const btn of buttons) btn.raw.radius = a.buttonRadius;
    if (a.buttonColor !== undefined) for (const btn of buttons) btn.raw.color = a.buttonColor;
    if (a.buttonHoverBackground !== undefined) {
      this.minimizeButton.raw.hoverBackground = this.maximizeButton.raw.hoverBackground = a.buttonHoverBackground;
    }
    if (a.closeHoverBackground !== undefined) {
      this.closeButton.raw.hoverBackground = a.closeHoverBackground;
      this.closeButton.raw.pressedBackground = a.closeHoverBackground;
    }
    if (a.icon) {
      this.iconImage.raw.src = a.icon;
      this.iconImage.raw.hidden = 'false';
    } else this.iconImage.raw.hidden = 'true';
    this.resolveMacControls(buttons, hh);
  }

  /** 滑鼠移入、移出 mac 的圓點：重新套用（符號顯示或隱藏）並重畫標題列 */
  private paintMacGlyphs(): void {
    this.resolve();
    for (const b of [this.closeButton, this.minimizeButton, this.maximizeButton]) {
      b.resolve();
      b.label?.resolve();
      this.ctx.damage?.(b, 4);
    }
    this.ctx.invalidate?.();
  }

  /** controls="mac"：紅黃綠圓點在左邊（關閉、最小化、最大化），標題置中，不顯示圖示 */
  private resolveMacControls(buttons: UIButton[], hh: number): void {
    const mac = this.attrs.controls === 'mac';
    if (mac !== this.macOrder) {
      this.macOrder = mac;
      const h = this.header;
      for (const c of [...h.children]) h.removeChild(c);
      const order = mac
        ? [this.closeButton, this.minimizeButton, this.maximizeButton, this.iconImage, this.titleLabel, this.macSpacer]
        : [this.iconImage, this.titleLabel, this.minimizeButton, this.maximizeButton, this.closeButton, this.macSpacer];
      for (const c of order) h.add(c);
    }
    if (!mac) {
      this.macSpacer.raw.hidden = 'true';
      // 從 mac 的排法換回來：拿掉圓點的外觀（其他屬性前面已經依視窗的屬性重新設定）
      for (const b of buttons) {
        delete b.raw.border;
        if (b.raw.fontSize === '1') b.raw.fontSize = '16';
        if (b !== this.closeButton)
          b.raw.pressedBackground = this.attrs.buttonHoverBackground ?? 'rgba(255,255,255,0.2)';
      }
      delete this.titleLabel.raw.textAlign;
      // 符號換回一般的按鈕
      if (this.closeButton.label?.text === '×') this.closeButton.setText('✕');
      if (this.minimizeButton.label?.text === '−') this.minimizeButton.setText('—');
      if (this.maximizeButton.label?.text === '+' || this.maximizeButton.label?.text === '−')
        this.maximizeButton.setText(this.restoreState ? '❐' : '□');
      return;
    }
    // 不是最上層的視窗（inactive）：圓點變灰；滑鼠在圓點上時才顯示符號
    const inactive = bool(this.attrs.inactive) && !this.macHover;
    const colors = inactive ? ['#c8c8cc', '#c8c8cc', '#c8c8cc'] : ['#ff5f57', '#febc2e', '#28c840'];
    [this.closeButton, this.minimizeButton, this.maximizeButton].forEach((b, i) => {
      Object.assign(b.raw, {
        width: '12',
        height: '12',
        radius: '6',
        padding: '0',
        fontSize: '9',
        fontWeight: 'bold',
        color: this.macHover ? 'rgba(0,0,0,0.55)' : 'rgba(0,0,0,0)',
        background: colors[i],
        hoverBackground: colors[i],
        pressedBackground: colors[i],
        border: `1 ${inactive ? 'rgba(0,0,0,0.08)' : 'rgba(0,0,0,0.12)'}`,
      });
    });
    if (this.closeButton.label?.text !== '×') this.closeButton.setText('×');
    if (this.minimizeButton.label?.text !== '−') this.minimizeButton.setText('−');
    const plus = this.restoreState ? '−' : '+';
    if (this.maximizeButton.label?.text !== plus) this.maximizeButton.setText(plus);
    void buttons;
    const h = this.header.raw;
    if (hh > 0) h.height = String(hh);
    h.padding = '0 14';
    h.gap = '8';
    this.iconImage.raw.hidden = 'true';
    this.titleLabel.raw.textAlign = 'center';
    this.titleLabel.raw.padding = '0';
    // 右邊空出和左邊圓點一樣寬，標題才會在正中間
    const visible = [this.closeButton, this.minimizeButton, this.maximizeButton].filter((b) => b.raw.hidden !== 'true');
    this.macSpacer.raw.hidden = 'false';
    this.macSpacer.raw.width = String(Math.max(0, visible.length * 20 - 8));
  }

  /** 是否最大化中 */
  get maximized(): boolean {
    return this.restoreState !== null;
  }

  /** 是否最小化中（隱藏，open() 還原） */
  get minimized(): boolean {
    return this._minimized;
  }

  /** 打開（顯示）；最小化中的視窗會還原（觸發 restore） */
  open(): void {
    if (this.visible) return;
    this.visible = true;
    if (this._minimized) {
      this._minimized = false;
      this.emit('restore');
    }
    this.emit('open');
  }

  /** 關閉（隱藏，觸發 close 事件；有 hideAnimation 時先播動畫） */
  close(): void {
    if (!this.visible || this.hiding) return;
    this.hideThen('close', () => {
      this.visible = false;
      this._minimized = false;
      this.emit('close');
    });
  }

  /** 最小化：隱藏視窗（觸發 minimize；open() 還原；有 hideAnimation 時先播動畫） */
  minimize(): void {
    if (!this.visible || this.hiding) return;
    this.hideThen('minimize', () => {
      this.visible = false;
      this._minimized = true;
      this.emit('minimize');
    });
  }

  /** 先播放隱藏的動畫（有設定時），結束後才隱藏 */
  private hideThen(kind: 'close' | 'minimize', hide: () => void): void {
    const anim = this.hideAnimation;
    if (!anim) {
      hide();
      return;
    }
    this.hiding = true;
    let called = false;
    anim(kind, () => {
      if (called) return;
      called = true;
      this.hiding = false;
      if (!this.isDestroyed && this.visible) hide();
    });
  }

  /** 最大化：佔滿整個介面（觸發 maximize）；再呼叫 restore() 還原 */
  maximize(): void {
    if (this.restoreState) return;
    const area = this.area();
    if (!area) return;
    this.restoreState = {
      offsetX: this.offsetX,
      offsetY: this.offsetY,
      width: this.raw.width,
      height: this.raw.height,
    };
    // 佔滿視窗所在的範圍（父元件；例如扣掉選單列、工作列的區域）：位移設成讓左上角對齊那個範圍
    const r = this.absoluteRect;
    this.offsetX += area.x - r.x;
    this.offsetY += area.y - r.y;
    this.maximizeButton.setText('❐');
    this.maximizeButton.raw.tooltip = '還原';
    this.set('width', area.width).set('height', area.height);
    this.emit('maximize');
  }

  /**
   * 視窗可以佔用的範圍（最大化的大小、拖曳的上緣）：父元件的範圍；沒有父元件或父元件沒有大小時是整個介面
   */
  private area(): { x: number; y: number; width: number; height: number } | null {
    const p = this.parent;
    if (p && p.layout.width > 0 && p.layout.height > 0) return p.absoluteRect;
    const vp = this.ctx.viewport?.();
    return vp ? { x: 0, y: 0, width: vp.width, height: vp.height } : null;
  }

  /** 還原最大化（觸發 restore） */
  restore(): void {
    const s = this.restoreState;
    if (!s) return;
    this.restoreState = null;
    this.offsetX = s.offsetX;
    this.offsetY = s.offsetY;
    this.maximizeButton.setText('□');
    this.maximizeButton.raw.tooltip = '最大化';
    this.set('width', s.width ?? null).set('height', s.height ?? null);
    this.emit('restore');
  }

  /** 最大化／還原切換 */
  toggleMaximize(): void {
    if (this.restoreState) this.restore();
    else this.maximize();
  }

  /**
   * 移到最上層（同一層裡最後畫）：只對 position="absolute" 的視窗有效（不改變其他元件的排版）。
   * 觸發 front 事件
   */
  bringToFront(): void {
    const p = this.parent;
    if (!p || p.children.at(-1) === this || this.attrs.position !== 'absolute') return;
    p.add(this);
    this.ctx.requestLayout();
    this.emit('front');
  }

  /** 點到視窗裡任何地方：移到最上層（raiseOnClick） */
  override pressedInside(): void {
    if (bool(this.attrs.raiseOnClick)) this.bringToFront();
  }

  /**
   * 邊框上顯示縮放游標（resizable 時）
   * @param x 指標 X（介面座標）
   * @param y 指標 Y（介面座標）
   */
  override cursorAt(x: number, y: number): string | undefined {
    const edge = this.edgeAt(x, y);
    return edge ? EDGE_CURSOR[edge] : undefined;
  }

  /**
   * 按下：邊框縮放（resizable）、標題列拖曳移動（draggable）、雙擊標題列最大化（maximizable）
   * @param px 指標 X（介面座標）
   * @param py 指標 Y（介面座標）
   */
  override pointerDown(px: number, py: number): PointerCapture | null {
    const edge = this.edgeAt(px, py);
    if (edge) return this.resizeCapture(edge, px, py);
    const h = this.header.absoluteRect;
    if (px < h.x || px > h.x + h.width || py < h.y || py > h.y + h.height) return null;
    for (const b of [this.closeButton, this.minimizeButton, this.maximizeButton]) {
      const c = b.absoluteRect;
      if (b.visible && px >= c.x && px <= c.x + c.width && py >= c.y && py <= c.y + c.height) return null;
    }
    // 雙擊標題列：最大化／還原
    const now = performance.now();
    if (bool(this.attrs.maximizable) && now - this.lastHeaderDown < DOUBLE_CLICK_MS) {
      this.lastHeaderDown = Number.NEGATIVE_INFINITY;
      this.toggleMaximize();
      return null;
    }
    this.lastHeaderDown = now;
    if (!bool(this.attrs.draggable)) return null;
    // 最大化、貼齊中拖曳：先還原成原本的大小，滑鼠在標題列上的相對位置不變
    const s0 = this.restoreState;
    if (s0) {
      const base = this.absoluteRect;
      const ratio = (px - base.x) / Math.max(1, base.width);
      const w0 = num(s0.width, base.width);
      const bx = base.x - this.offsetX;
      const oy = this.offsetY;
      this.restore();
      this.offsetX = px - ratio * w0 - bx;
      this.offsetY = oy;
      this.ctx.moved?.(this, base);
    }
    const start = { x: this.offsetX, y: this.offsetY, px, py };
    // 貼齊（snap，預設開啟）：拖到範圍的左右邊緣佔半邊、上緣放大；拖曳中先畫預覽
    let zone: SnapZone = '';
    const setZone = (z: SnapZone) => {
      if (z === zone) return;
      const old = this.snapRect(zone);
      zone = z;
      const r = this.snapRect(zone);
      for (const rect of [old, r]) if (rect) this.ctx.damageRect?.(rect);
      this.ctx.setOverlay?.(
        this.snapKey,
        r
          ? (g) => {
              g.save();
              g.fillStyle = 'rgba(255,255,255,0.16)';
              g.strokeStyle = 'rgba(255,255,255,0.55)';
              g.lineWidth = 1.5;
              roundRectPath(g, r.x + 6, r.y + 6, r.width - 12, r.height - 12, 10);
              g.fill();
              g.stroke();
              g.restore();
            }
          : null,
      );
    };
    return {
      move: (x, y) => {
        if (bool(this.attrs.snap ?? 'true') && bool(this.attrs.resizable)) {
          const a = this.area();
          if (a)
            setZone(
              x <= a.x + 8
                ? 'left'
                : x >= a.x + a.width - 8
                  ? 'right'
                  : y <= a.y + 4 && bool(this.attrs.maximizable)
                    ? 'top'
                    : '',
            );
        }
        const vp = this.ctx.viewport?.() ?? { width: Infinity, height: Infinity };
        const base = this.absoluteRect;
        let ox = start.x + x - start.px;
        let oy = start.y + y - start.py;
        // 標題列至少留 40px 在畫面內；上緣不超過視窗所在的範圍（不會躲到選單列下面）
        const bx = base.x - this.offsetX;
        const by = base.y - this.offsetY;
        const top = this.area()?.y ?? 0;
        ox = Math.min(vp.width - 40 - bx, Math.max(40 - base.width - bx, ox));
        oy = Math.min(vp.height - 30 - by, Math.max(top - by, oy));
        if (ox === this.offsetX && oy === this.offsetY) return;
        this.offsetX = ox;
        this.offsetY = oy;
        // 分層繪製的視窗（layer="true"）只移動貼圖；其他的重畫原本與新的位置
        if (this.ctx.moved) this.ctx.moved(this, base, Math.max(40, inkReach(this.attrs)));
        else {
          this.ctx.damage?.(this, 40);
          this.ctx.invalidate?.();
        }
      },
      up: () => {
        const z = zone;
        setZone('');
        if (z) this.snapTo(z);
        else this.emit('move', { value: { x: this.offsetX, y: this.offsetY } });
      },
    };
  }

  /** 拖曳貼齊的預覽（setOverlay 的識別） */
  private readonly snapKey = {};

  /** 貼齊之後的範圍（介面座標；沒有時是 null） */
  private snapRect(z: SnapZone): { x: number; y: number; width: number; height: number } | null {
    const a = this.area();
    if (!a || !z) return null;
    if (z === 'top') return a;
    const w = Math.round(a.width / 2);
    return { x: z === 'left' ? a.x : a.x + a.width - w, y: a.y, width: w, height: a.height };
  }

  /**
   * 貼齊：left、right 佔所在範圍的一半，top 放大。之後拖曳標題列（或按最大化鈕）還原。觸發 snap 事件
   * @param z 貼到哪裡
   */
  snapTo(z: 'left' | 'right' | 'top'): void {
    if (z === 'top') {
      this.maximize();
      return;
    }
    const r = this.snapRect(z);
    if (!r) return;
    if (!this.restoreState)
      this.restoreState = {
        offsetX: this.offsetX,
        offsetY: this.offsetY,
        width: this.raw.width,
        height: this.raw.height,
      };
    const now = this.absoluteRect;
    this.offsetX += r.x - now.x;
    this.offsetY += r.y - now.y;
    this.set('width', r.width).set('height', r.height);
    this.emit('snap', { value: z });
  }

  override get interactive(): boolean {
    return true;
  }

  /** 縮放用的邊框在視窗外面也抓得到 */
  override get hitMargin(): number {
    return bool(this.attrs.resizable) && !this.restoreState ? EDGE : 0;
  }

  /**
   * 邊框（縮放）一定算視窗：底下是網頁元件（UIWeb）時，滑鼠事件才不會被網頁拿走
   * @param x 指標 X（介面座標）
   * @param y 指標 Y（介面座標）
   */
  override hitsSelfAt(x: number, y: number): boolean {
    return this.edgeAt(x, y) !== '';
  }

  // ───────── 內部 ─────────

  /** 這一點在哪個邊框上（resizable、沒有最大化時） */
  private edgeAt(x: number, y: number): ResizeEdge {
    if (!bool(this.attrs.resizable) || this.restoreState) return '';
    const r = this.absoluteRect;
    if (x < r.x - EDGE || x > r.x + r.width + EDGE || y < r.y - EDGE || y > r.y + r.height + EDGE) return '';
    const n = y <= r.y + EDGE;
    const s = y >= r.y + r.height - EDGE;
    const w = x <= r.x + EDGE;
    const e = x >= r.x + r.width - EDGE;
    return `${n ? 'n' : s ? 's' : ''}${w ? 'w' : e ? 'e' : ''}` as ResizeEdge;
  }

  /** 拖曳邊框縮放：右、下邊改大小；左、上邊同時移動位置（不小於 minWidth、minHeight） */
  private resizeCapture(edge: ResizeEdge, px: number, py: number): PointerCapture {
    const start = {
      x: this.offsetX,
      y: this.offsetY,
      w: this.layout.width,
      h: this.layout.height,
      px,
      py,
    };
    const minW = num(this.attrs.minWidth, 220);
    const minH = num(this.attrs.minHeight, 120);
    // 最後的大小（排版在之後才更新，放開時用這個回報）
    const size = { width: start.w, height: start.h };
    this.liveResize = true;
    return {
      move: (x, y) => {
        const dx = x - start.px;
        const dy = y - start.py;
        let w = start.w;
        let h = start.h;
        if (edge.includes('e')) w = Math.max(minW, start.w + dx);
        if (edge.includes('s')) h = Math.max(minH, start.h + dy);
        if (edge.includes('w')) {
          w = Math.max(minW, start.w - dx);
          this.offsetX = start.x + (start.w - w);
        }
        if (edge.includes('n')) {
          h = Math.max(minH, start.h - dy);
          this.offsetY = start.y + (start.h - h);
        }
        size.width = Math.round(w);
        size.height = Math.round(h);
        this.set('width', size.width).set('height', size.height);
      },
      up: () => {
        // 縮放結束：圖層改回原本的解析度，重畫一次清晰的
        this.liveResize = false;
        this.ctx.damage?.(this);
        this.ctx.invalidate?.();
        this.emit('resize', { value: { ...size } });
      },
    };
  }
}
