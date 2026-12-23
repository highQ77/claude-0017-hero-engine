/** 畫面上浮動的視窗（標題列可以拖曳、右下角調大小，位置記在瀏覽器裡），裡面是嵌入模式的編輯器（iframe） */
import { h } from '../shared/dom';

/** 浮動視窗的設定 */
export interface FloatingPanelOptions {
  /** 記位置的 localStorage 名稱 */
  store: string;
  /** 還沒打開東西時的標題 */
  title: string;
  /** 裡面的編輯器的網址與名稱 */
  src: string;
  frameTitle: string;
  /** 額外的 class（預設位置） */
  className?: string;
}

export abstract class FloatingPanel {
  protected readonly el: HTMLElement;
  protected readonly titleEl: HTMLElement;
  /** 第一次打開才建立，之後一直留著 */
  protected iframe: HTMLIFrameElement | null = null;

  /**
   * @param host 放視窗的元素（畫面區域）
   * @param options 設定
   */
  constructor(
    private readonly host: HTMLElement,
    private readonly options: FloatingPanelOptions,
  ) {
    this.el = h('div', `mat-panel ${options.className ?? ''}`.trim());
    this.el.hidden = true;
    const head = h('div', 'mat-panel-head');
    this.titleEl = h('span', 'mat-panel-title', options.title);
    const close = h('button', 'icon-btn', '✕');
    close.title = '關閉（有沒存的修改時會先問）';
    close.addEventListener('click', () => void this.close());
    head.append(this.titleEl, close);
    this.el.append(head);
    host.append(this.el);
    this.restoreRect();
    this.enableDrag(head);
    head.addEventListener('pointerdown', () => this.raise());
    new ResizeObserver(() => this.saveRect()).observe(this.el);
  }

  /** 面板開著 */
  get isOpen(): boolean {
    return !this.el.hidden;
  }

  /** 關閉；回傳關掉了沒有 */
  abstract close(): Promise<boolean>;

  /** 顯示並放到最上面 */
  protected show(title: string): void {
    this.titleEl.textContent = title;
    this.el.hidden = false;
    this.raise();
    if (!this.iframe) {
      this.iframe = h('iframe', 'mat-panel-frame') as HTMLIFrameElement;
      this.iframe.src = this.options.src;
      this.iframe.title = this.options.frameTitle;
      this.el.append(this.iframe);
    }
  }

  /** 蓋在其他浮動視窗上面（搬動 DOM 會讓 iframe 重新載入，所以用 class） */
  private raise(): void {
    for (const p of this.host.querySelectorAll('.mat-panel')) p.classList.toggle('front', p === this.el);
  }

  // ───────── 位置與大小（記在瀏覽器裡） ─────────

  private restoreRect(): void {
    const r = JSON.parse(localStorage.getItem(this.options.store) ?? 'null') as {
      left: number;
      top: number;
      width: number;
      height: number;
    } | null;
    if (!r) return;
    Object.assign(this.el.style, {
      left: `${r.left}px`,
      top: `${r.top}px`,
      right: 'auto',
      width: `${r.width}px`,
      height: `${r.height}px`,
    });
  }

  private saveRect(): void {
    if (this.el.hidden) return;
    const host = this.host.getBoundingClientRect();
    const r = this.el.getBoundingClientRect();
    localStorage.setItem(
      this.options.store,
      JSON.stringify({ left: r.left - host.left, top: r.top - host.top, width: r.width, height: r.height }),
    );
  }

  private enableDrag(handle: HTMLElement): void {
    handle.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      e.preventDefault();
      const host = this.host.getBoundingClientRect();
      const start = this.el.getBoundingClientRect();
      const dx = e.clientX - start.left;
      const dy = e.clientY - start.top;
      // 拖曳時 iframe 不要吃掉滑鼠事件
      this.el.classList.add('dragging');
      const move = (ev: PointerEvent) => {
        const left = Math.min(Math.max(ev.clientX - dx - host.left, 0), host.width - 80);
        const top = Math.min(Math.max(ev.clientY - dy - host.top, 0), host.height - 40);
        Object.assign(this.el.style, { left: `${left}px`, top: `${top}px`, right: 'auto' });
      };
      const up = () => {
        removeEventListener('pointermove', move);
        removeEventListener('pointerup', up);
        this.el.classList.remove('dragging');
        this.saveRect();
      };
      addEventListener('pointermove', move);
      addEventListener('pointerup', up);
    });
  }
}
