/**
 * 只用手部模型找手（cam.handsOnly）：不看身體模型，手部模型在整個畫面看到的手就是 cam.hands。
 *
 * 身體模型的手腕在手橫過身體、擋到臉時常常看不清楚或認錯（手臂遮住臉時連人都找不到），
 * 手就會停在舊的位置、再跳到新的位置。只看手部模型就沒有這個問題，代價是：
 * - 左右：手部模型的標籤不可靠（手背、握拳時常標反），所以靠「離這隻手預測的位置近」延續；
 *   兩隻手都剛出現時照畫面的左右（鏡像時玩家的左手在畫面左邊）
 * - 手部模型偶爾漏看一兩格（揮太快、影像模糊）：HANDS_ONLY_HOLD 秒內照速度推算位置，不會閃一下不見
 * - 沒有肩膀可以比，手都算舉起來（active）
 */
import type { PresenceHand } from './pose';

type Side = 'left' | 'right';

/** 手部模型這麼久（秒）沒看到就算不在 */
const HANDS_ONLY_HOLD = 0.25;
/** 沒看到的時候照速度往前推，最多推這麼久（秒）；之後停在那裡 */
const HANDS_ONLY_PREDICT_MAX = 0.1;
/** 新看到的手離預測的位置幾個單位（臉寬）以內，才算同一隻手（每秒 20 格、揮很快時一格約移動 1.5 個臉寬） */
const HANDS_ONLY_REACH = 4;
/** 速度的平滑：新量到的速度佔多少 */
const HANDS_ONLY_VELOCITY_GAIN = 0.6;
/** 速度上限（臉寬／秒）：一格量錯時不會推到很遠的地方 */
const HANDS_ONLY_MAX_SPEED = 40;

interface Track {
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** 最後一次看到的時間（秒） */
  t: number;
}

/** 一隻手（像素） */
export interface HandsOnlyHand {
  found: boolean;
  x: number;
  y: number;
}

export class HandsOnlyTracker {
  private readonly tracks: Record<Side, Track | null> = { left: null, right: null };

  /** 重新開始（開關 handsOnly、沒有人時） */
  reset(): void {
    this.tracks.left = this.tracks.right = null;
  }

  /** 這隻手現在應該在哪裡（照速度推算）；太久沒看到時 null */
  private predict(side: Side, now: number): { x: number; y: number } | null {
    const k = this.tracks[side];
    if (!k || now - k.t > HANDS_ONLY_HOLD) return null;
    const dt = Math.min(Math.max(0, now - k.t), HANDS_ONLY_PREDICT_MAX);
    return { x: k.x + k.vx * dt, y: k.y + k.vy * dt };
  }

  /**
   * @param hands 手部模型這一格看到的手（collectHands 整理過；像素）；沒有新結果時 null
   * @param now 現在（秒）
   * @param unit 距離的單位（臉寬，像素）
   * @returns 玩家的左右手（像素）
   */
  push(
    hands: readonly PresenceHand[] | null,
    now: number,
    unit: number,
  ): { left: HandsOnlyHand; right: HandsOnlyHand } {
    if (hands && hands.length > 0) this.assign(hands, now, unit);
    const out = (side: Side): HandsOnlyHand => {
      const p = this.predict(side, now);
      if (!p) {
        this.tracks[side] = null;
        return { found: false, x: 0, y: 0 };
      }
      return { found: true, x: p.x, y: p.y };
    };
    return { left: out('left'), right: out('right') };
  }

  /** 看到的手分給左右 */
  private assign(hands: readonly PresenceHand[], now: number, unit: number): void {
    const reach = HANDS_ONLY_REACH * unit;
    const pred = { left: this.predict('left', now), right: this.predict('right', now) };
    // 離預測的位置多遠（0～1；太遠是 Infinity）；這一邊沒有在追蹤的手時 null
    const near = (h: PresenceHand, side: Side): number | null => {
      const p = pred[side];
      if (!p) return null;
      const d = Math.hypot(h.x - p.x, h.y - p.y) / reach;
      return d <= 1 ? d : Number.POSITIVE_INFINITY;
    };
    const assigned: Partial<Record<Side, PresenceHand>> = {};
    if (hands.length >= 2) {
      const [a, b] = hands;
      // 每一種分法的代價：有預測的邊看距離，沒有的邊看畫面左右（左手在左邊）
      const cost = (l: PresenceHand, r: PresenceHand): number => {
        const cl = near(l, 'left');
        const cr = near(r, 'right');
        const order = l.x <= r.x ? 0 : 0.5;
        const term = (c: number | null) => (c === null ? 0 : Number.isFinite(c) ? c : 3);
        return term(cl) + term(cr) + (cl === null || cr === null ? order : 0);
      };
      const [l, r] = cost(a, b) <= cost(b, a) ? [a, b] : [b, a];
      assigned.left = l;
      assigned.right = r;
    } else {
      const [h] = hands;
      const cl = near(h, 'left');
      const cr = near(h, 'right');
      const fin = (c: number | null) => c !== null && Number.isFinite(c);
      if (fin(cl) || fin(cr)) {
        // 接著追蹤中的手：離預測的位置近的那一隻
        assigned[fin(cl) && (!fin(cr) || cl! <= cr!) ? 'left' : 'right'] = h;
      } else if (cl === null && cr === null) {
        // 兩邊都沒有手：照標籤
        assigned[h.labelSide] = h;
      } else if (cl === null || cr === null) {
        // 一邊在追蹤（但離太遠）、一邊沒有：是另一隻手剛出現
        assigned[cl === null ? 'left' : 'right'] = h;
      } else {
        // 兩邊都在追蹤、都離太遠（漏看了好幾格）：給比較近的那一邊
        const dl = Math.hypot(h.x - pred.left!.x, h.y - pred.left!.y);
        const dr = Math.hypot(h.x - pred.right!.x, h.y - pred.right!.y);
        assigned[dl <= dr ? 'left' : 'right'] = h;
      }
    }
    for (const side of ['left', 'right'] as const) {
      const h = assigned[side];
      if (h) this.seen(side, h, now, unit);
    }
  }

  /** 這一邊看到了：更新位置與速度 */
  private seen(side: Side, h: PresenceHand, now: number, unit: number): void {
    const k = this.tracks[side];
    const dt = k ? now - k.t : 0;
    if (!k || dt <= 0 || dt > HANDS_ONLY_HOLD) {
      this.tracks[side] = { x: h.x, y: h.y, vx: 0, vy: 0, t: now };
      return;
    }
    let vx = k.vx + ((h.x - k.x) / dt - k.vx) * HANDS_ONLY_VELOCITY_GAIN;
    let vy = k.vy + ((h.y - k.y) / dt - k.vy) * HANDS_ONLY_VELOCITY_GAIN;
    const speed = Math.hypot(vx, vy);
    const max = HANDS_ONLY_MAX_SPEED * unit;
    if (speed > max) {
      vx *= max / speed;
      vy *= max / speed;
    }
    this.tracks[side] = { x: h.x, y: h.y, vx, vy, t: now };
  }
}
