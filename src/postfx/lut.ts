/**
 * 色彩查找表（LUT，3D）：讀寫 .cube、PNG 條，建立 3D 貼圖，在 CPU 上取樣（烘焙、測試用）。
 *
 * 資料排列和 .cube 一樣：紅色變化最快，然後綠、藍（第 i 筆 = (b × N + g) × N + r）。
 * PNG 條：N 個 N×N 的方格橫排（寬 N×N、高 N；Unreal 的 256×16、Unity 的 1024×32），
 * 第 b 格是藍色 = b/(N-1) 的切片，格子裡往右紅色增加、往下綠色增加（左上角是黑色）；
 * 直排（寬 N、高 N×N）也可以讀。綠色往上增加的檔案（有些 Unity 的 LUT）讀的時候傳 flipY。
 */

/** 一張 3D LUT */
export interface LutData {
  /** 每個方向幾格（常見 16、32、64） */
  size: number;
  /** 顏色（0~1，每格 3 個數字：紅綠藍），長度 size³ × 3 */
  data: Float32Array;
  /** .cube 的 TITLE */
  title?: string;
}

/** 支援的大小 */
export const MIN_LUT_SIZE = 2;
export const MAX_LUT_SIZE = 128;

/**
 * 單位 LUT（每格就是自己的顏色：套用後畫面不變）
 * @param size 每個方向幾格
 */
export function identityLut(size = 32): LutData {
  const data = new Float32Array(size * size * size * 3);
  const k = 1 / (size - 1);
  let i = 0;
  for (let b = 0; b < size; b++)
    for (let g = 0; g < size; g++)
      for (let r = 0; r < size; r++) {
        data[i++] = r * k;
        data[i++] = g * k;
        data[i++] = b * k;
      }
  return { size, data };
}

/**
 * 讀取 .cube（Adobe／Resolve 的 3D LUT 文字檔）
 * @param text 檔案內容
 */
export function parseCube(text: string): LutData {
  let size = 0;
  let title: string | undefined;
  const min = [0, 0, 0];
  const max = [1, 1, 1];
  const values: number[] = [];
  const lines = text.split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n].trim();
    if (!line || line.startsWith('#')) continue;
    const at = `第 ${n + 1} 行`;
    if (/^TITLE\b/i.test(line)) {
      title = line.replace(/^TITLE\s*/i, '').replace(/^"|"$/g, '');
      continue;
    }
    if (/^LUT_1D_SIZE\b/i.test(line)) throw new Error('這是 1D 的 LUT，只支援 3D（LUT_3D_SIZE）');
    if (/^LUT_3D_SIZE\b/i.test(line)) {
      size = Number(line.split(/\s+/)[1]);
      if (!Number.isInteger(size) || size < MIN_LUT_SIZE || size > MAX_LUT_SIZE)
        throw new Error(`${at}：LUT_3D_SIZE 要是 ${MIN_LUT_SIZE}～${MAX_LUT_SIZE} 的整數`);
      continue;
    }
    if (/^DOMAIN_(MIN|MAX)\b/i.test(line)) {
      const parts = line.split(/\s+/);
      const v = parts.slice(1, 4).map(Number);
      if (v.length !== 3 || v.some((x) => !Number.isFinite(x))) throw new Error(`${at}：${parts[0]} 要有三個數字`);
      (/MIN/i.test(parts[0]) ? min : max).splice(0, 3, ...v);
      continue;
    }
    if (/^[A-Z_]+\b/i.test(line) && !/^[-+.\d]/.test(line)) continue; // 其他關鍵字（LUT_3D_INPUT_RANGE…）略過
    const parts = line.split(/\s+/).map(Number);
    if (parts.length !== 3 || parts.some((x) => !Number.isFinite(x)))
      throw new Error(`${at}：要是三個數字（紅 綠 藍）`);
    values.push(...parts);
  }
  if (!size) throw new Error('缺少 LUT_3D_SIZE');
  const count = size * size * size;
  if (values.length !== count * 3)
    throw new Error(`資料有 ${values.length / 3} 筆，LUT_3D_SIZE ${size} 要有 ${count} 筆`);
  const data = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const c = i % 3;
    data[i] = (values[i] - min[c]) / (max[c] - min[c] || 1);
  }
  return { size, data, title };
}

/**
 * 寫成 .cube
 * @param lut LUT
 * @param title 標題（省略時用 lut.title）
 */
export function stringifyCube(lut: LutData, title = lut.title): string {
  const lines: string[] = [];
  if (title) lines.push(`TITLE "${title.replace(/"/g, "'")}"`);
  lines.push('# Hero Engine 後製編輯器', `LUT_3D_SIZE ${lut.size}`, 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0');
  const d = lut.data;
  for (let i = 0; i < d.length; i += 3) lines.push(`${fmt(d[i])} ${fmt(d[i + 1])} ${fmt(d[i + 2])}`);
  return `${lines.join('\n')}\n`;
}
const fmt = (v: number) => Math.min(1, Math.max(0, v)).toFixed(6);

/**
 * PNG 條（或直排）的像素 → LUT
 * @param pixels 像素（一列接一列，第 0 列在最上面）
 * @param width 寬
 * @param height 高
 * @param options channels：每個像素幾個數字（預設 4，RGBA）；flipY：綠色往上增加；max：最大值（8 位元是 255）
 */
export function lutFromStrip(
  pixels: ArrayLike<number>,
  width: number,
  height: number,
  options: { channels?: number; flipY?: boolean; max?: number } = {},
): LutData {
  const channels = options.channels ?? 4;
  const max = options.max ?? 255;
  const horizontal = width >= height;
  const size = horizontal ? height : width;
  if (size < MIN_LUT_SIZE || size > MAX_LUT_SIZE || (horizontal ? width : height) !== size * size)
    throw new Error(
      `${width}×${height} 不是 LUT 圖：要是 N 個 N×N 的方格排成一排（例如 1024×32、256×16，或直排 32×1024）`,
    );
  const data = new Float32Array(size * size * size * 3);
  let i = 0;
  for (let b = 0; b < size; b++)
    for (let g = 0; g < size; g++)
      for (let r = 0; r < size; r++) {
        const gy = options.flipY ? size - 1 - g : g;
        const x = horizontal ? b * size + r : r;
        const y = horizontal ? gy : b * size + gy;
        const p = (y * width + x) * channels;
        data[i++] = pixels[p] / max;
        data[i++] = pixels[p + 1] / max;
        data[i++] = pixels[p + 2] / max;
      }
  return { size, data };
}

/**
 * LUT → PNG 條的像素（RGBA 8 位元，寬 N×N、高 N）
 * @param lut LUT
 */
export function lutToStrip(lut: LutData): { width: number; height: number; data: Uint8Array } {
  const n = lut.size;
  const width = n * n;
  const out = new Uint8Array(width * n * 4);
  let i = 0;
  for (let b = 0; b < n; b++)
    for (let g = 0; g < n; g++)
      for (let r = 0; r < n; r++) {
        const p = (g * width + b * n + r) * 4;
        out[p] = to8(lut.data[i++]);
        out[p + 1] = to8(lut.data[i++]);
        out[p + 2] = to8(lut.data[i++]);
        out[p + 3] = 255;
      }
  return { width, height: n, data: out };
}
const to8 = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255);

// CPU 上取樣（sampleLut）在 lutSample.ts（調色烘焙用；和這個檔案分開，後製外掛才不會一起載入讀取 LUT 的程式）

// 3D 貼圖在 lutTexture.ts（後製外掛一定會用到；這個檔案用到 LUT 時才動態載入，不要從這裡引用它）

// ───────── 載入 ─────────

const cache = new Map<string, Promise<LutData>>();
const ready = new Map<string, LutData>();
const normalize = (url: string) => url.replace(/^\.?\//, '');

/**
 * 載入 LUT 檔：.cube（文字）或圖片（PNG 條）。同一個檔案只下載一次
 * @param url 相對於 public 的路徑，例如 'postfx/luts/moonlight.lut.png'
 */
export function loadLut(url: string): Promise<LutData> {
  const key = normalize(url);
  let p = cache.get(key);
  if (p) return p;
  p = (async () => {
    const res = await fetch(key);
    if (!res.ok) throw new Error(`讀取 LUT ${key} 失敗（${res.status}）`);
    let lut: LutData;
    if (/\.cube$/i.test(key)) lut = parseCube(await res.text());
    else {
      const bitmap = await createImageBitmap(await res.blob(), {
        premultiplyAlpha: 'none',
        colorSpaceConversion: 'none',
      });
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      const pixels = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
      lut = lutFromStrip(pixels, bitmap.width, bitmap.height);
      bitmap.close();
    }
    ready.set(key, lut);
    return lut;
  })();
  p.catch(() => {
    if (cache.get(key) === p) cache.delete(key);
  });
  cache.set(key, p);
  return p;
}

/**
 * 已經載入好的 LUT（還沒好時回傳 null）
 * @param url LUT 檔的路徑
 */
export const cachedLut = (url: string): LutData | null => ready.get(normalize(url)) ?? null;

/**
 * 直接放進快取（編輯器匯入、測試用）；lut 為 null 時清掉（下次重新下載）
 * @param url LUT 檔的路徑
 * @param lut 內容
 */
export function setCachedLut(url: string, lut: LutData | null): void {
  const key = normalize(url);
  if (lut === null) {
    cache.delete(key);
    ready.delete(key);
  } else {
    cache.set(key, Promise.resolve(lut));
    ready.set(key, lut);
  }
}
