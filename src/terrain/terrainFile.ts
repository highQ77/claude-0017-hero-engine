/**
 * 地形檔案（public/terrain/<名稱>.terrain.json，地形編輯器存的檔案）與它旁邊的圖：
 *   <名稱>.height.png    高度：16 位元灰階（0～65535 對應 height 的最低到最高）；8 位元灰階也可以讀
 *   <名稱>.splat.png     貼圖混合：RGBA，每個通道是一層貼圖的權重（只有一層貼圖時不需要）
 *   <名稱>.splat2.png    第 5～8 層的貼圖混合（超過 4 層時才有；8 層的權重加起來是 255）
 *   <名稱>.foliage.png   植被密度：RGBA，每個通道一種植被（沒有植被種類時不需要）
 *   <名稱>.foliage2.png  第 5～8 種植被的密度（超過 4 種時才有）
 *
 *   {
 *     "format": "hero-terrain",
 *     "version": 1,
 *     "size": [200, 200],
 *     "height": [-5, 40],
 *     "layers": [
 *       { "name": "草", "color": "#6f8f3a", "texture": "textures/grass.jpg", "tile": 20 },
 *       { "name": "岩石", "color": "#7d776c", "tile": 12 }
 *     ],
 *     "autoPaint": [{ "layer": 1, "slope": [30, 90], "blend": 8 }],
 *     "foliage": []
 *   }
 * - size：寬、深（公尺），地形的中心在實體的位置
 * - height：高度圖的 0 和 65535 對應的高度（公尺）
 * - 高度圖的大小（格點數）就是 PNG 的寬高；貼圖混合、植被可以是別的大小
 * - layers 最多 8 層；texture 可以省略（只用顏色）；有貼圖時顏色會乘上去（白色是原本的顏色）
 * - autoPaint：自動上色的規則（地形編輯器用；遊戲不會自動套用，結果已經存在 splat.png）
 * - water：水面（省略時沒有水）：水位以下的地方有水，顏色依水深從淺到深
 * - editor 只給地形編輯器用
 */
import { FOLIAGE_SHAPE_KINDS, type FoliageShapeKind, type FoliageShapeParams } from './foliageShapes';
import { SURFACE_KINDS, type SurfaceKind } from './surfaces';

/** 檔案的 format 欄位 */
export const TERRAIN_FILE_FORMAT = 'hero-terrain';
/** 目前的版本 */
export const TERRAIN_FILE_VERSION = 1;
/** 最多幾層貼圖（第 5～8 層的權重在 splat2.png） */
export const MAX_TERRAIN_LAYERS = 8;
/** 最多幾種植被（第 5～8 種的密度在 foliage2.png） */
export const MAX_TERRAIN_FOLIAGE = 8;

/** 一層貼圖 */
export interface TerrainLayerDef {
  /** 名稱（給人看的） */
  name: string;
  /** 顏色（'#rrggbb'；有貼圖時乘上去） */
  color: string;
  /** 貼圖的網址（相對網站根目錄，例如 'textures/grass.jpg'；省略時只用顏色） */
  texture?: string;
  /** 貼圖在整塊地形上重複幾次 */
  tile: number;
  /** 程式產生的地表貼圖（草地、泥土、碎石…；有 texture 時用 texture） */
  surface?: SurfaceKind;
  /** 地表貼圖的種子（換一個就是另一張） */
  surfaceSeed?: number;
  /** 依表面的高度混合的強度（0～1，預設 0.6）：越大交界越自然（石頭從草縫裡露出），0 是平平地淡入淡出 */
  heightBlend?: number;
}

/** 自動上色的一條規則：符合高度、坡度範圍的地方畫上這一層（後面的規則蓋過前面的） */
export interface TerrainAutoPaintRule {
  /** 第幾層 */
  layer: number;
  /** 高度範圍（公尺；省略時不限） */
  height?: [number, number];
  /** 坡度範圍（度，0 是平地；省略時不限） */
  slope?: [number, number];
  /** 邊緣漸變的寬度（高度用公尺、坡度用度，預設 2） */
  blend?: number;
  /** 強度（0～1，預設 1） */
  amount?: number;
}

/** 內建的植被形狀（程式產生，可以調參數與種子；見 foliageShapes.ts）：闊葉樹、松樹、灌木、草、花叢、石頭、蘑菇、樹樁、倒木、水晶 */
export type TerrainFoliageShape = FoliageShapeKind;

/** 一種植被（樹、草、石頭…）：依植被密度圖與種子散佈，用 instancing 畫 */
export interface TerrainFoliageDef {
  /** 名稱 */
  name: string;
  /** 模型的網址（glb）；省略時用內建的形狀 */
  model?: string;
  /** 內建的形狀（沒有模型時） */
  shape?: TerrainFoliageShape;
  /** 主要的顏色（內建的形狀用；等於 params.color，舊的檔案用這個） */
  color?: string;
  /** 內建形狀的參數（高度、大小、顏色…，見 FOLIAGE_SHAPES；少的用預設值） */
  params?: FoliageShapeParams;
  /** 內建形狀的種子：換一個數字就是另一個樣子（和散佈的 seed 分開） */
  shapeSeed?: number;
  /** 密度圖畫滿時，每 100 平方公尺幾棵 */
  density: number;
  /** 大小範圍（倍率） */
  scale: [number, number];
  /** 貼齊地面的傾斜（0：一直朝上，1：跟著地面的法線） */
  align: number;
  /** 最大坡度（度；超過的地方不長） */
  maxSlope: number;
  /** 種子（同樣的密度圖、同樣的種子，位置一樣） */
  seed: number;
  /** 高度範圍（公尺；超過的地方不長，例如水面下） */
  height?: [number, number];
  /** 投射陰影（預設：草不投射，其他投射） */
  castShadow?: boolean;
  /** 多遠以內才畫（公尺；0 或省略時一直畫）。草很多時設 60～120 */
  distance?: number;
  /** 有物理時每一棵都有碰撞體（樹幹、石頭；草沒有），預設 false */
  collider?: boolean;
}

/** 水面（湖、海）：水位以下的地方有水；顏色依水深（水位減地面的高度）從淺水到深水，岸邊有一圈白色的浪 */
export interface TerrainWaterDef {
  /** 水位（公尺，地形的區域座標） */
  level: number;
  /** 淺水的顏色 */
  color: string;
  /** 深水的顏色 */
  deepColor: string;
  /** 多深算深水（公尺）：超過這個深度就是深水的顏色、最不透明 */
  depth: number;
  /** 深水的不透明度（0～1） */
  opacity: number;
  /** 波紋的強度（0：平靜，1：波浪明顯） */
  waves: number;
}

/** 水面的預設值（編輯器新增水面時用） */
export function defaultTerrainWater(level = 0): TerrainWaterDef {
  return { level, color: '#3fa7b8', deepColor: '#0d3550', depth: 6, opacity: 0.85, waves: 0.5 };
}

/** 地形檔案的內容 */
export interface TerrainFile {
  /** 固定是 'hero-terrain' */
  format: typeof TERRAIN_FILE_FORMAT;
  /** 版本 */
  version: number;
  /** 寬、深（公尺） */
  size: [number, number];
  /** 高度圖 0 和 65535 對應的高度（公尺） */
  height: [number, number];
  /** 貼圖層（最多 8 層） */
  layers: TerrainLayerDef[];
  /** 自動上色的規則 */
  autoPaint: TerrainAutoPaintRule[];
  /** 植被種類（最多 8 種） */
  foliage: TerrainFoliageDef[];
  /** 水面（省略時沒有水） */
  water?: TerrainWaterDef;
  /** 編輯器用的資料（遊戲不讀） */
  editor?: Record<string, unknown>;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isPair = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every(isNum);
const COLOR = /^#[0-9a-fA-F]{6}$/;

function parseLayer(i: number, raw: unknown): TerrainLayerDef {
  const where = `第 ${i + 1} 層貼圖`;
  if (!isObject(raw)) throw new Error(`${where}要是物件 { name, color, tile }`);
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name : `第 ${i + 1} 層`;
  const color = raw.color ?? '#ffffff';
  if (typeof color !== 'string' || !COLOR.test(color)) throw new Error(`${where}的 color 要是 #rrggbb`);
  const tile = raw.tile ?? 10;
  if (!isNum(tile) || tile <= 0) throw new Error(`${where}的 tile 要是大於 0 的數字`);
  const out: TerrainLayerDef = { name, color: color.toLowerCase(), tile };
  if (raw.surface !== undefined) {
    if (!SURFACE_KINDS.includes(raw.surface as SurfaceKind))
      throw new Error(`${where}的 surface 要是 ${SURFACE_KINDS.join('、')} 其中之一`);
    out.surface = raw.surface as SurfaceKind;
  }
  if (raw.surfaceSeed !== undefined) {
    if (!isNum(raw.surfaceSeed) || raw.surfaceSeed < 0) throw new Error(`${where}的 surfaceSeed 要是 0 以上的數字`);
    out.surfaceSeed = Math.floor(raw.surfaceSeed);
  }
  if (raw.heightBlend !== undefined) {
    if (!isNum(raw.heightBlend) || raw.heightBlend < 0 || raw.heightBlend > 1)
      throw new Error(`${where}的 heightBlend 要是 0～1`);
    out.heightBlend = raw.heightBlend;
  }
  if (raw.texture !== undefined && raw.texture !== '') {
    if (typeof raw.texture !== 'string') throw new Error(`${where}的 texture 要是貼圖的網址`);
    out.texture = raw.texture;
  }
  return out;
}

function parseRule(i: number, raw: unknown, layers: number): TerrainAutoPaintRule {
  const where = `第 ${i + 1} 條自動上色規則`;
  if (!isObject(raw)) throw new Error(`${where}要是物件 { layer, height, slope }`);
  if (!isNum(raw.layer) || !Number.isInteger(raw.layer) || raw.layer < 0 || raw.layer >= layers)
    throw new Error(`${where}的 layer 要是 0～${layers - 1}`);
  const out: TerrainAutoPaintRule = { layer: raw.layer };
  for (const key of ['height', 'slope'] as const) {
    if (raw[key] === undefined) continue;
    if (!isPair(raw[key]) || raw[key][0] > raw[key][1]) throw new Error(`${where}的 ${key} 要是 [最小, 最大]`);
    out[key] = [raw[key][0], raw[key][1]];
  }
  if (raw.blend !== undefined) {
    if (!isNum(raw.blend) || raw.blend < 0) throw new Error(`${where}的 blend 要是 0 以上的數字`);
    out.blend = raw.blend;
  }
  if (raw.amount !== undefined) {
    if (!isNum(raw.amount) || raw.amount < 0 || raw.amount > 1) throw new Error(`${where}的 amount 要是 0～1`);
    out.amount = raw.amount;
  }
  return out;
}

const SHAPES = FOLIAGE_SHAPE_KINDS;

function parseFoliage(i: number, raw: unknown): TerrainFoliageDef {
  const where = `第 ${i + 1} 種植被`;
  if (!isObject(raw)) throw new Error(`${where}要是物件 { name, density, … }`);
  const num = (key: string, def: number, min: number, max = Number.POSITIVE_INFINITY) => {
    const v = raw[key] ?? def;
    if (!isNum(v) || v < min || v > max) throw new Error(`${where}的 ${key} 要是 ${min}～${max} 的數字`);
    return v;
  };
  const scale = raw.scale ?? [0.8, 1.2];
  if (!isPair(scale) || scale[0] <= 0 || scale[0] > scale[1])
    throw new Error(`${where}的 scale 要是 [最小, 最大]（大於 0）`);
  const out: TerrainFoliageDef = {
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : `植被 ${i + 1}`,
    density: num('density', 1, 0),
    scale: [scale[0], scale[1]],
    align: num('align', 0, 0, 1),
    maxSlope: num('maxSlope', 35, 0, 90),
    seed: Math.floor(num('seed', i + 1, 0)),
  };
  if (raw.model !== undefined && raw.model !== '') {
    if (typeof raw.model !== 'string') throw new Error(`${where}的 model 要是模型的網址`);
    out.model = raw.model;
  }
  if (raw.shape !== undefined) {
    if (!SHAPES.includes(raw.shape as never)) throw new Error(`${where}的 shape 要是 ${SHAPES.join('、')} 其中之一`);
    out.shape = raw.shape as TerrainFoliageDef['shape'];
  }
  if (raw.color !== undefined) {
    if (typeof raw.color !== 'string' || !COLOR.test(raw.color)) throw new Error(`${where}的 color 要是 #rrggbb`);
    out.color = raw.color.toLowerCase();
  }
  if (raw.params !== undefined) {
    if (!isObject(raw.params)) throw new Error(`${where}的 params 要是物件`);
    const params: FoliageShapeParams = {};
    for (const [k, v] of Object.entries(raw.params)) {
      if (isNum(v) || (typeof v === 'string' && COLOR.test(v))) params[k] = typeof v === 'string' ? v.toLowerCase() : v;
      else throw new Error(`${where}的 params.${k} 要是數字或 #rrggbb`);
    }
    out.params = params;
  }
  if (raw.shapeSeed !== undefined) out.shapeSeed = Math.floor(num('shapeSeed', 1, 0));
  for (const key of ['castShadow', 'collider'] as const) {
    const v = raw[key];
    if (v === undefined) continue;
    if (typeof v !== 'boolean') throw new Error(`${where}的 ${key} 要是 true 或 false`);
    out[key] = v;
  }
  if (raw.height !== undefined) {
    if (!isPair(raw.height) || raw.height[0] > raw.height[1]) throw new Error(`${where}的 height 要是 [最低, 最高]`);
    out.height = [raw.height[0], raw.height[1]];
  }
  if (raw.distance !== undefined) out.distance = num('distance', 0, 0);
  return out;
}

/**
 * 讀取地形檔案（JSON 文字或已經解析的物件）；格式不對時丟出錯誤，說明是哪裡
 * @param input 檔案內容
 * @example
 * const file = parseTerrainFile(await (await fetch('terrain/island.terrain.json')).text());
 */
export function parseTerrainFile(input: unknown): TerrainFile {
  const data = typeof input === 'string' ? (JSON.parse(input) as unknown) : input;
  if (!isObject(data)) throw new Error('地形檔案要是 JSON 物件');
  if (data.format !== TERRAIN_FILE_FORMAT) throw new Error(`不是地形檔案（format 要是 "${TERRAIN_FILE_FORMAT}"）`);
  if (!isNum(data.version) || data.version > TERRAIN_FILE_VERSION)
    throw new Error(`地形檔案的版本 ${String(data.version)} 太新，請更新引擎`);
  if (!isPair(data.size) || data.size[0] <= 0 || data.size[1] <= 0)
    throw new Error('size 要是 [寬, 深]（公尺，大於 0）');
  if (!isPair(data.height) || data.height[0] >= data.height[1]) throw new Error('height 要是 [最低, 最高]（公尺）');
  const rawLayers = data.layers ?? [];
  if (!Array.isArray(rawLayers)) throw new Error('layers 要是陣列');
  if (rawLayers.length > MAX_TERRAIN_LAYERS) throw new Error(`貼圖最多 ${MAX_TERRAIN_LAYERS} 層`);
  const layers = rawLayers.map((l, i) => parseLayer(i, l));
  if (!layers.length) layers.push({ name: '地面', color: '#7a8a5a', tile: 10 });
  const rawRules = data.autoPaint ?? [];
  if (!Array.isArray(rawRules)) throw new Error('autoPaint 要是陣列');
  const rawFoliage = data.foliage ?? [];
  if (!Array.isArray(rawFoliage)) throw new Error('foliage 要是陣列');
  if (rawFoliage.length > MAX_TERRAIN_FOLIAGE) throw new Error(`植被最多 ${MAX_TERRAIN_FOLIAGE} 種`);
  const out: TerrainFile = {
    format: TERRAIN_FILE_FORMAT,
    version: TERRAIN_FILE_VERSION,
    size: [data.size[0], data.size[1]],
    height: [data.height[0], data.height[1]],
    layers,
    autoPaint: rawRules.map((r, i) => parseRule(i, r, layers.length)),
    foliage: rawFoliage.map((f, i) => parseFoliage(i, f)),
  };
  if (data.water !== undefined) out.water = parseWater(data.water);
  if (data.editor !== undefined) {
    if (!isObject(data.editor)) throw new Error('editor 要是物件');
    out.editor = data.editor;
  }
  return out;
}

function parseWater(raw: unknown): TerrainWaterDef {
  if (!isObject(raw)) throw new Error('water 要是物件 { level, color, … }');
  const def = defaultTerrainWater();
  const num = (key: 'level' | 'depth' | 'opacity' | 'waves', min: number, max: number) => {
    const v = raw[key] ?? def[key];
    if (!isNum(v) || v < min || v > max) throw new Error(`water 的 ${key} 要是 ${min}～${max} 的數字`);
    return v;
  };
  const color = (key: 'color' | 'deepColor') => {
    const v = raw[key] ?? def[key];
    if (typeof v !== 'string' || !COLOR.test(v)) throw new Error(`water 的 ${key} 要是 #rrggbb`);
    return v.toLowerCase();
  };
  return {
    level: num('level', Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY),
    color: color('color'),
    deepColor: color('deepColor'),
    depth: num('depth', 0.01, Number.POSITIVE_INFINITY),
    opacity: num('opacity', 0, 1),
    waves: num('waves', 0, 1),
  };
}

/**
 * 把地形檔案轉成 JSON 文字（存檔用；欄位順序固定，方便版本控制比較差異）
 * @param file 地形檔案
 */
export function stringifyTerrainFile(file: TerrainFile): string {
  const out: Record<string, unknown> = {
    format: TERRAIN_FILE_FORMAT,
    version: TERRAIN_FILE_VERSION,
    size: file.size,
    height: file.height,
    layers: file.layers,
    autoPaint: file.autoPaint,
    foliage: file.foliage,
  };
  if (file.water) out.water = file.water;
  if (file.editor && Object.keys(file.editor).length) out.editor = file.editor;
  return `${JSON.stringify(out, null, 2)}\n`;
}

/**
 * 地形檔案旁邊的圖的網址：'terrain/island.terrain.json' → 'terrain/island.height.png'
 * @param url 地形檔案的網址
 * @param kind 哪一張圖
 */
export function terrainImageUrl(url: string, kind: 'height' | 'splat' | 'splat2' | 'foliage' | 'foliage2'): string {
  if (!url.endsWith('.terrain.json')) throw new Error(`地形檔案的名稱要是 <名稱>.terrain.json：${url}`);
  return `${url.slice(0, -'.terrain.json'.length)}.${kind}.png`;
}

/** 網址統一成相對網站根目錄、沒有開頭的 / 和 ?（快取、比較用） */
export function normalizeTerrainUrl(url: string): string {
  return url.replace(/^\.?\/+/, '').split('?')[0];
}
