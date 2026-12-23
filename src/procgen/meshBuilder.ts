/**
 * 組網格的小工具：四邊形、三角形、方塊、圓錐／圓柱、多邊形往上長（建築、牆），輸出網格資料（MeshData）。
 * 每個面有自己的頂點與法線（平面著色，低多邊形的風格；路面、牆這種平的東西也剛好）。
 * 不依賴 three 與 DOM（node、Worker 都能用）。
 */
import type { MeshData } from '../render/meshFile';

/** 顏色 [r, g, b]（線性色彩，0~1） */
export type RGB = readonly [number, number, number];
/** 點 [x, y, z] */
export type P3 = readonly [number, number, number];
/** 平面上的點 [x, z] */
export type P2 = readonly [number, number];

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/**
 * '#rrggbb'（sRGB，和材質的 color 一樣）轉成頂點顏色用的線性色彩
 * @param hex 顏色，例如 '#d33a2c'
 */
export function rgb(hex: string): RGB {
  const n = Number.parseInt(hex.replace('#', ''), 16);
  if (!Number.isFinite(n)) return [1, 1, 1];
  return [toLinear(((n >> 16) & 255) / 255), toLinear(((n >> 8) & 255) / 255), toLinear((n & 255) / 255)];
}

/**
 * 顏色乘上一個倍數（變暗、變亮）
 * @param c 顏色（rgb() 的結果）
 * @param k 倍數（小於 1 變暗）
 */
export function shade(c: RGB, k: number): RGB {
  return [Math.min(1, c[0] * k), Math.min(1, c[1] * k), Math.min(1, c[2] * k)];
}

/** MeshBuilder 的設定 */
export interface MeshBuilderOptions {
  /** 輸出頂點顏色（材質要 vertexColors: true） */
  colors?: boolean;
  /**
   * 輸出貼圖座標；'world'：依位置自動算，1 單位是 1 公尺（水平的面用 x、z，直立的面用沿著牆的距離與高度），
   * 加面時給的 uv 不用
   */
  uvs?: boolean | 'world';
}

/**
 * 組網格：加面，最後 build() 拿網格資料
 * @example
 * const m = new MeshBuilder({ colors: true });
 * m.color = rgb('#8d9096');
 * m.box(0, 0.5, 0, 1, 1, 1);
 * const data = m.build();
 */
export class MeshBuilder {
  /** 接下來加的面的顏色 */
  color: RGB = [1, 1, 1];
  private readonly v: number[] = [];
  private readonly n: number[] = [];
  private readonly t: number[] = [];
  private readonly c: number[] = [];
  private readonly idx: number[] = [];
  private readonly withColors: boolean;
  private readonly withUvs: boolean;
  private readonly worldUvs: boolean;

  /**
   * @param options 要不要輸出頂點顏色、貼圖座標
   */
  constructor(options: MeshBuilderOptions = {}) {
    this.withColors = options.colors ?? false;
    this.withUvs = !!options.uvs;
    this.worldUvs = options.uvs === 'world';
  }

  /** 頂點數 */
  get vertexCount(): number {
    return this.v.length / 3;
  }

  /** 三角形數 */
  get triangleCount(): number {
    return this.idx.length / 3;
  }

  /**
   * 加一個頂點，回傳編號
   * @param p 位置
   * @param normal 法線
   * @param u 貼圖座標 u
   * @param v 貼圖座標 v
   */
  vertex(p: P3, normal: P3, u = 0, v = 0): number {
    const i = this.v.length / 3;
    this.v.push(p[0], p[1], p[2]);
    this.n.push(normal[0], normal[1], normal[2]);
    if (this.worldUvs) {
      const [nx, ny, nz] = normal;
      const flat = Math.hypot(nx, nz);
      if (Math.abs(ny) > 0.7 || flat < 1e-6) this.t.push(p[0], -p[2]);
      else this.t.push((p[0] * nz - p[2] * nx) / flat, p[1]);
    } else if (this.withUvs) this.t.push(u, v);
    if (this.withColors) this.c.push(this.color[0], this.color[1], this.color[2]);
    return i;
  }

  /**
   * 四邊形：a → b → c → d 從正面看是逆時針
   * @param a 第一個角
   * @param b 第二個角
   * @param c 第三個角
   * @param d 第四個角
   * @param uv 四個角的貼圖座標 [ua, va, ub, vb, uc, vc, ud, vd]（省略時 0）
   */
  quad(a: P3, b: P3, c: P3, d: P3, uv?: readonly number[]): void {
    const nrm = normalOf(a, b, d);
    const i = this.vertex(a, nrm, uv?.[0], uv?.[1]);
    this.vertex(b, nrm, uv?.[2], uv?.[3]);
    this.vertex(c, nrm, uv?.[4], uv?.[5]);
    this.vertex(d, nrm, uv?.[6], uv?.[7]);
    this.idx.push(i, i + 1, i + 2, i, i + 2, i + 3);
  }

  /**
   * 三角形：a → b → c 從正面看是逆時針
   * @param a 第一個角
   * @param b 第二個角
   * @param c 第三個角
   * @param uv 三個角的貼圖座標 [ua, va, ub, vb, uc, vc]（省略時 0）
   */
  tri(a: P3, b: P3, c: P3, uv?: readonly number[]): void {
    const nrm = normalOf(a, b, c);
    const i = this.vertex(a, nrm, uv?.[0], uv?.[1]);
    this.vertex(b, nrm, uv?.[2], uv?.[3]);
    this.vertex(c, nrm, uv?.[4], uv?.[5]);
    this.idx.push(i, i + 1, i + 2);
  }

  /**
   * 方塊：中心、大小、繞 Y 軸轉的角度（弧度）
   * @param cx 中心 x
   * @param cy 中心 y
   * @param cz 中心 z
   * @param sx 寬（x）
   * @param sy 高（y）
   * @param sz 深（z）
   * @param angle 繞 Y 軸轉的角度（弧度）
   * @param bottom 要不要底面（放在地上的東西不需要）
   */
  box(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, angle = 0, bottom = false): void {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const p = (x: number, y: number, z: number): P3 => [cx + x * cos + z * sin, cy + y, cz - x * sin + z * cos];
    const hx = sx / 2;
    const hy = sy / 2;
    const hz = sz / 2;
    const c = [
      p(-hx, -hy, -hz),
      p(hx, -hy, -hz),
      p(hx, -hy, hz),
      p(-hx, -hy, hz),
      p(-hx, hy, -hz),
      p(hx, hy, -hz),
      p(hx, hy, hz),
      p(-hx, hy, hz),
    ];
    this.quad(c[4], c[7], c[6], c[5]); // 上
    if (bottom) this.quad(c[0], c[1], c[2], c[3]);
    this.quad(c[3], c[2], c[6], c[7]); // +z
    this.quad(c[1], c[0], c[4], c[5]); // -z
    this.quad(c[2], c[1], c[5], c[6]); // +x
    this.quad(c[0], c[3], c[7], c[4]); // -x
  }

  /**
   * 直立的圓錐（topRadius > 0 時是圓柱或上窄下寬的柱子）：底部中心在 (x, y, z)，只有側面
   * @param x 底部中心 x
   * @param y 底部中心 y
   * @param z 底部中心 z
   * @param radius 底部的半徑
   * @param height 高
   * @param sides 邊數
   * @param topRadius 頂部的半徑（0 是尖的）
   */
  cone(x: number, y: number, z: number, radius: number, height: number, sides = 7, topRadius = 0): void {
    for (let i = 0; i < sides; i++) {
      const a0 = (i / sides) * Math.PI * 2;
      const a1 = ((i + 1) / sides) * Math.PI * 2;
      const b0: P3 = [x + Math.cos(a0) * radius, y, z + Math.sin(a0) * radius];
      const b1: P3 = [x + Math.cos(a1) * radius, y, z + Math.sin(a1) * radius];
      if (topRadius > 0) {
        const t0: P3 = [x + Math.cos(a0) * topRadius, y + height, z + Math.sin(a0) * topRadius];
        const t1: P3 = [x + Math.cos(a1) * topRadius, y + height, z + Math.sin(a1) * topRadius];
        this.quad(b0, t0, t1, b1);
      } else this.tri(b0, [x, y + height, z], b1);
    }
  }

  /**
   * 凸多邊形（XZ 平面）往上長：側面＋頂面（建築、柱子、人行道）
   * @param poly 多邊形的點 [x, z]（順時針、逆時針都可以；要是凸的）
   * @param y0 底部的高度
   * @param y1 頂部的高度
   * @param options top：要不要頂面（預設要）；sides：要不要側面（預設要）；uvScale：側面的貼圖座標，u 是沿著周長的距離 ÷ uvScale[0]，v 是高度 ÷ uvScale[1]
   */
  extrude(
    poly: readonly P2[],
    y0: number,
    y1: number,
    options: {
      /** 要不要頂面（預設要） */
      top?: boolean;
      /** 要不要側面（預設要） */
      sides?: boolean;
      /** 側面的貼圖座標：u 是沿著周長的距離 ÷ uvScale[0]，v 是高度 ÷ uvScale[1] */
      uvScale?: readonly [number, number];
    } = {},
  ): void {
    if (poly.length < 3) return;
    const ccw = signedArea(poly) > 0; // x 右、z 下的畫面上是順時針
    const pts = ccw ? poly : [...poly].reverse();
    const [su, sv] = options.uvScale ?? [1, 1];
    if (options.sides !== false) {
      let along = 0;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 1e-6) continue;
        const u0 = along / su;
        const u1 = (along + len) / su;
        // 往外的面：從外面看 a 底 → b 底 → b 頂 → a 頂 要是逆時針
        this.quad(
          [b[0], y0, b[1]],
          [a[0], y0, a[1]],
          [a[0], y1, a[1]],
          [b[0], y1, b[1]],
          [u1, y0 / sv, u0, y0 / sv, u0, y1 / sv, u1, y1 / sv],
        );
        along += len;
      }
    }
    if (options.top !== false) this.polygon(pts, y1);
  }

  /**
   * 水平的凸多邊形（朝上）
   * @param poly 多邊形的點 [x, z]（要是凸的）
   * @param y 高度
   * @param uvScale 貼圖座標是世界座標 ÷ uvScale（省略時 1）
   */
  polygon(poly: readonly P2[], y: number, uvScale = 1): void {
    if (poly.length < 3) return;
    const pts = signedArea(poly) > 0 ? [...poly].reverse() : poly;
    const up: P3 = [0, 1, 0];
    const first = this.vertex([pts[0][0], y, pts[0][1]], up, pts[0][0] / uvScale, pts[0][1] / uvScale);
    for (let i = 1; i < pts.length; i++)
      this.vertex([pts[i][0], y, pts[i][1]], up, pts[i][0] / uvScale, pts[i][1] / uvScale);
    for (let i = 1; i < pts.length - 1; i++) this.idx.push(first, first + i, first + i + 1);
  }

  /**
   * 把另一個 MeshBuilder 的面加進來
   * @param other 另一個 MeshBuilder（設定要一樣：都有或都沒有顏色、貼圖座標）
   */
  append(other: MeshBuilder): void {
    const base = this.v.length / 3;
    const n = other.v.length / 3;
    for (const x of other.v) this.v.push(x);
    for (const x of other.n) this.n.push(x);
    if (this.withUvs) for (let i = 0; i < n * 2; i++) this.t.push(other.withUvs ? other.t[i] : 0);
    if (this.withColors) for (let i = 0; i < n * 3; i++) this.c.push(other.withColors ? other.c[i] : 1);
    for (const i of other.idx) this.idx.push(base + i);
  }

  /** 輸出網格資料（數字四捨五入到 0.1 毫米，檔案比較好壓縮、每次一樣） */
  build(): MeshData {
    const round = (list: number[], k: number) => list.map((x) => Math.round(x * k) / k);
    const out: MeshData = {
      vertices: round(this.v, 1e4),
      normals: round(this.n, 1e4),
      indices: [...this.idx],
    };
    if (this.withUvs) out.uvs = round(this.t, 1e4);
    if (this.withColors) out.colors = round(this.c, 1e4);
    return out;
  }
}

/**
 * 圓周上的點（地面用；中心在原點）
 * @param radius 半徑
 * @param sides 邊數
 */
export const circlePoints = (radius: number, sides = 64): P2[] =>
  Array.from({ length: sides }, (_, i) => {
    const a = (i / sides) * Math.PI * 2;
    return [Math.cos(a) * radius, Math.sin(a) * radius];
  });

/** 三點的法線（(b - a) × (c - a)，單位向量） */
function normalOf(a: P3, b: P3, c: P3): P3 {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vy = c[1] - a[1];
  const vz = c[2] - a[2];
  const x = uy * vz - uz * vy;
  const y = uz * vx - ux * vz;
  const z = ux * vy - uy * vx;
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

/**
 * 多邊形的有號面積（XZ 平面；x 往右、z 往下畫時，順時針是正的）
 * @param poly 多邊形的點 [x, z]
 */
export function signedArea(poly: readonly P2[]): number {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i];
    const q = poly[(i + 1) % poly.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}
