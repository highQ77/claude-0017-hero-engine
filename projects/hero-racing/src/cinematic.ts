/**
 * 電影感（按 V 開關，預設關閉）：
 * - 調色：ACES 色調映射，偏暖、對比高一點（暗部更深、亮部更亮），天空保持藍色
 * - 暗角：四周壓暗，視線集中在中間的車子
 * - 底片顆粒、邊緣淡淡的色差（紅藍偏移）
 * - 淺景深：對焦在玩家的車上，遠處的山和樹微微模糊
 *
 * 關掉時是一般的畫面（ACES、輕微暗角），比賽時看得比較清楚。
 */
import type { Entity } from '@engine/ecs';
import { postfx } from './engine';

let on = false;

/** 目前是否開著電影感 */
export const cinematicOn = () => on;

/**
 * 開關電影感
 * @param enabled 開或關
 * @param focus 景深對焦的實體（玩家的車）
 */
export function setCinematic(enabled: boolean, focus: Entity | null): void {
  on = enabled;
  const s = postfx.settings;
  if (enabled) {
    s.toneMapping = 'aces';
    s.exposure = 1.02;
    s.color = { enabled: true, brightness: -0.01, contrast: 1.13, saturation: 1.02, tint: 0xfff3e6 };
    s.vignette = { enabled: true, offset: 0.95, darkness: 1.3 };
    s.film = { enabled: true, intensity: 0.07, grayscale: false };
    s.bloom = { enabled: true, strength: 0.5, radius: 0.55, threshold: 0.88 };
    // 對焦在車上；完全模糊的距離約 0.02 / aperture（約 50 公尺），近處和賽道都還清楚
    s.dof = { enabled: true, focus: 9, aperture: 0.0004, maxBlur: 0.004, focusOn: focus };
    s.effects = [{ name: 'chromaticAberration', uniforms: { amount: 0.0016 } }];
  } else {
    s.toneMapping = 'aces';
    s.exposure = 1.05;
    s.color = { enabled: true, brightness: 0, contrast: 1.06, saturation: 1.08, tint: 0xffffff };
    s.vignette = { enabled: true, offset: 1.05, darkness: 0.85 };
    s.film = { enabled: false, intensity: 0.22, grayscale: false };
    s.bloom = { enabled: true, strength: 0.35, radius: 0.5, threshold: 0.95 };
    s.dof = { ...s.dof, enabled: false, focusOn: null };
    s.effects = [];
  }
}
