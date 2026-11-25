/**
 * Hero WebOS：用 Hero Engine 做的網頁桌面（規格見 tips/webos.txt）。
 *
 * - 主題：設計系統（Apple 或 Fluent 2）×（淺色、深色、跟著系統），在設定裡切換，src/theme.ts
 * - 桌布：著色器畫的流動漸層，src/wallpaper.ts
 * - 外殼：選單列、桌面圖示、工作列（Dock）、開始選單、時鐘、通知，src/shell.ts、public/ui/desktop.xml
 * - 視窗：半透明材質的外框（UIWindow + backdropBlur），內容是網頁應用程式（UIWeb）或引擎介面，src/wm.ts
 *   視窗、開始選單是分層繪製（layer="true"）：移動與開關的動畫只移動貼圖，不用重畫（src/anim.ts）
 * - 應用程式：記事本、計算機、小畫家、影片、瀏覽器（public/apps/），設定、關於本機（這個檔案）
 */
import { ENGINE_VERSION } from '@engine/core';
import { create, load, previewScene } from '@engine/scene';
import type { UI2D, UIElement, UILabel, UISlider, UITextInput } from '@engine/ui2d';
import { APPS, appById, appUrl } from './apps';
import { engine, render, scenes, ui, world } from './engine';
import { Shell } from './shell';
import { DESIGN_NAMES, type Design, type ModeSetting, buildTheme, resolveMode, setTheme, theme } from './theme';
import { PALETTES, type PaletteName, createWallpaper, currentPalette, setPalette, setWallpaperMode } from './wallpaper';
import { WindowManager } from './wm';

const SETTINGS_KEY = 'webos.settings';
interface Settings {
  palette: PaletteName;
  blur: number;
  user: string;
  /** 設計系統（預設 Apple） */
  design: Design;
  /** 淺色、深色、跟著系統（預設跟著系統） */
  mode: ModeSetting;
}
const settings: Settings = { palette: '極光', blur: 28, user: '訪客', design: 'apple', mode: 'auto' };
try {
  Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}'));
} catch {
  // 存的設定壞了：用預設值
}
/** 存起來（同網域的網頁應用程式會收到 storage 事件，跟著換主題） */
const saveSettings = () => {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // 不能存就算了
  }
};

/** 所有毛玻璃元件的模糊程度（設定裡調整） */
function applyBlur(value: number): void {
  ui.root?.walk((el) => {
    if (el.attrs.backdropBlur !== undefined) el.set('backdropBlur', String(value));
  });
}

/**
 * 套用主題：介面樣式（ui.setStyle）、字型、桌布的明暗，再通知視窗與外殼（onTheme）
 */
function applyTheme(): void {
  const t = buildTheme(settings.design, resolveMode(settings.mode));
  for (const [name, attrs] of Object.entries(t.styles)) ui.setStyle(name, attrs);
  for (const tag of ['UILabel', 'UIButton', 'UITextInput']) ui.setDocumentSkin(tag, { fontFamily: t.font });
  setWallpaperMode(t.mode);
  setTheme(t);
  if (ui.root) applyBlur(settings.blur);
}

/** 設定、說明用的小元件（目前主題的字級與顏色） */
const label = (u: UI2D, text: string, attrs: Record<string, string> = {}) =>
  u.createElement<UILabel>(
    'UILabel',
    { fontSize: theme().design === 'apple' ? '13' : '14', color: theme().colors.fg1, ...attrs },
    text,
  );
const muted = (u: UI2D, text: string) => label(u, text, { fontSize: '12', color: theme().colors.fg3 });

/**
 * 設定的一列（卡片）：左邊是標題與說明，右邊是控制項
 * @param u 介面
 * @param title 標題
 * @param description 說明
 * @param control 右邊的控制項
 */
function settingCard(u: UI2D, title: string, description: string, control?: UIElement): UIElement {
  const t = theme();
  const card = u.createElement('UILayout', {
    dir: 'h',
    align: 'center',
    gap: '16',
    padding: t.design === 'apple' ? '10 14' : '12 16',
    radius: t.radius.card,
    background: t.colors.card,
    border: `1 ${t.colors.cardStroke}`,
  });
  const text = u.createElement('UILayout', { gap: '2', flex: '1' });
  text.add(label(u, title));
  text.add(muted(u, description));
  card.add(text);
  if (control) card.add(control);
  return card;
}

/**
 * 分段的選擇（幾個按鈕選一個）：選到的用強調色
 * @param u 介面
 * @param options 選項（值、文字）
 * @param value 目前的值
 * @param pick 選了之後
 */
function segmented<T extends string>(
  u: UI2D,
  options: readonly (readonly [T, string])[],
  value: T,
  pick: (v: T) => void,
): UIElement {
  const t = theme();
  const sg = t.segment;
  const row = u.createElement('UILayout', { dir: 'h', ...sg.container });
  for (const [v, text] of options) {
    const on = v === value;
    const look = on ? sg.selected : sg.idle;
    const b = u.createElement('UIButton', {
      text,
      fontFamily: t.font,
      ...sg.item,
      color: look.color,
      background: look.background,
      hoverBackground: look.hover,
      pressedBackground: on ? t.colors.accentPressed : t.colors.subtlePressed,
      border: on ? '0' : sg.idle.border,
    });
    // 下一輪才處理：換主題會重建這個按鈕所在的內容
    b.on('click', () => setTimeout(() => pick(v)));
    row.add(b);
  }
  return row;
}

// ───────── 用引擎介面畫的應用程式 ─────────

/** 設定：設計風格、外觀、桌布、透明效果、使用者名稱、全螢幕 */
appById('settings')!.native = (body: UIElement, u: UI2D) => {
  const t = theme();
  body.set('gap', t.design === 'apple' ? '8' : '4');
  body.add(label(u, '個人化', { fontSize: t.design === 'apple' ? '20' : '20', fontWeight: 'bold', padding: '0 0 6' }));
  // 設計風格、外觀：換了之後整個介面重新套用（設定視窗的內容也會重建）
  body.add(
    settingCard(
      u,
      '設計風格',
      '介面的設計系統',
      segmented(
        u,
        [
          ['apple', 'Apple'],
          ['fluent', 'Fluent 2'],
          ['material', 'Material 3'],
          ['carbon', 'Carbon'],
        ] as const,
        settings.design,
        (v) => {
          settings.design = v;
          saveSettings();
          applyTheme();
        },
      ),
    ),
  );
  body.add(
    settingCard(
      u,
      '外觀',
      '淺色、深色，或跟著系統',
      segmented(
        u,
        [
          ['auto', '自動'],
          ['light', '淺色'],
          ['dark', '深色'],
        ] as const,
        settings.mode,
        (v) => {
          settings.mode = v;
          saveSettings();
          applyTheme();
        },
      ),
    ),
  );
  body.add(
    settingCard(
      u,
      '桌布',
      '流動漸層的配色',
      segmented(
        u,
        (Object.keys(PALETTES) as PaletteName[]).map((n) => [n, n] as const),
        currentPalette(),
        (v) => {
          setPalette(world, v);
          settings.palette = v;
          saveSettings();
          applyTheme(); // 重建設定的內容（選到的按鈕）
        },
      ),
    ),
  );
  const slider = u.createElement<UISlider>('UISlider', {
    min: '0',
    max: '48',
    step: '1',
    value: String(settings.blur),
    showValue: 'true',
    suffix: ' px',
    width: '170',
    accent: t.colors.accentBg,
    trackColor: t.mode === 'dark' ? 'rgba(255,255,255,0.3)' : 'rgba(0,0,0,0.15)',
    trackHeight: '4',
    thumbSize: '18',
  });
  slider.on('input', (e) => {
    settings.blur = Number(e.value);
    applyBlur(settings.blur);
  });
  slider.on('change', () => saveSettings());
  body.add(settingCard(u, '透明效果', '視窗、工作列、選單後面模糊的程度', slider));
  const name = u.createElement<UITextInput>('UITextInput', {
    value: settings.user,
    maxLength: '16',
    width: '170',
    height: '30',
    radius: t.radius.control,
    fontSize: '13',
    fontFamily: t.font,
    color: t.colors.fg1,
    background: t.colors.input,
    border: `1 ${t.colors.inputStroke}`,
    focusBorder: `${t.design === 'apple' ? '2' : '1'} ${t.colors.accent}`,
  });
  name.on('input', (e) => {
    settings.user = String(e.value) || '訪客';
    showUser();
    saveSettings();
  });
  body.add(settingCard(u, '使用者名稱', '顯示在開始選單下面', name));
  const full = u.createElement<UIElement & { checked: boolean }>('UIToggle', {
    checked: isFullscreen() ? 'true' : 'false',
    boxSize: '20',
    switchWidth: t.design === 'apple' ? '36' : '40',
    accent: t.colors.accentBg,
    offColor: t.mode === 'dark' ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.14)',
  });
  full.on('change', () => {
    if (full.checked !== isFullscreen()) toggleFullscreen();
  });
  body.add(settingCard(u, '全螢幕', '整個桌面佔滿螢幕（按 Esc 離開）', full));
  body.add(muted(u, '設定存在這台電腦的瀏覽器裡。').set('padding', '6 2 0'));
};

/** 現在是不是全螢幕（Safari 舊版用 webkit 開頭的名稱） */
function isFullscreen(): boolean {
  const d = document as Document & { webkitFullscreenElement?: Element | null };
  return !!(document.fullscreenElement ?? d.webkitFullscreenElement);
}

/** 進入／離開全螢幕（整個網頁；要在點擊裡呼叫，瀏覽器才允許） */
function toggleFullscreen(): void {
  const d = document as Document & { webkitExitFullscreen?: () => void };
  const el = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => void };
  if (isFullscreen()) {
    if (document.exitFullscreen) void document.exitFullscreen().catch(() => {});
    else d.webkitExitFullscreen?.();
  } else if (el.requestFullscreen) void el.requestFullscreen().catch(() => ui.toast('這個瀏覽器不允許全螢幕'));
  else el.webkitRequestFullscreen?.();
}

/** 關於本機：標題區＋規格卡片 */
appById('about')!.native = (body: UIElement, u: UI2D) => {
  const t = theme();
  body.set('gap', '12');
  const head = u.createElement('UILayout', { dir: 'h', align: 'center', gap: '14' });
  head.add(u.createElement('UIImage', { src: appUrl('icons/start.svg'), width: '48', height: '48' }));
  const titles = u.createElement('UILayout', { gap: '2' });
  titles.add(label(u, 'Hero WebOS', { fontSize: '20', fontWeight: 'bold' }));
  titles.add(muted(u, '以 Hero Engine 打造的網頁桌面（M1）'));
  head.add(titles);
  body.add(head);
  const card = u.createElement('UILayout', {
    gap: '8',
    padding: '12 16',
    radius: t.radius.card,
    background: t.colors.card,
    border: `1 ${t.colors.cardStroke}`,
  });
  card.add(label(u, '裝置規格', { fontWeight: 'bold' }));
  const info = [
    ['引擎版本', ENGINE_VERSION],
    ['繪製方式', render.gpuApi === 'webgpu' ? 'WebGPU' : render.gpuApi === 'webgl2' ? 'WebGL 2' : '—'],
    ['畫面大小', `${Math.round(u.size.width)} × ${Math.round(u.size.height)}`],
    ['應用程式', `${APPS.length} 個`],
    ['設計風格', `${DESIGN_NAMES[t.design]}（${t.mode === 'dark' ? '深色' : '淺色'}）`],
  ];
  for (const [k, v] of info) {
    const row = u.createElement('UILayout', { dir: 'h', gap: '12' });
    row.add(label(u, k, { color: t.colors.fg3, width: '90' }));
    row.add(label(u, v));
    card.add(row);
  }
  body.add(card);
};

// ───────── 啟動 ─────────

// 先套用主題的樣式，再載入介面檔（介面檔只有結構，外觀都是主題的樣式）
applyTheme();
await ui.load('ui/desktop.xml');
// 外觀跟著系統：系統換淺色／深色時一起換
if (typeof matchMedia !== 'undefined')
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    if (settings.mode === 'auto') applyTheme();
  });

const wm = new WindowManager(ui);
const shell = new Shell(ui, wm);
/** 開始選單下面的使用者名稱與頭像（名字的第一個字） */
function showUser(): void {
  ui.get<UILabel>('userName')?.setText(settings.user);
  ui.get<UILabel>('userInitial')?.setText([...settings.user][0] ?? '訪');
}
showUser();

scenes.register(
  create.sceneFromFile('main', await load.sceneFile('scenes/main.xml'), {
    setup(w) {
      createWallpaper(w, settings.palette);
      setWallpaperMode(theme().mode);
    },
  }),
);
scenes.load(previewScene() ?? 'main');
// 桌布是柔和的漸層：3D 畫面用 0.4 倍的解析度畫再放大（看不出差別，Safari 省下大部分的繪製時間）；介面照樣清晰
render.renderScale = 0.4;
engine.start();

applyBlur(settings.blur);
wm.restoreSession();
ui.toast(`歡迎回來，${settings.user}！`, { icon: 'info' });
// 除錯、自動測試用：在瀏覽器的主控台可以用 webos.wm.open('notes') 之類的操作
(window as unknown as { webos: unknown }).webos = { ui, wm, shell, applyTheme, settings };
