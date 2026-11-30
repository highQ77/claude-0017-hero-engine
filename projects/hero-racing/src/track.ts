/**
 * 賽道：一條封閉的中心曲線（Catmull-Rom），程式掃出路面、紅白路肩、草地、兩側的護欄、起跑線與樹，
 * 不需要 3D 建模軟體。碰撞也用同一條曲線算（project：車子離中心線多遠），所以畫面和碰撞永遠對齊。
 *
 * 座標：賽道在 XZ 平面（y = 0），單位公尺。right 是行進方向的右手邊。
 * 改賽道：改下面的 CONTROL_POINTS（控制點依行進方向排列，頭尾會自動接起來）；轉彎半徑不要小於 WALL（護欄的位置）。
 */
import { Color, Path } from '@engine/math';

/** 網格資料（和幾何描述 { vertices, colors, uvs } 一樣）：每三個頂點一個三角形，逆時針是正面 */
export interface MeshData {
  vertices: number[];
  colors: number[];
  uvs?: number[];
}

/** 控制點 [x, z]：依行進方向排列（第一個點附近是起跑線） */
export const CONTROL_POINTS: readonly [number, number][] = [
  [-40, 0],
  [20, 0],
  [70, -5],
  [108, 15],
  [118, 52],
  [96, 84],
  [58, 88],
  [38, 66],
  [18, 46],
  [-8, 52],
  [-28, 82],
  [-62, 94],
  [-98, 74],
  [-108, 36],
  [-82, 8],
];

/** 路面寬度的一半 */
export const ROAD = 7;
/** 路肩（紅白）的寬度 */
export const CURB = 1.2;
/** 護欄內側離中心線的距離（路面＋路肩＋草地） */
export const WALL = 10.5;
/** 護欄的厚度、高度 */
const WALL_THICK = 0.8;
const WALL_HEIGHT = 1.1;
/** 取樣間距（公尺）：越小彎道越圓，頂點越多 */
const STEP = 1.5;

/** 車子在賽道上的位置 */
export interface TrackPoint {
  /** 沿著中心線的距離（0 ~ length，起跑線是 0） */
  s: number;
  /** 離中心線的距離：正的在右邊、負的在左邊 */
  lateral: number;
  /** 最近的樣本編號（下次查詢從這附近找） */
  index: number;
  /** 中心線上的點 */
  x: number;
  z: number;
  /** 行進方向（單位向量） */
  tx: number;
  tz: number;
  /** 右手邊（單位向量） */
  rx: number;
  rz: number;
}

export class Track {
  /** 樣本：中心線的點、行進方向、右手邊、累計距離 */
  readonly px: Float32Array;
  readonly pz: Float32Array;
  readonly tx: Float32Array;
  readonly tz: Float32Array;
  readonly dist: Float32Array;
  readonly count: number;
  /** 一圈的長度（公尺） */
  readonly length: number;

  constructor(points: readonly [number, number][] = CONTROL_POINTS) {
    const curve = new Path(
      points.map(([x, z]) => [x, 0, z] as const),
      { closed: true },
    );
    const n = Math.max(16, Math.round(curve.length / STEP));
    const pts = curve.sample(n + 1).slice(0, n); // 封閉曲線：最後一點等於第一點，去掉
    this.count = n;
    this.px = new Float32Array(n);
    this.pz = new Float32Array(n);
    this.tx = new Float32Array(n);
    this.tz = new Float32Array(n);
    this.dist = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      this.px[i] = pts[i].x;
      this.pz[i] = pts[i].z;
    }
    let acc = 0;
    for (let i = 0; i < n; i++) {
      const a = (i - 1 + n) % n;
      const b = (i + 1) % n;
      const dx = this.px[b] - this.px[a];
      const dz = this.pz[b] - this.pz[a];
      const len = Math.hypot(dx, dz) || 1;
      this.tx[i] = dx / len;
      this.tz[i] = dz / len;
      this.dist[i] = acc;
      acc += Math.hypot(this.px[b] - this.px[i], this.pz[b] - this.pz[i]);
    }
    this.length = acc;
  }

  /** 右手邊的向量（行進方向往右轉 90°） */
  private rightOf(i: number): [number, number] {
    return [-this.tz[i], this.tx[i]];
  }

  /**
   * 找某個位置在賽道上的哪裡：最近的中心線位置、沿線距離、離中心線多遠。
   * hint：上一次的 index（只在附近找，速度快，也不會跳到旁邊另一段賽道）；省略時整條找。
   */
  project(x: number, z: number, hint = -1, out: Partial<TrackPoint> = {}): TrackPoint {
    const n = this.count;
    let best = -1;
    let bestD = Infinity;
    const scan = (from: number, to: number) => {
      for (let k = from; k <= to; k++) {
        const i = ((k % n) + n) % n;
        const d = (this.px[i] - x) ** 2 + (this.pz[i] - z) ** 2;
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
    };
    if (hint >= 0) scan(hint - 30, hint + 30);
    // 附近找不到合理的點（例如重生、第一次）：整條找
    if (best < 0 || bestD > (WALL * 2) ** 2) scan(0, n - 1);
    // 在 best 前後兩段線段上投影，取更準的位置
    let s = this.dist[best];
    let cx = this.px[best];
    let cz = this.pz[best];
    let dmin = bestD;
    for (const j of [best, (best - 1 + n) % n]) {
      const k = (j + 1) % n;
      const ax = this.px[j];
      const az = this.pz[j];
      const sx = this.px[k] - ax;
      const sz = this.pz[k] - az;
      const segLen2 = sx * sx + sz * sz || 1;
      const t = Math.min(1, Math.max(0, ((x - ax) * sx + (z - az) * sz) / segLen2));
      const qx = ax + sx * t;
      const qz = az + sz * t;
      const d = (qx - x) ** 2 + (qz - z) ** 2;
      if (d <= dmin) {
        dmin = d;
        cx = qx;
        cz = qz;
        s = (this.dist[j] + Math.sqrt(segLen2) * t) % this.length;
        if (k === 0 && j === n - 1) s = this.dist[j] + Math.sqrt(segLen2) * t; // 最後一段：接回 0 之前
      }
    }
    const [rx, rz] = this.rightOf(best);
    const o = out as TrackPoint;
    o.s = s % this.length;
    o.lateral = (x - cx) * rx + (z - cz) * rz;
    o.index = best;
    o.x = cx;
    o.z = cz;
    o.tx = this.tx[best];
    o.tz = this.tz[best];
    o.rx = rx;
    o.rz = rz;
    return o;
  }

  /** 沿線距離 s 的中心線樣本編號 */
  indexAt(s: number): number {
    const n = this.count;
    const wrapped = ((s % this.length) + this.length) % this.length;
    // 樣本大致等距：先估再修正
    let i = Math.min(n - 1, Math.floor((wrapped / this.length) * n));
    while (i > 0 && this.dist[i] > wrapped) i--;
    while (i < n - 1 && this.dist[i + 1] <= wrapped) i++;
    return i;
  }

  /** 沿線距離 s、離中心線 lateral 的位置 */
  pointAt(s: number, lateral = 0): { x: number; z: number; tx: number; tz: number } {
    const i = this.indexAt(s);
    const [rx, rz] = this.rightOf(i);
    return { x: this.px[i] + rx * lateral, z: this.pz[i] + rz * lateral, tx: this.tx[i], tz: this.tz[i] };
  }

  /** 從 s 往前 ahead 公尺，行進方向轉了多少（弧度，0 ~ π）：AI 用來判斷前面的彎有多急 */
  turnAhead(s: number, ahead: number): number {
    const a = this.indexAt(s);
    const b = this.indexAt(s + ahead);
    const dot = this.tx[a] * this.tx[b] + this.tz[a] * this.tz[b];
    return Math.acos(Math.min(1, Math.max(-1, dot)));
  }

  /** 最小的轉彎半徑（檢查控制點有沒有排得太急：要大於 WALL，護欄內側才不會交叉） */
  minRadius(): number {
    let min = Infinity;
    const n = this.count;
    const w = 4; // 用前後幾個樣本算，平滑一點
    for (let i = 0; i < n; i++) {
      const a = (i - w + n) % n;
      const b = (i + w) % n;
      const dot = this.tx[a] * this.tx[b] + this.tz[a] * this.tz[b];
      const angle = Math.acos(Math.min(1, Math.max(-1, dot)));
      if (angle < 1e-4) continue;
      min = Math.min(min, (STEP * 2 * w) / angle);
    }
    return min;
  }

  // ───────── 網格（回傳網格資料，main.ts 用 create.geometry 建立幾何） ─────────

  /**
   * 沿著中心線掃出一條帶子：from、to 是離中心線的距離（左負右正），y 是高度。
   * color(i)：第 i 段的顏色（省略時白色，顏色由材質決定）。每段有自己的頂點，顏色可以一段一段換（紅白路肩）。
   */
  private strip(from: number, to: number, y: number, color: ((i: number) => Color) | null = null): MeshData {
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    const n = this.count;
    const vertices: number[] = [];
    const colors: number[] = [];
    const uvs: number[] = [];
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const [ri, rzi] = this.rightOf(i);
      const [rj, rzj] = this.rightOf(j);
      const a = [this.px[i] + ri * lo, y, this.pz[i] + rzi * lo];
      const b = [this.px[i] + ri * hi, y, this.pz[i] + rzi * hi];
      const c = [this.px[j] + rj * lo, y, this.pz[j] + rzj * lo];
      const d = [this.px[j] + rj * hi, y, this.pz[j] + rzj * hi];
      // 兩個三角形：a → b 往右、a → c 往前，(b - a) × (c - a) 朝上
      vertices.push(...a, ...b, ...c, ...b, ...d, ...c);
      const v0 = this.dist[i] / 6;
      const v1 = v0 + STEP / 6;
      uvs.push(0, v0, 1, v0, 0, v1, 1, v0, 1, v1, 0, v1);
      pushColor(colors, color ? color(i) : WHITE, 6);
    }
    return { vertices, colors, uvs };
  }

  /** 路面（柏油） */
  roadMesh(): MeshData {
    return this.strip(-ROAD, ROAD, 0.02);
  }

  /** 紅白路肩（兩側），每 3 公尺換一次顏色 */
  curbMesh(): MeshData {
    const color = (i: number) => (Math.floor(this.dist[i] / 3) % 2 === 0 ? CURB_RED : WHITE);
    return merge([this.strip(-ROAD - CURB, -ROAD, 0.04, color), this.strip(ROAD, ROAD + CURB, 0.04, color)]);
  }

  /** 路肩外的草地帶（到護欄為止，比外面的地面亮一點） */
  shoulderMesh(): MeshData {
    return merge([this.strip(-WALL, -ROAD - CURB, 0.01), this.strip(ROAD + CURB, WALL, 0.01)]);
  }

  /** 路中間的白色虛線（每 8 公尺一段，長 4 公尺） */
  dashMesh(): MeshData {
    const n = this.count;
    const vertices: number[] = [];
    const colors: number[] = [];
    const w = 0.15;
    for (let i = 0; i < n; i++) {
      if (this.dist[i] % 8 >= 4) continue;
      const j = (i + 1) % n;
      const [ri, rzi] = this.rightOf(i);
      const [rj, rzj] = this.rightOf(j);
      const a = [this.px[i] - ri * w, 0.05, this.pz[i] - rzi * w];
      const b = [this.px[i] + ri * w, 0.05, this.pz[i] + rzi * w];
      const c = [this.px[j] - rj * w, 0.05, this.pz[j] - rzj * w];
      const d = [this.px[j] + rj * w, 0.05, this.pz[j] + rzj * w];
      vertices.push(...a, ...b, ...c, ...b, ...d, ...c);
      pushColor(colors, WHITE, 6);
    }
    return { vertices, colors };
  }

  /** 兩側的護欄（有厚度：內側面、頂面、外側面）；每 4 公尺藍白相間 */
  wallMesh(): MeshData {
    const color = (i: number) => (Math.floor(this.dist[i] / 4) % 2 === 0 ? WALL_BLUE : WALL_WHITE);
    const parts: MeshData[] = [];
    for (const side of [1, -1]) {
      const inner = WALL * side;
      const outer = (WALL + WALL_THICK) * side;
      parts.push(
        this.wallFace(inner, color, false),
        this.strip(inner, outer, WALL_HEIGHT, color),
        this.wallFace(outer, color, true),
      );
    }
    return merge(parts);
  }

  /** 護欄的一個直立面，在離中心線 lateral 的地方；法線朝向中心線（flip：朝外） */
  private wallFace(lateral: number, color: (i: number) => Color, flip: boolean): MeshData {
    const n = this.count;
    const vertices: number[] = [];
    const colors: number[] = [];
    const towardCenter = lateral > 0 !== flip;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const [ri, rzi] = this.rightOf(i);
      const [rj, rzj] = this.rightOf(j);
      const a = [this.px[i] + ri * lateral, 0, this.pz[i] + rzi * lateral];
      const b = [this.px[j] + rj * lateral, 0, this.pz[j] + rzj * lateral];
      const c = [a[0], WALL_HEIGHT, a[2]];
      const d = [b[0], WALL_HEIGHT, b[2]];
      // 右邊的牆：(c - a) × (b - a) = 上 × 前 = 朝左（朝中心線）
      if (towardCenter) vertices.push(...a, ...c, ...b, ...b, ...c, ...d);
      else vertices.push(...a, ...b, ...c, ...c, ...b, ...d);
      pushColor(colors, color(i), 6);
    }
    return { vertices, colors };
  }

  /** 起跑線：橫跨路面的黑白棋盤格（兩排） */
  startLineMesh(): MeshData {
    const [rx, rz] = this.rightOf(0);
    const tx = this.tx[0];
    const tz = this.tz[0];
    const cells = 14;
    const size = (ROAD * 2) / cells;
    const vertices: number[] = [];
    const colors: number[] = [];
    const p = (l: number, f: number) => [this.px[0] + rx * l + tx * f, 0.06, this.pz[0] + rz * l + tz * f];
    for (let row = 0; row < 2; row++)
      for (let c = 0; c < cells; c++) {
        const l0 = -ROAD + c * size;
        const f0 = (row - 1) * size;
        const a = p(l0, f0);
        const b = p(l0 + size, f0);
        const cc = p(l0, f0 + size);
        const d = p(l0 + size, f0 + size);
        vertices.push(...a, ...b, ...cc, ...b, ...d, ...cc);
        pushColor(colors, (row + c) % 2 === 0 ? BLACK : WHITE, 6);
      }
    return { vertices, colors };
  }

  /**
   * 賽道外的樹（樹幹＋兩層樹冠，合成一個網格：一次繪製）。
   * 只放在離護欄夠遠、不擋路的地方；亂數種子固定，每次都一樣。
   */
  treeMesh(count = 140, area = 170): MeshData {
    let seed = 42;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const parts: MeshData[] = [];
    let placed = 0;
    for (let tries = 0; placed < count && tries < count * 20; tries++) {
      const x = (rand() * 2 - 1) * area;
      const z = (rand() * 2 - 1) * area * 0.75 + 45;
      if (Math.abs(this.project(x, z).lateral) < WALL + 6) continue;
      const k = 0.8 + rand() * 0.9;
      const leaf = LEAVES[Math.floor(rand() * LEAVES.length)];
      parts.push(
        cone(x, 0, z, 0.3 * k, 2 * k, TRUNK, 0.22 * k),
        cone(x, 1.4 * k, z, 2 * k, 3.5 * k, leaf),
        cone(x, 3.5 * k, z, 1.4 * k, 2.6 * k, leaf),
      );
      placed++;
    }
    return merge(parts);
  }
}

const WHITE = new Color('#f2f2f2');
const BLACK = new Color('#111111');
const CURB_RED = new Color('#d33a2c');
const WALL_BLUE = new Color('#2f6fd6');
const WALL_WHITE = new Color('#e9eef5');
const TRUNK = new Color('#6b4a2e');
const LEAVES = ['#2f7d3a', '#3b8f45', '#2a6b33', '#4a9a4a'].map((c) => new Color(c));

function pushColor(out: number[], c: Color, times: number): void {
  for (let i = 0; i < times; i++) out.push(c.r, c.g, c.b);
}

/**
 * 直立的圓錐（topRadius > 0 時是上窄下寬的圓柱：樹幹）：底部中心在 (x, y, z)，7 邊，只有側面
 */
function cone(x: number, y: number, z: number, radius: number, height: number, color: Color, topRadius = 0): MeshData {
  const sides = 7;
  const vertices: number[] = [];
  for (let i = 0; i < sides; i++) {
    const a0 = (i / sides) * Math.PI * 2;
    const a1 = ((i + 1) / sides) * Math.PI * 2;
    const b0 = [x + Math.cos(a0) * radius, y, z + Math.sin(a0) * radius];
    const b1 = [x + Math.cos(a1) * radius, y, z + Math.sin(a1) * radius];
    if (topRadius > 0) {
      const t0 = [x + Math.cos(a0) * topRadius, y + height, z + Math.sin(a0) * topRadius];
      const t1 = [x + Math.cos(a1) * topRadius, y + height, z + Math.sin(a1) * topRadius];
      vertices.push(...b0, ...t0, ...b1, ...b1, ...t0, ...t1);
    } else vertices.push(...b0, x, y + height, z, ...b1);
  }
  const colors: number[] = [];
  pushColor(colors, color, vertices.length / 3);
  return { vertices, colors };
}

/** 合併網格資料（有一個沒有貼圖座標時，合併後也沒有） */
function merge(parts: MeshData[]): MeshData {
  const out: MeshData = { vertices: [], colors: [] };
  const withUv = parts.every((p) => p.uvs);
  if (withUv) out.uvs = [];
  for (const p of parts) {
    for (const v of p.vertices) out.vertices.push(v);
    for (const c of p.colors) out.colors.push(c);
    if (withUv && p.uvs) for (const u of p.uvs) out.uvs!.push(u);
  }
  return out;
}
