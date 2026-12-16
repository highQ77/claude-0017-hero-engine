/**
 * PNG 的讀寫（只用 node:zlib，不需要圖片函式庫）：打包圖集（atlas-build.ts）用。
 *
 * - decodePng：所有色彩類型（灰階、RGB、調色盤、灰階＋透明、RGBA）、1／2／4／8／16 位元、
 *   調色盤＋tRNS 透明、Adam7 交錯 → RGBA 8 位元
 * - encodePng：RGBA → PNG；全部不透明時存 RGB，顏色不超過 256 種時存調色盤（通常小很多）；
 *   每一列自動選最好的過濾方式
 */
import { crc32, deflateSync, inflateSync } from 'node:zlib';

/** RGBA 圖片（左上角起算，每像素 4 個位元組） */
export interface PngImage {
  width: number;
  height: number;
  data: Uint8Array;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * 是不是 PNG（看檔頭）
 * @param bytes 檔案內容
 */
export function isPng(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && Buffer.from(bytes.subarray(0, 8)).equals(SIGNATURE);
}

/**
 * 只讀尺寸（PNG、JPG、WebP、GIF 的檔頭，不用解碼）；看不懂時回傳 null
 * @param bytes 檔案內容（前面幾 KB 就夠，JPG 可能要多一點）
 */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (isPng(b) && b.length >= 24) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length >= 10 && b.toString('ascii', 0, 3) === 'GIF')
    return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const kind = b.toString('ascii', 12, 16);
    if (kind === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L') {
      const v = b.readUInt32LE(21);
      return { width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1 };
    }
    if (kind === 'VP8X') return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = b[i + 1];
      const len = b.readUInt16BE(i + 2);
      // SOF0～SOF15（不含 DHT C4、JPG C8、DAC CC）
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
        return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      i += 2 + len;
    }
  }
  return null;
}

/** Paeth 預測 */
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** 還原一列（過濾方式在 type）；bpp 是一個像素幾個位元組（不足 1 時算 1） */
function unfilter(type: number, line: Uint8Array, prev: Uint8Array | null, bpp: number): void {
  const n = line.length;
  switch (type) {
    case 0:
      return;
    case 1:
      for (let i = bpp; i < n; i++) line[i] = (line[i] + line[i - bpp]) & 0xff;
      return;
    case 2:
      if (prev) for (let i = 0; i < n; i++) line[i] = (line[i] + prev[i]) & 0xff;
      return;
    case 3:
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? line[i - bpp] : 0;
        const up = prev ? prev[i] : 0;
        line[i] = (line[i] + ((left + up) >> 1)) & 0xff;
      }
      return;
    case 4:
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? line[i - bpp] : 0;
        const up = prev ? prev[i] : 0;
        const ul = prev && i >= bpp ? prev[i - bpp] : 0;
        line[i] = (line[i] + paeth(left, up, ul)) & 0xff;
      }
      return;
    default:
      throw new Error(`PNG 的過濾方式 ${type} 不正確`);
  }
}

/** Adam7 交錯的七個階段：起點與間隔 [x0, y0, dx, dy] */
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

/**
 * 解碼 PNG → RGBA 8 位元
 * @param bytes 檔案內容
 */
export function decodePng(bytes: Uint8Array): PngImage {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!isPng(b)) throw new Error('不是 PNG 檔');
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 8;
  let colorType = 6;
  let interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idat: Buffer[] = [];
  while (pos + 8 <= b.length) {
    const len = b.readUInt32BE(pos);
    const type = b.toString('ascii', pos + 4, pos + 8);
    const body = b.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      depth = body[8];
      colorType = body[9];
      interlace = body[12];
    } else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') trns = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
  }
  if (!width || !height) throw new Error('PNG 沒有 IHDR');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`PNG 的色彩類型 ${colorType} 不正確`);
  const raw = inflateSync(Buffer.concat(idat));
  const out = new Uint8Array(width * height * 4);
  const bitsPerPixel = channels * depth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const max = (1 << depth) - 1;
  // tRNS：灰階／RGB 的透明色（16 位元的值）
  const trnsGray = colorType === 0 && trns && trns.length >= 2 ? trns.readUInt16BE(0) : -1;
  const trnsRgb =
    colorType === 2 && trns && trns.length >= 6
      ? [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)]
      : null;

  /** 讀第 x 個樣本（依位元深度） */
  const sample = (line: Uint8Array, index: number): number => {
    if (depth === 8) return line[index];
    if (depth === 16) return (line[index * 2] << 8) | line[index * 2 + 1];
    const bit = index * depth;
    return (line[bit >> 3] >> (8 - depth - (bit & 7))) & max;
  };
  const to8 = (v: number) => (depth === 16 ? v >> 8 : depth === 8 ? v : Math.round((v * 255) / max));

  let offset = 0;
  const pass = (x0: number, y0: number, dx: number, dy: number) => {
    const pw = Math.ceil((width - x0) / dx);
    const ph = Math.ceil((height - y0) / dy);
    if (pw <= 0 || ph <= 0) return;
    const stride = Math.ceil((pw * bitsPerPixel) / 8);
    let prev: Uint8Array | null = null;
    for (let row = 0; row < ph; row++) {
      const type = raw[offset];
      const line = new Uint8Array(raw.subarray(offset + 1, offset + 1 + stride));
      offset += 1 + stride;
      unfilter(type, line, prev, bpp);
      prev = line;
      const y = y0 + row * dy;
      for (let col = 0; col < pw; col++) {
        const x = x0 + col * dx;
        const o = (y * width + x) * 4;
        let r: number;
        let g: number;
        let bl: number;
        let a = 255;
        if (colorType === 3) {
          const i = sample(line, col);
          r = palette ? palette[i * 3] : 0;
          g = palette ? palette[i * 3 + 1] : 0;
          bl = palette ? palette[i * 3 + 2] : 0;
          if (trns && i < trns.length) a = trns[i];
        } else if (colorType === 0 || colorType === 4) {
          const v = sample(line, col * channels);
          r = g = bl = to8(v);
          if (colorType === 4) a = to8(sample(line, col * channels + 1));
          else if (v === trnsGray) a = 0;
        } else {
          const rv = sample(line, col * channels);
          const gv = sample(line, col * channels + 1);
          const bv = sample(line, col * channels + 2);
          r = to8(rv);
          g = to8(gv);
          bl = to8(bv);
          if (colorType === 6) a = to8(sample(line, col * channels + 3));
          else if (trnsRgb && rv === trnsRgb[0] && gv === trnsRgb[1] && bv === trnsRgb[2]) a = 0;
        }
        out[o] = r;
        out[o + 1] = g;
        out[o + 2] = bl;
        out[o + 3] = a;
      }
    }
  };
  if (interlace) for (const [x0, y0, dx, dy] of ADAM7) pass(x0, y0, dx, dy);
  else pass(0, 0, 1, 1);
  return { width, height, data: out };
}

function chunk(type: string, body: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])) >>> 0, 0);
  return Buffer.concat([head, body, crc]);
}

/** 每一列試五種過濾方式，選絕對值總和最小的（常見的經驗法則） */
function filterRows(rows: Uint8Array, height: number, stride: number, bpp: number, adaptive: boolean): Buffer {
  const out = Buffer.alloc(height * (stride + 1));
  const cand = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const line = rows.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? rows.subarray((y - 1) * stride, y * stride) : null;
    let best = 0;
    let bestSum = Infinity;
    const types = adaptive ? [0, 1, 2, 3, 4] : [0];
    for (const t of types) {
      const c = cand[t];
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? line[i - bpp] : 0;
        const up = prev ? prev[i] : 0;
        const ul = prev && i >= bpp ? prev[i - bpp] : 0;
        const v = line[i];
        c[i] =
          (t === 0
            ? v
            : t === 1
              ? v - left
              : t === 2
                ? v - up
                : t === 3
                  ? v - ((left + up) >> 1)
                  : v - paeth(left, up, ul)) & 0xff;
      }
      let sum = 0;
      for (let i = 0; i < stride; i++) sum += c[i] < 128 ? c[i] : 256 - c[i];
      if (sum < bestSum) {
        bestSum = sum;
        best = t;
      }
    }
    out[y * (stride + 1)] = best;
    out.set(cand[best], y * (stride + 1) + 1);
  }
  return out;
}

/** encodePng 的選項 */
export interface EncodePngOptions {
  /** 允許存成調色盤（顏色不超過 256 種時；預設 true） */
  palette?: boolean;
  /** deflate 的壓縮等級（0～9，預設 9） */
  level?: number;
}

/**
 * RGBA → PNG
 * @param img 圖片
 * @param options 選項
 */
export function encodePng(img: PngImage, options: EncodePngOptions = {}): Buffer {
  const direct = encodeOnce(img, { ...options, palette: false });
  if (options.palette === false) return direct;
  // 調色盤不一定比較小（很小的圖：PLTE、tRNS 的開銷比省下的多）：兩種都編，取小的
  const indexed = encodeOnce(img, options);
  return indexed.length < direct.length ? indexed : direct;
}

function encodeOnce(img: PngImage, options: EncodePngOptions): Buffer {
  const { width, height, data } = img;
  const n = width * height;
  let opaque = true;
  for (let i = 3; i < data.length; i += 4)
    if (data[i] !== 255) {
      opaque = false;
      break;
    }
  // 調色盤：顏色不超過 256 種
  let colors: Map<number, number> | null = options.palette === false ? null : new Map();
  if (colors)
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const key = ((data[o] << 24) | (data[o + 1] << 16) | (data[o + 2] << 8) | data[o + 3]) >>> 0;
      if (!colors.has(key)) {
        if (colors.size >= 256) {
          colors = null;
          break;
        }
        colors.set(key, colors.size);
      }
    }
  let colorType: number;
  let rows: Uint8Array;
  let stride: number;
  let bpp: number;
  let depth = 8;
  const extra: Buffer[] = [];
  if (colors && colors.size <= 256) {
    colorType = 3;
    // 透明的顏色放前面（tRNS 可以短一點）
    const entries = [...colors.keys()].sort((a, b) => (a & 0xff) - (b & 0xff));
    const index = new Map(entries.map((k, i) => [k, i]));
    depth = entries.length <= 2 ? 1 : entries.length <= 4 ? 2 : entries.length <= 16 ? 4 : 8;
    const plte = Buffer.alloc(entries.length * 3);
    const alphas: number[] = [];
    entries.forEach((k, i) => {
      plte[i * 3] = k >>> 24;
      plte[i * 3 + 1] = (k >>> 16) & 0xff;
      plte[i * 3 + 2] = (k >>> 8) & 0xff;
      alphas.push(k & 0xff);
    });
    while (alphas.length && alphas[alphas.length - 1] === 255) alphas.pop();
    extra.push(chunk('PLTE', plte));
    if (alphas.length) extra.push(chunk('tRNS', Buffer.from(alphas)));
    stride = Math.ceil((width * depth) / 8);
    bpp = 1;
    rows = new Uint8Array(stride * height);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        const k = ((data[o] << 24) | (data[o + 1] << 16) | (data[o + 2] << 8) | data[o + 3]) >>> 0;
        const v = index.get(k)!;
        const bit = x * depth;
        rows[y * stride + (bit >> 3)] |= v << (8 - depth - (bit & 7));
      }
  } else if (opaque) {
    colorType = 2;
    stride = width * 3;
    bpp = 3;
    rows = new Uint8Array(stride * height);
    for (let i = 0; i < n; i++) {
      rows[i * 3] = data[i * 4];
      rows[i * 3 + 1] = data[i * 4 + 1];
      rows[i * 3 + 2] = data[i * 4 + 2];
    }
  } else {
    colorType = 6;
    stride = width * 4;
    bpp = 4;
    rows = data;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = depth;
  ihdr[9] = colorType;
  const filtered = filterRows(rows, height, stride, bpp, colorType !== 3);
  const idat = deflateSync(filtered, { level: options.level ?? 9 });
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), ...extra, chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}
