/**
 * 真實光影（環境）的設定：型別、預設值、檢查、漸變、只留下有改的欄位。
 * 不引用 three.js：開發伺服器（檢查外觀預設檔）、編輯器、遊戲共用同一份規則。
 * 畫出來的部分在 environment.ts。
 */

/** 色調映射的種類 */
export type EnvironmentToneMapping = 'aces' | 'agx' | 'neutral' | 'none';
/** 天空：physical 物理天空（大氣散射、雲）、hdr 全景圖（.hdr／.jpg／.png）、gradient 三色漸層 */
export type EnvironmentSkyMode = 'physical' | 'hdr' | 'gradient';

/** 真實光影的設定（setEnvironment、場景檔的 environment、外觀預設檔的 environment） */
export interface EnvironmentSettings {
  /** 幾點（0～24；6 點日出、12 點最高、18 點日落），預設 15 */
  hour: number;
  /** 太陽路徑的方位（度，轉動整條路徑），預設 0 */
  azimuth: number;
  /** 天空的種類，預設 'physical' */
  skyMode: EnvironmentSkyMode;
  /** 畫天空（false：背景照舊，只用天空的光），預設 true */
  sky: boolean;
  /** 雲量（0 沒有雲～1 滿天；物理天空），預設 0.35 */
  clouds: number;
  /** 空氣的混濁程度（1 很清澈～20 霧濛濛；物理天空），預設 3 */
  haze: number;
  /** 全景圖的路徑（相對於 public；skyMode 'hdr'），例如 'textures/sky.hdr'，預設 '' */
  hdr: string;
  /** 全景圖轉動的角度（度），預設 0 */
  hdrRotation: number;
  /** 全景圖當背景時的模糊（0～1），預設 0 */
  hdrBlur: number;
  /** 全景圖當背景時的亮度，預設 1 */
  hdrIntensity: number;
  /** 漸層天空：頭頂的顏色，預設 '#3d6fb3' */
  skyTop: string;
  /** 漸層天空：地平線的顏色，預設 '#cfe0ef' */
  skyHorizon: string;
  /** 漸層天空：地面以下的顏色，預設 '#6b6358' */
  skyBottom: string;
  /** 太陽的亮度，預設 5 */
  sun: number;
  /** 太陽的顏色（'' 依時間：傍晚偏橘），預設 '' */
  sunColor: string;
  /** 月光的亮度（太陽下山後接手照明與陰影），預設 0.3 */
  moon: number;
  /** 月光的顏色，預設 '#8fa6d6' */
  moonColor: string;
  /** 星星的亮度（0 沒有；太陽下山後才看得到，物理與漸層天空），預設 0 */
  stars: number;
  /** 天空光的亮度（環境貼圖），預設 1 */
  ambient: number;
  /** 夜裡最少的環境光（月光色的半球光，0 沒有），預設 0 */
  nightAmbient: number;
  /** 大氣的霧（指數霧的濃度，0 沒有霧），預設 0 */
  fog: number;
  /** 霧的顏色（'' 用地平線的天空顏色），預設 '' */
  fogColor: string;
  /** 曝光（天空本身很亮，所以比一般低），預設 0.5 */
  exposure: number;
  /** 色調映射，預設 'aces' */
  toneMapping: EnvironmentToneMapping;
  /** 太陽有陰影，預設 true */
  shadows: boolean;
  /** 陰影範圍（公尺，跟著攝影機），預設 120 */
  shadowArea: number;
  /** 陰影貼圖的大小（256～8192；也受陰影品質限制），預設 2048 */
  shadowMapSize: number;
  /** 場景自己的平行光、半球光、環境光不發光（換成太陽與天空光），預設 true */
  replaceLights: boolean;
}

/** 預設值（欄位的順序也是存檔的順序） */
export const DEFAULT_ENVIRONMENT: Readonly<EnvironmentSettings> = Object.freeze({
  hour: 15,
  azimuth: 0,
  skyMode: 'physical',
  sky: true,
  clouds: 0.35,
  haze: 3,
  hdr: '',
  hdrRotation: 0,
  hdrBlur: 0,
  hdrIntensity: 1,
  skyTop: '#3d6fb3',
  skyHorizon: '#cfe0ef',
  skyBottom: '#6b6358',
  sun: 5,
  sunColor: '',
  moon: 0.3,
  moonColor: '#8fa6d6',
  stars: 0,
  ambient: 1,
  nightAmbient: 0,
  fog: 0,
  fogColor: '',
  exposure: 0.5,
  toneMapping: 'aces',
  shadows: true,
  shadowArea: 120,
  shadowMapSize: 2048,
  replaceLights: true,
});

/** 色調映射的名稱 */
export const ENVIRONMENT_TONE_MAPPINGS: readonly EnvironmentToneMapping[] = ['aces', 'agx', 'neutral', 'none'];
/** 天空的種類 */
export const ENVIRONMENT_SKY_MODES: readonly EnvironmentSkyMode[] = ['physical', 'hdr', 'gradient'];

/** 數字欄位的範圍 */
const RANGES: Partial<Record<keyof EnvironmentSettings, [number, number]>> = {
  hour: [0, 24],
  azimuth: [-360, 360],
  clouds: [0, 1],
  haze: [1, 20],
  hdrRotation: [-360, 360],
  hdrBlur: [0, 1],
  hdrIntensity: [0, 10],
  sun: [0, 50],
  moon: [0, 50],
  stars: [0, 10],
  ambient: [0, 10],
  nightAmbient: [0, 10],
  fog: [0, 1],
  exposure: [0, 10],
  shadowArea: [1, 10000],
  shadowMapSize: [256, 8192],
};
/** 顏色欄位（'#rrggbb'；sunColor、fogColor 可以是 '' 代表自動） */
const COLOR_KEYS = new Set<keyof EnvironmentSettings>([
  'skyTop',
  'skyHorizon',
  'skyBottom',
  'sunColor',
  'moonColor',
  'fogColor',
]);
const AUTO_COLOR_KEYS = new Set<keyof EnvironmentSettings>(['sunColor', 'fogColor']);
const COLOR_TEXT = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

/**
 * 檢查設定：回傳所有錯誤（沒有錯誤時是空陣列）
 * @param value 設定（只寫要改的欄位）
 */
export function checkEnvironmentSettings(value: unknown): string[] {
  if (value === undefined || value === true) return [];
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return ['environment 要是物件，例如 { hour: 16, clouds: 0.3 }'];
  const errors: string[] = [];
  for (const [k, x] of Object.entries(value as Record<string, unknown>)) {
    const key = k as keyof EnvironmentSettings;
    if (!(k in DEFAULT_ENVIRONMENT)) {
      errors.push(`environment 不認識的欄位「${k}」`);
      continue;
    }
    const got = JSON.stringify(x);
    const range = RANGES[key];
    if (range) {
      if (typeof x !== 'number' || !Number.isFinite(x) || x < range[0] || x > range[1])
        errors.push(`environment 的 ${k} 要是 ${range[0]}～${range[1]} 的數字，收到 ${got}`);
    } else if (COLOR_KEYS.has(key)) {
      if (typeof x !== 'string' || !(COLOR_TEXT.test(x) || (x === '' && AUTO_COLOR_KEYS.has(key))))
        errors.push(
          `environment 的 ${k} 要是顏色（例如 "#ffd9a0"）${AUTO_COLOR_KEYS.has(key) ? '或 ""（自動）' : ''}，收到 ${got}`,
        );
    } else if (typeof DEFAULT_ENVIRONMENT[key] === 'boolean') {
      if (typeof x !== 'boolean') errors.push(`environment 的 ${k} 要是 true 或 false`);
    } else if (key === 'toneMapping') {
      if (!ENVIRONMENT_TONE_MAPPINGS.includes(x as never))
        errors.push(`environment 的 toneMapping 要是 ${ENVIRONMENT_TONE_MAPPINGS.join('、')}`);
    } else if (key === 'skyMode') {
      if (!ENVIRONMENT_SKY_MODES.includes(x as never))
        errors.push(`environment 的 skyMode 要是 ${ENVIRONMENT_SKY_MODES.join('、')}`);
    } else if (typeof x !== 'string') errors.push(`environment 的 ${k} 要是文字`);
  }
  return errors;
}

/**
 * 檢查並補上預設值（格式錯誤時拋出錯誤，說明哪個欄位）
 * @param value 設定（場景檔的 environment，或程式給的一部分）
 * @param base 沒寫的欄位用這組（預設是預設值）
 */
export function environmentSettings(
  value: unknown,
  base: Readonly<EnvironmentSettings> = DEFAULT_ENVIRONMENT,
): EnvironmentSettings {
  const errors = checkEnvironmentSettings(value);
  if (errors.length) throw new Error(errors[0]);
  const out: EnvironmentSettings = { ...base };
  if (value && typeof value === 'object') Object.assign(out, value);
  return out;
}

/**
 * 只留下和 base 不同的欄位（存檔用）
 * @param settings 完整的設定
 * @param base 比較的基準（預設是預設值）
 */
export function environmentDiff(
  settings: EnvironmentSettings,
  base: Readonly<EnvironmentSettings> = DEFAULT_ENVIRONMENT,
): Partial<EnvironmentSettings> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(DEFAULT_ENVIRONMENT) as (keyof EnvironmentSettings)[]) {
    const a = settings[k];
    const b = base[k];
    if (COLOR_KEYS.has(k) ? String(a).toLowerCase() !== String(b).toLowerCase() : a !== b) out[k] = a;
  }
  return out as Partial<EnvironmentSettings>;
}

/** 依預設值的欄位順序排列（存檔的結果固定） */
export function orderedEnvironment(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(DEFAULT_ENVIRONMENT)) if (k in value) out[k] = value[k];
  for (const k of Object.keys(value)) if (!(k in out)) out[k] = value[k];
  return out;
}

// ───────── 漸變 ─────────

/** '#rgb'／'#rrggbb' → [r, g, b]（0～255） */
function rgb(text: string): [number, number, number] {
  let h = text.slice(1);
  if (h.length === 3) h = h.replace(/./g, (c) => c + c);
  const n = Number.parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * 兩個顏色之間（'#rrggbb'）；有一邊是 ''（自動）時到一半切換
 * @param a 起點
 * @param b 終點
 * @param k 進度 0～1
 */
export function lerpColorText(a: string, b: string, k: number): string {
  if (!a || !b || !COLOR_TEXT.test(a) || !COLOR_TEXT.test(b)) return k < 0.5 ? a : b;
  const x = rgb(a);
  const y = rgb(b);
  return `#${x
    .map((v, i) =>
      Math.round(v + (y[i] - v) * k)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

/**
 * 兩個時間之間：走最短的路（23 點到 1 點經過 0 點）
 * @param a 起點（點）
 * @param b 終點（點）
 * @param k 進度 0～1
 */
export function lerpHour(a: number, b: number, k: number): number {
  let d = b - a;
  if (d > 12) d -= 24;
  else if (d < -12) d += 24;
  const h = a + d * k;
  return ((h % 24) + 24) % 24;
}

/**
 * from 到 to 之間 k（0～1）的設定：數字、顏色內插，時間走最短的路，
 * 不能內插的（天空的種類、全景圖、色調映射、開關）到一半時切換
 * @param from 起點
 * @param to 終點
 * @param k 進度 0～1
 */
export function blendEnvironment(from: EnvironmentSettings, to: EnvironmentSettings, k: number): EnvironmentSettings {
  k = Math.min(1, Math.max(0, k));
  if (k >= 1) return { ...to };
  if (k <= 0) return { ...from };
  const out = { ...to } as Record<string, unknown>;
  const a = from as unknown as Record<string, unknown>;
  const b = to as unknown as Record<string, unknown>;
  for (const key of Object.keys(DEFAULT_ENVIRONMENT) as (keyof EnvironmentSettings)[]) {
    const x = a[key];
    const y = b[key];
    if (key === 'hour') out[key] = lerpHour(x as number, y as number, k);
    else if (key === 'shadowMapSize') out[key] = y;
    else if (typeof x === 'number' && typeof y === 'number') out[key] = x + (y - x) * k;
    else if (COLOR_KEYS.has(key)) out[key] = lerpColorText(x as string, y as string, k);
    else out[key] = k < 0.5 ? x : y;
  }
  return out as unknown as EnvironmentSettings;
}
