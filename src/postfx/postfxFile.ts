/**
 * 後製預設檔（public/postfx/<名稱>.postfx.json）：一組後製設定，給多個場景共用、在遊戲裡切換。
 *
 *   {
 *     "format": "hero-postfx",
 *     "version": 1,
 *     "name": "夜晚",                    顯示用名稱（可省略）
 *     "base": "defaults",                沒寫的欄位：defaults（預設，回到預設值）或 current（沿用目前的值）
 *     "settings": {                      和 postfx.settings 一樣，只寫要改的；不能寫 dof.focusOn
 *       "exposure": 0.8,
 *       "bloom": { "enabled": true, "strength": 0.5 },
 *       "color": { "enabled": true, "temperature": -0.3, "tint": "#c8d4ff" },
 *       "lut": { "enabled": true, "src": "postfx/luts/moonlight.lut.png" }
 *     },
 *     "environment": { "hour": 19.5, "stars": 1 },   真實光影（可省略：不改目前的光線；false：關掉真實光影）
 *     "editor": { … }                    後製編輯器自己用的（預覽的場景、攝影機），遊戲不讀
 *   }
 * 有 environment 時這是一個「外觀預設檔」：後製與光線（天空、太陽、霧、曝光）一起換。
 *
 * 遊戲：await postfx.apply('postfx/night.postfx.json', { duration: 2 })；
 * 場景檔：<Settings><postfx src="postfx/night.postfx.json"/></Settings>（同一個節點上再寫的欄位會覆寫檔案的值）。
 * 檢查（checkPostFxSettings）也用在場景設定 postfx 上，編輯器、開發伺服器、遊戲共用同一份規則。
 */
import {
  DEFAULT_ENVIRONMENT,
  type EnvironmentSettings,
  checkEnvironmentSettings,
  environmentSettings,
  orderedEnvironment,
} from '../render/environmentSettings';
import {
  ANTIALIAS_MODES,
  type DeepPartial,
  EFFECT_GROUPS,
  type PostFxSettings,
  TONE_MAPPINGS,
  defaultPostFxSettings,
  mergeSettings,
} from './settings';

/** 後製預設檔的 format 欄位 */
export const POSTFX_FORMAT = 'hero-postfx';
/** 後製預設檔目前的版本 */
export const POSTFX_VERSION = 1;

/** 沒寫的欄位怎麼處理：defaults 回到預設值、current 沿用目前的值 */
export type PostFxPresetBase = 'defaults' | 'current';

/** 預設檔裡的設定（只寫要改的；dof 沒有 focusOn） */
export type PostFxPresetSettings = DeepPartial<PostFxSettings>;

/** 預設檔裡的真實光影：只寫要改的欄位；false 關掉真實光影 */
export type PostFxPresetEnvironment = Partial<EnvironmentSettings> | false;

/** 後製預設檔（有 environment 時也帶光線：外觀預設檔） */
export interface PostFxPresetFile {
  /** 一定是 'hero-postfx' */
  format: typeof POSTFX_FORMAT;
  /** 格式版本（目前是 1） */
  version: number;
  /** 顯示用名稱 */
  name?: string;
  /** 沒寫的欄位：defaults（預設）回到預設值，current 沿用目前的值（疊加用的小預設，例如受傷變紅） */
  base?: PostFxPresetBase;
  /** 設定（只寫要改的） */
  settings: PostFxPresetSettings;
  /** 真實光影（只寫要改的；false 關掉；省略時不改目前的光線） */
  environment?: PostFxPresetEnvironment;
  /** 編輯器自己用的資料（遊戲不讀） */
  editor?: Record<string, unknown>;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 欄位是顏色（可以寫 '#rrggbb'、顏色名稱或數字） */
const COLOR_FIELDS = new Set(['color.tint', 'color.splitShadows', 'color.splitHighlights']);
/** 欄位是三個數字 */
const TRIPLE_FIELDS = new Set(['color.lift', 'color.gamma', 'color.gain']);
const EFFECT_KEYS = ['name', 'graph', 'uniforms', 'stage', 'enabled'];
/** 顏色文字：#rgb、#rrggbb，或 CSS 的顏色名稱（只檢查是英文字母） */
const COLOR_TEXT = /^(#[0-9a-f]{3}|#[0-9a-f]{6}|[a-z]+)$/i;

/** 檢查 effects：效果名稱，或 { name、graph、uniforms、stage、enabled } */
function checkEffects(value: unknown, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push('effects 要是陣列（例如 ["pixelate", { "graph": "shaders/crt.shader.json" }]）');
    return;
  }
  value.forEach((e, i) => {
    const path = `effects[${i}]`;
    if (typeof e === 'string') return;
    if (!isObject(e)) return void errors.push(`${path} 要是效果名稱或物件`);
    for (const k of Object.keys(e)) if (!EFFECT_KEYS.includes(k)) errors.push(`不認識的欄位「${path}.${k}」`);
    if (e.name === undefined && e.graph === undefined) errors.push(`${path} 需要 name 或 graph`);
    if (e.name !== undefined && typeof e.name !== 'string') errors.push(`${path}.name 要是文字`);
    if (e.graph !== undefined && typeof e.graph !== 'string') errors.push(`${path}.graph 要是文字（節點圖檔的路徑）`);
    if (e.uniforms !== undefined && !isObject(e.uniforms)) errors.push(`${path}.uniforms 要是物件`);
    if (e.stage !== undefined && e.stage !== 'scene' && e.stage !== 'display')
      errors.push(`${path}.stage 要是 "scene" 或 "display"`);
    if (e.enabled !== undefined && typeof e.enabled !== 'boolean') errors.push(`${path}.enabled 要是 true 或 false`);
  });
}

/** 檢查一個值的型別和預設值一樣（顏色可以是文字或數字） */
function checkValue(path: string, value: unknown, def: unknown, errors: string[]): void {
  if (path === 'effects') return checkEffects(value, errors);
  if (isObject(def)) {
    if (!isObject(value)) return void errors.push(`${path} 要是物件`);
    for (const [k, v] of Object.entries(value)) {
      if (!(k in def) || (path === 'dof' && k === 'focusOn')) {
        errors.push(
          path === 'dof' && k === 'focusOn'
            ? '不能寫 dof.focusOn（對焦的實體要在遊戲程式裡設定）'
            : `不認識的欄位「${path}.${k}」`,
        );
        continue;
      }
      checkValue(`${path}.${k}`, v, def[k], errors);
    }
    return;
  }
  const got = JSON.stringify(value);
  if (COLOR_FIELDS.has(path)) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffff) return;
    if (typeof value === 'string' && COLOR_TEXT.test(value)) return;
    return void errors.push(`${path} 要是顏色（例如 "#ffe0c0"），收到 ${got}`);
  }
  if (TRIPLE_FIELDS.has(path)) {
    if (Array.isArray(value) && value.length === 3 && value.every((n) => typeof n === 'number' && Number.isFinite(n)))
      return;
    return void errors.push(`${path} 要是三個數字（紅 綠 藍），收到 ${got}`);
  }
  if (typeof value !== typeof def) return void errors.push(`${path} 的型別不對，收到 ${got}`);
  if (typeof value === 'number' && !Number.isFinite(value)) return void errors.push(`${path} 要是有限的數字`);
  if (path === 'toneMapping' && !TONE_MAPPINGS.includes(value as never))
    errors.push(`toneMapping 要是 ${TONE_MAPPINGS.join('、')} 其中之一，收到 ${got}`);
  if (path === 'antialias' && !ANTIALIAS_MODES.includes(value as never))
    errors.push(`antialias 要是 ${ANTIALIAS_MODES.join('、')} 其中之一，收到 ${got}`);
}

/**
 * 檢查後製設定（預設檔的 settings、場景設定 postfx 都用這個）：回傳所有錯誤（沒有錯誤時是空陣列）
 * @param value 設定（只寫要改的欄位）
 * @param options allowSrc：可以有 src 欄位（場景設定引用預設檔）
 */
export function checkPostFxSettings(value: unknown, options: { allowSrc?: boolean } = {}): string[] {
  const errors: string[] = [];
  if (!isObject(value)) return ['要是物件（例如 { "bloom": { "enabled": true } }）'];
  const def = defaultPostFxSettings() as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(value)) {
    if (k === 'src' && options.allowSrc) {
      if (typeof v !== 'string' || !v) errors.push('src 要是預設檔的路徑（例如 "postfx/night.postfx.json"）');
      continue;
    }
    if (!(k in def)) {
      errors.push(`不認識的欄位「${k}」`);
      continue;
    }
    checkValue(k, v, def[k], errors);
  }
  return errors;
}

/**
 * 檢查預設檔：回傳所有錯誤（沒有錯誤時是空陣列）
 * @param data 讀進來的 JSON
 */
export function checkPostFxFile(data: unknown): string[] {
  if (!isObject(data)) return ['預設檔要是物件'];
  const errors: string[] = [];
  if (data.format !== POSTFX_FORMAT) errors.push(`format 要是 "${POSTFX_FORMAT}"`);
  if (typeof data.version !== 'number' || !Number.isInteger(data.version) || data.version < 1)
    errors.push('version 要是正整數');
  else if (data.version > POSTFX_VERSION)
    errors.push(`版本 ${data.version} 比這個引擎支援的（${POSTFX_VERSION}）新，請更新引擎`);
  if (data.name !== undefined && typeof data.name !== 'string') errors.push('name 要是文字');
  if (data.base !== undefined && data.base !== 'defaults' && data.base !== 'current')
    errors.push('base 要是 "defaults" 或 "current"');
  if (data.editor !== undefined && !isObject(data.editor)) errors.push('editor 要是物件');
  if (data.settings === undefined) errors.push('缺少 settings');
  else errors.push(...checkPostFxSettings(data.settings).map((e) => `settings：${e}`));
  if (data.environment !== undefined && data.environment !== false) {
    if (!isObject(data.environment)) errors.push('environment 要是物件（只寫要改的欄位）或 false');
    else errors.push(...checkEnvironmentSettings(data.environment));
  }
  for (const k of Object.keys(data))
    if (!['format', 'version', 'name', 'base', 'settings', 'environment', 'editor'].includes(k))
      errors.push(`不認識的欄位「${k}」`);
  return errors;
}

/**
 * 讀取預設檔（文字或已經解析的 JSON）；格式錯誤時拋出錯誤（列出所有問題）
 * @param input 檔案內容
 */
export function parsePostFxFile(input: string | unknown): PostFxPresetFile {
  let data: unknown = input;
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input);
    } catch (error) {
      throw new Error(`不是正確的 JSON：${(error as Error).message}`);
    }
  }
  const errors = checkPostFxFile(data);
  if (errors.length) throw new Error(errors.join('\n'));
  return data as PostFxPresetFile;
}

/** 依預設值的欄位順序排列（存檔的結果固定，比較差異時好看） */
function ordered(value: Record<string, unknown>, def: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(def)) {
    if (!(k in value)) continue;
    const v = value[k];
    out[k] = isObject(v) && isObject(def[k]) ? ordered(v, def[k] as Record<string, unknown>) : v;
  }
  for (const k of Object.keys(value)) if (!(k in out)) out[k] = value[k];
  return out;
}

/**
 * 預設檔轉成文字（欄位順序固定、兩格縮排；數字陣列寫在同一行）
 * @param file 預設檔
 */
export function stringifyPostFxFile(file: PostFxPresetFile): string {
  const out: Record<string, unknown> = { format: POSTFX_FORMAT, version: POSTFX_VERSION };
  if (file.name) out.name = file.name;
  if (file.base && file.base !== 'defaults') out.base = file.base;
  out.settings = ordered(
    file.settings as Record<string, unknown>,
    defaultPostFxSettings() as unknown as Record<string, unknown>,
  );
  if (file.environment !== undefined)
    out.environment = file.environment === false ? false : orderedEnvironment(file.environment);
  if (file.editor && Object.keys(file.editor).length) out.editor = file.editor;
  const text = JSON.stringify(out, null, 2);
  // 只有數字的陣列寫在同一行：[0, 0, 0]
  return `${text.replace(/\[\s+(-?[\d.e+-]+(?:,\s+-?[\d.e+-]+)*)\s+\]/g, (_, inner: string) => `[${inner.split(/,\s+/).join(', ')}]`)}\n`;
}

/** 兩個值一樣（顏色比較實際的顏色；陣列、物件逐項比較） */
function same(a: unknown, b: unknown, path: string): boolean {
  if (COLOR_FIELDS.has(path)) return colorHex(a) === colorHex(b);
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 顏色 → 0xrrggbb（認不得的回傳 -1）；不用 three.js 的 Color，開發伺服器也能用 */
export function colorHex(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(s)) return Number.parseInt(s.slice(1), 16);
    if (/^#[0-9a-f]{3}$/.test(s))
      return Number.parseInt(
        s.slice(1).replace(/./g, (c) => c + c),
        16,
      );
    if (s === 'white') return 0xffffff;
    if (s === 'black') return 0;
  }
  if (v && typeof v === 'object' && 'getHex' in v) return (v as { getHex(): number }).getHex();
  return -1;
}

/**
 * 只留下和 base 不同的欄位（存檔用：預設檔、場景設定只寫有改的）。
 * dof.focusOn 不寫；顏色寫成 '#rrggbb'。
 * @param settings 完整的設定
 * @param base 比較的基準（預設是 defaultPostFxSettings()）
 */
export function settingsDiff(
  settings: PostFxSettings,
  base: PostFxSettings = defaultPostFxSettings(),
): PostFxPresetSettings {
  const out: Record<string, unknown> = {};
  const s = settings as unknown as Record<string, unknown>;
  const b = base as unknown as Record<string, unknown>;
  for (const k of ['toneMapping', 'exposure'] as const) if (!same(s[k], b[k], k)) out[k] = s[k];
  for (const g of EFFECT_GROUPS) {
    const group: Record<string, unknown> = {};
    const sg = s[g] as Record<string, unknown>;
    const bg = b[g] as Record<string, unknown>;
    for (const k of Object.keys(bg)) {
      if (g === 'dof' && k === 'focusOn') continue;
      const path = `${g}.${k}`;
      if (!same(sg[k], bg[k], path)) group[k] = COLOR_FIELDS.has(path) ? hexText(sg[k]) : sg[k];
    }
    if (Object.keys(group).length) out[g] = group;
  }
  for (const k of ['antialias', 'msaaSamples'] as const) if (!same(s[k], b[k], k)) out[k] = s[k];
  if (!same(settings.effects, base.effects, 'effects')) out.effects = structuredClone(settings.effects);
  return out as PostFxPresetSettings;
}

/** 顏色 → '#rrggbb' */
export function hexText(v: unknown): string {
  const n = colorHex(v);
  return n < 0 ? String(v) : `#${n.toString(16).padStart(6, '0')}`;
}

/**
 * 套用預設檔之後的完整設定（不改 current）。
 * base 是 defaults 時從預設值開始，但保留目前的反鋸齒（畫質設定，預設檔有寫才改）與 dof.focusOn
 * @param file 預設檔
 * @param current 目前的設定
 * @param base 覆寫檔案的 base
 */
export function presetSettings(
  file: Pick<PostFxPresetFile, 'settings' | 'base'>,
  current: PostFxSettings,
  base: PostFxPresetBase = file.base ?? 'defaults',
): PostFxSettings {
  const start =
    base === 'current'
      ? current
      : { ...defaultPostFxSettings(), antialias: current.antialias, msaaSamples: current.msaaSamples };
  const out = mergeSettings(start, file.settings);
  out.dof.focusOn = current.dof.focusOn;
  return out;
}

/**
 * 套用預設檔之後的真實光影：undefined 不改目前的光線、null 關掉、否則是完整的設定
 * @param file 預設檔
 * @param current 目前的真實光影（沒開時 null）
 * @param base defaults：沒寫的欄位用預設值；current：沿用目前的值（後製範圍用）
 */
export function presetEnvironment(
  file: Pick<PostFxPresetFile, 'environment' | 'base'>,
  current: EnvironmentSettings | null,
  base: PostFxPresetBase = file.base ?? 'defaults',
): EnvironmentSettings | null | undefined {
  if (file.environment === undefined) return undefined;
  if (file.environment === false) return null;
  return environmentSettings(file.environment, base === 'current' && current ? current : DEFAULT_ENVIRONMENT);
}

// ───────── 載入 ─────────

/** 路徑整理成相對於 public 的寫法（postfx/night.postfx.json） */
export const normalizePresetUrl = (url: string) => url.replace(/^\.?\//, '');

const cache = new Map<string, { promise: Promise<PostFxPresetFile>; file: PostFxPresetFile | null }>();

/**
 * 載入預設檔（同一個檔案只下載一次；開發時存檔後自動重新下載）
 * @param url 相對於 public 的路徑，例如 'postfx/night.postfx.json'
 */
export function loadPostFxPreset(url: string): Promise<PostFxPresetFile> {
  const key = normalizePresetUrl(url);
  const hit = cache.get(key);
  if (hit) return hit.promise;
  const entry: { promise: Promise<PostFxPresetFile>; file: PostFxPresetFile | null } = {
    promise: Promise.resolve(null as never),
    file: null,
  };
  entry.promise = (async () => {
    const res = await fetch(key, { cache: 'no-store' });
    if (!res.ok) throw new Error(`讀取後製預設檔 ${key} 失敗（${res.status}）`);
    let file: PostFxPresetFile;
    try {
      file = parsePostFxFile(await res.text());
    } catch (error) {
      throw new Error(`後製預設檔 ${key}：${(error as Error).message}`);
    }
    entry.file = file;
    return file;
  })();
  entry.promise.catch(() => {
    if (cache.get(key) === entry) cache.delete(key); // 失敗的不快取，下次重試
  });
  cache.set(key, entry);
  return entry.promise;
}

/**
 * 已經載入好的預設檔（還沒載入或載入失敗時回傳 null）
 * @param url 預設檔的路徑
 */
export function cachedPostFxPreset(url: string): PostFxPresetFile | null {
  return cache.get(normalizePresetUrl(url))?.file ?? null;
}

/**
 * 直接放進快取（編輯器預覽還沒存檔的內容、測試用）；file 為 null 時清掉這個檔案的快取（下次重新下載）
 * @param url 預設檔的路徑
 * @param file 內容
 */
export function setCachedPostFxPreset(url: string, file: PostFxPresetFile | null): void {
  const key = normalizePresetUrl(url);
  if (file === null) cache.delete(key);
  else cache.set(key, { promise: Promise.resolve(file), file });
}
