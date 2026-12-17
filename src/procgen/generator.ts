/**
 * 生成器的共用架構：登記生成器、用種子與參數產生「配置」（純資料），再「建造」成場景檔的實體與網格。
 *
 *   配置（layout）：曲線、房間、格子、街道圖、擺放點——很快，編輯器的 2D 預覽只看它
 *   建造（build）：配置 → 實體（MeshRenderer、Collider、Light、預製物件）＋網格（MeshData）＋其他資料（賽道、道路圖）
 *
 * 同一個種子＋同樣的參數＋同一個生成器版本 → 每次結果完全一樣。
 */
import { Random } from '../math/Random';
import type { MeshData } from '../render/meshFile';
import type { SceneFileEntity } from '../scene/SceneFile';
import type { GroundEdit, ProcgenGround } from './ground';
import { type ParamSpec, type ParamValues, resolveParams } from './params';

/** 生成的問題（驗證結果） */
export interface ProcgenIssue {
  /** error：結果不能用（例如護欄交叉、房間走不到）；warn：可以用但不理想 */
  level: 'error' | 'warn';
  /** 說明 */
  message: string;
  /** 位置 [x, z]（編輯器在預覽上標出來） */
  at?: [number, number];
}

/** 建造的結果 */
export interface ProcgenBuild {
  /**
   * 實體（parent 是同一份清單裡的 id；沒有 parent 的放在根節點底下）。
   * 網格用幾何描述 { mesh: '@名稱' } 引用 meshes 裡的網格，烘焙時換成檔案的網址
   */
  entities: SceneFileEntity[];
  /** 網格（名稱 → 網格資料） */
  meshes: Record<string, MeshData>;
  /** 其他資料（名稱 → JSON，烘焙時寫成 <名稱>.json；例如賽道的中心線、道路圖） */
  data?: Record<string, unknown>;
  /** 場景設定（例如地城的 navGrid）：第一次烘焙建立場景時寫進去，之後重新烘焙時更新 */
  settings?: Record<string, unknown>;
  /**
   * 地形要讓路（沿著賽道整平、清掉植被）：烘焙時另外寫一份讓路後的地形，預製物件裡放一個 Terrain 實體引用它；
   * 執行時生成的用 applyGroundEdit 自己套用
   */
  ground?: GroundEdit;
}

/** 生成時的環境（呼叫的人準備好的資料） */
export interface ProcgenContext {
  /** 地形的高度（參數裡有 terrain 參數、而且載入了地形時才有） */
  ground?: ProcgenGround;
}

/** 2D 預覽的畫法設定 */
export interface Draw2DOptions {
  /** 一個畫面像素是幾公尺（畫線的粗細用） */
  pixel: number;
  /** 滑鼠指著的東西（pick 回傳的 id） */
  hover?: string | null;
  /** 選取的東西 */
  selected?: string | null;
  /** 要標出來的問題位置 */
  issues?: readonly ProcgenIssue[];
}

/** 生成器的定義 */
export interface GeneratorDef<L = unknown> {
  /** 代號（檔案的 generator 欄位，例如 'track'） */
  id: string;
  /** 演算法版本：改了演算法（同一個種子的結果會變）就加一 */
  version: number;
  /** 名稱 */
  label: string;
  /** 說明 */
  description?: string;
  /** 形狀的參數 */
  params: readonly ParamSpec[];
  /** 外觀的參數（顏色、貼圖、預製物件）：只影響建造，不影響配置 */
  style: readonly ParamSpec[];
  /**
   * 產生配置
   * @param rng 種子決定的亂數（不要用 Math.random）
   * @param params 參數（已經補上預設值）
   * @param pins 固定的東西（例如 { 'room:3': 'shop' }）
   * @param context 地形的高度（有的話；舊的呼叫方式沒給時當成 {}）
   */
  layout(rng: Random, params: ParamValues, pins: Readonly<Record<string, string>>, context?: ProcgenContext): L;
  /**
   * 檢查配置（自己交叉、走不到…）
   * @param layout 配置
   * @param params 參數
   */
  validate?(layout: L, params: ParamValues): ProcgenIssue[];
  /**
   * 建造：配置 → 實體、網格
   * @param layout 配置
   * @param params 參數
   * @param style 外觀
   * @param context 地形的高度（有的話；沒給時當成 {}）
   */
  build(layout: L, params: ParamValues, style: ParamValues, context?: ProcgenContext): ProcgenBuild;
  /**
   * 範圍 [minX, minZ, maxX, maxZ]（2D 預覽用來縮放）
   * @param layout 配置
   */
  bounds(layout: L): [number, number, number, number];
  /**
   * 畫 2D 預覽（座標已經換成公尺：x 往右、z 往下）
   * @param ctx 2D 畫布
   * @param layout 配置
   * @param options 一個像素幾公尺、滑鼠指著的、選取的、問題
   */
  draw2d?(ctx: CanvasRenderingContext2D, layout: L, options: Draw2DOptions): void;
  /**
   * 統計（顯示在編輯器的右邊）
   * @param layout 配置
   */
  stats?(layout: L): Record<string, string | number>;
  /**
   * 某個位置是什麼（滑鼠移上去）：回傳 { id, text }；id 可以當 pins 的鍵
   * @param layout 配置
   * @param x 世界座標 x
   * @param z 世界座標 z
   */
  pick?(layout: L, x: number, z: number): { id: string; text: string; pins?: readonly string[] } | null;
}

const registry = new Map<string, GeneratorDef<never>>();

/**
 * 登記生成器（內建 track、dungeon、city；專案可以登記自己的）。回傳取消登記的函式
 * @param def 生成器的定義
 */
export function registerGenerator<L>(def: GeneratorDef<L>): () => void {
  registry.set(def.id, def as unknown as GeneratorDef<never>);
  return () => {
    if (registry.get(def.id) === (def as unknown)) registry.delete(def.id);
  };
}

/**
 * 找生成器（沒有時是 undefined）
 * @param id 代號
 */
export function generatorOf(id: string): GeneratorDef<unknown> | undefined {
  return registry.get(id) as GeneratorDef<unknown> | undefined;
}

/** 所有登記的生成器 */
export function generators(): GeneratorDef<unknown>[] {
  return [...registry.values()] as GeneratorDef<unknown>[];
}

/**
 * 從主亂數分出一個子步驟自己的亂數：之後在中間加一個步驟，其他步驟的結果不會跟著變
 * @param rng 主亂數
 * @param name 步驟名稱
 */
export function forkRandom(rng: Random, name: string): Random {
  return new Random(`${rng.seed}/${name}`);
}

/** generateLayout 的輸入 */
export interface GenerateInput {
  /** 生成器代號 */
  generator: string;
  /** 種子（數字或文字） */
  seed: number | string;
  /** 參數（省略的用預設值） */
  params?: Readonly<ParamValues>;
  /** 固定的東西 */
  pins?: Readonly<Record<string, string>>;
  /** 地形的高度（參數有 terrain 時，先載入地形再給；沒給時當成平地） */
  ground?: ProcgenGround;
}

/** generateLayout 的結果 */
export interface GeneratedLayout<L = unknown> {
  /** 生成器 */
  generator: GeneratorDef<L>;
  /** 配置 */
  layout: L;
  /** 用到的參數（補上預設值） */
  params: ParamValues;
  /** 問題 */
  issues: ProcgenIssue[];
  /** 花了多久（毫秒） */
  ms: number;
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * 產生配置（很快；不建造網格）
 * @param input 生成器、種子、參數
 */
export function generateLayout(input: GenerateInput): GeneratedLayout {
  const gen = generatorOf(input.generator);
  if (!gen) throw new Error(`沒有生成器「${input.generator}」（可用：${[...registry.keys()].join('、')}）`);
  const t0 = now();
  const params = resolveParams(gen.params, input.params);
  const layout = gen.layout(new Random(input.seed), params, input.pins ?? {}, contextOf(input));
  const issues = gen.validate?.(layout, params) ?? [];
  return { generator: gen, layout, params, issues, ms: now() - t0 };
}

/**
 * 生成時的環境
 * @param input 有沒有 ground
 */
export function contextOf(input: Pick<GenerateInput, 'ground'>): ProcgenContext {
  return input.ground ? { ground: input.ground } : {};
}
