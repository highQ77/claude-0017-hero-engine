/**
 * 桌面的其他功能：
 * - 通知中心：記下顯示過的通知（ui.toast），點時鐘打開列表，可以全部清除
 * - 桌面的右鍵選單：開啟設定、換桌布配色、重新排列圖示、關於本機
 * - 框選：在桌面空白處拖曳，框住的圖示被選取
 * - 拖曳圖示調整順序（記住順序）
 * - 工作列的視窗預覽：滑鼠停在工作列的按鈕上，顯示那個視窗的縮圖
 */
import type { UI2D, UIElement, UILabel, UIPlugin } from '@engine/ui2d';
import { appUrl } from './apps';
import type { Shell } from './shell';
import { theme } from './theme';
import type { WindowManager } from './wm';

/** 一則通知 */
interface Note {
  text: string;
  time: Date;
}

/** 右鍵選單的一項 */
interface MenuItem {
  label: string;
  run: () => void;
}

export class DesktopExtras {
  /** 顯示過的通知（新的在前，最多 50 則） */
  private readonly notes: Note[] = [];
  /** 目前打開的彈出面板（通知中心、右鍵選單、視窗預覽） */
  private popup: UIElement | null = null;
  private preview: UIElement | null = null;
  private previewTimer = 0;
  /** 被選取的桌面圖示 */
  private readonly selected = new Set<UIElement>();

  /**
   * @param ui 介面
   * @param wm 視窗管理
   * @param shell 外殼
   * @param plugin 介面外掛（視窗縮圖）
   * @param actions 右鍵選單的動作
   */
  constructor(
    private readonly ui: UI2D,
    private readonly wm: WindowManager,
    private readonly shell: Shell,
    private readonly plugin: UIPlugin,
    private readonly actions: { nextPalette: () => void },
  ) {
    this.recordToasts();
    ui.setHandlers({ toggleNotifications: () => this.toggleNotifications() });
    shell.menuClosed = () => this.closePopup();
    shell.dockItemCreated = (id, el) => this.watchDockItem(id, el);
    for (const [id, el] of shell.dockItems) this.watchDockItem(id, el);
    this.watchPointer();
  }

  // ───────── 共用 ─────────

  /** 滑鼠事件的位置換成介面座標 */
  private toUi(e: { clientX: number; clientY: number }): { x: number; y: number } | null {
    const canvas = document.querySelector('canvas');
    if (!canvas) return null;
    const r = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) * this.ui.size.width) / Math.max(1, r.width),
      y: ((e.clientY - r.top) * this.ui.size.height) / Math.max(1, r.height),
    };
  }

  /** 彈出面板的外觀（目前的主題：和開始選單一樣的材質） */
  private panel(attrs: Record<string, string>): UIElement {
    const el = this.ui.createElement('UILayout', { style: 'startMenu', layer: 'true', position: 'absolute', ...attrs });
    this.ui.root?.add(el);
    this.ui.requestLayout();
    return el;
  }

  /** 面板裡的一列可以點的項目 */
  private item(text: string, run: () => void, extra: Record<string, string> = {}): UIElement {
    const t = theme();
    const row = this.ui.createElement('UILayout', {
      dir: 'h',
      align: 'center',
      padding: '7 12',
      radius: t.radius.control,
      hoverBackground: t.colors.subtleHover,
      pressedBackground: t.colors.subtlePressed,
      ...extra,
    });
    row.add(this.ui.createElement('UILabel', { style: 'body', flex: '1' }, text));
    row.on('click', () => {
      this.closePopup();
      run();
    });
    return row;
  }

  /** 關掉打開的面板 */
  closePopup(): void {
    this.popup?.destroy();
    this.popup = null;
    this.ui.requestLayout();
  }

  // ───────── 通知中心 ─────────

  /** 記下每一則 ui.toast 的通知 */
  private recordToasts(): void {
    const ui = this.ui as UI2D & { toast: UI2D['toast'] };
    const show = ui.toast.bind(ui);
    ui.toast = (text, options) => {
      this.notes.unshift({ text, time: new Date() });
      this.notes.length = Math.min(this.notes.length, 50);
      show(text, options);
    };
  }

  /** 打開、關閉通知中心（點時鐘） */
  toggleNotifications(): void {
    if (this.popup?.id === 'notifications') {
      this.closePopup();
      return;
    }
    this.closePopup();
    const t = theme();
    // 位置：上方有選單列的（Apple、Carbon）在右上，其他在右下（工作列上面）
    const top = t.design === 'apple' || t.design === 'carbon';
    const p = this.panel({
      id: 'notifications',
      width: '340',
      padding: '14',
      gap: '8',
      right: '8',
      ...(top ? { top: t.design === 'carbon' ? '56' : '34' } : { bottom: t.design === 'material' ? '64' : '56' }),
    });
    const head = this.ui.createElement('UILayout', { dir: 'h', align: 'center' });
    head.add(this.ui.createElement('UILabel', { style: 'menuTitle' }, '通知'));
    if (this.notes.length) {
      const clear = this.ui.createElement('UILabel', { style: 'menuHint', cursor: 'pointer' }, '全部清除');
      clear.on('click', () => {
        this.notes.length = 0;
        this.closePopup();
        this.toggleNotifications();
      });
      head.add(clear);
    }
    p.add(head);
    if (!this.notes.length) p.add(this.ui.createElement('UILabel', { style: 'caption', padding: '12 0' }, '沒有通知'));
    const pad = (n: number) => String(n).padStart(2, '0');
    for (const n of this.notes.slice(0, 8)) {
      const card = this.ui.createElement('UILayout', {
        gap: '2',
        padding: '8 10',
        radius: t.radius.card,
        background: t.colors.card,
        border: `1 ${t.colors.cardStroke}`,
      });
      card.add(this.ui.createElement('UILabel', { style: 'body' }, n.text));
      card.add(
        this.ui.createElement('UILabel', { style: 'caption' }, `${pad(n.time.getHours())}:${pad(n.time.getMinutes())}`),
      );
      p.add(card);
    }
    this.popup = p;
  }

  // ───────── 右鍵選單 ─────────

  /**
   * 在桌面空白處按右鍵：打開選單
   * @param x 介面座標
   * @param y 介面座標
   */
  private contextMenu(x: number, y: number): void {
    this.closePopup();
    const items: MenuItem[] = [
      { label: '開啟設定', run: () => this.wm.open('settings') },
      { label: '換桌布配色', run: () => this.actions.nextPalette() },
      { label: '重新排列圖示', run: () => this.resetIconOrder() },
      { label: '關於本機', run: () => this.wm.open('about') },
    ];
    const w = 200;
    const h = items.length * 34 + 12;
    const p = this.panel({
      id: 'contextMenu',
      width: String(w),
      padding: '6',
      gap: '0',
      left: String(Math.round(Math.min(x, this.ui.size.width - w - 4))),
      top: String(Math.round(Math.min(y, this.ui.size.height - h - 4))),
    });
    for (const it of items) p.add(this.item(it.label, it.run));
    this.popup = p;
  }

  // ───────── 框選、拖曳圖示 ─────────

  /** 被選取的圖示：底色用強調色（半透明） */
  private select(tiles: Iterable<UIElement>): void {
    const next = new Set(tiles);
    for (const el of new Set([...this.selected, ...next])) {
      const on = next.has(el);
      el.set('background', on ? `${theme().colors.accentBg}55` : 'rgba(0,0,0,0)');
    }
    this.selected.clear();
    for (const el of next) this.selected.add(el);
  }

  /** 按下、拖曳、放開：右鍵選單、框選、拖曳圖示 */
  private watchPointer(): void {
    const canvas = () => document.querySelector('canvas');
    window.addEventListener(
      'contextmenu',
      (e) => {
        if (e.target !== canvas()) return;
        const p = this.toUi(e);
        if (!p || this.ui.hitTest(p.x, p.y)) return; // 只有桌面空白處
        e.preventDefault();
        this.contextMenu(p.x, p.y);
      },
      true,
    );
    let box: { x: number; y: number } | null = null;
    let drag: { tile: UIElement; x: number; y: number; moved: boolean } | null = null;
    const boxKey = {};
    window.addEventListener(
      'pointerdown',
      (e) => {
        if (e.button !== 0 || e.target !== canvas()) return;
        const p = this.toUi(e);
        if (!p) return;
        const hit = this.ui.hitTest(p.x, p.y);
        // 點在面板外：關掉面板（讓這次的點擊照常處理）
        if (this.popup) {
          const r = this.popup.absoluteRect;
          if (p.x < r.x || p.y < r.y || p.x > r.x + r.width || p.y > r.y + r.height)
            setTimeout(() => this.closePopup());
        }
        const tile = this.tileOf(hit);
        if (tile) {
          drag = { tile, x: p.x, y: p.y, moved: false };
          if (!this.selected.has(tile)) this.select([tile]);
          return;
        }
        if (hit) return;
        // 桌面空白處：開始框選
        this.select([]);
        box = p;
      },
      true,
    );
    window.addEventListener(
      'pointermove',
      (e) => {
        const p = this.toUi(e);
        if (!p) return;
        if (drag) {
          if (!drag.moved && Math.hypot(p.x - drag.x, p.y - drag.y) < 6) return;
          drag.moved = true;
          const before = drag.tile.absoluteRect;
          drag.tile.offsetX = p.x - drag.x;
          drag.tile.offsetY = p.y - drag.y;
          drag.tile.alpha = 0.75;
          this.ui.moved(drag.tile, before);
          return;
        }
        if (!box) return;
        const r = {
          x: Math.min(box.x, p.x),
          y: Math.min(box.y, p.y),
          width: Math.abs(p.x - box.x),
          height: Math.abs(p.y - box.y),
        };
        const accent = theme().colors.accent;
        this.ui.setOverlay(boxKey, (g) => {
          g.save();
          g.fillStyle = `${accent}33`;
          g.strokeStyle = accent;
          g.lineWidth = 1;
          g.fillRect(r.x, r.y, r.width, r.height);
          g.strokeRect(r.x + 0.5, r.y + 0.5, r.width, r.height);
          g.restore();
        });
        this.ui.damageArea({ x: r.x - 40, y: r.y - 40, width: r.width + 80, height: r.height + 80 });
        this.select(
          [...this.shell.desktopTiles.keys()].filter((t) => {
            const a = t.absoluteRect;
            return a.x < r.x + r.width && a.x + a.width > r.x && a.y < r.y + r.height && a.y + a.height > r.y;
          }),
        );
      },
      true,
    );
    window.addEventListener(
      'pointerup',
      (e) => {
        if (box) {
          box = null;
          this.ui.setOverlay(boxKey, null);
          this.ui.invalidate();
        }
        if (drag) {
          const d = drag;
          drag = null;
          if (d.moved) {
            const p = this.toUi(e);
            this.dropTile(d.tile, p?.y ?? d.y);
          }
        }
      },
      true,
    );
  }

  /** 元件所在的桌面圖示（沒有時 null） */
  private tileOf(el: UIElement | null): UIElement | null {
    for (let e = el; e; e = e.parent) if (this.shell.desktopTiles.has(e)) return e;
    return null;
  }

  /** 放開拖曳的圖示：依放開的位置插到別的圖示之間，記住順序 */
  private dropTile(tile: UIElement, y: number): void {
    const box = this.ui.require('desktopIcons');
    const before = tile.absoluteRect;
    tile.offsetX = 0;
    tile.offsetY = 0;
    tile.alpha = 1;
    this.ui.moved(tile, before);
    const others = box.children.filter((c) => c !== tile);
    let index = others.findIndex((c) => {
      const r = c.absoluteRect;
      return y < r.y + r.height / 2;
    });
    if (index < 0) index = others.length;
    box.add(tile, index);
    this.ui.requestLayout();
    this.saveIconOrder();
  }

  private saveIconOrder(): void {
    const box = this.ui.require('desktopIcons');
    const ids = box.children.map((c) => this.shell.desktopTiles.get(c)?.id).filter(Boolean);
    try {
      localStorage.setItem('webos.iconOrder', JSON.stringify(ids));
    } catch {
      // 不能存就算了
    }
  }

  /** 圖示回到原本的順序 */
  private resetIconOrder(): void {
    const box = this.ui.require('desktopIcons');
    const tiles = [...this.shell.desktopTiles.keys()];
    for (const t of tiles) box.add(t);
    this.ui.requestLayout();
    try {
      localStorage.removeItem('webos.iconOrder');
    } catch {
      // 不能存就算了
    }
  }

  // ───────── 工作列的視窗預覽 ─────────

  /** 滑鼠停在工作列的按鈕上 0.5 秒：顯示那個視窗的縮圖 */
  private watchDockItem(id: string, el: UIElement): void {
    el.on('hoverchange', (e) => {
      clearTimeout(this.previewTimer);
      if (e.value) this.previewTimer = window.setTimeout(() => this.showPreview(id, el), 500);
      else this.previewTimer = window.setTimeout(() => this.hidePreview(), 120);
    });
  }

  private hidePreview(): void {
    this.preview?.destroy();
    this.preview = null;
    this.ui.requestLayout();
  }

  private showPreview(id: string, item: UIElement): void {
    this.hidePreview();
    const w = this.wm.windows.get(id);
    if (!w?.win.visible) return;
    const shot = this.plugin.snapshot(w.win, 220);
    const t = theme();
    const r = item.absoluteRect;
    const width = 240;
    // 位置：Carbon 的工作列在左側（預覽放在右邊），其他在下方（預覽放在上面）
    const side = t.design === 'carbon';
    const p = this.ui.createElement('UILayout', {
      style: 'startMenu',
      layer: 'true',
      position: 'absolute',
      width: String(width),
      padding: '10',
      gap: '8',
      pointerEvents: 'none',
      left: String(Math.round(side ? r.x + r.width + 8 : Math.max(4, r.x + r.width / 2 - width / 2))),
      ...(side ? { top: String(Math.round(r.y)) } : { bottom: String(Math.round(this.ui.size.height - r.y + 8)) }),
    });
    p.add(this.ui.createElement<UILabel>('UILabel', { style: 'body' }, w.app.name));
    if (shot) {
      // 縮圖最高 150：太高的視窗等比例縮小
      let tw = 220;
      let th = Math.round((shot.height / shot.width) * tw);
      if (th > 150) {
        tw = Math.round((tw * 150) / th);
        th = 150;
      }
      const frame = this.ui.createElement('UILayout', {
        width: '220',
        height: String(th),
        align: 'center',
        justify: 'center',
      });
      frame.add(
        this.ui.createElement('UIImage', {
          src: shot.toDataURL(),
          width: String(tw),
          height: String(th),
          radius: '6',
          background: t.appBackground,
          border: `1 ${t.colors.separator}`,
        }),
      );
      // 網頁應用程式的內容不在畫布上（縮圖裡是空的）：中間放應用程式的圖示
      let web = false;
      w.win.walk((e) => {
        if (e.type === 'UIWeb') web = true;
      });
      if (web)
        frame.add(
          this.ui.createElement('UIImage', {
            src: appUrl(w.app.icon),
            width: '44',
            height: '44',
            position: 'absolute',
            left: String(110 - 22),
            top: String(Math.round(th / 2 - 14)),
          }),
        );
      p.add(frame);
    }
    this.ui.root?.add(p);
    this.ui.requestLayout();
    this.preview = p;
  }
}
