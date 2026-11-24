/**
 * 外殼：桌面圖示、開始選單、工作列、時鐘。依應用程式清單（apps.ts）建立元件，跟著視窗管理更新。
 */
import type { UI2D, UIElement, UILabel, UITextInput } from '@engine/ui2d';
import { APPS, type AppDef, searchApps } from './apps';
import type { WindowManager } from './wm';

/** 雙擊的間隔（毫秒） */
const DOUBLE_CLICK_MS = 400;

/**
 * 一個圖示格：大圖示＋名稱
 * @param ui 介面
 * @param app 應用程式
 * @param dark 名稱用淺色字加陰影（桌面上）
 */
function tile(ui: UI2D, app: AppDef): UIElement {
  const box = ui.createElement('UILayout', { style: 'tile' });
  box.add(ui.createElement('UILabel', { style: 'tileIcon' }, app.icon));
  box.add(ui.createElement('UILabel', { style: 'tileName' }, app.name));
  return box;
}

export class Shell {
  private menuOpen = false;
  private shownApps: AppDef[] = APPS;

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
    this.buildTaskbar();
    ui.setHandlers({
      toggleMenu: () => this.setMenu(!this.menuOpen),
      closeMenu: () => this.setMenu(false),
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
   * 打開、關閉開始選單
   * @param open 要不要打開
   */
  setMenu(open: boolean): void {
    if (this.menuOpen === open) return;
    this.menuOpen = open;
    this.ui.require('startMenu').set('hidden', open ? 'false' : 'true');
    this.ui.require('menuBackdrop').set('hidden', open ? 'false' : 'true');
    const search = this.ui.require<UITextInput>('search');
    if (open) {
      search.setValue('');
      this.buildMenuApps(APPS);
      search.focus();
    } else search.blur();
  }

  // ───────── 建立元件 ─────────

  /** 桌面圖示：雙擊開啟 */
  private buildDesktop(): void {
    const box = this.ui.require('desktopIcons');
    for (const app of APPS) {
      const t = tile(this.ui, app);
      let last = 0;
      t.on('click', () => {
        const now = performance.now();
        if (now - last < DOUBLE_CLICK_MS) {
          last = 0;
          this.launch(app.id);
        } else last = now;
      });
      box.add(t);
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
      const t = tile(this.ui, app);
      t.on('click', () => this.launch(app.id));
      box.add(t);
    }
    this.ui.requestLayout();
  }

  /** 工作列：開著的應用程式（點一下：最上層的最小化，其他的移到最上層）；最上層的有亮色底 */
  private buildTaskbar(): void {
    const box = this.ui.require('taskApps');
    for (const c of [...box.children]) c.destroy();
    const active = this.wm.active;
    for (const [id, w] of this.wm.windows) {
      const on = active === w;
      const minimized = !w.win.visible;
      const b = this.ui.createElement('UIButton', {
        style: 'dock',
        text: w.app.icon,
        tooltip: minimized ? `${w.app.name}（已最小化）` : w.app.name,
        background: on ? 'rgba(130,170,255,0.35)' : 'rgba(255,255,255,0.06)',
        border: on ? '1 rgba(170,200,255,0.7)' : '0',
        opacity: minimized ? '0.6' : '1',
      });
      b.on('click', () => this.wm.toggle(id));
      box.add(b);
    }
    this.ui.requestLayout();
  }

  /** 時鐘：時:分 與 月/日（星期） */
  private tickClock(): void {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const week = '日一二三四五六'[now.getDay()];
    this.ui.get<UILabel>('clock')?.setText(`${pad(now.getHours())}:${pad(now.getMinutes())}`);
    this.ui.get<UILabel>('date')?.setText(`${now.getMonth() + 1}/${now.getDate()}（${week}）`);
  }
}
