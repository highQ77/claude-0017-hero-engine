/**
 * OpenCV 套件：在遊戲裡使用 opencv.js（電腦視覺：影像處理、輪廓、背景相減、光流、特徵比對、物件偵測…）。
 *
 * opencv.js 來自 npm 套件 @techstark/opencv-js（OpenCV 4.10.0 官方的 opencv.js，約 10 MB 的 WebAssembly）。
 * 檔案很大，所以不在 import 這個套件時載入，而是安裝時（或第一次呼叫 loadOpenCV）才動態載入，
 * 發布時也會分成獨立的檔案，沒用到的遊戲不會下載。載入一次之後全部共用同一份。
 *
 * 安裝：
 *   import opencv, { OpenCVKey } from '@engine/packages/opencv';
 *   await new PluginManager(engine, { api: engineApi }).install(opencv);
 *   const cv = world.getResource(OpenCVKey)!;
 *
 * 不經過套件管理也可以直接載入：
 *   import { loadOpenCV } from '@engine/packages/opencv';
 *   const cv = await loadOpenCV();
 *
 * 用法和 OpenCV 官方的 opencv.js 教學一樣（cv.imread、cv.Mat、cv.cvtColor…），
 * cv.Mat 等物件用完要呼叫 .delete() 釋放 WebAssembly 的記憶體。
 *
 * 這個套件不使用引擎的類別，可以獨立發布。
 */
import { define } from '../ecs';
import type { PluginContext } from '../plugins/PluginManager';
import { define as pluginApi } from '../plugins';

/** opencv.js 的 cv 物件（型別來自 @techstark/opencv-js） */
export type OpenCV = typeof import('@techstark/opencv-js');

/** 取得 cv：world.getResource(OpenCVKey)（安裝 opencv 套件後才有） */
export const OpenCVKey = define.resource<OpenCV>('OpenCV');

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
  // 經過 ./opencv/cv.ts 載入（見那個檔案的說明）；動態 import：發布時分成獨立的檔案
  const { box } = await import('./opencv/cv');
  const cv = box.cv as Record<string, unknown>;
  await waitRuntime(cv);
  return cv as unknown as OpenCV;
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

/** 套件：安裝時載入 opencv.js，cv 放在資源 OpenCVKey */
export default pluginApi.plugin({
  name: 'opencv',
  version: '1.0.0',
  requires: ['ecs'],
  description: '載入 opencv.js（OpenCV 4.10 電腦視覺），用 world.getResource(OpenCVKey) 取得 cv',
  async setup(ctx: PluginContext) {
    ctx.setResource(OpenCVKey, await loadOpenCV());
  },
});
