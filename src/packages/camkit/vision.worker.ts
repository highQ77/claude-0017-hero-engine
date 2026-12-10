/**
 * classic 模式影像處理的 Web Worker：opencv 的背景相減、形態學、輪廓、膚色、按鈕量測（vision.ts）都在這裡做，
 * 主執行緒（遊戲的每一幀）不用等。
 *
 * 訊息（visionBackend.ts 送來 → 這裡回）：
 *   init  {}                                   → ready 或 error { message }（載入 opencv.js）
 *   setup { gen, W, H, learnTime }             → （重新）開始：新的 Vision，重新學背景；之後的結果帶著 gen
 *   frame { gen, buffer, th, wantSkin, compensate, frameTime, buttons } → frame { gen, result }
 *   close                                      → 釋放，結束 Worker
 * buffer 是畫面（W×H×4，已經鏡像）的複本，用轉移（transfer）送過來；回傳的遮罩也用轉移。
 */
import type { CV, Mat } from './cv';
import type { PxShape } from './buttons';
import type { CamKitThresholds } from './types';
import { Vision, type VisionFrame } from './vision';
import { loadOpenCV } from '../opencv/load';

/** 按鈕量出來的比例（vision.measure） */
export interface ButtonMeasure {
  overlap: number;
  change: number;
}

/** 主執行緒送來的訊息 */
export type VisionRequest =
  | { type: 'init' }
  | { type: 'setup'; gen: number; W: number; H: number; learnTime: number }
  | {
      type: 'frame';
      gen: number;
      buffer: ArrayBuffer;
      th: CamKitThresholds;
      wantSkin: boolean;
      compensate: boolean;
      frameTime: number;
      /** 要量的按鈕：[id, 範圍] */
      buttons: [string, PxShape][];
    }
  | { type: 'close' };

/** 一格的結果（body 是複本） */
export interface VisionResult {
  frame: VisionFrame;
  /** 按鈕 id → 量出來的比例 */
  measures: [string, ButtonMeasure][];
}

/** 回給主執行緒的訊息 */
export type VisionResponse =
  | { type: 'ready' }
  | { type: 'error'; message: string }
  | { type: 'frame'; gen: number; result: VisionResult };

interface WorkerScope {
  postMessage(message: VisionResponse, transfer?: Transferable[]): void;
  addEventListener(type: 'message', fn: (e: MessageEvent<VisionRequest>) => void): void;
  close(): void;
}
const scope = self as unknown as WorkerScope;

let cv: CV | null = null;
let vision: Vision | null = null;
let mat: Mat | null = null;
let gen = -1;

function release(): void {
  vision?.delete();
  mat?.delete();
  vision = null;
  mat = null;
}

scope.addEventListener('message', async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'init') {
      cv = (await loadOpenCV()) as unknown as CV;
      scope.postMessage({ type: 'ready' });
    } else if (msg.type === 'setup') {
      if (!cv) throw new Error('opencv.js 還沒載入');
      release();
      gen = msg.gen;
      vision = new Vision(cv, msg.W, msg.H, msg.learnTime);
      mat = new cv.Mat(msg.H, msg.W, cv.CV_8UC4);
    } else if (msg.type === 'frame') {
      // 舊的一格（重新開始之前送的）：不處理
      if (msg.gen !== gen || !vision || !mat) return;
      (mat.data as Uint8Array).set(new Uint8Array(msg.buffer));
      const frame = vision.process(mat, msg.th, msg.wantSkin, { compensate: msg.compensate, frameTime: msg.frameTime });
      const v = vision;
      const measures = msg.buttons.map(([id, shape]) => [id, v.measure(shape)] as [string, ButtonMeasure]);
      // 遮罩在下一格會被覆寫：複製一份再轉移
      const body = frame.body ? frame.body.slice() : null;
      scope.postMessage(
        { type: 'frame', gen, result: { frame: { ...frame, body }, measures } },
        body ? [body.buffer] : [],
      );
    } else if (msg.type === 'close') {
      release();
      scope.close();
    }
  } catch (err) {
    scope.postMessage({ type: 'error', message: (err as Error)?.message ?? String(err) });
  }
});
