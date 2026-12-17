/**
 * 賽道生成器（track）：一條封閉的中心曲線（Catmull-Rom）掃出路面、紅白路肩、草地、護欄、起跑線、門架、樹。
 * 控制點可以手動給（mode: 'manual'），也可以亂數產生（mode: 'random'：限制最小轉彎半徑、不能兩段太靠近）。
 *
 * 執行時的查詢用 TrackPath（車子離中心線多遠、沿線距離、前面的彎有多急）：
 *   const track = await loadTrack('procgen/classic/track.json');
 *   const at = track.project(car.x, car.z);   // at.s 沿線距離、at.lateral 離中心線多遠
 *
 * 座標：賽道在 XZ 平面（y = 0），單位公尺；right 是行進方向的右手邊。
 */
import { Path } from '../math/Path';
import type { Random } from '../math/Random';
import type { SceneFileEntity } from '../scene/SceneFile';
import { type Draw2DOptions, type GeneratorDef, type ProcgenIssue, forkRandom } from './generator';
import { MeshBuilder, type P3, type RGB, rgb } from './meshBuilder';
import type { ParamSpec, ParamValues } from './params';

/** 車子在賽道上的位置 */
export interface TrackPoint {
  /** 沿著中心線的距離（0 ~ length，起跑線是 0） */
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
 * 賽道的中心線（封閉）：查詢位置、沿線距離、轉彎。
 * @example
 * const track = TrackPath.fromPoints([[0, 0], [100, 0], [100, 80], [0, 80]]);
 * const at = track.project(50, 3); // at.lateral ≈ 3
 */
export class TrackPath {
  /** 中心線樣本的 x */
  readonly px: Float32Array;
  /** 中心線樣本的 z */
  readonly pz: Float32Array;
  /** 行進方向 x */
  readonly tx: Float32Array;
  /** 行進方向 z */
  readonly tz: Float32Array;
  /** 起跑線到這個樣本的距離 */
  readonly dist: Float32Array;
  /** 樣本數 */
  readonly count: number;
  /** 一圈的長度（公尺） */
  readonly length: number;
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
   */
  constructor(px: ArrayLike<number>, pz: ArrayLike<number>, widths: TrackWidths = {}) {
    const n = Math.min(px.length, pz.length);
    if (n < 4) throw new Error('賽道至少要 4 個樣本');
    this.count = n;
    this.road = widths.road ?? 7;
    this.curb = widths.curb ?? 1.2;
    this.wall = widths.wall ?? 10.5;
    this.px = Float32Array.from({ length: n }, (_, i) => px[i]);
    this.pz = Float32Array.from({ length: n }, (_, i) => pz[i]);
    this.tx = new Float32Array(n);
    this.tz = new Float32Array(n);
    this.dist = new Float32Array(n);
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

  /**
   * 控制點 → 封閉的 Catmull-Rom 曲線，每 step 公尺取一個樣本（第一個控制點是起跑線）
   * @param points 控制點 [x, z]（依行進方向排列）
   * @param step 取樣間距（公尺，預設 1.5）
   * @param widths 路面、路肩、護欄的寬度
   */
  static fromPoints(points: readonly (readonly [number, number])[], step = 1.5, widths: TrackWidths = {}): TrackPath {
    if (points.length < 3) throw new Error('賽道至少要 3 個控制點');
    const curve = new Path(
      points.map(([x, z]) => [x, 0, z] as const),
      { closed: true },
    );
    const n = Math.max(16, Math.round(curve.length / step));
    const pts = curve.sample(n + 1).slice(0, n); // 封閉曲線：最後一點等於第一點，去掉
    return new TrackPath(
      pts.map((p) => p.x),
      pts.map((p) => p.z),
      widths,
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
    return new TrackPath(d.px, d.pz, { road: d.road, curb: d.curb, wall: d.wall });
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
    if (best < 0 || bestD > (this.wall * 2) ** 2) scan(0, n - 1);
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

  /**
   * 沿線距離 s 的中心線樣本編號
   * @param s 沿線距離（可以是負的或超過一圈）
   */
  indexAt(s: number): number {
    const n = this.count;
    const wrapped = ((s % this.length) + this.length) % this.length;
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
  pointAt(s: number, lateral = 0): { x: number; z: number; tx: number; tz: number } {
    const i = this.indexAt(s);
    const [rx, rz] = this.rightOf(i);
    return { x: this.px[i] + rx * lateral, z: this.pz[i] + rz * lateral, tx: this.tx[i], tz: this.tz[i] };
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
      const a = (i - window + n) % n;
      const b = (i + window) % n;
      const dot = this.tx[a] * this.tx[b] + this.tz[a] * this.tz[b];
      const angle = Math.acos(Math.min(1, Math.max(-1, dot)));
      out[i] = angle < 1e-4 ? Infinity : (step * 2 * window) / angle;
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
  /** 發車格（位置、朝向的角度） */
  grid: { x: number; z: number; yaw: number }[];
  /** 樹的位置與大小 */
  trees: { x: number; z: number; size: number; kind: number }[];
  /** 範圍 [minX, minZ, maxX, maxZ]（含護欄） */
  box: [number, number, number, number];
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
];

type TrackParams = {
  mode: 'random' | 'manual';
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
};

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
      if (Math.min(along, path.length - along) < skip) continue;
      if ((path.px[i] - path.px[j]) ** 2 + (path.pz[i] - path.pz[j]) ** 2 < minGap) {
        out.push([(path.px[i] + path.px[j]) / 2, (path.pz[i] + path.pz[j]) / 2]);
        i += Math.round(skip / (path.length / n));
        break;
      }
    }
  return out;
}

/** 亂數控制點：繞一圈，角度與半徑加亂數，再把太急的彎修平 */
function randomControl(
  rng: Random,
  p: TrackParams,
  widths: TrackWidths,
): { control: [number, number][]; path: TrackPath; score: number } {
  const n = p.count;
  const pts: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const ang = ((i + (rng.next() - 0.5) * p.twist * 0.9) / n) * Math.PI * 2;
    const r = p.radius * (1 - p.irregularity * 0.7 * rng.next() ** 1.5);
    pts.push([Math.cos(ang) * r * p.aspect, Math.sin(ang) * r]);
  }
  const limit = Math.max(p.minTurnRadius, p.wall + 1);
  let path = TrackPath.fromPoints(pts, p.step, widths);
  for (let iter = 0; iter < 60; iter++) {
    const radii = path.radii();
    // 找出太急的控制點：最近的樣本半徑太小
    let changed = false;
    const next = pts.map(([x, z], i) => {
      const prev = pts[(i - 1 + n) % n];
      const after = pts[(i + 1) % n];
      const near = path.project(x, z).index;
      let tight = false;
      const reach = Math.round(path.count / n / 2) + 2;
      for (let k = -reach; k <= reach; k++)
        if (radii[(near + k + path.count) % path.count] < limit * 1.05) tight = true;
      if (!tight) return [x, z] as [number, number];
      changed = true;
      return [x * 0.6 + ((prev[0] + after[0]) / 2) * 0.4, z * 0.6 + ((prev[1] + after[1]) / 2) * 0.4] as [
        number,
        number,
      ];
    });
    if (!changed) break;
    pts.splice(0, n, ...next);
    path = TrackPath.fromPoints(pts, p.step, widths);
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

function trackLayout(rng: Random, values: ParamValues): TrackLayout {
  const p = values as unknown as TrackParams;
  const widths = { road: p.road, curb: p.curb, wall: p.wall };
  let control: [number, number][];
  let path: TrackPath;
  if (p.mode === 'manual' && p.points.length >= 3) {
    control = p.points.map(([x, z]) => [x, z]);
    path = TrackPath.fromPoints(control, p.step, widths);
  } else {
    // 試幾次不同的形狀，挑問題最少的（第一個沒問題的就用）
    let best: ReturnType<typeof randomControl> | null = null;
    for (let attempt = 0; attempt < 16; attempt++) {
      const r = randomControl(forkRandom(rng, `shape${attempt}`), p, widths);
      if (!best || r.score < best.score) best = r;
      if (r.score === 0) break;
    }
    control = best!.control.map(([x, z]) => [Math.round(x * 100) / 100, Math.round(z * 100) / 100]);
    const full = TrackPath.fromPoints(control, p.step, widths);
    // 起跑線放在最直的地方：樣本轉一圈，讓它變成第 0 個
    const start = straightestIndex(full);
    const px = Array.from({ length: full.count }, (_, i) => full.px[(i + start) % full.count]);
    const pz = Array.from({ length: full.count }, (_, i) => full.pz[(i + start) % full.count]);
    path = new TrackPath(px, pz, widths);
  }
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
    const at = path.pointAt(-(6 + k * 5), (k % 2 === 0 ? -1 : 1) * p.road * 0.4);
    grid.push({ x: at.x, z: at.z, yaw: Math.atan2(-at.tx, -at.tz) });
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
    trees.push({
      x: Math.round(x * 100) / 100,
      z: Math.round(z * 100) / 100,
      size: Math.round(size * 1000) / 1000,
      kind,
    });
  }
  return { control, path, radii: path.radii(), grid, trees, box };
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
  // 發車區要夠直
  const turn = path.turnAhead(-(6 + p.gridSlots * 5), 6 + p.gridSlots * 5 + 20);
  if (turn > 0.6)
    out.push({ level: 'warn', message: '起跑線前後不夠直（發車格在彎道上）', at: [path.px[0], path.pz[0]] });
  return out;
}

const WHITE: RGB = rgb('#f2f2f2');
const BLACK: RGB = rgb('#111111');
const TRUNK: RGB = rgb('#6b4a2e');
const LEAVES: RGB[] = ['#2f7d3a', '#3b8f45', '#2a6b33', '#4a9a4a'].map(rgb);

/** 沿著中心線掃出一條帶子：from、to 是離中心線的距離（左負右正），y 是高度；color(i) 第 i 段的顏色 */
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
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const [ri, rzi] = path.rightOf(i);
    const [rj, rzj] = path.rightOf(j);
    const a: P3 = [path.px[i] + ri * lo, y, path.pz[i] + rzi * lo];
    const b: P3 = [path.px[i] + ri * hi, y, path.pz[i] + rzi * hi];
    const c: P3 = [path.px[j] + rj * lo, y, path.pz[j] + rzj * lo];
    const d: P3 = [path.px[j] + rj * hi, y, path.pz[j] + rzj * hi];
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
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const [ri, rzi] = path.rightOf(i);
    const [rj, rzj] = path.rightOf(j);
    const a: P3 = [path.px[i] + ri * lateral, 0, path.pz[i] + rzi * lateral];
    const b: P3 = [path.px[j] + rj * lateral, 0, path.pz[j] + rzj * lateral];
    const c: P3 = [a[0], height, a[2]];
    const d: P3 = [b[0], height, b[2]];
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
      standard({ color: s.grassColor, roughness: 1, ...tex(s.grassTexture, [0.25, 0.65]) }),
    ),
  );
  // 路面（u 是路寬、v 每 6 公尺一次）
  const road = new MeshBuilder({ uvs: true });
  strip(road, path, -p.road, p.road, 0.02);
  meshes.road = road.build();
  entities.push(
    meshEntity('road', '路面', 'road', standard({ color: s.roadColor, roughness: 0.9, ...tex(s.roadTexture, [2, 1]) })),
  );
  // 中間的白色虛線（每 8 公尺一段，長 4 公尺）
  const dash = new MeshBuilder();
  for (let i = 0; i < path.count; i++) {
    if (path.dist[i] % 8 >= 4) continue;
    const j = (i + 1) % path.count;
    const [ri, rzi] = path.rightOf(i);
    const [rj, rzj] = path.rightOf(j);
    const w = 0.15;
    dash.quad(
      [path.px[i] - ri * w, 0.05, path.pz[i] - rzi * w],
      [path.px[i] + ri * w, 0.05, path.pz[i] + rzi * w],
      [path.px[j] + rj * w, 0.05, path.pz[j] + rzj * w],
      [path.px[j] - rj * w, 0.05, path.pz[j] - rzj * w],
    );
  }
  meshes.dash = dash.build();
  entities.push(meshEntity('dash', '虛線', 'dash', standard({ color: '#e8e8e8', roughness: 0.7 })));
  // 紅白路肩（每 3 公尺換色）
  if (p.curb > 0) {
    const curbColor = rgb(s.curbColor);
    const curb = new MeshBuilder({ colors: true });
    const color = (i: number) => (Math.floor(path.dist[i] / 3) % 2 === 0 ? curbColor : WHITE);
    strip(curb, path, -p.road - p.curb, -p.road, 0.04, color);
    strip(curb, path, p.road, p.road + p.curb, 0.04, color);
    meshes.curb = curb.build();
    entities.push(meshEntity('curb', '路肩', 'curb', standard({ roughness: 0.65, vertexColors: true })));
  }
  // 起跑線：黑白棋盤格兩排
  {
    const start = new MeshBuilder({ colors: true });
    const [rx, rz] = path.rightOf(0);
    const tx = path.tx[0];
    const tz = path.tz[0];
    const cells = 14;
    const size = (p.road * 2) / cells;
    const at = (l: number, f: number): P3 => [path.px[0] + rx * l + tx * f, 0.06, path.pz[0] + rz * l + tz * f];
    for (let row = 0; row < 2; row++)
      for (let c = 0; c < cells; c++) {
        const l0 = -p.road + c * size;
        const f0 = (row - 1) * size;
        start.color = (row + c) % 2 === 0 ? BLACK : WHITE;
        start.quad(at(l0, f0), at(l0 + size, f0), at(l0 + size, f0 + size), at(l0, f0 + size));
      }
    meshes.start = start.build();
    entities.push(meshEntity('start', '起跑線', 'start', standard({ roughness: 0.7, vertexColors: true })));
  }
  // 護欄（內側面、頂面、外側面；每 4 公尺兩色相間）
  {
    const c1 = rgb(s.wallColor);
    const c2 = rgb(s.wallColor2);
    const color = (i: number) => (Math.floor(path.dist[i] / 4) % 2 === 0 ? c1 : c2);
    const walls = new MeshBuilder({ colors: true });
    const thick = 0.8;
    for (const side of [1, -1]) {
      const inner = p.wall * side;
      const outer = (p.wall + thick) * side;
      wallFace(walls, path, inner, p.wallHeight, color, true);
      strip(walls, path, inner, outer, p.wallHeight, color);
      wallFace(walls, path, outer, p.wallHeight, color, false);
    }
    meshes.walls = walls.build();
    entities.push(
      meshEntity(
        'walls',
        '護欄',
        'walls',
        standard({ roughness: 0.45, metalness: 0.05, vertexColors: true }),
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
          components: { Transform: { position: [t.x, 0, t.z], scale: [t.size, t.size, t.size] } },
        }),
      );
    } else {
      const trees = new MeshBuilder({ colors: true });
      for (const t of layout.trees) {
        const k = t.size;
        trees.color = TRUNK;
        trees.cone(t.x, 0, t.z, 0.3 * k, 2 * k, 7, 0.22 * k);
        trees.color = LEAVES[t.kind % LEAVES.length];
        trees.cone(t.x, 1.4 * k, t.z, 2 * k, 3.5 * k);
        trees.cone(t.x, 3.5 * k, t.z, 1.4 * k, 2.6 * k);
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
  // 地面：圓形，蓋住整個賽道與樹
  if (p.ground) {
    const [x0, z0, x1, z1] = layout.box;
    const cx = (x0 + x1) / 2;
    const cz = (z0 + z1) / 2;
    const radius = Math.round(Math.hypot(x1 - x0, z1 - z0) / 2 + p.treeMargin + 200);
    entities.push({
      id: 'ground',
      name: '地面',
      components: {
        Transform: { position: [round2(cx), -0.02, round2(cz)] },
        MeshRenderer: {
          geometry: { circle: [radius, 64], rotation: [-Math.PI / 2, 0, 0] },
          material: standard({ color: s.groundColor, roughness: 1, ...tex(s.grassTexture, Math.round(radius / 4.67)) }),
          receiveShadow: true,
        },
      },
    });
  }
  // 起跑門架
  if (p.gantry) {
    const st = path.pointAt(0);
    const span = p.wall + 1;
    const yaw = (Math.atan2(-st.tx, -st.tz) * 180) / Math.PI;
    entities.push({
      id: 'gantry',
      name: '起跑門架',
      components: { Transform: { position: [round2(st.x), 0, round2(st.z)], rotation: [0, round2(yaw), 0] } },
    });
    for (const side of [-1, 1])
      entities.push({
        id: side < 0 ? 'gantry-left' : 'gantry-right',
        name: side < 0 ? '左柱' : '右柱',
        parent: 'gantry',
        components: {
          Transform: { position: [span * side, 3, 0] },
          MeshRenderer: {
            geometry: { box: [0.5, 6, 0.5] },
            material: standard({ color: '#30343a', roughness: 0.4, metalness: 0.7 }),
            castShadow: true,
            receiveShadow: true,
          },
        },
      });
    entities.push({
      id: 'gantry-beam',
      name: '橫樑',
      parent: 'gantry',
      components: {
        Transform: { position: [0, 6, 0] },
        MeshRenderer: {
          geometry: { box: [span * 2 + 0.5, 1.2, 0.6] },
          material: standard({ color: s.gantryColor, emissive: s.gantryColor, emissiveIntensity: 0.2, roughness: 0.5 }),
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
          Transform: { position: [round2(g.x), 0, round2(g.z)], rotation: [0, round2((g.yaw * 180) / Math.PI), 0] },
        },
      }),
    );
  }
  return { entities, meshes, data: { track: path.toJSON() } };
}

const round2 = (v: number) => Math.round(v * 100) / 100;

function trackDraw(ctx: CanvasRenderingContext2D, layout: TrackLayout, o: Draw2DOptions): void {
  const { path } = layout;
  const line = (lateral: number) => {
    ctx.beginPath();
    for (let i = 0; i <= path.count; i++) {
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
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const r = layout.radii[i];
    const t = Math.max(0, Math.min(1, (r - path.wall) / (path.wall * 5)));
    ctx.strokeStyle = `hsl(${Math.round(t * 120)}, 80%, 55%)`;
    ctx.beginPath();
    ctx.moveTo(path.px[i], path.pz[i]);
    ctx.lineTo(path.px[j], path.pz[j]);
    ctx.stroke();
  }
  // 起跑線、發車格
  const [rx, rz] = path.rightOf(0);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = Math.max(o.pixel * 3, 1);
  ctx.beginPath();
  ctx.moveTo(path.px[0] - rx * path.road, path.pz[0] - rz * path.road);
  ctx.lineTo(path.px[0] + rx * path.road, path.pz[0] + rz * path.road);
  ctx.stroke();
  ctx.fillStyle = '#ffd24a';
  for (const g of layout.grid) {
    ctx.beginPath();
    ctx.arc(g.x, g.z, Math.max(1, o.pixel * 3), 0, Math.PI * 2);
    ctx.fill();
  }
  // 行進方向的箭頭
  const a = path.pointAt(12);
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
  description: '封閉的賽道：路面、路肩、護欄、起跑線、門架、發車格、樹；控制點可以手動或亂數產生',
  params: TRACK_PARAMS,
  style: TRACK_STYLE,
  layout: trackLayout,
  validate: trackValidate,
  build: trackBuild,
  bounds: (l) => l.box,
  draw2d: trackDraw,
  stats(l) {
    return {
      長度: `${l.path.length.toFixed(0)} 公尺`,
      最急的彎: `半徑 ${Math.min(...l.radii).toFixed(1)} 公尺`,
      控制點: l.control.length,
      樹: l.trees.length,
    };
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
      text: `沿線 ${at.s.toFixed(0)} 公尺，離中心線 ${at.lateral.toFixed(1)} 公尺，轉彎半徑 ${l.radii[at.index] === Infinity ? '直線' : `${l.radii[at.index].toFixed(1)} 公尺`}`,
    };
  },
};
