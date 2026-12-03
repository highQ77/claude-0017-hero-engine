/**
 * PNG 編碼／解碼（地形的高度圖、貼圖混合、植被密度用）。
 *
 * 為什麼不用瀏覽器的 canvas：canvas 只有 8 位元，而且會預乘 alpha（alpha 小於 255 時 RGB 會被改掉），
 * 高度圖（16 位元）和貼圖混合（RGBA 四個通道各自是一層的權重）都會壞掉。
 *
 * 支援：
 * - 寫：8／16 位元，灰階（1 通道）、灰階＋alpha（2）、RGB（3）、RGBA（4）
 * - 讀：上面全部，加上調色盤（索引色）；不支援交錯（interlaced）的 PNG
 * 壓縮用 CompressionStream／DecompressionStream（瀏覽器與 Node 18 以上都有）。
 */

/** 解碼後的影像：每個像素 channels 個樣本，一列接一列（第 0 列在最上面） */
export interface PngImage {
  /** 寬（像素） */
  width: number;
  /** 高（像素） */
  height: number;
  /** 每個像素幾個通道（1 灰階、2 灰階＋alpha、3 RGB、4 RGBA） */
  channels: 1 | 2 | 3 | 4;
  /** 每個樣本幾位元 */
  depth: 8 | 16;
  /** 樣本：8 位元是 Uint8Array，16 位元是 Uint16Array；長度 width × height × channels */
  data: Uint8Array | Uint16Array;
}

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
/** 通道數 → PNG 的 color type */
const COLOR_TYPE = { 1: 0, 2: 4, 3: 2, 4: 6 } as const;
/** PNG 的 color type → 通道數（3 是調色盤，解碼後變成 RGB 或 RGBA） */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

let crcTable: Uint32Array | null = null;
function crc32(bytes: Uint8Array, start: number, end: number): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(stream)).arrayBuffer();
  return new Uint8Array(out);
}

/**
 * 把影像編碼成 PNG 檔案的內容
 * @param image 影像（data 的型別要和 depth 一致：8 位元 Uint8Array、16 位元 Uint16Array）
 * @example
 * const bytes = await encodePng({ width: 2, height: 1, channels: 1, depth: 16, data: new Uint16Array([0, 65535]) });
 */
export async function encodePng(image: PngImage): Promise<Uint8Array> {
  const { width, height, channels, depth, data } = image;
  if (!(width > 0 && height > 0 && Number.isInteger(width) && Number.isInteger(height)))
    throw new Error(`PNG 的大小不對：${width}×${height}`);
  if (data.length !== width * height * channels)
    throw new Error(`PNG 的資料長度是 ${data.length}，應該是 ${width * height * channels}`);
  if ((depth === 16) !== data instanceof Uint16Array) throw new Error('16 位元要用 Uint16Array，8 位元要用 Uint8Array');
  const bpp = channels * (depth / 8);
  const stride = width * bpp;
  // 每一列前面一個位元組的過濾方式；用 Up（2：和上一列的差），高度圖、權重圖這種平滑的資料壓得比較小
  const raw = new Uint8Array((stride + 1) * height);
  const row = new Uint8Array(stride);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const base = y * width * channels;
    if (depth === 8) row.set((data as Uint8Array).subarray(base, base + width * channels));
    else
      for (let i = 0; i < width * channels; i++) {
        const v = data[base + i];
        row[i * 2] = v >> 8;
        row[i * 2 + 1] = v & 0xff;
      }
    const o = y * (stride + 1);
    raw[o] = 2;
    for (let i = 0; i < stride; i++) raw[o + 1 + i] = (row[i] - prev[i]) & 0xff;
    prev.set(row);
  }
  const idat = await pipe(raw, new CompressionStream('deflate'));
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = depth;
  ihdr[9] = COLOR_TYPE[channels];
  const chunks: [string, Uint8Array][] = [
    ['IHDR', ihdr],
    ['IDAT', idat],
    ['IEND', new Uint8Array(0)],
  ];
  const total = 8 + chunks.reduce((n, [, d]) => n + 12 + d.length, 0);
  const out = new Uint8Array(total);
  const ov = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let p = 8;
  for (const [type, d] of chunks) {
    ov.setUint32(p, d.length);
    for (let i = 0; i < 4; i++) out[p + 4 + i] = type.charCodeAt(i);
    out.set(d, p + 8);
    ov.setUint32(p + 8 + d.length, crc32(out, p + 4, p + 8 + d.length));
    p += 12 + d.length;
  }
  return out;
}

const paeth = (a: number, b: number, c: number) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/**
 * 解碼 PNG 檔案的內容（調色盤的 PNG 解碼成 RGB 或 RGBA；1、2、4 位元的灰階換成 8 位元）
 * @param bytes 檔案內容
 * @example
 * const img = await decodePng(new Uint8Array(await (await fetch('terrain/island.height.png')).arrayBuffer()));
 */
export async function decodePng(bytes: Uint8Array): Promise<PngImage> {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('不是 PNG 檔案');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let palette: Uint8Array | null = null;
  let alphaTable: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let p = 8;
  while (p + 8 <= bytes.length) {
    const len = dv.getUint32(p);
    const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    const body = bytes.subarray(p + 8, p + 8 + len);
    if (body.length !== len) throw new Error('PNG 檔案不完整');
    if (type === 'IHDR') {
      width = dv.getUint32(p + 8);
      height = dv.getUint32(p + 12);
      bitDepth = body[8];
      colorType = body[9];
      if (body[12] !== 0) throw new Error('不支援交錯（interlaced）的 PNG，請存成一般的 PNG');
      if (CHANNELS[colorType] === undefined) throw new Error(`不支援的 PNG 顏色格式（${colorType}）`);
    } else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') alphaTable = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (!width || !height || !idat.length) throw new Error('PNG 檔案沒有影像資料');
  const joined = new Uint8Array(idat.reduce((n, d) => n + d.length, 0));
  let o = 0;
  for (const d of idat) {
    joined.set(d, o);
    o += d.length;
  }
  const raw = await pipe(joined, new DecompressionStream('deflate'));
  const srcChannels = CHANNELS[colorType];
  const bitsPerPixel = srcChannels * bitDepth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  if (raw.length < (stride + 1) * height) throw new Error('PNG 的影像資料不完整');
  // 去掉過濾
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= bpp ? pixels[dst + i - bpp] : 0;
      const b = y > 0 ? pixels[dst - stride + i] : 0;
      const c = i >= bpp && y > 0 ? pixels[dst - stride + i - bpp] : 0;
      let v: number;
      if (f === 0) v = x;
      else if (f === 1) v = x + a;
      else if (f === 2) v = x + b;
      else if (f === 3) v = x + ((a + b) >> 1);
      else if (f === 4) v = x + paeth(a, b, c);
      else throw new Error(`PNG 的過濾方式不對（${f}）`);
      pixels[dst + i] = v & 0xff;
    }
  }
  // 調色盤：換成 RGB（有透明表時 RGBA）
  if (colorType === 3) {
    if (!palette) throw new Error('索引色的 PNG 沒有調色盤');
    const ch = alphaTable ? 4 : 3;
    const out = new Uint8Array(width * height * ch);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const idx = sampleBits(pixels, y * stride, x, bitDepth);
        const k = (y * width + x) * ch;
        out[k] = palette[idx * 3];
        out[k + 1] = palette[idx * 3 + 1];
        out[k + 2] = palette[idx * 3 + 2];
        if (ch === 4) out[k + 3] = alphaTable && idx < alphaTable.length ? alphaTable[idx] : 255;
      }
    return { width, height, channels: ch, depth: 8, data: out };
  }
  const channels = srcChannels as PngImage['channels'];
  if (bitDepth === 16) {
    const out = new Uint16Array(width * height * channels);
    for (let y = 0; y < height; y++)
      for (let i = 0; i < width * channels; i++) {
        const k = y * stride + i * 2;
        out[y * width * channels + i] = (pixels[k] << 8) | pixels[k + 1];
      }
    return { width, height, channels, depth: 16, data: out };
  }
  if (bitDepth === 8) {
    const out = new Uint8Array(width * height * channels);
    for (let y = 0; y < height; y++)
      out.set(pixels.subarray(y * stride, y * stride + width * channels), y * width * channels);
    return { width, height, channels, depth: 8, data: out };
  }
  // 1、2、4 位元的灰階：放大到 0～255
  const out = new Uint8Array(width * height);
  const scale = 255 / ((1 << bitDepth) - 1);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      out[y * width + x] = Math.round(sampleBits(pixels, y * stride, x, bitDepth) * scale);
  return { width, height, channels: 1, depth: 8, data: out };
}

/** 一列裡第 x 個像素的值（1、2、4、8 位元） */
function sampleBits(pixels: Uint8Array, rowStart: number, x: number, bits: number): number {
  if (bits === 8) return pixels[rowStart + x];
  const perByte = 8 / bits;
  const byte = pixels[rowStart + Math.floor(x / perByte)];
  const shift = 8 - bits * ((x % perByte) + 1);
  return (byte >> shift) & ((1 << bits) - 1);
}
