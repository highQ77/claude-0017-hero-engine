/**
 * 材質檔（public/materials/<名稱>.material.json，格式 hero-material 版本 1）：材質編輯器存的、場景與遊戲共用的材質。
 *
 *   {
 *     "format": "hero-material", "version": 1,
 *     "type": "standard",                          // standard 或 physical
 *     "params": { "color": "#b5651d", "roughness": 0.8, "map": "textures/brick.png", "repeat": [2, 2] },
 *     "editor": { "shape": "sphere" }              // 編輯器用，遊戲不看
 *   }
 *
 * params 的寫法和材質描述 { standard: … }／{ physical: … } 一樣（貼圖寫網址、side／blending 寫名稱、repeat、offset、rotation、wrap）。
 * 使用：材質描述 { material: 'materials/brick.material.json' }（MeshRenderer、createMaterial）；
 * 場景檔用到的材質檔在載入場景前先下載（RenderPlugin 登記的預先載入），開發時存檔後自動更新。
 */

/** 格式名稱 */
export const MATERIAL_FORMAT = 'hero-material';
/** 目前的版本 */
export const MATERIAL_VERSION = 1;

/** 材質的種類：standard 一般的 PBR、physical 進階 PBR（清漆、透射、光澤…） */
export type MaterialFileType = 'standard' | 'physical';
/** 材質檔支援的種類 */
export const MATERIAL_FILE_TYPES: readonly MaterialFileType[] = ['standard', 'physical'];

/** 材質檔 */
export interface MaterialFile {
  /** 格式名稱：'hero-material' */
  format: typeof MATERIAL_FORMAT;
  /** 格式版本（目前是 1） */
  version: number;
  /** 種類 */
  type: MaterialFileType;
  /** 參數（只寫和預設值不同的） */
  params: Record<string, unknown>;
  /** 編輯器用的設定（預覽形狀、環境…；遊戲不看） */
  editor?: Record<string, unknown>;
}

/** 參數的種類 */
export type MaterialParamKind = 'number' | 'color' | 'texture' | 'bool' | 'choice' | 'vec2' | 'scale2';

/** 參數的說明（檢查與編輯器的面板共用） */
export interface MaterialParamInfo {
  /** 參數名稱（和 three.js 材質的屬性同名） */
  key: string;
  /** 種類：數字、顏色、貼圖、開關、選項、[x, y]、數字或 [x, y] */
  kind: MaterialParamKind;
  /** 顯示的名稱 */
  label: string;
  /** 分組（編輯器的面板依這個分組） */
  group: MaterialParamGroup;
  /** 預設值（沒寫時的值；材質檔只存和它不同的） */
  default: unknown;
  /** 只有 physical 才有 */
  physical?: boolean;
  /** 最小值 */
  min?: number;
  /** 最大值 */
  max?: number;
  /** 滑桿的範圍（可以輸入超過的值） */
  softMax?: number;
  /** 滑桿一格 */
  step?: number;
  /** choice 的選項：[值, 顯示的名稱] */
  options?: readonly (readonly [string, string])[];
  /** 角度（存弧度，面板顯示成度） */
  angle?: boolean;
  /** 說明 */
  hint?: string;
}

/** 參數的分組 */
export type MaterialParamGroup =
  | 'base'
  | 'maps'
  | 'uv'
  | 'emission'
  | 'transparency'
  | 'clearcoat'
  | 'transmission'
  | 'sheen'
  | 'iridescence'
  | 'specular'
  | 'anisotropy'
  | 'other';

/** 分組的名稱（面板的順序） */
export const MATERIAL_PARAM_GROUPS: readonly (readonly [MaterialParamGroup, string])[] = [
  ['base', '基本'],
  ['maps', '貼圖'],
  ['uv', 'UV'],
  ['emission', '發光'],
  ['transparency', '透明'],
  ['clearcoat', '清漆'],
  ['transmission', '透射（玻璃、水）'],
  ['sheen', '光澤（布料、絨毛）'],
  ['iridescence', '薄膜干涉（肥皂泡、油膜）'],
  ['specular', '高光'],
  ['anisotropy', '各向異性（拉絲金屬）'],
  ['other', '其他'],
];

const P = (
  key: string,
  kind: MaterialParamKind,
  label: string,
  group: MaterialParamGroup,
  def: unknown,
  extra: Partial<MaterialParamInfo> = {},
): MaterialParamInfo => ({ key, kind, label, group, default: def, ...extra });
const unit = { min: 0, max: 1, step: 0.01 };

/** 材質檔的參數（順序也是存檔與面板的順序） */
export const MATERIAL_PARAMS: readonly MaterialParamInfo[] = [
  // 基本
  P('color', 'color', '顏色', 'base', '#ffffff'),
  P('roughness', 'number', '粗糙度', 'base', 1, { ...unit, hint: '0 像鏡子，1 完全霧面' }),
  P('metalness', 'number', '金屬度', 'base', 0, { ...unit, hint: '金屬 1、其他 0；中間值通常只用在髒污、過渡' }),
  P('envMapIntensity', 'number', '反射強度', 'base', 1, {
    min: 0,
    softMax: 3,
    step: 0.01,
    hint: '環境（天空、全景圖）的反射與環境光乘上的倍數',
  }),
  P('flatShading', 'bool', '平面著色', 'base', false, { hint: '每個面一個方向（低多邊形風格）' }),
  P('vertexColors', 'bool', '頂點顏色', 'base', false, { hint: '乘上網格的頂點顏色（程序生成的網格常用）' }),
  // 貼圖
  P('map', 'texture', '顏色貼圖', 'maps', null),
  P('normalMap', 'texture', '法線貼圖', 'maps', null),
  P('normalScale', 'scale2', '法線強度', 'maps', 1, {
    min: -4,
    softMax: 2,
    step: 0.01,
    hint: '負值翻轉凹凸（DirectX 格式的法線貼圖綠色通道相反）',
  }),
  P('ormMap', 'texture', 'ORM 貼圖', 'maps', null, {
    hint: '一張圖：紅色 AO、綠色粗糙度、藍色金屬度（glTF 常見）；同時當作下面三個貼圖（另外指定的優先）',
  }),
  P('roughnessMap', 'texture', '粗糙度貼圖', 'maps', null, { hint: '讀綠色通道，乘上粗糙度' }),
  P('metalnessMap', 'texture', '金屬度貼圖', 'maps', null, { hint: '讀藍色通道，乘上金屬度' }),
  P('aoMap', 'texture', 'AO 貼圖', 'maps', null, { hint: '環境光遮蔽，讀紅色通道（用第一組 UV）' }),
  P('aoMapIntensity', 'number', 'AO 強度', 'maps', 1, { min: 0, softMax: 2, step: 0.01 }),
  P('bumpMap', 'texture', '凹凸貼圖', 'maps', null, { hint: '黑白高度圖；有法線貼圖時通常不需要' }),
  P('bumpScale', 'number', '凹凸強度', 'maps', 1, { min: -10, softMax: 4, step: 0.01 }),
  P('alphaMap', 'texture', '透明貼圖', 'maps', null, {
    hint: '讀綠色通道：白色不透明、黑色透明（要配合透明或 alphaTest）',
  }),
  // UV
  P('repeat', 'vec2', '重複', 'uv', [1, 1], { min: 0.001, softMax: 16, step: 0.1, hint: '貼圖重複幾次（橫、縱）' }),
  P('offset', 'vec2', '位移', 'uv', [0, 0], { min: -10, max: 10, step: 0.01 }),
  P('rotation', 'number', '旋轉', 'uv', 0, { min: -Math.PI * 2, max: Math.PI * 2, step: 0.01, angle: true }),
  P('wrap', 'choice', '超出範圍', 'uv', 'repeat', {
    options: [
      ['repeat', '重複'],
      ['mirror', '鏡像重複'],
      ['clamp', '延伸邊緣'],
    ],
  }),
  // 發光
  P('emissive', 'color', '發光顏色', 'emission', '#000000'),
  P('emissiveIntensity', 'number', '發光強度', 'emission', 1, {
    min: 0,
    softMax: 10,
    step: 0.01,
    hint: '大於 1 時配合後製的光暈會發亮',
  }),
  P('emissiveMap', 'texture', '發光貼圖', 'emission', null, { hint: '乘上發光顏色（發光顏色是黑色時沒有作用）' }),
  // 透明
  P('transparent', 'bool', '半透明', 'transparency', false, { hint: '用不透明度、透明貼圖混合（會排序，比不透明慢）' }),
  P('opacity', 'number', '不透明度', 'transparency', 1, unit),
  P('alphaTest', 'number', '鏤空門檻', 'transparency', 0, {
    ...unit,
    hint: '透明度低於這個值的像素直接不畫（樹葉、鐵絲網；不用半透明也可以、陰影跟著鏤空）',
  }),
  P('side', 'choice', '畫哪一面', 'transparency', 'front', {
    options: [
      ['front', '正面'],
      ['back', '背面'],
      ['double', '雙面'],
    ],
  }),
  P('depthWrite', 'bool', '寫入深度', 'transparency', true, { hint: '半透明的東西有時關掉比較不會互相擋住' }),
  P('blending', 'choice', '混合方式', 'transparency', 'normal', {
    options: [
      ['normal', '一般'],
      ['additive', '疊加（發光）'],
      ['multiply', '相乘'],
      ['subtractive', '相減'],
    ],
  }),
  // 清漆（physical）
  P('clearcoat', 'number', '清漆', 'clearcoat', 0, {
    ...unit,
    physical: true,
    hint: '表面再一層亮光漆（車漆、上漆的木頭）',
  }),
  P('clearcoatRoughness', 'number', '清漆粗糙度', 'clearcoat', 0, { ...unit, physical: true }),
  P('clearcoatMap', 'texture', '清漆貼圖', 'clearcoat', null, { physical: true }),
  P('clearcoatRoughnessMap', 'texture', '清漆粗糙度貼圖', 'clearcoat', null, { physical: true }),
  P('clearcoatNormalMap', 'texture', '清漆法線貼圖', 'clearcoat', null, { physical: true }),
  // 透射（physical）
  P('transmission', 'number', '透射', 'transmission', 0, {
    ...unit,
    physical: true,
    hint: '光穿過物體（玻璃、水）；和半透明不同，會折射、保留反光',
  }),
  P('thickness', 'number', '厚度', 'transmission', 0, {
    min: 0,
    softMax: 5,
    step: 0.01,
    physical: true,
    hint: '公尺；折射與吸收用',
  }),
  P('ior', 'number', '折射率', 'transmission', 1.5, {
    min: 1,
    max: 2.333,
    step: 0.001,
    physical: true,
    hint: '水 1.33、玻璃 1.5、鑽石 2.42（最大 2.333）',
  }),
  P('attenuationColor', 'color', '吸收顏色', 'transmission', '#ffffff', {
    physical: true,
    hint: '光穿過一段距離後變成的顏色',
  }),
  P('attenuationDistance', 'number', '吸收距離', 'transmission', 0, {
    min: 0,
    softMax: 10,
    step: 0.01,
    physical: true,
    hint: '公尺；0 代表不吸收',
  }),
  P('dispersion', 'number', '色散', 'transmission', 0, {
    min: 0,
    softMax: 10,
    step: 0.01,
    physical: true,
    hint: '稜鏡的彩虹邊',
  }),
  P('transmissionMap', 'texture', '透射貼圖', 'transmission', null, { physical: true }),
  P('thicknessMap', 'texture', '厚度貼圖', 'transmission', null, { physical: true }),
  // 光澤（physical）
  P('sheen', 'number', '光澤', 'sheen', 0, { ...unit, physical: true }),
  P('sheenColor', 'color', '光澤顏色', 'sheen', '#000000', {
    physical: true,
    hint: '黑色時看不到光澤，要配合光澤一起調',
  }),
  P('sheenRoughness', 'number', '光澤粗糙度', 'sheen', 1, { ...unit, physical: true }),
  P('sheenColorMap', 'texture', '光澤顏色貼圖', 'sheen', null, { physical: true }),
  P('sheenRoughnessMap', 'texture', '光澤粗糙度貼圖', 'sheen', null, { physical: true }),
  // 薄膜干涉（physical）
  P('iridescence', 'number', '薄膜干涉', 'iridescence', 0, { ...unit, physical: true }),
  P('iridescenceIOR', 'number', '薄膜折射率', 'iridescence', 1.3, { min: 1, max: 2.333, step: 0.001, physical: true }),
  P('iridescenceThicknessRange', 'vec2', '薄膜厚度', 'iridescence', [100, 400], {
    min: 0,
    softMax: 1200,
    step: 1,
    physical: true,
    hint: '奈米（最薄、最厚）',
  }),
  P('iridescenceMap', 'texture', '薄膜干涉貼圖', 'iridescence', null, { physical: true }),
  P('iridescenceThicknessMap', 'texture', '薄膜厚度貼圖', 'iridescence', null, { physical: true }),
  // 高光（physical）
  P('specularIntensity', 'number', '高光強度', 'specular', 1, { ...unit, physical: true, hint: '非金屬的反光強度' }),
  P('specularColor', 'color', '高光顏色', 'specular', '#ffffff', { physical: true }),
  P('specularIntensityMap', 'texture', '高光強度貼圖', 'specular', null, { physical: true }),
  P('specularColorMap', 'texture', '高光顏色貼圖', 'specular', null, { physical: true }),
  // 各向異性（physical）
  P('anisotropy', 'number', '各向異性', 'anisotropy', 0, { ...unit, physical: true }),
  P('anisotropyRotation', 'number', '方向', 'anisotropy', 0, {
    min: -Math.PI,
    max: Math.PI,
    step: 0.01,
    physical: true,
    angle: true,
  }),
  P('anisotropyMap', 'texture', '各向異性貼圖', 'anisotropy', null, { physical: true }),
  // 其他
  P('fog', 'bool', '受霧影響', 'other', true),
  P('toneMapped', 'bool', '色調映射', 'other', true, { hint: '關掉時顏色不受曝光、色調映射影響（介面、純色標記）' }),
];

const BY_KEY = new Map(MATERIAL_PARAMS.map((p) => [p.key, p]));

/**
 * 參數的說明；不是材質檔的參數時是 undefined
 * @param key 參數名稱
 */
export const materialParamInfo = (key: string): MaterialParamInfo | undefined => BY_KEY.get(key);

/** 貼圖副檔名（瀏覽器直接讀得懂的圖片；材質的貼圖用 TextureLoader 載入） */
export const MATERIAL_IMAGE = /\.(png|jpe?g|webp|avif|gif)(\?.*)?$/i;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** '#rgb'、'#rrggbb' */
const COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

function checkParam(info: MaterialParamInfo, v: unknown): string | null {
  const range = (n: number) =>
    (info.min !== undefined && n < info.min) || (info.max !== undefined && n > info.max)
      ? `要在 ${info.min ?? '-∞'}～${info.max ?? '∞'} 之間`
      : null;
  switch (info.kind) {
    case 'number':
      return isNum(v) ? range(v) : '要是數字';
    case 'bool':
      return typeof v === 'boolean' ? null : '要是 true 或 false';
    case 'color':
      return typeof v === 'string' && COLOR.test(v) ? null : '要是顏色 "#rrggbb"';
    case 'texture':
      if (v === null) return null;
      if (typeof v !== 'string' || !v) return '要是圖片的網址（相對於 public），例如 "textures/brick.png"';
      return MATERIAL_IMAGE.test(v) ? null : `「${v}」不是圖片（.png、.jpg、.webp、.avif、.gif）`;
    case 'choice':
      return info.options?.some(([o]) => o === v) ? null : `要是 ${info.options?.map(([o]) => o).join('、')}`;
    case 'vec2':
    case 'scale2': {
      if (info.kind === 'scale2' && isNum(v)) return range(v);
      if (info.key === 'repeat' && isNum(v)) return range(v);
      if (!Array.isArray(v) || v.length !== 2 || !v.every(isNum)) return '要是 [數字, 數字]';
      for (const n of v as number[]) {
        const r = range(n);
        if (r) return r;
      }
      return null;
    }
  }
}

/**
 * 檢查材質檔；回傳所有錯誤（沒有錯誤時是空陣列）
 * @param data 讀進來的 JSON
 */
export function checkMaterialFile(data: unknown): string[] {
  if (!isObject(data)) return ['材質檔要是 JSON 物件'];
  const errors: string[] = [];
  if (data.format !== MATERIAL_FORMAT) errors.push(`format 要是 "${MATERIAL_FORMAT}"`);
  if (!isNum(data.version) || data.version < 1) errors.push('version 要是正整數');
  else if (data.version > MATERIAL_VERSION)
    errors.push(`這個材質檔是版本 ${data.version}，比引擎支援的（${MATERIAL_VERSION}）新，請更新引擎`);
  const type = data.type;
  if (!MATERIAL_FILE_TYPES.includes(type as MaterialFileType))
    errors.push(`type 要是 ${MATERIAL_FILE_TYPES.join('、')}，收到 ${JSON.stringify(type)}`);
  if (!isObject(data.params)) errors.push('params 要是物件');
  else
    for (const [key, v] of Object.entries(data.params)) {
      const info = BY_KEY.get(key);
      if (!info) {
        errors.push(`params.${key}：不認得這個參數`);
        continue;
      }
      if (info.physical && type === 'standard') {
        errors.push(`params.${key}：只有 type "physical" 才有（${info.label}）`);
        continue;
      }
      const e = checkParam(info, v);
      if (e) errors.push(`params.${key}（${info.label}）${e}，收到 ${JSON.stringify(v)}`);
    }
  if (data.editor !== undefined && !isObject(data.editor)) errors.push('editor 要是物件');
  return errors;
}

/**
 * 讀取材質檔（文字或已經解析的 JSON）；不正確時丟出錯誤（列出全部的問題）
 * @param input 檔案內容
 */
export function parseMaterialFile(input: string | unknown): MaterialFile {
  let data: unknown = input;
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input);
    } catch (error) {
      throw new Error(`不是正確的 JSON：${(error as Error).message}`);
    }
  }
  const errors = checkMaterialFile(data);
  if (errors.length) throw new Error(errors.join('\n'));
  return data as MaterialFile;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * 只留下和預設值不同的參數，依 MATERIAL_PARAMS 的順序排列；standard 時拿掉 physical 的參數
 * @param type 種類
 * @param params 參數
 */
export function cleanMaterialParams(type: MaterialFileType, params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const info of MATERIAL_PARAMS) {
    if (!(info.key in params)) continue;
    if (info.physical && type !== 'physical') continue;
    let v = params[info.key];
    if (v === undefined || v === '' || (info.kind === 'texture' && v === null)) continue;
    if (info.kind === 'color' && typeof v === 'string') v = v.toLowerCase();
    // [n, n] 的重複、法線強度寫成一個數字
    if ((info.kind === 'scale2' || info.key === 'repeat') && Array.isArray(v) && v.length === 2 && v[0] === v[1])
      v = v[0];
    const def = info.kind === 'vec2' && info.key === 'repeat' ? 1 : info.default;
    if (same(v, def) || same(v, info.default)) continue;
    out[info.key] = v;
  }
  // 不認得的參數保留在最後（檢查會指出來）
  for (const k of Object.keys(params)) if (!BY_KEY.has(k)) out[k] = params[k];
  return out;
}

/**
 * 材質檔轉成文字（參數只留和預設值不同的、順序固定、兩格縮排；數字陣列寫在同一行）
 * @param file 材質檔
 */
export function stringifyMaterialFile(file: MaterialFile): string {
  const out: Record<string, unknown> = {
    format: MATERIAL_FORMAT,
    version: MATERIAL_VERSION,
    type: file.type,
    params: cleanMaterialParams(file.type, file.params),
  };
  if (file.editor && Object.keys(file.editor).length) out.editor = file.editor;
  const text = JSON.stringify(out, null, 2);
  return `${text.replace(/\[\s+([-\d.e,\s]+?)\s+\]/g, (_m, inner: string) => `[${inner.split(/,\s*/).join(', ')}]`)}\n`;
}

/**
 * 新的材質檔
 * @param type 種類
 * @param params 參數
 */
export function createMaterialFile(
  type: MaterialFileType = 'standard',
  params: Record<string, unknown> = {},
): MaterialFile {
  return { format: MATERIAL_FORMAT, version: MATERIAL_VERSION, type, params: cleanMaterialParams(type, params) };
}

/**
 * 材質檔轉成材質描述：{ standard: params } 或 { physical: params }
 * @param file 材質檔
 */
export function materialFileToDesc(file: MaterialFile): Record<string, Record<string, unknown>> {
  return { [file.type]: { ...file.params } };
}

/**
 * 材質描述轉成材質檔（「存成材質檔」用）；不是 standard／physical／顏色時回傳 null
 * @param desc 材質描述，例如 '#ff8800'、{ standard: { color: '#ff8800', roughness: 0.4 } }
 */
export function materialFileFromDesc(desc: unknown): MaterialFile | null {
  if (typeof desc === 'string' && COLOR.test(desc)) return createMaterialFile('standard', { color: desc });
  if (!isObject(desc) || Object.keys(desc).length !== 1) return null;
  const type = Object.keys(desc)[0];
  if (type !== 'standard' && type !== 'physical') return null;
  const params = desc[type];
  if (!isObject(params)) return null;
  const file = createMaterialFile(type, params);
  return checkMaterialFile(file).length ? null : file;
}

// ───────── 載入與快取 ─────────

/** 網址整理成相對於 public 的寫法（materials/brick.material.json） */
export const normalizeMaterialUrl = (url: string) => url.replace(/^\.?\//, '');

const cache = new Map<string, MaterialFile>();
const pending = new Map<string, Promise<MaterialFile>>();
/** 要求過的網址（下載失敗的也算：之後建立了檔案，存檔時一樣重新載入） */
const requested = new Set<string>();
const listeners = new Set<(url: string, file: MaterialFile | null, error: Error | null) => void>();

function fetchMaterialFile(url: string): Promise<MaterialFile> {
  requested.add(url);
  let p = pending.get(url);
  if (!p) {
    p = fetch(url, { cache: 'no-cache' })
      .then((r) => {
        if (!r.ok) throw new Error(`下載材質檔 ${url} 失敗（${r.status}）`);
        return r.text();
      })
      .then((text) => {
        let file: MaterialFile;
        try {
          file = parseMaterialFile(text);
        } catch (error) {
          throw new Error(`材質檔 ${url} 不正確：${(error as Error).message}`);
        }
        cache.set(url, file);
        return file;
      })
      .finally(() => pending.delete(url));
    pending.set(url, p);
  }
  return p;
}

/**
 * 下載材質檔（同一個網址只下載一次）
 * @param url 網址（相對於 public，例如 'materials/brick.material.json'）
 */
export function loadMaterialFile(url: string): Promise<MaterialFile> {
  const key = normalizeMaterialUrl(url);
  const ready = cache.get(key);
  return ready ? Promise.resolve(ready) : fetchMaterialFile(key);
}

/**
 * 已經載入（或登記）的材質檔；還沒有時是 undefined
 * @param url 網址
 */
export function materialFileData(url: string): MaterialFile | undefined {
  return cache.get(normalizeMaterialUrl(url));
}

/**
 * 直接登記材質檔的內容（不用下載；編輯器預覽、測試用）；用到它的材質會更新
 * @param url 網址
 * @param file 材質檔
 */
export function registerMaterialFile(url: string, file: MaterialFile): void {
  const key = normalizeMaterialUrl(url);
  cache.set(key, file);
  for (const fn of listeners) fn(key, file, null);
}

/**
 * 重新下載材質檔，用到它的材質跟著更新（開發時存檔後自動呼叫）
 * @param url 網址
 */
export async function reloadMaterialFile(url: string): Promise<void> {
  const key = normalizeMaterialUrl(url);
  cache.delete(key);
  try {
    const file = await fetchMaterialFile(key);
    for (const fn of listeners) fn(key, file, null);
  } catch (error) {
    for (const fn of listeners) fn(key, null, error as Error);
  }
}

/**
 * 材質檔載入或改了的時候通知（繪製模組用它更新材質）
 * @param fn 收到通知的函式：網址、新的內容（讀不到時 null）、錯誤
 * @returns 取消
 */
export function onMaterialFileChanged(
  fn: (url: string, file: MaterialFile | null, error: Error | null) => void,
): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * 場景檔（含 prefabs）用到的材質檔網址：MeshRenderer 的 material.material、Model 的 materials
 * @param data 場景檔的資料（parseSceneFile 之後或原始的 JSON 都可以）
 */
export function materialFilesOf(data: {
  /** 實體 */
  entities?: readonly {
    components?: Record<string, unknown>;
    overrides?: Record<string, { components?: Record<string, unknown> }>;
  }[];
  /** 預製物件（路徑 → 內容） */
  prefabs?: Record<string, unknown>;
}): string[] {
  const out = new Set<string>();
  const add = (desc: unknown) => {
    const url = desc && typeof desc === 'object' ? (desc as { material?: unknown }).material : undefined;
    if (typeof url === 'string' && url) out.add(normalizeMaterialUrl(url));
  };
  const visit = (components: Record<string, unknown> | undefined) => {
    add((components?.MeshRenderer as { material?: unknown } | undefined)?.material);
    const table = (components?.Model as { materials?: unknown } | undefined)?.materials;
    if (table && typeof table === 'object') for (const d of Object.values(table)) add(d);
  };
  const walk = (d: typeof data) => {
    for (const e of d.entities ?? []) {
      visit(e.components);
      for (const o of Object.values(e.overrides ?? {})) visit(o?.components);
    }
    for (const p of Object.values(d.prefabs ?? {})) if (p && typeof p === 'object') walk(p as typeof data);
  };
  walk(data);
  return [...out];
}

// Vite 開發伺服器：tools/material-files-plugin.ts 在材質檔存檔時送出（打包後整段會被去掉）
if (import.meta.hot) {
  import.meta.hot.on('hero:file-changed', (data: { path: string }) => {
    if (data.path.endsWith('.material.json') && requested.has(normalizeMaterialUrl(data.path)))
      void reloadMaterialFile(data.path);
  });
}
