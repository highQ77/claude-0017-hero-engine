/**
 * 應用程式清單：桌面圖示、開始選單、工作列都依這份清單建立。
 * - url：網頁應用程式（放在 public/apps/<id>/，用 <UIWeb> 的 iframe 顯示）
 * - native：直接用引擎的介面畫的應用程式（拿到視窗的內容區，自己加元件）
 */
import type { UI2D, UIElement } from '@engine/ui2d';

/** 一個應用程式 */
export interface AppDef {
  /** 唯一的 id（也是存視窗位置的名稱） */
  id: string;
  /** 名稱 */
  name: string;
  /** 圖示（圖片網址，相對於網站根目錄；public/icons/） */
  icon: string;
  /** 搜尋用的關鍵字（名稱以外） */
  keywords?: string;
  /** 網頁應用程式的網址（相對於網站根目錄） */
  url?: string;
  /** 用引擎介面畫的應用程式：在視窗的內容區建立元件 */
  native?: (body: UIElement, ui: UI2D) => void;
  /** 預設的視窗大小 */
  width: number;
  /** 預設的視窗高度 */
  height: number;
  /** 可以改變大小（預設 true） */
  resizable?: boolean;
}

/** 網頁應用程式的網址：以目前頁面為準（不受介面檔位置影響） */
export const appUrl = (path: string): string => new URL(path, location.href).href;

/** 內建的應用程式（native 的部分在 main.ts 補上：需要引擎的物件） */
export const APPS: AppDef[] = [
  {
    id: 'notes',
    name: '記事本',
    icon: 'icons/notes.svg',
    keywords: 'notes 文字 筆記',
    url: 'apps/notes/index.html',
    width: 640,
    height: 440,
  },
  {
    id: 'calc',
    name: '計算機',
    icon: 'icons/calc.svg',
    keywords: 'calculator 計算',
    url: 'apps/calc/index.html',
    width: 320,
    height: 460,
  },
  {
    id: 'paint',
    name: '小畫家',
    icon: 'icons/paint.svg',
    keywords: 'paint 繪圖 畫',
    url: 'apps/paint/index.html',
    width: 640,
    height: 480,
  },
  {
    id: 'video',
    name: '影片',
    icon: 'icons/video.svg',
    keywords: 'video youtube 播放',
    url: 'apps/video/index.html',
    width: 720,
    height: 470,
  },
  {
    id: 'browser',
    name: '瀏覽器',
    icon: 'icons/browser.svg',
    keywords: 'browser 網頁 網址 上網 搜尋 維基百科',
    url: 'apps/browser/index.html',
    width: 900,
    height: 600,
  },
  {
    id: 'files',
    name: '檔案',
    icon: 'icons/files.svg',
    keywords: 'files 檔案 資料夾 文件 圖片 上傳',
    url: 'apps/files/index.html',
    width: 680,
    height: 440,
  },
  {
    id: 'games',
    name: '遊戲中心',
    icon: 'icons/games.svg',
    keywords: 'games 遊戲 玩',
    url: 'apps/games/index.html',
    width: 800,
    height: 540,
  },
  {
    id: 'settings',
    name: '設定',
    icon: 'icons/settings.svg',
    keywords: 'settings 桌布 主題 毛玻璃 全螢幕',
    width: 600,
    height: 600,
    resizable: true,
  },
  {
    id: 'about',
    name: '關於本機',
    icon: 'icons/about.svg',
    keywords: 'about 系統 版本',
    width: 460,
    height: 360,
    resizable: false,
  },
];

/**
 * 依 id 找應用程式
 * @param id 應用程式的 id
 */
export const appById = (id: string): AppDef | undefined => APPS.find((a) => a.id === id);

/**
 * 搜尋：名稱或關鍵字包含輸入的字（不分大小寫）
 * @param query 輸入的字
 */
export function searchApps(query: string): AppDef[] {
  const q = query.trim().toLowerCase();
  if (!q) return APPS;
  return APPS.filter((a) => `${a.name} ${a.keywords ?? ''}`.toLowerCase().includes(q));
}
