/**
 * Hero WebOS：用 Hero Engine 做的網頁桌面（規格見 tips/webos.txt）。
 *
 * - 桌布：3D 場景（發光的光球慢慢飄動），src/wallpaper.ts
 * - 外殼：桌面圖示、毛玻璃的工作列與開始選單、時鐘、通知，src/shell.ts、public/ui/desktop.xml
 * - 視窗：毛玻璃外框（UIWindow + backdropBlur），內容是網頁應用程式（UIWeb）或引擎介面，src/wm.ts
 * - 應用程式：記事本、計算機、小畫家、影片（public/apps/），設定、關於本機（這個檔案）
 */
import { ENGINE_VERSION } from '@engine/core';
import { create, load, previewScene } from '@engine/scene';
import type { UI2D, UIElement, UILabel, UISlider, UITextInput } from '@engine/ui2d';
import { APPS, appById } from './apps';
import { engine, render, scenes, ui, world } from './engine';
import { Shell } from './shell';
import { PALETTES, type PaletteName, createWallpaper, currentPalette, setPalette } from './wallpaper';
import { WindowManager } from './wm';

const SETTINGS_KEY = 'webos.settings';
interface Settings {
  palette: PaletteName;
  blur: number;
  user: string;
}
const settings: Settings = { palette: '極光', blur: 28, user: '訪客' };
try {
  Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}'));
} catch {
  // 存的設定壞了：用預設值
}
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

/** 設定、說明用的小元件 */
const label = (u: UI2D, text: string, attrs: Record<string, string> = {}) =>
  u.createElement<UILabel>('UILabel', { fontSize: '14', color: '#f2f4fb', ...attrs }, text);
const muted = (u: UI2D, text: string) => label(u, text, { fontSize: '12', color: 'rgba(235,240,255,0.6)' });

// ───────── 用引擎介面畫的應用程式 ─────────

/** 設定：桌布配色、毛玻璃強度、使用者名稱 */
appById('settings')!.native = (body: UIElement, u: UI2D) => {
  body.add(label(u, '桌布配色', { fontWeight: 'bold' }));
  const row = u.createElement('UILayout', { dir: 'h', gap: '8' });
  const buttons = new Map<PaletteName, UIElement>();
  const mark = () => {
    for (const [name, b] of buttons)
      b.set('background', name === currentPalette() ? 'rgba(130,170,255,0.4)' : 'rgba(255,255,255,0.08)');
  };
  for (const name of Object.keys(PALETTES) as PaletteName[]) {
    const b = u.createElement('UIButton', {
      text: name,
      flex: '1',
      padding: '8 0',
      radius: '10',
      color: '#ffffff',
      hoverBackground: 'rgba(255,255,255,0.18)',
    });
    b.on('click', () => {
      setPalette(world, name);
      settings.palette = name;
      saveSettings();
      mark();
    });
    buttons.set(name, b);
    row.add(b);
  }
  body.add(row);
  mark();
  body.add(label(u, '毛玻璃強度', { fontWeight: 'bold' }));
  const slider = u.createElement<UISlider>('UISlider', {
    min: '0',
    max: '48',
    step: '1',
    value: String(settings.blur),
    showValue: 'true',
    suffix: ' px',
    width: '100%',
  });
  slider.on('input', (e) => {
    settings.blur = Number(e.value);
    applyBlur(settings.blur);
  });
  slider.on('change', () => saveSettings());
  body.add(slider);
  body.add(label(u, '使用者名稱', { fontWeight: 'bold' }));
  const name = u.createElement<UITextInput>('UITextInput', { value: settings.user, maxLength: '16', width: '100%' });
  name.on('input', (e) => {
    settings.user = String(e.value) || '訪客';
    u.get<UILabel>('userName')?.setText(settings.user);
    saveSettings();
  });
  body.add(name);
  body.add(muted(u, '設定存在這台電腦的瀏覽器裡。'));
};

/** 關於本機 */
appById('about')!.native = (body: UIElement, u: UI2D) => {
  body.add(label(u, '🦸  Hero WebOS', { fontSize: '22', fontWeight: 'bold' }));
  body.add(muted(u, '以 Hero Engine 打造的網頁桌面（M1）'));
  const info = [
    ['引擎版本', ENGINE_VERSION],
    ['繪製方式', render.gpuApi === 'webgpu' ? 'WebGPU' : render.gpuApi === 'webgl2' ? 'WebGL 2' : '—'],
    ['畫面大小', `${Math.round(u.size.width)} × ${Math.round(u.size.height)}`],
    ['應用程式', `${APPS.length} 個`],
  ];
  for (const [k, v] of info) {
    const row = u.createElement('UILayout', { dir: 'h', gap: '12' });
    row.add(label(u, k, { color: 'rgba(235,240,255,0.6)', width: '80' }));
    row.add(label(u, v));
    body.add(row);
  }
  body.add(muted(u, '視窗外框、工作列、開始選單是毛玻璃：後面的 3D 桌布即時模糊。'));
};

// ───────── 啟動 ─────────

const wm = new WindowManager(ui);
const shell = new Shell(ui, wm);
ui.get<UILabel>('userName')?.setText(settings.user);

scenes.register(
  create.sceneFromFile('main', await load.sceneFile('scenes/main.xml'), {
    setup(w) {
      createWallpaper(w, settings.palette);
    },
  }),
);
scenes.load(previewScene() ?? 'main');
engine.start();

applyBlur(settings.blur);
wm.restoreSession();
ui.toast(`歡迎回來，${settings.user}！點工作列上的 🦸 打開開始選單`, { icon: 'info' });
// 除錯、自動測試用：在瀏覽器的主控台可以用 webos.wm.open('notes') 之類的操作
(window as unknown as { webos: unknown }).webos = { ui, wm, shell };
