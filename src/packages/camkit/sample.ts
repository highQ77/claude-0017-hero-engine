/**
 * 內建的範例影片：書房裡的空椅子、坐進來的玩家（約 1.1 公尺外的筆電攝影機）。兩支：
 *   basic（source: 'sample'，33 秒一輪）：基本的姿勢、手勢、按鈕
 *   gestures（source: 'sampleGestures'，40 秒一輪）：點頭、搖頭、前後、上下滑動、指向、方向盤、斜劈、交叉、拉弓、摸頭、摸肩、出拳、手形與捏
 * 用 OpenCV 的繪圖函式畫出來（辨識只看得到像素），沒有攝影機也能開發、測試，使用手冊的範例也用它。
 *
 * 從 opencvjs-doc/kinect-gesture-half/parts.js 移過來：簡單的 3D 骨架（肩、肘、手、頭）＋兩節手臂的 IK，
 * 投影到 480×360 的畫面。人面對鏡頭（不是鏡像）：畫面右邊是他的左手。CamKit 預設把範例影片鏡像（像照鏡子），
 * 看到的是左手在畫面左邊；腳本、按鈕的座標都是鏡像前的。
 */
import type { CamButtonDef, CamHandShape } from './types';
import type { PosePoint } from './pose';
import type { CV, Mat } from './cv';

/** 範例影片的寬、高（像素） */
export const SAMPLE_WIDTH = 480;
export const SAMPLE_HEIGHT = 360;
/** 一輪幾秒 */
export const SAMPLE_LOOP = 33;

const FOC = 353;
const CX0 = 240;
const CY0 = 180;
const Z0 = 1.1;

interface V3 {
  x: number;
  y: number;
  z: number;
}
const V = (x: number, y: number, z: number): V3 => ({ x, y, z });
const add = (a: V3, b: V3) => V(a.x + b.x, a.y + b.y, a.z + b.z);
const sub = (a: V3, b: V3) => V(a.x - b.x, a.y - b.y, a.z - b.z);
const mul = (a: V3, k: number) => V(a.x * k, a.y * k, a.z * k);
const dot = (a: V3, b: V3) => a.x * b.x + a.y * b.y + a.z * b.z;
const len = (a: V3) => Math.sqrt(dot(a, a));
const nrm = (a: V3) => mul(a, 1 / (len(a) || 1));
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const smooth = (u: number) => u * u * (3 - 2 * u);
const lerpV = (a: V3, b: V3, u: number) => add(a, mul(sub(b, a), u));

/** 兩節手臂的 IK：肩膀 S、目標 T、上臂 a、前臂 b、手肘往 pole 彎 → [手肘, 手] */
function ik(S: V3, T: V3, a: number, b: number, pole: V3): [V3, V3] {
  const d = sub(T, S);
  const dist = clamp(len(d), Math.abs(a - b) + 1e-3, a + b - 1e-3);
  const n = nrm(d);
  const T2 = add(S, mul(n, dist));
  const c = (a * a + dist * dist - b * b) / (2 * a * dist);
  const s = Math.sqrt(Math.max(0, 1 - c * c));
  let m = sub(pole, mul(n, dot(pole, n)));
  m = len(m) < 1e-6 ? V(0, 0, -1) : nrm(m);
  return [add(S, add(mul(n, a * c), mul(m, a * s))), T2];
}

/** 骨架的關節（公尺，攝影機座標：x 往右、y 往上、z 往前） */
type Joints = Record<string, V3>;

/** 坐好時的姿勢參數：身體左右、傾斜、上下、前後（dz：往後為正）、只有頭的左右上下（點頭、搖頭）、雙手的目標 */
interface PoseParams {
  ox: number;
  lean: number;
  dy: number;
  dz: number;
  hdx: number;
  hdy: number;
  rh: V3;
  lh: V3;
}

/** 坐著的上半身：臀部在畫面外的椅子上；傾斜時肩膀與頭往旁邊擺，低頭時往下，往前靠時上半身靠近鏡頭 */
function pose(p: PoseParams): Joints {
  const { ox, lean: lx, dy, dz } = p;
  const J: Joints = {};
  J.neck = V(ox + lx * 0.85, -0.07 + dy, Z0 + dz);
  J.head = V(ox + lx * 1.15 + p.hdx, 0.13 + dy + p.hdy, Z0 - 0.02 + dz);
  for (const [s, sg, rel] of [
    ['R', 1, p.rh],
    ['L', -1, p.lh],
  ] as const) {
    const S = V(ox + lx * 0.75 + sg * 0.19, -0.12 + dy, Z0 + dz);
    const T = add(S, rel);
    const k = clamp((T.y - S.y + 0.3) / 0.5, 0, 1);
    const [E, H] = ik(S, T, 0.29, 0.28, add(S, V(sg * (0.08 + 0.92 * k), -1 + 0.7 * k, 0.3)));
    J[`sh${s}`] = S;
    J[`el${s}`] = E;
    J[`ha${s}`] = H;
    J[`hp${s}`] = V(ox + sg * 0.17, -0.62, Z0);
  }
  return J;
}

const proj = (p: V3) => ({ x: CX0 + (FOC * p.x) / p.z, y: CY0 - (FOC * p.y) / p.z });
/** 讓手落在像素 (u, v)、深度 z 的目標（相對於右肩或左肩，坐正在中間時） */
const toRel = (u: number, v: number, z: number, sg: number) =>
  V(((u - CX0) * z) / FOC - sg * 0.19, ((CY0 - v) * z) / FOC + 0.12, z - Z0);

const REST_R = V(0.02, -0.4, -0.3);
const REST_L = V(-0.02, -0.4, -0.3);
const UP_R = V(0.04, 0.5, -0.05);
const UP_L = V(-0.04, 0.5, -0.05);
const OPEN_R = V(0.5, 0.02, 0);
const OPEN_L = V(-0.5, 0.02, 0);
const WAVE_R = toRel(405, 58, 1.0, 1);
const WAVE_L = toRel(75, 58, 1.0, -1);
const START = toRel(370, 120, 0.95, 1);
const NEXT = toRel(405, 215, 0.95, 1);
const SW_A = V(0.3, 0.08, -0.3);
const SW_B = V(-0.32, 0.08, -0.3);
const BUB_R = toRel(385, 48, 1.0, 1);
const BUB_L = toRel(95, 48, 1.0, -1);
/** 拍手：雙手在胸前張開、合起來（合起來時兩隻手掌碰在一起） */
const CLAP_OPEN_R = V(0.15, 0.02, -0.25);
const CLAP_OPEN_L = V(-0.15, 0.02, -0.25);
const CLAP_SHUT_R = V(-0.165, 0, -0.3);
const CLAP_SHUT_L = V(0.165, 0, -0.3);
/** 拍三下：張開 → 合起來（27.75、28.35、28.95 秒拍到） */
const clapKeys = (open: V3, shut: V3): Key<V3>[] => [
  [27.5, open],
  [27.75, shut],
  [28.1, open],
  [28.35, shut],
  [28.7, open],
  [28.95, shut],
  [29.3, open],
];

type Key<T> = [number, T];
/** 動作的關鍵格（時間, 值）；沒寫的軌道是 0 */
interface ClipKeys {
  ox: Key<number>[];
  rh: Key<V3>[];
  lh: Key<V3>[];
  lean?: Key<number>[];
  dy?: Key<number>[];
  dz?: Key<number>[];
}
const BASIC_KEYS: ClipKeys = {
  ox: [
    [0, -1],
    [1.5, -1],
    [3, 0],
    [30.1, 0],
    [31.6, -1],
    [33, -1],
  ],
  rh: [
    [0, REST_R],
    [4, REST_R],
    [4.5, UP_R],
    [6.8, UP_R],
    [7.2, REST_R],
    [11.4, REST_R],
    [11.8, OPEN_R],
    [12.4, OPEN_R],
    [12.9, WAVE_R],
    [14.4, WAVE_R],
    [14.9, REST_R],
    [17.2, REST_R],
    [17.6, SW_A],
    [18.0, SW_B],
    [18.5, REST_R],
    [19.0, START],
    [20.6, START],
    [21.2, NEXT],
    [22.6, NEXT],
    [23.1, REST_R],
    [23.6, BUB_R],
    [24.3, BUB_R],
    [24.8, REST_R],
    [25.9, REST_R],
    [26.3, OPEN_R],
    [26.7, OPEN_R],
    [27.1, REST_R],
    ...clapKeys(CLAP_OPEN_R, CLAP_SHUT_R),
    [29.8, REST_R],
    [33, REST_R],
  ],
  lh: [
    [0, REST_L],
    [5.2, REST_L],
    [5.6, UP_L],
    [6.8, UP_L],
    [7.2, REST_L],
    [11.4, REST_L],
    [11.8, OPEN_L],
    [12.4, OPEN_L],
    [12.9, REST_L],
    [15.0, REST_L],
    [15.5, WAVE_L],
    [16.8, WAVE_L],
    [17.2, REST_L],
    [24.8, REST_L],
    [25.2, BUB_L],
    [25.8, BUB_L],
    [25.9, BUB_L],
    [26.3, OPEN_L],
    [26.7, OPEN_L],
    [27.1, REST_L],
    ...clapKeys(CLAP_OPEN_L, CLAP_SHUT_L),
    [29.8, REST_L],
    [33, REST_L],
  ],
  lean: [
    [0, 0],
    [7.2, 0],
    [7.8, 0.13],
    [8.4, 0.13],
    [9.2, -0.13],
    [9.6, -0.13],
    [10.0, 0],
    [33, 0],
  ],
  dy: [
    [0, 0],
    [10.0, 0],
    [10.3, -0.2],
    [11.0, -0.2],
    [11.3, 0],
    [33, 0],
  ],
};

/** 範例影片每一段的開始時間（秒）與說明 */
export const SAMPLE_SCRIPT: readonly { readonly time: number; readonly label: string }[] = [
  { time: 0, label: '空位（背景學習）' },
  { time: 1.5, label: '坐進畫面' },
  { time: 3, label: '坐好' },
  { time: 4, label: '舉左手' },
  { time: 5.6, label: '舉雙手' },
  { time: 7.2, label: '向左傾' },
  { time: 8.6, label: '向右傾' },
  { time: 10, label: '低頭閃躲' },
  { time: 11.4, label: '張開雙臂' },
  { time: 12.6, label: '在左上按鈕揮手' },
  { time: 15, label: '在右上按鈕揮手' },
  { time: 17.2, label: '向右滑動' },
  { time: 18.8, label: '左手停在「開始」' },
  { time: 21, label: '左手停在「下一頁」' },
  { time: 23.2, label: '碰泡泡' },
  { time: 27.1, label: '拍手三下' },
  { time: 30.1, label: '離開座位' },
  { time: 31.6, label: '空位' },
];

function trackNum(keys: Key<number>[], t: number): number {
  let i = keys.length - 1;
  while (i > 0 && keys[i][0] > t) i--;
  const a = keys[i];
  const b = keys[Math.min(i + 1, keys.length - 1)];
  const u = b[0] > a[0] ? smooth(clamp((t - a[0]) / (b[0] - a[0]), 0, 1)) : 0;
  return a[1] + (b[1] - a[1]) * u;
}

function trackVec(keys: Key<V3>[], t: number): V3 {
  let i = keys.length - 1;
  while (i > 0 && keys[i][0] > t) i--;
  const a = keys[i];
  const b = keys[Math.min(i + 1, keys.length - 1)];
  const u = b[0] > a[0] ? smooth(clamp((t - a[0]) / (b[0] - a[0]), 0, 1)) : 0;
  return lerpV(a[1], b[1], u);
}

/** 範例影片的虛擬按鈕：按鈕的設定，加上影片裡出現的時間（秒，from ≤ t < to） */
export interface SampleButton {
  def: CamButtonDef;
  from: number;
  to: number;
}

/**
 * 範例影片裡用到的虛擬按鈕（座標是影片本身的畫面座標，沒有鏡像時）：影片裡的人在這些地方揮手、把手停住、碰泡泡。
 * 只在用到的那一段出現（其他時候停用、不畫），所以揮手經過泡泡的位置也不會碰破它。
 * 來源是範例影片時 CamKit 自動加上（sampleButtons: false 關掉）；鏡像時左右對調。
 * 範例影片預設鏡像顯示（像照鏡子），id 的左右以鏡像後看到的為準：waveLeft 在鏡像後的左上
 */
export const SAMPLE_BUTTONS: readonly SampleButton[] = [
  {
    from: 12.6,
    to: 17.2,
    def: {
      id: 'sample:waveLeft',
      label: '揮手',
      x: 404 / 480,
      y: 58 / 360,
      width: 124 / 480,
      height: 92 / 360,
      trigger: 'wave',
    },
  },
  {
    from: 12.6,
    to: 17.2,
    def: {
      id: 'sample:waveRight',
      label: '揮手',
      x: 76 / 480,
      y: 58 / 360,
      width: 124 / 480,
      height: 92 / 360,
      trigger: 'wave',
    },
  },
  {
    from: 18.8,
    to: 23.2,
    def: { id: 'sample:start', label: '開始', x: 370 / 480, y: 120 / 360, radius: 34 / 480, trigger: 'dwell' },
  },
  {
    from: 18.8,
    to: 23.2,
    def: { id: 'sample:next', label: '下一頁', x: 405 / 480, y: 215 / 360, radius: 34 / 480, trigger: 'dwell' },
  },
  { from: 23.2, to: 27.1, def: { id: 'sample:bubbleLeft', anchor: 'aboveLeft', radius: 0.06, trigger: 'touch' } },
  { from: 23.2, to: 27.1, def: { id: 'sample:bubbleRight', anchor: 'aboveRight', radius: 0.06, trigger: 'touch' } },
];

/** 手指的樣子（範例影片腳本用）：pinch 是拇指和食指捏著，其他手指伸直 */
type ShapeKey = Exclude<CamHandShape, 'none' | 'other'> | 'pinch';

/** 一支範例影片 */
export interface SampleClip {
  /** 'sample' 或 'sampleGestures' */
  readonly source: 'sample' | 'sampleGestures';
  /** 一輪幾秒 */
  readonly loop: number;
  /** 每一段的開始時間（秒）與說明 */
  readonly script: readonly { readonly time: number; readonly label: string }[];
  /** 影片裡用到的虛擬按鈕 */
  readonly buttons: readonly SampleButton[];
  readonly keys: ClipKeys;
  /** 關鍵格之外的動作（揮手的左右擺動、點頭、方向盤…）：改 p */
  readonly extra?: (t: number, p: PoseParams) => void;
  /** 手指（有的話畫出手指、給手指的關鍵點）：腳本 R、L 手的手形 */
  readonly fingers?: { readonly rh: Key<ShapeKey>[]; readonly lh: Key<ShapeKey>[] };
}

/** 一個時間在一輪裡的位置 */
const wrap = (time: number, loop: number) => ((time % loop) + loop) % loop;

function trackShape(keys: Key<ShapeKey>[], t: number): ShapeKey {
  let i = keys.length - 1;
  while (i > 0 && keys[i][0] > t) i--;
  return keys[i][1];
}

/**
 * 範例影片在某個時間的骨架與這一段的說明
 * @param time 秒（超過一輪時從頭開始）
 * @param clip 哪一支，預設 basic
 */
export function sampleScriptAt(
  time: number,
  clip: SampleClip = SAMPLE_BASIC,
): { joints: Joints; label: string; shapes: { rh: ShapeKey; lh: ShapeKey } | null } {
  const t = wrap(time, clip.loop);
  const k = clip.keys;
  const num = (keys: Key<number>[] | undefined) => (keys ? trackNum(keys, t) : 0);
  const p: PoseParams = {
    ox: num(k.ox),
    rh: trackVec(k.rh, t),
    lh: trackVec(k.lh, t),
    lean: num(k.lean),
    dy: num(k.dy),
    dz: num(k.dz),
    hdx: 0,
    hdy: 0,
  };
  clip.extra?.(t, p);
  let label = '';
  for (const s of clip.script) if (t >= s.time) label = s.label;
  const shapes = clip.fingers ? { rh: trackShape(clip.fingers.rh, t), lh: trackShape(clip.fingers.lh, t) } : null;
  return { joints: pose(p), label, shapes };
}

/**
 * 範例影片的按鈕在這個時間有沒有出現
 * @param button 範例影片的按鈕
 * @param time 秒（超過一輪時從頭開始）
 * @param clip 哪一支，預設 basic
 */
export function sampleButtonShown(button: SampleButton, time: number, clip: SampleClip = SAMPLE_BASIC): boolean {
  const t = wrap(time, clip.loop);
  return t >= button.from && t < button.to;
}

/**
 * 範例影片某個時間的說明（例如「舉雙手」）
 * @param time 秒（超過一輪時從頭開始）
 * @param clip 哪一支，預設 basic
 */
export function sampleLabelAt(time: number, clip: SampleClip = SAMPLE_BASIC): string {
  const t = wrap(time, clip.loop);
  let label = '';
  for (const s of clip.script) if (t >= s.time) label = s.label;
  return label;
}

/** 第一支（source: 'sample'）：基本的姿勢、手勢、按鈕 */
export const SAMPLE_BASIC: SampleClip = {
  source: 'sample',
  loop: SAMPLE_LOOP,
  script: SAMPLE_SCRIPT,
  buttons: SAMPLE_BUTTONS,
  keys: BASIC_KEYS,
  extra: (t, p) => {
    // 揮手：在按鈕上左右擺動
    if (t >= 12.9 && t < 14.4) p.rh = add(p.rh, V(0.1 * Math.sin(2 * Math.PI * 2 * (t - 12.9)), 0, 0));
    if (t >= 15.5 && t < 16.8) p.lh = add(p.lh, V(0.1 * Math.sin(2 * Math.PI * 2 * (t - 15.5)), 0, 0));
  },
};

// ───────── 第二支（source: 'sampleGestures'）─────────
// 腳本的 R 是畫面右邊的手（面對鏡頭的人的左手），L 是右手。目標是相對於肩膀的位置（公尺）

/** 世界座標的點 → 相對於右肩（sg = 1）或左肩（sg = -1）的目標（坐正在中間時） */
const rel = (x: number, y: number, z: number, sg: number) => V(x - sg * 0.19, y + 0.12, z - Z0);
/** 手在胸前（上下滑動的起點、終點） */
const CHEST_R = toRel(300, 265, 0.85, 1);
/** 手在頭頂上方 */
const HIGH_R = toRel(300, 30, 0.95, 1);
/** 手往旁邊伸直（指向）：伸出畫面 */
const POINT_R = V(0.55, 0.04, -0.04);
const POINT_L = V(-0.55, 0.04, -0.04);
/** 方向盤：中心在胸前，半徑 0.2 公尺 */
const WHEEL = { y: -0.2, z: 0.8, r: 0.2 };
const wheelHand = (theta: number, sg: number) =>
  rel(sg * WHEEL.r * Math.cos(theta), WHEEL.y + sg * WHEEL.r * Math.sin(theta), WHEEL.z, sg);
/** 斜劈：從右上方（頭頂上方）劈到左下方（胸前） */
const SLASH_A = toRel(345, 35, 0.95, 1);
const SLASH_B = toRel(175, 280, 0.8, 1);
/** 雙手在胸前交叉（上下錯開，不會被當成拍手） */
const CROSS_R = rel(-0.12, -0.04, 0.85, 1);
const CROSS_L = rel(0.12, -0.24, 0.85, -1);
/** 拉弓：R 手往旁邊伸直拿弓，L 手拉到下巴 */
const BOW_R = V(0.45, 0.05, -0.05);
const BOW_L = rel(0.05, 0, 0.9, -1);
/** 雙手摸頭頂（先從兩側舉到頭的旁邊，再放到頭上；從胸前一起舉上去時 classic 會看成拍手） */
const BESIDE_R = rel(0.32, 0.2, 1.0, 1);
const BESIDE_L = rel(-0.32, 0.2, 1.0, -1);
const HEAD_R = rel(0.09, 0.24, 1.06, 1);
const HEAD_L = rel(-0.09, 0.24, 1.06, -1);
/** 雙手摸自己的肩膀 */
const SHOULDER_R = rel(0.18, -0.09, 1.02, 1);
const SHOULDER_L = rel(-0.18, -0.09, 1.02, -1);
/** 出拳：R 手從下巴前面往鏡頭推出去 */
const GUARD_R = rel(0.1, -0.02, 0.85, 1);
const PUNCH_R = rel(0.08, 0, 0.52, 1);
/** 手舉在肩膀旁邊給鏡頭看（手形、捏） */
const SHOW_R = rel(0.25, -0.02, 0.85, 1);

/** 方向盤轉的角度（弧度；往玩家的右邊轉為正：畫面右邊的手 R 往上） */
const WHEEL_THETA: Key<number>[] = [
  [19.0, 0],
  [19.3, 0],
  [19.6, 0.4],
  [19.9, 0.4],
  [20.3, -0.4],
  [20.6, -0.4],
  [20.9, 0],
];

/** 第二支（source: 'sampleGestures'）：更多手勢，40 秒一輪 */
export const SAMPLE_GESTURES: SampleClip = {
  source: 'sampleGestures',
  loop: 40,
  script: [
    { time: 0, label: '空位（背景學習）' },
    { time: 1.5, label: '坐進畫面' },
    { time: 3, label: '坐好' },
    { time: 4, label: '點頭' },
    { time: 6, label: '搖頭' },
    { time: 7.8, label: '往前靠' },
    { time: 9.3, label: '往後仰' },
    { time: 11, label: '往上滑' },
    { time: 13.2, label: '往下滑' },
    { time: 15.3, label: '指向左邊' },
    { time: 16.9, label: '指向右邊' },
    { time: 18.5, label: '方向盤' },
    { time: 21.6, label: '斜劈' },
    { time: 23.5, label: '雙手交叉' },
    { time: 25.3, label: '拉弓' },
    { time: 27.1, label: '摸頭' },
    { time: 28.7, label: '摸肩膀' },
    { time: 30.3, label: '出拳' },
    { time: 32, label: '手形' },
    { time: 35.2, label: '捏一下' },
    { time: 36.6, label: '離開座位' },
    { time: 38.1, label: '空位' },
  ],
  buttons: [
    {
      from: 35.2,
      to: 36.6,
      def: { id: 'sample:pinch', label: '捏', x: 307 / 480, y: 184 / 360, radius: 40 / 480, trigger: 'pinch' },
    },
  ],
  keys: {
    ox: [
      [0, -1],
      [1.5, -1],
      [3, 0],
      [36.6, 0],
      [38.1, -1],
      [40, -1],
    ],
    dz: [
      [0, 0],
      [7.8, 0],
      [8.2, -0.15],
      [8.8, -0.15],
      [9.2, 0],
      [9.4, 0],
      [9.8, 0.13],
      [10.4, 0.13],
      [10.8, 0],
    ],
    rh: [
      [0, REST_R],
      [11.0, REST_R],
      [11.4, CHEST_R],
      [11.8, CHEST_R],
      [12.05, HIGH_R],
      [12.6, HIGH_R],
      [13.0, REST_R],
      [13.2, REST_R],
      [13.6, HIGH_R],
      [14.0, HIGH_R],
      [14.25, CHEST_R],
      [14.7, CHEST_R],
      [15.1, REST_R],
      [15.3, REST_R],
      [15.7, POINT_R],
      [16.3, POINT_R],
      [16.7, REST_R],
      [18.5, REST_R],
      [19.0, wheelHand(0, 1)],
      [20.9, wheelHand(0, 1)],
      [21.3, REST_R],
      [21.6, REST_R],
      [22.0, SLASH_A],
      [22.3, SLASH_A],
      [22.55, SLASH_B],
      [22.9, SLASH_B],
      [23.3, REST_R],
      [23.5, REST_R],
      [24.3, CROSS_R],
      [24.7, CROSS_R],
      [25.1, REST_R],
      [25.3, REST_R],
      [25.8, BOW_R],
      [26.5, BOW_R],
      [26.9, REST_R],
      [27.1, REST_R],
      [27.5, BESIDE_R],
      [27.9, HEAD_R],
      [28.3, HEAD_R],
      [28.7, REST_R],
      [28.7, REST_R],
      [29.2, SHOULDER_R],
      [29.8, SHOULDER_R],
      [30.2, REST_R],
      [30.3, REST_R],
      [30.7, GUARD_R],
      [31.0, GUARD_R],
      [31.15, PUNCH_R],
      [31.4, PUNCH_R],
      [31.6, GUARD_R],
      [31.9, REST_R],
      [32.0, REST_R],
      [32.4, SHOW_R],
      [36.0, SHOW_R],
      [36.4, REST_R],
      [40, REST_R],
    ],
    lh: [
      [0, REST_L],
      [16.9, REST_L],
      [17.3, POINT_L],
      [17.9, POINT_L],
      [18.3, REST_L],
      [18.5, REST_L],
      [19.0, wheelHand(0, -1)],
      [20.9, wheelHand(0, -1)],
      [21.3, REST_L],
      [23.5, REST_L],
      [24.3, CROSS_L],
      [24.7, CROSS_L],
      [25.1, REST_L],
      [25.3, REST_L],
      [25.8, BOW_L],
      [26.5, BOW_L],
      [26.9, REST_L],
      [27.1, REST_L],
      [27.5, BESIDE_L],
      [27.9, HEAD_L],
      [28.3, HEAD_L],
      [28.7, REST_L],
      [28.7, REST_L],
      [29.2, SHOULDER_L],
      [29.8, SHOULDER_L],
      [30.2, REST_L],
      [40, REST_L],
    ],
  },
  extra: (t, p) => {
    // 點頭三下、搖頭三下：只有頭動
    if (t >= 4 && t < 5.5) p.hdy = -0.05 * (1 - Math.cos(2 * Math.PI * 2 * (t - 4))) * 0.5;
    if (t >= 6 && t < 7.5) p.hdx = 0.05 * Math.sin(2 * Math.PI * 2 * (t - 6));
    // 方向盤：兩隻手繞著中心轉
    if (t >= 19 && t < 20.9) {
      const theta = trackNum(WHEEL_THETA, t);
      p.rh = wheelHand(theta, 1);
      p.lh = wheelHand(theta, -1);
    }
  },
  fingers: {
    rh: [
      [0, 'open'],
      [32.6, 'open'],
      [33.0, 'fist'],
      [33.5, 'point'],
      [34.0, 'victory'],
      [34.5, 'thumbsUp'],
      [35.0, 'open'],
      [35.5, 'pinch'],
      [35.75, 'open'],
      [36.0, 'pinch'],
      [36.2, 'open'],
    ],
    lh: [[0, 'open']],
  },
};

/**
 * 依來源找範例影片
 * @param source 'sample' 或 'sampleGestures'
 */
export function sampleClip(source: 'sample' | 'sampleGestures'): SampleClip {
  return source === 'sampleGestures' ? SAMPLE_GESTURES : SAMPLE_BASIC;
}

function drawRoom(cv: CV, m: Mat): void {
  const S = (r: number, g: number, b: number) => new cv.Scalar(r, g, b, 255);
  const P = (x: number, y: number) => new cv.Point(Math.round(x), Math.round(y));
  const R = (a: number, b: number, c: number, d: number, col: ReturnType<typeof S>) =>
    cv.rectangle(m, P(a, b), P(c, d), col, -1);
  m.setTo(S(214, 222, 226));
  // 左邊的木頭書櫃（顏色剛好在膚色範圍裡）
  R(0, 30, 92, 360, S(176, 128, 88));
  const books = [S(196, 72, 64), S(64, 110, 170), S(230, 196, 90), S(90, 150, 96)];
  for (let y = 30; y < 360; y += 72) {
    R(6, y + 6, 86, y + 64, S(118, 84, 58));
    for (let x = 10, i = 0; x < 80; x += 11, i++) R(x, y + 18 + (i % 3) * 6, x + 8, y + 64, books[i % 4]);
  }
  // 右邊的海報與窗戶
  R(388, 22, 456, 110, S(60, 60, 72));
  R(394, 28, 450, 104, S(240, 120, 96));
  cv.circle(m, P(422, 58), 14, S(250, 226, 120), -1);
  R(360, 168, 472, 300, S(250, 250, 248));
  R(366, 174, 466, 294, S(170, 206, 236));
  cv.line(m, P(416, 174), P(416, 294), S(250, 250, 248), 4);
  // 椅背（在玩家後面，空位時看得到）
  R(172, 158, 308, 360, S(56, 58, 66));
  R(186, 170, 294, 360, S(72, 74, 84));
}

/** 手指的長度（公尺）：食指、中指、無名指、小指各三節 */
const FINGER_LEN = [
  [0.04, 0.025, 0.022],
  [0.045, 0.028, 0.023],
  [0.042, 0.026, 0.022],
  [0.032, 0.02, 0.02],
];
/** 指根的位置（往拇指那一側為正） */
const FINGER_OFF = [0.03, 0.01, -0.01, -0.03];

/**
 * 一隻手的 21 個關鍵點（MediaPipe Hand 的編號：0 手腕、1～4 拇指、5～8 食指、9～12 中指、13～16 無名指、17～20 小指），
 * 手心朝鏡頭、手指順著前臂的方向
 * @param J 骨架
 * @param s 腳本的 R 或 L
 * @param shape 手形
 */
function handPoints(J: Joints, s: 'R' | 'L', shape: ShapeKey): V3[] {
  const H = J[`ha${s}`];
  // 手指順著前臂在畫面上的方向（手心一直朝鏡頭；前臂朝鏡頭時手指朝上）
  const f = sub(H, J[`el${s}`]);
  const u = Math.hypot(f.x, f.y) > 0.02 ? nrm(V(f.x, f.y, 0)) : V(0, 1, 0);
  const n = V(0, 0, -1);
  // 拇指那一側：面對鏡頭、手心朝鏡頭時拇指朝身體中間（R 手往畫面左邊）
  const side = s === 'R' ? V(-1, 0, 0) : V(1, 0, 0);
  let t = sub(side, mul(u, dot(side, u)));
  // 前臂是水平的（指向、拉弓）：拇指那一側改用和前臂、鏡頭方向都垂直的方向
  if (len(t) < 0.3) t = mul(V(-u.y, u.x, 0), s === 'R' ? 1 : -1);
  t = nrm(t);
  const w0 = sub(H, mul(u, 0.04));
  const at = (base: V3, du: number, dt: number, dn: number) => add(base, add(mul(u, du), add(mul(t, dt), mul(n, dn))));
  const pts: V3[] = [w0];
  // 拇指
  const cmc = at(w0, 0.02, 0.025, 0);
  if (shape === 'thumbsUp') {
    const up = V(0, 1, 0);
    pts.push(cmc, add(cmc, mul(up, 0.035)), add(cmc, mul(up, 0.07)), add(cmc, mul(up, 0.1)));
  } else if (shape === 'open') {
    const d = nrm(add(mul(u, 0.4), mul(t, 0.9)));
    pts.push(cmc, add(cmc, mul(d, 0.035)), add(cmc, mul(d, 0.065)), add(cmc, mul(d, 0.09)));
  } else if (shape === 'pinch') {
    const tip = at(w0, 0.125, 0.045 + 0.004, 0.02);
    pts.push(cmc, at(cmc, 0.025, 0.02, 0), at(cmc, 0.045, 0.025, 0.015), tip);
  } else {
    // 收起來：橫過手心
    const mcp = at(cmc, 0.03, 0.01, 0);
    const ip = at(mcp, 0.015, -0.02, 0.02);
    pts.push(cmc, mcp, ip, at(ip, 0, -0.02, 0.01));
  }
  // 食指到小指
  const straight = [
    shape === 'open' || shape === 'point' || shape === 'victory',
    shape === 'open' || shape === 'victory' || shape === 'pinch',
    shape === 'open' || shape === 'pinch',
    shape === 'open' || shape === 'pinch',
  ];
  for (let i = 0; i < 4; i++) {
    const mcp = at(w0, 0.085, FINGER_OFF[i], 0);
    const [l0, l1, l2] = FINGER_LEN[i];
    if (i === 0 && shape === 'pinch') {
      // 食指彎向拇指，指尖碰在一起
      pts.push(mcp, at(mcp, 0.035, 0, 0.005), at(mcp, 0.045, 0.005, 0.015), at(w0, 0.125, 0.045, 0.02));
    } else if (straight[i]) {
      // 比 V：食指、中指往兩邊張開一點
      const spread = shape === 'victory' ? (i === 0 ? 0.25 : -0.25) : 0;
      const d = nrm(add(u, mul(t, spread)));
      pts.push(mcp, add(mcp, mul(d, l0)), add(mcp, mul(d, l0 + l1)), add(mcp, mul(d, l0 + l1 + l2)));
    } else {
      pts.push(mcp, at(mcp, 0.025, 0, 0.02), at(mcp, 0.005, 0, 0.035), at(mcp, -0.015, 0, 0.025));
    }
  }
  return pts;
}

/** 手的骨架的線（MediaPipe Hand 的編號） */
export const HAND_LINES: readonly (readonly [number, number])[] = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 4],
  [0, 5],
  [5, 6],
  [6, 7],
  [7, 8],
  [5, 9],
  [9, 10],
  [10, 11],
  [11, 12],
  [9, 13],
  [13, 14],
  [14, 15],
  [15, 16],
  [13, 17],
  [0, 17],
  [17, 18],
  [18, 19],
  [19, 20],
];

function drawPerson(cv: CV, m: Mat, J: Joints, shapes: { rh: ShapeKey; lh: ShapeKey } | null = null): void {
  const S = (r: number, g: number, b: number) => new cv.Scalar(r, g, b, 255);
  const P = (p: V3) => {
    const q = proj(p);
    return new cv.Point(Math.round(q.x), Math.round(q.y));
  };
  const w = (size: number, z: number) => Math.max(1, Math.round((FOC * size) / z));
  const limb = (a: V3, b: V3, width: number, col: ReturnType<typeof S>) =>
    cv.line(m, P(a), P(b), col, w(width, (a.z + b.z) / 2), cv.LINE_AA);
  const skin = S(226, 172, 140);
  const shirt = S(28, 132, 140);
  const hair = S(48, 36, 30);
  const pts = [
    P(add(J.shL, V(-0.04, 0.03, 0))),
    P(add(J.shR, V(0.04, 0.03, 0))),
    P(add(J.hpR, V(0.05, 0, 0))),
    P(add(J.hpL, V(-0.05, 0, 0))),
  ];
  const mv = cv.matFromArray(
    4,
    1,
    cv.CV_32SC2,
    pts.flatMap((p) => [p.x, p.y]),
  );
  const vv = new cv.MatVector();
  vv.push_back(mv);
  cv.fillPoly(m, vv, shirt);
  mv.delete();
  vv.delete();
  limb(J.neck, add(J.head, V(0, -0.1, 0)), 0.1, skin);
  cv.circle(m, P(J.head), w(0.11, J.head.z), skin, -1, cv.LINE_AA);
  cv.ellipse(
    m,
    P(add(J.head, V(0, 0.04, 0))),
    new cv.Size(w(0.115, J.head.z), w(0.08, J.head.z)),
    0,
    180,
    360,
    hair,
    -1,
    cv.LINE_AA,
  );
  for (const s of ['L', 'R'] as const) {
    limb(J[`sh${s}`], J[`el${s}`], 0.11, shirt);
    limb(J[`el${s}`], J[`ha${s}`], 0.085, skin);
    if (shapes) {
      // 有手指的影片：手掌加上手指
      const pts = handPoints(J, s, s === 'R' ? shapes.rh : shapes.lh);
      cv.circle(m, P(add(pts[0], mul(sub(pts[9], pts[0]), 0.45))), w(0.04, J[`ha${s}`].z), skin, -1, cv.LINE_AA);
      for (const [a, b] of HAND_LINES) limb(pts[a], pts[b], 0.016, skin);
    } else cv.circle(m, P(J[`ha${s}`]), w(0.055, J[`ha${s}`].z), skin, -1, cv.LINE_AA);
  }
}

/** 3D 的點 → 處理畫面的像素（鏡像、縮放；z 是和臀部中間比的前後，像素） */
function pointMapper(W: number, H: number, mirror: boolean): (p: V3) => PosePoint {
  const sx = W / SAMPLE_WIDTH;
  const sy = H / SAMPLE_HEIGHT;
  return (p) => {
    const q = proj(p);
    const x = (mirror ? SAMPLE_WIDTH - q.x : q.x) * sx;
    const y = q.y * sy;
    return { x, y, z: ((p.z - Z0) * FOC * sx) / Z0, v: x >= 0 && x <= W && y >= 0 && y <= H ? 1 : 0 };
  };
}

/**
 * 範例影片某個時間的手指關鍵點（fingers: true 播範例影片時用，代替手部模型）：以玩家為準的左右手，
 * 每隻 21 個點（像素）；手在畫面外、這支影片沒有手指時是 null
 * @param time 秒
 * @param W 處理的寬
 * @param H 處理的高
 * @param mirror 畫面有沒有鏡像
 * @param clip 哪一支
 */
export function sampleHands(
  time: number,
  W: number,
  H: number,
  mirror: boolean,
  clip: SampleClip,
): { left: PosePoint[] | null; right: PosePoint[] | null } {
  const s = sampleScriptAt(time, clip);
  if (!s.shapes) return { left: null, right: null };
  const pt = pointMapper(W, H, mirror);
  const one = (side: 'R' | 'L') => {
    const pts = handPoints(s.joints, side, side === 'R' ? s.shapes!.rh : s.shapes!.lh).map(pt);
    return pts[0].v > 0 && pts[9].v > 0 ? pts : null;
  };
  // 腳本的 R 是玩家的左手（面對鏡頭的人，左手在沒有鏡像的畫面右邊）
  return { left: one('R'), right: one('L') };
}

/**
 * 範例影片某個時間的身體關鍵點（MediaPipe Pose 的 33 點編號，只填頭、肩、肘、手），用腳本的骨架算出來：
 * detector: 'model' 播範例影片時用它代替模型（程式畫的人形模型認不出來）。
 * 標籤和模型一樣：面對鏡頭的人，標籤「左」在畫面右邊（鏡像時也是）
 * @param time 秒
 * @param W 處理的寬
 * @param H 處理的高
 * @param mirror 畫面有沒有鏡像
 * @param clip 哪一支，預設 basic
 * @returns 33 個點（像素）；人不在畫面裡的點 v 是 0。z：和臀部中間比的前後（像素，負的是比較靠近鏡頭，和模型一樣）
 */
export function sampleLandmarks(
  time: number,
  W: number,
  H: number,
  mirror: boolean,
  clip: SampleClip = SAMPLE_BASIC,
): PosePoint[] {
  const J = sampleScriptAt(time, clip).joints;
  const pt = pointMapper(W, H, mirror);
  const out: PosePoint[] = Array.from({ length: 33 }, () => ({ x: 0, y: 0, v: 0 }));
  // 標籤「左」在畫面右邊：沒有鏡像時是腳本的 R（畫面右邊），鏡像時是 L（翻到右邊）
  const [A, B] = mirror ? (['L', 'R'] as const) : (['R', 'L'] as const);
  const ear = (dx: number) => pt(add(J.head, V(dx, 0, 0)));
  out[0] = pt(J.head);
  // 耳朵：頭的兩側；標籤左耳和左肩同一邊
  const leftEarDx = (J[`sh${A}`].x > J[`sh${B}`].x ? 1 : -1) * 0.07;
  out[7] = ear(leftEarDx);
  out[8] = ear(-leftEarDx);
  for (const [side, s] of [
    [0, A],
    [1, B],
  ] as const) {
    out[11 + side] = pt(J[`sh${s}`]);
    out[13 + side] = pt(J[`el${s}`]);
    const hand = pt(J[`ha${s}`]);
    for (const k of [15, 17, 19, 21]) out[k + side] = { ...hand };
    out[23 + side] = pt(J[`hp${s}`]);
  }
  return out;
}

/**
 * 只畫範例影片裡的人（黑色背景）：detector: 'model' 播範例影片時當成人像遮罩
 * @param out 480×360 的 CV_8UC4（不是時重新配置）
 * @param time 秒
 * @param clip 哪一支，預設 basic
 */
export function renderSamplePerson(cv: CV, out: Mat, time: number, clip: SampleClip = SAMPLE_BASIC): void {
  if (out.rows !== SAMPLE_HEIGHT || out.cols !== SAMPLE_WIDTH || out.type() !== cv.CV_8UC4)
    out.create(SAMPLE_HEIGHT, SAMPLE_WIDTH, cv.CV_8UC4);
  out.setTo(new cv.Scalar(0, 0, 0, 0));
  const s = sampleScriptAt(time, clip);
  drawPerson(cv, out, s.joints, s.shapes);
}

/**
 * 畫出範例影片某個時間的畫面（480×360 RGBA；同一個時間畫出來的畫面一樣，雜訊也一樣）
 * @param cv opencv.js
 * @param out 輸出（480×360 CV_8UC4，會重新配置成這個大小）
 * @param time 秒
 * @param clip 哪一支，預設 basic
 * @returns 這一段的說明
 */
export function renderSampleFrame(cv: CV, out: Mat, time: number, clip: SampleClip = SAMPLE_BASIC): string {
  if (out.rows !== SAMPLE_HEIGHT || out.cols !== SAMPLE_WIDTH || out.type() !== cv.CV_8UC4)
    out.create(SAMPLE_HEIGHT, SAMPLE_WIDTH, cv.CV_8UC4);
  drawRoom(cv, out);
  const s = sampleScriptAt(time, clip);
  drawPerson(cv, out, s.joints, s.shapes);
  // 攝影機的雜訊與亮度的微小變化；亂數種子由時間決定：同一個時間的畫面一樣
  const d = Math.round(5 * Math.sin(time * 0.5));
  const nz = new cv.Mat(SAMPLE_HEIGHT, SAMPLE_WIDTH, cv.CV_8UC4);
  const off = new cv.Mat(SAMPLE_HEIGHT, SAMPLE_WIDTH, cv.CV_8UC4, new cv.Scalar(10 - d, 10 - d, 10 - d, 0));
  const mu = cv.matFromArray(4, 1, cv.CV_64F, [10, 10, 10, 0]);
  const sd = cv.matFromArray(4, 1, cv.CV_64F, [3, 3, 3, 0]);
  cv.setRNGSeed(1 + Math.round(time * 30));
  cv.randn(nz, mu, sd);
  cv.add(out, nz, out);
  cv.subtract(out, off, out);
  for (const x of [nz, off, mu, sd]) x.delete();
  return s.label;
}
