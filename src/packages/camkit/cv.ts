/**
 * camkit 內部使用的 opencv.js 型別（只有 vision.ts、sample.ts、source.ts 用到，套件的公開 API 不出現 opencv）。
 * @techstark/opencv-js 的型別宣告缺少 BackgroundSubtractorMOG2 等幾個類別，這裡補上用到的部分。
 */
import type { OpenCV } from '../opencv';

/** opencv.js 的 Mat */
export type Mat = InstanceType<OpenCV['Mat']>;

/** 背景相減（MOG2） */
export interface BackgroundSubtractor {
  apply(src: Mat, mask: Mat, learningRate: number): void;
  getBackgroundImage(dst: Mat): void;
  delete(): void;
}

/** cv 物件（加上型別宣告缺少的部分） */
export type CV = OpenCV & {
  BackgroundSubtractorMOG2: new (history: number, varThreshold: number, detectShadows: boolean) => BackgroundSubtractor;
};
