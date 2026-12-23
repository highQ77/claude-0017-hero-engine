/**
 * 生成設定檔：public/procgen/<名稱>.procgen.json（格式 hero-procgen，版本 1）
 *
 *   {
 *     "format": "hero-procgen", "version": 1,
 *     "generator": "track", "generatorVersion": 1,
 *     "seed": "spring-cup-3",
 *     "params": { "count": 12, "irregularity": 0.4 },     // 只寫和預設值不同的
 *     "style": { "roadTexture": "textures/asphalt.png" },
 *     "pins": { "room:3": "shop" },
 *     "output": { "prefab": "prefabs/procgen/spring-cup-3.xml", "scene": "scenes/spring-cup-3.xml" },
 *     "editor": { "favorites": ["spring-cup-3", 81] }
 *   }
 */
import { generatorOf } from './generator';
import { checkParams } from './params';

/** 檔案的 format 欄位 */
export const PROCGEN_FILE_FORMAT = 'hero-procgen';
/** 檔案版本 */
export const PROCGEN_FILE_VERSION = 1;

/** 烘焙的輸出位置 */
export interface ProcgenOutput {
  /** 生成的實體寫到這個預製物件檔（每次烘焙覆蓋；預設 prefabs/procgen/<名稱>.xml） */
  prefab?: string;
  /** 第一次烘焙時建立引用它的場景（之後不覆蓋，只更新場景設定，例如 navGrid） */
  scene?: string;
  /** 網格檔與資料檔的資料夾（預設 procgen/<名稱>/） */
  meshes?: string;
}

/** 編輯器用的設定（遊戲不看） */
export interface ProcgenEditorSettings {
  /** 收藏的種子 */
  favorites?: (string | number)[];
  /** 預覽：2d 或 3d */
  view?: '2d' | '3d';
}

/** 生成設定檔的內容 */
export interface ProcgenFile {
  /** 固定是 "hero-procgen" */
  format: typeof PROCGEN_FILE_FORMAT;
  /** 檔案版本（目前是 1） */
  version: number;
  /** 名稱（顯示用；省略時用檔名） */
  name?: string;
  /** 生成器代號：track、dungeon、city 或自己登記的 */
  generator: string;
  /** 存檔時生成器的演算法版本（和現在的不一樣時，重新烘焙的結果可能會變） */
  generatorVersion?: number;
  /** 種子（數字或文字） */
  seed: number | string;
  /** 形狀的參數（只寫和預設值不同的） */
  params?: Record<string, unknown>;
  /** 外觀（顏色、貼圖、預製物件） */
  style?: Record<string, unknown>;
  /** 固定的東西（鍵是生成器定義的，例如 'room:3'、'lot:12'） */
  pins?: Record<string, string>;
  /** 生成的碰撞體放在哪個碰撞層（物理編輯器的名稱）；省略時是預設的層 */
  layer?: string;
  /** 烘焙的輸出位置 */
  output?: ProcgenOutput;
  /** 編輯器用的設定 */
  editor?: ProcgenEditorSettings;
}

/** 檔案的問題 */
export interface ProcgenFileIssue {
  /** 欄位 */
  path: string;
  /** 說明 */
  message: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const SAFE_PATH = /^[\w\-./]+$/;

/**
 * 檢查生成設定檔（沒問題時是空陣列）。生成器還沒登記時是一個問題，也不檢查參數
 * @param input 檔案內容（JSON 物件或文字）
 */
export function checkProcgenFile(input: unknown): ProcgenFileIssue[] {
  let data = input;
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input);
    } catch (error) {
      return [{ path: '', message: `不是 JSON：${(error as Error).message}` }];
    }
  }
  const out: ProcgenFileIssue[] = [];
  if (!isObject(data)) return [{ path: '', message: '要是物件' }];
  if (data.format !== PROCGEN_FILE_FORMAT) out.push({ path: 'format', message: `要是 "${PROCGEN_FILE_FORMAT}"` });
  if (data.version !== PROCGEN_FILE_VERSION) out.push({ path: 'version', message: `要是 ${PROCGEN_FILE_VERSION}` });
  if (typeof data.generator !== 'string' || !data.generator)
    out.push({ path: 'generator', message: '要寫生成器（track、dungeon、city…）' });
  if (!(typeof data.seed === 'string' || (typeof data.seed === 'number' && Number.isFinite(data.seed))))
    out.push({ path: 'seed', message: '種子要是數字或文字' });
  if (data.name !== undefined && typeof data.name !== 'string') out.push({ path: 'name', message: '要是文字' });
  if (data.layer !== undefined && typeof data.layer !== 'string') out.push({ path: 'layer', message: '要是文字' });
  if (data.generatorVersion !== undefined && !Number.isInteger(data.generatorVersion))
    out.push({ path: 'generatorVersion', message: '要是整數' });
  for (const key of ['params', 'style', 'pins', 'output', 'editor'] as const)
    if (data[key] !== undefined && !isObject(data[key])) out.push({ path: key, message: '要是物件' });
  if (isObject(data.pins))
    for (const [k, v] of Object.entries(data.pins))
      if (typeof v !== 'string') out.push({ path: `pins.${k}`, message: '要是文字' });
  if (isObject(data.output))
    for (const [k, v] of Object.entries(data.output)) {
      if (!['prefab', 'scene', 'meshes'].includes(k)) out.push({ path: `output.${k}`, message: '不認識的欄位' });
      else if (typeof v !== 'string' || !SAFE_PATH.test(v) || v.includes('..') || v.startsWith('/'))
        out.push({ path: `output.${k}`, message: '要是 public 裡的相對路徑' });
    }
  const gen = typeof data.generator === 'string' ? generatorOf(data.generator) : undefined;
  if (typeof data.generator === 'string' && data.generator && !gen)
    out.push({ path: 'generator', message: `沒有登記這個生成器：${data.generator}（自訂的要先 registerGenerator）` });
  if (gen) {
    if (isObject(data.params))
      for (const m of checkParams(gen.params, data.params)) out.push({ path: 'params', message: m });
    if (isObject(data.style))
      for (const m of checkParams(gen.style, data.style)) out.push({ path: 'style', message: m });
  }
  return out;
}

/**
 * 讀生成設定檔（有錯誤時拋出）
 * @param input 檔案內容（JSON 物件或文字）
 */
export function parseProcgenFile(input: unknown): ProcgenFile {
  const data = typeof input === 'string' ? JSON.parse(input) : input;
  const issues = checkProcgenFile(data).filter((i) => !(i.path === 'params' || i.path === 'style'));
  if (issues.length) throw new Error(`生成設定檔有錯誤：${issues.map((i) => `${i.path}：${i.message}`).join('；')}`);
  return structuredClone(data) as ProcgenFile;
}

/**
 * 生成設定檔轉成文字（兩格縮排；空的欄位不寫）
 * @param file 生成設定檔
 */
export function stringifyProcgenFile(file: ProcgenFile): string {
  const out: Record<string, unknown> = {
    format: PROCGEN_FILE_FORMAT,
    version: PROCGEN_FILE_VERSION,
  };
  if (file.name) out.name = file.name;
  out.generator = file.generator;
  const gen = generatorOf(file.generator);
  const version = gen?.version ?? file.generatorVersion;
  if (version !== undefined) out.generatorVersion = version;
  out.seed = file.seed;
  if (file.layer) out.layer = file.layer;
  for (const key of ['params', 'style', 'pins', 'output', 'editor'] as const) {
    const v = file[key];
    if (v && Object.keys(v).length) out[key] = v;
  }
  // 只有數字的陣列（控制點、範圍）寫在同一行
  const json = JSON.stringify(out, null, 2).replace(/\[[\s\d.,eE+-]*\]/g, (m) =>
    m.includes('\n')
      ? `[${m
          .slice(1, -1)
          .trim()
          .split(/\s*,\s*/)
          .join(', ')}]`
      : m,
  );
  return `${json}\n`;
}

/**
 * 輸出的位置（補上預設值）
 * @param file 生成設定檔
 * @param name 檔名（不含 .procgen.json）
 */
export function procgenOutput(
  file: ProcgenFile,
  name: string,
): Required<Pick<ProcgenOutput, 'prefab' | 'meshes'>> & ProcgenOutput {
  const meshes = file.output?.meshes ?? `procgen/${name}/`;
  return {
    ...file.output,
    prefab: file.output?.prefab ?? `prefabs/procgen/${name}.xml`,
    meshes: meshes.endsWith('/') ? meshes : `${meshes}/`,
  };
}
