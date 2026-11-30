/**
 * 外殼：桌面圖示、開始選單、工作列、時鐘。依應用程式清單（apps.ts）建立元件，跟著視窗管理更新。
 */
import type { UI2D, UIElement, UILabel, UITextInput } from '@engine/ui2d';
import { animate, easeIn, easeOutBack, setPose } from './anim';
import { APPS, type AppDef, appUrl, searchApps } from './apps';
import { onTheme, theme } from './theme';
import type { WindowManager } from './wm';

/** 雙擊的間隔（毫秒） */
const DOUBLE_CLICK_MS = 400;

/**
 * 一個圖示格：圖示＋名稱
 * @param ui 介面
 * @param app 應用程式
 * @param kind desktop（桌面上：名稱有陰影）或 menu（開始選單裡）
 */
function tile(ui: UI2D, app: AppDef, kind: 'desktop' | 'menu'): UIElement {
  const box = ui.createElement('UILayout', { style: kind === 'desktop' ? 'tile' : 'menuTile' });
  box.add(ui.createElement('UIImage', { style: kind === 'desktop' ? 'tileIcon' : 'menuIcon', src: appUrl(app.icon) }));
  box.add(ui.createElement('UILabel', { style: kind === 'desktop' ? 'tileName' : 'menuName' }, app.name));
  return box;
}

export class Shell {
  private menuOpen = false;
  private shownApps: AppDef[] = APPS;
  /** 工作列上的按鈕（應用程式 id → 按鈕；最小化的動畫飛到這裡） */
  readonly dockItems = new Map<string, UIElement>();
  /** 桌面圖示（元件 → 應用程式） */
  readonly desktopTiles = new Map<UIElement, AppDef>();
  /** 工作列按鈕建立時呼叫（視窗預覽用） */
  dockItemCreated: (id: string, el: UIElement) => void = () => {};
  /** 開始選單關閉時呼叫（其他彈出的面板也一起關） */
  menuClosed: () => void = () => {};

  /**
   * @param ui 介面
   * @param wm 視窗管理
   */
  constructor(
    private readonly ui: UI2D,
    private readonly wm: WindowManager,
  ) {
    this.buildDesktop();
    this.buildMenuApps(APPS);
    wm.onChange(() => this.buildTaskbar());
    onTheme(() => {
      this.buildTaskbar();
      this.markStart();
    });
    wm.dockPoint = (id) => {
      const el = this.dockItems.get(id);
      if (!el) return null;
      const r = el.absoluteRect;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    };
    this.buildTaskbar();
    ui.setHandlers({
      toggleMenu: () => this.setMenu(!this.menuOpen),
      closeMenu: () => {
        this.setMenu(false);
        this.menuClosed();
      },
      search: (e) => this.buildMenuApps(searchApps(String(e.value ?? ''))),
      launchFirst: () => {
        const first = this.shownApps[0];
        if (first) this.launch(first.id);
      },
      reboot: () => location.reload(),
    });
    this.tickClock();
    setInterval(() => this.tickClock(), 1000);
  }

  /**
   * 開啟應用程式（關掉開始選單）
   * @param id 應用程式的 id
   */
  launch(id: string): void {
    this.setMenu(false);
    this.wm.open(id);
  }

  /**
   * 打開、關閉開始選單（從工作列往上浮出、淡入；關閉時往下沉、淡出）
   * @param open 要不要打開
   */
  setMenu(open: boolean): void {
    if (this.menuOpen === open) return;
    this.menuOpen = open;
    const menu = this.ui.require('startMenu');
    this.ui.require('menuBackdrop').set('hidden', open ? 'false' : 'true');
    this.markStart();
    const search = this.ui.require<UITextInput>('search');
    if (open) {
      search.setValue('');
      if (this.shownApps !== APPS) this.buildMenuApps(APPS);
      setPose(menu, { alpha: 0, scale: 0.96, y: 18 });
      menu.set('hidden', 'false');
      void animate(menu, { alpha: 1, scale: 1, y: 0 }, 240, easeOutBack);
      search.focus();
    } else {
      search.blur();
      void animate(menu, { alpha: 0, scale: 0.97, y: 12 }, 140, easeIn).then(() => {
        if (!this.menuOpen) menu.set('hidden', 'true');
      });
    }
  }

  /** 開始按鈕：選單打開時有底色與小記號 */
  private markStart(): void {
    const t = theme();
    const open = this.menuOpen;
    this.ui.require('startDot').set('background', open ? t.dockMark.active : 'rgba(0,0,0,0)');
    this.ui.require('startButton').set('background', open ? t.colors.subtleHover : 'rgba(0,0,0,0)');
  }

  // ───────── 建立元件 ─────────

  /** 桌面圖示：雙擊開啟 */
  private buildDesktop(): void {
    const box = this.ui.require('desktopIcons');
    // 排列順序：使用者拖曳排過的話照存起來的順序
    let order: string[] = [];
    try {
      order = JSON.parse(localStorage.getItem('webos.iconOrder') ?? '[]');
    } catch {
      order = [];
    }
    const rank = (id: string) =>
      order.includes(id) ? order.indexOf(id) : order.length + APPS.findIndex((a) => a.id === id);
    for (const app of [...APPS].sort((a, b) => rank(a.id) - rank(b.id))) {
      const t = tile(this.ui, app, 'desktop');
      let last = 0;
      t.on('click', () => {
        const now = performance.now();
        if (now - last < DOUBLE_CLICK_MS) {
          last = 0;
          this.launch(app.id);
        } else last = now;
      });
      box.add(t);
      this.desktopTiles.set(t, app);
    }
  }

  /**
   * 開始選單的應用程式（搜尋時只顯示符合的）
   * @param apps 要顯示的應用程式
   */
  private buildMenuApps(apps: AppDef[]): void {
    this.shownApps = apps;
    const box = this.ui.require('menuApps');
    for (const c of [...box.children]) c.destroy();
    if (apps.length === 0) {
      box.add(
        this.ui.createElement(
          'UILabel',
          { fontSize: '14', color: 'rgba(235,240,255,0.6)', padding: '20 6' },
          '找不到符合的應用程式',
        ),
      );
    }
    for (const app of apps) {
      const t = tile(this.ui, app, 'menu');
      t.on('click', () => this.launch(app.id));
      box.add(t);
    }
    this.ui.requestLayout();
  }

  /**
   * 工作列：開著的應用程式（點一下：最上層的最小化，其他的移到最上層）。
   * 圖示下面的記號：Fluent 是小橫條（強調色的長條是最上層的視窗），Apple 是小圓點（開著的應用程式）
   */
  private buildTaskbar(): void {
    const box = this.ui.require('taskApps');
    const active = this.wm.active;
    // 已經關掉的移除
    for (const [id, el] of this.dockItems)
      if (!this.wm.windows.has(id)) {
        el.destroy();
        this.dockItems.delete(id);
      }
    // 選單列（Apple）：目前最上層的應用程式名稱
    this.ui.get<UILabel>('menuAppName')?.setText(active?.app.name ?? 'Hero WebOS');
    for (const [id, w] of this.wm.windows) {
      let item = this.dockItems.get(id);
      if (!item) {
        item = this.ui.createElement('UILayout', { style: 'dock' });
        item.add(this.ui.createElement('UIImage', { style: 'dockIcon', src: appUrl(w.app.icon) }));
        item.add(this.ui.createElement('UILayout', { style: 'dockPill' }));
        item.on('click', () => this.wm.toggle(id));
        box.add(item);
        this.dockItems.set(id, item);
        this.dockItemCreated(id, item);
      }
      const minimized = !w.win.visible;
      item.set('tooltip', minimized ? `${w.app.name}（已最小化）` : w.app.name);
      // Fluent：最上層的視窗有底色、下面是強調色的長條，其他開著的是灰色的短條；Apple：開著的下面有小圓點
      const on = active === w;
      const mark = theme().dockMark;
      item.set(
        'background',
        on && (theme().design === 'fluent' || theme().design === 'carbon')
          ? theme().colors.subtleHover
          : 'rgba(0,0,0,0)',
      );
      item.children[1].set('width', on ? mark.activeWidth : mark.width);
      item.children[1].set('background', on ? mark.active : mark.open);
    }
  }

  /** 時鐘：時:分 與 月/日（星期） */
  private tickClock(): void {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const week = '日一二三四五六'[now.getDay()];
    const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const date = `${now.getMonth() + 1}/${now.getDate()}（${week}）`;
    const clock = this.ui.get<UILabel>('clock');
    const day = this.ui.get<UILabel>('date');
    if (clock && clock.text !== time) clock.setText(time);
    if (day && day.text !== date) day.setText(date);
    // 選單列（Apple）：11月25日 週三 09:30
    const bar = this.ui.get<UILabel>('menuClock');
    const full = `${now.getMonth() + 1}月${now.getDate()}日 週${week}  ${time}`;
    if (bar && bar.text !== full) bar.setText(full);
  }
}
