/**
 * 文字輸入框（UITextInput）的鍵盤輸入：一個看不見的 HTML <input> 放在輸入框的位置接收輸入
 * （輸入法的選字視窗才會出現在輸入框旁邊）。打字、選字、複製貼上、方向鍵都由瀏覽器處理，
 * 再把內容、游標、選取範圍同步回介面上的輸入框。UIPlugin 安裝時建立。
 */
import type { UI2D } from './UI2D';
import { UITextInput, type UITextInputBridge } from './widgets/textInput';

/** 字串前 n 個 UTF-16 單位是幾個字（表情符號等算一個字） */
const codePoints = (s: string, n: number) => [...s.slice(0, n)].length;

/** 用看不見的 <input> 接收鍵盤輸入的橋接 */
export class DomTextInputBridge implements UITextInputBridge {
  private readonly el: HTMLInputElement;
  private current: UITextInput | null = null;
  private blink: ReturnType<typeof setInterval> | undefined;
  /** 輸入法組字開始的位置（字） */
  private compositionStart = -1;
  private compositionLength = 0;
  private readonly cleanup: (() => void)[] = [];

  /**
   * @param ui 介面（換算輸入框在畫面上的位置、判斷點到哪裡）
   * @param canvas 介面所在的畫布
   */
  constructor(
    private readonly ui: UI2D,
    private readonly canvas: () => HTMLCanvasElement,
  ) {
    const el = (this.el = document.createElement('input'));
    el.className = 'hero-text-input';
    el.autocomplete = 'off';
    el.spellcheck = false;
    // 看不見、但不能 display:none（那樣拿不到焦點）；字型 16px：手機上不會自動放大頁面
    Object.assign(el.style, {
      position: 'fixed',
      left: '0',
      top: '0',
      width: '1px',
      height: '1px',
      opacity: '0',
      pointerEvents: 'none',
      border: '0',
      padding: '0',
      margin: '0',
      fontSize: '16px',
      color: 'transparent',
      background: 'transparent',
      caretColor: 'transparent',
      outline: 'none',
      zIndex: '2',
    });
    document.body.appendChild(el);
    this.cleanup.push(() => el.remove());
    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void) => {
      el.addEventListener(type, fn);
      this.cleanup.push(() => el.removeEventListener(type, fn));
    };
    on('input', () => this.sync());
    on('select', () => this.sync());
    on('keyup', () => this.sync());
    on('keydown', (e) => {
      const t = this.current;
      if (!t) return;
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        t.submit();
      } else if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault();
        t.blur();
      }
      // 方向鍵、Home、End：瀏覽器處理完之後再同步游標
      setTimeout(() => this.sync(), 0);
    });
    on('compositionstart', () => {
      this.compositionStart = codePoints(el.value, el.selectionStart ?? el.value.length);
      this.compositionLength = 0;
    });
    on('compositionupdate', (e) => {
      this.compositionLength = [...e.data].length;
      this.sync();
    });
    on('compositionend', () => {
      this.compositionStart = -1;
      this.sync();
    });
    // 焦點移走（點到別的網頁、iframe、切換分頁）：結束輸入
    on('blur', () => this.current?.blur());
    // 點到介面上別的地方：結束輸入（介面處理按下之前先判斷，點到另一個輸入框時它會再取得焦點）
    const onDown = (e: PointerEvent) => {
      const t = this.current;
      if (!t || e.target !== this.canvas()) return;
      const r = this.canvas().getBoundingClientRect();
      const x = ((e.clientX - r.left) * this.ui.size.width) / Math.max(1, r.width);
      const y = ((e.clientY - r.top) * this.ui.size.height) / Math.max(1, r.height);
      if (this.ui.hitTest(x, y) !== t) t.blur();
    };
    window.addEventListener('pointerdown', onDown, true);
    this.cleanup.push(() => window.removeEventListener('pointerdown', onDown, true));
    // 點輸入框時（按下的處理已經讓 <input> 取得焦點）：瀏覽器在 mousedown 的預設動作會把焦點移到 body
    // （畫布不能取得焦點），輸入框就馬上失去焦點。輸入中點畫布時擋掉這個預設動作
    const onMouseDown = (e: MouseEvent) => {
      if (this.current && e.target === this.canvas()) e.preventDefault();
    };
    window.addEventListener('mousedown', onMouseDown, true);
    this.cleanup.push(() => window.removeEventListener('mousedown', onMouseDown, true));
  }

  /**
   * 開始輸入：<input> 移到輸入框的位置、放入內容、取得焦點
   * @param input 要輸入的元件
   */
  focus(input: UITextInput): void {
    if (this.current && this.current !== input) this.current.blur();
    this.current = input;
    const el = this.el;
    // 輸入框在畫面上的位置（輸入法的選字視窗跟著它）
    const c = this.canvas().getBoundingClientRect();
    const sx = c.width / Math.max(1, this.ui.size.width);
    const sy = c.height / Math.max(1, this.ui.size.height);
    const r = input.absoluteRect;
    Object.assign(el.style, {
      left: `${c.left + r.x * sx}px`,
      top: `${c.top + r.y * sy}px`,
      width: `${Math.max(1, r.width * sx)}px`,
      height: `${Math.max(1, r.height * sy)}px`,
    });
    el.type = input.isPassword ? 'password' : 'text';
    if (input.maxLength > 0) el.maxLength = input.maxLength;
    else el.removeAttribute('maxlength');
    el.value = input.value;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
    // 游標閃爍：定時重畫輸入框
    clearInterval(this.blink);
    this.blink = setInterval(() => this.current?.invalidate(), 530);
  }

  /**
   * 結束輸入
   * @param input 要結束的元件
   */
  blur(input: UITextInput): void {
    if (this.current !== input) return;
    this.current = null;
    clearInterval(this.blink);
    this.compositionStart = -1;
    if (document.activeElement === this.el) this.el.blur();
  }

  /** 移除 <input> 與所有監聽 */
  dispose(): void {
    clearInterval(this.blink);
    this.current = null;
    for (const fn of this.cleanup.splice(0)) fn();
  }

  /** 把 <input> 的內容、游標、選取、組字範圍同步回輸入框 */
  private sync(): void {
    const t = this.current;
    if (!t) return;
    if (t.isDestroyed || !t.visible) {
      t.blur();
      return;
    }
    const el = this.el;
    const v = el.value;
    const a = codePoints(v, el.selectionStart ?? v.length);
    const b = codePoints(v, el.selectionEnd ?? v.length);
    // 往回選取時游標在開頭
    const backward = el.selectionDirection === 'backward';
    const composition: [number, number] | null =
      this.compositionStart >= 0 ? [this.compositionStart, this.compositionStart + this.compositionLength] : null;
    t.applyInput(v, backward ? b : a, backward ? a : b, composition);
  }
}

export { UITextInput };
