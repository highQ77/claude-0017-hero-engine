/**
 * 拍手：兩隻手先分開，很快合在一起（純函式，不用 opencv）。座標是處理解析度的像素，距離用肩寬 S。
 *
 * 合在一起有兩種樣子：
 * - 兩隻手都還看得到，距離很近
 * - 兩隻手碰在一起後和手臂、身體的膚色連成一塊，左右手都找不到了：這時看剛才兩手中間的那一點有沒有被膚色蓋住
 */
import type { CamKitThresholds } from './types';

/** 一隻手（像素） */
export interface ClapHand {
  found: boolean;
  x: number;
  y: number;
}

/** 這一格的輸入 */
export interface ClapInput {
  left: ClapHand;
  right: ClapHand;
  /** 這一格所有膚色區塊的外框（包含臉：手碰在一起時常和臉、脖子連成一塊） */
  skin: readonly { x: number; y: number; width: number; height: number }[];
  /** 肩寬（像素） */
  S: number;
  /** 畫面的高（像素）：貼著畫面底邊的手是放在桌上，不算 */
  H: number;
}

/** 拍手之後多久才能再算下一次（秒） */
const CLAP_COOLDOWN = 0.25;

export class ClapDetector {
  /** 最近一次兩手分開：時間與兩手中間 */
  private apart: { t: number; x: number; y: number } | null = null;
  private until = -Infinity;

  constructor(private readonly th: () => CamKitThresholds) {}

  reset(): void {
    this.apart = null;
    this.until = -Infinity;
  }

  /**
   * @param t 現在的時間（秒）
   * @returns 拍手時兩手合起來的位置（像素）；沒有拍手時 null
   */
  push(t: number, input: ClapInput): { x: number; y: number } | null {
    const th = this.th();
    const { left: l, right: r, S, H } = input;
    const up = (h: ClapHand) => h.found && h.y < H * 0.92;
    if (l.found && r.found) {
      const d = Math.hypot(l.x - r.x, l.y - r.y);
      if (d > th.clapOpen * S && up(l) && up(r)) {
        this.apart = { t, x: (l.x + r.x) / 2, y: (l.y + r.y) / 2 };
        return null;
      }
      if (d < th.clapClose * S) return this.fire(t, (l.x + r.x) / 2, (l.y + r.y) / 2);
      return null;
    }
    // 左右手都找不到：剛才兩手中間被膚色蓋住，就是合在一起了
    const a = this.apart;
    if (
      !l.found &&
      !r.found &&
      a &&
      input.skin.some((b) => a.x >= b.x && a.x <= b.x + b.width && a.y >= b.y && a.y <= b.y + b.height)
    )
      return this.fire(t, a.x, a.y);
    return null;
  }

  private fire(t: number, x: number, y: number): { x: number; y: number } | null {
    const a = this.apart;
    if (!a || t - a.t > this.th().clapTime || t < this.until) return null;
    this.apart = null; // 要再分開一次才算下一下
    this.until = t + CLAP_COOLDOWN;
    return { x, y };
  }
}
