/**
 * 圖集設定檔（public/atlases/<名稱>.atlas.json，格式 hero-atlas）：哪些圖打包在一起、九宮格與中心點、
 * 格子圖（sprite sheet）的切法、影格動畫。
 *
 * 開發時圖片照樣一張一張讀（public 的原檔），引擎只從這裡拿動畫、九宮格、中心點；
 * node hero build 時才依這份設定把圖打包成圖集的頁面（tools/atlas-build.ts），
 * 打包後的對照表見 atlas.ts。
 *
 * 這個檔案只有資料與檢查，沒有 three、DOM：開發伺服器、打包工具、編輯器、測試都用它。
 */

/** 固定的格式名稱（用來認出這是圖集設定檔） */
export const ATLAS_FILE_FORMAT = 'hero-atlas';
/** 目前的檔案版本 */
export const ATLAS_FILE_VERSION = 1;

/** 打包的選項 */
export interface AtlasPackOptions {
  /** 一頁最大邊長（像素；手機建議 2048） */
  maxSize: number;
  /** 圖與圖的間距（像素） */
  padding: number;
  /** 邊緣往外複製幾像素（縮放時邊緣不會滲進隔壁的顏色） */
  extrude: number;
  /** 去掉四周全透明的部分（載入時補回原尺寸） */
  trim: boolean;
  /** 頁面尺寸用 2 的次方（給要 mipmap 的貼圖） */
  powerOfTwo: boolean;
  /** 打包時縮放（0.5 是一半大小）；1 是原尺寸 */
  scale: number;
}

/** 打包選項的預設值 */
export const DEFAULT_ATLAS_PACK: Readonly<AtlasPackOptions> = Object.freeze({
  maxSize: 2048,
  padding: 2,
  extrude: 1,
  trim: true,
  powerOfTwo: false,
  scale: 1,
});

/** 一張圖的附加資料 */
export interface AtlasSpriteSettings {
  /** 九宮格（圖片像素，"16" 或 "上 右 下 左"）：介面沒寫 bgSlice 時用這個 */
  slice?: string;
  /** 九宮格邊框在畫面上的寬度（省略同 slice） */
  sliceWidth?: string;
  /** 中心點（0～1，[0.5, 1] 是底部中間） */
  pivot?: [number, number];
}

/** 已經排好格子的圖（sprite sheet）：照格子切成影格「檔名#索引」 */
export interface AtlasSheet {
  /** 幾欄 */
  cols: number;
  /** 幾列 */
  rows: number;
  /** 實際有幾格（最後一列沒排滿時）；省略是 cols × rows */
  count?: number;
  /** 圖片四周的留白（像素） */
  margin?: number;
  /** 格子之間的間距（像素） */
  spacing?: number;
}

/** 動畫的一格 */
export interface AtlasAnimationFrame {
  /** 圖片（相對 public）或格子圖的影格（"fx/boom.png#3"） */
  image: string;
  /** 這一格停幾秒；省略是 1 ÷ fps */
  duration?: number;
}

/** 播放的方向 */
export type AtlasAnimationMode = 'forward' | 'reverse' | 'pingpong';

/** 影格動畫 */
export interface AtlasAnimationDef {
  /** 影格：圖片路徑（可以用 *，依檔名裡的數字排序）、格子圖的範圍（"fx/boom.png#0-29"），或 { image, duration } */
  frames: (string | AtlasAnimationFrame)[];
  /** 每秒幾格；省略是 12 */
  fps?: number;
  /** 重複播放；省略是 true */
  loop?: boolean;
  /** 方向；省略是 forward */
  mode?: AtlasAnimationMode;
}

/** 圖集設定檔 */
export interface AtlasFile {
  /** 檔案格式，固定是 'hero-atlas' */
  format: typeof ATLAS_FILE_FORMAT;
  /** 格式的版本（目前是 1） */
  version: number;
  /** 給人看的名稱 */
  name?: string;
  /** 要打包的圖片（相對 public，可以用 * 與 **） */
  images: string[];
  /** 不打包的圖片（同樣可以用萬用字元） */
  exclude?: string[];
  /** 打包後保留 dist 裡的原圖（預設：確定都會查圖集的才刪） */
  keepOriginals?: boolean;
  /** 打包選項（省略的用 DEFAULT_ATLAS_PACK） */
  pack?: Partial<AtlasPackOptions>;
  /** 每張圖的附加資料（鍵是圖片路徑） */
  sprites?: Record<string, AtlasSpriteSettings>;
  /** 格子圖（鍵是圖片路徑） */
  sheets?: Record<string, AtlasSheet>;
  /** 影格動畫（鍵是動畫名稱） */
  animations?: Record<string, AtlasAnimationDef>;
  /** 編輯器自己的資料（遊戲不看） */
  editor?: Record<string, unknown>;
}

/** 檢查發現的問題 */
export interface AtlasFileIssue {
  /** 欄位，例如 'pack.maxSize'、'animations.coin.fps' */
  path: string;
  message: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** 動畫名稱：英數字、-、_、.（UI 寫 anim="名稱"） */
export const ATLAS_ANIMATION_NAME = /^[A-Za-z0-9_.-]+$/;
/** 圖片路徑：相對 public，不能往上一層、不能是絕對路徑 */
const IMAGE_PATH = /^(?![\\/])(?!.*(^|\/)\.\.(\/|$))[^\\:]+$/;

/**
 * 檢查圖集設定檔；回傳所有問題（空陣列代表沒問題）
 * @param data 解析過的 JSON
 */
export function checkAtlasFile(data: unknown): AtlasFileIssue[] {
  const issues: AtlasFileIssue[] = [];
  const err = (path: string, message: string) => issues.push({ path, message });
  if (!isObject(data)) return [{ path: '', message: '圖集設定檔要是物件' }];
  if (data.format !== ATLAS_FILE_FORMAT) err('format', `要是 "${ATLAS_FILE_FORMAT}"`);
  const version = data.version ?? ATLAS_FILE_VERSION;
  if (!isNum(version) || version > ATLAS_FILE_VERSION)
    err('version', `版本 ${String(version)} 比引擎支援的新（${ATLAS_FILE_VERSION}），請更新引擎`);
  if (data.name !== undefined && typeof data.name !== 'string') err('name', '要是文字');
  const paths = (key: 'images' | 'exclude', required: boolean) => {
    const v = data[key];
    if (v === undefined && !required) return;
    if (!Array.isArray(v)) return err(key, '要是圖片路徑的陣列');
    v.forEach((p, i) => {
      if (typeof p !== 'string' || !p.trim() || !IMAGE_PATH.test(p))
        err(`${key}.${i}`, '要是相對 public 的路徑（不能以 / 開頭、不能有 ..）');
    });
  };
  paths('images', true);
  paths('exclude', false);
  if (data.keepOriginals !== undefined && typeof data.keepOriginals !== 'boolean')
    err('keepOriginals', '要是 true 或 false');
  if (data.pack !== undefined) {
    if (!isObject(data.pack)) err('pack', '要是物件');
    else {
      const p = data.pack;
      const int = (k: string, min: number, max: number) => {
        if (p[k] === undefined) return;
        if (!Number.isInteger(p[k]) || (p[k] as number) < min || (p[k] as number) > max)
          err(`pack.${k}`, `要是 ${min} 到 ${max} 的整數`);
      };
      int('maxSize', 64, 8192);
      int('padding', 0, 64);
      int('extrude', 0, 16);
      for (const k of ['trim', 'powerOfTwo'])
        if (p[k] !== undefined && typeof p[k] !== 'boolean') err(`pack.${k}`, '要是 true 或 false');
      if (p.scale !== undefined && (!isNum(p.scale) || p.scale <= 0 || p.scale > 1))
        err('pack.scale', '要是大於 0、最大 1 的數字');
      for (const k of Object.keys(p)) if (!(k in DEFAULT_ATLAS_PACK)) err(`pack.${k}`, '不認識的欄位');
    }
  }
  if (data.sprites !== undefined) {
    if (!isObject(data.sprites)) err('sprites', '要是物件（鍵是圖片路徑）');
    else
      for (const [key, s] of Object.entries(data.sprites)) {
        const at = `sprites.${key}`;
        if (!isObject(s)) {
          err(at, '要是物件');
          continue;
        }
        for (const k of ['slice', 'sliceWidth'] as const)
          if (
            s[k] !== undefined &&
            (typeof s[k] !== 'string' || !/^\s*\d+(\.\d+)?(\s+\d+(\.\d+)?){0,3}\s*$/.test(s[k]))
          )
            err(`${at}.${k}`, '要是 1～4 個數字，例如 "16" 或 "8 12 8 12"');
        if (s.pivot !== undefined) {
          const pv = s.pivot;
          if (!Array.isArray(pv) || pv.length !== 2 || !pv.every(isNum)) err(`${at}.pivot`, '要是 [x, y]（0～1）');
        }
      }
  }
  if (data.sheets !== undefined) {
    if (!isObject(data.sheets)) err('sheets', '要是物件（鍵是圖片路徑）');
    else
      for (const [key, s] of Object.entries(data.sheets)) {
        const at = `sheets.${key}`;
        if (!isObject(s)) {
          err(at, '要是物件');
          continue;
        }
        for (const k of ['cols', 'rows'])
          if (!Number.isInteger(s[k]) || (s[k] as number) < 1 || (s[k] as number) > 256)
            err(`${at}.${k}`, '要是 1 到 256 的整數');
        for (const k of ['margin', 'spacing'])
          if (s[k] !== undefined && (!Number.isInteger(s[k]) || (s[k] as number) < 0))
            err(`${at}.${k}`, '要是 0 以上的整數');
        if (s.count !== undefined) {
          const max = (Number(s.cols) || 0) * (Number(s.rows) || 0);
          if (!Number.isInteger(s.count) || (s.count as number) < 1 || (s.count as number) > max)
            err(`${at}.count`, `要是 1 到 ${max || 'cols × rows'} 的整數`);
        }
      }
  }
  if (data.animations !== undefined) {
    if (!isObject(data.animations)) err('animations', '要是物件（鍵是動畫名稱）');
    else
      for (const [name, a] of Object.entries(data.animations)) {
        const at = `animations.${name}`;
        if (!ATLAS_ANIMATION_NAME.test(name)) err(at, '動畫名稱只能用英數字、-、_、.');
        if (!isObject(a)) {
          err(at, '要是物件');
          continue;
        }
        if (!Array.isArray(a.frames) || !a.frames.length) err(`${at}.frames`, '要是至少一格的陣列');
        else
          a.frames.forEach((f, i) => {
            const image = typeof f === 'string' ? f : isObject(f) ? f.image : undefined;
            if (typeof image !== 'string' || !image.trim() || !IMAGE_PATH.test(image.split('#')[0]))
              err(`${at}.frames.${i}`, '要是圖片路徑，或 { image, duration }');
            if (isObject(f) && f.duration !== undefined && (!isNum(f.duration) || f.duration <= 0))
              err(`${at}.frames.${i}.duration`, '要是大於 0 的秒數');
          });
        if (a.fps !== undefined && (!isNum(a.fps) || a.fps <= 0 || a.fps > 240))
          err(`${at}.fps`, '要是 0 到 240 的數字');
        if (a.loop !== undefined && typeof a.loop !== 'boolean') err(`${at}.loop`, '要是 true 或 false');
        if (a.mode !== undefined && !['forward', 'reverse', 'pingpong'].includes(a.mode as string))
          err(`${at}.mode`, '要是 forward、reverse 或 pingpong');
      }
  }
  if (data.editor !== undefined && !isObject(data.editor)) err('editor', '要是物件');
  return issues;
}

/**
 * 讀取圖集設定檔；格式錯誤時拋出錯誤（訊息列出每個欄位的問題）
 * @param input 檔案文字，或已經解析的物件
 */
export function parseAtlasFile(input: unknown): AtlasFile {
  const data = typeof input === 'string' ? (JSON.parse(input) as unknown) : input;
  const issues = checkAtlasFile(data);
  if (issues.length)
    throw new Error(
      `圖集設定檔有錯誤：${issues.map((i) => (i.path ? `${i.path}：${i.message}` : i.message)).join('；')}`,
    );
  const d = data as AtlasFile;
  return { ...d, format: ATLAS_FILE_FORMAT, version: ATLAS_FILE_VERSION };
}

/**
 * 圖集設定檔 → 文字（兩格縮排、結尾換行；和預設值一樣的打包選項、空的欄位省略）
 * @param file 設定
 */
export function stringifyAtlasFile(file: AtlasFile): string {
  const out: Record<string, unknown> = { format: ATLAS_FILE_FORMAT, version: ATLAS_FILE_VERSION };
  if (file.name) out.name = file.name;
  out.images = file.images;
  if (file.exclude?.length) out.exclude = file.exclude;
  if (file.keepOriginals) out.keepOriginals = true;
  const pack: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(file.pack ?? {}))
    if (v !== undefined && v !== DEFAULT_ATLAS_PACK[k as keyof AtlasPackOptions]) pack[k] = v;
  if (Object.keys(pack).length) out.pack = pack;
  const nonEmpty = (o: Record<string, object> | undefined) => {
    if (!o) return undefined;
    const kept = Object.entries(o).filter(([, v]) => Object.keys(v).length > 0);
    return kept.length ? Object.fromEntries(kept.sort(([a], [b]) => a.localeCompare(b))) : undefined;
  };
  const sprites = nonEmpty(file.sprites as Record<string, object> | undefined);
  if (sprites) out.sprites = sprites;
  const sheets = nonEmpty(file.sheets as Record<string, object> | undefined);
  if (sheets) out.sheets = sheets;
  if (file.animations && Object.keys(file.animations).length) out.animations = file.animations;
  if (file.editor && Object.keys(file.editor).length) out.editor = file.editor;
  return `${JSON.stringify(out, null, 2)}\n`;
}

/**
 * 打包選項（省略的用預設值）
 * @param file 設定
 */
export function atlasPackOptions(file: Pick<AtlasFile, 'pack'>): AtlasPackOptions {
  return { ...DEFAULT_ATLAS_PACK, ...file.pack };
}

// ───────── 路徑、萬用字元 ─────────

/**
 * 萬用字元 → 正規表示式：* 是一層裡的任何字、** 是任何層、? 是一個字
 * @param pattern 例如 'ui/icons/**\/*.png'
 */
export function globToRegExp(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        // **/ 可以是零層
        if (pattern[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i++;
        }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** 自然排序：檔名裡的數字照大小排（coin2 在 coin10 前面） */
export function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * 圖集用到的圖片：images 的萬用字元展開、去掉 exclude，依自然排序
 * @param file 設定
 * @param available 專案裡所有的圖片路徑（相對 public）
 */
export function atlasImages(file: Pick<AtlasFile, 'images' | 'exclude'>, available: readonly string[]): string[] {
  const include = file.images.map(globToRegExp);
  const exclude = (file.exclude ?? []).map(globToRegExp);
  return available
    .filter((p) => include.some((r) => r.test(p)) && !exclude.some((r) => r.test(p)))
    .sort(naturalCompare);
}

// ───────── 格子圖、動畫 ─────────

/** 矩形（像素，左上角起算） */
export interface AtlasRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * 格子圖每一格的範圍（左到右、上到下）
 * @param sheet 格子的設定
 * @param width 圖片寬
 * @param height 圖片高
 */
export function sheetFrameRects(sheet: AtlasSheet, width: number, height: number): AtlasRect[] {
  const margin = sheet.margin ?? 0;
  const spacing = sheet.spacing ?? 0;
  const w = Math.floor((width - margin * 2 - spacing * (sheet.cols - 1)) / sheet.cols);
  const h = Math.floor((height - margin * 2 - spacing * (sheet.rows - 1)) / sheet.rows);
  const count = Math.min(sheet.count ?? sheet.cols * sheet.rows, sheet.cols * sheet.rows);
  const out: AtlasRect[] = [];
  if (w <= 0 || h <= 0) return out;
  for (let i = 0; i < count; i++) {
    const c = i % sheet.cols;
    const r = Math.floor(i / sheet.cols);
    out.push({ x: margin + c * (w + spacing), y: margin + r * (h + spacing), w, h });
  }
  return out;
}

/** 格子圖的影格數（count 或 cols × rows） */
export function sheetFrameCount(sheet: AtlasSheet): number {
  return Math.min(sheet.count ?? sheet.cols * sheet.rows, sheet.cols * sheet.rows);
}

/**
 * 「圖片#影格」拆開；沒有 # 時 index 是 null
 * @param ref 例如 'fx/boom.png#3'
 */
export function parseFrameRef(ref: string): { image: string; index: number | null } {
  const m = /^(.*)#(\d+)$/.exec(ref);
  return m ? { image: m[1], index: Number(m[2]) } : { image: ref, index: null };
}

/** 展開後的動畫（每一格的圖片與秒數） */
export interface ResolvedAtlasAnimation {
  /** 每一格的圖片（相對 public；格子圖的影格是 '圖片#索引'） */
  frames: string[];
  /** 每一格停幾秒 */
  durations: number[];
  /** 播完從頭再播 */
  loop: boolean;
  /** 方向：往前、倒著、來回 */
  mode: AtlasAnimationMode;
  /** 每秒幾格（沒有指定秒數的影格停 1 ÷ fps 秒） */
  fps: number;
}

/**
 * 動畫的影格展開成清單：萬用字元（依數字排序）、格子圖的範圍（#0-29、#3、只寫格子圖 = 全部影格）
 * @param def 動畫的設定
 * @param available 所有圖片路徑（相對 public；萬用字元用）
 * @param sheets 格子圖的設定（鍵是圖片路徑）
 */
export function resolveAtlasAnimation(
  def: AtlasAnimationDef,
  available: readonly string[],
  sheets: Readonly<Record<string, AtlasSheet>> = {},
): ResolvedAtlasAnimation {
  const fps = def.fps ?? 12;
  const frames: string[] = [];
  const durations: number[] = [];
  for (const f of def.frames) {
    const image = typeof f === 'string' ? f : f.image;
    const duration = typeof f === 'string' ? undefined : f.duration;
    const push = (path: string) => {
      frames.push(path);
      durations.push(duration ?? 1 / fps);
    };
    const range = /^(.*)#(\d+)-(\d+)$/.exec(image);
    if (range) {
      const from = Number(range[2]);
      const to = Number(range[3]);
      const step = from <= to ? 1 : -1;
      for (let i = from; step > 0 ? i <= to : i >= to; i += step) push(`${range[1]}#${i}`);
    } else if (/[*?]/.test(image)) {
      const re = globToRegExp(image);
      for (const p of available.filter((p) => re.test(p)).sort(naturalCompare)) push(p);
    } else if (!image.includes('#') && sheets[image]) {
      const n = sheetFrameCount(sheets[image]);
      for (let i = 0; i < n; i++) push(`${image}#${i}`);
    } else push(image);
  }
  return { frames, durations, loop: def.loop ?? true, mode: def.mode ?? 'forward', fps };
}

/**
 * 動畫在某個時間點是第幾格（照每格的秒數、loop、mode）
 * @param anim 展開後的動畫
 * @param time 從開始播放經過的秒數
 * @returns 影格索引與是否已經播完（不重複播放時）
 */
export function atlasAnimationFrameAt(
  anim: Pick<ResolvedAtlasAnimation, 'durations' | 'loop' | 'mode'>,
  time: number,
): { index: number; done: boolean } {
  const d = anim.durations;
  const n = d.length;
  if (n <= 1) return { index: 0, done: !anim.loop && time > (d[0] ?? 0) };
  // pingpong：0 1 2 … n-1 n-2 … 1（不重複頭尾）
  const order = anim.mode === 'pingpong' ? [...d.keys(), ...[...d.keys()].slice(1, -1).reverse()] : [...d.keys()];
  if (anim.mode === 'reverse') order.reverse();
  let total = 0;
  for (const i of order) total += d[i];
  let t = time;
  let done = false;
  if (t >= total) {
    if (anim.loop && total > 0) t %= total;
    else {
      done = true;
      return { index: order[order.length - 1], done };
    }
  }
  for (const i of order) {
    if (t < d[i]) return { index: i, done };
    t -= d[i];
  }
  return { index: order[order.length - 1], done };
}
