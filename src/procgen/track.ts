/**
 * 賽道生成器（track）：一條中心曲線（Catmull-Rom）掃出路面、紅白路肩、草地、護欄、起跑線、門架、樹。
 * 賽道可以是封閉的一圈（繞圈比賽），也可以是單程的（closed 參數關掉：起點到終點，兩端用護欄封住）。
 * 控制點可以手動給（mode: 'manual'），也可以亂數產生（mode: 'random'：限制最小轉彎半徑、不能兩段太靠近）。
 *
 * 執行時的查詢用 TrackPath（車子離中心線多遠、沿線距離、前面的彎有多急）：
 *   const track = await loadTrack('procgen/classic/track.json');
 *   const at = track.project(car.x, car.z);   // at.s 沿線距離、at.lateral 離中心線多遠
 *
 * 座標：賽道在 XZ 平面，單位公尺；right 是行進方向的右手邊。高度：沒有地形時 y = 0；
 * 有地形（terrain 參數）時，「平的」賽道仍然在 y = 0、地形往下移並沿著賽道整平（地形讓路），
 * 「跟著地形起伏」的賽道每個樣本有自己的高度（track.json 的 py；project、pointAt 回傳 y 與坡度）。
 */
import { Path } from '../math/Path';
import type { Random } from '../math/Random';
import type { SceneFileEntity } from '../scene/SceneFile';
import { type Draw2DOptions, type GeneratorDef, type ProcgenContext, type ProcgenIssue, forkRandom } from './generator';
import { type GroundEdit, type ProcgenGround, groundWeight } from './ground';
import { circlePoints, MeshBuilder, type P3, type RGB, rgb } from './meshBuilder';
import type { ParamSpec, ParamValues } from './params';
import { materialSpec, styleMaterial } from './params';

/** 車子在賽道上的位置 */
export interface TrackPoint {
  /** 沿著中心線的距離（0 ~ length；封閉的賽道起跑線是 0，單程的賽道起點是 0） */
  s: number;
  /** 離中心線的距離：正的在右邊、負的在左邊 */
  lateral: number;
  /** 最近的樣本編號（下次查詢從這附近找） */
  index: number;
  /** 中心線上的點 x */
  x: number;
  /** 中心線上的點 z */
  z: number;
  /** 行進方向 x（單位向量） */
  tx: number;
  /** 行進方向 z */
  tz: number;
  /** 右手邊 x（單位向量） */
  rx: number;
  /** 右手邊 z */
  rz: number;
  /** 中心線上這一點的路面高度（沒有高度時 0） */
  y: number;
  /** 往行進方向的坡度（高度差 ÷ 水平距離；上坡是正的） */
  grade: number;
}

/** track.json 的內容 */
export interface TrackFileData {
  /** 固定是 "hero-track" */
  format: 'hero-track';
  /** 檔案版本（目前是 1） */
  version: number;
  /** 路面寬度的一半 */
  road: number;
  /** 路肩（紅白）的寬度 */
  curb: number;
  /** 護欄內側離中心線的距離 */
  wall: number;
  /** 中心線樣本的 x */
  px: number[];
  /** 中心線樣本的 z */
  pz: number[];
  /** 中心線樣本的路面高度（省略時都是 0） */
  py?: number[];
  /** 單程的賽道是 false（省略時是封閉的一圈） */
  closed?: boolean;
  /** 單程的賽道：起跑線的沿線距離 */
  start?: number;
  /** 單程的賽道：終點線的沿線距離 */
  finish?: number;
}

/** 單程賽道的起跑線、終點線（沿線距離，公尺） */
export interface TrackEnds {
  /** 起跑線（省略時是 0） */
  start?: number;
  /** 終點線（省略時是賽道的終點） */
  finish?: number;
}

/** TrackPath 的寬度設定 */
export interface TrackWidths {
  /** 路面寬度的一半（預設 7） */
  road?: number;
  /** 路肩寬度（預設 1.2） */
  curb?: number;
  /** 護欄內側離中心線的距離（預設 10.5） */
  wall?: number;
}

/**
 * 賽道的中心線（封閉的一圈或單程）：查詢位置、沿線距離、轉彎。
 * @example
 * const track = TrackPath.fromPoints([[0, 0], [100, 0], [100, 80], [0, 80]]);
 * const at = track.project(50, 3); // at.lateral ≈ 3
 */
export class TrackPath {
  /** 中心線樣本的 x */
  readonly px: Float32Array;
  /** 中心線樣本的 z */
  readonly pz: Float32Array;
  /** 中心線樣本的路面高度（沒有高度時都是 0） */
  readonly py: Float32Array;
  /** 行進方向 x */
  readonly tx: Float32Array;
  /** 行進方向 z */
  readonly tz: Float32Array;
  /** 起跑線到這個樣本的距離 */
  readonly dist: Float32Array;
  /** 樣本數 */
  readonly count: number;
  /** 一圈的長度（單程的賽道是起點到終點的長度，公尺） */
  readonly length: number;
  /** 封閉的一圈（true）或單程（false） */
  readonly closed: boolean;
  /** 起跑線的沿線距離（封閉的賽道是 0） */
  readonly start: number;
  /** 終點線的沿線距離（封閉的賽道是 length：跑完一圈） */
  readonly finish: number;
  /** 路面寬度的一半 */
  readonly road: number;
  /** 路肩寬度 */
  readonly curb: number;
  /** 護欄內側離中心線的距離 */
  readonly wall: number;

  /**
   * @param px 中心線樣本的 x（第一個是起跑線；頭尾自動接起來）
   * @param pz 中心線樣本的 z
   * @param widths 路面、路肩、護欄的寬度
   * @param py 中心線樣本的路面高度（省略時都是 0）
   * @param ends 單程的賽道：起跑線、終點線（省略時是封閉的一圈，頭尾接起來）
   */
  constructor(
    px: ArrayLike<number>,
    pz: ArrayLike<number>,
    widths: TrackWidths = {},
    py?: ArrayLike<number>,
    ends?: TrackEnds,
  ) {
    const n = Math.min(px.length, pz.length);
    if (n < 4) throw new Error('賽道至少要 4 個樣本');
    this.count = n;
    this.closed = !ends;
    this.road = widths.road ?? 7;
    this.curb = widths.curb ?? 1.2;
    this.wall = widths.wall ?? 10.5;
    this.px = Float32Array.from({ length: n }, (_, i) => px[i]);
    this.pz = Float32Array.from({ length: n }, (_, i) => pz[i]);
    this.py = Float32Array.from({ length: n }, (_, i) => (py && Number.isFinite(py[i]) ? py[i] : 0));
    this.tx = new Float32Array(n);
    this.tz = new Float32Array(n);
    this.dist = new Float32Array(n);
    let acc = 0;
    const closed = this.closed;
    for (let i = 0; i < n; i++) {
      // 單程的頭尾：只用一邊的樣本算方向
      const a = closed ? (i - 1 + n) % n : Math.max(0, i - 1);
      const b = closed ? (i + 1) % n : Math.min(n - 1, i + 1);
      const dx = this.px[b] - this.px[a];
      const dz = this.pz[b] - this.pz[a];
      const len = Math.hypot(dx, dz) || 1;
      this.tx[i] = dx / len;
      this.tz[i] = dz / len;
      this.dist[i] = acc;
      if (closed || i + 1 < n) {
        const k = (i + 1) % n;
        acc += Math.hypot(this.px[k] - this.px[i], this.pz[k] - this.pz[i]);
      }
    }
    this.length = acc;
    const clamp = (v: number) => Math.min(acc, Math.max(0, v));
    this.start = closed ? 0 : clamp(ends?.start ?? 0);
    this.finish = closed ? acc : Math.max(this.start, clamp(ends?.finish ?? acc));
  }

  /** 線段數（封閉的一圈和樣本數一樣；單程少一段） */
  get segments(): number {
    return this.closed ? this.count : this.count - 1;
  }

  /** 單程賽道的起跑線、終點線（封閉的是 undefined；建立新的 TrackPath 時傳回去） */
  get ends(): TrackEnds | undefined {
    return this.closed ? undefined : { start: this.start, finish: this.finish };
  }

  /**
   * 控制點 → Catmull-Rom 曲線，每 step 公尺取一個樣本（封閉的：第一個控制點是起跑線；單程的：第一個控制點是起點）
   * @param points 控制點 [x, z]（依行進方向排列）
   * @param step 取樣間距（公尺，預設 1.5）
   * @param widths 路面、路肩、護欄的寬度
   * @param ends 單程的賽道：起跑線、終點線（省略時是封閉的一圈）
   */
  static fromPoints(
    points: readonly (readonly [number, number])[],
    step = 1.5,
    widths: TrackWidths = {},
    ends?: TrackEnds,
  ): TrackPath {
    if (points.length < 3) throw new Error('賽道至少要 3 個控制點');
    const closed = !ends;
    const curve = new Path(
      points.map(([x, z]) => [x, 0, z] as const),
      { closed },
    );
    const n = Math.max(16, Math.round(curve.length / step));
    // 封閉曲線：最後一點等於第一點，去掉；單程的終點要留著
    const pts = closed ? curve.sample(n + 1).slice(0, n) : curve.sample(n + 1);
    return new TrackPath(
      pts.map((p) => p.x),
      pts.map((p) => p.z),
      widths,
      undefined,
      ends,
    );
  }

  /**
   * 從 track.json 的內容建立
   * @param data track.json 的內容
   */
  static fromJSON(data: unknown): TrackPath {
    const d = data as Partial<TrackFileData> | null;
    if (d?.format !== 'hero-track') throw new Error('不是賽道檔（format 要是 "hero-track"）');
    if (!Array.isArray(d.px) || !Array.isArray(d.pz) || d.px.length !== d.pz.length)
      throw new Error('賽道檔的 px、pz 要是一樣長的數字陣列');
    if (d.py !== undefined && (!Array.isArray(d.py) || d.py.length !== d.px.length))
      throw new Error('賽道檔的 py 要和 px 一樣長');
    const ends = d.closed === false ? { start: d.start, finish: d.finish } : undefined;
    return new TrackPath(d.px, d.pz, { road: d.road, curb: d.curb, wall: d.wall }, d.py, ends);
  }

  /** 有沒有高度（不是每個樣本都在 y = 0） */
  get hasHeights(): boolean {
    return this.py.some((v) => v !== 0);
  }

  /**
   * 換上路面高度（水平位置不變）
   * @param py 每個樣本的路面高度
   */
  withHeights(py: ArrayLike<number>): TrackPath {
    return new TrackPath(this.px, this.pz, { road: this.road, curb: this.curb, wall: this.wall }, py, this.ends);
  }

  /** 存成 track.json 的內容（座標四捨五入到公釐） */
  toJSON(): TrackFileData {
    const r = (v: number) => Math.round(v * 1000) / 1000;
    return {
      format: 'hero-track',
      version: 1,
      road: this.road,
      curb: this.curb,
      wall: this.wall,
      px: Array.from(this.px, r),
      pz: Array.from(this.pz, r),
      ...(this.hasHeights ? { py: Array.from(this.py, r) } : {}),
      ...(this.closed ? {} : { closed: false, start: r(this.start), finish: r(this.finish) }),
    };
  }

  /**
   * 右手邊的向量（行進方向往右轉 90°）
   * @param i 樣本編號
   */
  rightOf(i: number): [number, number] {
    return [-this.tz[i], this.tx[i]];
  }

  /**
   * 找某個位置在賽道上的哪裡：最近的中心線位置、沿線距離、離中心線多遠。
   * @param x 世界座標 x
   * @param z 世界座標 z
   * @param hint 上一次的 index（只在附近找，速度快，也不會跳到旁邊另一段賽道）；省略時整條找
   * @param out 寫入結果的物件（省略時建立新的）
   */
  project(x: number, z: number, hint = -1, out: Partial<TrackPoint> = {}): TrackPoint {
    const n = this.count;
    const closed = this.closed;
    let best = -1;
    let bestD = Infinity;
    const scan = (from: number, to: number) => {
      // 單程的賽道不繞回頭
      const lo = closed ? from : Math.max(0, from);
      const hi = closed ? to : Math.min(n - 1, to);
      for (let k = lo; k <= hi; k++) {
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
    if (best < 0 || bestD > (this.wall * 2) ** 2) scan(0, n - 1);
    // 在 best 前後兩段線段上投影，取更準的位置
    let s = this.dist[best];
    let cx = this.px[best];
    let cz = this.pz[best];
    let cy = this.py[best];
    let grade = 0;
    let dmin = bestD;
    for (const j of [best, (best - 1 + n) % n]) {
      // 單程：頭尾之間沒有線段
      if (!closed && j === n - 1) continue;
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
        cy = this.py[j] + (this.py[k] - this.py[j]) * t;
        grade = (this.py[k] - this.py[j]) / Math.sqrt(segLen2);
        s = this.dist[j] + Math.sqrt(segLen2) * t;
        if (closed && !(k === 0 && j === n - 1)) s %= this.length; // 最後一段：接回 0 之前
      }
    }
    const [rx, rz] = this.rightOf(best);
    const o = out as TrackPoint;
    o.s = closed ? s % this.length : s;
    o.lateral = (x - cx) * rx + (z - cz) * rz;
    o.index = best;
    o.x = cx;
    o.z = cz;
    o.tx = this.tx[best];
    o.tz = this.tz[best];
    o.rx = rx;
    o.rz = rz;
    o.y = cy;
    o.grade = grade;
    return o;
  }

  /**
   * 沿線距離 s 的中心線樣本編號
   * @param s 沿線距離（可以是負的或超過一圈；單程的賽道超出頭尾時是頭尾的樣本）
   */
  indexAt(s: number): number {
    const n = this.count;
    const wrapped = this.wrap(s);
    let i = Math.min(n - 1, Math.floor((wrapped / this.length) * n));
    while (i > 0 && this.dist[i] > wrapped) i--;
    while (i < n - 1 && this.dist[i + 1] <= wrapped) i++;
    return i;
  }

  /**
   * 沿線距離 s、離中心線 lateral 的位置與行進方向
   * @param s 沿線距離
   * @param lateral 離中心線的距離（右正左負）
   */
  pointAt(s: number, lateral = 0): { x: number; z: number; tx: number; tz: number; y: number } {
    const i = this.indexAt(s);
    const [rx, rz] = this.rightOf(i);
    return {
      x: this.px[i] + rx * lateral,
      z: this.pz[i] + rz * lateral,
      tx: this.tx[i],
      tz: this.tz[i],
      y: this.heightAt(s),
    };
  }

  /**
   * 沿線距離 s 的路面高度（兩個樣本之間內插；沒有高度時 0）
   * @param s 沿線距離（可以是負的或超過一圈）
   */
  heightAt(s: number): number {
    const i = this.indexAt(s);
    const j = this.closed ? (i + 1) % this.count : Math.min(i + 1, this.count - 1);
    const wrapped = this.wrap(s);
    const seg = (j === 0 ? this.length : this.dist[j]) - this.dist[i];
    const t = seg > 0 ? Math.min(1, Math.max(0, (wrapped - this.dist[i]) / seg)) : 0;
    return this.py[i] + (this.py[j] - this.py[i]) * t;
  }

  /**
   * 沿線距離換到 0 ~ length：封閉的繞回來，單程的停在頭尾
   * @param s 沿線距離
   */
  wrap(s: number): number {
    if (!this.closed) return Math.min(this.length, Math.max(0, s));
    return ((s % this.length) + this.length) % this.length;
  }

  /** 最陡的坡度（高度差 ÷ 水平距離，絕對值） */
  maxGrade(): number {
    let max = 0;
    for (let i = 0; i < this.segments; i++) {
      const j = (i + 1) % this.count;
      const seg = (j === 0 ? this.length : this.dist[j]) - this.dist[i];
      if (seg > 0) max = Math.max(max, Math.abs(this.py[j] - this.py[i]) / seg);
    }
    return max;
  }

  /**
   * 從 s 往前 ahead 公尺，行進方向轉了多少（弧度，0 ~ π）：AI 用來判斷前面的彎有多急
   * @param s 沿線距離
   * @param ahead 往前看幾公尺
   */
  turnAhead(s: number, ahead: number): number {
    const a = this.indexAt(s);
    const b = this.indexAt(s + ahead);
    const dot = this.tx[a] * this.tx[b] + this.tz[a] * this.tz[b];
    return Math.acos(Math.min(1, Math.max(-1, dot)));
  }

  /**
   * 每個樣本的轉彎半徑（用前後幾個樣本算，平滑一點；直線是 Infinity）
   * @param window 前後各用幾個樣本（預設 4）
   */
  radii(window = 4): Float32Array {
    const n = this.count;
    const step = this.length / n;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = this.closed ? (i - window + n) % n : Math.max(0, i - window);
      const b = this.closed ? (i + window) % n : Math.min(n - 1, i + window);
      const dot = this.tx[a] * this.tx[b] + this.tz[a] * this.tz[b];
      const angle = Math.acos(Math.min(1, Math.max(-1, dot)));
      const span = this.closed ? 2 * window : b - a;
      out[i] = angle < 1e-4 || span === 0 ? Infinity : (step * span) / angle;
    }
    return out;
  }

  /** 最小的轉彎半徑（要大於 wall，護欄內側才不會交叉） */
  minRadius(): number {
    let min = Infinity;
    for (const r of this.radii()) min = Math.min(min, r);
    return min;
  }
}

/**
 * 下載 track.json（烘焙時寫的賽道中心線）
 * @param url 網址，例如 'procgen/classic/track.json'
 */
export async function loadTrack(url: string): Promise<TrackPath> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`下載賽道 ${url} 失敗（${r.status}）`);
  return TrackPath.fromJSON(await r.json());
}

// ───────── 生成器 ─────────

/** 賽道的配置 */
export interface TrackLayout {
  /** 控制點 [x, z] */
  control: [number, number][];
  /** 中心線 */
  path: TrackPath;
  /** 每個樣本的轉彎半徑 */
  radii: Float32Array;
  /** 發車格（位置、高度、朝向的角度） */
  grid: { x: number; y: number; z: number; yaw: number }[];
  /** 樹的位置（y 是讓路後的地面高度）與大小 */
  trees: { x: number; y: number; z: number; size: number; kind: number }[];
  /** 範圍 [minX, minZ, maxX, maxZ]（含護欄） */
  box: [number, number, number, number];
  /** 配合地形（有 terrain 參數、而且給了地面高度時；沒有時 null） */
  terrain: TrackTerrain | null;
}

/** 賽道配合地形的結果 */
export interface TrackTerrain {
  /** 地形檔案 */
  src: string;
  /** 地形實體的位置 [x, y, z]（y 讓賽道附近的地面平均起來在 0） */
  offset: [number, number, number];
  /** 完全整平的範圍（離中心線，公尺） */
  flat: number;
  /** 漸變回原本地面的寬度（公尺） */
  falloff: number;
  /** 地形的寬、深 */
  size: [number, number];
  /** 有幾個中心線樣本在地形外面 */
  outside: number;
  /**
   * 讓路後的地面高度
   * @param x 生成器座標的 x
   * @param z 生成器座標的 z
   */
  groundAt(x: number, z: number): number;
}

const TRACK_PARAMS: ParamSpec[] = [
  {
    key: 'mode',
    label: '控制點',
    kind: 'choice',
    default: 'random',
    options: [
      ['random', '亂數產生'],
      ['manual', '手動（在 2D 預覽上拖曳）'],
    ],
    group: '形狀',
  },
  {
    key: 'closed',
    noRandom: true,
    label: '封閉（繞圈）',
    kind: 'bool',
    default: true,
    group: '形狀',
    hint: '關掉是單程的賽道：起點到終點，兩端用護欄封住（大小是起點到終點直線距離的一半）',
  },
  { key: 'points', label: '手動控制點', kind: 'points', default: [], group: '形狀', when: { mode: 'manual' } },
  {
    key: 'count',
    label: '控制點數',
    kind: 'int',
    default: 12,
    min: 5,
    max: 30,
    group: '形狀',
    when: { mode: 'random' },
  },
  {
    key: 'radius',
    label: '大小（半徑）',
    kind: 'number',
    default: 100,
    min: 30,
    max: 500,
    step: 1,
    group: '形狀',
    when: { mode: 'random' },
  },
  {
    key: 'aspect',
    label: '長寬比',
    kind: 'number',
    default: 1.4,
    min: 0.4,
    max: 2.5,
    step: 0.05,
    group: '形狀',
    when: { mode: 'random' },
  },
  {
    key: 'irregularity',
    label: '不規則',
    kind: 'number',
    default: 0.5,
    min: 0,
    max: 1,
    step: 0.01,
    group: '形狀',
    hint: '0 接近橢圓，1 很多凹進去的彎',
    when: { mode: 'random' },
  },
  {
    key: 'twist',
    label: '歪斜',
    kind: 'number',
    default: 0.35,
    min: 0,
    max: 1,
    step: 0.01,
    group: '形狀',
    when: { mode: 'random' },
  },
  {
    key: 'minTurnRadius',
    label: '最小轉彎半徑',
    kind: 'number',
    default: 18,
    min: 8,
    max: 120,
    step: 0.5,
    group: '形狀',
    hint: '亂數產生時會把太急的彎修平；要大於護欄距離',
  },
  { key: 'road', label: '路面半寬', kind: 'number', default: 7, min: 2, max: 20, step: 0.1, group: '寬度' },
  { key: 'curb', label: '路肩寬', kind: 'number', default: 1.2, min: 0, max: 4, step: 0.1, group: '寬度' },
  {
    key: 'wall',
    label: '護欄距離',
    kind: 'number',
    default: 10.5,
    min: 3,
    max: 40,
    step: 0.1,
    group: '寬度',
    hint: '護欄內側離中心線多遠',
  },
  { key: 'wallHeight', label: '護欄高', kind: 'number', default: 1.1, min: 0.2, max: 4, step: 0.05, group: '寬度' },
  {
    key: 'step',
    label: '取樣間距',
    kind: 'number',
    default: 1.5,
    min: 0.5,
    max: 6,
    step: 0.1,
    group: '寬度',
    hint: '越小彎道越圓，頂點越多',
  },
  { key: 'trees', label: '樹的數量', kind: 'int', default: 140, min: 0, max: 3000, group: '周圍' },
  { key: 'treeClearance', label: '樹離護欄', kind: 'number', default: 6, min: 0, max: 60, step: 0.5, group: '周圍' },
  {
    key: 'treeMargin',
    label: '樹的範圍（往外）',
    kind: 'number',
    default: 60,
    min: 0,
    max: 400,
    step: 1,
    group: '周圍',
  },
  { key: 'ground', label: '地面', kind: 'bool', default: true, group: '周圍' },
  { key: 'gantry', label: '起跑門架', kind: 'bool', default: true, group: '周圍' },
  { key: 'gridSlots', label: '發車格', kind: 'int', default: 8, min: 0, max: 40, group: '周圍' },
  {
    key: 'colliders',
    label: '護欄碰撞體',
    kind: 'bool',
    default: true,
    group: '周圍',
    hint: '護欄加上 Collider（trimesh），需要物理外掛',
  },
  {
    key: 'terrain',
    label: '地形',
    kind: 'terrain',
    default: '',
    group: '地形',
    hint: '用地形編輯器做的地形（.terrain.json）：烘焙時另外寫一份讓路後的地形，原本的不會改；不用地形時是平的地面',
  },
  {
    key: 'elevation',
    label: '賽道高度',
    kind: 'choice',
    default: 'flat',
    options: [
      ['flat', '平的（地形讓路）'],
      ['follow', '跟著地形起伏'],
    ],
    group: '地形',
    hint: '平的：賽道在 y = 0，地形沿著賽道整平；跟著地形起伏：路面跟著地面上下坡（遊戲要用 track 的 y、坡度）',
  },
  {
    key: 'terrainX',
    noRandom: true,
    label: '地形中心 x',
    kind: 'number',
    default: 0,
    min: -5000,
    max: 5000,
    step: 1,
    group: '地形',
    hint: '地形的中心放在賽道座標的哪裡',
  },
  {
    key: 'terrainZ',
    noRandom: true,
    label: '地形中心 z',
    kind: 'number',
    default: 0,
    min: -5000,
    max: 5000,
    step: 1,
    group: '地形',
  },
  {
    key: 'falloff',
    noRandom: true,
    label: '漸變寬度',
    kind: 'number',
    default: 30,
    min: 2,
    max: 300,
    step: 1,
    group: '地形',
    hint: '護欄外面多寬的範圍慢慢接回原本的地面（越寬坡越緩）',
  },
  {
    key: 'smoothing',
    noRandom: true,
    label: '起伏的平滑',
    kind: 'number',
    default: 60,
    min: 0,
    max: 400,
    step: 1,
    group: '地形',
    hint: '沿著賽道多長（公尺）的範圍平均地面的高度：越大起伏越緩',
    when: { elevation: 'follow' },
  },
  {
    key: 'maxGrade',
    noRandom: true,
    label: '最大坡度（%）',
    kind: 'number',
    default: 8,
    min: 1,
    max: 30,
    step: 0.5,
    group: '地形',
    hint: '超過的地方削掉山頂、填平山谷（每 100 公尺最多升降幾公尺）',
    when: { elevation: 'follow' },
  },
];

const TRACK_STYLE: ParamSpec[] = [
  { key: 'roadColor', label: '路面', kind: 'color', default: '#8d9096', group: '外觀' },
  {
    key: 'roadTexture',
    label: '路面貼圖',
    kind: 'text',
    default: '',
    group: '外觀',
    hint: 'public 裡的圖片（u 是路寬、v 每 6 公尺一次）',
  },
  { key: 'grassColor', label: '路邊草地', kind: 'color', default: '#8db06a', group: '外觀' },
  { key: 'grassTexture', label: '草地貼圖', kind: 'text', default: '', group: '外觀' },
  { key: 'groundColor', label: '地面', kind: 'color', default: '#7c9f5c', group: '外觀' },
  { key: 'curbColor', label: '路肩', kind: 'color', default: '#d33a2c', group: '外觀' },
  { key: 'wallColor', label: '護欄', kind: 'color', default: '#2f6fd6', group: '外觀' },
  { key: 'wallColor2', label: '護欄（第二色）', kind: 'color', default: '#e9eef5', group: '外觀' },
  { key: 'gantryColor', label: '門架', kind: 'color', default: '#9acd32', group: '外觀' },
  {
    key: 'treePrefab',
    label: '樹（預製物件）',
    kind: 'prefab',
    default: '',
    group: '外觀',
    hint: '省略時用內建的低多邊形樹（合成一個網格）',
  },
  materialSpec('roadMaterial', '路面', '貼圖的 u 是路寬、v 每 6 公尺一次'),
  materialSpec('grassMaterial', '路邊草地', '貼圖的 u 是草地的寬、v 每 6 公尺一次'),
  materialSpec('groundMaterial', '地面'),
  materialSpec(
    'curbMaterial',
    '路肩',
    '貼圖的 u 是路肩的寬、v 每 6 公尺一次；紅白相間在頂點顏色裡，要保留就打開材質檔的「頂點顏色」',
  ),
  materialSpec('wallMaterial', '護欄', '貼圖座標的單位是公尺；兩色相間在頂點顏色裡，要保留就打開材質檔的「頂點顏色」'),
  materialSpec('gantryMaterial', '門架', '柱子與橫樑的每一面貼一次貼圖'),
];

type TrackParams = {
  mode: 'random' | 'manual';
  closed: boolean;
  points: [number, number][];
  count: number;
  radius: number;
  aspect: number;
  irregularity: number;
  twist: number;
  minTurnRadius: number;
  road: number;
  curb: number;
  wall: number;
  wallHeight: number;
  step: number;
  trees: number;
  treeClearance: number;
  treeMargin: number;
  ground: boolean;
  gantry: boolean;
  gridSlots: number;
  colliders: boolean;
  terrain: string;
  elevation: 'flat' | 'follow';
  terrainX: number;
  terrainZ: number;
  falloff: number;
  smoothing: number;
  maxGrade: number;
};

/** 護欄的厚度 */
const WALL_THICK = 0.8;
/** 護欄外面再多少公尺也完全整平 */
const FLAT_MARGIN = 1.5;

/**
 * 一串數字做平滑（三角形的權重，前後各 half 個）
 * @param v 每個樣本的值（直接改）
 * @param half 前後各幾個樣本
 * @param closed 封閉的一圈（頭尾接起來）；單程的頭尾只用有的樣本
 */
function smoothLoop(v: Float32Array, half: number, closed = true): void {
  const n = v.length;
  if (half < 1 || n < 3) return;
  const src = v.slice();
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let total = 0;
    for (let k = -half; k <= half; k++) {
      const j = i + k;
      if (!closed && (j < 0 || j >= n)) continue;
      const w = half + 1 - Math.abs(k);
      sum += src[((j % n) + n) % n] * w;
      total += w;
    }
    v[i] = sum / total;
  }
}

/**
 * 限制坡度：削掉山頂的版本與填平山谷的版本各算一次、取平均，挖和填的量差不多
 * @param v 每個樣本的高度（直接改）
 * @param seg 第 i 個樣本到下一個的水平距離
 * @param grade 最大坡度（高度差 ÷ 水平距離）
 * @param closed 封閉的一圈（頭尾也要接得起來）
 */
function limitGrade(v: Float32Array, seg: Float32Array, grade: number, closed = true): void {
  const n = v.length;
  const cut = v.slice();
  const fill = v.slice();
  // 封閉的走兩圈，頭尾接得起來；單程的往前、往後各走一次（不跨過頭尾）
  for (let round = 0; round < (closed ? 2 : 1); round++) {
    for (let k = 1; k <= (closed ? n : n - 1); k++) {
      const i = k % n;
      const p = k - 1;
      cut[i] = Math.min(cut[i], cut[p] + grade * seg[p]);
      fill[i] = Math.max(fill[i], fill[p] - grade * seg[p]);
    }
    for (let k = closed ? n - 1 : n - 2; k >= 0; k--) {
      const i = k;
      const q = (k + 1) % n;
      cut[i] = Math.min(cut[i], cut[q] + grade * seg[i]);
      fill[i] = Math.max(fill[i], fill[q] - grade * seg[i]);
    }
  }
  for (let i = 0; i < n; i++) v[i] = (cut[i] + fill[i]) / 2;
}

/** 配合地形：地形放在哪裡、路面的高度、讓路後的地面 */
function fitTerrain(
  path: TrackPath,
  p: TrackParams,
  ground: ProcgenGround,
): { path: TrackPath; terrain: TrackTerrain } {
  const n = path.count;
  const [sizeX, sizeZ] = ground.size;
  const raw = new Float32Array(n);
  let outside = 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const lx = path.px[i] - p.terrainX;
    const lz = path.pz[i] - p.terrainZ;
    if (Math.abs(lx) > sizeX / 2 || Math.abs(lz) > sizeZ / 2) outside++;
    raw[i] = ground.height(lx, lz);
    sum += raw[i];
  }
  // 地形往下（或往上）移，讓賽道經過的地面平均起來在 y = 0
  const oy = Math.round((-sum / n) * 1000) / 1000;
  let heights = new Float32Array(n);
  if (p.elevation === 'follow') {
    heights = raw.map((v) => v + oy);
    const step = path.length / n;
    smoothLoop(heights, Math.round(p.smoothing / 2 / step), path.closed);
    const seg = new Float32Array(n);
    for (let i = 0; i < n; i++) seg[i] = (i + 1 < n ? path.dist[i + 1] : path.length) - path.dist[i];
    limitGrade(heights, seg, p.maxGrade / 100, path.closed);
    heights = heights.map((v) => Math.round(v * 1000) / 1000);
  }
  const fitted = path.withHeights(heights);
  const flat = p.wall + WALL_THICK + FLAT_MARGIN;
  const falloff = p.falloff;
  const offset: [number, number, number] = [p.terrainX, oy, p.terrainZ];
  const at: Partial<TrackPoint> = {};
  const groundAt = (x: number, z: number): number => {
    const orig = ground.height(x - offset[0], z - offset[2]) + oy;
    const q = fitted.project(x, z, -1, at);
    const w = groundWeight(Math.abs(q.lateral), flat, falloff);
    return orig + (q.y - orig) * w;
  };
  return {
    path: fitted,
    terrain: { src: ground.src ?? p.terrain, offset, flat, falloff, size: [sizeX, sizeZ], outside, groundAt },
  };
}

/** 兩段賽道太靠近的地方（護欄重疊）：回傳位置 */
function closeSections(path: TrackPath, wall: number): [number, number][] {
  const out: [number, number][] = [];
  const n = path.count;
  const minGap = (wall * 2 + 1) ** 2;
  const skip = Math.max(wall * 5, 30);
  const every = Math.max(1, Math.round(n / 400));
  for (let i = 0; i < n; i += every)
    for (let j = i + every; j < n; j += every) {
      const along = Math.abs(path.dist[j] - path.dist[i]);
      if ((path.closed ? Math.min(along, path.length - along) : along) < skip) continue;
      if ((path.px[i] - path.px[j]) ** 2 + (path.pz[i] - path.pz[j]) ** 2 < minGap) {
        out.push([(path.px[i] + path.px[j]) / 2, (path.pz[i] + path.pz[j]) / 2]);
        i += Math.round(skip / (path.length / n));
        break;
      }
    }
  return out;
}

/**
 * 亂數控制點，再把太急的彎修平。
 * 封閉的：繞一圈，角度與半徑加亂數；單程的：從左往右蜿蜒前進（頭尾兩段是直的，放發車格、終點）
 */
function randomControl(
  rng: Random,
  p: TrackParams,
  widths: TrackWidths,
): { control: [number, number][]; path: TrackPath; score: number } {
  const n = p.count;
  const closed = p.closed;
  const pts: [number, number][] = [];
  if (closed)
    for (let i = 0; i < n; i++) {
      const ang = ((i + (rng.next() - 0.5) * p.twist * 0.9) / n) * Math.PI * 2;
      const r = p.radius * (1 - p.irregularity * 0.7 * rng.next() ** 1.5);
      pts.push([Math.cos(ang) * r * p.aspect, Math.sin(ang) * r]);
    }
  else {
    const span = p.radius * 2 * p.aspect;
    const gap = span / (n - 1);
    let z = 0;
    for (let i = 0; i < n; i++) {
      // 第 0、1 個與最後兩個在同一條直線上（起點、終點是直路）
      if (i >= 2 && i < n - 1) z = z * 0.45 + (rng.next() * 2 - 1) * p.radius * p.irregularity;
      const jitter = i > 1 && i < n - 2 ? (rng.next() - 0.5) * p.twist * gap * 0.8 : 0;
      pts.push([(i / (n - 1) - 0.5) * span + jitter, z]);
    }
  }
  const ends = closed ? undefined : {};
  const limit = Math.max(p.minTurnRadius, p.wall + 1);
  let path = TrackPath.fromPoints(pts, p.step, widths, ends);
  for (let iter = 0; iter < 60; iter++) {
    const radii = path.radii();
    // 找出太急的控制點：最近的樣本半徑太小（單程的頭尾不動）
    let changed = false;
    const next = pts.map(([x, z], i) => {
      if (!closed && (i === 0 || i === n - 1)) return [x, z] as [number, number];
      const prev = pts[(i - 1 + n) % n];
      const after = pts[(i + 1) % n];
      const near = path.project(x, z).index;
      let tight = false;
      const reach = Math.round(path.count / n / 2) + 2;
      for (let k = -reach; k <= reach; k++) {
        const j = near + k;
        if (!closed && (j < 0 || j >= path.count)) continue;
        if (radii[(j + path.count) % path.count] < limit * 1.05) tight = true;
      }
      if (!tight) return [x, z] as [number, number];
      changed = true;
      return [x * 0.6 + ((prev[0] + after[0]) / 2) * 0.4, z * 0.6 + ((prev[1] + after[1]) / 2) * 0.4] as [
        number,
        number,
      ];
    });
    if (!changed) break;
    pts.splice(0, n, ...next);
    path = TrackPath.fromPoints(pts, p.step, widths, ends);
  }
  const close = closeSections(path, p.wall).length;
  const score = (path.minRadius() < limit ? 10 : 0) + close * 5;
  return { control: pts, path, score };
}

/** 最直的地方（往前後看一段，轉角最小）：起跑線放這裡 */
function straightestIndex(path: TrackPath): number {
  const n = path.count;
  const step = path.length / n;
  const back = Math.round(40 / step);
  const ahead = Math.round(60 / step);
  let best = 0;
  let bestTurn = Infinity;
  for (let i = 0; i < n; i += 2) {
    let turn = 0;
    for (let k = -back; k < ahead; k++) {
      const a = (i + k + n) % n;
      const b = (a + 1) % n;
      turn += Math.abs(path.tx[a] * path.tz[b] - path.tz[a] * path.tx[b]);
    }
    if (turn < bestTurn) {
      bestTurn = turn;
      best = i;
    }
  }
  return best;
}

function trackLayout(
  rng: Random,
  values: ParamValues,
  _pins: Readonly<Record<string, string>>,
  context: ProcgenContext = {},
): TrackLayout {
  const p = values as unknown as TrackParams;
  const widths = { road: p.road, curb: p.curb, wall: p.wall };
  let control: [number, number][];
  let path: TrackPath;
  const open = p.closed === false ? {} : undefined;
  if (p.mode === 'manual' && p.points.length >= 3) {
    control = p.points.map(([x, z]) => [x, z]);
    path = TrackPath.fromPoints(control, p.step, widths, open);
  } else {
    // 試幾次不同的形狀，挑問題最少的（第一個沒問題的就用）
    let best: ReturnType<typeof randomControl> | null = null;
    for (let attempt = 0; attempt < 16; attempt++) {
      const r = randomControl(forkRandom(rng, `shape${attempt}`), p, widths);
      if (!best || r.score < best.score) best = r;
      if (r.score === 0) break;
    }
    control = best!.control.map(([x, z]) => [Math.round(x * 100) / 100, Math.round(z * 100) / 100]);
    const full = TrackPath.fromPoints(control, p.step, widths, open);
    if (open) path = full;
    else {
      // 起跑線放在最直的地方：樣本轉一圈，讓它變成第 0 個
      const start = straightestIndex(full);
      const px = Array.from({ length: full.count }, (_, i) => full.px[(i + start) % full.count]);
      const pz = Array.from({ length: full.count }, (_, i) => full.pz[(i + start) % full.count]);
      path = new TrackPath(px, pz, widths);
    }
  }
  // 單程：起跑線後面留發車格的空間，終點線後面留減速的空間
  if (open) {
    const start = Math.min(path.length / 3, Math.max(30, 6 + p.gridSlots * 5 + 10));
    const finish = Math.max(start + 1, path.length - Math.min(path.length / 4, 70));
    path = new TrackPath(path.px, path.pz, widths, undefined, { start, finish });
  }
  // 地形：有 terrain 參數、而且呼叫的人給了地面高度
  let terrain: TrackTerrain | null = null;
  if (p.terrain && context.ground) ({ path, terrain } = fitTerrain(path, p, context.ground));
  const groundY = (x: number, z: number) => (terrain ? Math.round(terrain.groundAt(x, z) * 1000) / 1000 : 0);
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < path.count; i++) {
    minX = Math.min(minX, path.px[i]);
    maxX = Math.max(maxX, path.px[i]);
    minZ = Math.min(minZ, path.pz[i]);
    maxZ = Math.max(maxZ, path.pz[i]);
  }
  const pad = p.wall + 1;
  const box: [number, number, number, number] = [minX - pad, minZ - pad, maxX + pad, maxZ + pad];
  // 發車格：起跑線後面，左右交錯
  const grid: TrackLayout['grid'] = [];
  for (let k = 0; k < p.gridSlots; k++) {
    const at = path.pointAt(path.start - (6 + k * 5), (k % 2 === 0 ? -1 : 1) * p.road * 0.4);
    grid.push({ x: at.x, y: at.y, z: at.z, yaw: Math.atan2(-at.tx, -at.tz) });
  }
  // 樹：賽道範圍往外 treeMargin，離護欄夠遠
  const trees: TrackLayout['trees'] = [];
  const tr = forkRandom(rng, 'trees');
  const [x0, z0, x1, z1] = [box[0] - p.treeMargin, box[1] - p.treeMargin, box[2] + p.treeMargin, box[3] + p.treeMargin];
  for (let tries = 0; trees.length < p.trees && tries < p.trees * 20; tries++) {
    const x = tr.range(x0, x1);
    const z = tr.range(z0, z1);
    const size = 0.8 + tr.next() * 0.9;
    const kind = tr.int(0, 3);
    if (Math.abs(path.project(x, z).lateral) < p.wall + p.treeClearance) continue;
    const tx = Math.round(x * 100) / 100;
    const tz = Math.round(z * 100) / 100;
    trees.push({ x: tx, y: groundY(tx, tz), z: tz, size: Math.round(size * 1000) / 1000, kind });
  }
  return { control, path, radii: path.radii(), grid, trees, box, terrain };
}

function trackValidate(layout: TrackLayout, values: ParamValues): ProcgenIssue[] {
  const p = values as unknown as TrackParams;
  const out: ProcgenIssue[] = [];
  const { path, radii } = layout;
  // 最急的彎
  let minI = 0;
  for (let i = 0; i < radii.length; i++) if (radii[i] < radii[minI]) minI = i;
  const minR = radii[minI];
  const at: [number, number] = [path.px[minI], path.pz[minI]];
  if (minR < p.wall)
    out.push({
      level: 'error',
      message: `彎太急（半徑 ${minR.toFixed(1)} 公尺，比護欄距離 ${p.wall} 小）：護欄會交叉`,
      at,
    });
  else if (minR < p.minTurnRadius)
    out.push({ level: 'warn', message: `彎比最小轉彎半徑急（${minR.toFixed(1)} < ${p.minTurnRadius} 公尺）`, at });
  for (const c of closeSections(path, p.wall)) out.push({ level: 'error', message: '兩段賽道太靠近：護欄重疊', at: c });
  if (path.length < 200) out.push({ level: 'warn', message: `賽道很短（${path.length.toFixed(0)} 公尺）` });
  // 地形
  if (p.terrain && !layout.terrain) out.push({ level: 'warn', message: `還沒有載入地形 ${p.terrain}（現在當成平地）` });
  if (layout.terrain?.outside) {
    const pct = Math.round((layout.terrain.outside / path.count) * 100);
    out.push({
      level: 'warn',
      message: `賽道有 ${pct || '不到 1'}% 在地形外面（調整地形中心 x、z，或把地形做大）`,
    });
  }
  if (layout.terrain && p.elevation === 'follow') {
    const g = path.maxGrade() * 100;
    if (g > p.maxGrade + 0.5)
      out.push({ level: 'warn', message: `最陡的地方 ${g.toFixed(1)}%，比最大坡度 ${p.maxGrade}% 陡` });
  }
  // 發車區要夠直
  const turn = path.turnAhead(path.start - (6 + p.gridSlots * 5), 6 + p.gridSlots * 5 + 20);
  const st = path.pointAt(path.start);
  if (turn > 0.6) out.push({ level: 'warn', message: '起跑線前後不夠直（發車格在彎道上）', at: [st.x, st.z] });
  return out;
}

const WHITE: RGB = rgb('#f2f2f2');
const BLACK: RGB = rgb('#111111');
const TRUNK: RGB = rgb('#6b4a2e');
const LEAVES: RGB[] = ['#2f7d3a', '#3b8f45', '#2a6b33', '#4a9a4a'].map(rgb);

/** 沿著中心線掃出一條帶子：from、to 是離中心線的距離（左負右正），y 是比路面高多少；color(i) 第 i 段的顏色 */
function strip(
  m: MeshBuilder,
  path: TrackPath,
  from: number,
  to: number,
  y: number,
  color?: (i: number) => RGB,
  uvRepeat = 6,
): void {
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  const n = path.count;
  for (let i = 0; i < path.segments; i++) {
    const j = (i + 1) % n;
    const [ri, rzi] = path.rightOf(i);
    const [rj, rzj] = path.rightOf(j);
    const yi = path.py[i] + y;
    const yj = path.py[j] + y;
    const a: P3 = [path.px[i] + ri * lo, yi, path.pz[i] + rzi * lo];
    const b: P3 = [path.px[i] + ri * hi, yi, path.pz[i] + rzi * hi];
    const c: P3 = [path.px[j] + rj * lo, yj, path.pz[j] + rzj * lo];
    const d: P3 = [path.px[j] + rj * hi, yj, path.pz[j] + rzj * hi];
    const v0 = path.dist[i] / uvRepeat;
    const v1 = v0 + Math.hypot(path.px[j] - path.px[i], path.pz[j] - path.pz[i]) / uvRepeat;
    if (color) m.color = color(i);
    m.quad(a, b, d, c, [0, v0, 1, v0, 1, v1, 0, v1]);
  }
}

/** 護欄的一個直立面，在離中心線 lateral 的地方；towardCenter：法線朝向中心線 */
function wallFace(
  m: MeshBuilder,
  path: TrackPath,
  lateral: number,
  height: number,
  color: (i: number) => RGB,
  towardCenter: boolean,
): void {
  const n = path.count;
  for (let i = 0; i < path.segments; i++) {
    const j = (i + 1) % n;
    const [ri, rzi] = path.rightOf(i);
    const [rj, rzj] = path.rightOf(j);
    // 底部往下多 0.3 公尺：有地形時護欄插進地面，不會露出縫
    const base = path.hasHeights ? 0.3 : 0;
    const a: P3 = [path.px[i] + ri * lateral, path.py[i] - base, path.pz[i] + rzi * lateral];
    const b: P3 = [path.px[j] + rj * lateral, path.py[j] - base, path.pz[j] + rzj * lateral];
    const c: P3 = [a[0], path.py[i] + height, a[2]];
    const d: P3 = [b[0], path.py[j] + height, b[2]];
    m.color = color(i);
    if (towardCenter === lateral > 0) m.quad(a, c, d, b);
    else m.quad(a, b, d, c);
  }
}

/** 材質描述 */
function standard(o: Record<string, unknown>): Record<string, unknown> {
  return { standard: o };
}

function meshEntity(
  id: string,
  name: string,
  mesh: string,
  material: Record<string, unknown>,
  shadow: { cast?: boolean; receive?: boolean } = { receive: true },
  extra: Record<string, unknown> = {},
): SceneFileEntity {
  return {
    id,
    name,
    components: {
      Transform: {},
      MeshRenderer: {
        geometry: { mesh: `@${mesh}` },
        material,
        ...(shadow.cast ? { castShadow: true } : {}),
        ...(shadow.receive ? { receiveShadow: true } : {}),
      },
      ...extra,
    },
  };
}

function trackBuild(layout: TrackLayout, values: ParamValues, style: ParamValues) {
  // 地形不用看 context：配置（layout.terrain）已經算好了
  const p = values as unknown as TrackParams;
  const s = style as Record<string, string>;
  const { path } = layout;
  const meshes: Record<string, ReturnType<MeshBuilder['build']>> = {};
  const entities: SceneFileEntity[] = [];
  const tex = (map: string, repeat: number | [number, number]) => (map ? { map, repeat } : {});

  // 路邊草地（路肩外到護欄）
  const shoulder = new MeshBuilder({ uvs: true });
  strip(shoulder, path, -p.wall, -p.road - p.curb, 0.01);
  strip(shoulder, path, p.road + p.curb, p.wall, 0.01);
  meshes.shoulder = shoulder.build();
  entities.push(
    meshEntity(
      'shoulder',
      '路邊草地',
      'shoulder',
      styleMaterial(
        s.grassMaterial,
        standard({ color: s.grassColor, roughness: 1, ...tex(s.grassTexture, [0.25, 0.65]) }),
      ),
    ),
  );
  // 路面（u 是路寬、v 每 6 公尺一次）
  const road = new MeshBuilder({ uvs: true });
  strip(road, path, -p.road, p.road, 0.02);
  meshes.road = road.build();
  entities.push(
    meshEntity(
      'road',
      '路面',
      'road',
      styleMaterial(s.roadMaterial, standard({ color: s.roadColor, roughness: 0.9, ...tex(s.roadTexture, [2, 1]) })),
    ),
  );
  // 中間的白色虛線（每 8 公尺一段，長 4 公尺）
  const dash = new MeshBuilder();
  for (let i = 0; i < path.segments; i++) {
    if (path.dist[i] % 8 >= 4) continue;
    const j = (i + 1) % path.count;
    const [ri, rzi] = path.rightOf(i);
    const [rj, rzj] = path.rightOf(j);
    const w = 0.15;
    const yi = path.py[i] + 0.05;
    const yj = path.py[j] + 0.05;
    dash.quad(
      [path.px[i] - ri * w, yi, path.pz[i] - rzi * w],
      [path.px[i] + ri * w, yi, path.pz[i] + rzi * w],
      [path.px[j] + rj * w, yj, path.pz[j] + rzj * w],
      [path.px[j] - rj * w, yj, path.pz[j] - rzj * w],
    );
  }
  meshes.dash = dash.build();
  entities.push(meshEntity('dash', '虛線', 'dash', standard({ color: '#e8e8e8', roughness: 0.7 })));
  // 紅白路肩（每 3 公尺換色）
  if (p.curb > 0) {
    const curbColor = rgb(s.curbColor);
    const curb = new MeshBuilder({ colors: true, uvs: !!s.curbMaterial });
    const color = (i: number) => (Math.floor(path.dist[i] / 3) % 2 === 0 ? curbColor : WHITE);
    strip(curb, path, -p.road - p.curb, -p.road, 0.04, color);
    strip(curb, path, p.road, p.road + p.curb, 0.04, color);
    meshes.curb = curb.build();
    entities.push(
      meshEntity(
        'curb',
        '路肩',
        'curb',
        styleMaterial(s.curbMaterial, standard({ roughness: 0.65, vertexColors: true })),
      ),
    );
  }
  // 起跑線（單程的還有終點線）：黑白棋盤格兩排
  const checker = (m: MeshBuilder, s0: number) => {
    const c0 = path.pointAt(s0);
    const rx = -c0.tz;
    const rz = c0.tx;
    const cells = 14;
    const size = (p.road * 2) / cells;
    const at = (l: number, f: number): P3 => [
      c0.x + rx * l + c0.tx * f,
      path.heightAt(s0 + f) + 0.06,
      c0.z + rz * l + c0.tz * f,
    ];
    for (let row = 0; row < 2; row++)
      for (let c = 0; c < cells; c++) {
        const l0 = -p.road + c * size;
        const f0 = (row - 1) * size;
        m.color = (row + c) % 2 === 0 ? BLACK : WHITE;
        m.quad(at(l0, f0), at(l0 + size, f0), at(l0 + size, f0 + size), at(l0, f0 + size));
      }
  };
  {
    const start = new MeshBuilder({ colors: true });
    checker(start, path.start);
    meshes.start = start.build();
    entities.push(meshEntity('start', '起跑線', 'start', standard({ roughness: 0.7, vertexColors: true })));
  }
  if (!path.closed) {
    const finish = new MeshBuilder({ colors: true });
    checker(finish, path.finish);
    meshes.finish = finish.build();
    entities.push(meshEntity('finish', '終點線', 'finish', standard({ roughness: 0.7, vertexColors: true })));
  }
  // 護欄（內側面、頂面、外側面；每 4 公尺兩色相間）
  {
    const c1 = rgb(s.wallColor);
    const c2 = rgb(s.wallColor2);
    const color = (i: number) => (Math.floor(path.dist[i] / 4) % 2 === 0 ? c1 : c2);
    const walls = new MeshBuilder({ colors: true, uvs: s.wallMaterial ? 'world' : false });
    const thick = WALL_THICK;
    for (const side of [1, -1]) {
      const inner = p.wall * side;
      const outer = (p.wall + thick) * side;
      wallFace(walls, path, inner, p.wallHeight, color, true);
      strip(walls, path, inner, outer, p.wallHeight, color);
      wallFace(walls, path, outer, p.wallHeight, color, false);
    }
    // 單程：頭尾橫著擋一道護欄（從左邊護欄的外側到右邊護欄的外側）
    if (!path.closed)
      for (const [i, dir] of [
        [0, -1],
        [path.count - 1, 1],
      ] as const) {
        const [rx, rz] = path.rightOf(i);
        const tx = path.tx[i] * dir;
        const tz = path.tz[i] * dir;
        const y = path.py[i];
        const base = path.hasHeights ? 0.3 : 0;
        const w = p.wall + thick;
        const h = p.wallHeight;
        const c: P3 = [path.px[i], y, path.pz[i]];
        const pt = (l: number, f: number, up: number): P3 => [c[0] + rx * l + tx * f, up, c[2] + rz * l + tz * f];
        walls.color = rgb(s.wallColor);
        // 朝賽道的面、頂面、背面
        const faces: [P3, P3, P3, P3][] = [
          [pt(-w, 0, y - base), pt(w, 0, y - base), pt(w, 0, y + h), pt(-w, 0, y + h)],
          [pt(-w, 0, y + h), pt(w, 0, y + h), pt(w, thick, y + h), pt(-w, thick, y + h)],
          [pt(w, thick, y - base), pt(-w, thick, y - base), pt(-w, thick, y + h), pt(w, thick, y + h)],
        ];
        // 兩面都畫（頭尾的方向相反，不用分別算法線朝哪邊）
        for (const [a, b, c2, d] of faces) {
          walls.quad(a, b, c2, d);
          walls.quad(d, c2, b, a);
        }
      }
    meshes.walls = walls.build();
    entities.push(
      meshEntity(
        'walls',
        '護欄',
        'walls',
        styleMaterial(s.wallMaterial, standard({ roughness: 0.45, metalness: 0.05, vertexColors: true })),
        { cast: true, receive: true },
        p.colliders ? { Collider: { shape: 'trimesh' } } : {},
      ),
    );
  }
  // 樹
  if (layout.trees.length) {
    if (s.treePrefab) {
      entities.push({ id: 'trees', name: '樹', components: { Transform: {} } });
      layout.trees.forEach((t, i) =>
        entities.push({
          id: `tree-${i + 1}`,
          parent: 'trees',
          prefab: s.treePrefab,
          components: { Transform: { position: [t.x, t.y, t.z], scale: [t.size, t.size, t.size] } },
        }),
      );
    } else {
      const trees = new MeshBuilder({ colors: true });
      for (const t of layout.trees) {
        const k = t.size;
        trees.color = TRUNK;
        // 樹幹往地下多 0.5 公尺：斜坡上也不會浮起來
        trees.cone(t.x, t.y - 0.5, t.z, 0.3 * k, 2 * k + 0.5, 7, 0.22 * k);
        trees.color = LEAVES[t.kind % LEAVES.length];
        trees.cone(t.x, t.y + 1.4 * k, t.z, 2 * k, 3.5 * k);
        trees.cone(t.x, t.y + 3.5 * k, t.z, 1.4 * k, 2.6 * k);
      }
      meshes.trees = trees.build();
      entities.push(
        meshEntity('trees', '樹', 'trees', standard({ roughness: 0.95, vertexColors: true }), {
          cast: true,
          receive: true,
        }),
      );
    }
  }
  // 地面：圓形，蓋住整個賽道與樹（有地形時用地形，不放）
  if (p.ground && !layout.terrain) {
    const [x0, z0, x1, z1] = layout.box;
    const cx = (x0 + x1) / 2;
    const cz = (z0 + z1) / 2;
    const radius = Math.round(Math.hypot(x1 - x0, z1 - z0) / 2 + p.treeMargin + 200);
    // 選了材質檔：用貼圖座標是公尺的網格（圓形幾何的貼圖座標是整個圓 0~1）
    if (s.groundMaterial) {
      const ground = new MeshBuilder({ uvs: 'world' });
      ground.polygon(circlePoints(radius), 0);
      meshes.ground = ground.build();
    }
    entities.push({
      id: 'ground',
      name: '地面',
      components: {
        Transform: { position: [round2(cx), -0.02, round2(cz)] },
        MeshRenderer: {
          geometry: s.groundMaterial ? { mesh: '@ground' } : { circle: [radius, 64], rotation: [-Math.PI / 2, 0, 0] },
          material: styleMaterial(
            s.groundMaterial,
            standard({ color: s.groundColor, roughness: 1, ...tex(s.grassTexture, Math.round(radius / 4.67)) }),
          ),
          receiveShadow: true,
        },
      },
    });
  }
  // 起跑門架（單程的終點也有一個）
  const gantries: [string, string, number][] = [['gantry', '起跑門架', path.start]];
  if (!path.closed) gantries.push(['finish-gantry', '終點門架', path.finish]);
  for (const [gid, gname, gs] of p.gantry ? gantries : []) {
    const st = path.pointAt(gs);
    const span = p.wall + 1;
    const yaw = (Math.atan2(-st.tx, -st.tz) * 180) / Math.PI;
    const sub = gid === 'gantry' ? 'gantry' : 'finish-gantry';
    entities.push({
      id: gid,
      name: gname,
      components: {
        Transform: { position: [round2(st.x), round2(st.y), round2(st.z)], rotation: [0, round2(yaw), 0] },
      },
    });
    for (const side of [-1, 1])
      entities.push({
        id: side < 0 ? `${sub}-left` : `${sub}-right`,
        name: side < 0 ? '左柱' : '右柱',
        parent: gid,
        components: {
          Transform: { position: [span * side, 3, 0] },
          MeshRenderer: {
            geometry: { box: [0.5, 6, 0.5] },
            material: styleMaterial(s.gantryMaterial, standard({ color: '#30343a', roughness: 0.4, metalness: 0.7 })),
            castShadow: true,
            receiveShadow: true,
          },
        },
      });
    entities.push({
      id: `${sub}-beam`,
      name: '橫樑',
      parent: gid,
      components: {
        Transform: { position: [0, 6, 0] },
        MeshRenderer: {
          geometry: { box: [span * 2 + 0.5, 1.2, 0.6] },
          material: styleMaterial(
            s.gantryMaterial,
            standard({ color: s.gantryColor, emissive: s.gantryColor, emissiveIntensity: 0.2, roughness: 0.5 }),
          ),
          castShadow: true,
        },
      },
    });
  }
  // 發車格（空的實體：遊戲用名稱找位置）
  if (layout.grid.length) {
    entities.push({ id: 'grid', name: '發車格', components: { Transform: {} } });
    layout.grid.forEach((g, i) =>
      entities.push({
        id: `grid-${i + 1}`,
        name: `發車位置 ${i + 1}`,
        parent: 'grid',
        components: {
          Transform: {
            position: [round2(g.x), round2(g.y), round2(g.z)],
            rotation: [0, round2((g.yaw * 180) / Math.PI), 0],
          },
        },
      }),
    );
  }
  // 地形讓路：沿著中心線整平到路面的高度（護欄外面再漸變回原本的地面），清掉路上的植被
  const t = layout.terrain;
  const ground: GroundEdit | undefined = t
    ? {
        src: t.src,
        offset: t.offset,
        px: Array.from(path.px),
        pz: Array.from(path.pz),
        py: Array.from(path.py),
        closed: path.closed,
        flat: t.flat,
        falloff: t.falloff,
        clear: t.flat + 2,
      }
    : undefined;
  return { entities, meshes, data: { track: path.toJSON() }, ...(ground ? { ground } : {}) };
}

const round2 = (v: number) => Math.round(v * 100) / 100;

function trackDraw(ctx: CanvasRenderingContext2D, layout: TrackLayout, o: Draw2DOptions): void {
  const { path } = layout;
  const line = (lateral: number) => {
    ctx.beginPath();
    for (let i = 0; i <= path.segments; i++) {
      const k = i % path.count;
      const [rx, rz] = path.rightOf(k);
      const x = path.px[k] + rx * lateral;
      const z = path.pz[k] + rz * lateral;
      if (i === 0) ctx.moveTo(x, z);
      else ctx.lineTo(x, z);
    }
  };
  // 樹
  ctx.fillStyle = '#3d7a3d';
  for (const t of layout.trees) {
    ctx.beginPath();
    ctx.arc(t.x, t.z, 2 * t.size, 0, Math.PI * 2);
    ctx.fill();
  }
  // 護欄之間（草地）、路面
  line(0);
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#7fa55e';
  ctx.lineWidth = path.wall * 2;
  ctx.stroke();
  ctx.strokeStyle = '#5a5e66';
  ctx.lineWidth = path.road * 2;
  ctx.stroke();
  // 護欄
  ctx.strokeStyle = '#2f6fd6';
  ctx.lineWidth = Math.max(0.8, o.pixel * 1.5);
  line(path.wall);
  ctx.stroke();
  line(-path.wall);
  ctx.stroke();
  // 中心線：轉彎半徑的顏色（急的彎紅色）
  const n = path.count;
  ctx.lineWidth = Math.max(o.pixel * 2, 0.5);
  for (let i = 0; i < path.segments; i++) {
    const j = (i + 1) % n;
    const r = layout.radii[i];
    const t = Math.max(0, Math.min(1, (r - path.wall) / (path.wall * 5)));
    ctx.strokeStyle = `hsl(${Math.round(t * 120)}, 80%, 55%)`;
    ctx.beginPath();
    ctx.moveTo(path.px[i], path.pz[i]);
    ctx.lineTo(path.px[j], path.pz[j]);
    ctx.stroke();
  }
  // 起跑線（單程的還有終點線、兩端的護欄）、發車格
  ctx.lineWidth = Math.max(o.pixel * 3, 1);
  const across = (s0: number, half: number, color: string) => {
    const c = path.pointAt(s0);
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.moveTo(c.x + c.tz * half, c.z - c.tx * half);
    ctx.lineTo(c.x - c.tz * half, c.z + c.tx * half);
    ctx.stroke();
  };
  across(path.start, path.road, '#ffffff');
  if (!path.closed) {
    across(path.finish, path.road, '#ff5a5a');
    across(0, path.wall, '#2f6fd6');
    across(path.length, path.wall, '#2f6fd6');
  }
  ctx.fillStyle = '#ffd24a';
  for (const g of layout.grid) {
    ctx.beginPath();
    ctx.arc(g.x, g.z, Math.max(1, o.pixel * 3), 0, Math.PI * 2);
    ctx.fill();
  }
  // 行進方向的箭頭
  const a = path.pointAt(path.start + 12);
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  const len = Math.max(4, o.pixel * 14);
  ctx.moveTo(a.x + a.tx * len, a.z + a.tz * len);
  ctx.lineTo(a.x - a.tz * len * 0.5, a.z + a.tx * len * 0.5);
  ctx.lineTo(a.x + a.tz * len * 0.5, a.z - a.tx * len * 0.5);
  ctx.fill();
  // 控制點
  layout.control.forEach(([x, z], i) => {
    const id = `point:${i}`;
    ctx.fillStyle = o.selected === id ? '#ff7a3d' : o.hover === id ? '#ffd24a' : '#ffffff';
    ctx.strokeStyle = '#1b1f27';
    ctx.lineWidth = o.pixel * 1.5;
    ctx.beginPath();
    ctx.arc(x, z, o.pixel * 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  });
}

/** 賽道生成器 */
export const trackGenerator: GeneratorDef<TrackLayout> = {
  id: 'track',
  version: 1,
  label: '賽道',
  description: '賽道（封閉的一圈或單程）：路面、路肩、護欄、起跑線、門架、發車格、樹；控制點可以手動或亂數產生',
  params: TRACK_PARAMS,
  style: TRACK_STYLE,
  layout: trackLayout,
  validate: trackValidate,
  build: trackBuild,
  bounds: (l) => l.box,
  draw2d: trackDraw,
  stats(l) {
    const out: Record<string, string | number> = {
      長度: l.path.closed
        ? `${l.path.length.toFixed(0)} 公尺`
        : `${(l.path.finish - l.path.start).toFixed(0)} 公尺（單程，起跑線到終點線）`,
      最急的彎: `半徑 ${Math.min(...l.radii).toFixed(1)} 公尺`,
      控制點: l.control.length,
      樹: l.trees.length,
    };
    if (l.terrain) {
      out.地形高度 = `${l.terrain.offset[1] >= 0 ? '+' : ''}${l.terrain.offset[1].toFixed(1)} 公尺（讓賽道在 0 附近）`;
      if (l.path.hasHeights) {
        let lo = Infinity;
        let hi = -Infinity;
        for (const v of l.path.py) {
          lo = Math.min(lo, v);
          hi = Math.max(hi, v);
        }
        out.高低差 = `${(hi - lo).toFixed(1)} 公尺`;
        out.最陡 = `${(l.path.maxGrade() * 100).toFixed(1)}%`;
      }
    }
    return out;
  },
  pick(l, x, z) {
    // 控制點優先，其次是賽道上的位置
    for (let i = 0; i < l.control.length; i++) {
      const [px, pz] = l.control[i];
      if ((px - x) ** 2 + (pz - z) ** 2 < 16)
        return { id: `point:${i}`, text: `控制點 ${i + 1}（${px.toFixed(1)}, ${pz.toFixed(1)}）` };
    }
    const at = l.path.project(x, z);
    if (Math.abs(at.lateral) > l.path.wall + 2) return null;
    return {
      id: `s:${Math.round(at.s)}`,
      text: `沿線 ${at.s.toFixed(0)} 公尺，離中心線 ${at.lateral.toFixed(1)} 公尺，轉彎半徑 ${l.radii[at.index] === Infinity ? '直線' : `${l.radii[at.index].toFixed(1)} 公尺`}${l.path.hasHeights ? `，高度 ${at.y.toFixed(1)} 公尺，坡度 ${(at.grade * 100).toFixed(1)}%` : ''}`,
    };
  },
};
