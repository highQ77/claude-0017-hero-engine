/**
 * 主題：設計系統（Apple 或 Fluent 2）×（淺色或深色）。
 * 每種組合產生：顏色代號、介面樣式（ui.setStyle：desktop.xml 用的 style 名稱）、視窗的屬性、字型。
 * 網頁應用程式用同樣的數值（public/apps/app.css，依 <html data-design data-mode>）。
 *
 * - Apple：macOS 的樣子。上方選單列、浮在下方的 Dock、紅黃綠圓點在左邊的視窗、SF 字型、圓角 6～14
 * - Fluent 2：Windows 11 的樣子。下方整條工作列、長方形標題列按鈕在右邊、Segoe UI、圓角 4／8
 * - Material 3：ChromeOS 的樣子。底部的應用程式架、大圓角（16～28）、圓形的標題列按鈕、色調（tonal）的表面
 * - Carbon：IBM 的樣子。上方深色標題列、左側直排的應用程式欄、方角、不透明的平面
 */
import type { Attrs } from '@engine/ui2d';

/** 設計系統 */
export type Design = 'apple' | 'fluent' | 'material' | 'carbon';
/** 設計系統的名稱（設定、關於本機顯示） */
export const DESIGN_NAMES: Record<Design, string> = {
  apple: 'Apple',
  fluent: 'Fluent 2',
  material: 'Material 3',
  carbon: 'Carbon',
};
/** 淺色、深色，或跟著系統 */
export type ModeSetting = 'auto' | 'light' | 'dark';
export type Mode = 'light' | 'dark';

/** 顏色代號 */
export interface Colors {
  /** 文字：主要、次要、第三層 */
  fg1: string;
  fg2: string;
  fg3: string;
  /** 強調色：文字與圖示 */
  accent: string;
  /** 強調色的按鈕：平常、滑鼠移入、按下；上面的文字 */
  accentBg: string;
  accentHover: string;
  accentPressed: string;
  onAccent: string;
  /** 卡片（設定的一列） */
  card: string;
  cardStroke: string;
  /** 一般按鈕 */
  control: string;
  controlHover: string;
  controlPressed: string;
  controlStroke: string;
  /** 輸入框 */
  input: string;
  inputStroke: string;
  /** 透明按鈕滑鼠移入 */
  subtleHover: string;
  subtlePressed: string;
  /** 分隔線 */
  separator: string;
}

/** 一種主題 */
export interface Theme {
  design: Design;
  mode: Mode;
  /** 字型 */
  font: string;
  colors: Colors;
  /** 圓角：控制項、卡片 */
  radius: { control: string; card: string };
  /** 視窗（UIWindow）的屬性；null 表示拿掉（換主題時用） */
  window: Record<string, string | null>;
  /** 視窗裡網頁元件的圓角（和視窗下面的圓角吻合） */
  webRadius: string;
  /** 網頁應用程式的底色（網頁載入前顯示；和 app.css 的 --bg-base 一樣） */
  appBackground: string;
  /** 介面樣式（desktop.xml 用的 style 名稱 → 屬性） */
  styles: Record<string, Attrs>;
  /** 工作列（Dock）上的小記號：最上層、開著的其他視窗 */
  dockMark: { activeWidth: string; width: string; active: string; open: string };
  /** 視窗內容區的間距：網頁應用程式、引擎介面畫的應用程式 */
  bodyPadding: { web: string; native: string };
  /** 分段選擇（設定裡幾個按鈕選一個）的外觀 */
  segment: {
    container: Attrs;
    item: Attrs;
    selected: { background: string; color: string; hover: string };
    idle: { background: string; color: string; hover: string; border: string };
  };
}

const APPLE_FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang TC", "Helvetica Neue", sans-serif';
const FLUENT_FONT =
  '"Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, "PingFang TC", "Microsoft JhengHei", sans-serif';
const MATERIAL_FONT = '"Google Sans", Roboto, "Noto Sans TC", system-ui, -apple-system, "PingFang TC", sans-serif';
const CARBON_FONT =
  '"IBM Plex Sans", "Helvetica Neue", Arial, system-ui, "PingFang TC", "Microsoft JhengHei", sans-serif';
const FONTS: Record<Design, string> = {
  apple: APPLE_FONT,
  fluent: FLUENT_FONT,
  material: MATERIAL_FONT,
  carbon: CARBON_FONT,
};

const COLORS: Record<Design, Record<Mode, Colors>> = {
  apple: {
    dark: {
      fg1: '#f5f5f7',
      fg2: 'rgba(235,235,245,0.78)',
      fg3: 'rgba(235,235,245,0.55)',
      accent: '#0a84ff',
      accentBg: '#0a84ff',
      accentHover: '#2e95ff',
      accentPressed: '#0a6fd6',
      onAccent: '#ffffff',
      card: 'rgba(255,255,255,0.05)',
      cardStroke: 'rgba(255,255,255,0.07)',
      control: 'rgba(255,255,255,0.14)',
      controlHover: 'rgba(255,255,255,0.2)',
      controlPressed: 'rgba(255,255,255,0.09)',
      controlStroke: '0',
      input: 'rgba(255,255,255,0.08)',
      inputStroke: 'rgba(255,255,255,0.1)',
      subtleHover: 'rgba(255,255,255,0.1)',
      subtlePressed: 'rgba(255,255,255,0.06)',
      separator: 'rgba(255,255,255,0.1)',
    },
    light: {
      fg1: '#1d1d1f',
      fg2: 'rgba(60,60,67,0.85)',
      fg3: 'rgba(60,60,67,0.6)',
      accent: '#007aff',
      accentBg: '#007aff',
      accentHover: '#1a85ff',
      accentPressed: '#0062cc',
      onAccent: '#ffffff',
      card: 'rgba(255,255,255,0.6)',
      cardStroke: 'rgba(0,0,0,0.06)',
      control: '#ffffff',
      controlHover: '#f3f3f3',
      controlPressed: '#e6e6e6',
      controlStroke: '1 rgba(0,0,0,0.12)',
      input: 'rgba(255,255,255,0.9)',
      inputStroke: 'rgba(0,0,0,0.12)',
      subtleHover: 'rgba(0,0,0,0.06)',
      subtlePressed: 'rgba(0,0,0,0.1)',
      separator: 'rgba(0,0,0,0.1)',
    },
  },
  fluent: {
    dark: {
      fg1: '#ffffff',
      fg2: '#d6d6d6',
      fg3: '#adadad',
      accent: '#479ef5',
      accentBg: '#115ea3',
      accentHover: '#0f6cbd',
      accentPressed: '#0c3b5e',
      onAccent: '#ffffff',
      card: 'rgba(255,255,255,0.05)',
      cardStroke: 'rgba(255,255,255,0.08)',
      control: 'rgba(255,255,255,0.06)',
      controlHover: 'rgba(255,255,255,0.09)',
      controlPressed: 'rgba(255,255,255,0.03)',
      controlStroke: '1 rgba(255,255,255,0.07)',
      input: 'rgba(30,30,30,0.7)',
      inputStroke: 'rgba(255,255,255,0.08)',
      subtleHover: 'rgba(255,255,255,0.06)',
      subtlePressed: 'rgba(255,255,255,0.03)',
      separator: 'rgba(255,255,255,0.08)',
    },
    light: {
      fg1: '#242424',
      fg2: '#424242',
      fg3: '#616161',
      accent: '#0f6cbd',
      accentBg: '#0f6cbd',
      accentHover: '#115ea3',
      accentPressed: '#0c3b5e',
      onAccent: '#ffffff',
      card: 'rgba(255,255,255,0.7)',
      cardStroke: 'rgba(0,0,0,0.06)',
      control: '#ffffff',
      controlHover: '#f5f5f5',
      controlPressed: '#e0e0e0',
      controlStroke: '1 #d1d1d1',
      input: '#ffffff',
      inputStroke: '#d1d1d1',
      subtleHover: 'rgba(0,0,0,0.05)',
      subtlePressed: 'rgba(0,0,0,0.08)',
      separator: 'rgba(0,0,0,0.08)',
    },
  },
  // Material 3 的基準色（紫色）：onSurface、primary、secondaryContainer（色調按鈕）、surfaceContainer…
  material: {
    dark: {
      fg1: '#e6e0e9',
      fg2: '#cac4d0',
      fg3: '#938f99',
      accent: '#d0bcff',
      accentBg: '#d0bcff',
      accentHover: '#dccbff',
      accentPressed: '#c4abff',
      onAccent: '#381e72',
      card: '#2b2930',
      cardStroke: 'rgba(0,0,0,0)',
      control: '#4a4458',
      controlHover: '#554f64',
      controlPressed: '#5e586e',
      controlStroke: '0',
      input: '#141218',
      inputStroke: '#938f99',
      subtleHover: 'rgba(230,224,233,0.08)',
      subtlePressed: 'rgba(230,224,233,0.12)',
      separator: '#49454f',
    },
    light: {
      fg1: '#1d1b20',
      fg2: '#49454f',
      fg3: '#79747e',
      accent: '#6750a4',
      accentBg: '#6750a4',
      accentHover: '#7965af',
      accentPressed: '#5a4596',
      onAccent: '#ffffff',
      card: '#f7f2fa',
      cardStroke: 'rgba(0,0,0,0)',
      control: '#e8def8',
      controlHover: '#ddd2ee',
      controlPressed: '#d3c8e4',
      controlStroke: '0',
      input: '#fef7ff',
      inputStroke: '#79747e',
      subtleHover: 'rgba(29,27,32,0.08)',
      subtlePressed: 'rgba(29,27,32,0.12)',
      separator: '#cac4d0',
    },
  },
  // Carbon 的 Gray 100（深色）與 White（淺色）主題
  carbon: {
    dark: {
      fg1: '#f4f4f4',
      fg2: '#c6c6c6',
      fg3: '#8d8d8d',
      accent: '#78a9ff',
      accentBg: '#0f62fe',
      accentHover: '#0050e6',
      accentPressed: '#002d9c',
      onAccent: '#ffffff',
      card: '#393939',
      cardStroke: 'rgba(0,0,0,0)',
      control: '#393939',
      controlHover: '#474747',
      controlPressed: '#6f6f6f',
      controlStroke: '0',
      input: '#393939',
      inputStroke: '#6f6f6f',
      subtleHover: 'rgba(141,141,141,0.16)',
      subtlePressed: 'rgba(141,141,141,0.4)',
      separator: '#393939',
    },
    light: {
      fg1: '#161616',
      fg2: '#525252',
      fg3: '#6f6f6f',
      accent: '#0f62fe',
      accentBg: '#0f62fe',
      accentHover: '#0050e6',
      accentPressed: '#002d9c',
      onAccent: '#ffffff',
      card: '#ffffff',
      cardStroke: 'rgba(0,0,0,0)',
      control: '#e0e0e0',
      controlHover: '#d1d1d1',
      controlPressed: '#c6c6c6',
      controlStroke: '0',
      input: '#ffffff',
      inputStroke: '#8d8d8d',
      subtleHover: 'rgba(141,141,141,0.12)',
      subtlePressed: 'rgba(141,141,141,0.5)',
      separator: '#e0e0e0',
    },
  },
};

/** 材質（半透明的底色＋背景模糊） */
const MATERIAL: Record<Design, Record<Mode, Record<'window' | 'bar' | 'dock' | 'flyout', string>>> = {
  apple: {
    dark: {
      window: 'rgba(36,36,38,0.76)',
      bar: 'rgba(22,22,24,0.4)',
      dock: 'rgba(54,54,58,0.45)',
      flyout: 'rgba(40,40,42,0.72)',
    },
    light: {
      window: 'rgba(246,246,246,0.8)',
      bar: 'rgba(255,255,255,0.42)',
      dock: 'rgba(255,255,255,0.35)',
      flyout: 'rgba(246,246,246,0.78)',
    },
  },
  fluent: {
    dark: {
      window: 'rgba(32,32,32,0.80)',
      bar: 'rgba(28,28,28,0.82)',
      dock: 'rgba(28,28,28,0.82)',
      flyout: 'rgba(40,40,40,0.82)',
    },
    light: {
      window: 'rgba(243,243,243,0.86)',
      bar: 'rgba(238,238,238,0.85)',
      dock: 'rgba(238,238,238,0.85)',
      flyout: 'rgba(249,249,249,0.88)',
    },
  },
  // Material 3：色調的表面，幾乎不透明（只有應用程式架、啟動器有一點模糊）
  material: {
    dark: { window: '#211f26', bar: 'rgba(43,41,48,0.86)', dock: 'rgba(43,41,48,0.86)', flyout: 'rgba(43,41,48,0.97)' },
    light: {
      window: '#f3edf7',
      bar: 'rgba(236,230,240,0.86)',
      dock: 'rgba(236,230,240,0.86)',
      flyout: 'rgba(236,230,240,0.97)',
    },
  },
  // Carbon：不透明的平面（標題列固定是深色）
  carbon: {
    dark: { window: '#262626', bar: '#161616', dock: '#161616', flyout: '#262626' },
    light: { window: '#f4f4f4', bar: '#161616', dock: '#ffffff', flyout: '#ffffff' },
  },
};

/** 所有主題都會設定的視窗屬性（換主題時，新主題沒有的要拿掉） */
const WINDOW_KEYS = [
  'controls',
  'buttonWidth',
  'buttonRadius',
  'buttonBackground',
  'buttonColor',
  'buttonHoverBackground',
  'closeHoverBackground',
] as const;

/**
 * 建立一種主題
 * @param design 設計系統
 * @param mode 淺色或深色
 */
export function buildTheme(design: Design, mode: Mode, accent?: string | null): Theme {
  // 自訂強調色：蓋過設計系統的強調色（滑鼠移入亮一點、按下暗一點）
  const c: Colors = accent
    ? {
        ...COLORS[design][mode],
        accent,
        accentBg: accent,
        accentHover: mixHex(accent, '#ffffff', 0.14),
        accentPressed: mixHex(accent, '#000000', 0.18),
        onAccent: '#ffffff',
      }
    : COLORS[design][mode];
  const m = MATERIAL[design][mode];
  const dark = mode === 'dark';
  const font = FONTS[design];
  const apple = design === 'apple';
  const fluent = design === 'fluent';
  const material = design === 'material';
  const carbon = design === 'carbon';
  const stroke = carbon
    ? dark
      ? '#393939'
      : '#e0e0e0'
    : apple
      ? dark
        ? 'rgba(255,255,255,0.12)'
        : 'rgba(0,0,0,0.12)'
      : dark
        ? 'rgba(255,255,255,0.08)'
        : 'rgba(0,0,0,0.1)';
  const shadowA = dark ? 0.45 : 0.22;
  const text = (size: string, color: string, extra: Attrs = {}): Attrs => ({
    fontSize: size,
    color,
    fontFamily: font,
    ...extra,
  });
  const hover = { hoverBackground: c.subtleHover, pressedBackground: c.subtlePressed };

  // ───────── 視窗 ─────────
  const window: Record<string, string | null> = Object.fromEntries(WINDOW_KEYS.map((k) => [k, null]));
  Object.assign(window, {
    background: m.window,
    backdropBlur: apple ? '40' : fluent ? '30' : null,
    border: material ? '0' : `1 ${stroke}`,
    radius: apple ? '12' : fluent ? '8' : material ? '16' : '0',
    shadow: apple
      ? `0 22 50 rgba(0,0,0,${shadowA})`
      : fluent
        ? `0 14 28 rgba(0,0,0,${shadowA})`
        : material
          ? `0 6 20 rgba(0,0,0,${dark ? 0.5 : 0.25})`
          : `0 2 8 rgba(0,0,0,${dark ? 0.5 : 0.2})`,
    headerBackground: 'rgba(0,0,0,0)',
    titleColor: c.fg1,
    color: c.fg1,
    layer: 'true',
  });
  if (apple)
    Object.assign(window, { controls: 'mac', headerHeight: '30', titleFontSize: '13', titleFontWeight: 'bold' });
  else if (fluent)
    Object.assign(window, {
      headerHeight: '32',
      titleFontSize: '12',
      titleFontWeight: 'normal',
      buttonWidth: '46',
      buttonRadius: '0',
      buttonBackground: 'rgba(0,0,0,0)',
      buttonColor: c.fg1,
      buttonHoverBackground: c.subtleHover,
      closeHoverBackground: '#c42b1c',
    });
  else if (material)
    // 圓形的按鈕（滑鼠移入是淡淡的圓形底色；關閉鈕不變紅）
    Object.assign(window, {
      headerHeight: '40',
      titleFontSize: '14',
      titleFontWeight: 'bold',
      buttonRadius: '15',
      buttonBackground: 'rgba(0,0,0,0)',
      buttonColor: c.fg2,
      buttonHoverBackground: c.subtleHover,
      closeHoverBackground: c.subtleHover,
    });
  else
    Object.assign(window, {
      headerHeight: '40',
      titleFontSize: '14',
      titleFontWeight: 'normal',
      buttonWidth: '40',
      buttonRadius: '0',
      buttonBackground: 'rgba(0,0,0,0)',
      buttonColor: c.fg1,
      buttonHoverBackground: c.subtleHover,
      closeHoverBackground: '#da1e28',
    });

  // ───────── 外殼的版面 ─────────
  const hidden = { hidden: 'true' };
  // 上方的列：Apple 是選單列；Carbon 是 48 高的深色標題列（淺色主題也是深色）
  const menuBar: Attrs = apple
    ? {
        position: 'absolute',
        left: '0',
        right: '0',
        top: '0',
        height: '26',
        dir: 'h',
        align: 'center',
        gap: '16',
        padding: '0 14',
        background: m.bar,
        backdropBlur: '30',
      }
    : carbon
      ? {
          position: 'absolute',
          left: '0',
          right: '0',
          top: '0',
          height: '48',
          dir: 'h',
          align: 'center',
          gap: '16',
          padding: '0 16',
          background: m.bar,
          border: '1 #393939',
        }
      : hidden;
  const barFg = carbon ? '#f4f4f4' : c.fg1;
  // 視窗的範圍（最大化時佔滿這裡）
  const windowsArea: Attrs = {
    position: 'absolute',
    left: carbon ? '48' : '0',
    right: '0',
    top: apple ? '26' : carbon ? '48' : '0',
    bottom: apple ? '80' : fluent ? '48' : material ? '56' : '0',
  };
  const desktopIcons: Attrs = apple
    ? { position: 'absolute', right: '10', top: '36', gap: '2', dir: 'v', align: 'center' }
    : { position: 'absolute', left: carbon ? '56' : '8', top: carbon ? '56' : '8', gap: '2', dir: 'v' };
  // 工作列：Apple 浮在下方的 Dock；Fluent、Material 下方整條；Carbon 左側直排
  const dockArea: Attrs = carbon
    ? { position: 'absolute', left: '0', top: '48', bottom: '0', width: '48' }
    : { position: 'absolute', left: '0', right: '0', bottom: apple ? '8' : '0', align: 'center' };
  const taskbar: Attrs = apple
    ? {
        dir: 'h',
        align: 'center',
        gap: '4',
        padding: '5 6',
        radius: '18',
        background: m.dock,
        backdropBlur: '30',
        border: `1 ${dark ? 'rgba(255,255,255,0.18)' : 'rgba(255,255,255,0.55)'}`,
        shadow: `0 10 30 rgba(0,0,0,${dark ? 0.35 : 0.18})`,
      }
    : carbon
      ? {
          dir: 'v',
          align: 'center',
          width: '48',
          height: '100%',
          background: m.dock,
          border: `1 ${stroke}`,
        }
      : {
          dir: 'h',
          align: 'center',
          width: '100%',
          height: material ? '56' : '48',
          padding: material ? '0 8' : '0',
          background: m.bar,
          backdropBlur: '30',
          border: `1 ${dark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)'}`,
        };
  const dockSize = apple ? ['52', '56'] : material ? ['44', '48'] : carbon ? ['48', '48'] : ['40', '40'];
  const dock: Attrs = {
    width: dockSize[0],
    height: dockSize[1],
    padding: apple ? '4 0 0' : material ? '6 0 0' : carbon ? '12 0 0' : '7 0 0',
    gap: apple ? '2' : material ? '4' : carbon ? '6' : '3',
    align: 'center',
    radius: apple ? '12' : material ? '22' : carbon ? '0' : '4',
    ...hover,
  };
  const iconSize = apple ? '44' : material ? '32' : '24';

  // ───────── 開始選單（Apple：應用程式；Material：啟動器；Carbon：從左側欄展開的面板） ─────────
  const startMenuArea: Attrs = carbon
    ? { position: 'absolute', left: '48', top: '48' }
    : {
        position: 'absolute',
        left: '0',
        right: '0',
        bottom: apple ? '84' : material ? '68' : '60',
        align: 'center',
      };
  const startMenu: Attrs = {
    width: apple ? '640' : carbon ? '560' : '600',
    gap: '0',
    background: m.flyout,
    ...(carbon ? {} : { backdropBlur: apple ? '40' : fluent ? '36' : '20' }),
    border: material ? '0' : `1 ${stroke}`,
    radius: apple ? '16' : material ? '28' : carbon ? '0' : '8',
    shadow: `0 ${carbon ? 8 : 32} ${carbon ? 24 : 64} rgba(0,0,0,${dark ? 0.5 : 0.25})`,
  };
  const menuSearch: Attrs = {
    width: '100%',
    height: apple ? '38' : material ? '48' : carbon ? '40' : '34',
    radius: apple ? '10' : material ? '24' : carbon ? '0' : '4',
    fontSize: apple ? '15' : material ? '16' : '14',
    fontFamily: font,
    color: c.fg1,
    background: material ? (dark ? '#36343b' : '#e6e0e9') : carbon ? (dark ? '#393939' : '#f4f4f4') : c.input,
    border: material || carbon ? `0 rgba(0,0,0,0)` : `1 ${c.inputStroke}`,
    focusBorder: `2 ${carbon ? (dark ? '#ffffff' : '#0f62fe') : c.accent}`,
    // 提示文字：用第三層的文字色（淺色主題也看得清楚）
    placeholderColor: c.fg3,
  };

  const styles: Record<string, Attrs> = {
    // 文字
    title: text(apple ? '22' : material ? '22' : '20', c.fg1, { fontWeight: carbon ? 'normal' : 'bold' }),
    subtitle: text('14', c.fg1, { fontWeight: 'bold' }),
    body: text(apple ? '13' : '14', c.fg1),
    caption: text('12', c.fg3),
    menuBar,
    menuBarText: text(carbon ? '14' : '13', barFg),
    menuBarBold: text(carbon ? '14' : '13', barFg, { fontWeight: carbon ? 'bold' : 'bold' }),
    menuBarLogo: { width: carbon ? '20' : '15', height: carbon ? '20' : '15' },
    windowsArea,
    desktopIcons,
    tile: {
      gap: '4',
      padding: '6 2 6',
      radius: apple ? '6' : material ? '12' : carbon ? '0' : '4',
      align: 'center',
      width: '80',
      hoverBackground: 'rgba(255,255,255,0.14)',
      pressedBackground: 'rgba(255,255,255,0.08)',
    },
    tileIcon: { width: apple ? '48' : '40', height: apple ? '48' : '40' },
    tileName: text('12', '#ffffff', { textAlign: 'center', textShadow: '0 1 3 rgba(0,0,0,0.85)' }),
    dockArea,
    taskbar,
    taskSpacer: apple || carbon ? hidden : { flex: '1' },
    taskRight: apple || carbon ? hidden : { flex: '1', dir: 'h', justify: 'end', align: 'center', padding: '0 12 0 0' },
    taskClockBox: material
      ? { gap: '0', align: 'end', padding: '4 12', radius: '16', background: dark ? '#36343b' : '#e6e0e9', ...hover }
      : { gap: '0', align: 'end', padding: '4 10', radius: '4', ...hover },
    taskClock: text('12', c.fg1),
    taskApps: { dir: carbon ? 'v' : 'h', align: 'center', gap: apple ? '2' : carbon ? '0' : '4' },
    separator: apple
      ? { width: '1', height: '40', margin: '0 4', background: dark ? 'rgba(255,255,255,0.2)' : 'rgba(0,0,0,0.15)' }
      : carbon
        ? { width: '24', height: '1', margin: '4 0', background: stroke }
        : hidden,
    dock,
    dockIcon: { width: iconSize, height: iconSize },
    dockPill: {
      width: '4',
      height: apple || material ? '4' : carbon ? '2' : '3',
      radius: carbon ? '0' : '2',
      background: 'rgba(0,0,0,0)',
    },
    startMenuArea,
    startMenu,
    menuBody: { padding: apple ? '22 26 16' : material ? '24 28 16' : carbon ? '16' : '28 32 20', gap: '16' },
    menuSearch,
    menuTitle: text('14', c.fg1, { fontWeight: 'bold', flex: '1' }),
    menuHint: text('12', c.fg3),
    menuApps: { dir: 'h', wrap: 'wrap', gap: '4', padding: '0 0 6' },
    menuTile: {
      gap: '6',
      padding: '10 2 8',
      radius: apple ? '10' : material ? '16' : carbon ? '0' : '4',
      align: 'center',
      width: apple ? '96' : carbon ? '104' : '88',
      ...hover,
    },
    menuIcon: { width: apple ? '52' : material ? '44' : '32', height: apple ? '52' : material ? '44' : '32' },
    menuName: text('12', c.fg1, { textAlign: 'center' }),
    menuFooter: {
      dir: 'h',
      align: 'center',
      gap: '10',
      padding: apple ? '10 26' : material ? '12 28' : carbon ? '8 16' : '12 32',
      background: carbon ? (dark ? '#393939' : '#f4f4f4') : dark ? 'rgba(0,0,0,0.18)' : 'rgba(0,0,0,0.04)',
    },
    avatar: {
      width: '32',
      height: '32',
      radius: carbon ? '0' : '16',
      background: c.accentBg,
      align: 'center',
      justify: 'center',
    },
    avatarText: text('14', c.onAccent, { fontWeight: 'bold' }),
    userName: text(apple ? '13' : '14', c.fg1, { flex: '1' }),
    powerButton: {
      width: carbon ? '40' : '36',
      height: carbon ? '40' : '36',
      padding: '0',
      radius: apple ? '8' : material ? '18' : carbon ? '0' : '4',
      fontSize: '16',
      fontFamily: font,
      color: c.fg1,
      background: 'rgba(0,0,0,0)',
      ...hover,
    },
    toast: {
      itemBackground: carbon
        ? dark
          ? '#393939'
          : '#161616'
        : material
          ? dark
            ? '#e6e0e9'
            : '#322f35'
          : dark
            ? 'rgba(44,44,46,0.96)'
            : 'rgba(255,255,255,0.97)',
      accent: c.accent,
      color: carbon ? (dark ? '#f4f4f4' : '#f4f4f4') : material ? (dark ? '#322f35' : '#f5eff7') : c.fg1,
      fontSize: '14',
    },
  };

  // ───────── 分段選擇（設定） ─────────
  const segment: Theme['segment'] = apple
    ? {
        container: { gap: '2', padding: '2', radius: '7', background: c.subtleHover },
        item: { padding: '3 12', radius: '5', fontSize: '13' },
        selected: { background: c.accentBg, color: c.onAccent, hover: c.accentHover },
        idle: { background: 'rgba(0,0,0,0)', color: c.fg1, hover: c.controlHover, border: '0' },
      }
    : material
      ? {
          container: { gap: '0', padding: '0', radius: '20', border: `1 ${c.inputStroke}` },
          item: { padding: '6 14', radius: '19', fontSize: '14' },
          selected: { background: c.control, color: c.fg1, hover: c.controlHover },
          idle: { background: 'rgba(0,0,0,0)', color: c.fg1, hover: c.subtleHover, border: '0' },
        }
      : carbon
        ? {
            container: { gap: '0', padding: '0', radius: '0', border: `1 ${dark ? '#6f6f6f' : '#8d8d8d'}` },
            item: { padding: '7 14', radius: '0', fontSize: '14' },
            selected: {
              background: dark ? '#f4f4f4' : '#161616',
              color: dark ? '#161616' : '#ffffff',
              hover: dark ? '#e0e0e0' : '#393939',
            },
            idle: { background: 'rgba(0,0,0,0)', color: c.fg2, hover: c.subtleHover, border: '0' },
          }
        : {
            container: { gap: '4', padding: '0', radius: '0', background: 'rgba(0,0,0,0)' },
            item: { padding: '5 12', radius: '4', fontSize: '14' },
            selected: { background: c.accentBg, color: c.onAccent, hover: c.accentHover },
            idle: { background: c.control, color: c.fg1, hover: c.controlHover, border: c.controlStroke },
          };

  return {
    design,
    mode,
    font,
    colors: c,
    radius: {
      control: apple ? '6' : material ? '20' : carbon ? '0' : '4',
      card: apple ? '10' : material ? '16' : carbon ? '0' : '4',
    },
    window,
    webRadius: apple ? '11' : fluent ? '7' : material ? '16' : '0',
    appBackground: apple
      ? dark
        ? '#242426'
        : '#f5f5f7'
      : fluent
        ? dark
          ? '#202020'
          : '#f3f3f3'
        : material
          ? dark
            ? '#211f26'
            : '#f3edf7'
          : dark
            ? '#161616'
            : '#ffffff',
    styles,
    dockMark: apple
      ? { activeWidth: '4', width: '4', active: c.fg1, open: c.fg2 }
      : material
        ? { activeWidth: '12', width: '4', active: c.accent, open: c.fg3 }
        : carbon
          ? { activeWidth: '20', width: '8', active: c.accentBg, open: c.fg3 }
          : { activeWidth: '16', width: '6', active: c.accent, open: dark ? '#adadad' : '#8a8a8a' },
    bodyPadding: {
      web: apple || material ? '0' : '0 1 1',
      native: apple ? '4 20 20' : material ? '4 20 20' : '8 20 20',
    },
    segment,
  };
}

/** 自訂強調色的選項（設定裡選；null 是設計系統原本的） */
export const ACCENTS = ['#0a84ff', '#30b158', '#ff9f0a', '#ff375f', '#bf5af2', '#5e5ce6', '#64748b'] as const;

/**
 * 兩個 #rrggbb 顏色混合
 * @param a 顏色
 * @param b 顏色
 * @param k b 的比例（0～1）
 */
export function mixHex(a: string, b: string, k: number): string {
  const p = (h: string) => [1, 3, 5].map((i) => Number.parseInt(h.slice(i, i + 2), 16));
  const x = p(a);
  const y = p(b);
  return `#${x
    .map((v, i) =>
      Math.round(v + (y[i] - v) * k)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

/** 目前的主題（applyTheme 會換掉） */
let current: Theme = buildTheme('apple', 'dark');
/** 主題換了之後呼叫 */
const listeners = new Set<(t: Theme) => void>();

/** 目前的主題 */
export const theme = (): Theme => current;

/**
 * 主題換了之後呼叫（視窗、外殼、內建的應用程式用）
 * @param fn 處理函式
 */
export function onTheme(fn: (t: Theme) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * 換主題：通知所有監聽的（介面樣式由 main.ts 套用）
 * @param t 新的主題
 */
export function setTheme(t: Theme): void {
  current = t;
  for (const fn of [...listeners]) fn(t);
}

/** 跟著系統時的淺色／深色 */
export function resolveMode(setting: ModeSetting): Mode {
  if (setting !== 'auto') return setting;
  return typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}
