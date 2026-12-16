/**
 * 圖集的對照表（執行時）：「原本的圖片網址 → 圖集的哪一頁、哪一塊」，以及動畫、九宮格、中心點。
 *
 * - 打包後（node hero build）：打包工具（tools/atlas-build-plugin.ts）在頁面最前面呼叫 registerAtlases，
 *   載入圖片時（UI 的圖片、粒子貼圖）查這張表，從圖集的頁面切出那一塊，結果和原圖一樣；
 *   表裡沒有的圖照舊一張一張載入。遊戲程式、介面檔、特效檔都不用改。
 * - 開發時：圖片照樣讀 public 的原檔；開發伺服器（tools/atlas-files-plugin.ts）給動畫、九宮格、中心點、格子圖的設定，
 *   圖集設定檔存檔後自動更新。網址加上 ?atlas=1 時開發伺服器先打包，和打包後一樣從頁面切圖（發佈前檢查用）。
 *
 * 鍵一律是「相對網站根目錄（public）、沒有開頭的 /」的路徑，例如 'ui/skin/frame.png'；
 * 格子圖的一格是 'fx/boom.png#3'。
 */
import type { AtlasSheet, AtlasSpriteSettings, ResolvedAtlasAnimation } from './atlasFile';
import { atlasAnimationFrameAt, parseFrameRef, sheetFrameRects } from './atlasFile';

/** 圖片在圖集裡的位置 */
export interface AtlasRegion {
  /** 頁面的網址（相對網站根目錄） */
  page: string;
  /** 在頁面上的範圍（去掉透明邊之後的那一塊）：左邊 */
  x: number;
  /** 在頁面上的範圍：上邊 */
  y: number;
  /** 在頁面上的範圍：寬 */
  w: number;
  /** 在頁面上的範圍：高 */
  h: number;
  /** 原圖的寬 */
  width: number;
  /** 原圖的高 */
  height: number;
  /** 去掉的透明邊：那一塊在原圖裡的左邊（原圖的像素） */
  trimX: number;
  /** 去掉的透明邊：那一塊在原圖裡的上邊（原圖的像素） */
  trimY: number;
  /** 打包時的縮放（1 是原尺寸；0.5 時頁面上的那一塊是原圖的一半大） */
  scale: number;
  /** 頁面的寬 */
  pageWidth: number;
  /** 頁面的高 */
  pageHeight: number;
}

/** 圖集的資料（打包工具產生；開發伺服器也給同樣的格式，只是沒有 pages、images） */
export interface AtlasData {
  /** 頁面的網址（相對網站根目錄）與尺寸 */
  pages?: { url: string; width: number; height: number }[];
  /** 圖片路徑 → [頁, x, y, w, h, 原寬, 原高, trimX, trimY, 縮放] */
  images?: Record<string, number[]>;
  /** 每張圖的九宮格、中心點 */
  sprites?: Record<string, AtlasSpriteSettings>;
  /** 格子圖的切法 */
  sheets?: Record<string, AtlasSheet>;
  /** 動畫（已經展開成每一格） */
  animations?: Record<string, ResolvedAtlasAnimation>;
}

/** 切出來的圖 */
export interface AtlasImage {
  /** 和原圖一樣大的圖（透明邊補回來了） */
  image: CanvasImageSource;
  /** 原圖的寬 */
  width: number;
  /** 原圖的高 */
  height: number;
}

const regions = new Map<string, AtlasRegion>();
const sprites = new Map<string, AtlasSpriteSettings>();
const sheets = new Map<string, AtlasSheet>();
const animations = new Map<string, ResolvedAtlasAnimation>();
const listeners = new Set<() => void>();
let ready: Promise<void> = Promise.resolve();
/** 切好的圖（鍵 → 圖） */
const cut = new Map<string, Promise<AtlasImage>>();
/** 每一頁：載入並切好整頁的圖（每頁只載一次） */
const pageLoads = new Map<string, Promise<Map<string, AtlasImage>>>();

/** 文件的基準網址（測試、Worker 裡沒有 document） */
function baseHref(): string {
  if (typeof document !== 'undefined') return document.baseURI;
  if (typeof location !== 'undefined') return location.href;
  return 'http://localhost/';
}

/**
 * 網址 → 圖集的鍵（相對網站根目錄、沒有開頭的 /；格子圖的影格保留 #索引）
 * @param url 圖片網址（相對或絕對）
 */
export function atlasKey(url: string): string {
  const hash = /#(\d+)$/.exec(url)?.[0] ?? '';
  try {
    const base = baseHref();
    const root = new URL('./', base).pathname;
    let path = decodeURIComponent(new URL(url, base).pathname);
    if (path.startsWith(root)) path = path.slice(root.length);
    return path.replace(/^\/+/, '') + hash;
  } catch {
    return url.split(/[?#]/)[0].replace(/^(\.\/|\/)+/, '') + hash;
  }
}

/**
 * 登記圖集（打包工具產生的程式、開發伺服器的設定呼叫）；replace 時先清掉之前登記的
 * @param data 圖集的資料
 * @param replace 取代全部（預設 true；false 時合併）
 */
export function registerAtlases(data: AtlasData, replace = true): void {
  if (replace) {
    regions.clear();
    sprites.clear();
    sheets.clear();
    animations.clear();
    cut.clear();
    pageLoads.clear();
  }
  const pages = data.pages ?? [];
  for (const [key, v] of Object.entries(data.images ?? {})) {
    const page = pages[v[0]];
    if (!page) continue;
    regions.set(key, {
      page: page.url,
      x: v[1],
      y: v[2],
      w: v[3],
      h: v[4],
      width: v[5],
      height: v[6],
      trimX: v[7] ?? 0,
      trimY: v[8] ?? 0,
      scale: v[9] ?? 1,
      pageWidth: page.width,
      pageHeight: page.height,
    });
  }
  for (const [k, v] of Object.entries(data.sprites ?? {})) sprites.set(k, v);
  for (const [k, v] of Object.entries(data.sheets ?? {})) sheets.set(k, v);
  for (const [k, v] of Object.entries(data.animations ?? {})) animations.set(k, v);
  for (const l of [...listeners]) l();
}

/**
 * 圖集的設定改了（開發時存檔、registerAtlases）時通知；回傳取消的函式
 * @param listener 收到通知時呼叫
 */
export function onAtlasChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 圖集的設定讀好了（開發時要等開發伺服器回應；打包後馬上好） */
export function atlasReady(): Promise<void> {
  return ready;
}

/**
 * 圖片在圖集裡的位置；不在任何圖集裡（或還沒打包）時回傳 null
 * @param url 圖片網址
 */
export function atlasRegion(url: string): AtlasRegion | null {
  return regions.get(atlasKey(url)) ?? null;
}

/**
 * 圖片的九宮格、中心點（圖集設定檔的 sprites）
 * @param url 圖片網址
 */
export function atlasSprite(url: string): AtlasSpriteSettings | null {
  return sprites.get(atlasKey(url).replace(/#\d+$/, '')) ?? null;
}

/**
 * 格子圖的切法（圖集設定檔的 sheets）
 * @param url 圖片網址（可以帶 #索引）
 */
export function atlasSheet(url: string): AtlasSheet | null {
  return sheets.get(atlasKey(url).replace(/#\d+$/, '')) ?? null;
}

/**
 * 動畫（已經展開成每一格；影格是相對網站根目錄的路徑）
 * @param name 動畫名稱（圖集設定檔 animations 的鍵）
 */
export function atlasAnimation(name: string): ResolvedAtlasAnimation | null {
  return animations.get(name) ?? null;
}

/** 所有動畫的名稱（編輯器、除錯用） */
export function atlasAnimationNames(): string[] {
  return [...animations.keys()].sort();
}

/**
 * 動畫在某個時間點的那一格（圖片路徑）；沒有這個動畫時回傳 null
 * @param name 動畫名稱
 * @param time 從開始播放經過的秒數
 */
export function atlasAnimationFrame(
  name: string,
  time: number,
): { image: string; index: number; done: boolean } | null {
  const anim = animations.get(name);
  if (!anim?.frames.length) return null;
  const { index, done } = atlasAnimationFrameAt(anim, time);
  return { image: anim.frames[index], index, done };
}

/** 建立畫布（OffscreenCanvas 優先） */
function makeCanvas(w: number, h: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

/** 載入圖片（瀏覽器） */
function loadBitmap(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`圖片載入失敗：${url}`));
    img.src = url;
  });
}

/** 從來源切一塊，畫進原尺寸的畫布 */
function cutOut(
  src: CanvasImageSource,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  width: number,
  height: number,
  dx: number,
  dy: number,
  scale = 1,
): AtlasImage {
  const canvas = makeCanvas(width, height);
  const g = canvas.getContext('2d') as CanvasRenderingContext2D | null;
  g?.drawImage(src, sx, sy, sw, sh, dx, dy, sw / scale, sh / scale);
  return { image: canvas as CanvasImageSource, width, height };
}

/** 載入一頁，切出這頁所有的圖（同一頁的圖通常一起用；之後不再留著整頁） */
function loadPage(page: string): Promise<Map<string, AtlasImage>> {
  let p = pageLoads.get(page);
  if (p) return p;
  p = loadBitmap(new URL(page, baseHref()).href).then((img) => {
    const out = new Map<string, AtlasImage>();
    for (const [key, r] of regions)
      if (r.page === page) out.set(key, cutOut(img, r.x, r.y, r.w, r.h, r.width, r.height, r.trimX, r.trimY, r.scale));
    return out;
  });
  p.catch(() => pageLoads.delete(page));
  pageLoads.set(page, p);
  return p;
}

/**
 * 從圖集（或格子圖）切出一張圖：打包後在圖集裡的圖、格子圖的一格（'fx/boom.png#3'）。
 * 不是這兩種時回傳 null（呼叫的一方照常載入原圖）。
 * @param url 圖片網址
 */
export function loadAtlasImage(url: string): Promise<AtlasImage> | null {
  const key = atlasKey(url);
  const existing = cut.get(key);
  if (existing) return existing;
  const region = regions.get(key);
  if (region) {
    const p = loadPage(region.page).then((m) => m.get(key)!);
    p.catch(() => cut.delete(key));
    cut.set(key, p);
    return p;
  }
  // 開發時（還沒打包）：格子圖的一格從原圖切
  const ref = parseFrameRef(key);
  if (ref.index === null) return null;
  const sheet = sheets.get(ref.image);
  if (!sheet) return null;
  const sheetUrl = url.replace(/#\d+$/, '');
  const p = loadBitmap(sheetUrl).then((img) => {
    const rect = sheetFrameRects(sheet, img.naturalWidth, img.naturalHeight)[ref.index!];
    if (!rect)
      throw new Error(
        `${ref.image} 沒有第 ${ref.index} 格（格子圖只有 ${sheetFrameRects(sheet, img.naturalWidth, img.naturalHeight).length} 格）`,
      );
    return cutOut(img, rect.x, rect.y, rect.w, rect.h, rect.w, rect.h, 0, 0);
  });
  p.catch(() => cut.delete(key));
  cut.set(key, p);
  return p;
}

// ───────── 開發伺服器 ─────────

/** 開發時向開發伺服器拿圖集的設定（?atlas=1 時連頁面一起，模擬打包後） */
async function loadDevAtlases(): Promise<void> {
  try {
    const simulate = typeof location !== 'undefined' && new URLSearchParams(location.search).get('atlas') === '1';
    const res = await fetch(`/__atlas/runtime${simulate ? '?simulate=1' : ''}`, { cache: 'no-store' });
    if (!res.ok) return;
    registerAtlases((await res.json()) as AtlasData);
  } catch {
    // 不是引擎的開發伺服器（例如手冊的範例）：沒有圖集
  }
}

if (import.meta.hot && typeof fetch !== 'undefined' && typeof window !== 'undefined') {
  ready = loadDevAtlases();
  import.meta.hot.on('hero:file-changed', (data: { path: string }) => {
    if (data.path.endsWith('.atlas.json')) ready = loadDevAtlases();
  });
}
