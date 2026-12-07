/**
 * 內建的範例影片：書房裡的空椅子、坐進來的玩家（約 1.1 公尺外的筆電攝影機），33 秒一輪。
 * 用 OpenCV 的繪圖函式畫出來（辨識只看得到像素），沒有攝影機也能開發、測試，使用手冊的範例也用它。
 *
 * 從 opencvjs-doc/kinect-gesture-half/parts.js 移過來：簡單的 3D 骨架（肩、肘、手、頭）＋兩節手臂的 IK，
 * 投影到 480×360 的畫面。人面對鏡頭（不是鏡像）：畫面右邊是他的左手。
 */
import type { CamButtonDef } from './types';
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

/** 坐著的上半身：臀部在畫面外的椅子上；傾斜時肩膀與頭往旁邊擺，低頭時往下 */
function pose(p: { ox: number; lean: number; dy: number; rh: V3; lh: V3 }): Joints {
  const { ox, lean: lx, dy } = p;
  const J: Joints = {};
  J.neck = V(ox + lx * 0.85, -0.07 + dy, Z0);
  J.head = V(ox + lx * 1.15, 0.13 + dy, Z0 - 0.02);
  for (const [s, sg, rel] of [
    ['R', 1, p.rh],
    ['L', -1, p.lh],
  ] as const) {
    const S = V(ox + lx * 0.75 + sg * 0.19, -0.12 + dy, Z0);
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
const KEYS: {
  ox: Key<number>[];
  rh: Key<V3>[];
  lh: Key<V3>[];
  lean: Key<number>[];
  dy: Key<number>[];
} = {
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
  { time: 12.6, label: '在右上按鈕揮手' },
  { time: 15, label: '在左上按鈕揮手' },
  { time: 17.2, label: '向左滑動' },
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

/**
 * 範例影片在某個時間的骨架與這一段的說明
 * @param time 秒（超過一輪時從頭開始）
 */
export function sampleScriptAt(time: number): { joints: Joints; label: string } {
  const t = ((time % SAMPLE_LOOP) + SAMPLE_LOOP) % SAMPLE_LOOP;
  const rh = trackVec(KEYS.rh, t);
  const lh = trackVec(KEYS.lh, t);
  if (t >= 12.9 && t < 14.4) rh.x += 0.1 * Math.sin(2 * Math.PI * 2 * (t - 12.9));
  if (t >= 15.5 && t < 16.8) lh.x += 0.1 * Math.sin(2 * Math.PI * 2 * (t - 15.5));
  let label = '';
  for (const s of SAMPLE_SCRIPT) if (t >= s.time) label = s.label;
  const joints = pose({ ox: trackNum(KEYS.ox, t), rh, lh, lean: trackNum(KEYS.lean, t), dy: trackNum(KEYS.dy, t) });
  return { joints, label };
}

/** 範例影片某個時間的說明（例如「舉雙手」） */
/** 範例影片的虛擬按鈕：按鈕的設定，加上影片裡出現的時間（秒，from ≤ t < to） */
export interface SampleButton {
  def: CamButtonDef;
  from: number;
  to: number;
}

/**
 * 範例影片裡用到的虛擬按鈕（畫面座標，沒有鏡像時）：影片裡的人在這些地方揮手、把手停住、碰泡泡。
 * 只在用到的那一段出現（其他時候停用、不畫），所以揮手經過泡泡的位置也不會碰破它。
 * 來源是範例影片時 CamKit 自動加上（sampleButtons: false 關掉）；鏡像時左右對調
 */
export const SAMPLE_BUTTONS: readonly SampleButton[] = [
  {
    from: 12.6,
    to: 17.2,
    def: {
      id: 'sample:waveRight',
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
      id: 'sample:waveLeft',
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

/**
 * 範例影片的按鈕在這個時間有沒有出現
 * @param button 範例影片的按鈕
 * @param time 秒（超過一輪時從頭開始）
 */
export function sampleButtonShown(button: SampleButton, time: number): boolean {
  const t = ((time % SAMPLE_LOOP) + SAMPLE_LOOP) % SAMPLE_LOOP;
  return t >= button.from && t < button.to;
}

export function sampleLabelAt(time: number): string {
  const t = ((time % SAMPLE_LOOP) + SAMPLE_LOOP) % SAMPLE_LOOP;
  let label = '';
  for (const s of SAMPLE_SCRIPT) if (t >= s.time) label = s.label;
  return label;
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

function drawPerson(cv: CV, m: Mat, J: Joints): void {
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
  for (const s of ['L', 'R']) {
    limb(J[`sh${s}`], J[`el${s}`], 0.11, shirt);
    limb(J[`el${s}`], J[`ha${s}`], 0.085, skin);
    cv.circle(m, P(J[`ha${s}`]), w(0.055, J[`ha${s}`].z), skin, -1, cv.LINE_AA);
  }
}

/**
 * 範例影片某個時間的身體關鍵點（MediaPipe Pose 的 33 點編號，只填頭、肩、肘、手），用腳本的骨架算出來：
 * detector: 'model' 播範例影片時用它代替模型（程式畫的人形模型認不出來）。
 * 標籤和模型一樣：面對鏡頭的人，標籤「左」在畫面右邊（鏡像時也是）
 * @param time 秒
 * @param W 處理的寬
 * @param H 處理的高
 * @param mirror 畫面有沒有鏡像
 * @returns 33 個點（像素）；人不在畫面裡的點 v 是 0
 */
export function sampleLandmarks(time: number, W: number, H: number, mirror: boolean): PosePoint[] {
  const J = sampleScriptAt(time).joints;
  const sx = W / SAMPLE_WIDTH;
  const sy = H / SAMPLE_HEIGHT;
  const pt = (p: V3): PosePoint => {
    const q = proj(p);
    const x = (mirror ? SAMPLE_WIDTH - q.x : q.x) * sx;
    const y = q.y * sy;
    return { x, y, v: x >= 0 && x <= W && y >= 0 && y <= H ? 1 : 0 };
  };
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
 */
export function renderSamplePerson(cv: CV, out: Mat, time: number): void {
  if (out.rows !== SAMPLE_HEIGHT || out.cols !== SAMPLE_WIDTH || out.type() !== cv.CV_8UC4)
    out.create(SAMPLE_HEIGHT, SAMPLE_WIDTH, cv.CV_8UC4);
  out.setTo(new cv.Scalar(0, 0, 0, 0));
  drawPerson(cv, out, sampleScriptAt(time).joints);
}

/**
 * 畫出範例影片某個時間的畫面（480×360 RGBA；同一個時間畫出來的畫面一樣，雜訊也一樣）
 * @param cv opencv.js
 * @param out 輸出（480×360 CV_8UC4，會重新配置成這個大小）
 * @param time 秒
 * @returns 這一段的說明
 */
export function renderSampleFrame(cv: CV, out: Mat, time: number): string {
  if (out.rows !== SAMPLE_HEIGHT || out.cols !== SAMPLE_WIDTH || out.type() !== cv.CV_8UC4)
    out.create(SAMPLE_HEIGHT, SAMPLE_WIDTH, cv.CV_8UC4);
  drawRoom(cv, out);
  const s = sampleScriptAt(time);
  drawPerson(cv, out, s.joints);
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
