/**
 * 地形檔案（public/terrain/<名稱>.terrain.json，地形編輯器存的檔案）與它旁邊的圖：
 *   <名稱>.height.png    高度：16 位元灰階（0～65535 對應 height 的最低到最高）；8 位元灰階也可以讀
 *   <名稱>.splat.png     貼圖混合：RGBA，每個通道是一層貼圖的權重（只有一層貼圖時不需要）
 *   <名稱>.splat2.png    第 5～8 層的貼圖混合（超過 4 層時才有；8 層的權重加起來是 255）
 *   <名稱>.foliage.png   植被密度：RGBA，每個通道一種植被（沒有植被種類時不需要）
 *   <名稱>.foliage2.png  第 5～8 種植被的密度（超過 4 種時才有）
 *   <名稱>.holes.png     洞：RGBA 的第一個通道，255 是洞（holes 為 true 時才有）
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
 * - lakes：另外的水面（湖、池塘），每一塊有自己的範圍與水位（山上的湖、不同高度的池塘）
 * - paths：路與河的曲線（套用到地形的結果已經在圖裡；河在遊戲裡顯示流動的水；路可以有路面網格、橋、隧道口）
 * - props：擺在地形上的模型（建築、道具；貼著地面，地面改了跟著移動）
 * - decals：貼花（貼在地表上的圖：輪胎痕、裂縫、泥坑…，不佔一層貼圖）
 * - editor 只給地形編輯器用
 */
import { lakeContains } from './lakes';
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
  /**
   * 多遠以外換成假的（impostor：兩片交叉的圖，公尺；0 或省略時不換）。
   * 要比 distance 小；樹、石頭這種三角形多的才需要，例如 80～150
   */
  impostor?: number;
  /** 有物理時每一棵都有碰撞體（樹幹、石頭；草沒有），預設 false */
  collider?: boolean;
  /** 規則（自動長在哪裡；改了地面自動跟著更新） */
  rules?: TerrainFoliageRules;
  /** 一棵一棵擺放的（地形編輯器點一下放一棵）：[x, z, 轉向（度）, 大小]，高度貼著地面 */
  placed?: [number, number, number, number][];
}

/** 植被的規則（都可以省略） */
export interface TerrainFoliageRules {
  /** 跟著這一層貼圖長：那一層的權重就是長出來的機率（不看畫的密度） */
  layer?: number;
  /** 離路、河的邊緣幾公尺內不長 */
  avoidPaths?: number;
  /** 只長在另一種植被附近（例如樹下長灌木）：第幾種植被、幾公尺內 */
  near?: {
    /** 第幾種植被（0 起算） */
    foliage: number;
    /** 幾公尺內 */
    radius: number;
  };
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
  /** 海浪：水面真的上下起伏的高度（公尺，0 或省略時是平的） */
  swell?: number;
  /** 反射天空的程度（0～1，預設 0.6；斜著看時越明顯） */
  reflection?: number;
  /** 風向（度，0～360，預設 30：0 往 +x 吹、90 往 +z）：海浪、波紋往這個方向走 */
  wind?: number;
  /** 種子（正整數，預設 1）：海浪的波長、方向、相位與波紋的花紋；換一個就是不一樣的海 */
  seed?: number;
  /** 水面延伸到地形外面幾公尺（0～5000，預設 0）：島外面一直是海，不用另外放一片海平面；地形外的水深照地形邊緣 */
  extend?: number;
  /** 天空的顏色（反射用，預設 '#9cc7f0'） */
  sky?: string;
  /** 攝影機在水面下時：霧氣與水的顏色（預設 true） */
  underwater?: boolean;
}

/** 路或河（地形編輯器點出來的曲線；套用到地形的結果已經存在高度圖、貼圖混合、植被密度裡） */
export interface TerrainPathDef {
  /** 名稱 */
  name: string;
  /** road：路（壓平、畫路面、清植被），river：河（挖河道、遊戲裡有流動的水） */
  kind: 'road' | 'river';
  /** 控制點 [x, z]（地形的區域座標；曲線穿過每一點；河從第一點流到最後一點） */
  points: [number, number][];
  /** 寬（公尺） */
  width: number;
  /** 兩側漸變回原本地面的寬度（公尺；預設寬度的一半） */
  falloff?: number;
  /** 路面（河床）畫哪一層貼圖（省略時不畫） */
  layer?: number;
  /** 河：深度（公尺，預設 2） */
  depth?: number;
  /** 清掉路上、河裡的植被（預設 true） */
  clearFoliage?: boolean;
  /** 河：水的顏色 */
  color?: string;
  /** 河：流速（波紋往下游移動的速度，預設 1.2） */
  flow?: number;
  /**
   * 河：只畫這個範圍裡的水面 [x0, z0, x1, z1]（地形的區域座標；切成區塊時每一塊只畫自己的那一段，接起來剛好）
   */
  clip?: [number, number, number, number];
  /** 河：水面的高度（沿著河每個取樣點一個；切成區塊時用整張地圖算好，區塊之間的水面接得上） */
  surface?: number[];
  /** 路：產生路面的網格（貼著套用後的地面，兩側有路緣） */
  mesh?: boolean;
  /** 路：路緣的高度（公尺，預設 0.15；0 沒有路緣） */
  curb?: number;
  /** 路：路面的顏色（預設 '#55524d'） */
  roadColor?: string;
  /** 路：是橋（不壓平地面，橋面從起點的地面直直拉到終點的地面，有欄杆、橋墩；遊戲裡走得上去） */
  bridge?: boolean;
  /** 路：隧道口（在起點、終點或兩端放拱門；隧道本身用「洞」工具挖地面、接上模型） */
  tunnel?: 'start' | 'end' | 'both';
  /** 河：陡的地方變成瀑布（白色的水、流得快；預設 true） */
  waterfall?: boolean;
}

/** 另外的水面（湖、池塘）：只畫在 rect 範圍裡、水位以下的地方；沒寫的設定和水面的預設一樣 */
export interface TerrainLakeDef {
  /** 名稱 */
  name: string;
  /** 範圍 [x0, z0, x1, z1]（地形的區域座標，x0 < x1、z0 < z1） */
  rect: [number, number, number, number];
  /** 水位（公尺） */
  level: number;
  /** 範圍裡哪些格子有水（沒有時整個範圍；點一下沿著地形填滿的湖有） */
  mask?: TerrainLakeMask;
  /** 淺水的顏色 */
  color?: string;
  /** 深水的顏色 */
  deepColor?: string;
  /** 多深算深水（公尺） */
  depth?: number;
  /** 深水的不透明度（0～1） */
  opacity?: number;
  /** 波紋（0～1） */
  waves?: number;
}

/** 湖的形狀：範圍切成 size[0] × size[1] 格，每格一個位元（列優先、base64；見 encodeLakeMask） */
export interface TerrainLakeMask {
  /** 格數 [每列幾格, 幾列] */
  size: [number, number];
  /** 位元（base64） */
  bits: string;
}

/** 洞的邊緣的岩石（見 holeRim.ts） */
export interface TerrainHoleRimDef {
  /** 石頭的大小（倍數，預設 1） */
  size?: number;
  /** 間距（公尺，預設 1.6） */
  spacing?: number;
  /** 顏色（預設 #7d776c） */
  color?: string;
}

/** 貼花：貼在地表上的圖（不佔一層貼圖；見 decals.ts） */
export interface TerrainDecalDef {
  /** 內建的種類：'tracks' 輪胎痕、'crack' 裂縫、'puddle' 泥坑、'scorch' 燒焦、'leaves' 落葉（有 image 時不用） */
  kind?: string;
  /** 用專案裡的圖片（網址；透明的地方不畫） */
  image?: string;
  /** 中心（地形的區域座標） */
  x: number;
  /** 中心 */
  z: number;
  /** 大小 [寬, 長]（公尺；省略時用種類的預設） */
  size?: [number, number];
  /** 轉向（度，從上往下看逆時針） */
  rot?: number;
  /** 顏色（乘上去；預設白色） */
  color?: string;
  /** 不透明度（0～1，預設 1） */
  opacity?: number;
}

/** 擺在地形上的模型（建築、道具） */
export interface TerrainPropDef {
  /** 模型的網址（相對網站根目錄，例如 'models/house.glb'） */
  model: string;
  /** 位置（地形的區域座標） */
  x: number;
  /** 位置 */
  z: number;
  /** 離地面多高（公尺，預設 0；負數埋進地裡） */
  y?: number;
  /** 轉向（度，從上往下看逆時針） */
  rot?: number;
  /** 大小（預設 1） */
  scale?: number;
  /** 有物理時加上碰撞體（三角網格，預設 true） */
  collider?: boolean;
  /** 跟著地面傾斜（0：一直朝上，1：貼齊地面的坡度；石頭、帳篷） */
  tilt?: number;
  /** 清掉附近的植被：這個半徑（公尺）裡不長密度畫的植被（一棵一棵擺放的不受影響） */
  clear?: number;
  /** 名稱（遊戲裡用 controller.findProp 找到它，例如門、寶箱） */
  name?: string;
  /** 標籤（controller.findProps 找到一群，例如所有的「寶箱」） */
  tags?: string[];
}

/**
 * (x, z) 的水位：涵蓋這一點的湖、水面裡最高的那個（沒有水時 null）
 * @param file 地形檔案
 * @param x 地形座標的 x
 * @param z 地形座標的 z
 */
export function waterLevelAt(file: TerrainFile, x: number, z: number): number | null {
  let level: number | null = file.water ? file.water.level : null;
  for (const l of file.lakes ?? []) if ((level === null || l.level > level) && lakeContains(l, x, z)) level = l.level;
  return level;
}

/**
 * 區塊的邊外面一格的高度（切成區塊時存的，相鄰區塊的高度）：邊上的法線用兩邊的高度算，接縫的光影接得上。
 * left：x 小的那一邊（每列一個，第 r 列），right：x 大的那一邊，top：z 小的那一邊（每行一個），bottom：z 大的那一邊
 */
export interface TerrainEdges {
  /** x 小的那一邊外面一格的高度（每列一個，第 r 列；公尺） */
  left?: number[];
  /** x 大的那一邊外面一格的高度（每列一個） */
  right?: number[];
  /** z 小的那一邊外面一格的高度（每行一個，第 c 行） */
  top?: number[];
  /** z 大的那一邊外面一格的高度（每行一個） */
  bottom?: number[];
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
  /** 路與河（省略時沒有） */
  paths?: TerrainPathDef[];
  /** 另外的水面：湖、池塘（省略時沒有） */
  lakes?: TerrainLakeDef[];
  /** 擺在地形上的模型（省略時沒有） */
  props?: TerrainPropDef[];
  /** 貼花：貼在地表上的圖（輪胎痕、裂縫、泥坑…；省略時沒有） */
  decals?: TerrainDecalDef[];
  /** 有洞（地形上挖的洞，例如洞穴入口；洞在 holes.png） */
  holes?: boolean;
  /** 洞的邊緣放一圈岩石（省略時不放） */
  holeRim?: TerrainHoleRimDef;
  /** 切成區塊時：邊外面一格的高度（相鄰區塊的；接縫的光影接得上） */
  edges?: TerrainEdges;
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
  if (raw.impostor !== undefined) out.impostor = num('impostor', 0, 0);
  if (raw.rules !== undefined) {
    if (!isObject(raw.rules)) throw new Error(`${where}的 rules 要是物件`);
    const r = raw.rules;
    const rules: TerrainFoliageRules = {};
    if (r.layer !== undefined) {
      if (!isNum(r.layer) || !Number.isInteger(r.layer) || r.layer < 0)
        throw new Error(`${where}的 rules.layer 要是第幾層`);
      rules.layer = r.layer;
    }
    if (r.avoidPaths !== undefined) {
      if (!isNum(r.avoidPaths) || r.avoidPaths < 0) throw new Error(`${where}的 rules.avoidPaths 要是 0 以上的數字`);
      rules.avoidPaths = r.avoidPaths;
    }
    if (r.near !== undefined) {
      const n = r.near;
      if (
        !isObject(n) ||
        !isNum(n.foliage) ||
        !Number.isInteger(n.foliage) ||
        n.foliage < 0 ||
        !isNum(n.radius) ||
        n.radius <= 0
      )
        throw new Error(`${where}的 rules.near 要是 { foliage: 第幾種, radius: 公尺 }`);
      rules.near = { foliage: n.foliage, radius: n.radius };
    }
    if (Object.keys(rules).length) out.rules = rules;
  }
  if (raw.placed !== undefined) {
    if (
      !Array.isArray(raw.placed) ||
      !raw.placed.every((p) => Array.isArray(p) && p.length === 4 && p.every(isNum) && (p[3] as number) > 0)
    )
      throw new Error(`${where}的 placed 要是 [[x, z, 轉向, 大小], …]`);
    out.placed = (raw.placed as [number, number, number, number][]).map((p) => [p[0], p[1], p[2], p[3]]);
  }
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
  out.foliage.forEach((f, i) => {
    if (f.rules?.layer !== undefined && f.rules.layer >= layers.length)
      throw new Error(`第 ${i + 1} 種植被的 rules.layer 要是 0～${layers.length - 1}`);
    if (f.rules?.near && (f.rules.near.foliage >= out.foliage.length || f.rules.near.foliage === i))
      throw new Error(`第 ${i + 1} 種植被的 rules.near.foliage 要是另一種植被（0～${out.foliage.length - 1}）`);
  });
  if (data.water !== undefined) out.water = parseWater(data.water);
  if (data.holes !== undefined) {
    if (typeof data.holes !== 'boolean') throw new Error('holes 要是 true 或 false');
    if (data.holes) out.holes = true;
    if (data.holeRim !== undefined) {
      const r = data.holeRim;
      if (!isObject(r)) throw new Error('holeRim 要是物件 { size?, spacing?, color? }');
      const rim: TerrainHoleRimDef = {};
      if (r.size !== undefined) {
        if (!isNum(r.size) || r.size <= 0) throw new Error('holeRim 的 size 要是大於 0 的數字');
        rim.size = r.size;
      }
      if (r.spacing !== undefined) {
        if (!isNum(r.spacing) || r.spacing < 0.2) throw new Error('holeRim 的 spacing 要是 0.2 以上的數字（公尺）');
        rim.spacing = r.spacing;
      }
      if (r.color !== undefined) {
        if (typeof r.color !== 'string' || !COLOR.test(r.color)) throw new Error('holeRim 的 color 要是 #rrggbb');
        rim.color = r.color.toLowerCase();
      }
      out.holeRim = rim;
    }
  }
  if (data.paths !== undefined) {
    if (!Array.isArray(data.paths)) throw new Error('paths 要是陣列');
    out.paths = data.paths.map((p, i) => parsePath(i, p, layers.length));
  }
  if (data.lakes !== undefined) {
    if (!Array.isArray(data.lakes)) throw new Error('lakes 要是陣列');
    out.lakes = data.lakes.map((l, i) => parseLake(i, l));
  }
  if (data.decals !== undefined) {
    if (!Array.isArray(data.decals)) throw new Error('decals 要是陣列');
    out.decals = data.decals.map((d, i) => parseDecal(i, d));
  }
  if (data.props !== undefined) {
    if (!Array.isArray(data.props)) throw new Error('props 要是陣列');
    out.props = data.props.map((p, i) => parseProp(i, p));
  }
  if (data.edges !== undefined) {
    if (!isObject(data.edges)) throw new Error('edges 要是物件 { left, right, top, bottom }');
    const edges: TerrainEdges = {};
    for (const side of ['left', 'right', 'top', 'bottom'] as const) {
      const v = data.edges[side];
      if (v === undefined) continue;
      if (!Array.isArray(v) || !v.every(isNum)) throw new Error(`edges.${side} 要是數字的陣列`);
      edges[side] = v as number[];
    }
    out.edges = edges;
  }
  if (data.editor !== undefined) {
    if (!isObject(data.editor)) throw new Error('editor 要是物件');
    out.editor = data.editor;
  }
  return out;
}

function parsePath(i: number, raw: unknown, layers: number): TerrainPathDef {
  const where = `第 ${i + 1} 條路（河）`;
  if (!isObject(raw)) throw new Error(`${where}要是物件 { name, kind, points, width }`);
  if (raw.kind !== 'road' && raw.kind !== 'river') throw new Error(`${where}的 kind 要是 "road" 或 "river"`);
  if (!Array.isArray(raw.points) || !raw.points.every(isPair)) throw new Error(`${where}的 points 要是 [[x, z], …]`);
  if (!isNum(raw.width) || raw.width <= 0) throw new Error(`${where}的 width 要是大於 0 的數字`);
  const out: TerrainPathDef = {
    name:
      typeof raw.name === 'string' && raw.name.trim() ? raw.name : raw.kind === 'road' ? `路 ${i + 1}` : `河 ${i + 1}`,
    kind: raw.kind,
    points: (raw.points as [number, number][]).map((p) => [p[0], p[1]]),
    width: raw.width,
  };
  for (const key of ['falloff', 'depth', 'flow'] as const) {
    if (raw[key] === undefined) continue;
    if (!isNum(raw[key]) || (raw[key] as number) < 0) throw new Error(`${where}的 ${key} 要是 0 以上的數字`);
    out[key] = raw[key] as number;
  }
  if (raw.layer !== undefined) {
    if (!isNum(raw.layer) || !Number.isInteger(raw.layer) || raw.layer < 0 || raw.layer >= layers)
      throw new Error(`${where}的 layer 要是 0～${layers - 1}`);
    out.layer = raw.layer;
  }
  if (raw.clearFoliage !== undefined) {
    if (typeof raw.clearFoliage !== 'boolean') throw new Error(`${where}的 clearFoliage 要是 true 或 false`);
    out.clearFoliage = raw.clearFoliage;
  }
  if (raw.color !== undefined) {
    if (typeof raw.color !== 'string' || !COLOR.test(raw.color)) throw new Error(`${where}的 color 要是 #rrggbb`);
    out.color = raw.color.toLowerCase();
  }
  if (raw.clip !== undefined) {
    const c = raw.clip;
    if (!Array.isArray(c) || c.length !== 4 || !c.every(isNum) || c[0] >= c[2] || c[1] >= c[3])
      throw new Error(`${where}的 clip 要是 [x0, z0, x1, z1]（x0 < x1、z0 < z1）`);
    out.clip = [c[0], c[1], c[2], c[3]];
  }
  if (raw.surface !== undefined) {
    if (!Array.isArray(raw.surface) || !raw.surface.every(isNum)) throw new Error(`${where}的 surface 要是數字的陣列`);
    out.surface = raw.surface as number[];
  }
  for (const key of ['mesh', 'bridge', 'waterfall'] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== 'boolean') throw new Error(`${where}的 ${key} 要是 true 或 false`);
    out[key] = raw[key] as boolean;
  }
  if (raw.curb !== undefined) {
    if (!isNum(raw.curb) || raw.curb < 0 || raw.curb > 5) throw new Error(`${where}的 curb 要是 0～5 的數字`);
    out.curb = raw.curb;
  }
  if (raw.roadColor !== undefined) {
    if (typeof raw.roadColor !== 'string' || !COLOR.test(raw.roadColor))
      throw new Error(`${where}的 roadColor 要是 #rrggbb`);
    out.roadColor = raw.roadColor.toLowerCase();
  }
  if (raw.tunnel !== undefined) {
    if (raw.tunnel !== 'start' && raw.tunnel !== 'end' && raw.tunnel !== 'both')
      throw new Error(`${where}的 tunnel 要是 "start"、"end" 或 "both"`);
    out.tunnel = raw.tunnel;
  }
  return out;
}

function parseLake(i: number, raw: unknown): TerrainLakeDef {
  const where = `第 ${i + 1} 個湖`;
  if (!isObject(raw)) throw new Error(`${where}要是物件 { name, rect, level }`);
  const r = raw.rect;
  if (!Array.isArray(r) || r.length !== 4 || !r.every(isNum) || r[0] >= r[2] || r[1] >= r[3])
    throw new Error(`${where}的 rect 要是 [x0, z0, x1, z1]（x0 < x1、z0 < z1）`);
  if (!isNum(raw.level)) throw new Error(`${where}的 level 要是數字`);
  const out: TerrainLakeDef = {
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : `湖 ${i + 1}`,
    rect: [r[0], r[1], r[2], r[3]],
    level: raw.level,
  };
  if (raw.mask !== undefined) {
    const m = raw.mask;
    const size = isObject(m) ? m.size : null;
    if (
      !isObject(m) ||
      !Array.isArray(size) ||
      size.length !== 2 ||
      !size.every((v) => Number.isInteger(v) && (v as number) > 0) ||
      typeof m.bits !== 'string' ||
      m.bits.length < Math.ceil(((size[0] as number) * (size[1] as number)) / 8 / 3) * 4
    )
      throw new Error(`${where}的 mask 要是 { size: [格數, 列數], bits: base64 }`);
    out.mask = { size: [size[0] as number, size[1] as number], bits: m.bits };
  }
  for (const key of ['color', 'deepColor'] as const) {
    const v = raw[key];
    if (v === undefined) continue;
    if (typeof v !== 'string' || !COLOR.test(v)) throw new Error(`${where}的 ${key} 要是 #rrggbb`);
    out[key] = v.toLowerCase();
  }
  for (const [key, min, max] of [
    ['depth', 0.01, 1000],
    ['opacity', 0, 1],
    ['waves', 0, 1],
  ] as const) {
    const v = raw[key];
    if (v === undefined) continue;
    if (!isNum(v) || v < min || v > max) throw new Error(`${where}的 ${key} 要是 ${min}～${max} 的數字`);
    out[key] = v;
  }
  return out;
}

function parseDecal(i: number, raw: unknown): TerrainDecalDef {
  const where = `第 ${i + 1} 個貼花（decals）`;
  if (!isObject(raw)) throw new Error(`${where}要是物件 { kind 或 image, x, z }`);
  if (!isNum(raw.x) || !isNum(raw.z)) throw new Error(`${where}的 x、z 要是數字`);
  const out: TerrainDecalDef = { x: raw.x, z: raw.z };
  if (raw.image !== undefined) {
    if (typeof raw.image !== 'string' || !raw.image) throw new Error(`${where}的 image 要是圖片的網址`);
    out.image = raw.image;
  } else {
    if (typeof raw.kind !== 'string' || !DECAL_KIND_NAMES.includes(raw.kind))
      throw new Error(`${where}的 kind 要是 ${DECAL_KIND_NAMES.join('、')} 之一（或給 image）`);
    out.kind = raw.kind;
  }
  if (raw.size !== undefined) {
    const s = raw.size;
    if (!Array.isArray(s) || s.length !== 2 || !s.every((v) => isNum(v) && v > 0))
      throw new Error(`${where}的 size 要是 [寬, 長]（公尺，大於 0）`);
    out.size = [s[0] as number, s[1] as number];
  }
  if (raw.rot !== undefined) {
    if (!isNum(raw.rot)) throw new Error(`${where}的 rot 要是數字`);
    out.rot = raw.rot;
  }
  if (raw.color !== undefined) {
    if (typeof raw.color !== 'string' || !COLOR.test(raw.color)) throw new Error(`${where}的 color 要是 #rrggbb`);
    out.color = raw.color.toLowerCase();
  }
  if (raw.opacity !== undefined) {
    if (!isNum(raw.opacity) || raw.opacity < 0 || raw.opacity > 1)
      throw new Error(`${where}的 opacity 要是 0～1 的數字`);
    out.opacity = raw.opacity;
  }
  return out;
}

/** 內建的貼花種類（和 decals.ts 的 DECAL_KINDS 一樣） */
const DECAL_KIND_NAMES = ['tracks', 'crack', 'puddle', 'scorch', 'leaves'];

function parseProp(i: number, raw: unknown): TerrainPropDef {
  const where = `第 ${i + 1} 個模型（props）`;
  if (!isObject(raw)) throw new Error(`${where}要是物件 { model, x, z }`);
  if (typeof raw.model !== 'string' || !raw.model) throw new Error(`${where}的 model 要是模型的網址`);
  if (!isNum(raw.x) || !isNum(raw.z)) throw new Error(`${where}的 x、z 要是數字`);
  const out: TerrainPropDef = { model: raw.model, x: raw.x, z: raw.z };
  for (const key of ['y', 'rot'] as const) {
    if (raw[key] === undefined) continue;
    if (!isNum(raw[key])) throw new Error(`${where}的 ${key} 要是數字`);
    out[key] = raw[key] as number;
  }
  if (raw.scale !== undefined) {
    if (!isNum(raw.scale) || raw.scale <= 0) throw new Error(`${where}的 scale 要是大於 0 的數字`);
    out.scale = raw.scale;
  }
  if (raw.collider !== undefined) {
    if (typeof raw.collider !== 'boolean') throw new Error(`${where}的 collider 要是 true 或 false`);
    out.collider = raw.collider;
  }
  if (raw.tilt !== undefined) {
    if (!isNum(raw.tilt) || raw.tilt < 0 || raw.tilt > 1) throw new Error(`${where}的 tilt 要是 0～1 的數字`);
    out.tilt = raw.tilt;
  }
  if (raw.clear !== undefined) {
    if (!isNum(raw.clear) || raw.clear < 0) throw new Error(`${where}的 clear 要是 0 以上的數字（公尺）`);
    out.clear = raw.clear;
  }
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string') throw new Error(`${where}的 name 要是文字`);
    if (raw.name) out.name = raw.name;
  }
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags) || !raw.tags.every((t) => typeof t === 'string'))
      throw new Error(`${where}的 tags 要是文字的陣列`);
    const tags = (raw.tags as string[]).filter(Boolean);
    if (tags.length) out.tags = tags;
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
  const out: TerrainWaterDef = {
    level: num('level', Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY),
    color: color('color'),
    deepColor: color('deepColor'),
    depth: num('depth', 0.01, Number.POSITIVE_INFINITY),
    opacity: num('opacity', 0, 1),
    waves: num('waves', 0, 1),
  };
  if (raw.swell !== undefined) {
    if (!isNum(raw.swell) || raw.swell < 0 || raw.swell > 20) throw new Error('water 的 swell 要是 0～20 的數字');
    out.swell = raw.swell;
  }
  if (raw.reflection !== undefined) {
    if (!isNum(raw.reflection) || raw.reflection < 0 || raw.reflection > 1)
      throw new Error('water 的 reflection 要是 0～1 的數字');
    out.reflection = raw.reflection;
  }
  if (raw.wind !== undefined) {
    if (!isNum(raw.wind) || raw.wind < 0 || raw.wind > 360) throw new Error('water 的 wind 要是 0～360 的數字（度）');
    out.wind = raw.wind;
  }
  if (raw.extend !== undefined) {
    if (!isNum(raw.extend) || raw.extend < 0 || raw.extend > 5000)
      throw new Error('water 的 extend 要是 0～5000 的數字（公尺）');
    out.extend = raw.extend;
  }
  if (raw.seed !== undefined) {
    if (!Number.isInteger(raw.seed) || (raw.seed as number) < 1) throw new Error('water 的 seed 要是正整數');
    out.seed = raw.seed as number;
  }
  if (raw.sky !== undefined) {
    if (typeof raw.sky !== 'string' || !COLOR.test(raw.sky)) throw new Error('water 的 sky 要是 #rrggbb');
    out.sky = raw.sky.toLowerCase();
  }
  if (raw.underwater !== undefined) {
    if (typeof raw.underwater !== 'boolean') throw new Error('water 的 underwater 要是 true 或 false');
    out.underwater = raw.underwater;
  }
  return out;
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
  if (file.paths?.length) out.paths = file.paths;
  if (file.lakes?.length) out.lakes = file.lakes;
  if (file.props?.length) out.props = file.props;
  if (file.decals?.length) out.decals = file.decals;
  if (file.holes) out.holes = true;
  if (file.holeRim) out.holeRim = file.holeRim;
  if (file.edges && Object.keys(file.edges).length) out.edges = file.edges;
  if (file.editor && Object.keys(file.editor).length) out.editor = file.editor;
  return `${JSON.stringify(out, null, 2)}\n`;
}

/**
 * 地形檔案旁邊的圖的網址：'terrain/island.terrain.json' → 'terrain/island.height.png'
 * @param url 地形檔案的網址
 * @param kind 哪一張圖
 */
export function terrainImageUrl(
  url: string,
  kind: 'height' | 'splat' | 'splat2' | 'foliage' | 'foliage2' | 'holes',
): string {
  if (!url.endsWith('.terrain.json')) throw new Error(`地形檔案的名稱要是 <名稱>.terrain.json：${url}`);
  return `${url.slice(0, -'.terrain.json'.length)}.${kind}.png`;
}

/** 網址統一成相對網站根目錄、沒有開頭的 / 和 ?（快取、比較用） */
export function normalizeTerrainUrl(url: string): string {
  return url.replace(/^\.?\/+/, '').split('?')[0];
}
