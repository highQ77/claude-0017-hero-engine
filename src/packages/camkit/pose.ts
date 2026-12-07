/**
 * 身體關鍵點 → 左右手、游標（純函式，不用 MediaPipe，也不用 opencv）。
 *
 * 關鍵點用 MediaPipe Pose 的 33 點編號（BlazePose）：0 鼻子、7／8 左右耳、11／12 左右肩、13／14 手肘、
 * 15／16 手腕、17／18 小指、19／20 食指。座標是處理用的畫面（已經鏡像）的像素。
 *
 * 左右的標籤：模型以「沒有鏡像的影像」學的，面對鏡頭的人，標籤「左」的手通常在畫面右邊。
 * 畫面鏡像時，模型看到的是左右顛倒的人，標籤「左」其實是玩家的右手。所以：
 *   玩家的左手 = 鏡像 ? 標籤右 : 標籤左
 * 用標籤（不是畫面的左右）分，雙手交叉時也不會對調。
 */
import type { SideHand } from './hand';
import type { CamKitThresholds } from './types';

/** 一個關鍵點（像素）；v 是看得到的程度 0～1 */
export interface PosePoint {
  x: number;
  y: number;
  /** 前後（像素，和臀部中間比；負的是比較靠近鏡頭）；沒有時 0 */
  z?: number;
  v: number;
}

/** 33 個關鍵點（像素） */
export type PoseLandmarks = readonly PosePoint[];

/** 關鍵點的編號 */
export const LM = {
  nose: 0,
  leftEar: 7,
  rightEar: 8,
  leftShoulder: 11,
  rightShoulder: 12,
  leftElbow: 13,
  rightElbow: 14,
  leftWrist: 15,
  rightWrist: 16,
  leftPinky: 17,
  rightPinky: 18,
  leftIndex: 19,
  rightIndex: 20,
} as const;

/** 骨架的線（偵錯圖層畫的）：耳朵、肩膀、手臂 */
export const POSE_LINES: readonly (readonly [number, number])[] = [
  [LM.leftEar, LM.nose],
  [LM.nose, LM.rightEar],
  [LM.leftShoulder, LM.rightShoulder],
  [LM.leftShoulder, LM.leftElbow],
  [LM.leftElbow, LM.leftWrist],
  [LM.rightShoulder, LM.rightElbow],
  [LM.rightElbow, LM.rightWrist],
];

/** 看得到的程度超過這個才算 */
const VISIBLE = 0.5;

/** 一隻手（標籤的左或右）：手心、肩膀、有沒有舉起 */
export interface PoseHand extends SideHand {
  shoulder: { x: number; y: number } | null;
}

export interface PoseHands {
  /** 玩家的左手、右手（以玩家為準） */
  left: PoseHand;
  right: PoseHand;
  /** 畫面左邊、右邊的手（拍手用；用肩膀的位置分） */
  screenLeft: PoseHand;
  screenRight: PoseHand;
  /** 游標：畫面右側那一邊的手（和膚色的游標一樣） */
  cursor: PoseHand;
  /** 臉寬（兩耳的距離；看不到時用肩寬的 0.45） */
  faceW: number;
}

const NONE: PoseHand = { found: false, active: false, x: 0, y: 0, shoulder: null };

const seen = (p: PosePoint | undefined, W: number, H: number): p is PosePoint =>
  !!p && p.v >= VISIBLE && p.x >= -0.05 * W && p.x <= 1.05 * W && p.y >= -0.05 * H && p.y <= 1.05 * H;

/**
 * 從關鍵點找左右手
 * @param lm 33 個關鍵點（像素）；沒有人時 null
 * @param W 畫面寬
 * @param H 畫面高
 * @param mirror 畫面有沒有鏡像
 * @param th 門檻（activeBelowShoulder：手在肩膀下方幾個臉寬以內才算舉起）
 */
export function poseHands(
  lm: PoseLandmarks | null,
  W: number,
  H: number,
  mirror: boolean,
  th: Pick<CamKitThresholds, 'activeBelowShoulder'>,
): PoseHands {
  if (!lm || lm.length < 23) {
    return { left: NONE, right: NONE, screenLeft: NONE, screenRight: NONE, cursor: NONE, faceW: 0 };
  }
  const ls = lm[LM.leftShoulder];
  const rs = lm[LM.rightShoulder];
  const le = lm[LM.leftEar];
  const re = lm[LM.rightEar];
  const shoulderW = seen(ls, W, H) && seen(rs, W, H) ? Math.hypot(ls.x - rs.x, ls.y - rs.y) : 0;
  const faceW =
    seen(le, W, H) && seen(re, W, H) ? Math.hypot(le.x - re.x, le.y - re.y) : shoulderW ? shoulderW * 0.45 : 0;

  const hand = (wrist: number, index: number, pinky: number, shoulder: number): PoseHand => {
    const w = lm[wrist];
    if (!seen(w, W, H)) return NONE;
    // 手心：手腕、食指、小指的平均（看不到手指時用手腕）
    const pts = [w, lm[index], lm[pinky]].filter((p) => seen(p, W, H));
    const x = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const y = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    const sh = lm[shoulder];
    const s = seen(sh, W, H) ? { x: sh.x, y: sh.y } : null;
    const active = s ? y < s.y + th.activeBelowShoulder * faceW : y < H * 0.6;
    return { found: true, active, x, y, shoulder: s };
  };
  const labelLeft = hand(LM.leftWrist, LM.leftIndex, LM.leftPinky, LM.leftShoulder);
  const labelRight = hand(LM.rightWrist, LM.rightIndex, LM.rightPinky, LM.rightShoulder);
  const left = mirror ? labelRight : labelLeft;
  const right = mirror ? labelLeft : labelRight;
  // 畫面的左右：用肩膀分（手交叉時手在另一邊，但還是同一隻手）；看不到肩膀時，面對鏡頭的人標籤「左」在畫面右邊
  const labelLeftOnRight = seen(ls, W, H) && seen(rs, W, H) ? ls.x >= rs.x : true;
  const screenRight = labelLeftOnRight ? labelLeft : labelRight;
  const screenLeft = labelLeftOnRight ? labelRight : labelLeft;
  return { left, right, screenLeft, screenRight, cursor: screenRight, faceW };
}

/** 玩家的左右（鏡像時標籤「右」是玩家的左手） */
function playerSides(lm: PoseLandmarks, mirror: boolean) {
  const pick = (left: number, right: number) => (mirror ? [lm[right], lm[left]] : [lm[left], lm[right]]);
  const [sl, sr] = pick(LM.leftShoulder, LM.rightShoulder);
  const [wl, wr] = pick(LM.leftWrist, LM.rightWrist);
  return { sl, sr, wl, wr };
}

/**
 * 只有身體關鍵點才分得出來的姿勢（detector: 'model'）：雙手交叉、拉弓、摸頭、摸肩膀。依這個順序；都不是時 null
 * （接著用剪影分類：舉手、指向、傾斜…）。距離用兩肩的距離 sW 表示
 * @param lm 33 個關鍵點（像素）；沒有人時 null
 * @param W 畫面寬
 * @param H 畫面高
 * @param mirror 畫面有沒有鏡像
 */
export function modelPose(
  lm: PoseLandmarks | null,
  W: number,
  H: number,
  mirror: boolean,
): 'crossArms' | 'drawBowLeft' | 'drawBowRight' | 'touchHead' | 'touchShoulders' | null {
  if (!lm || lm.length < 23) return null;
  const { sl, sr, wl, wr } = playerSides(lm, mirror);
  if (!seen(sl, W, H) || !seen(sr, W, H)) return null;
  const sW = Math.hypot(sl.x - sr.x, sl.y - sr.y);
  if (sW < 1) return null;
  const mx = (sl.x + sr.x) / 2;
  const sy = (sl.y + sr.y) / 2;
  const nose = lm[LM.nose];
  const okL = seen(wl, W, H);
  const okR = seen(wr, W, H);
  const dist = (a: PosePoint, b: PosePoint) => Math.hypot(a.x - b.x, a.y - b.y);
  // 雙手交叉：兩隻手腕都跑到身體的另一邊，高度在胸前
  if (okL && okR) {
    const across = (w: PosePoint, s: PosePoint) => (w.x - mx) * Math.sign(s.x - mx) < -0.1 * sW;
    const chest = (w: PosePoint) => w.y > sy - 0.4 * sW && w.y < sy + 1.2 * sW;
    if (across(wl, sl) && across(wr, sr) && chest(wl) && chest(wr)) return 'crossArms';
  }
  // 拉弓：一隻手往旁邊伸直（和肩膀差不多高），另一隻手拉到臉旁邊
  if (okL && okR && seen(nose, W, H)) {
    const out = (w: PosePoint, s: PosePoint) =>
      (w.x - s.x) * Math.sign(s.x - mx) > 0.9 * sW && Math.abs(w.y - s.y) < 0.5 * sW;
    const drawn = (w: PosePoint, s: PosePoint) => dist(w, nose) < 0.9 * sW && w.y < s.y + 0.2 * sW;
    if (out(wl, sl) && drawn(wr, sr)) return 'drawBowLeft';
    if (out(wr, sr) && drawn(wl, sl)) return 'drawBowRight';
  }
  // 摸頭：手腕在頭的正上方附近（舉手時手在頭的旁邊、比較高）
  if (seen(nose, W, H)) {
    const onHead = (w: PosePoint) =>
      Math.abs(w.x - nose.x) < 0.35 * sW && w.y < nose.y + 0.1 * sW && w.y > nose.y - 0.9 * sW;
    if ((okL && onHead(wl)) || (okR && onHead(wr))) return 'touchHead';
  }
  // 摸肩膀：兩隻手都放在自己的肩膀上
  // 手和肩膀差不多一樣靠近鏡頭（手在胸前的方向盤、拍手時手在肩膀前面很遠）
  const onShoulder = (w: PosePoint, s: PosePoint) =>
    dist(w, s) < 0.3 * sW && w.y < s.y + 0.15 * sW && Math.abs((w.z ?? 0) - (s.z ?? 0)) < 0.5 * sW;
  if (okL && okR && onShoulder(wl, sl) && onShoulder(wr, sr)) return 'touchShoulders';
  return null;
}

/**
 * 玩家的左右手腕與肩膀的前後（z，像素）：出拳用。看不到時 null
 * @param lm 33 個關鍵點（像素）
 * @param mirror 畫面有沒有鏡像
 */
export function wristDepth(
  lm: PoseLandmarks | null,
  W: number,
  H: number,
  mirror: boolean,
): { left: PunchPoint | null; right: PunchPoint | null; sW: number } {
  if (!lm || lm.length < 23) return { left: null, right: null, sW: 0 };
  const { sl, sr, wl, wr } = playerSides(lm, mirror);
  const sW = seen(sl, W, H) && seen(sr, W, H) ? Math.hypot(sl.x - sr.x, sl.y - sr.y) : 0;
  const one = (w: PosePoint, s: PosePoint): PunchPoint | null =>
    sW && seen(w, W, H) ? { x: w.x, y: w.y, z: w.z ?? 0, sx: s.x, sy: s.y, sz: s.z ?? 0 } : null;
  return { left: one(wl, sl), right: one(wr, sr), sW };
}

/** 出拳用的一隻手：手腕的位置與前後、同一邊肩膀的位置與前後（像素） */
export interface PunchPoint {
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
}
