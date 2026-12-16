import { describe, expect, test } from 'vitest';
import { identityLut, lutFromStrip, lutToStrip, parseCube, stringifyCube } from '../src/postfx/lut';
import { sampleLut } from '../src/postfx/lutSample';
import { bakeGradeToLut, gradeFeatures, gradePixel, splitTint, whiteBalanceCoeffs } from '../src/postfx/grade';
import { defaultPostFxSettings } from '../src/postfx/settings';

const close = (a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-4) => {
  expect(a.length).toBe(b.length);
  for (let i = 0; i < a.length; i++) expect(Math.abs(a[i] - b[i])).toBeLessThan(eps);
};

describe('LUT', () => {
  test('.cube 讀寫來回一樣；DOMAIN 換算成 0~1；錯誤說明哪一行', () => {
    const lut = identityLut(4);
    const back = parseCube(stringifyCube(lut, '測試'));
    expect(back.size).toBe(4);
    expect(back.title).toBe('測試');
    close(back.data, lut.data);
    const scaled = parseCube(
      `LUT_3D_SIZE 2\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 2 2 2\n${Array(8).fill('2 0 1').join('\n')}\n`,
    );
    close(scaled.data.slice(0, 3), [1, 0, 0.5]);
    expect(() => parseCube('LUT_3D_SIZE 2\n0 0\n')).toThrow(/第 2 行/);
    expect(() => parseCube('LUT_1D_SIZE 16\n')).toThrow(/1D/);
    expect(() => parseCube('LUT_3D_SIZE 2\n0 0 0\n')).toThrow(/要有 8 筆/);
  });

  test('PNG 條：橫排、直排、上下顛倒；寫出來再讀回一樣', () => {
    const lut = identityLut(8);
    const strip = lutToStrip(lut);
    expect([strip.width, strip.height]).toEqual([64, 8]);
    // 左上角黑色，第 1 格往右紅色增加、往下綠色增加
    expect([...strip.data.slice(0, 3)]).toEqual([0, 0, 0]);
    const p = (x: number, y: number) => [...strip.data.slice((y * 64 + x) * 4, (y * 64 + x) * 4 + 3)];
    expect(p(7, 0)).toEqual([255, 0, 0]);
    expect(p(0, 7)).toEqual([0, 255, 0]);
    expect(p(56, 0)).toEqual([0, 0, 255]);
    close(lutFromStrip(strip.data, 64, 8).data, lut.data, 0.003);
    // 直排
    const vert = new Uint8Array(8 * 64 * 4);
    for (let b = 0; b < 8; b++)
      for (let g = 0; g < 8; g++)
        for (let r = 0; r < 8; r++)
          vert.set(
            strip.data.subarray((g * 64 + b * 8 + r) * 4, (g * 64 + b * 8 + r) * 4 + 4),
            ((b * 8 + g) * 8 + r) * 4,
          );
    close(lutFromStrip(vert, 8, 64).data, lut.data, 0.003);
    // 綠色往上增加的檔案
    const flipped = lutFromStrip(strip.data, 64, 8, { flipY: true });
    expect(sampleLut(flipped, 0, 0, 0)[1]).toBeCloseTo(1, 2);
    expect(() => lutFromStrip(new Uint8Array(4 * 100), 10, 10)).toThrow(/不是 LUT 圖/);
  });

  test('取樣是三線性內插；單位 LUT 取到自己', () => {
    const lut = identityLut(5);
    close(sampleLut(lut, 0.33, 0.71, 0.12), [0.33, 0.71, 0.12], 1e-6);
  });
});

describe('調色（CPU 版，和著色器同一套公式）', () => {
  test('預設值不改變顏色；用到的部分才有旗標', () => {
    const c = defaultPostFxSettings().color;
    c.enabled = true;
    expect(gradeFeatures(c, false)).toBe('');
    close(gradePixel([0.2, 0.5, 0.8], c), [0.2, 0.5, 0.8], 1e-6);
    c.temperature = 0.2;
    c.gamma = [1.1, 1, 1];
    c.splitHighlights = '#ff8800';
    c.vibrance = 0.3;
    expect(gradeFeatures(c, true)).toBe('wlsht');
    c.enabled = false;
    expect(gradeFeatures(c, true)).toBe('t');
  });

  test('白平衡：中性時係數是 1；偏暖時紅色比藍色多；洋紅時綠色變少', () => {
    close(whiteBalanceCoeffs(0, 0), [1, 1, 1], 0.02);
    const c = defaultPostFxSettings().color;
    c.enabled = true;
    c.temperature = 0.6;
    const warm = gradePixel([0.5, 0.5, 0.5], c);
    expect(warm[0]).toBeGreaterThan(warm[2]);
    c.temperature = 0;
    c.magenta = 0.6;
    const m = gradePixel([0.5, 0.5, 0.5], c);
    expect(m[1]).toBeLessThan(m[0]);
  });

  test('分離色調只看色相：白色 = 不變；亮度維持差不多', () => {
    expect(splitTint('#ffffff')).toEqual([1, 1, 1]);
    const t = splitTint('#3366ff');
    expect(t[2]).toBeGreaterThan(t[0]);
    expect(t[0] * 0.2126 + t[1] * 0.7152 + t[2] * 0.0722).toBeCloseTo(1, 1);
  });

  test('陰影／中間調／亮部、色相旋轉 360 度回到原樣', () => {
    const c = defaultPostFxSettings().color;
    c.enabled = true;
    c.gain = [2, 1, 1];
    expect(gradePixel([0.25, 0.25, 0.25], c)[0]).toBeCloseTo(0.5, 5);
    c.gain = [1, 1, 1];
    c.lift = [0.5, 0, 0];
    expect(gradePixel([0, 0, 0], c)[0]).toBeCloseTo(0.5, 5);
    c.lift = [0, 0, 0];
    c.hueShift = 360;
    close(gradePixel([0.2, 0.5, 0.8], c), [0.2, 0.5, 0.8], 1e-5);
    c.hueShift = 120;
    const r = gradePixel([1, 0, 0], c);
    expect(r[1]).toBeGreaterThan(0.9); // 紅 → 綠
  });

  test('烘焙：沒有調色時是單位 LUT；套用烘焙出來的 LUT 和直接調色一樣', () => {
    const c = defaultPostFxSettings().color;
    close(bakeGradeToLut(c, 8).data, identityLut(8).data, 1e-6);
    c.enabled = true;
    c.contrast = 1.1;
    c.saturation = 0.8;
    c.temperature = -0.3;
    // 取中間的顏色（調完不會碰到 0、1 被夾住的轉折，LUT 的內插才會準）
    const baked = bakeGradeToLut(c, 33);
    const direct = gradePixel([0.4, 0.55, 0.45], c);
    const viaLut = gradePixel([0.4, 0.55, 0.45], defaultPostFxSettings().color, { data: baked, intensity: 1 });
    close(viaLut, direct, 0.01);
    // 強度 0 等於沒套
    close(
      gradePixel([0.3, 0.6, 0.2], defaultPostFxSettings().color, { data: baked, intensity: 0 }),
      [0.3, 0.6, 0.2],
      1e-6,
    );
  });
});

/** src/postfx 的原始碼（路徑 → 內容） */
const POSTFX_SOURCES = import.meta.glob<string>('../src/postfx/*.ts', {
  query: '?raw',
  import: 'default',
  eager: true,
});

describe('沒用 LUT 的遊戲不包含讀取 LUT 的程式', () => {
  test('後製的其他檔案只用 import type 或動態 import 引用 lut.ts（index.ts 的匯出由打包工具去掉）', () => {
    const offenders: string[] = [];
    for (const [path, text] of Object.entries(POSTFX_SOURCES)) {
      if (path.endsWith('/lut.ts') || path.endsWith('/index.ts')) continue;
      for (const m of text.matchAll(/^import\s+(?!type\b)[^;]*?from\s+'\.\/lut';/gm))
        offenders.push(`${path}：${m[0]}`);
    }
    expect(offenders).toEqual([]);
  });
});
