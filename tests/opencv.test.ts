import { afterEach, describe, expect, test, vi } from 'vitest';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { PluginManager } from '../src/plugins';
import opencv, { loadOpenCV, OpenCVKey } from '../src/packages/opencv';
import { fakeScheduler } from './helpers';

// vitest 會把 CommonJS 的 module.exports（cv，身上有 emscripten 的 then）的屬性展開到模組上再 await，
// 連靜態 import 也是，會一直解析下去（見 src/packages/opencv/cv.ts）。這裡用 node 的 require 載入，模組只給 default。
vi.mock('@techstark/opencv-js', async () => {
  const nodeModule = 'node:module'; // 用變數：型別檢查不去找 node 的型別宣告
  const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
    createRequire(url: string): (id: string) => unknown;
  };
  return { default: createRequire(import.meta.url)('@techstark/opencv-js') };
});

let plugins: PluginManager | null = null;
afterEach(async () => {
  await plugins?.uninstall('opencv');
  plugins = null;
});

describe('OpenCV 套件（opencv.js）', () => {
  test('loadOpenCV 等 WebAssembly 初始化完成，傳回可以用的 cv；再呼叫是同一個', async () => {
    const cv = await loadOpenCV();
    expect(typeof cv.Mat).toBe('function');
    // 拿掉了 emscripten 的 then：await cv 不會卡住
    expect('then' in cv).toBe(false);
    expect(await loadOpenCV()).toBe(cv);
    expect(cv.getBuildInformation()).toContain('4.10.0');
  }, 30_000);

  test('影像處理：灰階、二值化、找輪廓', async () => {
    const cv = await loadOpenCV();
    // 20×20 的黑底，中間 8×8 的白色方塊
    const rgba = new Uint8Array(20 * 20 * 4);
    for (let y = 0; y < 20; y++)
      for (let x = 0; x < 20; x++) {
        const v = x >= 6 && x < 14 && y >= 6 && y < 14 ? 255 : 0;
        rgba.set([v, v, v, 255], (y * 20 + x) * 4);
      }
    const src = cv.matFromArray(20, 20, cv.CV_8UC4, Array.from(rgba));
    const gray = new cv.Mat();
    const bin = new cv.Mat();
    const contours = new cv.MatVector();
    const hierarchy = new cv.Mat();
    try {
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
      cv.threshold(gray, bin, 128, 255, cv.THRESH_BINARY);
      expect(cv.countNonZero(bin)).toBe(64);
      cv.findContours(bin, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
      expect(contours.size()).toBe(1);
      const r = cv.boundingRect(contours.get(0));
      expect([r.x, r.y, r.width, r.height]).toEqual([6, 6, 8, 8]);
    } finally {
      for (const m of [src, gray, bin, contours, hierarchy]) m.delete();
    }
  }, 30_000);

  test('安裝套件後 cv 在資源 OpenCVKey，移除套件後拿掉', async () => {
    const ecs = new EcsPlugin();
    const engine = new Engine({ scheduler: fakeScheduler().scheduler, pauseOnHidden: false }).use(ecs);
    plugins = new PluginManager(engine, { api: {} });
    await plugins.install(opencv);
    expect(ecs.world.getResource(OpenCVKey)).toBe(await loadOpenCV());
    await plugins.uninstall('opencv');
    plugins = null;
    expect(ecs.world.getResource(OpenCVKey)).toBeUndefined();
  }, 30_000);
});
