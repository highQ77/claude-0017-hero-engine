/**
 * 生成器的參數描述：編輯器照它產生面板，檔案的參數用它檢查、補上預設值。
 */

/** 參數的種類 */
export type ParamKind =
  | 'number'
  | 'int'
  | 'range'
  | 'bool'
  | 'choice'
  | 'color'
  | 'text'
  | 'prefab'
  | 'points'
  | 'terrain'
  | 'material';

/** 一個參數 */
export interface ParamSpec {
  /** 檔案裡的鍵 */
  key: string;
  /** 面板上的名稱 */
  label: string;
  /**
   * 種類：number 數字、int 整數、range [最小, 最大]、bool 開關、choice 選項、color 顏色、text 文字、prefab 預製物件、
   * points 控制點、terrain 地形檔案（public 裡的 .terrain.json；呼叫的人載入後用 ground 傳給生成器）、
   * material 材質檔（public 裡的 .material.json；空字串代表用生成器自己的顏色、貼圖）
   */
  kind: ParamKind;
  /** 預設值 */
  default: unknown;
  /** 最小值（number、int、range） */
  min?: number;
  /** 最大值（number、int、range） */
  max?: number;
  /** 滑桿的間距 */
  step?: number;
  /** choice 的選項：[值, 名稱] */
  options?: readonly (readonly [string, string])[];
  /** 面板的分組 */
  group?: string;
  /** 說明（滑鼠移上去顯示） */
  hint?: string;
  /** 只在其他參數是某個值時才用到（面板隱藏），例如 { mode: 'random' } */
  when?: Readonly<Record<string, unknown>>;
  /** 編輯器的「隨機參數」不改它（位置、對齊之類的設定） */
  noRandom?: boolean;
}

/** 參數值（鍵 → 值） */
export type ParamValues = Record<string, unknown>;

const HEX = /^#[0-9a-fA-F]{6}$/;

/** 一個值整理成合法的值（不合法時用預設值） */
function coerce(spec: ParamSpec, value: unknown): unknown {
  const clamp = (n: number) => Math.min(spec.max ?? Infinity, Math.max(spec.min ?? -Infinity, n));
  switch (spec.kind) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? clamp(value) : spec.default;
    case 'int':
      return typeof value === 'number' && Number.isFinite(value) ? clamp(Math.round(value)) : spec.default;
    case 'range': {
      if (
        !Array.isArray(value) ||
        value.length !== 2 ||
        !value.every((n) => typeof n === 'number' && Number.isFinite(n))
      )
        return spec.default;
      const a = clamp(value[0]);
      const b = clamp(value[1]);
      return [Math.min(a, b), Math.max(a, b)];
    }
    case 'bool':
      return typeof value === 'boolean' ? value : spec.default;
    case 'choice':
      return typeof value === 'string' && spec.options?.some(([v]) => v === value) ? value : spec.default;
    case 'color':
      return typeof value === 'string' && HEX.test(value) ? value.toLowerCase() : spec.default;
    case 'text':
    case 'prefab':
    case 'terrain':
    case 'material':
      return typeof value === 'string' ? value : spec.default;
    case 'points':
      return Array.isArray(value) &&
        value.every(
          (p) => Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === 'number' && Number.isFinite(n)),
        )
        ? value.map((p) => [p[0], p[1]])
        : spec.default;
  }
}

/**
 * 補上預設值、修正超出範圍的值（不認識的鍵丟掉）
 * @param specs 參數描述
 * @param values 檔案裡的參數
 */
export function resolveParams(specs: readonly ParamSpec[], values: Readonly<ParamValues> = {}): ParamValues {
  const out: ParamValues = {};
  for (const spec of specs) out[spec.key] = coerce(spec, values[spec.key]);
  return out;
}

/**
 * 檢查參數：不認識的鍵、型別不對、超出範圍（回傳問題的文字；沒問題時是空陣列）
 * @param specs 參數描述
 * @param values 檔案裡的參數
 */
export function checkParams(specs: readonly ParamSpec[], values: Readonly<ParamValues>): string[] {
  const out: string[] = [];
  const known = new Map(specs.map((s) => [s.key, s]));
  for (const [key, value] of Object.entries(values)) {
    const spec = known.get(key);
    if (!spec) {
      out.push(`不認識的參數「${key}」`);
      continue;
    }
    const fixed = coerce(spec, value);
    if (JSON.stringify(fixed) !== JSON.stringify(value)) {
      if (fixed === spec.default && JSON.stringify(spec.default) !== JSON.stringify(value))
        out.push(`參數「${spec.label}」（${key}）的值不對：${JSON.stringify(value)}`);
      else
        out.push(`參數「${spec.label}」（${key}）超出範圍：${JSON.stringify(value)}（改用 ${JSON.stringify(fixed)}）`);
    }
  }
  return out;
}

/**
 * 只留下和預設值不同的參數（存檔用）
 * @param specs 參數描述
 * @param values 參數
 */
export function changedParams(specs: readonly ParamSpec[], values: Readonly<ParamValues>): ParamValues {
  const out: ParamValues = {};
  for (const spec of specs) {
    if (!(spec.key in values)) continue;
    const v = coerce(spec, values[spec.key]);
    if (JSON.stringify(v) !== JSON.stringify(spec.default)) out[spec.key] = v;
  }
  return out;
}

/**
 * 參數在目前的值下是不是用得到（when 條件）
 * @param spec 參數
 * @param values 目前的參數
 */
export function paramVisible(spec: ParamSpec, values: Readonly<ParamValues>): boolean {
  if (!spec.when) return true;
  return Object.entries(spec.when).every(([k, v]) => values[k] === v);
}

/**
 * style 選的材質檔 → 材質描述（生成器的 build 用）；沒選時用 fallback。
 * 烘焙的預製物件只存材質檔的網址，之後改材質檔，烘焙好的場景也跟著變（不用重新烘焙）。
 * @param url style 裡的值
 * @param fallback 沒選材質檔時的材質
 */
export function styleMaterial(url: unknown, fallback: Record<string, unknown>): Record<string, unknown> {
  return typeof url === 'string' && url.trim() ? { material: url.trim() } : fallback;
}

/** 材質檔參數的共同說明 */
const MATERIAL_HINT = '選了材質檔就不用上面的顏色與貼圖；之後改材質檔，烘焙好的場景也跟著變';

/**
 * style 的材質檔參數（放在「材質檔」分組）
 * @param key 鍵
 * @param label 名稱
 * @param hint 另外的說明（貼圖座標怎麼算…）
 */
export const materialSpec = (key: string, label: string, hint = '貼圖座標的單位是公尺'): ParamSpec => ({
  key,
  label,
  kind: 'material',
  default: '',
  group: '材質檔',
  hint: `${MATERIAL_HINT}。${hint}（用材質檔的「重複」調整大小）`,
});

/**
 * 參數裡指定的地形檔案（第一個 terrain 參數的值；沒有或空的時候 null）：呼叫的人要先載入它，用 ground 傳給生成器
 * @param specs 參數描述
 * @param values 參數（已經補上預設值或檔案裡的）
 */
export function terrainParam(specs: readonly ParamSpec[], values: Readonly<ParamValues> = {}): string | null {
  for (const spec of specs) {
    if (spec.kind !== 'terrain') continue;
    const v = values[spec.key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}
