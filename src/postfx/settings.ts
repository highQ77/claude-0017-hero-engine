/**
 * 後製設定的型別、預設值與合併（不依賴繪製器：預設檔的檢查、開發伺服器外掛、編輯器都用這一份）。
 */
import type { ColorRepresentation } from 'three';
import type { Entity } from '../ecs/Entity';

/** 色調映射：把亮度很高的顏色壓回螢幕能顯示的範圍（aces 電影感、agx、neutral…） */
export type ToneMappingName = 'none' | 'linear' | 'reinhard' | 'cineon' | 'aces' | 'agx' | 'neutral';
/** 反鋸齒：auto（依螢幕自動選）、msaa、fxaa、smaa、none */
export type AntialiasMode = 'auto' | 'none' | 'msaa' | 'fxaa' | 'smaa';
/** 自訂效果放在哪個階段：scene 為色調映射前（線性、高動態範圍），display 為之後（最終顏色） */
export type PassStage = 'scene' | 'display';
/** 三個數字（紅、綠、藍） */
export type RGBTriple = [number, number, number];

/** 色調映射的種類（依序，編輯器的選單用） */
export const TONE_MAPPINGS: readonly ToneMappingName[] = [
  'none',
  'linear',
  'reinhard',
  'cineon',
  'aces',
  'agx',
  'neutral',
];
/** 反鋸齒的方式（依序） */
export const ANTIALIAS_MODES: readonly AntialiasMode[] = ['auto', 'none', 'msaa', 'fxaa', 'smaa'];

/** 後製設定（修改後下一幀生效） */
export interface PostFxSettings {
  /** 色調映射：把高亮度的顏色壓回可顯示範圍（不需要開任何效果也會生效）；開著真實光影（environment）時用它的 */
  toneMapping: ToneMappingName;
  /** 曝光；開著真實光影時乘上它的曝光 */
  exposure: number;
  /** 光暈：亮的地方向外發光 */
  bloom: {
    /** 是否開啟 */
    enabled: boolean;
    /** 強度：光暈有多亮，預設 0.6 */
    strength: number;
    /** 擴散範圍 0~1：越大光暈散得越開，預設 0.4 */
    radius: number;
    /** 亮度門檻：比這個亮的地方才發光（0~1，越低越多地方發光），預設 0.85 */
    threshold: number;
  };
  /** 環境光遮蔽：角落、縫隙變暗，增加立體感（較耗效能） */
  ao: {
    /** 是否開啟 */
    enabled: boolean;
    /** 取樣半徑（世界單位）：多遠以內的物體會互相遮蔽，預設 0.5 */
    radius: number;
    /** 強度：遮蔽處變暗的程度，預設 1 */
    intensity: number;
  };
  /** 景深：對焦距離以外變模糊 */
  dof: {
    /** 是否開啟 */
    enabled: boolean;
    /** 對焦距離（世界單位）；設定 focusOn 時會自動計算 */
    focus: number;
    /** 光圈：越大，離對焦距離越近就開始模糊（完全模糊的距離約是 0.02 / aperture 世界單位） */
    aperture: number;
    /** 最大模糊：模糊半徑約是畫面高度的 maxBlur × 0.2（0.01 時約 2%；和解析度、像素比無關） */
    maxBlur: number;
    /** 自動對焦到這個實體（不能寫在預設檔、場景檔裡） */
    focusOn: Entity | null;
  };
  /** 底片顆粒 */
  film: {
    /** 是否開啟 */
    enabled: boolean;
    /** 顆粒強度 0~1，預設 0.35 */
    intensity: number;
    /** true：畫面變成黑白 */
    grayscale: boolean;
  };
  /** 暗角：畫面四周變暗 */
  vignette: {
    /** 是否開啟 */
    enabled: boolean;
    /** 暗角的範圍：越大，暗角越往中央延伸、四角也越暗，預設 1 */
    offset: number;
    /** 變暗的程度：1 時畫面四角大約暗一半，預設 1.1 */
    darkness: number;
  };
  /**
   * 調色（色調映射之後，依序：白平衡 → 亮度、對比、飽和度、色調 → 陰影／中間調／亮部 → 分離色調 → 色相、自然飽和度）。
   * 新的欄位預設都是「不改變」；沒用到的部分不會進著色器
   */
  color: {
    /** 是否開啟 */
    enabled: boolean;
    /** 亮度：加在每個顏色上，0 不變（-1~1） */
    brightness: number;
    /** 對比：1 不變，大於 1 對比更強，0 變成一片灰 */
    contrast: number;
    /** 飽和度：1 不變，0 黑白，大於 1 更鮮豔 */
    saturation: number;
    /** 色調：乘在畫面上的顏色，白色（預設）不變，例如 '#ffe0c0' 偏暖 */
    tint: ColorRepresentation;
    /** 白平衡的色溫：-1 偏冷（藍）～ 1 偏暖（黃），0 不變 */
    temperature: number;
    /** 白平衡的色偏：-1 偏綠 ～ 1 偏洋紅，0 不變 */
    magenta: number;
    /** 陰影（lift）：加在暗部的紅綠藍，[0, 0, 0] 不變（-1~1） */
    lift: RGBTriple;
    /** 中間調（gamma）：越大中間調越亮，[1, 1, 1] 不變 */
    gamma: RGBTriple;
    /** 亮部（gain）：乘在畫面上的紅綠藍，[1, 1, 1] 不變 */
    gain: RGBTriple;
    /** 分離色調：暗部染上的顏色（只看色相與濃度，白色不變） */
    splitShadows: ColorRepresentation;
    /** 分離色調：亮部染上的顏色（只看色相與濃度，白色不變） */
    splitHighlights: ColorRepresentation;
    /** 分離色調的平衡：-1 暗部的顏色範圍大 ～ 1 亮部的顏色範圍大 */
    splitBalance: number;
    /** 色相旋轉（度），0 不變 */
    hueShift: number;
    /** 自然飽和度：只加強（或減弱）原本不鮮豔的顏色，0 不變（-1~1） */
    vibrance: number;
  };
  /** 色彩查找表（LUT）：用其他軟體（Photoshop、DaVinci Resolve…）調好的顏色，套在調色之後、暗角之前 */
  lut: {
    /** 是否開啟 */
    enabled: boolean;
    /** LUT 檔（相對於 public）：.cube，或 PNG 條（N×N 格橫排，寬 N×N、高 N，例如 1024×32、256×16） */
    src: string;
    /** 強度 0~1：0 等於沒套，1 完全套用 */
    intensity: number;
  };
  /**
   * 反鋸齒：
   * - auto（預設）：像素比 1.25 以下用 msaa，高解析度螢幕用 fxaa
   *   （後製畫布是半精度浮點，Retina 上的 4 倍 MSAA 會把 FPS 從 60 拖到 30）
   * - msaa：多重取樣，品質好；高解析度螢幕上成本很高（見 msaaSamples）。開了環境光遮蔽（ao）時改用 fxaa
   * - fxaa：最便宜，邊緣略糊
   * - smaa：比 fxaa 銳利
   */
  antialias: AntialiasMode;
  /** MSAA 取樣數（2 或 4，預設 4）。後製用半精度浮點畫布，Retina 螢幕上 4 倍取樣非常耗頻寬 */
  msaaSamples: number;
  /**
   * 自訂的全螢幕效果（依順序套用），每一項可以是：
   * - 效果名稱：shaders.defineEffect 註冊的，或內建的 EffectPresets（chromaticAberration、rainOnWindow、pixelate…，會自動註冊）
   * - { graph: 'shaders/crt.shader.json' }：著色器編輯器做的全螢幕效果，自動載入；開發時存檔後立刻更新
   * 物件寫法還可以加 uniforms（每幀寫入，隨時可以改）、stage（預設 display）、enabled: false（暫時關閉）。
   * 載入中的效果先不套用，載入完成後自動加進來
   */
  effects: PostFxEffect[];
}

/** 後製設定裡的一個自訂效果（見 PostFxSettings.effects） */
export type PostFxEffect =
  | string
  | {
      /** 效果名稱（已註冊的、EffectPresets 的）；有 graph 時是註冊用的名稱（省略時用檔名） */
      name?: string;
      /** 著色器編輯器的全螢幕效果節點圖檔（相對於 public，例如 'shaders/crt.shader.json'） */
      graph?: string;
      /** uniform 的值（每幀寫入）：數字、布林、顏色（'#ff0000'）、向量（[x, y]） */
      uniforms?: Record<string, unknown>;
      /** 放在哪個階段：display（預設，色調映射之後、畫面上的顏色）或 scene（之前，線性、高動態範圍） */
      stage?: PassStage;
      /** false：暫時不套用 */
      enabled?: boolean;
    };

/** 只寫要改的欄位（每一組效果的欄位各自可以省略） */
export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends readonly unknown[] ? T[K] : T[K] extends object ? Partial<T[K]> : T[K];
};

/** 有開關的效果（設定裡的物件欄位，effects 以外） */
export const EFFECT_GROUPS = ['bloom', 'ao', 'dof', 'film', 'vignette', 'color', 'lut'] as const;
export type EffectGroup = (typeof EFFECT_GROUPS)[number];

/** 預設的後製設定（每次呼叫都是新的物件） */
export function defaultPostFxSettings(): PostFxSettings {
  return {
    toneMapping: 'aces',
    exposure: 1,
    bloom: { enabled: false, strength: 0.6, radius: 0.4, threshold: 0.85 },
    ao: { enabled: false, radius: 0.5, intensity: 1 },
    dof: { enabled: false, focus: 10, aperture: 0.002, maxBlur: 0.01, focusOn: null },
    film: { enabled: false, intensity: 0.35, grayscale: false },
    vignette: { enabled: false, offset: 1, darkness: 1.1 },
    color: {
      enabled: false,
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
      splitBalance: 0,
      hueShift: 0,
      vibrance: 0,
    },
    lut: { enabled: false, src: '', intensity: 1 },
    antialias: 'auto',
    msaaSamples: 4,
    effects: [],
  };
}

/** 複製一個效果項目（uniforms 也複製一份） */
export function cloneEffect(e: PostFxEffect): PostFxEffect {
  if (typeof e === 'string') return e;
  const out = { ...e };
  if (e.uniforms) out.uniforms = structuredCloneJson(e.uniforms);
  return out;
}

/** JSON 值的深複製（陣列、物件；其他原樣） */
function structuredCloneJson<T>(v: T): T {
  if (Array.isArray(v)) return v.map(structuredCloneJson) as T;
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = structuredCloneJson(x);
    return out as T;
  }
  return v;
}

/** 合併設定：每一組效果的欄位各自合併（回傳新的物件，不改 base） */
export function mergeSettings(base: PostFxSettings, settings: DeepPartial<PostFxSettings>): PostFxSettings {
  const color = { ...base.color, ...settings.color };
  for (const k of ['lift', 'gamma', 'gain'] as const) color[k] = [...color[k]] as RGBTriple;
  return {
    ...base,
    ...settings,
    bloom: { ...base.bloom, ...settings.bloom },
    ao: { ...base.ao, ...settings.ao },
    dof: { ...base.dof, ...settings.dof },
    film: { ...base.film, ...settings.film },
    vignette: { ...base.vignette, ...settings.vignette },
    color,
    lut: { ...base.lut, ...settings.lut },
    effects: ((settings.effects as PostFxEffect[] | undefined) ?? base.effects).map(cloneEffect),
  } as PostFxSettings;
}

/** 完整複製一份設定 */
export const cloneSettings = (s: PostFxSettings): PostFxSettings => mergeSettings(s, {});

/**
 * 把 source 的值寫進 target（保留 target 本身與每一組效果的物件，遊戲拿著的參照不會失效）
 * @param target 要改的設定（例如 postfx.settings）
 * @param source 新的值
 */
export function assignSettings(target: PostFxSettings, source: PostFxSettings): void {
  target.toneMapping = source.toneMapping;
  target.exposure = source.exposure;
  target.antialias = source.antialias;
  target.msaaSamples = source.msaaSamples;
  for (const g of EFFECT_GROUPS) Object.assign(target[g], source[g]);
  const c = target.color;
  for (const k of ['lift', 'gamma', 'gain'] as const) c[k] = [...source.color[k]] as RGBTriple;
  target.effects = source.effects.map(cloneEffect);
}
