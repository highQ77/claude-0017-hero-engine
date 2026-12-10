/**
 * model 模式的影像處理（liteVision.ts，不用 opencv）和 opencv 版本（vision.ts）比對：同樣的畫面、人像遮罩，結果要幾乎一樣
 */
import { describe, expect, test, vi } from 'vitest';
import { loadOpenCV } from '../src/packages/opencv';
import type { CV, Mat } from '../src/packages/camkit/cv';
import { BinaryMorph, ellipseKernel, LiteVision } from '../src/packages/camkit/liteVision';
import { Vision } from '../src/packages/camkit/vision';
import { DEFAULT_THRESHOLDS } from '../src/packages/camkit/defaults';
import { renderSampleFrame, renderSamplePerson } from '../src/packages/camkit/sample';

// vitest 用 node 的 require 載入 opencv.js（見 tests/opencv.test.ts）
vi.mock('@techstark/opencv-js', async () => {
  const nodeModule = 'node:module';
  const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
    createRequire(url: string): (id: string) => unknown;
  };
  return { default: createRequire(import.meta.url)('@techstark/opencv-js') };
});

const W = 320;
const H = 240;

/** 固定種子的亂數 */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('liteVision：形態學和 opencv 一樣', () => {
  test('橢圓的結構元素', async () => {
    const cv = (await loadOpenCV()) as unknown as CV;
    for (const size of [3, 5, 7, 9, 11, 15]) {
      const m = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(size, size));
      const k = ellipseKernel(size);
      const r = (size - 1) / 2;
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++)
          expect(m.data[y * size + x] ? 1 : 0).toBe(k[y] >= 0 && Math.abs(x - r) <= k[y] ? 1 : 0);
      m.delete();
    }
  });

  test('膨脹、侵蝕（亂數的遮罩，包含邊緣）完全一樣', async () => {
    const cv = (await loadOpenCV()) as unknown as CV;
    const rnd = rng(7);
    const src = new Uint8Array(W * H).map(() => (rnd() < 0.3 ? 255 : 0));
    const morph = new BinaryMorph(W, H);
    const a = cv.matFromArray(H, W, cv.CV_8UC1, Array.from(src));
    const b = new cv.Mat();
    const anchor = new cv.Point(-1, -1);
    const same = (x: Uint8Array, y: Uint8Array) => x.length === y.length && x.every((v, i) => v === y[i]);
    const outside = cv.morphologyDefaultBorderValue();
    for (const size of [3, 5, 7]) {
      const k = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(size, size));
      const out = new Uint8Array(W * H);
      cv.dilate(a, b, k, anchor, 1, cv.BORDER_CONSTANT, outside);
      morph.dilate(src, out, ellipseKernel(size));
      expect(same(out, b.data as Uint8Array)).toBe(true);
      cv.erode(a, b, k, anchor, 1, cv.BORDER_CONSTANT, outside);
      morph.erode(src, out, ellipseKernel(size));
      expect(same(out, b.data as Uint8Array)).toBe(true);
      k.delete();
    }
    a.delete();
    b.delete();
  });
});

describe('liteVision：和 vision.ts（opencv）的結果比對', () => {
  test('範例影片的畫面與人像遮罩（加上雜點、破洞）：剪影、最大區塊、移動、按鈕都差不多', async () => {
    const cv = (await loadOpenCV()) as unknown as CV;
    const full = new cv.Mat();
    const person = new cv.Mat();
    const small = new cv.Mat();
    const flipped = new cv.Mat();
    const gray = new cv.Mat();
    const maskSmall = new cv.Mat();
    const maskFlip = new cv.Mat();
    const mat: Mat = new cv.Mat(H, W, cv.CV_8UC4);
    const vision = new Vision(cv, W, H, 0);
    const lite = new LiteVision(W, H);
    const rnd = rng(3);
    const th = DEFAULT_THRESHOLDS;
    let compared = 0;
    let motions = 0;
    try {
      for (let i = 0; i < 90; i++) {
        const t = 2 + i * 0.1;
        // 畫面：縮到處理解析度、鏡像
        renderSampleFrame(cv, full, t);
        cv.resize(full, small, new cv.Size(W, H), 0, 0, cv.INTER_AREA);
        cv.flip(small, flipped, 1);
        // 人像遮罩：只畫人、縮小、鏡像，加上雜點與破洞
        renderSamplePerson(cv, person, t);
        cv.cvtColor(person, gray, cv.COLOR_RGBA2GRAY);
        cv.resize(gray, maskSmall, new cv.Size(W, H), 0, 0, cv.INTER_NEAREST);
        cv.flip(maskSmall, maskFlip, 1);
        const mask = new Uint8Array(W * H);
        const md = maskFlip.data as Uint8Array;
        for (let p = 0; p < mask.length; p++) {
          let v = md[p] > 0 ? 255 : 0;
          if (rnd() < 0.003) v = 255 - v;
          mask[p] = v;
        }
        const rgba = (flipped.data as Uint8Array).slice(0, W * H * 4);
        (mat.data as Uint8Array).set(rgba);

        const a = vision.process(mat, th, false, { silhouette: mask, frameTime: 0.1 });
        lite.send({ data: rgba }, th, false, { compensate: false, frameTime: 0.1, silhouette: mask });
        const b = lite.take()!;

        expect(Math.abs(a.silArea - b.silArea)).toBeLessThan(0.002);
        expect(!!a.body).toBe(!!b.body);
        if (a.body && b.body) {
          compared++;
          for (const k of ['x', 'y', 'width', 'height'] as const)
            expect(Math.abs(a.box![k] - b.box![k])).toBeLessThanOrEqual(1);
          expect(Math.abs(a.bodyArea - b.bodyArea) / a.bodyArea).toBeLessThan(0.02);
          let inter = 0;
          let union = 0;
          for (let p = 0; p < W * H; p++) {
            if (a.body[p] && b.body[p]) inter++;
            if (a.body[p] || b.body[p]) union++;
          }
          expect(inter / union).toBeGreaterThan(0.99);
        }
        expect(!!a.motion).toBe(!!b.motion);
        if (a.motion && b.motion && a.motion.area > 200) {
          motions++;
          expect(Math.abs(a.motion.area - b.motion.area) / a.motion.area).toBeLessThan(0.05);
          expect(Math.abs(a.motion.x - b.motion.x)).toBeLessThan(2);
          expect(Math.abs(a.motion.y - b.motion.y)).toBeLessThan(2);
          expect(Math.abs(a.motion.sx - b.motion.sx)).toBeLessThan(2);
          expect(Math.abs(a.motion.sy - b.motion.sy)).toBeLessThan(2);
        }
        for (const shape of [
          { kind: 'circle' as const, cx: 100, cy: 60, w: 50, h: 50, r: 25 },
          { kind: 'rect' as const, cx: 220, cy: 120, w: 60, h: 40, r: 0 },
        ]) {
          const ma = vision.measure(shape);
          const mb = lite.measure('b', shape);
          expect(Math.abs(ma.overlap - mb.overlap)).toBeLessThan(0.03);
          expect(Math.abs(ma.change - mb.change)).toBeLessThan(0.05);
        }
      }
    } finally {
      for (const m of [full, person, small, flipped, gray, maskSmall, maskFlip, mat]) m.delete();
      vision.delete();
    }
    expect(compared).toBeGreaterThan(80);
    expect(motions).toBeGreaterThan(20);
  });
});
