/**
 * 載入 opencv.js（套件 @engine/packages/opencv 與 camkit 共用；Web Worker 裡也能用：不依賴 ECS、套件管理）。
 *
 * 瀏覽器裡主執行緒和 Worker 載入「同一個檔案」（opencv.js 原本的 UMD 檔，?url 跟著專案發布）：
 * 主執行緒用 <script>，Worker 用 fetch 後執行（module Worker 沒有 importScripts）。網址一樣，瀏覽器的快取只下載一次；
 * 如果打包成 ES 模組，主執行緒和 Worker 是分開打包的，會各有一份約 10 MB 的檔案。
 * 測試（Node，沒有 DOM）用 import（./cv.ts）。
 */
import opencvUrl from '@techstark/opencv-js/dist/opencv.js?url';

/** opencv.js 的 cv 物件（型別來自 @techstark/opencv-js） */
export type OpenCV = typeof import('@techstark/opencv-js');

/** 載入中或已經載入的 cv（全部共用一份） */
let loading: Promise<OpenCV> | null = null;

/**
 * 載入 opencv.js，等 WebAssembly 初始化完成後傳回 cv。第一次呼叫才下載，之後傳回同一個 cv。
 * 載入失敗（例如網路斷線）時丟出錯誤，下次呼叫會重新載入。
 * @returns cv 物件
 */
export function loadOpenCV(): Promise<OpenCV> {
  loading ??= importOpenCV().catch((err: unknown) => {
    loading = null;
    throw err;
  });
  return loading;
}

async function importOpenCV(): Promise<OpenCV> {
  let cv: Record<string, unknown>;
  if (import.meta.env.VITEST) {
    // 測試：經過 ./cv.ts 載入（見那個檔案的說明）；打包時整段拿掉
    const { box } = await import('./cv');
    cv = box.cv as Record<string, unknown>;
  } else if (typeof document !== 'undefined') cv = (await loadByScript()).cv;
  else cv = (await loadByFetch()).cv;
  await waitRuntime(cv);
  return cv as unknown as OpenCV;
}

/**
 * cv 有 then（emscripten 的模組），不能直接交給 Promise（resolve(cv)、async 函式 return cv）：
 * Promise 會呼叫 cv.then，它又把 cv 交回來，一直重複、主執行緒卡死。所以包在 { cv } 裡傳。
 */
interface CvBox {
  cv: Record<string, unknown>;
}

/** 主執行緒：<script> 載入，opencv.js 把 cv 放在 window.cv */
function loadByScript(): Promise<CvBox> {
  const g = globalThis as { cv?: Record<string, unknown> };
  if (g.cv && typeof g.cv === 'object' && 'Mat' in g.cv) return Promise.resolve({ cv: g.cv });
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = opencvUrl;
    script.async = true;
    script.onload = () => (g.cv ? resolve({ cv: g.cv }) : reject(new Error('opencv.js 載入後找不到 cv')));
    script.onerror = () => reject(new Error(`opencv.js 下載失敗：${opencvUrl}`));
    document.head.append(script);
  });
}

/** Worker：下載後當成 CommonJS 執行（opencv.js 有 module.exports 時把 cv 放在那裡） */
async function loadByFetch(): Promise<CvBox> {
  const url = new URL(opencvUrl, (globalThis as { location?: { href: string } }).location?.href).href;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`opencv.js 下載失敗：${url}（HTTP ${res.status}）`);
  const mod: { exports: Record<string, unknown> } = { exports: {} };
  new Function('module', 'exports', await res.text())(mod, mod.exports);
  return { cv: mod.exports };
}

/**
 * 等 WebAssembly 初始化完成。
 * cv 本身有 then（emscripten 的模組），直接 await 會一直解析自己而卡住，所以把 then 拿掉，改用 onRuntimeInitialized。
 */
function waitRuntime(cv: Record<string, unknown>): Promise<void> {
  if (typeof cv.Mat === 'function') {
    delete cv.then;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const prev = cv.onRuntimeInitialized as (() => void) | undefined;
    cv.onRuntimeInitialized = () => {
      prev?.();
      delete cv.then;
      resolve();
    };
  });
}
