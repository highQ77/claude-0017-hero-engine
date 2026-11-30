/**
 * 視窗管理：開啟、關閉、最小化、移到最上層；記住每個應用程式的視窗位置與大小，
 * 以及開著哪些視窗（重新整理後恢復）。視窗都放在介面的 #windows 容器裡，後開的在上面。
 */
import type { UI2D, UIElement, UIWeb, UIWindow } from '@engine/ui2d';
import { animate, easeIn, easeOut, easeOutBack, setPose } from './anim';
import { type AppDef, appById, appUrl } from './apps';
import { type Theme, onTheme, theme } from './theme';

/** 視窗的屬性（依目前的主題；null 的不設定） */
function windowAttrs(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(theme().window).filter((e): e is [string, string] => e[1] !== null),
  ) as Record<string, string>;
}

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
   * 工作列上這個應用程式按鈕的中心（介面座標；最小化時視窗縮到這裡）。外殼（shell.ts）設定
   */
  dockPoint: (id: string) => { x: number; y: number } | null = () => null;

  /**
   * @param ui 介面（視窗放在 #windows 裡）
   */
  constructor(private readonly ui: UI2D) {
    onTheme((t) => this.restyle(t));
    // 畫面大小改變（視窗縮放、全螢幕）：放大中的視窗跟著重新佔滿，其他的移回畫面內
    let timer = 0;
    window.addEventListener('resize', () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => this.fitToScreen(), 150);
    });
  }

  /** 視窗都留在畫面內：放大、貼齊的重新套用，其他的縮到放得下、標題列在畫面內 */
  fitToScreen(): void {
    this.ui.layout();
    const area = this.container.absoluteRect;
    for (const { win } of this.windows.values()) {
      if (!win.visible) continue;
      if (win.maximized) {
        win.restore();
        this.ui.layout();
        win.maximize();
        continue;
      }
      const r = win.absoluteRect;
      if (r.width > area.width) win.set('width', Math.max(260, Math.floor(area.width)));
      if (r.height > area.height) win.set('height', Math.max(180, Math.floor(area.height)));
      const w = Math.min(r.width, area.width);
      const x = Math.min(Math.max(r.x, area.x), area.x + area.width - w);
      const y = Math.min(Math.max(r.y, area.y), area.y + area.height - 40);
      if (x !== r.x || y !== r.y) {
        win.offsetX += x - r.x;
        win.offsetY += y - r.y;
        this.ui.moved(win, r);
      }
    }
  }

  /**
   * 換主題：所有視窗換外觀（屬性、網頁的圓角），引擎介面畫的應用程式重新建立內容
   * @param t 新的主題
   */
  private restyle(t: Theme): void {
    for (const w of this.windows.values()) {
      for (const [k, v] of Object.entries(t.window)) w.win.set(k, v);
      this.styleBody(w);
      if (w.app.native) {
        for (const c of [...w.win.body.children]) c.destroy();
        w.app.native(w.win.body, this.ui);
      }
    }
    this.ui.requestLayout(true);
  }

  /** 內容區的間距與網頁的圓角（依主題） */
  private styleBody(w: OpenWindow): void {
    const t = theme();
    if (w.app.url) {
      w.win.body.set('padding', t.bodyPadding.web).set('gap', '0');
      for (const c of w.win.body.children) c.set('radius', t.webRadius).set('background', t.appBackground);
    } else w.win.body.set('padding', t.bodyPadding.native);
  }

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
    // 不能改大小的視窗用程式自己的大小（記住的可能是舊版的大小）
    const fixed = app.resizable === false;
    const width = Math.min((fixed ? undefined : saved?.width) ?? app.width, vp.width - 20);
    const height = Math.min((fixed ? undefined : saved?.height) ?? app.height, vp.height - 100);
    // 第一次開：從畫面中間偏左上開始，每開一個往右下錯開一點
    const offset = (this.cascade++ % 6) * 28;
    const x = saved?.x ?? Math.max(10, (vp.width - width) / 2 - 120 + offset);
    const y = saved?.y ?? Math.max(10, (vp.height - height) / 2 - 60 + offset);
    const win = this.ui.createElement<UIWindow>('UIWindow', {
      ...windowAttrs(),
      title: app.name,
      icon: appUrl(app.icon),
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
    if (app.url) {
      const web = this.ui.createElement<UIWeb>('UIWeb', {
        src: appUrl(app.url),
        width: '100%',
        flex: '1',
        radius: theme().webRadius,
        background: theme().appBackground,
      });
      win.body.add(web);
    } else if (app.native) {
      app.native(win.body, this.ui);
    }
    const entry: OpenWindow = { app, win };
    this.styleBody(entry);
    this.windows.set(id, entry);
    win.on('close', () => this.close(id));
    win.on('minimize', () => this.changed());
    win.on('restore', () => this.changed());
    win.on('front', () => this.changed());
    win.on('move', () => this.remember(entry));
    win.on('resize', () => this.remember(entry));
    win.hideAnimation = (kind, done) => {
      if (kind === 'close') void animate(win, { alpha: 0, scale: 0.94 }, 150, easeIn).then(done);
      else void this.animateToDock(entry).then(done);
    };
    // 開啟的動畫：從小一點、透明開始
    setPose(win, { alpha: 0, scale: 0.92 });
    this.container.add(win);
    this.ui.requestLayout();
    // 開啟的動畫中先用低解析度畫（第一次整張畫、上傳比較快），動畫結束再畫清晰的
    win.liveResize = true;
    void animate(win, { alpha: 1, scale: 1 }, 260, easeOutBack).then(() => {
      win.liveResize = false;
      this.ui.invalidate(win);
    });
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
    if (!w.win.visible) {
      w.win.open();
      void this.animateFromDock(w);
    }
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

  /**
   * 切換到下一個（或上一個）視窗：依上下順序輪流移到最上層（最小化的會還原）
   * @param dir 1 下一個（最上層下面那個）、-1 上一個
   */
  cycle(dir: 1 | -1 = 1): void {
    const order = this.container.children
      .map((c) => [...this.windows.values()].find((o) => o.win === c))
      .filter((o): o is OpenWindow => !!o);
    if (order.length < 2) return;
    // 往下一個：最下面的移到最上層；往上一個：最上層的移到最下面
    if (dir === 1) this.focus(order[0].app.id);
    else {
      const top = order[order.length - 1];
      this.container.add(top.win, 0);
      this.ui.requestLayout();
      this.focus(order[order.length - 2].app.id);
    }
  }

  /** 恢復上次開著的視窗（依上次的上下順序） */
  restoreSession(): void {
    for (const id of load<string[]>(SESSION_KEY, [])) this.open(id);
  }

  // ───────── 內部 ─────────

  /** 視窗中心移到工作列按鈕要多少位移 */
  private dockOffset(w: OpenWindow): { x: number; y: number } {
    const r = w.win.absoluteRect;
    const p = this.dockPoint(w.app.id) ?? { x: this.ui.size.width / 2, y: this.ui.size.height - 40 };
    return { x: p.x - (r.x + r.width / 2), y: p.y - (r.y + r.height / 2) };
  }

  /** 最小化的動畫：縮小、飛到工作列的按鈕、淡出；結束後位移還原（視窗隱藏時留在原本的位置） */
  private async animateToDock(w: OpenWindow): Promise<void> {
    const win = w.win;
    const base = { x: win.offsetX, y: win.offsetY };
    const d = this.dockOffset(w);
    await animate(win, { alpha: 0, scale: 0.12, x: base.x + d.x, y: base.y + d.y }, 280, easeIn);
    setPose(win, { x: base.x, y: base.y, scale: 1 });
  }

  /** 還原的動畫：從工作列的按鈕放大回原本的位置 */
  private async animateFromDock(w: OpenWindow): Promise<void> {
    const win = w.win;
    this.ui.layout(); // 剛顯示：先排版，才知道視窗的位置與大小
    const base = { x: win.offsetX, y: win.offsetY };
    const d = this.dockOffset(w);
    setPose(win, { alpha: 0, scale: 0.12, x: base.x + d.x, y: base.y + d.y });
    await animate(win, { alpha: 1, scale: 1, x: base.x, y: base.y }, 300, easeOut);
  }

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
    // 不是最上層的視窗：標記 inactive（mac 的圓點變灰）
    const active = this.active;
    for (const w of this.windows.values()) {
      const v = w === active ? null : 'true';
      if ((w.win.raw.inactive ?? null) !== v) w.win.set('inactive', v);
    }
    // 開著的視窗（依上下順序，下面的在前）：重新整理後恢復
    const order = this.container.children
      .map((c) => [...this.windows.values()].find((o) => o.win === c)?.app.id)
      .filter((id): id is string => !!id);
    save(SESSION_KEY, order);
    for (const fn of [...this.listeners]) fn();
  }
}
