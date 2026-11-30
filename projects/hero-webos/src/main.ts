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
import { setReducedMotion } from './anim';
import { engine, render, scenes, ui, uiPlugin, world } from './engine';
import { DesktopExtras } from './desktop';
import { Shell } from './shell';
import {
  ACCENTS,
  DESIGN_NAMES,
  type Design,
  type ModeSetting,
  buildTheme,
  onTheme,
  resolveMode,
  setTheme,
  theme,
} from './theme';
import {
  PALETTES,
  type PaletteName,
  createWallpaper,
  currentPalette,
  setPalette,
  setWallpaperImage,
  setWallpaperMode,
} from './wallpaper';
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
  /** 自訂強調色（null：設計系統原本的） */
  accent: string | null;
  /** 介面縮放（1 = 100%） */
  uiScale: number;
  /** 減少動態效果（動畫直接跳到結束） */
  reducedMotion: boolean;
  /** 有沒有自訂的桌布圖片（存在瀏覽器的檔案空間 OPFS） */
  wallpaperImage: boolean;
}
const settings: Settings = {
  palette: '極光',
  blur: 28,
  user: '訪客',
  design: 'apple',
  mode: 'auto',
  accent: null,
  uiScale: 1,
  reducedMotion: typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches,
  wallpaperImage: false,
};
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
  const t = buildTheme(settings.design, resolveMode(settings.mode), settings.accent);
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

/** 設定視窗裡的全螢幕按鈕（設定開著時；進入、離開全螢幕時更新文字） */
let settingsFullscreenButton: UIElement | null = null;

/** 全螢幕按鈕的文字 */
const fullscreenLabel = () => (isFullscreen() ? '離開全螢幕' : '進入全螢幕');

/** 設定：全螢幕、設計風格、外觀、桌布、強調色、透明效果、介面大小、使用者名稱、減少動態效果 */
appById('settings')!.native = (body: UIElement, u: UI2D) => {
  const t = theme();
  // 選項很多：放在可以捲動的區域（視窗可以縮放）
  const list = u.createElement('UIScrollView', {
    flex: '1',
    gap: t.design === 'apple' ? '8' : '4',
    padding: '0 4 8 0',
  });
  body.set('gap', '0');
  body.add(list);
  list.add(label(u, '個人化', { fontSize: t.design === 'apple' ? '20' : '20', fontWeight: 'bold', padding: '0 0 6' }));
  // 全螢幕：放在最上面（最常用）；進入、離開時按鈕的文字跟著換（按 Esc 離開也會更新）
  settingsFullscreenButton = u.createElement('UIButton', {
    text: fullscreenLabel(),
    fontFamily: t.font,
    ...t.segment.item,
    color: t.colors.onAccent,
    background: t.colors.accentBg,
    hoverBackground: t.colors.accentHover,
  });
  settingsFullscreenButton.on('click', toggleFullscreen);
  list.add(settingCard(u, '全螢幕', '整個桌面佔滿螢幕（按 Esc 離開）', settingsFullscreenButton));
  // 設計風格、外觀：換了之後整個介面重新套用（設定視窗的內容也會重建）
  list.add(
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
  list.add(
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
  list.add(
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
  // 強調色：原本的＋幾個顏色（圓形的色塊，選到的有外圈）
  const swatches = u.createElement('UILayout', { dir: 'h', gap: '6', align: 'center' });
  for (const color of [null, ...ACCENTS]) {
    const on = settings.accent === color;
    const sw = u.createElement('UIButton', {
      text: color ? '' : 'A',
      width: '22',
      height: '22',
      padding: '0',
      radius: '11',
      fontSize: '11',
      color: t.colors.fg1,
      background: color ?? t.colors.control,
      hoverBackground: color ?? t.colors.controlHover,
      border: on ? `2 ${t.colors.fg1}` : `1 ${t.colors.separator}`,
      tooltip: color ? color : '設計系統原本的顏色',
    });
    sw.on('click', () =>
      setTimeout(() => {
        settings.accent = color;
        saveSettings();
        applyTheme();
      }),
    );
    swatches.add(sw);
  }
  list.add(settingCard(u, '強調色', '按鈕、選取、焦點的顏色', swatches));
  // 桌布圖片：選一張圖（存在瀏覽器的檔案空間），或回到流動漸層
  const pick = u.createElement('UILayout', { dir: 'h', gap: '6' });
  const choose = u.createElement('UIButton', {
    text: '選擇圖片…',
    fontFamily: t.font,
    ...t.segment.item,
    color: t.colors.onAccent,
    background: t.colors.accentBg,
    hoverBackground: t.colors.accentHover,
  });
  choose.on('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = () => {
      const file = input.files?.[0];
      if (file) void useWallpaperFile(file);
    };
    input.click();
  });
  pick.add(choose);
  if (settings.wallpaperImage) {
    const clear = u.createElement('UIButton', {
      text: '移除',
      fontFamily: t.font,
      ...t.segment.item,
      color: t.colors.fg1,
      background: t.colors.control,
      hoverBackground: t.colors.controlHover,
    });
    clear.on('click', () => setTimeout(() => void clearWallpaperFile()));
    pick.add(clear);
  }
  list.add(settingCard(u, '桌布圖片', settings.wallpaperImage ? '使用自訂的圖片' : '目前是流動漸層', pick));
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
  // Carbon 不用毛玻璃：透明效果沒有作用，不顯示
  if (t.design !== 'carbon') list.add(settingCard(u, '透明效果', '視窗、工作列、選單後面模糊的程度', slider));
  list.add(
    settingCard(
      u,
      '介面大小',
      '整個介面放大或縮小',
      segmented(
        u,
        [
          ['0.9', '90%'],
          ['1', '100%'],
          ['1.1', '110%'],
          ['1.25', '125%'],
        ] as const,
        String(settings.uiScale) as '0.9' | '1' | '1.1' | '1.25',
        (v) => {
          settings.uiScale = Number(v);
          uiPlugin.uiScale = settings.uiScale;
          saveSettings();
          applyTheme();
        },
      ),
    ),
  );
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
  list.add(settingCard(u, '使用者名稱', '顯示在開始選單下面', name));
  const reduce = u.createElement<UIElement & { checked: boolean }>('UIToggle', {
    checked: settings.reducedMotion ? 'true' : 'false',
    boxSize: '20',
    switchWidth: t.design === 'apple' ? '36' : '40',
    accent: t.colors.accentBg,
    offColor: t.mode === 'dark' ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.14)',
  });
  reduce.on('change', () => {
    settings.reducedMotion = reduce.checked;
    setReducedMotion(settings.reducedMotion);
    saveSettings();
  });
  list.add(settingCard(u, '減少動態效果', '開關視窗、選單時不播放動畫', reduce));
  list.add(muted(u, '設定存在這台電腦的瀏覽器裡。').set('padding', '6 2 0'));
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

// ───────── 自訂桌布圖片（存在瀏覽器的檔案空間 OPFS） ─────────

const WALLPAPER_FILE = 'webos-wallpaper';

/** 讀存起來的桌布圖片（沒有時 null） */
async function loadWallpaperFile(): Promise<ImageBitmap | null> {
  try {
    const dir = await navigator.storage.getDirectory();
    const file = await (await dir.getFileHandle(WALLPAPER_FILE)).getFile();
    return await createImageBitmap(file);
  } catch {
    return null;
  }
}

/** 用一張圖片當桌布：存起來、套用、桌布改用全解析度（圖片要清楚） */
async function useWallpaperFile(file: File): Promise<void> {
  try {
    const image = await createImageBitmap(file);
    const dir = await navigator.storage.getDirectory();
    const w = await (await dir.getFileHandle(WALLPAPER_FILE, { create: true })).createWritable();
    await w.write(file);
    await w.close();
    setWallpaperImage(image);
    render.renderScale = 1;
    settings.wallpaperImage = true;
    saveSettings();
    applyTheme();
  } catch {
    ui.toast('這張圖片不能當桌布', { icon: 'info' });
  }
}

/** 回到流動漸層 */
async function clearWallpaperFile(): Promise<void> {
  try {
    const dir = await navigator.storage.getDirectory();
    await dir.removeEntry(WALLPAPER_FILE);
  } catch {
    // 本來就沒有
  }
  setWallpaperImage(null);
  render.renderScale = 0.4;
  settings.wallpaperImage = false;
  saveSettings();
  applyTheme();
}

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
const extras = new DesktopExtras(ui, wm, shell, uiPlugin, {
  nextPalette: () => {
    const names = Object.keys(PALETTES) as PaletteName[];
    const v = names[(names.indexOf(currentPalette()) + 1) % names.length];
    setPalette(world, v);
    settings.palette = v;
    saveSettings();
    applyTheme();
  },
});
/** 開始選單下面的使用者名稱與頭像（名字的第一個字） */
function showUser(): void {
  ui.get<UILabel>('userName')?.setText(settings.user);
  ui.get<UILabel>('userInitial')?.setText([...settings.user][0] ?? '訪');
}
showUser();

// ───────── 全螢幕按鈕（選單列的時鐘左邊；沒有選單列的設計放在工作列的時鐘左邊） ─────────

/**
 * 全螢幕的圖示（四個角；全螢幕時角往內）
 * @param on 現在是不是全螢幕
 * @param color 線的顏色
 */
function fullscreenIcon(on: boolean, color: string): string {
  const corners = on ? 'M7 2v5H2M13 2v5h5M7 18v-5H2M13 18v-5h5' : 'M2 7V2h5M18 7V2h-5M2 13v5h5M18 13v5h-5';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 20 20"><path d="${corners}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const barFullscreen = ui.createElement('UILayout', {
  id: 'fullscreenButton',
  align: 'center',
  justify: 'center',
  cursor: 'pointer',
  radius: '6',
});
const barFullscreenIcon = ui.createElement('UIImage', { pointerEvents: 'none' });
barFullscreen.add(barFullscreenIcon);
barFullscreen.on('click', toggleFullscreen);

/** 依主題與全螢幕的狀態更新按鈕（位置、大小、顏色、圖示、說明） */
function updateFullscreenButtons(): void {
  const t = theme();
  const on = isFullscreen();
  const inMenuBar = t.design === 'apple' || t.design === 'carbon';
  const parent = ui.require(inMenuBar ? 'menuBar' : 'taskRight');
  const before = ui.require(inMenuBar ? 'menuClock' : 'taskClockBox');
  const at = parent.children.indexOf(before);
  if (barFullscreen.parent !== parent || parent.children[at - 1] !== barFullscreen) parent.add(barFullscreen, at);
  // 顏色和旁邊的時鐘一樣
  // （從主題的樣式拿：換主題的當下，元件的屬性還沒重新套用）
  const color = t.styles[inMenuBar ? 'menuBarText' : 'taskClock']?.color ?? t.colors.fg1;
  const box = inMenuBar ? (t.design === 'carbon' ? 32 : 26) : 36;
  const icon = inMenuBar ? 14 : 16;
  barFullscreen
    .set('width', String(box))
    .set('height', String(inMenuBar ? 22 : box))
    .set('hoverBackground', t.mode === 'dark' || t.design === 'carbon' ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.07)')
    .set('tooltip', on ? '離開全螢幕（Esc）' : '全螢幕');
  barFullscreenIcon.set('width', String(icon)).set('height', String(icon)).set('src', fullscreenIcon(on, color));
  settingsFullscreenButton?.set('text', fullscreenLabel());
  ui.requestLayout();
}
onTheme(() => updateFullscreenButtons());
for (const type of ['fullscreenchange', 'webkitfullscreenchange'])
  document.addEventListener(type, () => updateFullscreenButtons());
updateFullscreenButtons();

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
setReducedMotion(settings.reducedMotion);
uiPlugin.uiScale = settings.uiScale;
if (settings.wallpaperImage)
  void loadWallpaperFile().then((img) => {
    if (!img) return;
    setWallpaperImage(img);
    render.renderScale = 1;
  });
wm.restoreSession();

// 閒置時（3 秒沒有滑鼠、鍵盤）3D 畫面每秒畫 30 幀（只有桌布在慢慢流動），一有動作就回到全速
let idleTimer = 0;
const wake = () => {
  render.maxFrameRate = 0;
  clearTimeout(idleTimer);
  idleTimer = window.setTimeout(() => {
    render.maxFrameRate = 30;
  }, 3000);
};
for (const type of ['pointermove', 'pointerdown', 'keydown', 'wheel'] as const)
  window.addEventListener(type, wake, { capture: true, passive: true });
wake();

// 鍵盤：Tab 在介面元件之間移動、Enter／空白鍵按下
ui.keyboardNavigation = true;
// 快速鍵（網頁應用程式裡按也有效：引擎會把 Alt、Esc 的按鍵轉給桌面）：
// Alt+`（數字 1 左邊）切換視窗、Alt+W 關閉最上層的視窗、Esc 關閉開始選單
window.addEventListener('keydown', (e) => {
  if (e.altKey && (e.code === 'Backquote' || e.key === '`')) {
    e.preventDefault();
    wm.cycle(e.shiftKey ? -1 : 1);
  } else if (e.altKey && e.code === 'KeyW') {
    e.preventDefault();
    const a = wm.active;
    if (a) a.win.close();
  } else if (e.key === 'Escape') {
    shell.setMenu(false);
    extras.closePopup();
  }
});
ui.toast(`歡迎回來，${settings.user}！`, { icon: 'info' });
// 除錯、自動測試用：在瀏覽器的主控台可以用 webos.wm.open('notes') 之類的操作
(window as unknown as { webos: unknown }).webos = { ui, wm, shell, applyTheme, settings };
