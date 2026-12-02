import { describe, expect, test } from 'vitest';
import { drawNineSlice } from '../src/ui2d/UIPainter';

describe('九宮格：來源座標', () => {
  const run = (img: object, size: { width: number; height: number }) => {
    const calls: number[][] = [];
    const ctx = { drawImage: (_i: unknown, ...a: number[]) => calls.push(a) };
    drawNineSlice(ctx as never, img as CanvasImageSource, size, '16', undefined, 0, 0, 200, 40);
    return calls;
  };

  test('一般圖片：bgSlice 是圖片像素', () => {
    const calls = run({ width: 48, height: 48 }, { width: 48, height: 48 });
    expect(calls[0]).toEqual([0, 0, 16, 16, 0, 0, 16, 16]); // 左上角
  });

  test('點陣化成 2 倍的 SVG：bgSlice 仍以 SVG 的大小計算，來源座標換成點陣圖像素', () => {
    const calls = run({ width: 96, height: 96 }, { width: 48, height: 48 });
    expect(calls[0]).toEqual([0, 0, 32, 32, 0, 0, 16, 16]); // 左上角：SVG 的 16 像素 = 點陣圖 32 像素
    expect(calls[calls.length - 1]).toEqual([64, 64, 32, 32, 184, 24, 16, 16]); // 右下角
  });
});
