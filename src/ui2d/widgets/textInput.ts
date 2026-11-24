/** 進階介面元件：文字輸入框 */
import { UIElement, type Attrs, type PointerCapture } from '../elements';
import { num, roundRectPath } from '../draw';
import { fontString, type FontSpec } from '../text';

/**
 * 把真正的鍵盤輸入接到文字輸入框的橋接（UIPlugin 安裝時設定 UITextInput.bridge）。
 * 用一個看不見的 HTML <input> 接收輸入：輸入法（打中文、注音、倉頡…）、複製貼上、方向鍵都由瀏覽器處理。
 */
export interface UITextInputBridge {
  /**
   * 開始輸入（輸入框取得焦點）
   * @param input 要輸入的元件
   */
  focus(input: UITextInput): void;
  /**
   * 結束輸入
   * @param input 要結束的元件（不是目前輸入中的元件時不做事）
   */
  blur(input: UITextInput): void;
}

/**
 * 文字輸入框：可以打中文（輸入法）、選字、複製貼上、方向鍵移動游標。
 * 畫在介面上（和其他元件一樣的外觀與分層）；鍵盤輸入用一個看不見的 HTML <input> 接收（UIPlugin 提供）。
 *
 * - value：內容；placeholder：沒有內容時的提示文字；maxLength：最多幾個字；type="password"：顯示成圓點
 * - 事件：input（每次改變，value 是內容）、change（離開時內容和進來時不同）、submit（按 Enter）、focus、blur
 * - 外觀：fontSize、color、placeholderColor、background、border、focusBorder（輸入中的邊框）、radius、padding
 * - 輸入中按 Esc 結束輸入；遊戲的鍵盤操作在輸入時不會觸發（輸入外掛會略過輸入框裡的按鍵）
 * @example
 * <UITextInput id="name" placeholder="玩家名稱" maxLength="12" onSubmit="saveName" width="240"/>
 * // 程式：ui.require<UITextInput>('name').value
 */
export class UITextInput extends UIElement {
  /** 鍵盤輸入的橋接（UIPlugin 安裝時設定；沒有時 focus() 只改變狀態，用 setValue 輸入） */
  static bridge: UITextInputBridge | null = null;

  /** 是否輸入中（有焦點） */
  focused = false;
  /** 游標位置（第幾個字之後；選取時是選取範圍的結尾） */
  caret = 0;
  /** 選取範圍的開頭（沒有選取時等於 caret） */
  selectionStart = 0;
  /** 輸入法組字中的範圍（[開頭, 結尾]；沒有組字時是 null）：畫底線 */
  composition: [number, number] | null = null;
  /** 文字往左捲動了多少（內容比框寬時，讓游標保持在看得到的地方） */
  private scrollX = 0;
  /** 進入輸入時的內容（離開時比對，不同才觸發 change） */
  private valueOnFocus = '';

  override defaults(): Attrs {
    return {
      width: '200',
      height: '38',
      padding: '0 12',
      fontSize: '15',
      color: '#ffffff',
      placeholderColor: 'rgba(255,255,255,0.4)',
      background: 'rgba(0,0,0,0.35)',
      border: '1 rgba(255,255,255,0.18)',
      focusBorder: '2 #9acd32',
      radius: '8',
      cursor: 'text',
    };
  }

  /** 字型（fontSize、fontWeight、fontFamily） */
  get font(): FontSpec {
    return {
      size: num(this.attrs.fontSize, 15),
      family: this.attrs.fontFamily ?? 'system-ui, -apple-system, "PingFang TC", "Noto Sans TC", sans-serif',
      weight: this.attrs.fontWeight ?? 'normal',
      lineHeight: 1.3,
    };
  }

  /** 內容 */
  get value(): string {
    return this.attrs.value ?? '';
  }

  /** 沒有內容時的提示文字 */
  get placeholder(): string {
    return this.attrs.placeholder ?? '';
  }

  /** 最多幾個字（0 表示不限） */
  get maxLength(): number {
    return num(this.attrs.maxLength, 0);
  }

  /** 是不是密碼（顯示成圓點） */
  get isPassword(): boolean {
    return this.attrs.type === 'password';
  }

  override get interactive(): boolean {
    return this.attrs.disabled !== 'true';
  }

  /**
   * 設定內容（游標移到最後）
   * @param value 內容（超過 maxLength 的部分截掉）
   * @param emitInput true 時觸發 input 事件（預設 false：程式設定的不算使用者輸入）
   */
  setValue(value: string, emitInput = false): void {
    const v = this.maxLength > 0 ? [...value].slice(0, this.maxLength).join('') : value;
    if (v !== this.value) this.set('value', v);
    this.caret = this.selectionStart = [...v].length; // 第幾個字（表情符號算一個）
    this.invalidate();
    if (emitInput) this.emit('input', { value: v });
  }

  /**
   * 橋接收到輸入時呼叫：更新內容、游標、選取與組字範圍
   * @param value 內容
   * @param start 選取開頭
   * @param end 選取結尾（游標）
   * @param composition 輸入法組字中的範圍（沒有時 null）
   */
  applyInput(value: string, start: number, end: number, composition: [number, number] | null = null): void {
    const changed = value !== this.value;
    if (changed) this.raw.value = value; // 只改外觀：不重新排版（輸入框大小不變）
    if (changed) this.resolve();
    this.selectionStart = start;
    this.caret = end;
    this.composition = composition;
    this.invalidate();
    if (changed) this.emit('input', { value });
  }

  /** 開始輸入（取得焦點） */
  focus(): void {
    if (this.focused || !this.interactive) return;
    this.focused = true;
    this.valueOnFocus = this.value;
    this.caret = this.selectionStart = [...this.value].length;
    this.invalidate();
    UITextInput.bridge?.focus(this);
    this.emit('focus');
  }

  /** 結束輸入（內容改過時觸發 change） */
  blur(): void {
    if (!this.focused) return;
    this.focused = false;
    this.composition = null;
    this.invalidate();
    UITextInput.bridge?.blur(this);
    this.emit('blur');
    if (this.value !== this.valueOnFocus) this.emit('change', { value: this.value });
  }

  /**
   * 按 Enter：觸發 submit
   */
  submit(): void {
    this.emit('submit', { value: this.value });
  }

  /**
   * 按下：開始輸入
   * @param _x 指標 X（介面座標）
   * @param _y 指標 Y（介面座標）
   */
  override pointerDown(_x: number, _y: number): PointerCapture | null {
    this.focus();
    return null;
  }

  /**
   * 畫文字、選取範圍、組字底線與游標
   * @param ctx 2D 繪圖環境
   * @param x 元件左邊
   * @param y 元件上邊
   * @param w 元件寬
   * @param h 元件高
   */
  override paintContent(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
  ): void {
    const a = this.attrs;
    const p = this.padding;
    const radius = num(a.radius, 0);
    // 輸入中的邊框
    if (this.focused && a.focusBorder) {
      const [bw, ...color] = a.focusBorder.split(/\s+/);
      const lw = num(bw, 2);
      ctx.lineWidth = lw;
      ctx.strokeStyle = color.join(' ') || '#9acd32';
      roundRectPath(ctx, x + lw / 2, y + lw / 2, w - lw, h - lw, Math.max(0, radius - lw / 2));
      ctx.stroke();
    }
    const left = x + p.left;
    const innerW = Math.max(0, w - p.left - p.right);
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, y, innerW, h);
    ctx.clip();
    ctx.font = fontString(this.font);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const midY = y + h / 2;
    const shown = this.isPassword ? '•'.repeat([...this.value].length) : this.value;
    const shownChars = [...shown];
    const widthTo = (n: number) => ctx.measureText(shownChars.slice(0, n).join('')).width;
    // 游標保持在看得到的地方
    const caretX = widthTo(this.caret);
    if (caretX - this.scrollX > innerW - 2) this.scrollX = caretX - innerW + 2;
    if (caretX - this.scrollX < 0) this.scrollX = caretX;
    if (widthTo(shownChars.length) <= innerW) this.scrollX = 0;
    const tx = left - this.scrollX;
    if (!shown) {
      ctx.fillStyle = a.placeholderColor ?? 'rgba(255,255,255,0.4)';
      ctx.fillText(this.placeholder, left, midY);
    } else {
      // 選取範圍
      if (this.focused && this.selectionStart !== this.caret) {
        const s = Math.min(this.selectionStart, this.caret);
        const e = Math.max(this.selectionStart, this.caret);
        ctx.fillStyle = 'rgba(154,205,50,0.35)';
        const size = this.font.size;
        ctx.fillRect(tx + widthTo(s), midY - size * 0.7, widthTo(e) - widthTo(s), size * 1.4);
      }
      ctx.fillStyle = a.color ?? '#ffffff';
      ctx.fillText(shown, tx, midY);
      // 輸入法組字中的字：畫底線
      if (this.composition) {
        const [s, e] = this.composition;
        ctx.fillRect(tx + widthTo(s), midY + this.font.size * 0.6, widthTo(e) - widthTo(s), 1.5);
      }
    }
    // 游標（輸入中、沒有選取時，每 0.5 秒閃一次；橋接會定時要求重畫）
    if (this.focused && this.selectionStart === this.caret && Math.floor(performance.now() / 530) % 2 === 0) {
      ctx.fillStyle = a.color ?? '#ffffff';
      const size = this.font.size;
      ctx.fillRect(tx + caretX, midY - size * 0.65, 1.5, size * 1.3);
    }
    ctx.restore();
  }
}
