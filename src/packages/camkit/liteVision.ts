/**
 * model 模式的影像處理（不用 opencv）：剪影是 MediaPipe 的人像遮罩，這裡只做 vision.ts 在 model 模式時做的那幾步，
 * 用一般的 JavaScript 算（處理解析度 320×240 時每格幾毫秒）。model 模式因此不必載入 opencv.js（約 10 MB）。
 *
 *   剪影：人像遮罩 → 開運算（3×3 十字，去雜點）→ 閉運算（八角形，補破洞）
 *   移動：灰階、高斯模糊、前後格相減 → 按鈕用的變化遮罩、滑動用的移動區域（面積、重心、分散程度）
 *   最大區塊：面積最大的一塊（8 連通），補滿裡面的洞；外框、面積、只有它的遮罩
 *   按鈕：剪影重疊比例、變化比例
 *
 * 和 vision.ts（opencv）的做法、門檻一樣，結果幾乎相同（tests/camkit-lite-vision.test.ts 比對）。
 * 不同的地方：最大區塊的面積用像素數換算（Pick 定理：輪廓圍住的面積 ≈ 像素數 − 邊上的像素數 / 2 − 1），
 * opencv 是輪廓多邊形的面積；兩者只差一點點。
 * 不做背景相減、亮度補償、膚色（model 模式用不到）。
 */
import type { PxShape } from './buttons';
import type { MotionSample } from './motion';
import type { FrameBuffer } from './source';
import type { CamKitThresholds } from './types';
import type { PxBox } from './upperBody';
import { MIN_BODY, odd, SWIPE_DIFF, type VisionFrame } from './vision';
import type { ButtonMeasure } from './vision.worker';
import type { VisionBackend, VisionSendOptions } from './visionBackend';

/**
 * 結構元素：每一列以中心為準、左右各幾格（-1：這一列沒有）
 */
type Kernel = Int32Array;

/** 和 opencv 的 getStructuringElement(MORPH_ELLIPSE, size×size) 一樣的橢圓（3×3 是十字） */
export function ellipseKernel(size: number): Kernel {
  const r = Math.floor(size / 2);
  const c = r;
  const k = new Int32Array(size).fill(-1);
  const inv = r ? 1 / (r * r) : 0;
  for (let i = 0; i < size; i++) {
    const dy = i - r;
    if (Math.abs(dy) > r) continue;
    const dx = Math.round(c * Math.sqrt((r * r - dy * dy) * inv));
    k[i] = Math.min(dx, c);
  }
  return k;
}

/** 3×3 的十字 */
const CROSS: Kernel = Int32Array.of(0, 1, 0);
/** 3×3 的方形 */
const SQUARE: Kernel = Int32Array.of(1, 1, 1);

/** 和 opencv 的 GaussianBlur（sigma 0）一樣的一維核心（整數，總和 256） */
function gaussianKernel(k: number): Int32Array {
  const f = gaussianWeights(k);
  const out = Int32Array.from(f, (v) => Math.round(v * 256));
  // 四捨五入後總和不一定是 256：差的補在中間
  out[(k - 1) >> 1] += 256 - out.reduce((a, b) => a + b, 0);
  return out;
}

/** 和 opencv 的 GaussianBlur（sigma 0）一樣的一維核心 */
function gaussianWeights(k: number): Float32Array {
  // opencv 小於等於 7 的核心用固定的表
  const fixed: Record<number, number[]> = {
    1: [1],
    3: [0.25, 0.5, 0.25],
    5: [0.0625, 0.25, 0.375, 0.25, 0.0625],
    7: [0.03125, 0.109375, 0.21875, 0.28125, 0.21875, 0.109375, 0.03125],
  };
  if (fixed[k]) return Float32Array.from(fixed[k]);
  const sigma = 0.3 * ((k - 1) * 0.5 - 1) + 0.8;
  const out = new Float32Array(k);
  let sum = 0;
  for (let i = 0; i < k; i++) {
    const x = i - (k - 1) / 2;
    out[i] = Math.exp(-(x * x) / (2 * sigma * sigma));
    sum += out[i];
  }
  for (let i = 0; i < k; i++) out[i] /= sum;
  return out;
}

/** 反射邊界（opencv 的 BORDER_REFLECT_101：…3 2 1 | 0 1 2 3…） */
function reflect(i: number, n: number): number {
  if (n === 1) return 0;
  while (i < 0 || i >= n) i = i < 0 ? -i : 2 * n - 2 - i;
  return i;
}

/** 這台電腦是 little-endian（Uint32 的最低位元組是陣列裡的第一個位元組；瀏覽器幾乎都是） */
const LITTLE_ENDIAN = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;

/**
 * 二值影像（0／255）的形態學運算。暫存的陣列配置一次、每格重複使用。
 * 寬度是 4 的倍數時一次處理 4 個像素（Uint32；值只有 0、255，可以直接 OR、反相），否則一個一個像素算
 */
export class BinaryMorph {
  private readonly n: number;
  /** 4 個像素一起算 */
  private readonly words: boolean;
  /** src 的複製（src、dst 是同一個時，算的過程中還要讀原本的） */
  private readonly src0: Uint8Array;
  /** 水平膨脹的結果（寬度 1、2、3…） */
  private readonly hbufs: Uint8Array[] = [];
  private readonly inv: Uint8Array;

  constructor(
    readonly W: number,
    readonly H: number,
  ) {
    this.n = W * H;
    this.words = LITTLE_ENDIAN && W % 4 === 0;
    this.src0 = new Uint8Array(this.n);
    this.inv = new Uint8Array(this.n);
  }

  /**
   * 膨脹（畫面外當成 0）。src、dst 可以是同一個
   * @param k 結構元素（中心在正中間）
   */
  dilate(src: Uint8Array, dst: Uint8Array, k: Kernel): void {
    const { W, H, n } = this;
    const words = this.words && dst.byteOffset % 4 === 0;
    const s0 = this.src0;
    s0.set(src.subarray(0, n));
    // 1. 水平膨脹：寬度 w 的結果是寬度 1 做 w 次
    let maxW = 0;
    for (let i = 0; i < k.length; i++) if (k[i] > maxW) maxW = k[i];
    const h: Uint8Array[] = [s0];
    for (let w = 1; w <= maxW; w++) {
      const out = (this.hbufs[w - 1] ??= new Uint8Array(n));
      if (words) this.hdilateWords(h[w - 1], out);
      else this.hdilateBytes(h[w - 1], out);
      h.push(out);
    }
    // 2. 垂直方向：結構元素每一列對應的水平結果做 OR（整列一起做）
    const r = (k.length - 1) >> 1;
    dst.fill(0, 0, n);
    const d32 = words ? new Uint32Array(dst.buffer, dst.byteOffset, n >> 2) : null;
    for (let i = 0; i < k.length; i++) {
      if (k[i] < 0) continue;
      const buf = h[k[i]];
      const dy = i - r;
      const y0 = Math.max(0, -dy);
      const y1 = Math.min(H, H - dy);
      if (y1 <= y0) continue;
      const from = (y0 + dy) * W;
      const to = y0 * W;
      const len = (y1 - y0) * W;
      if (d32) {
        const b32 = new Uint32Array(buf.buffer, buf.byteOffset, n >> 2);
        const f = from >> 2;
        const t = to >> 2;
        const l = len >> 2;
        for (let j = 0; j < l; j++) d32[t + j] |= b32[f + j];
      } else for (let j = 0; j < len; j++) dst[to + j] |= buf[from + j];
    }
  }

  /** 水平膨脹一格（左右各 1），一次 4 個像素 */
  private hdilateWords(src: Uint8Array, dst: Uint8Array): void {
    const M = this.W >> 2;
    const s = new Uint32Array(src.buffer, src.byteOffset, this.n >> 2);
    const d = new Uint32Array(dst.buffer, dst.byteOffset, this.n >> 2);
    for (let y = 0; y < this.H; y++) {
      const row = y * M;
      for (let j = 0; j < M; j++) {
        const cur = s[row + j];
        const prev = j > 0 ? s[row + j - 1] : 0;
        const next = j < M - 1 ? s[row + j + 1] : 0;
        // 右邊的像素移到這裡、左邊的像素移到這裡（little-endian：位元組 b 是第 b 個像素）
        d[row + j] = cur | (cur >>> 8) | (next << 24) | (cur << 8) | (prev >>> 24);
      }
    }
  }

  /** 水平膨脹一格（左右各 1），一個一個像素 */
  private hdilateBytes(src: Uint8Array, dst: Uint8Array): void {
    const W = this.W;
    for (let y = 0; y < this.H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const p = row + x;
        dst[p] = src[p] | (x > 0 ? src[p - 1] : 0) | (x < W - 1 ? src[p + 1] : 0);
      }
    }
  }

  /** 侵蝕（畫面外當成有：和 opencv 的預設一樣，邊緣不會被吃掉）。src、dst 可以是同一個 */
  erode(src: Uint8Array, dst: Uint8Array, k: Kernel): void {
    const { n, inv } = this;
    if (this.words && src.byteOffset % 4 === 0 && dst.byteOffset % 4 === 0) {
      const s = new Uint32Array(src.buffer, src.byteOffset, n >> 2);
      const v = new Uint32Array(inv.buffer, 0, n >> 2);
      for (let i = 0; i < v.length; i++) v[i] = ~s[i];
      this.dilate(inv, inv, k);
      const d = new Uint32Array(dst.buffer, dst.byteOffset, n >> 2);
      for (let i = 0; i < v.length; i++) d[i] = ~v[i];
      return;
    }
    for (let i = 0; i < n; i++) inv[i] = src[i] ? 0 : 255;
    this.dilate(inv, inv, k);
    for (let i = 0; i < n; i++) dst[i] = inv[i] ? 0 : 255;
  }
}

/** 一個圓（中心、半徑，像素）裡面的像素：和 opencv 的 cv.circle（填滿）差不多 */
function inCircle(x: number, y: number, cx: number, cy: number, r: number): boolean {
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

/** model 模式的影像處理（主執行緒上，send() 當下處理完） */
export class LiteVision implements VisionBackend {
  readonly inWorker = false;
  readonly failed = false;
  readonly W: number;
  readonly H: number;
  private readonly morph: BinaryMorph;
  private readonly gray: Uint8Array;
  private readonly prev: Uint8Array;
  private readonly blurTmp: Int32Array;
  private readonly blurK: Int32Array;
  private readonly raw: Uint8Array;
  private readonly sil: Uint8Array;
  private readonly body: Uint8Array;
  private readonly diffBtn: Uint8Array;
  private readonly diffSwipe: Uint8Array;
  private readonly labels: Int32Array;
  private readonly stack: Int32Array;
  private readonly k5: Kernel;
  private readonly k7: Kernel;
  private readonly closeRadius: number;
  private hasPrev = false;
  private hasBody = false;
  private result: VisionFrame | null = null;

  /**
   * @param W 處理的寬
   * @param H 處理的高
   */
  constructor(W: number, H: number) {
    this.W = W;
    this.H = H;
    const n = W * H;
    const s = W / 480;
    this.morph = new BinaryMorph(W, H);
    this.gray = new Uint8Array(n);
    this.prev = new Uint8Array(n);
    this.blurTmp = new Int32Array(n);
    this.blurK = gaussianKernel(odd(5, s));
    this.raw = new Uint8Array(n);
    this.sil = new Uint8Array(n);
    this.body = new Uint8Array(n);
    this.diffBtn = new Uint8Array(n);
    this.diffSwipe = new Uint8Array(n);
    this.labels = new Int32Array(n);
    this.stack = new Int32Array(n);
    this.k5 = ellipseKernel(odd(5, s));
    this.k7 = ellipseKernel(odd(7, s));
    this.closeRadius = (odd(15, s) - 1) / 2;
  }

  send(frame: FrameBuffer, th: CamKitThresholds, _wantSkin: boolean, opts: VisionSendOptions): boolean {
    this.result = this.process(frame.data, th, opts.silhouette);
    return true;
  }

  take(): VisionFrame | null {
    const r = this.result;
    this.result = null;
    return r;
  }

  get bodyMask(): Uint8Array | null {
    return this.hasBody ? this.body : null;
  }

  delete(): void {
    this.result = null;
  }

  /**
   * 處理一格
   * @param rgba 這一格的畫面（W×H×4，已經鏡像）
   * @param silhouette 人像遮罩（W×H，0／255）；沒有時當成沒有人
   */
  process(rgba: Uint8Array, th: CamKitThresholds, silhouette?: Uint8Array): VisionFrame {
    const { W, H } = this;
    const n = W * H;
    this.toGray(rgba);

    // 1. 剪影：人像遮罩 → 開運算（去雜點）→ 閉運算（補破洞）
    if (silhouette) this.raw.set(silhouette.subarray(0, n));
    else this.raw.fill(0);
    this.morph.erode(this.raw, this.raw, CROSS);
    this.morph.dilate(this.raw, this.raw, CROSS);
    this.closeDisk(this.raw, this.sil);

    // 2. 前後格相減
    let motion: MotionSample | null = null;
    if (this.hasPrev) {
      const { gray, prev, diffBtn, diffSwipe } = this;
      const tb = th.diffThreshold;
      for (let i = 0; i < n; i++) {
        const d = gray[i] > prev[i] ? gray[i] - prev[i] : prev[i] - gray[i];
        diffBtn[i] = d > tb ? 255 : 0;
        diffSwipe[i] = d > SWIPE_DIFF ? 255 : 0;
      }
      this.morph.dilate(diffBtn, diffBtn, this.k7);
      this.morph.dilate(diffSwipe, diffSwipe, this.k5);
      // 只看上面的部分：坐著時手放在桌上，前臂會在畫面底部動來動去
      const rows = Math.max(1, Math.round(H * th.swipeRegion));
      motion = this.moments(diffSwipe, Math.min(rows, H));
    } else {
      this.diffBtn.fill(0);
    }
    this.prev.set(this.gray);
    this.hasPrev = true;

    let silCount = 0;
    for (let i = 0; i < n; i++) if (this.sil[i]) silCount++;
    const frame: VisionFrame = {
      learning: false,
      silArea: silCount / n,
      body: null,
      box: null,
      bodyArea: 0,
      motion,
      skin: [],
      gain: 1,
    };

    // 3. 面積最大的區塊，只留下它（其他雜點不算）
    const best = this.largestBlob();
    if (!best || best.area <= MIN_BODY * n) {
      this.hasBody = false;
      return frame;
    }
    this.hasBody = true;
    frame.body = this.body;
    frame.box = best.box;
    frame.bodyArea = best.area / n;
    return frame;
  }

  /** 灰階（和 opencv 的 COLOR_RGBA2GRAY 一樣的係數）、高斯模糊 */
  private toGray(rgba: Uint8Array): void {
    const { W, H, gray, blurTmp: tmp, blurK: k } = this;
    const n = W * H;
    for (let i = 0, j = 0; i < n; i++, j += 4)
      gray[i] = (rgba[j] * 4899 + rgba[j + 1] * 9617 + rgba[j + 2] * 1868 + 8192) >> 14;
    const r = (k.length - 1) >> 1;
    if (r === 0) return;
    // 水平（邊緣用反射，中間直接算）
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        let v = 0;
        if (x >= r && x < W - r) for (let i = -r; i <= r; i++) v += k[i + r] * gray[row + x + i];
        else for (let i = -r; i <= r; i++) v += k[i + r] * gray[row + reflect(x + i, W)];
        tmp[row + x] = v;
      }
    }
    // 垂直
    for (let y = 0; y < H; y++) {
      const row = y * W;
      if (y >= r && y < H - r) {
        for (let x = 0; x < W; x++) {
          let v = 0;
          for (let i = -r; i <= r; i++) v += k[i + r] * tmp[row + i * W + x];
          gray[row + x] = (v + 32768) >>> 16;
        }
      } else {
        for (let x = 0; x < W; x++) {
          let v = 0;
          for (let i = -r; i <= r; i++) v += k[i + r] * tmp[reflect(y + i, H) * W + x];
          gray[row + x] = (v + 32768) >>> 16;
        }
      }
    }
  }

  /**
   * 閉運算（先膨脹再侵蝕），結構元素是半徑 closeRadius 的八角形：3×3 的十字、方形交替做 closeRadius 次
   * （和 vision.ts 的 closeDisk 一樣）
   */
  private closeDisk(src: Uint8Array, dst: Uint8Array): void {
    const m = this.closeRadius;
    if (m <= 0) {
      dst.set(src);
      return;
    }
    for (let i = 0; i < m; i++) this.morph.dilate(i ? dst : src, dst, i % 2 ? SQUARE : CROSS);
    for (let i = 0; i < m; i++) this.morph.erode(dst, dst, i % 2 ? SQUARE : CROSS);
  }

  /** 上面 rows 列裡的移動區域：面積、重心、分散程度（沒有時 null） */
  private moments(mask: Uint8Array, rows: number): MotionSample | null {
    const W = this.W;
    let m00 = 0;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let syy = 0;
    for (let y = 0; y < rows; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        if (!mask[row + x]) continue;
        m00++;
        sx += x;
        sy += y;
        sxx += x * x;
        syy += y * y;
      }
    }
    if (m00 === 0) return null;
    const x = sx / m00;
    const y = sy / m00;
    return {
      area: m00,
      x,
      y,
      sx: Math.sqrt(Math.max(0, sxx / m00 - x * x)),
      sy: Math.sqrt(Math.max(0, syy / m00 - y * y)),
    };
  }

  /**
   * 剪影裡面積最大的區塊（8 連通）：補滿裡面的洞後寫進 this.body
   * @returns 外框與面積（輪廓圍住的面積，和 opencv 的 contourArea 相近）；沒有剪影時 null
   */
  private largestBlob(): { box: PxBox; area: number } | null {
    const { W, H, sil, labels, stack, body } = this;
    const n = W * H;
    labels.fill(0);
    // 1. 找出每一塊（8 連通），留下像素最多的
    let label = 0;
    let bestLabel = 0;
    let bestCount = 0;
    let box = { x0: 0, y0: 0, x1: 0, y1: 0 };
    for (let start = 0; start < n; start++) {
      if (!sil[start] || labels[start]) continue;
      label++;
      let top = 0;
      stack[top++] = start;
      labels[start] = label;
      let count = 0;
      let x0 = W;
      let y0 = H;
      let x1 = -1;
      let y1 = -1;
      while (top > 0) {
        const p = stack[--top];
        const x = p % W;
        const y = (p - x) / W;
        count++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= H) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= W) continue;
            const q = yy * W + xx;
            if (sil[q] && !labels[q]) {
              labels[q] = label;
              stack[top++] = q;
            }
          }
        }
      }
      if (count > bestCount) {
        bestCount = count;
        bestLabel = label;
        box = { x0, y0, x1, y1 };
      }
    }
    if (!bestLabel) return null;

    // 2. 補洞：從外框的邊往裡面走（4 連通、不穿過這一塊；外框外面一定不是），走不到的地方是這一塊或它裡面的洞
    //    （和 opencv 畫填滿的外輪廓一樣：洞裡的其他小塊也算進去）
    const { x0, y0, x1, y1 } = box;
    body.fill(0);
    for (let y = y0; y <= y1; y++) body.fill(255, y * W + x0, y * W + x1 + 1);
    let top = 0;
    const seed = (q: number) => {
      if (body[q] && labels[q] !== bestLabel) {
        body[q] = 0;
        stack[top++] = q;
      }
    };
    for (let x = x0; x <= x1; x++) {
      seed(y0 * W + x);
      seed(y1 * W + x);
    }
    for (let y = y0; y <= y1; y++) {
      seed(y * W + x0);
      seed(y * W + x1);
    }
    while (top > 0) {
      const p = stack[--top];
      const x = p % W;
      const y = (p - x) / W;
      if (x > x0) seed(p - 1);
      if (x < x1) seed(p + 1);
      if (y > y0) seed(p - W);
      if (y < y1) seed(p + W);
    }

    // 3. 面積：像素數 − 邊上的像素數 / 2 − 1（Pick 定理：輪廓通過邊上像素的中心）
    let pixels = 0;
    let edge = 0;
    for (let y = box.y0; y <= box.y1; y++) {
      for (let x = box.x0; x <= box.x1; x++) {
        const p = y * W + x;
        if (!body[p]) continue;
        pixels++;
        if (
          x === 0 ||
          x === W - 1 ||
          y === 0 ||
          y === H - 1 ||
          !body[p - 1] ||
          !body[p + 1] ||
          !body[p - W] ||
          !body[p + W]
        )
          edge++;
      }
    }
    return {
      box: { x: box.x0, y: box.y0, width: box.x1 - box.x0 + 1, height: box.y1 - box.y0 + 1 },
      area: Math.max(0, pixels - edge / 2 - 1),
    };
  }

  measure(_id: string, shape: PxShape): ButtonMeasure {
    const { W, H } = this;
    const x0 = Math.max(0, Math.floor(shape.cx - shape.w / 2));
    const y0 = Math.max(0, Math.floor(shape.cy - shape.h / 2));
    const x1 = Math.min(W, Math.ceil(shape.cx + shape.w / 2));
    const y1 = Math.min(H, Math.ceil(shape.cy + shape.h / 2));
    if (x1 - x0 < 1 || y1 - y0 < 1) return { overlap: 0, change: 0 };
    const circle = shape.kind === 'circle';
    const cx = Math.round(shape.cx);
    const cy = Math.round(shape.cy);
    const r = Math.max(1, Math.round(circle ? shape.r : 0));
    let area = 0;
    let sil = 0;
    let change = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        if (circle && !inCircle(x, y, cx, cy, r)) continue;
        area++;
        const p = y * W + x;
        if (this.sil[p]) sil++;
        if (this.diffBtn[p]) change++;
      }
    }
    if (!area) return { overlap: 0, change: 0 };
    return { overlap: sil / area, change: change / area };
  }
}
