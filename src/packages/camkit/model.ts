/**
 * CamKit 的 MediaPipe 模型（身體關鍵點模型與手部模型）：用 detector: 'model'、fingers 或 handCheck 時，
 * 安裝 camkit 要加上 models: camkitModel。
 *
 *   import camkit from '@engine/packages/camkit';
 *   import camkitModel from '@engine/packages/camkit/model';
 *   await plugins.install(camkit, { source: 'camera', detector: 'model', models: camkitModel });
 *
 * 為什麼要另外 import：MediaPipe 的檔案很大（WASM 約 15 MB、姿勢模型約 5.8 MB、手部模型約 7.8 MB）。
 * 打包時只要程式裡引用到就會收進 dist/，打包工具看不出遊戲執行時會不會用到；放在另一個入口，
 * 只用 classic 模式（沒有 import 這個檔案）的遊戲打包結果裡就完全沒有 MediaPipe。
 *
 * import 了也不會馬上下載：MediaPipe 的程式與檔案在 cam.start() 真的要用到模型時才載入
 * （classic 模式、範例影片都不會下載）。
 */
import type { HandModel, PoseModel } from './mediapipe';

/** MediaPipe 模型的載入程式（camkitModel；內容是套件內部用的） */
export interface CamKitModels {
  /** 建立身體偵測器（useWorker：在 Web Worker 裡偵測） */
  pose(useWorker: boolean): Promise<PoseModel>;
  /** 建立手部偵測器（tiles：分格偵測最多幾格，0 不分格） */
  hand(useWorker: boolean, tiles: number): Promise<HandModel>;
}

/** CamKit 的 MediaPipe 模型：安裝 camkit 時傳給 models */
const camkitModel: CamKitModels = {
  pose: async (useWorker) => (await import('./mediapipe')).createPoseModel(useWorker),
  hand: async (useWorker, tiles) => (await import('./mediapipe')).createHandModel(useWorker, tiles),
};

export default camkitModel;
