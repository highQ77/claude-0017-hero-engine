/**
 * 新增預設檔時可以選的起點（只是一開始的數值，存檔後就是一般的預設檔）。
 */
import type { PostFxPresetSettings } from '../../postfx/postfxFile';

export interface Starter {
  id: string;
  /** 顯示的名稱（也是預設檔的 name） */
  name: string;
  /** 說明 */
  desc: string;
  settings: PostFxPresetSettings;
}

export const STARTERS: readonly Starter[] = [
  { id: 'neutral', name: '中性', desc: '只有 ACES 色調映射，什麼效果都沒有', settings: {} },
  {
    id: 'day',
    name: '白天',
    desc: '明亮、乾淨：淡淡的光暈與暗角，飽和度略高',
    settings: {
      exposure: 1.05,
      bloom: { enabled: true, strength: 0.3, radius: 0.5, threshold: 0.95 },
      vignette: { enabled: true, offset: 1.05, darkness: 0.6 },
      color: { enabled: true, contrast: 1.05, saturation: 1.08, temperature: 0.05 },
    },
  },
  {
    id: 'sunset',
    name: '黃昏',
    desc: '偏暖的橘色、亮部帶金色、暗部帶紫',
    settings: {
      exposure: 1,
      bloom: { enabled: true, strength: 0.55, radius: 0.6, threshold: 0.85 },
      vignette: { enabled: true, offset: 1, darkness: 1 },
      color: {
        enabled: true,
        contrast: 1.08,
        saturation: 1.1,
        temperature: 0.45,
        splitShadows: '#6a4fa3',
        splitHighlights: '#ffb35c',
      },
    },
  },
  {
    id: 'night',
    name: '夜晚',
    desc: '暗、偏藍、低飽和，燈光有光暈',
    settings: {
      exposure: 0.75,
      bloom: { enabled: true, strength: 0.7, radius: 0.55, threshold: 0.8 },
      vignette: { enabled: true, offset: 1.1, darkness: 1.3 },
      color: {
        enabled: true,
        contrast: 1.12,
        saturation: 0.7,
        temperature: -0.45,
        lift: [-0.01, 0, 0.02],
        splitShadows: '#3b5bd6',
      },
    },
  },
  {
    id: 'underwater',
    name: '水下',
    desc: '藍綠色、遠處模糊、四周暗',
    settings: {
      exposure: 0.9,
      bloom: { enabled: true, strength: 0.45, radius: 0.8, threshold: 0.75 },
      dof: { enabled: true, focus: 6, aperture: 0.003, maxBlur: 0.012 },
      vignette: { enabled: true, offset: 1.2, darkness: 1.4 },
      color: { enabled: true, saturation: 0.8, tint: '#7fd6e0', temperature: -0.3, gain: [0.8, 1, 1.05] },
      effects: [{ name: 'chromaticAberration', uniforms: { amount: 0.003 } }],
    },
  },
  {
    id: 'cinematic',
    name: '電影感',
    desc: '對比高、暗部偏青亮部偏橘（teal & orange）、底片顆粒、淺景深',
    settings: {
      exposure: 1,
      bloom: { enabled: true, strength: 0.5, radius: 0.55, threshold: 0.88 },
      dof: { enabled: true, focus: 8, aperture: 0.0008, maxBlur: 0.006 },
      film: { enabled: true, intensity: 0.08 },
      vignette: { enabled: true, offset: 0.95, darkness: 1.3 },
      color: {
        enabled: true,
        contrast: 1.15,
        saturation: 1.02,
        splitShadows: '#1f8fa3',
        splitHighlights: '#ff9a4a',
      },
    },
  },
  {
    id: 'retro',
    name: '復古',
    desc: '褪色、偏黃、暗部浮起來、顆粒多',
    settings: {
      toneMapping: 'reinhard',
      film: { enabled: true, intensity: 0.4 },
      vignette: { enabled: true, offset: 1.2, darkness: 1.6 },
      color: {
        enabled: true,
        contrast: 0.9,
        saturation: 0.65,
        tint: '#ffe8c2',
        lift: [0.06, 0.05, 0.03],
        vibrance: -0.3,
      },
    },
  },
  {
    id: 'mono',
    name: '黑白',
    desc: '黑白、對比強、顆粒',
    settings: {
      film: { enabled: true, intensity: 0.25, grayscale: true },
      vignette: { enabled: true, offset: 1, darkness: 1.2 },
      color: { enabled: true, contrast: 1.25, saturation: 0 },
    },
  },
  {
    id: 'neon',
    name: '霓虹',
    desc: '強烈的光暈、飽和、色相偏紫',
    settings: {
      toneMapping: 'agx',
      exposure: 1.1,
      bloom: { enabled: true, strength: 1.2, radius: 0.7, threshold: 0.6 },
      vignette: { enabled: true, offset: 1.1, darkness: 1.2 },
      color: { enabled: true, saturation: 1.3, hueShift: -12, vibrance: 0.4, magenta: 0.2 },
      effects: [{ name: 'chromaticAberration', uniforms: { amount: 0.004 } }],
    },
  },
];
