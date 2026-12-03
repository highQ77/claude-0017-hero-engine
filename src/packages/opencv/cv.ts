/**
 * 靜態 import opencv.js，包在物件裡傳出去（套件 @engine/packages/opencv 用動態 import 載入這個檔案）。
 *
 * 為什麼不直接 import('@techstark/opencv-js')：cv 是 CommonJS 的 module.exports，身上有 emscripten 的 then。
 * 打包工具（Vite 開發伺服器、vitest）動態 import CommonJS 時會把 module.exports 的屬性展開到模組上，
 * 模組有 then 就被當成 Promise，而 cv.then 又傳回 cv 自己，await 會一直解析下去、永遠等不到。
 * 靜態 import 只拿 default，不會被 await；這個檔案的模組只匯出 box，沒有 then。
 */
import cv from '@techstark/opencv-js';

/** opencv.js 的 cv（還沒等 WebAssembly 初始化） */
export const box = { cv: cv as unknown };
