/**
 * 調色的數學（CPU 版）：著色器（ColorGradeEffect）用到的係數在這裡算好再寫進 uniform；
 * 烘焙 LUT（bakeGradeToLut）用同一套公式在 CPU 上算每一格，結果和 GPU 一樣。
 *
 * 調色作用在色調映射之後（畫面上的顏色，0~1），依序：
 *   白平衡（w）→ 亮度、對比、飽和度、色調 → 陰影／中間調／亮部（l）→ 分離色調（s）→ 色相、自然飽和度（h）
 *   → LUT（t）→ 暗角
 * 括號裡的字母是「這部分有沒有用到」的旗標（gradeFeatures）：沒用到的部分不放進著色器。
 */
import { Color } from 'three';
import type { LutData } from './lut';
import { sampleLut } from './lutSample';
import type { PostFxSettings, RGBTriple } from './settings';

type ColorSettings = PostFxSettings['color'];

/** 線性 RGB → LMS（白平衡用，和 Unity 的 ColorBalance 相同） */
const LIN_2_LMS = [
  [3.90405e-1, 5.49941e-1, 8.92632e-3],
  [7.08416e-2, 9.63172e-1, 1.35775e-3],
  [2.31082e-2, 1.28021e-1, 9.36245e-1],
] as const;
/** LMS → 線性 RGB */
const LMS_2_LIN = [
  [2.85847, -1.62879, -2.4891e-2],
  [-2.10182e-1, 1.1582, 3.24281e-4],
  [-4.1812e-2, -1.18169e-1, 1.06867],
] as const;
export const WB_MATRICES = { LIN_2_LMS, LMS_2_LIN };
/** 白平衡先把畫面上的顏色轉回線性（近似 2.2 次方） */
export const DISPLAY_GAMMA = 2.2;
/** 亮度的權重（Rec.709） */
export const LUMA: RGBTriple = [0.2126, 0.7152, 0.0722];

const isNeutralTriple = (t: RGBTriple, v: number) => t[0] === v && t[1] === v && t[2] === v;
const isWhite = (c: unknown) => new Color(c as string).getHex() === 0xffffff;

/**
 * 調色用到哪些部分（旗標字串，例如 'wl'）；空字串代表只有基本的調色（亮度、對比、飽和度、色調）。
 * 旗標不同，著色器就不同（後製管線依它重建）
 * @param color 調色設定
 * @param lutReady LUT 開著而且已經載入
 * @param hold 一定要放進著色器的部分（例如 'wlsh'；中性的值算出來的顏色不變）：編輯器拖曳時不會因為經過中性值而換著色器
 */
export function gradeFeatures(color: ColorSettings, lutReady: boolean, hold = ''): string {
  let f = '';
  if (color.enabled) {
    if (hold.includes('w') || color.temperature !== 0 || color.magenta !== 0) f += 'w';
    if (
      hold.includes('l') ||
      !isNeutralTriple(color.lift, 0) ||
      !isNeutralTriple(color.gamma, 1) ||
      !isNeutralTriple(color.gain, 1)
    )
      f += 'l';
    if (hold.includes('s') || !isWhite(color.splitShadows) || !isWhite(color.splitHighlights)) f += 's';
    if (hold.includes('h') || color.hueShift !== 0 || color.vibrance !== 0) f += 'h';
  }
  if (lutReady) f += 't';
  return f;
}

/**
 * 白平衡的 LMS 係數（色溫、色偏 -1~1；和 Unity 的 White Balance 一樣，±1 對應它的 ±100）
 * @param temperature 色溫
 * @param magenta 色偏
 */
export function whiteBalanceCoeffs(temperature: number, magenta: number): RGBTriple {
  const t1 = (temperature * 100) / 65;
  const t2 = (magenta * 100) / 65;
  // 標準光源的 x，再依色偏改 y（CIE xy 色度圖）
  const x = 0.31271 - t1 * (t1 < 0 ? 0.1 : 0.05);
  const standardY = 2.87 * x - 3 * x * x - 0.27509507;
  const y = standardY + t2 * 0.05;
  // D65 在 LMS 的值
  const w1 = [0.949237, 1.03542, 1.08728];
  // xy → XYZ（Y = 1）→ LMS
  const X = x / y;
  const Z = (1 - x - y) / y;
  const L = 0.7328 * X + 0.4296 - 0.1624 * Z;
  const M = -0.7036 * X + 1.6975 + 0.0061 * Z;
  const S = 0.003 * X + 0.0136 + 0.9834 * Z;
  return [w1[0] / L, w1[1] / M, w1[2] / S];
}

/**
 * 分離色調的顏色 → 乘在畫面上的係數：只看色相與濃度（亮度維持 1；白色 = [1, 1, 1] 不變）
 * @param c 顏色
 */
export function splitTint(c: unknown): RGBTriple {
  const hsl = { h: 0, s: 0, l: 0 };
  new Color(c as string).getHSL(hsl);
  if (hsl.s < 1e-4) return [1, 1, 1];
  const pure = new Color().setHSL(hsl.h, 1, 0.5);
  const l = pure.r * LUMA[0] + pure.g * LUMA[1] + pure.b * LUMA[2];
  // 往純色（亮度調成 1）靠近「濃度」那麼多；最濃時是純色的一半（太濃會變成單色）
  const k = hsl.s * 0.5;
  return [1 + (pure.r / l - 1) * k, 1 + (pure.g / l - 1) * k, 1 + (pure.b / l - 1) * k];
}

/** 色調（tint）實際乘上的值：和著色器的 Color uniform 一樣（three.js 的 Color 會轉成線性的工作色彩空間） */
export function tintRgb(c: unknown): RGBTriple {
  const col = new Color(c as string);
  return [col.r, col.g, col.b];
}

/** 每幀寫進著色器的值（由設定算出來） */
export interface GradeUniformValues {
  wb: RGBTriple;
  shadowTint: RGBTriple;
  highlightTint: RGBTriple;
  hueCos: number;
  hueSin: number;
}

/**
 * 由調色設定算出著色器要的係數
 * @param color 調色設定
 */
export function gradeUniformValues(color: ColorSettings): GradeUniformValues {
  const a = (color.hueShift * Math.PI) / 180;
  return {
    wb: whiteBalanceCoeffs(color.temperature, color.magenta),
    shadowTint: splitTint(color.splitShadows),
    highlightTint: splitTint(color.splitHighlights),
    hueCos: Math.cos(a),
    hueSin: Math.sin(a),
  };
}

const smoothstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};
const luma = (c: number[]) => c[0] * LUMA[0] + c[1] * LUMA[1] + c[2] * LUMA[2];

/**
 * 在 CPU 上調一個顏色（和著色器一樣的公式；不含暗角）
 * @param rgb 畫面上的顏色（0~1），結果寫回這裡
 * @param color 調色設定
 * @param lut 套用的 LUT 與強度（沒有時不套）
 * @param pre 事先算好的係數（同一組設定算很多顏色時傳入）
 */
export function gradePixel(
  rgb: number[],
  color: ColorSettings,
  lut: { data: LutData; intensity: number } | null = null,
  pre: GradeUniformValues = gradeUniformValues(color),
): number[] {
  const f = gradeFeatures(color, lut !== null);
  let c = [rgb[0], rgb[1], rgb[2]];
  if (color.enabled) {
    if (f.includes('w')) {
      const lin = c.map((v) => Math.max(v, 0) ** DISPLAY_GAMMA);
      const lms = LIN_2_LMS.map((row, i) => (row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2]) * pre.wb[i]);
      c = LMS_2_LIN.map(
        (row) => Math.max(row[0] * lms[0] + row[1] * lms[1] + row[2] * lms[2], 0) ** (1 / DISPLAY_GAMMA),
      );
    }
    c = c.map((v) => (v + color.brightness - 0.5) * color.contrast + 0.5);
    const l = luma(c);
    const tint = tintRgb(color.tint);
    c = c.map((v, i) => (l + (v - l) * color.saturation) * tint[i]);
    if (f.includes('l')) {
      c = c.map((v, i) => Math.max(color.gain[i] * (v + color.lift[i] * (1 - v)), 0) ** (1 / color.gamma[i]));
    }
    if (f.includes('s')) {
      const k = smoothstep(0, 1, luma(c) + color.splitBalance * 0.5);
      c = c.map((v, i) => v * (pre.shadowTint[i] + (pre.highlightTint[i] - pre.shadowTint[i]) * k));
    }
    if (f.includes('h')) {
      const s3 = 1 / Math.sqrt(3);
      const d = (c[0] + c[1] + c[2]) * s3;
      const cross = [s3 * (c[2] - c[1]), s3 * (c[0] - c[2]), s3 * (c[1] - c[0])];
      c = c.map((v, i) => v * pre.hueCos + cross[i] * pre.hueSin + s3 * d * (1 - pre.hueCos));
      const sat = Math.max(...c) - Math.min(...c);
      const l2 = luma(c);
      const k = 1 + color.vibrance * (1 - sat);
      c = c.map((v) => l2 + (v - l2) * k);
    }
  }
  if (lut) {
    const cl = c.map((v) => Math.min(1, Math.max(0, v)));
    const s = sampleLut(lut.data, cl[0], cl[1], cl[2]);
    c = cl.map((v, i) => v + (s[i] - v) * lut.intensity);
  }
  rgb[0] = Math.min(1, Math.max(0, c[0]));
  rgb[1] = Math.min(1, Math.max(0, c[1]));
  rgb[2] = Math.min(1, Math.max(0, c[2]));
  return rgb;
}

/**
 * 把調色（含目前的 LUT）烘焙成一張 LUT：交給 Photoshop、DaVinci Resolve 繼續修，或之後直接當 LUT 用。
 * 只有調色這一步（光暈、暗角、底片、景深這些和畫面位置有關的效果不在裡面）
 * @param color 調色設定（enabled 為 false 時只烘焙 LUT）
 * @param size 每個方向幾格（預設 32）
 * @param lut 目前套用的 LUT 與強度
 */
export function bakeGradeToLut(
  color: ColorSettings,
  size = 32,
  lut: { data: LutData; intensity: number } | null = null,
): LutData {
  const data = new Float32Array(size * size * size * 3);
  const pre = gradeUniformValues(color);
  const k = 1 / (size - 1);
  const px = [0, 0, 0];
  let i = 0;
  for (let b = 0; b < size; b++)
    for (let g = 0; g < size; g++)
      for (let r = 0; r < size; r++) {
        px[0] = r * k;
        px[1] = g * k;
        px[2] = b * k;
        gradePixel(px, color, lut, pre);
        data[i++] = px[0];
        data[i++] = px[1];
        data[i++] = px[2];
      }
  return { size, data };
}
