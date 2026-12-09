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
  /**
   * 玩家左右手臂的手肘與肩膀（看得清楚、在畫面裡才有；HandPresence 用手肘分左右）。
   * 模型偶爾會把兩個手腕都放在同一隻手上、或對調手腕的標籤，但手肘接在肩膀上、隔得開，很少弄錯
   */
  arms: { left: PoseArm | null; right: PoseArm | null };
  /** 臉寬（兩耳的距離；看不到時用肩寬的 0.45） */
  faceW: number;
}

/** 一隻手臂的手肘與肩膀（像素） */
export interface PoseArm {
  elbow: { x: number; y: number };
  shoulder: { x: number; y: number } | null;
  /**
   * 兩肩的距離（兩肩都看得到時；像素）：上臂朝向鏡頭時畫面上會變得很短，前臂能伸多遠改用肩寬估計（正面的肩寬不會變短）
   */
  span?: number;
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
      arms: { left: null, right: null },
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
  const arm = (elbow: number, shoulder: number): PoseArm | null => {
    const e = lm[elbow];
    if (!seen(e, W, H) || e.x < 0 || e.x > W || e.y < 0 || e.y > H) return null;
    const sh = lm[shoulder];
    return {
      elbow: { x: e.x, y: e.y },
      shoulder: seen(sh, W, H) ? { x: sh.x, y: sh.y } : null,
      ...(shoulderW > 0 ? { span: shoulderW } : {}),
    };
  };
  const armL = arm(LM.leftElbow, LM.leftShoulder);
  const armR = arm(LM.rightElbow, LM.rightShoulder);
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
    arms: mirror ? { left: armR, right: armL } : { left: armL, right: armR },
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

/** 手部模型找到的一隻手（HandPresence 用的部分；像素） */
export interface PresenceDetection {
  /** 21 個關鍵點：0 手腕、5／9／13／17 四根手指的根部 */
  landmarks: readonly PosePoint[];
  /** 模型認為是哪一隻手（模型假設畫面是鏡像的） */
  label: 'Left' | 'Right';
}

/** 手部模型多久沒看到這隻手就算不在（秒）：手揮太快、影像模糊時模型會短暫看不到，這段時間內靠身體模型 */
const PRESENCE_KEEP = 0.5;
/** 手部模型的手腕離身體模型某一邊的手腕幾個臉寬以內，算是「那一邊的手腕在這隻手上」 */
const PRESENCE_WRIST_FACES = 1;
/** 兩邊的手腕都在這隻手上時，另一邊看得到的程度要高出這麼多才扣分 */
const PRESENCE_WRIST_MARGIN = 0.1;
/** 扣多少（接在手臂上的代價是 0～1） */
const PRESENCE_WRIST_PENALTY = 0.5;
/** 兩隻手的位置近到這麼多個臉寬以內：疊在一起（dropOverlap） */
const PRESENCE_OVERLAP_FACES = 1;
/** 兩邊身體模型看得到的程度都至少這麼多：真的是兩隻手靠在一起（交叉），不拿掉 */
const PRESENCE_OVERLAP_CLEAR = 0.85;
/** 手部模型多久沒有新的結果就不用它（秒；模型太慢、卡住時改回只看身體模型，手不會全部消失） */
const PRESENCE_STALE = 1;
/** 手部模型的兩隻手，手心距離小於這麼多個臉寬：其實是同一隻手（模型偶爾把一隻手回報兩次，一左一右） */
const PRESENCE_DUPLICATE_FACES = 0.8;
/** 手腕離手肘最遠幾個「上臂長」還算接在這隻手臂上（前臂和上臂差不多長，留一點餘裕） */
const PRESENCE_FOREARM_REACH = 1.6;
/** 前臂（手肘到手腕）在畫面上最長約幾個肩寬（手伸直、和鏡頭平行時約 0.8～1 個肩寬，留一點餘裕） */
const PRESENCE_FOREARM_SPAN = 1.3;
/**
 * 前臂最長約幾個手掌長（手部模型的手腕到中指根部；前臂約 2.6 個手掌長，留一點餘裕）。
 * 手臂伸向鏡頭、橫過身體到另一邊時，手臂比身體近，畫面上的前臂比肩寬算出來的長很多（錄影：手腕離手肘 6 個臉寬）；
 * 手掌一樣近、一樣變大，用它量就接得上，手不會被當成另一隻手
 */
const PRESENCE_FOREARM_HANDS = 3.2;
/** 手部模型的手離身體模型的手腕幾個臉寬以內，才算同一隻手（沒有手肘時用手腕配對） */
const PRESENCE_MATCH_FACES = 2;
/** 身體模型的位置離手部模型看到的位置幾個臉寬以內才用身體模型的（比較平順）；太遠時（手腕跑到另一隻手上）用手部模型的 */
const PRESENCE_AGREE_FACES = 1.5;
/** 上一次看到的位置多久以內拿來幫忙配對（秒；手不會一下子跳到另一邊） */
const PRESENCE_CONTINUITY = 0.4;
/**
 * 預測：照上一次看到時的速度推算這隻手現在應該在哪裡，最多往前推這麼久（秒）。
 * 兩手交叉、快速錯身時，「離上一次的位置近」會配錯（另一隻手剛好經過），「離預測的位置近」才對
 */
const PRESENCE_PREDICT_MAX = 0.25;
/** 速度的平滑：新量到的速度佔多少（其餘是之前的速度） */
const PRESENCE_VELOCITY_GAIN = 0.6;
/** 速度上限（臉寬／秒）：一格量錯時不會預測到很遠的地方 */
const PRESENCE_MAX_SPEED = 40;
/**
 * 在手臂上、不是手（臉寬）：離手肘 PRESENCE_ELBOW_FACES 以內，或離上臂（肩膀—手肘）、前臂中段（手肘到手前面一點）
 * PRESENCE_LIMB_FACES 以內。手部模型偶爾把手肘、前臂當成手；身體模型看不到另一隻手時也常把那隻的手腕放在手臂上
 */
const PRESENCE_ELBOW_FACES = 0.8;
const PRESENCE_LIMB_FACES = 0.6;
/**
 * 手部模型看到、但那時還分不出左右的手（身體模型還沒看到手肘、手腕）保留多久（秒）：
 * 這段時間內身體模型看到了就補上，手不用等手部模型下一次看到才出現
 */
const PRESENCE_RECENT = 0.3;
/**
 * 手部模型確認過的手，之後手部模型看不到（手舉到畫面上緣、手指出了畫面、揮太快、手放在頭上）時，
 * 身體模型看得很清楚（看得到的程度 PRESENCE_TRACK_VISIBLE 以上）、位置連續（每格移動不到 PRESENCE_TRACK_STEP 個臉寬）
 * 就繼續算在，最多再 PRESENCE_TRACK 秒。放下到畫面外的手，身體模型看得到的程度會掉下來，還是很快就不在
 */
const PRESENCE_TRACK = 4;
const PRESENCE_TRACK_VISIBLE = 0.8;
const PRESENCE_TRACK_STEP = 1;
/**
 * 跟著的時候身體模型偶爾有一格亂掉（位置跳走）：這麼久（秒）以內留在原地等它回來（每格可以多移動 PRESENCE_TRACK_STEP），
 * 不會一格亂掉就不見
 */
const PRESENCE_TRACK_GAP = 0.2;

type HandSide = 'left' | 'right';
type Arms = { left: PoseArm | null; right: PoseArm | null };
const otherSide = (side: HandSide): HandSide => (side === 'left' ? 'right' : 'left');

/** 點到線段的距離 */
function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/**
 * (x, y) 在這隻手臂上（手肘、上臂、前臂中段），不是手
 * @param wrist 這隻手臂的手（身體模型的手腕）；不知道時 null（只看手肘與上臂）
 */
function onArm(x: number, y: number, arm: PoseArm, wrist: { x: number; y: number } | null, unit: number): boolean {
  const { elbow, shoulder } = arm;
  if (Math.hypot(x - elbow.x, y - elbow.y) < PRESENCE_ELBOW_FACES * unit) return true;
  const limb = PRESENCE_LIMB_FACES * unit;
  if (shoulder && segmentDistance(x, y, shoulder.x, shoulder.y, elbow.x, elbow.y) < limb) return true;
  if (wrist) {
    // 前臂：手肘到手前面 1 個臉寬（手本身不算）
    const len = Math.hypot(wrist.x - elbow.x, wrist.y - elbow.y);
    if (len > unit) {
      const k = (len - unit) / len;
      const ex = elbow.x + (wrist.x - elbow.x) * k;
      const ey = elbow.y + (wrist.y - elbow.y) * k;
      if (segmentDistance(x, y, elbow.x, elbow.y, ex, ey) < limb) return true;
    }
  }
  return false;
}

/**
 * 手腕接在這隻手臂上的程度：0（手臂正常伸出的距離）～1（最遠）；接不上時 Infinity
 * @param palm 手掌長（手部模型看到的手；像素）：前臂最長也可以到 PRESENCE_FOREARM_HANDS 個手掌長。0 為不知道
 */
function armReach(wx: number, wy: number, arm: PoseArm, unit: number, palm = 0): number {
  const upper = arm.shoulder ? Math.hypot(arm.elbow.x - arm.shoulder.x, arm.elbow.y - arm.shoulder.y) : 0;
  // 上臂在畫面上可能很短（朝向鏡頭）：前臂最長也可以到肩寬的 PRESENCE_FOREARM_SPAN 倍；
  // 手臂比身體近（伸向鏡頭）時看手掌的大小
  const reach = Math.max(
    Math.max(upper, 1.5 * unit) * PRESENCE_FOREARM_REACH,
    (arm.span ?? 0) * PRESENCE_FOREARM_SPAN,
    palm * PRESENCE_FOREARM_HANDS,
  );
  const d = Math.hypot(wx - arm.elbow.x, wy - arm.elbow.y);
  // 手腕不會在自己的手肘上（前臂有長度）
  return d <= reach && d >= PRESENCE_ELBOW_FACES * unit ? d / reach : Number.POSITIVE_INFINITY;
}

/**
 * 這個位置可不可能是 side 這隻手：在另一隻手臂上（手肘、上臂、前臂中段）時不可能，
 * 除非這一邊的手肘看得到、手腕在前臂的長度以內（雙手交叉、手碰到另一隻手肘）；在自己的手肘、上臂上也不可能
 */
function possibleHand(
  side: HandSide,
  x: number,
  y: number,
  wx: number,
  wy: number,
  arms: Arms,
  pose: { left: PoseHand; right: PoseHand },
  unit: number,
  palm = 0,
): boolean {
  const own = arms[side];
  if (own && onArm(x, y, { elbow: own.elbow, shoulder: own.shoulder }, null, unit)) return false;
  const o = otherSide(side);
  const other = arms[o];
  if (!other) return true;
  const ow = pose[o].found ? { x: pose[o].wx, y: pose[o].wy } : null;
  if (!onArm(x, y, other, ow, unit)) return true;
  return own !== null && Number.isFinite(armReach(wx, wy, own, unit, palm));
}

/** 手部模型的一隻手（整理過；像素） */
export interface PresenceHand {
  wx: number;
  wy: number;
  /** 手心：手腕與四根手指根部的平均 */
  x: number;
  y: number;
  /** 模型的標籤換成玩家的左右 */
  labelSide: HandSide;
  /** 手掌長：手腕到中指根部（像素；離鏡頭越近越大） */
  palm: number;
}

/**
 * 用手部模型確認手真的在畫面裡（detector: 'model' 加 handCheck: true；用在 HandStabilizer 之後）。
 * 身體模型看不到手時（放下到畫面外、被身體擋住）還是會猜一個手腕的位置，也常把兩個手腕都放到看得到的那隻手上；
 * 手部模型只在影像裡真的有手時才回報，但偶爾把一隻手回報兩次（一左一右），左右標籤也不可靠（手背、握拳時常標反）。
 * - 有沒有手：手部模型看到才算出現；PRESENCE_KEEP 秒都沒看到就不在（身體模型還有位置也不算）
 * - 同一隻手回報兩次：合成一隻
 * - 左右：看手接在哪一隻手臂上（手腕離哪一邊的手肘近、在前臂的長度以內）；手肘看不到時用身體模型的手腕，
 *   都沒有時只延續剛剛在附近看到的手（新的手要等身體模型也看到）。再加上和上一次位置的連續性（手不會一下子跳到另一邊）
 * - 在手臂上的「手」（手部模型把手肘、前臂當成手；身體模型把看不到的那隻手腕放在另一隻手臂上）：不算
 * - 位置：身體模型的位置和手部模型看到的對得上時用身體模型的（每一格都有、比較平順），對不上時用手部模型的
 * - 手部模型 PRESENCE_STALE 秒沒有新結果（太慢、卡住）：直接用身體模型的結果
 */
export class HandPresence {
  /** 手部模型最後一次看到這隻手的時間（秒）與位置 */
  private readonly seen: Record<HandSide, { t: number; hand: PresenceHand } | null> = { left: null, right: null };
  private freshAt = -Infinity;
  /** 手部模型最近一次的結果（合併重複後） */
  private recent: { t: number; hands: PresenceHand[] } | null = null;
  /** 手部模型確認過、接著由身體模型跟著的位置（每格更新） */
  private readonly track: Record<HandSide, { x: number; y: number; t: number } | null> = { left: null, right: null };
  /** 兩顆球疊在一起時拿掉的那一邊（dropOverlap；分開後清掉） */
  private overlapDrop: HandSide | null = null;
  /** 上一格的結果（身體模型亂掉一格時沿用） */
  private lastOut: { left: PoseHand; right: PoseHand } | null = null;
  /** 每隻手的位置與速度（手部模型看到、配給這一邊時更新；像素、像素／秒） */
  private readonly motion: Record<HandSide, { x: number; y: number; vx: number; vy: number; t: number } | null> = {
    left: null,
    right: null,
  };

  /** 重新開始（沒有人、換偵測方式時） */
  reset(): void {
    this.seen.left = this.seen.right = null;
    this.freshAt = -Infinity;
    this.recent = null;
    this.track.left = this.track.right = null;
    this.motion.left = this.motion.right = null;
    this.lastOut = null;
    this.overlapDrop = null;
  }

  /** 這隻手現在應該在哪裡（照速度推算）；太久沒看到時 null */
  private predict(side: HandSide, now: number): { x: number; y: number } | null {
    const m = this.motion[side];
    if (!m || now - m.t > PRESENCE_CONTINUITY) return null;
    const dt = Math.min(Math.max(0, now - m.t), PRESENCE_PREDICT_MAX);
    return { x: m.x + m.vx * dt, y: m.y + m.vy * dt };
  }

  /** 手部模型看到、配給這一邊：更新位置與速度 */
  private moved(side: HandSide, h: PresenceHand, t: number, unit: number): void {
    const m = this.motion[side];
    // 比目前記的還舊（之前看到、現在才補上的）：不動
    if (m && t <= m.t) return;
    const dt = m ? t - m.t : 0;
    if (!m || dt > PRESENCE_PREDICT_MAX) {
      this.motion[side] = { x: h.x, y: h.y, vx: 0, vy: 0, t };
      return;
    }
    let vx = m.vx + ((h.x - m.x) / dt - m.vx) * PRESENCE_VELOCITY_GAIN;
    let vy = m.vy + ((h.y - m.y) / dt - m.vy) * PRESENCE_VELOCITY_GAIN;
    const speed = Math.hypot(vx, vy);
    const max = PRESENCE_MAX_SPEED * unit;
    if (speed > max) {
      vx *= max / speed;
      vy *= max / speed;
    }
    this.motion[side] = { x: h.x, y: h.y, vx, vy, t };
  }

  /**
   * @param left 玩家的左手（HandStabilizer 之後）
   * @param right 玩家的右手
   * @param arms 玩家左右手臂的手肘與肩膀（poseHands 的 arms）
   * @param detections 手部模型這一格的結果；沒有新結果時 null（用之前看到的時間判斷）
   * @param now 現在（秒）
   * @param faceW 臉寬（像素；0 為不知道，用畫面寬的 0.1）
   * @param W 畫面寬
   * @param mirror 畫面有沒有鏡像（手部模型的標籤假設畫面是鏡像的）
   * @param unreliable 這一格身體模型的結果不可信（整個骨架亂掉一格：肩寬突然差很多、左右手肘對調）：
   *   不判斷，兩隻手留在上一格的位置；手部模型這一格的結果先留著，下一格再配
   */
  push<T extends PoseHand>(
    left: T,
    right: T,
    arms: { left: PoseArm | null; right: PoseArm | null },
    detections: readonly PresenceDetection[] | null,
    now: number,
    faceW: number,
    W: number,
    mirror: boolean,
    unreliable = false,
  ): { left: T; right: T } {
    if (detections) this.freshAt = now;
    const unit = faceW > 0 ? faceW : W * 0.1;
    if (unreliable && this.lastOut) {
      const hands = detections ? collectHands(detections, unit, mirror) : [];
      if (hands.length > 0) this.recent = { t: now, hands };
      return { left: { ...left, ...this.lastOut.left }, right: { ...right, ...this.lastOut.right } };
    }
    // 身體模型的手腕放在另一隻手臂上（另一隻手看不到時常這樣猜）：不算，也不拿來配對
    const raw = { left, right };
    const keep = (side: HandSide): T => {
      const h = raw[side];
      return h.found && !possibleHand(side, h.x, h.y, h.wx, h.wy, arms, raw, unit)
        ? { ...h, found: false, active: false }
        : h;
    };
    const pose = { left: keep('left'), right: keep('right') };
    // 手部模型太久沒有結果：只用身體模型
    if (now - this.freshAt > PRESENCE_STALE) return pose;
    const hands = detections ? collectHands(detections, unit, mirror) : [];
    if (hands.length > 0) {
      this.recent = { t: now, hands };
      this.observe(pose, arms, hands, now, now, unit);
    } else if (this.recent && now - this.recent.t <= PRESENCE_RECENT) {
      // 這一格沒有看到手（手部模型常漏一兩格）或沒有新結果：剛剛看到、那時分不出左右的手，
      // 現在身體模型看到了就補上（照那時看到的時間）
      this.observe(pose, arms, this.recent.hands, this.recent.t, now, unit);
    }

    const out = (side: HandSide): T => {
      const h = pose[side];
      const s = this.seen[side];
      // 跟著的位置太久沒更新（身體模型亂掉超過 PRESENCE_TRACK_GAP 秒）就不算
      const track = this.track[side] && now - this.track[side]!.t <= PRESENCE_TRACK_GAP ? this.track[side] : null;
      if (!s) {
        this.track[side] = null;
        return { ...h, found: false, active: false };
      }
      if (now - s.t > PRESENCE_KEEP) {
        // 手部模型一陣子沒看到：身體模型看得很清楚、從確認過的位置連續跟過來的，繼續算在
        if (!track || now - s.t > PRESENCE_TRACK) {
          this.track[side] = null;
          return { ...h, found: false, active: false };
        }
        // 每格最多移動 PRESENCE_TRACK_STEP 個臉寬（中間亂掉過幾格時多一半）
        const step = PRESENCE_TRACK_STEP * unit * (now - track.t > 0.05 ? 1.5 : 1);
        const clear = h.found && h.v >= PRESENCE_TRACK_VISIBLE;
        if (clear && Math.hypot(h.x - track.x, h.y - track.y) <= step) {
          this.track[side] = { x: h.x, y: h.y, t: now };
          return h;
        }
        // 身體模型看得很清楚、只是位置跳走（一格亂掉）：留在原地等它回來。看不清楚（手放下到畫面外）：不見
        if (clear) return { ...h, found: true, x: track.x, y: track.y };
        this.track[side] = null;
        return { ...h, found: false, active: false };
      }
      // 身體模型的位置和手部模型看到的對得上：用身體模型的（平順）；對不上（手腕跑到另一隻手上、猜錯）：用手部模型的。
      // 比對的位置：這一格手部模型剛看到的；不是剛看到的（手部模型漏看，手可能已經移動了）用上一格身體模型跟著的位置
      const ref = s.t < now && track ? track : s.hand;
      if (h.found && Math.hypot(h.x - ref.x, h.y - ref.y) <= PRESENCE_AGREE_FACES * unit) {
        this.track[side] = { x: h.x, y: h.y, t: now };
        return h;
      }
      const active = h.found ? h.active : arms[side]?.shoulder ? s.hand.y < arms[side]!.shoulder!.y + unit : true;
      return { ...h, found: true, active, x: s.hand.x, y: s.hand.y, wx: s.hand.wx, wy: s.hand.wy };
    };
    const result = { left: out('left'), right: out('right') };
    this.dropOverlap(result, now, unit);
    this.lastOut = result;
    return result;
  }

  /**
   * 兩顆球疊在同一隻手上：手部模型在那裡只看到一隻手、而且有一邊身體模型看得不夠清楚時，只留看得清楚的那一邊。
   * 一隻手放下、在畫面外時，身體模型常把那隻手的手腕猜在舉起來的手上（看得到的程度 0.6～0.8）。
   * 兩手真的交叉、靠在一起時兩邊都看得很清楚（接近 1），不會拿掉。拿掉哪一邊記下來，疊著的期間不換邊（不會閃）
   */
  private dropOverlap(result: { left: PoseHand; right: PoseHand }, now: number, unit: number): void {
    const { left: l, right: r } = result;
    if (!l.found || !r.found || Math.hypot(l.x - r.x, l.y - r.y) > PRESENCE_OVERLAP_FACES * unit) {
      this.overlapDrop = null;
      return;
    }
    const mx = (l.x + r.x) / 2;
    const my = (l.y + r.y) / 2;
    const recent = this.recent && now - this.recent.t <= PRESENCE_RECENT ? this.recent.hands : [];
    const seenThere = recent.filter((h) => Math.hypot(h.x - mx, h.y - my) <= PRESENCE_AGREE_FACES * unit).length;
    if (seenThere >= 2 || Math.min(l.v, r.v) >= PRESENCE_OVERLAP_CLEAR) {
      this.overlapDrop = null;
      return;
    }
    if (!this.overlapDrop) {
      // 看得比較不清楚的那一邊；一樣時拿掉手部模型比較久沒確認的那一邊
      const seenAt = (side: HandSide) => this.seen[side]?.t ?? Number.NEGATIVE_INFINITY;
      this.overlapDrop =
        l.v !== r.v ? (l.v < r.v ? 'left' : 'right') : seenAt('left') < seenAt('right') ? 'left' : 'right';
    }
    const side = this.overlapDrop;
    result[side] = { ...result[side], found: false, active: false };
  }

  /**
   * 手部模型看到的手分左右，記下看到的時間與位置
   * @param seenHands 手部模型的手（collectHands；不會被改）
   * @param t 手部模型看到的時間
   * @param now 現在（t 之前看到、現在才補上時 t < now：只補還沒有的那一邊）
   */
  private observe(
    pose: { left: PoseHand; right: PoseHand },
    arms: Arms,
    seenHands: readonly PresenceHand[],
    t: number,
    now: number,
    unit: number,
  ): void {
    const hands = seenHands.slice();
    const fillOnly = t < now;
    // 兩隻「手」接在同一隻手臂上、和手肘排成一直線：近的那一隻是前臂（手剛舉起來時模型常這樣），只留遠的
    if (hands.length === 2) {
      for (const side of ['left', 'right'] as const) {
        const arm = arms[side];
        if (!arm || hands.length < 2) continue;
        const [a, b] = hands;
        const da = Math.hypot(a.x - arm.elbow.x, a.y - arm.elbow.y);
        const db = Math.hypot(b.x - arm.elbow.x, b.y - arm.elbow.y);
        const [near, far] = da < db ? [a, b] : [b, a];
        // 近的那一隻接得上另一隻手臂：是另一隻手（雙手交叉、碰到手肘），不是前臂
        const other = arms[otherSide(side)];
        if (other && Number.isFinite(armReach(near.wx, near.wy, other, unit, near.palm))) continue;
        // 遠的那一隻要真的是這隻手臂的手（接在另一隻手臂上比較順時不是）
        const farHere = armReach(far.wx, far.wy, arm, unit, far.palm);
        if (!Number.isFinite(farHere) || (other && armReach(far.wx, far.wy, other, unit, far.palm) < farHere)) continue;
        if (segmentDistance(near.x, near.y, arm.elbow.x, arm.elbow.y, far.x, far.y) < PRESENCE_LIMB_FACES * unit)
          hands.splice(hands.indexOf(near), 1);
      }
    }
    if (hands.length === 0) return;

    // 這隻手屬於哪一邊的代價（越小越像；Infinity 是不可能）
    const cost = (h: PresenceHand, side: HandSide): number => {
      // 在手臂上（手肘、前臂被當成手）：不是這隻手
      if (!possibleHand(side, h.x, h.y, h.wx, h.wy, arms, pose, unit, h.palm)) return Number.POSITIVE_INFINITY;
      let c: number;
      const arm = arms[side];
      if (arm) {
        // 接在這隻手臂上：手腕離手肘在前臂的長度以內（上臂長當作前臂長；看不到肩膀時用 1.5 個臉寬）
        c = armReach(h.wx, h.wy, arm, unit, h.palm);
        // 身體模型另一邊的手腕就在這隻手上，這一邊的手腕不在、或也在但看得比較不清楚：多半是另一隻手。
        // 一隻手放下、看不到時，身體模型常把那隻手臂的手肘亂放（前臂的長度剛好也接得上舉起來的手），
        // 手腕也常猜在舉起來的手上，但看得到的程度比較低（錄影：手舉過頭、另一隻手在畫面外，0.5～0.6 比 0.7～0.9）
        const claim = (s: HandSide) =>
          pose[s].found && Math.hypot(h.wx - pose[s].wx, h.wy - pose[s].wy) <= PRESENCE_WRIST_FACES * unit
            ? pose[s].v
            : Number.NEGATIVE_INFINITY;
        if (claim(otherSide(side)) > claim(side) + PRESENCE_WRIST_MARGIN) c += PRESENCE_WRIST_PENALTY;
      } else if (pose[side].found) {
        // 沒有手肘：用身體模型的手腕
        const d = Math.hypot(h.wx - pose[side].wx, h.wy - pose[side].wy);
        c = d <= PRESENCE_MATCH_FACES * unit ? d / (PRESENCE_MATCH_FACES * unit) : Number.POSITIVE_INFINITY;
        // 兩個手腕都在同一隻手上時兩邊一樣近：用手部模型的標籤分（只是小小的加減，不夠決定時才有用）
        if (h.labelSide !== side) c += 0.15;
      } else {
        // 身體模型什麼都沒有，只有手部模型的標籤：手剛進畫面時模型常把前臂也當成一隻手、標籤也常錯，
        // 所以只用來延續剛剛在附近看到的手，不讓新的手出現（等身體模型看到手肘或手腕，通常晚一兩格）
        const p = this.predict(side, now);
        const near = p && Math.hypot(h.x - p.x, h.y - p.y) <= PRESENCE_AGREE_FACES * unit;
        c = near ? 0.6 + (h.labelSide === side ? 0 : 0.15) : Number.POSITIVE_INFINITY;
      }
      // 連續性：離這隻手「現在應該在的位置」（照速度推算）近的，比較可能是同一隻
      const p = this.predict(side, now);
      if (p) c += 0.5 * Math.min(2, Math.hypot(h.x - p.x, h.y - p.y) / (2 * unit));
      return c;
    };

    // 一隻手：放到代價小的那一邊；兩隻手：兩種分法選總代價小的
    const assign: Partial<Record<HandSide, PresenceHand>> = {};
    if (hands.length === 1) {
      const [h] = hands;
      const cl = cost(h, 'left');
      const cr = cost(h, 'right');
      if (Number.isFinite(Math.min(cl, cr))) assign[cl <= cr ? 'left' : 'right'] = h;
    } else {
      const [a, b] = hands;
      const sum = (x: number, y: number) => (Number.isFinite(x) ? x : 10) + (Number.isFinite(y) ? y : 10);
      const ab = [cost(a, 'left'), cost(b, 'right')];
      const ba = [cost(b, 'left'), cost(a, 'right')];
      const [l, r, cs] = sum(ab[0], ab[1]) <= sum(ba[0], ba[1]) ? [a, b, ab] : [b, a, ba];
      if (Number.isFinite(cs[0])) assign.left = l;
      if (Number.isFinite(cs[1])) assign.right = r;
    }
    for (const side of ['left', 'right'] as const) {
      const h = assign[side];
      if (!h) continue;
      if (fillOnly) {
        // 補上：這一邊從那時起已經有了、或這隻手已經給了另一邊，就不動
        const mine = this.seen[side];
        const other = this.seen[otherSide(side)];
        if ((mine && mine.t >= t) || (other && other.t === t && other.hand === h)) continue;
      }
      this.seen[side] = { t, hand: h };
      this.moved(side, h, t, unit);
    }
  }
}

/** 手部模型的結果整理成手（像素）：手心、標籤換成玩家的左右；同一隻手回報兩次（手心太近）的合成一隻，最多兩隻 */
export function collectHands(detections: readonly PresenceDetection[], unit: number, mirror: boolean): PresenceHand[] {
  const hands: PresenceHand[] = [];
  for (const d of detections) {
    const lm = d.landmarks;
    if (!lm[0]) continue;
    const palm = [0, 5, 9, 13, 17].map((i) => lm[i]).filter(Boolean);
    const h: PresenceHand = {
      wx: lm[0].x,
      wy: lm[0].y,
      x: palm.reduce((s, p) => s + p.x, 0) / palm.length,
      y: palm.reduce((s, p) => s + p.y, 0) / palm.length,
      labelSide: (d.label === 'Left') === mirror ? 'left' : 'right',
      palm: lm[9] ? Math.hypot(lm[9].x - lm[0].x, lm[9].y - lm[0].y) : 0,
    };
    if (hands.some((o) => Math.hypot(o.x - h.x, o.y - h.y) < PRESENCE_DUPLICATE_FACES * unit)) continue;
    hands.push(h);
    if (hands.length === 2) break;
  }
  return hands;
}

/** 手部模型要看的範圍（像素，正方形）：中心與邊長 */
export interface FocusRegion {
  x: number;
  y: number;
  size: number;
}

/** 手部模型看的範圍：有手腕時邊長幾個臉寬（手的長度約 1.3 個臉寬，留餘裕給手在動、上一格的位置） */
const FOCUS_WRIST_FACES = 3.2;
/** 只知道手腕、不知道手肘時（方向不知道）：大一點 */
const FOCUS_WRIST_ONLY_FACES = 3.8;
/** 只有手肘時：手大概在手肘往外一個前臂的地方，範圍再大一點 */
const FOCUS_ELBOW_FACES = 4.6;

/**
 * handFocus：每隻手要給手部模型看的範圍（下一格用；像素）。手在手腕往手指的方向，範圍中心從手腕往外推一點；
 * 手腕不可信（接不上自己的手肘：身體模型把它放到另一隻手上）或看不到時，從手肘順著上臂的方向推估；都沒有時 null
 * @param hands 這一格決定的手（HandPresence 之後；找到的優先）
 * @param weak 身體模型的手（低門檻：剛出現、還沒確認的手也要看）
 * @param arms 手肘與肩膀
 * @param faceW 臉寬（0 為不知道）
 * @param W 畫面寬
 */
export function handFocusRegions(
  hands: { left: PoseHand; right: PoseHand },
  weak: { left: PoseHand; right: PoseHand },
  arms: { left: PoseArm | null; right: PoseArm | null },
  faceW: number,
  W: number,
): Record<'left' | 'right', FocusRegion | null> {
  const unit = faceW > 0 ? faceW : W * 0.1;
  const region = (side: 'left' | 'right'): FocusRegion | null => {
    const arm = arms[side];
    const ok = (h: PoseHand) => h.found && (!arm || Number.isFinite(armReach(h.wx, h.wy, arm, unit)));
    const h = ok(hands[side]) ? hands[side] : ok(weak[side]) ? weak[side] : null;
    if (h) {
      if (!arm) return { x: h.wx, y: h.wy, size: FOCUS_WRIST_ONLY_FACES * unit };
      const dx = h.wx - arm.elbow.x;
      const dy = h.wy - arm.elbow.y;
      const len = Math.hypot(dx, dy) || 1;
      return { x: h.wx + (dx / len) * 0.6 * unit, y: h.wy + (dy / len) * 0.6 * unit, size: FOCUS_WRIST_FACES * unit };
    }
    if (!arm) return null;
    // 只有手肘：手在手肘順著上臂往外約一個前臂（看不到肩膀時當作往上）
    let dx = 0;
    let dy = -1;
    let reach = 1.5 * unit;
    if (arm.shoulder) {
      const ux = arm.elbow.x - arm.shoulder.x;
      const uy = arm.elbow.y - arm.shoulder.y;
      const ul = Math.hypot(ux, uy);
      if (ul > 0) {
        dx = ux / ul;
        dy = uy / ul;
        reach = Math.max(reach, ul);
      }
    }
    return { x: arm.elbow.x + dx * reach, y: arm.elbow.y + dy * reach, size: FOCUS_ELBOW_FACES * unit };
  };
  return { left: region('left'), right: region('right') };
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
