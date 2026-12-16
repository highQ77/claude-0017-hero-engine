/**
 * 兩組後製設定之間的漸變（postfx.apply 的 duration、PostFxVolume 的邊緣）。
 *
 * - 數字（曝光、強度、半徑…）、顏色、三個數字（lift…）線性內插
 * - 效果從關到開：一開始就打開，從「看起來沒有效果」的值（NEUTRAL）漸變到目標；
 *   從開到關：漸變到看不出效果的值，最後才關掉——畫面不會突然跳
 * - 換不同的 LUT：前半段淡出舊的、後半段淡入新的
 * - 色調映射、黑白、效果清單的增減等不能內插的：漸變到一半時切換
 * - 反鋸齒：一開始就換（畫質設定）
 */
import { Color } from 'three';
import {
  EFFECT_GROUPS,
  type EffectGroup,
  type PostFxEffect,
  type PostFxSettings,
  cloneEffect,
  cloneSettings,
} from './settings';

/** 每一組效果「看不出效果」的值（只列會影響畫面強度的欄位） */
export const NEUTRAL: { [G in EffectGroup]: Partial<PostFxSettings[G]> } = {
  bloom: { strength: 0 },
  ao: { intensity: 0 },
  dof: { maxBlur: 0 },
  film: { intensity: 0 },
  vignette: { darkness: 0 },
  color: {
    brightness: 0,
    contrast: 1,
    saturation: 1,
    tint: 0xffffff,
    temperature: 0,
    magenta: 0,
    lift: [0, 0, 0],
    gamma: [1, 1, 1],
    gain: [1, 1, 1],
    splitShadows: 0xffffff,
    splitHighlights: 0xffffff,
    hueShift: 0,
    vibrance: 0,
  },
  lut: { intensity: 0 },
};

const COLOR_KEYS = new Set(['tint', 'splitShadows', 'splitHighlights']);
const _a = new Color();
const _b = new Color();

const lerp = (a: number, b: number, k: number) => a + (b - a) * k;

/** 兩個顏色之間（回傳 0xrrggbb） */
export function lerpColor(a: unknown, b: unknown, k: number): number {
  _a.set(a as string);
  _b.set(b as string);
  return _a.lerp(_b, k).getHex();
}

/** 內插一個值：數字、三個數字、顏色；其他（布林、文字、實體）到一半時切換 */
function lerpValue(key: string, a: unknown, b: unknown, k: number): unknown {
  if (k <= 0) return Array.isArray(a) ? [...a] : a;
  if (k >= 1) return Array.isArray(b) ? [...b] : b;
  if (typeof a === 'number' && typeof b === 'number' && !(key === 'focusOn')) return lerp(a, b, k);
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length)
    return a.map((v, i) =>
      typeof v === 'number' && typeof b[i] === 'number' ? lerp(v, b[i] as number, k) : k < 0.5 ? v : b[i],
    );
  if (COLOR_KEYS.has(key) || (typeof a === 'string' && typeof b === 'string' && a.startsWith('#') && b.startsWith('#')))
    return lerpColor(a, b, k);
  return k < 0.5 ? a : b;
}

/** 一組效果的兩組值之間（enabled 另外處理） */
function lerpGroup(
  out: Record<string, unknown>,
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  k: number,
): void {
  for (const key of Object.keys(b)) if (key !== 'enabled') out[key] = lerpValue(key, a[key], b[key], k);
}

/** 這組效果看不出效果的版本（其他欄位照 values） */
function neutralOf<G extends EffectGroup>(g: G, values: PostFxSettings[G]): Record<string, unknown> {
  return { ...(values as Record<string, unknown>), ...(NEUTRAL[g] as Record<string, unknown>) };
}

/** 一組效果的漸變（見檔案開頭的規則） */
function blendGroup<G extends EffectGroup>(
  g: G,
  out: PostFxSettings[G],
  from: PostFxSettings[G],
  to: PostFxSettings[G],
  k: number,
): void {
  const o = out as Record<string, unknown>;
  const a = from as Record<string, unknown>;
  const b = to as Record<string, unknown>;
  if (k >= 1) {
    lerpGroup(o, a, b, 1);
    o.enabled = b.enabled;
    return;
  }
  if (a.enabled && b.enabled) {
    if (g === 'lut' && a.src !== b.src) {
      // 換 LUT：前半段淡出舊的，後半段淡入新的
      if (k < 0.5) lerpGroup(o, a, neutralOf(g, from), k * 2);
      else lerpGroup(o, neutralOf(g, to), b, (k - 0.5) * 2);
    } else lerpGroup(o, a, b, k);
    o.enabled = true;
  } else if (!a.enabled && b.enabled) {
    lerpGroup(o, neutralOf(g, to), b, k);
    o.enabled = true;
  } else if (a.enabled && !b.enabled) {
    lerpGroup(o, a, neutralOf(g, from), k);
    o.enabled = true;
  } else {
    lerpGroup(o, b, b, 1);
    o.enabled = false;
  }
}

/** 兩個效果清單的結構一樣（同樣的效果、同樣的順序與階段）：可以逐項內插 uniform */
function sameEffects(a: PostFxEffect[], b: PostFxEffect[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i];
    if (typeof x === 'string' || typeof y === 'string') return x === y;
    return x.name === y.name && x.graph === y.graph && (x.stage ?? 'display') === (y.stage ?? 'display');
  });
}

function blendEffects(from: PostFxEffect[], to: PostFxEffect[], k: number): PostFxEffect[] {
  if (k >= 1) return to.map(cloneEffect);
  if (!sameEffects(from, to)) return (k < 0.5 ? from : to).map(cloneEffect);
  return to.map((y, i) => {
    const x = from[i];
    if (typeof y === 'string' || typeof x === 'string') return y;
    const out = { ...y, enabled: k < 0.5 ? x.enabled : y.enabled };
    if (x.uniforms || y.uniforms) {
      const u: Record<string, unknown> = {};
      const xu = x.uniforms ?? {};
      const yu = y.uniforms ?? {};
      for (const key of new Set([...Object.keys(xu), ...Object.keys(yu)])) {
        if (key in xu && key in yu) u[key] = lerpValue(key, xu[key], yu[key], k);
        else u[key] = key in yu ? yu[key] : xu[key];
      }
      out.uniforms = u;
    }
    return out;
  });
}

/**
 * from 到 to 之間 k（0~1）的設定，寫進 out（out 可以是 from 或 to 以外的任何設定；回傳 out）
 * @param out 結果
 * @param from 起點
 * @param to 終點
 * @param k 進度 0~1
 */
export function blendSettings(
  out: PostFxSettings,
  from: PostFxSettings,
  to: PostFxSettings,
  k: number,
): PostFxSettings {
  k = Math.min(1, Math.max(0, k));
  out.exposure = lerp(from.exposure, to.exposure, k);
  out.toneMapping = k < 0.5 ? from.toneMapping : to.toneMapping;
  out.antialias = to.antialias;
  out.msaaSamples = to.msaaSamples;
  for (const g of EFFECT_GROUPS) blendGroup(g, out[g] as never, from[g] as never, to[g] as never, k);
  out.dof.focusOn = to.dof.focusOn;
  out.effects = blendEffects(from.effects, to.effects, k);
  return out;
}

/**
 * 漸變過程中會用到的效果組合（預先編譯用）：中間、到一半之後、終點
 * @param from 起點
 * @param to 終點
 */
export function blendStops(from: PostFxSettings, to: PostFxSettings): PostFxSettings[] {
  return [0.25, 0.75, 1].map((k) => blendSettings(cloneSettings(to), from, to, k));
}

/** 曲線：0~1 → 0~1 */
export type Easing = (t: number) => number;
/** 預設的曲線（慢進慢出） */
export const smoothEasing: Easing = (t) => t * t * (3 - 2 * t);
