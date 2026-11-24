/**
 * 視窗管理：開啟、關閉、最小化、移到最上層；記住每個應用程式的視窗位置與大小，
 * 以及開著哪些視窗（重新整理後恢復）。視窗都放在介面的 #windows 容器裡，後開的在上面。
 */
import type { UI2D, UIElement, UIWeb, UIWindow } from '@engine/ui2d';
import { type AppDef, appById, appUrl } from './apps';

/** 毛玻璃的視窗外觀 */
export const GLASS_WINDOW = {
  background: 'rgba(26,30,44,0.46)',
  backdropBlur: '28',
  border: '1 rgba(255,255,255,0.16)',
  radius: '16',
  shadow: '0 24 60 rgba(0,0,0,0.5)',
  headerBackground: 'rgba(255,255,255,0.05)',
  titleColor: '#f2f4fb',
};

/** 存在瀏覽器裡的名稱 */
const RECTS_KEY = 'webos.windows';
const SESSION_KEY = 'webos.session';

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 一個開著的視窗 */
export interface OpenWindow {
  /** 應用程式 */
  app: AppDef;
  /** 視窗元件 */
  win: UIWindow;
}

function load<T>(key: string, fallback: T): T {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? 'null') as T) ?? fallback;
  } catch {
    return fallback;
  }
}

function save(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 無痕模式等：不能存就算了
  }
}

export class WindowManager {
  /** 開著的視窗（id → 視窗） */
  readonly windows = new Map<string, OpenWindow>();
  private readonly rects: Record<string, Rect> = load(RECTS_KEY, {});
  private readonly listeners = new Set<() => void>();
  private cascade = 0;

  /**
   * @param ui 介面（視窗放在 #windows 裡）
   */
  constructor(private readonly ui: UI2D) {}

  private get container(): UIElement {
    return this.ui.require('windows');
  }

  /**
   * 狀態改變（開、關、最小化、換焦點）時呼叫（工作列用）
   * @param fn 處理函式
   */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** 最上面、看得到的視窗（沒有時是 null） */
  get active(): OpenWindow | null {
    const kids = this.container.children;
    for (let i = kids.length - 1; i >= 0; i--) {
      const w = [...this.windows.values()].find((o) => o.win === kids[i]);
      if (w?.win.visible) return w;
    }
    return null;
  }

  /**
   * 開啟應用程式：已經開著就還原並移到最上層
   * @param id 應用程式的 id
   */
  open(id: string): OpenWindow | null {
    const app = appById(id);
    if (!app) return null;
    const existing = this.windows.get(id);
    if (existing) {
      this.focus(id);
      return existing;
    }
    const vp = this.ui.size;
    const saved = this.rects[id];
    const width = Math.min(saved?.width ?? app.width, vp.width - 20);
    const height = Math.min(saved?.height ?? app.height, vp.height - 100);
    // 第一次開：從畫面中間偏左上開始，每開一個往右下錯開一點
    const offset = (this.cascade++ % 6) * 28;
    const x = saved?.x ?? Math.max(10, (vp.width - width) / 2 - 120 + offset);
    const y = saved?.y ?? Math.max(10, (vp.height - height) / 2 - 60 + offset);
    const win = this.ui.createElement<UIWindow>('UIWindow', {
      ...GLASS_WINDOW,
      title: `${app.icon}  ${app.name}`,
      position: 'absolute',
      left: String(Math.round(Math.min(x, vp.width - 120))),
      top: String(Math.round(Math.min(y, vp.height - 120))),
      width: String(width),
      height: String(height),
      minWidth: '260',
      minHeight: '180',
      resizable: app.resizable === false ? 'false' : 'true',
      minimizable: 'true',
      maximizable: app.resizable === false ? 'false' : 'true',
    });
    win.body.set('padding', '0 6 6').set('gap', '0');
    if (app.url) {
      const web = this.ui.createElement<UIWeb>('UIWeb', {
        src: appUrl(app.url),
        width: '100%',
        flex: '1',
        radius: '10',
        background: app.background ?? '#ffffff',
      });
      win.body.add(web);
    } else if (app.native) {
      win.body.set('padding', '6 18 18').set('gap', '12');
      app.native(win.body, this.ui);
    }
    const entry: OpenWindow = { app, win };
    this.windows.set(id, entry);
    win.on('close', () => this.close(id));
    win.on('minimize', () => this.changed());
    win.on('restore', () => this.changed());
    win.on('front', () => this.changed());
    win.on('move', () => this.remember(entry));
    win.on('resize', () => this.remember(entry));
    this.container.add(win);
    this.ui.requestLayout();
    this.changed();
    return entry;
  }

  /**
   * 關閉應用程式的視窗
   * @param id 應用程式的 id
   */
  close(id: string): void {
    const w = this.windows.get(id);
    if (!w) return;
    this.remember(w);
    this.windows.delete(id);
    w.win.destroy();
    this.ui.requestLayout();
    this.changed();
  }

  /**
   * 還原（如果最小化了）並移到最上層
   * @param id 應用程式的 id
   */
  focus(id: string): void {
    const w = this.windows.get(id);
    if (!w) return;
    if (!w.win.visible) w.win.open();
    w.win.bringToFront();
    this.changed();
  }

  /**
   * 工作列的按鈕：最上層的視窗 → 最小化；其他 → 還原並移到最上層
   * @param id 應用程式的 id
   */
  toggle(id: string): void {
    const w = this.windows.get(id);
    if (!w) {
      this.open(id);
      return;
    }
    if (this.active === w) w.win.minimize();
    else this.focus(id);
  }

  /** 恢復上次開著的視窗（依上次的上下順序） */
  restoreSession(): void {
    for (const id of load<string[]>(SESSION_KEY, [])) this.open(id);
  }

  // ───────── 內部 ─────────

  /** 記住視窗的位置與大小（下次開在同一個地方） */
  private remember(w: OpenWindow): void {
    if (w.win.isDestroyed || w.win.maximized) return;
    const r = w.win.absoluteRect;
    this.rects[w.app.id] = {
      x: Math.round(r.x),
      y: Math.round(r.y),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
    save(RECTS_KEY, this.rects);
  }

  private changed(): void {
    // 開著的視窗（依上下順序，下面的在前）：重新整理後恢復
    const order = this.container.children
      .map((c) => [...this.windows.values()].find((o) => o.win === c)?.app.id)
      .filter((id): id is string => !!id);
    save(SESSION_KEY, order);
    for (const fn of [...this.listeners]) fn();
  }
}
