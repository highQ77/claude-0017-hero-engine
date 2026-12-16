/**
 * 圖集編輯器的打包預覽：在瀏覽器裡用和 node hero build 一樣的排列（src/core/atlasPack.ts）與去透明邊，
 * 把頁面畫在畫布上。結果的位置和打包工具一樣；頁面的檔案大小是瀏覽器編的 PNG（估計值，真正的大小看「試打包」）。
 */
import {
  type AtlasFile,
  type AtlasPackOptions,
  type AtlasRect,
  atlasImages,
  atlasPackOptions,
  sheetFrameRects,
} from '../../core/atlasFile';
import { type PackedPage, type RgbaImage, cropRgba, packAtlasRects, trimBounds } from '../../core/atlasPack';

/** 載入好的圖片 */
export interface LoadedImage {
  path: string;
  img: HTMLImageElement;
  width: number;
  height: number;
  /** 像素（去透明邊、切格子用） */
  rgba: RgbaImage;
}

const loaded = new Map<string, Promise<LoadedImage>>();

/**
 * 載入圖片（網址是 /路徑；mtime 不同時重新載入）
 * @param path 相對 public 的路徑
 * @param mtime 檔案修改時間（換了就重新載入）
 */
export function loadImage(path: string, mtime = 0): Promise<LoadedImage> {
  const key = `${path}?${mtime}`;
  let p = loaded.get(key);
  if (!p) {
    p = new Promise<LoadedImage>((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const g = c.getContext('2d', { willReadFrequently: true })!;
        g.drawImage(img, 0, 0);
        const data = c.width && c.height ? g.getImageData(0, 0, c.width, c.height).data : new Uint8ClampedArray(0);
        resolve({
          path,
          img,
          width: img.naturalWidth,
          height: img.naturalHeight,
          rgba: { width: c.width, height: c.height, data },
        });
      };
      img.onerror = () => reject(new Error(`載入失敗：${path}`));
      img.src = `/${path.split('/').map(encodeURIComponent).join('/')}?v=${mtime}`;
    });
    p.catch(() => loaded.delete(key));
    loaded.set(key, p);
  }
  return p;
}

/** 預覽的一塊 */
export interface PreviewItem {
  /** 圖片路徑；格子圖的一格是 '路徑#索引' */
  id: string;
  /** 原圖（格子圖是整張） */
  source: LoadedImage;
  /** 在原圖裡切出來的範圍（去透明邊之後） */
  src: AtlasRect;
  /** 這一格（或整張圖）原本的尺寸與左上角 */
  width: number;
  height: number;
  frameX: number;
  frameY: number;
  /** 去掉的透明邊（這一格裡的左上角） */
  trimX: number;
  trimY: number;
}

/** 預覽的結果 */
export interface PackPreview {
  options: AtlasPackOptions;
  items: Map<string, PreviewItem>;
  pages: PackedPage[];
  /** 沒有打包的圖與原因 */
  skipped: { path: string; reason: string }[];
  /** 圖集用到的圖（展開萬用字元後） */
  images: string[];
}

/** 圖片清單裡的一張 */
export interface ImageEntry {
  path: string;
  width: number;
  height: number;
  size: number;
  mtime: number;
  /** 在哪個圖集裡（第一個列出它的） */
  atlas: string | null;
}

/**
 * 排列預覽
 * @param name 這份圖集的名稱
 * @param file 設定
 * @param all 專案裡所有的圖片
 */
export async function buildPreview(name: string, file: AtlasFile, all: readonly ImageEntry[]): Promise<PackPreview> {
  const options = atlasPackOptions(file);
  const paths = all.map((i) => i.path);
  const byPath = new Map(all.map((i) => [i.path, i]));
  const listed = atlasImages(file, paths);
  for (const s of Object.keys(file.sheets ?? {})) if (byPath.has(s) && !listed.includes(s)) listed.push(s);
  const skipped: PackPreview['skipped'] = [];
  const items = new Map<string, PreviewItem>();
  for (const p of listed) {
    if (!/\.png$/i.test(p)) {
      skipped.push({ path: p, reason: /\.svg$/i.test(p) ? 'SVG 是向量圖，不打包' : '只打包 PNG' });
      continue;
    }
    const owner = byPath.get(p)?.atlas;
    if (owner && owner !== name) {
      skipped.push({ path: p, reason: `已經在圖集 ${owner} 裡` });
      continue;
    }
    let img: LoadedImage;
    try {
      img = await loadImage(p, byPath.get(p)?.mtime ?? 0);
    } catch (error) {
      skipped.push({ path: p, reason: (error as Error).message });
      continue;
    }
    const sheet = file.sheets?.[p];
    const parts: { id: string; rect: AtlasRect }[] = sheet
      ? sheetFrameRects(sheet, img.width, img.height).map((r, i) => ({ id: `${p}#${i}`, rect: r }))
      : [{ id: p, rect: { x: 0, y: 0, w: img.width, h: img.height } }];
    for (const part of parts) {
      const t = options.trim
        ? trimBounds(cropRgba(img.rgba, part.rect))
        : { x: 0, y: 0, w: part.rect.w, h: part.rect.h };
      items.set(part.id, {
        id: part.id,
        source: img,
        src: { x: part.rect.x + t.x, y: part.rect.y + t.y, w: t.w, h: t.h },
        width: part.rect.w,
        height: part.rect.h,
        frameX: part.rect.x,
        frameY: part.rect.y,
        trimX: t.x,
        trimY: t.y,
      });
    }
  }
  const scale = options.scale;
  const sized = (it: PreviewItem) => ({
    id: it.id,
    w: Math.max(1, Math.round(it.src.w * scale)),
    h: Math.max(1, Math.round(it.src.h * scale)),
  });
  const packing = packAtlasRects([...items.values()].map(sized), options);
  for (const id of packing.skipped) {
    const it = items.get(id)!;
    skipped.push({ path: id, reason: `${it.src.w}×${it.src.h} 超過一頁的最大邊長 ${options.maxSize}` });
  }
  return { options, items, pages: packing.pages, skipped, images: listed };
}

/**
 * 畫一頁（和打包工具一樣：邊緣往外複製 extrude 像素）
 * @param preview 預覽
 * @param page 第幾頁
 */
export function drawPage(preview: PackPreview, page: PackedPage): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = page.width;
  c.height = page.height;
  const g = c.getContext('2d')!;
  g.imageSmoothingEnabled = preview.options.scale < 1;
  const ex = preview.options.extrude;
  for (const r of page.rects) {
    const it = preview.items.get(r.id);
    if (!it) continue;
    const s = it.src;
    const img = it.source.img;
    g.drawImage(img, s.x, s.y, s.w, s.h, r.x, r.y, r.w, r.h);
    if (ex > 0 && preview.options.scale === 1) {
      // 四邊、四角往外複製
      g.drawImage(img, s.x, s.y, s.w, 1, r.x, r.y - ex, r.w, ex);
      g.drawImage(img, s.x, s.y + s.h - 1, s.w, 1, r.x, r.y + r.h, r.w, ex);
      g.drawImage(img, s.x, s.y, 1, s.h, r.x - ex, r.y, ex, r.h);
      g.drawImage(img, s.x + s.w - 1, s.y, 1, s.h, r.x + r.w, r.y, ex, r.h);
      g.drawImage(img, s.x, s.y, 1, 1, r.x - ex, r.y - ex, ex, ex);
      g.drawImage(img, s.x + s.w - 1, s.y, 1, 1, r.x + r.w, r.y - ex, ex, ex);
      g.drawImage(img, s.x, s.y + s.h - 1, 1, 1, r.x - ex, r.y + r.h, ex, ex);
      g.drawImage(img, s.x + s.w - 1, s.y + s.h - 1, 1, 1, r.x + r.w, r.y + r.h, ex, ex);
    }
  }
  return c;
}

/**
 * 估計一頁存成 PNG 多大（瀏覽器編碼；打包工具會再挑比較小的格式）
 * @param canvas 畫好的頁面
 */
export function estimatePng(canvas: HTMLCanvasElement): Promise<number> {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b?.size ?? 0), 'image/png'));
}

/**
 * 自動偵測格子：找出整欄、整列都透明的分隔線，算出幾欄幾列；找不到時猜正方形的格子
 * @param img 圖片
 */
export function detectGrid(img: RgbaImage): { cols: number; rows: number; count: number } {
  const { width, height, data } = img;
  const colEmpty = new Array<boolean>(width).fill(true);
  const rowEmpty = new Array<boolean>(height).fill(true);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (data[(y * width + x) * 4 + 3] > 8) {
        colEmpty[x] = false;
        rowEmpty[y] = false;
      }
  const runs = (empty: boolean[]) => {
    let n = 0;
    let inside = false;
    for (const e of empty) {
      if (!e && !inside) n++;
      inside = !e;
    }
    return n;
  };
  let cols = runs(colEmpty);
  let rows = runs(rowEmpty);
  if (cols <= 1 && rows <= 1) {
    // 格子之間沒有透明的間隔：照長寬比猜正方形的格子
    if (width >= height && width % height === 0) {
      cols = width / height;
      rows = 1;
    } else if (height > width && height % width === 0) {
      cols = 1;
      rows = height / width;
    } else {
      cols = 1;
      rows = 1;
    }
  }
  cols = Math.max(1, Math.min(256, cols));
  rows = Math.max(1, Math.min(256, rows));
  // 最後一列沒排滿：數有東西的格子
  const cw = Math.floor(width / cols);
  const ch = Math.floor(height / rows);
  let count = 0;
  for (let i = 0; i < cols * rows; i++) {
    const t = trimBounds(cropRgba(img, { x: (i % cols) * cw, y: Math.floor(i / cols) * ch, w: cw, h: ch }), 8);
    const empty = t.w === 1 && t.h === 1 && data[(Math.floor(i / cols) * ch * width + (i % cols) * cw) * 4 + 3] <= 8;
    if (!empty) count = i + 1;
  }
  return { cols, rows, count: Math.max(1, count) };
}
