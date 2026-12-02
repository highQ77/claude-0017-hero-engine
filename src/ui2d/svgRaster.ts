/**
 * SVG 點陣化：每次重畫介面都畫向量圖很慢（Safari 尤其明顯），所以先畫成點陣圖再貼。
 * 先用小尺寸（最大 256 像素）畫一張，畫面上需要更清楚時（例如滿版背景、放大的九宮格）
 * 再依實際需要的解析度重畫一張，之後就用比較清楚的那張。
 */

/** 第一次點陣化的大小上限（像素；介面裡的圖示通常不超過 64×64、2 倍像素比） */
const SVG_RASTER_BASE = 256;
/** 依需要重畫時的大小上限（像素，長邊） */
const SVG_RASTER_MAX = 4096;

interface SvgInfo {
  /** 原本的 SVG 圖片 */
  img: HTMLImageElement;
  /** SVG 的大小（CSS 像素，九宮格、bgFit 都以這個為準） */
  width: number;
  height: number;
  /** 目前最清楚的點陣圖與它的倍率（點陣圖像素 ÷ SVG 像素） */
  raster: HTMLCanvasElement;
  scale: number;
}

/** 點陣圖 → SVG 資訊（點陣圖或升級後的點陣圖都查得到） */
const infos = new WeakMap<object, SvgInfo>();

function draw(img: HTMLImageElement, w: number, h: number, k: number): HTMLCanvasElement | null {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(h * k));
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, c.width, c.height);
  return c;
}

/**
 * SVG 預先畫成點陣圖（2 倍、最大 256 像素）；之後可以用 sharpSvg 換成更清楚的版本
 * @param img 載入完成的 SVG 圖片
 */
export function rasterizeSvg(img: HTMLImageElement): CanvasImageSource {
  const w = img.naturalWidth || 128;
  const h = img.naturalHeight || 128;
  const k = Math.min(SVG_RASTER_BASE / Math.max(w, h), 2);
  if (typeof document === 'undefined' || k <= 0) return img;
  const c = draw(img, w, h, k);
  if (!c) return img;
  infos.set(c, { img, width: w, height: h, raster: c, scale: k });
  return c;
}

/**
 * 圖片的大小：SVG 點陣圖回傳 SVG 原本的大小（不是點陣圖的像素），其他圖片回傳 undefined
 * @param img 圖片
 */
export function svgSize(img: CanvasImageSource): { width: number; height: number } | undefined {
  const info = infos.get(img as object);
  return info ? { width: info.width, height: info.height } : undefined;
}

/**
 * 取得夠清楚的 SVG 點陣圖：scale 是每個 SVG 像素在畫面上佔幾個裝置像素。
 * 目前的點陣圖不夠清楚時重畫一張更大的（倍率以 √2 為一級，避免視窗縮放時一直重畫）；
 * 不是 SVG 點陣圖就原樣回傳
 * @param img 圖片
 * @param scale 需要的倍率
 */
export function sharpSvg(img: CanvasImageSource, scale: number): CanvasImageSource {
  const info = infos.get(img as object);
  if (!info || !(scale > info.scale * 1.001)) return info?.raster ?? img;
  const cap = SVG_RASTER_MAX / Math.max(info.width, info.height);
  if (info.scale >= cap * 0.999) return info.raster;
  const k = Math.min(cap, 2 ** (Math.ceil(Math.log2(scale) * 2) / 2));
  if (k <= info.scale) return info.raster;
  const c = draw(info.img, info.width, info.height, k);
  if (!c) return info.raster;
  info.raster = c;
  info.scale = k;
  infos.set(c, info);
  return c;
}
