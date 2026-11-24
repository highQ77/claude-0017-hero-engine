/**
 * 網頁元件（2D 的 UIWeb、3D 的 WebPanel3D）共用的 iframe 工具：
 * - 建立 iframe（和 YouTube 嵌入碼相同的權限、送出來源網站）
 * - 告訴 iframe 它看得到或看不到（{ hero: 'visibility', visible }）：Hero 遊戲收到時自動暫停／繼續
 * - 把 iframe 裡按的快捷鍵轉給遊戲（焦點在 iframe 裡時，遊戲本來收不到按鍵）
 */

/** iframe 的權限：和 YouTube 嵌入碼相同（自動播放、加密影片、子母畫面、全螢幕、陀螺儀、分享…） */
const IFRAME_ALLOW =
  'accelerometer; autoplay; clipboard-write; encrypted-media; fullscreen; gyroscope; picture-in-picture; web-share';

/** 主頁面 → iframe：iframe 看得到或看不到（看不到時，iframe 裡的 Hero 遊戲自動暫停） */
export interface HeroVisibilityMessage {
  /** 訊息種類 */
  hero: 'visibility';
  /** 看得到嗎 */
  visible: boolean;
}

/** iframe → 主頁面：把按鍵轉給遊戲（別的網域的網頁用；同網域的網頁會自動轉，不用送） */
export interface HeroKeyMessage {
  /** 訊息種類 */
  hero: 'key';
  /** 按下或放開 */
  type: 'keydown' | 'keyup';
  /** 按鍵的值（KeyboardEvent.key，例如 'Escape'、'a'） */
  key: string;
  /** 按鍵的位置代碼（KeyboardEvent.code，例如 'KeyA'） */
  code: string;
  /** 同時按著 Ctrl */
  ctrlKey?: boolean;
  /** 同時按著 Shift */
  shiftKey?: boolean;
  /** 同時按著 Alt（Option） */
  altKey?: boolean;
  /** 同時按著 ⌘（Windows 鍵） */
  metaKey?: boolean;
  /** 按住不放的重複 */
  repeat?: boolean;
}

/**
 * 主頁面和 iframe 之間的訊息（postMessage 的內容）：
 * HeroVisibilityMessage（主頁面 → iframe）或 HeroKeyMessage（iframe → 主頁面）
 */
export type HeroFrameMessage = HeroVisibilityMessage | HeroKeyMessage;

/**
 * 哪些按鍵要從 iframe 轉給遊戲：
 * 'shortcuts'（預設）：Esc、F1～F12、和 Ctrl／Alt／⌘ 一起按的鍵（不影響在網頁裡打字）；
 * 'all'：全部；'none'：不轉；或自己判斷的函式
 */
export type WebKeyForwarding = 'shortcuts' | 'all' | 'none' | ((e: KeyboardEvent) => boolean);

/** 預設的判斷：快捷鍵才轉 */
function isShortcut(e: { key: string; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean }): boolean {
  return e.key === 'Escape' || /^F\d{1,2}$/.test(e.key) || !!e.ctrlKey || !!e.altKey || !!e.metaKey;
}

/** 建立網頁元件用的 iframe */
export function createWebFrame(src: string): HTMLIFrameElement {
  const iframe = document.createElement('iframe');
  iframe.src = src;
  iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;background:transparent';
  iframe.allow = IFRAME_ALLOW;
  // 送出來源網站（YouTube 等嵌入的影片需要知道是哪個網站嵌入的，否則可能出現播放器設定錯誤）
  iframe.referrerPolicy = 'strict-origin-when-cross-origin';
  return iframe;
}

const lastVisible = new WeakMap<HTMLIFrameElement, boolean>();

/**
 * 告訴 iframe 它看得到或看不到（只在改變時送）。iframe 裡的 Hero 遊戲收到「看不到」時自動暫停
 * @param iframe 網頁元件的 iframe
 * @param visible 看得到嗎
 */
export function setFrameVisible(iframe: HTMLIFrameElement | null | undefined, visible: boolean): void {
  if (!iframe || lastVisible.get(iframe) === visible) return;
  lastVisible.set(iframe, visible);
  const message: HeroFrameMessage = { hero: 'visibility', visible };
  try {
    iframe.contentWindow?.postMessage(message, '*');
  } catch {
    // 還沒載入、或已經移除
  }
}

/**
 * 把 iframe 裡按的快捷鍵轉給遊戲：重新在主頁面的 window 上觸發同樣的鍵盤事件，
 * 遊戲的輸入外掛、介面的快捷鍵就收得到。
 * 同網域的 iframe：直接監聽它的按鍵；別的網域的：接受它送來的 { hero: 'key', … } 訊息（只接受自己建立的 iframe）。
 */
export class WebKeyForwarder {
  /** 哪些按鍵要轉（預設 'shortcuts'；隨時可以改） */
  mode: WebKeyForwarding = 'shortcuts';
  private readonly frames = new Set<HTMLIFrameElement>();
  private readonly onMessage = (e: MessageEvent): void => {
    const data = e.data as HeroFrameMessage | undefined;
    if (!data || typeof data !== 'object' || data.hero !== 'key') return;
    if (![...this.frames].some((f) => f.contentWindow === e.source)) return;
    if (data.type !== 'keydown' && data.type !== 'keyup') return;
    // 別的網域送來的：照同樣的規則過濾（不信任對方的判斷）
    if (this.wants(data as unknown as KeyboardEvent)) this.dispatch(data.type, data);
  };

  constructor() {
    if (typeof window !== 'undefined') window.addEventListener('message', this.onMessage);
  }

  /**
   * 開始轉送這個 iframe 的按鍵（同網域的在載入後監聽；別的網域的接受它的訊息）
   * @param iframe 網頁元件的 iframe
   */
  watch(iframe: HTMLIFrameElement): void {
    this.frames.add(iframe);
    const attach = () => {
      let win: Window | null = null;
      try {
        win = iframe.contentWindow;
        void win?.document; // 別的網域會丟出錯誤
      } catch {
        return;
      }
      if (!win) return;
      const forward = (e: KeyboardEvent) => {
        if (this.wants(e)) this.dispatch(e.type as 'keydown' | 'keyup', e);
      };
      win.addEventListener('keydown', forward);
      win.addEventListener('keyup', forward);
    };
    iframe.addEventListener('load', attach);
  }

  /**
   * 停止轉送
   * @param iframe 網頁元件的 iframe
   */
  unwatch(iframe: HTMLIFrameElement): void {
    this.frames.delete(iframe);
  }

  /** 停止所有轉送 */
  dispose(): void {
    if (typeof window !== 'undefined') window.removeEventListener('message', this.onMessage);
    this.frames.clear();
  }

  private wants(e: KeyboardEvent): boolean {
    const m = this.mode;
    if (m === 'none') return false;
    if (m === 'all') return true;
    if (m === 'shortcuts') return isShortcut(e);
    return m(e);
  }

  private dispatch(
    type: 'keydown' | 'keyup',
    e: {
      key: string;
      code: string;
      ctrlKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      metaKey?: boolean;
      repeat?: boolean;
    },
  ): void {
    window.dispatchEvent(
      new KeyboardEvent(type, {
        key: e.key,
        code: e.code,
        ctrlKey: !!e.ctrlKey,
        shiftKey: !!e.shiftKey,
        altKey: !!e.altKey,
        metaKey: !!e.metaKey,
        repeat: !!e.repeat,
        bubbles: true,
        cancelable: true,
      }),
    );
  }
}

/** 共用的轉送器（2D 與 3D 的網頁元件都用它；第一次用到時建立） */
let shared: WebKeyForwarder | null = null;

/** 網頁元件共用的按鍵轉送器：改 mode 決定哪些按鍵從 iframe 轉給遊戲（webKeys().mode = 'all'） */
export function webKeys(): WebKeyForwarder {
  shared ??= new WebKeyForwarder();
  return shared;
}
