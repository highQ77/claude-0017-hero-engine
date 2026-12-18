/**
 * 材質面板：在 3D 場景編輯器的畫面上浮動的視窗，裡面是嵌入模式的材質編輯器（iframe，material-editor.html?embed=1）。
 *
 * - 編輯材質檔：材質編輯器每次修改都用 BroadcastChannel 送出編輯中的內容（shared/materialLive.ts），
 *   這裡用 registerMaterialFile 暫時取代那個材質檔，畫面立刻更新；放棄修改時重新讀磁碟上的版本。
 * - 編輯物件自己的材質（材質描述）：修改送回來，寫進場景（可以復原）；場景那邊改了（復原、屬性面板）再送過去。
 * iframe 只建立一次，之後換材質只送訊息，不重新載入。
 */
import { registerMaterialFile, reloadMaterialFile } from '../../render/materialFile';
import { h } from '../shared/dom';
import {
  type EmbedEnvelope,
  type EmbedReply,
  type EmbedRequest,
  MATERIAL_LIVE_CHANNEL,
  type MaterialLiveMessage,
} from '../shared/materialLive';

/** 哪個物件的哪個材質：網格的材質，或模型裡某個 glTF 材質（name；'*' 是其他全部） */
export type MaterialTarget =
  | { id: string; component: 'MeshRenderer' }
  | { id: string; component: 'Model'; name: string };

/** 材質面板需要編輯器提供的東西 */
export interface MaterialPanelHooks {
  /** 物件現在的材質描述（物件不見了時 undefined） */
  read(target: MaterialTarget): unknown;
  /** 寫回物件的材質描述（done：記一步復原） */
  write(target: MaterialTarget, desc: unknown, done: boolean): void;
  /** 場景的復原、重做 */
  undo(): void;
  redo(): void;
  /** 場景裡用到這個材質檔的物件名稱 */
  usersOf(url: string): string[];
  /** 物件的名稱（面板標題用） */
  labelOf(target: MaterialTarget): string;
}

const keyOf = (t: MaterialTarget) =>
  t.component === 'MeshRenderer' ? `MeshRenderer|${t.id}` : `Model|${t.id}|${t.name}`;
const STORE = 'hero-s3d/material-panel';

export class MaterialPanel {
  private readonly el: HTMLElement;
  private readonly titleEl: HTMLElement;
  private iframe: HTMLIFrameElement | null = null;
  private ready = false;
  private readonly queue: EmbedRequest[] = [];
  /** 編輯中的材質檔網址（直接編輯物件自己的材質時 null） */
  private fileUrl: string | null = null;
  /** 從哪個物件打開的 */
  private target: MaterialTarget | null = null;
  /** 直接編輯物件自己的材質 */
  private inline = false;
  /** 上次送給（或收到）材質編輯器的物件材質（比較場景那邊有沒有改） */
  private lastInline = '';
  private lastUsers = '';
  private closing: (() => void) | null = null;
  private readonly live: BroadcastChannel | null;

  /**
   * @param host 放面板的元素（畫面區域）
   * @param hooks 讀寫物件的材質
   */
  constructor(
    private readonly host: HTMLElement,
    private readonly hooks: MaterialPanelHooks,
  ) {
    this.el = h('div', 'mat-panel');
    this.el.hidden = true;
    const head = h('div', 'mat-panel-head');
    this.titleEl = h('span', 'mat-panel-title', '材質');
    const close = h('button', 'icon-btn', '✕');
    close.title = '關閉（有沒存的修改時會先問）';
    close.addEventListener('click', () => void this.close());
    head.append(this.titleEl, close);
    this.el.append(head);
    host.append(this.el);
    this.restoreRect();
    this.enableDrag(head);
    new ResizeObserver(() => this.saveRect()).observe(this.el);

    addEventListener('message', (e: MessageEvent) => {
      if (e.origin !== location.origin || !this.iframe || e.source !== this.iframe.contentWindow) return;
      const msg = (e.data as Partial<EmbedEnvelope<EmbedReply>> | null)?.heroMaterial;
      if (msg && typeof msg === 'object' && typeof msg.type === 'string') this.onReply(msg);
    });

    // 材質編輯器（這個面板裡的，或另一個分頁的）編輯中的內容：暫時取代那個材質檔
    this.live = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(MATERIAL_LIVE_CHANNEL);
    this.live?.addEventListener('message', (e: MessageEvent<MaterialLiveMessage>) => {
      const m = e.data;
      if (m?.type === 'preview') registerMaterialFile(m.url, m.file);
      else if (m?.type === 'revert') void reloadMaterialFile(m.url);
    });
  }

  /** 面板開著 */
  get isOpen(): boolean {
    return !this.el.hidden;
  }

  /**
   * 編輯材質檔
   * @param url 材質檔網址（materials/x.material.json）
   * @param target 從哪個物件打開的（「複製一份給這個物件」用；沒有時 null）
   */
  openFile(url: string, target: MaterialTarget | null): void {
    const name = url.replace(/^\.?\/?materials\//, '');
    this.fileUrl = url;
    this.target = target;
    this.inline = false;
    this.lastUsers = '';
    this.show(`材質檔 ${name.replace(/\.material\.json$/, '')}`);
    const users = this.hooks.usersOf(url);
    this.lastUsers = JSON.stringify(users);
    this.send({ type: 'open-file', name, target: target ? keyOf(target) : null, users });
  }

  /**
   * 直接編輯物件自己的材質
   * @param target 哪個物件的哪個材質
   */
  openInline(target: MaterialTarget): void {
    const desc = this.hooks.read(target);
    if (desc === undefined) return;
    this.fileUrl = null;
    this.target = target;
    this.inline = true;
    this.lastInline = JSON.stringify(desc);
    const label = this.hooks.labelOf(target);
    this.show(`${label} 的材質`);
    this.send({ type: 'open-inline', key: keyOf(target), label, desc });
  }

  /** 場景改了：物件自己的材質送過去、用到材質檔的物件更新；物件不見了就關掉 */
  refresh(): void {
    if (!this.isOpen) return;
    if (this.inline && this.target) {
      const desc = this.hooks.read(this.target);
      if (desc === undefined) return void this.close(true);
      const text = JSON.stringify(desc);
      if (text !== this.lastInline) {
        this.lastInline = text;
        this.send({ type: 'inline-update', key: keyOf(this.target), desc });
      }
    } else if (this.fileUrl) {
      const users = this.hooks.usersOf(this.fileUrl);
      const text = JSON.stringify(users);
      if (text !== this.lastUsers) {
        this.lastUsers = text;
        this.send({ type: 'users', users });
      }
    }
  }

  /**
   * 關閉（材質檔有沒存的修改時，材質編輯器會先問）
   * @param force 不問（物件不見了）
   * @returns 關掉了
   */
  close(force = false): Promise<boolean> {
    if (!this.isOpen) return Promise.resolve(true);
    if (force || !this.ready) {
      this.hide();
      if (force) this.send({ type: 'close' });
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let done = false;
      this.closing = () => {
        done = true;
        this.hide();
        resolve(true);
      };
      this.send({ type: 'close' });
      // 使用者在對話框選「繼續編輯」時不會回覆：留著面板
      setTimeout(() => {
        if (!done) resolve(false);
      }, 60_000);
    });
  }

  private hide(): void {
    this.el.hidden = true;
    this.fileUrl = null;
    this.target = null;
    this.inline = false;
  }

  private show(title: string): void {
    this.titleEl.textContent = title;
    this.el.hidden = false;
    if (!this.iframe) {
      this.iframe = h('iframe', 'mat-panel-frame') as HTMLIFrameElement;
      this.iframe.src = '/material-editor.html?embed=1';
      this.iframe.title = '材質編輯器';
      this.el.append(this.iframe);
    }
  }

  private send(req: EmbedRequest): void {
    if (!this.ready || !this.iframe?.contentWindow) {
      // 還沒載入完成：同一種要求只留最後一個
      if (req.type === 'open-file' || req.type === 'open-inline')
        for (let i = this.queue.length - 1; i >= 0; i--)
          if (this.queue[i].type === 'open-file' || this.queue[i].type === 'open-inline') this.queue.splice(i, 1);
      if (req.type !== 'close') this.queue.push(req);
      return;
    }
    this.iframe.contentWindow.postMessage({ heroMaterial: req } satisfies EmbedEnvelope<EmbedRequest>, location.origin);
  }

  private onReply(msg: EmbedReply): void {
    if (msg.type === 'ready') {
      this.ready = true;
      for (const req of this.queue.splice(0)) this.send(req);
    } else if (msg.type === 'state') {
      if (msg.title) this.titleEl.textContent = msg.title;
    } else if (msg.type === 'inline-change') {
      if (!this.inline || !this.target || msg.key !== keyOf(this.target)) return;
      this.lastInline = JSON.stringify(msg.desc);
      this.hooks.write(this.target, msg.desc, msg.done);
    } else if (msg.type === 'assign') {
      const target = this.target;
      if (!target || msg.key !== keyOf(target)) return;
      this.hooks.write(target, { material: msg.url }, true);
      // 之後編輯的是那個材質檔
      this.fileUrl = msg.url;
      this.inline = false;
      const name = msg.url.replace(/^\.?\/?materials\//, '').replace(/\.material\.json$/, '');
      this.titleEl.textContent = `材質檔 ${name}`;
      this.lastUsers = '';
      this.refresh();
    } else if (msg.type === 'undo') this.hooks.undo();
    else if (msg.type === 'redo') this.hooks.redo();
    else if (msg.type === 'closed') {
      const fn = this.closing;
      this.closing = null;
      if (fn) fn();
      else this.hide();
    }
  }

  // ───────── 位置與大小（記在瀏覽器裡） ─────────

  private restoreRect(): void {
    const r = JSON.parse(localStorage.getItem(STORE) ?? 'null') as {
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
      STORE,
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
