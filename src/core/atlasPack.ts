/**
 * 圖集的排列與合成（純函式；打包工具 tools/atlas-build.ts 與圖集編輯器的預覽共用，結果一樣）。
 *
 * - packAtlasRects：MaxRects（最佳短邊優先），放不下就開新的一頁；同樣的輸入每次排出一樣的位置
 *   （先依尺寸、再依名稱排序，不依賴輸入的順序）。不旋轉。
 * - trimBounds：去掉四周全透明的部分
 * - blitExtruded：把一張圖貼到頁面上，邊緣往外複製幾像素
 */

/** 要排的一塊 */
export interface PackInput {
  /** 名稱（排序與結果用） */
  id: string;
  /** 寬（像素，不含間距） */
  w: number;
  /** 高 */
  h: number;
}

/** 排好的一塊：圖片放在 (x, y)（已經扣掉 extrude，就是圖片本身的左上角） */
export interface PackedRect {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 一頁 */
export interface PackedPage {
  width: number;
  height: number;
  rects: PackedRect[];
}

/** 排列的選項 */
export interface PackOptions {
  /** 一頁最大邊長 */
  maxSize: number;
  /** 圖與圖的間距 */
  padding: number;
  /** 邊緣往外複製幾像素（每邊佔用的空間） */
  extrude: number;
  /** 頁面尺寸用 2 的次方 */
  powerOfTwo: boolean;
}

/** 排列的結果 */
export interface PackResult {
  pages: PackedPage[];
  /** 比一頁還大、放不下的 */
  skipped: string[];
}

interface FreeRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 一個固定大小的箱子（MaxRects） */
class MaxRectsBin {
  free: FreeRect[];
  used: FreeRect[] = [];
  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.free = [{ x: 0, y: 0, w: width, h: height }];
  }

  /** 找最佳短邊的位置；沒有時 null */
  find(w: number, h: number): FreeRect | null {
    let best: FreeRect | null = null;
    let bestShort = Infinity;
    let bestLong = Infinity;
    for (const f of this.free) {
      if (f.w < w || f.h < h) continue;
      const dw = f.w - w;
      const dh = f.h - h;
      const short = Math.min(dw, dh);
      const long = Math.max(dw, dh);
      if (
        short < bestShort ||
        (short === bestShort && long < bestLong) ||
        (short === bestShort && long === bestLong && best && (f.y < best.y || (f.y === best.y && f.x < best.x)))
      ) {
        best = { x: f.x, y: f.y, w, h };
        bestShort = short;
        bestLong = long;
      }
    }
    return best;
  }

  place(r: FreeRect): void {
    const next: FreeRect[] = [];
    for (const f of this.free) {
      if (r.x >= f.x + f.w || r.x + r.w <= f.x || r.y >= f.y + f.h || r.y + r.h <= f.y) {
        next.push(f);
        continue;
      }
      // 切成最多四塊
      if (r.x > f.x) next.push({ x: f.x, y: f.y, w: r.x - f.x, h: f.h });
      if (r.x + r.w < f.x + f.w) next.push({ x: r.x + r.w, y: f.y, w: f.x + f.w - (r.x + r.w), h: f.h });
      if (r.y > f.y) next.push({ x: f.x, y: f.y, w: f.w, h: r.y - f.y });
      if (r.y + r.h < f.y + f.h) next.push({ x: f.x, y: r.y + r.h, w: f.w, h: f.y + f.h - (r.y + r.h) });
    }
    // 去掉被別塊包住的
    this.free = next.filter(
      (a, i) =>
        !next.some(
          (b, j) =>
            i !== j &&
            a.x >= b.x &&
            a.y >= b.y &&
            a.x + a.w <= b.x + b.w &&
            a.y + a.h <= b.y + b.h &&
            // 一模一樣的兩塊留下前面那塊
            !(a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && i < j),
        ),
    );
    this.used.push(r);
  }
}

const nextPow2 = (n: number) => 2 ** Math.ceil(Math.log2(Math.max(1, n)));

/**
 * 排列圖片：先試能不能全部放進一頁（從小的頁面試到 maxSize），放不下就把最大的頁面填滿、剩下的開新的一頁
 * @param items 要排的圖片（寬高是圖片本身，不含間距）
 * @param options 選項
 */
export function packAtlasRects(items: readonly PackInput[], options: PackOptions): PackResult {
  const pad = Math.max(0, options.padding);
  const ex = Math.max(0, options.extrude);
  const max = Math.max(1, Math.floor(options.maxSize));
  // 每塊佔用的大小：圖片 + 兩邊的 extrude + 右下的間距（頁面的右、下邊緣多出來的間距最後裁掉）
  const cell = (it: PackInput) => ({ w: it.w + ex * 2 + pad, h: it.h + ex * 2 + pad });
  const skipped: string[] = [];
  const sorted = [...items]
    .filter((it) => {
      const c = cell(it);
      const fits = it.w > 0 && it.h > 0 && c.w - pad <= max && c.h - pad <= max;
      if (!fits) skipped.push(it.id);
      return fits;
    })
    .sort((a, b) => {
      const ma = Math.max(a.w, a.h);
      const mb = Math.max(b.w, b.h);
      return mb - ma || b.w * b.h - a.w * a.h || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
  const pages: PackedPage[] = [];
  // 頁面的右、下邊緣也允許放到 max（最後那塊的間距超出頁面沒關係，會被裁掉）
  const binSize = max + pad;
  let rest = sorted;
  while (rest.length) {
    const area = rest.reduce((s, it) => s + cell(it).w * cell(it).h, 0);
    const widest = Math.max(...rest.map((it) => cell(it).w));
    const tallest = Math.max(...rest.map((it) => cell(it).h));
    // 候選的頁面尺寸：由小到大（面積，再來是寬）；最後一定是最大的
    const sizes: [number, number][] = [];
    for (let w = 64; w <= max * 2; w *= 2)
      for (let h = 64; h <= max * 2; h *= 2) {
        const cw = Math.min(w, max) + pad;
        const ch = Math.min(h, max) + pad;
        if (cw < widest || ch < tallest || cw * ch < area) continue;
        if (!sizes.some(([a, b]) => a === cw && b === ch)) sizes.push([cw, ch]);
      }
    sizes.sort((a, b) => a[0] * a[1] - b[0] * b[1] || b[0] - a[0]);
    if (!sizes.length || sizes[sizes.length - 1][0] !== binSize || sizes[sizes.length - 1][1] !== binSize)
      sizes.push([binSize, binSize]);
    let placed: { bin: MaxRectsBin; ids: PackInput[]; left: PackInput[] } | null = null;
    for (const [bw, bh] of sizes) {
      const bin = new MaxRectsBin(bw, bh);
      const ids: PackInput[] = [];
      const left: PackInput[] = [];
      for (const it of rest) {
        const c = cell(it);
        const spot = bin.find(c.w, c.h);
        if (spot) {
          bin.place(spot);
          ids.push(it);
        } else left.push(it);
      }
      // 全部放得下，或已經是最大的頁面（放得下多少算多少）
      if (!left.length || (bw === binSize && bh === binSize)) {
        placed = { bin, ids, left };
        break;
      }
    }
    if (!placed?.ids.length) {
      skipped.push(...rest.map((it) => it.id));
      break;
    }
    const rects: PackedRect[] = placed.ids.map((it, i) => {
      const u = placed.bin.used[i];
      return { id: it.id, x: u.x + ex, y: u.y + ex, w: it.w, h: it.h };
    });
    // 實際用到的範圍（不含最右、最下的間距）
    let width = 0;
    let height = 0;
    for (const r of rects) {
      width = Math.max(width, r.x + r.w + ex);
      height = Math.max(height, r.y + r.h + ex);
    }
    if (options.powerOfTwo) {
      width = nextPow2(width);
      height = nextPow2(height);
    } else {
      // 4 的倍數（有些 GPU 的壓縮格式需要；多幾像素無所謂）
      width = Math.ceil(width / 4) * 4;
      height = Math.ceil(height / 4) * 4;
    }
    pages.push({
      width: Math.min(width, options.powerOfTwo ? nextPow2(max) : max),
      height: Math.min(height, options.powerOfTwo ? nextPow2(max) : max),
      rects,
    });
    rest = placed.left;
  }
  return { pages, skipped };
}

// ───────── 像素 ─────────

/** RGBA 圖片（每像素 4 個位元組，左上角起算） */
export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}

/**
 * 四周全透明的部分去掉後的範圍；整張都透明時回傳 1×1（左上角）
 * @param img 圖片
 * @param threshold 透明度小於等於這個值算透明（0～255）
 */
export function trimBounds(img: RgbaImage, threshold = 0): { x: number; y: number; w: number; h: number } {
  const { width, height, data } = img;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      if (data[row + x * 4 + 3] > threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return { x: 0, y: 0, w: 1, h: 1 };
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/**
 * 從圖片裁出一塊（新的圖片）
 * @param img 來源
 * @param r 範圍
 */
export function cropRgba(img: RgbaImage, r: { x: number; y: number; w: number; h: number }): RgbaImage {
  const out = new Uint8Array(r.w * r.h * 4);
  for (let y = 0; y < r.h; y++) {
    const sy = r.y + y;
    if (sy < 0 || sy >= img.height) continue;
    const x0 = Math.max(0, r.x);
    const x1 = Math.min(img.width, r.x + r.w);
    if (x1 <= x0) continue;
    out.set(img.data.subarray((sy * img.width + x0) * 4, (sy * img.width + x1) * 4), (y * r.w + (x0 - r.x)) * 4);
  }
  return { width: r.w, height: r.h, data: out };
}

/**
 * 縮放（盒狀濾波，只縮小；透明度加權，透明的邊不會變黑）
 * @param img 來源
 * @param scale 0～1
 */
export function scaleRgba(img: RgbaImage, scale: number): RgbaImage {
  if (scale >= 1) return img;
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const out = new Uint8Array(w * h * 4);
  const fx = img.width / w;
  const fy = img.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * fy);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * fy));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * fx);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * fx));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let sy = y0; sy < y1; sy++)
        for (let sx = x0; sx < x1; sx++) {
          const i = (sy * img.width + sx) * 4;
          const al = img.data[i + 3];
          r += img.data[i] * al;
          g += img.data[i + 1] * al;
          b += img.data[i + 2] * al;
          a += al;
          n++;
        }
      const o = (y * w + x) * 4;
      if (a > 0) {
        out[o] = Math.round(r / a);
        out[o + 1] = Math.round(g / a);
        out[o + 2] = Math.round(b / a);
      }
      out[o + 3] = Math.round(a / n);
    }
  }
  return { width: w, height: h, data: out };
}

/**
 * 把圖片貼到頁面的 (x, y)，四邊往外複製 extrude 像素
 * @param page 頁面
 * @param img 圖片
 * @param x 左上角
 * @param y 左上角
 * @param extrude 往外複製幾像素
 */
export function blitExtruded(page: RgbaImage, img: RgbaImage, x: number, y: number, extrude: number): void {
  const pw = page.width;
  for (let dy = -extrude; dy < img.height + extrude; dy++) {
    const py = y + dy;
    if (py < 0 || py >= page.height) continue;
    const sy = Math.min(img.height - 1, Math.max(0, dy));
    for (let dx = -extrude; dx < img.width + extrude; dx++) {
      const px = x + dx;
      if (px < 0 || px >= pw) continue;
      const sx = Math.min(img.width - 1, Math.max(0, dx));
      const s = (sy * img.width + sx) * 4;
      const o = (py * pw + px) * 4;
      page.data[o] = img.data[s];
      page.data[o + 1] = img.data[s + 1];
      page.data[o + 2] = img.data[s + 2];
      page.data[o + 3] = img.data[s + 3];
    }
  }
}

/**
 * 頁面的使用率（圖片面積 ÷ 頁面面積）
 * @param page 排好的一頁
 */
export function atlasPageUsage(page: PackedPage): number {
  const used = page.rects.reduce((s, r) => s + r.w * r.h, 0);
  return page.width * page.height ? used / (page.width * page.height) : 0;
}
