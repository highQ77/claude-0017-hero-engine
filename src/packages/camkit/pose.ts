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
/**
 * 已經在追蹤的手，看得到的程度掉到這個以下才算不見（遲滯：在 VISIBLE 附近上下跳時，手不會一下有一下沒有）。
 * 手放下到畫面外時，模型還是會猜一個手腕的位置，看得到的程度會掉到這附近
 */
const VISIBLE_KEEP = 0.3;

/** 一隻手（標籤的左或右）：手心、肩膀、有沒有舉起 */
export interface PoseHand extends SideHand {
  /** 手腕（像素）與看得到的程度（HandStabilizer 用） */
  wx: number;
  wy: number;
  v: number;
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
  /** 玩家的左手、右手，用比較低的門檻（VISIBLE_KEEP）找：HandStabilizer 用（已經在追蹤的手不要因為一格看不清楚就不見） */
  weakLeft: PoseHand;
  weakRight: PoseHand;
  /** 臉寬（兩耳的距離；看不到時用肩寬的 0.45） */
  faceW: number;
}

const NONE: PoseHand = { found: false, active: false, x: 0, y: 0, shoulder: null, wx: 0, wy: 0, v: 0 };

const seen = (p: PosePoint | undefined, W: number, H: number, min = VISIBLE): p is PosePoint =>
  !!p && p.v >= min && p.x >= -0.05 * W && p.x <= 1.05 * W && p.y >= -0.05 * H && p.y <= 1.05 * H;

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
    return {
      left: NONE,
      right: NONE,
      screenLeft: NONE,
      screenRight: NONE,
      cursor: NONE,
      weakLeft: NONE,
      weakRight: NONE,
      faceW: 0,
    };
  }
  const ls = lm[LM.leftShoulder];
  const rs = lm[LM.rightShoulder];
  const le = lm[LM.leftEar];
  const re = lm[LM.rightEar];
  const shoulderW = seen(ls, W, H) && seen(rs, W, H) ? Math.hypot(ls.x - rs.x, ls.y - rs.y) : 0;
  const faceW =
    seen(le, W, H) && seen(re, W, H) ? Math.hypot(le.x - re.x, le.y - re.y) : shoulderW ? shoulderW * 0.45 : 0;

  const hand = (wrist: number, index: number, pinky: number, shoulder: number, min = VISIBLE): PoseHand => {
    const w = lm[wrist];
    if (!seen(w, W, H, min)) return NONE;
    // 手心：手腕、食指、小指的平均（看不到手指時用手腕）
    const pts = [w, lm[index], lm[pinky]].filter((p) => seen(p, W, H, min));
    const x = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const y = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    const sh = lm[shoulder];
    const s = seen(sh, W, H) ? { x: sh.x, y: sh.y } : null;
    const active = s ? y < s.y + th.activeBelowShoulder * faceW : y < H * 0.6;
    return { found: true, active, x, y, shoulder: s, wx: w.x, wy: w.y, v: w.v };
  };
  const labelLeft = hand(LM.leftWrist, LM.leftIndex, LM.leftPinky, LM.leftShoulder);
  const labelRight = hand(LM.rightWrist, LM.rightIndex, LM.rightPinky, LM.rightShoulder);
  const left = mirror ? labelRight : labelLeft;
  const right = mirror ? labelLeft : labelRight;
  // 畫面的左右：用肩膀分（手交叉時手在另一邊，但還是同一隻手）；看不到肩膀時，面對鏡頭的人標籤「左」在畫面右邊
  const labelLeftOnRight = seen(ls, W, H) && seen(rs, W, H) ? ls.x >= rs.x : true;
  const screenRight = labelLeftOnRight ? labelLeft : labelRight;
  const screenLeft = labelLeftOnRight ? labelRight : labelLeft;
  const weakL = hand(LM.leftWrist, LM.leftIndex, LM.leftPinky, LM.leftShoulder, VISIBLE_KEEP);
  const weakR = hand(LM.rightWrist, LM.rightIndex, LM.rightPinky, LM.rightShoulder, VISIBLE_KEEP);
  return {
    left,
    right,
    screenLeft,
    screenRight,
    cursor: screenRight,
    weakLeft: mirror ? weakR : weakL,
    weakRight: mirror ? weakL : weakR,
    faceW,
  };
}

/** 兩手分開超過這麼多個臉寬（約一個肩寬）時，模型的左右標籤很可靠，以標籤為準 */
const HAND_APART_FACES = 2.2;
/** 對調後的總移動距離要小於不對調的這個比例才對調（避免兩手一起快速移動時亂換） */
const HAND_SWAP_RATIO = 0.6;

/**
 * 左右手不要交換：兩隻手靠近、高度差不多時（例如在胸前），身體關鍵點模型偶爾會把左右手腕的標籤對調幾格，
 * 圈圈的顏色、cam.hands 的左右就會跳來跳去。用上一格的位置追蹤：兩隻手都看得到時，這一格的兩個點
 * 「對調後」離上一格的左右手明顯比較近，就當作標籤翻了、換回來（之後每一格都和上一格比，換回來的狀態會一直維持）。
 * 兩手分得夠開（模型這時很可靠）、或有一隻手看不到時，改回以標籤為準，不會一直錯下去
 */
export class HandIdentity {
  private prev: { left: { x: number; y: number }; right: { x: number; y: number } } | null = null;
  private swapped = false;

  /** 重新開始（沒有人、換偵測方式時） */
  reset(): void {
    this.prev = null;
    this.swapped = false;
  }

  /**
   * @param left 模型標籤的玩家左手
   * @param right 模型標籤的玩家右手
   * @param faceW 臉寬（像素；0 為不知道）
   * @returns 修正後的左右手
   */
  push<T extends SideHand>(left: T, right: T, faceW: number): { left: T; right: T } {
    if (!left.found || !right.found) {
      this.reset();
      return { left, right };
    }
    const apart = faceW > 0 && Math.abs(left.x - right.x) > HAND_APART_FACES * faceW;
    if (apart || !this.prev) this.swapped = false;
    else {
      // 和上一格（修正後的）左右手比：照這一格的標籤（考慮目前是否已對調）與再對調一次，哪一種移動得少
      const [l, r] = this.swapped ? [right, left] : [left, right];
      const d = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
      const keep = d(l, this.prev.left) + d(r, this.prev.right);
      const flip = d(r, this.prev.left) + d(l, this.prev.right);
      if (flip < keep * HAND_SWAP_RATIO) this.swapped = !this.swapped;
    }
    const out = this.swapped ? { left: right, right: left } : { left, right };
    this.prev = { left: { x: out.left.x, y: out.left.y }, right: { x: out.right.x, y: out.right.y } };
    return out;
  }
}

/** 新出現的手要離畫面邊緣多遠（畫面寬高的比例）：手放下到畫面外時，邊緣上猜的位置不要一下出現一下消失 */
const HAND_ENTER_MARGIN = 0.03;
/** 偵測不到（或不可信）幾格以內，手留在原地（不會閃一下消失再出現） */
const HAND_GRACE_FRAMES = 3;
/** 看不太清楚（低於 VISIBLE）的手一格移動超過這麼多個臉寬：當作猜錯，不採用 */
const HAND_JUMP_FACES = 2.5;
/** 兩隻手腕近到這麼多個臉寬以內時，移動比較多的那一隻多半是被擋住、跳到另一隻手上：不採用 */
const HAND_MERGE_FACES = 0.4;
/** 手心相對手腕的位置每一格靠近多少（手指一下看得到一下看不到時，手心不會跳） */
const HAND_OFFSET_SMOOTH = 0.3;

interface StableHand {
  x: number;
  y: number;
  /** 手腕 */
  wx: number;
  wy: number;
  /** 手心 − 手腕（平滑過） */
  ox: number;
  oy: number;
  active: boolean;
  /** 連續幾格沒有採用 */
  misses: number;
}

/**
 * 手的位置穩定：用在 HandIdentity 之後（poseHands 的 weakLeft、weakRight）。
 * - 遲滯：新的手要看得清楚（VISIBLE）、離畫面邊緣有一點距離才出現；已經在追蹤的手，看得到的程度掉到 VISIBLE_KEEP 以下、
 *   或手腕出了畫面才算不見（手放下到畫面外時，不會在邊緣一下出現一下消失）
 * - 短暫不見：HAND_GRACE_FRAMES 格以內留在原地
 * - 不可信的跳動：看不太清楚的手一格跳很遠、兩隻手靠在一起時跳到另一隻手上，都不採用（留在原地）
 * - 手心：手腕＋平滑過的「手心 − 手腕」（手指一下看得到一下看不到時，手心不會跳）
 */
export class HandStabilizer {
  private readonly hands: { left: StableHand | null; right: StableHand | null } = { left: null, right: null };

  /** 重新開始（沒有人、換偵測方式時） */
  reset(): void {
    this.hands.left = this.hands.right = null;
  }

  /**
   * @param left 玩家的左手（weakLeft，HandIdentity 修正過左右）
   * @param right 玩家的右手
   * @param faceW 臉寬（像素；0 為不知道，用畫面寬的 0.1）
   * @param W 畫面寬
   * @param H 畫面高
   * @returns 穩定後的左右手（found、x、y、active；其他欄位照輸入）
   */
  push<T extends PoseHand>(left: T, right: T, faceW: number, W: number, H: number): { left: T; right: T } {
    const unit = faceW > 0 ? faceW : W * 0.1;
    const accept = {
      left: this.acceptable('left', left, unit, W, H),
      right: this.acceptable('right', right, unit, W, H),
    };
    // 兩隻手腕靠在一起：移動比較多的那一隻不採用（多半是被擋住，模型把它放到另一隻手上）
    const pl = this.hands.left;
    const pr = this.hands.right;
    if (accept.left && accept.right && pl && pr) {
      if (Math.hypot(left.wx - right.wx, left.wy - right.wy) < HAND_MERGE_FACES * unit) {
        const ml = Math.hypot(left.wx - pl.wx, left.wy - pl.wy);
        const mr = Math.hypot(right.wx - pr.wx, right.wy - pr.wy);
        if (Math.max(ml, mr) > unit * 0.5) {
          if (ml > mr) accept.left = false;
          else accept.right = false;
        }
      }
    }
    return { left: this.update('left', left, accept.left), right: this.update('right', right, accept.right) };
  }

  /** 這一格的手可不可以用（遲滯、跳太遠） */
  private acceptable(side: 'left' | 'right', c: PoseHand, unit: number, W: number, H: number): boolean {
    if (!c.found) return false;
    const prev = this.hands[side];
    if (!prev) {
      // 新出現：看得清楚、離邊緣有一點距離
      const mx = W * HAND_ENTER_MARGIN;
      const my = H * HAND_ENTER_MARGIN;
      return c.v >= VISIBLE && c.wx >= mx && c.wx <= W - mx && c.wy >= my && c.wy <= H - my;
    }
    // 追蹤中：手腕還在畫面裡（看得到的程度已經過 VISIBLE_KEEP）
    if (c.wx < 0 || c.wx > W || c.wy < 0 || c.wy > H) return false;
    if (c.v < VISIBLE && Math.hypot(c.wx - prev.wx, c.wy - prev.wy) > HAND_JUMP_FACES * unit) return false;
    return true;
  }

  private update<T extends PoseHand>(side: 'left' | 'right', c: T, ok: boolean): T {
    let h = this.hands[side];
    if (ok) {
      const ox = c.x - c.wx;
      const oy = c.y - c.wy;
      if (!h) h = this.hands[side] = { x: c.x, y: c.y, wx: c.wx, wy: c.wy, ox, oy, active: c.active, misses: 0 };
      else {
        h.ox += (ox - h.ox) * HAND_OFFSET_SMOOTH;
        h.oy += (oy - h.oy) * HAND_OFFSET_SMOOTH;
        h.wx = c.wx;
        h.wy = c.wy;
        h.x = c.wx + h.ox;
        h.y = c.wy + h.oy;
        h.active = c.active;
        h.misses = 0;
      }
    } else if (h && ++h.misses > HAND_GRACE_FRAMES) {
      h = this.hands[side] = null;
    }
    if (!h) return { ...c, found: false, active: false };
    return { ...c, found: true, active: h.active, x: h.x, y: h.y, wx: h.wx, wy: h.wy };
  }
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
