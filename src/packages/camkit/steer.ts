/**
 * 雙手方向盤與出拳（純函式，不用 opencv）。座標是處理解析度的像素。
 */
import type { PunchPoint } from './pose';
import { Streak } from './streak';
import type { CamKitThresholds } from './types';

/** 一隻手（像素）：玩家的左手或右手 */
export interface WheelHand {
  found: boolean;
  x: number;
  y: number;
}

/** 方向盤：兩隻手像握著方向盤要維持多久才算（秒） */
const STEER_HOLD = 0.2;
/** 方向盤的平滑（每格往新角度移動的比例） */
const STEER_SMOOTH = 0.5;

/**
 * 雙手方向盤：兩隻手都在胸前（頭頂往下 0.3～1.1 個肩寬）、兩手中間在身體前面、距離 0.45～1.6 個肩寬，
 * 兩手連線的角度就是方向盤轉的角度（往玩家的右邊轉為正：玩家的右手往下）
 */
export class SteerTracker {
  private readonly hold = new Streak();
  private angle = 0;
  /** 雙手像握著方向盤 */
  steering = false;
  /** -1～1 */
  steer = 0;

  constructor(private readonly th: () => CamKitThresholds) {}

  reset(): void {
    this.hold.reset();
    this.angle = 0;
    this.steering = false;
    this.steer = 0;
  }

  /**
   * @param left 玩家的左手
   * @param right 玩家的右手
   * @param mirror 畫面有沒有鏡像（鏡像時玩家的右手在畫面右邊）
   * @param top 坐好時的頭頂（像素）
   * @param hx 頭的位置 x（像素）
   * @param S 肩寬（像素）
   * @param dt 這一格代表的時間（秒）
   * @param inFront 兩隻手都在肩膀前面（model 有前後；摸肩膀時手和肩膀差不多一樣遠）；classic 不知道，給 true
   */
  push(
    left: WheelHand,
    right: WheelHand,
    mirror: boolean,
    top: number,
    hx: number,
    S: number,
    dt: number,
    inFront = true,
  ): void {
    let on = false;
    let angle = 0;
    if (left.found && right.found && inFront) {
      const chest = (h: WheelHand) => h.y > top + 0.3 * S && h.y < top + 1.1 * S;
      const centered = Math.abs((left.x + right.x) / 2 - hx) < 0.35 * S;
      const d = Math.hypot(right.x - left.x, right.y - left.y);
      // 從玩家的左手指向右手；沒有鏡像時畫面左右相反
      const dx = mirror ? right.x - left.x : left.x - right.x;
      angle = Math.atan2(right.y - left.y, dx);
      on =
        chest(left) &&
        chest(right) &&
        centered &&
        d > 0.45 * S &&
        d < 1.6 * S &&
        Math.abs(angle) < (70 * Math.PI) / 180;
    }
    this.hold.push(on, dt);
    this.steering = this.hold.reached(STEER_HOLD, 2);
    if (this.steering) {
      this.angle += (angle - this.angle) * STEER_SMOOTH;
      const full = (Math.max(1, this.th().steerAngle) * Math.PI) / 180;
      this.steer = Math.max(-1, Math.min(1, this.angle / full)) || 0;
    } else {
      this.angle = angle;
      this.steer = 0;
    }
  }
}

/** 出拳：看最近幾秒的手腕前後 */
const PUNCH_WINDOW = 0.3;
/** 出拳之後同一隻手的冷卻（秒） */
const PUNCH_COOLDOWN = 0.5;

/**
 * 出拳（只有 detector: 'model'：要手腕的前後）：0.3 秒內手腕往鏡頭移動超過 punchDepth 個肩寬，
 * 而且最後手在肩膀正前方、差不多和肩膀一樣高、離肩膀超過一個肩寬（手臂往前伸直）。
 * 放下手時手腕也會往前（桌子比肩膀靠近鏡頭），但最後在肩膀下面，不算
 */
export class PunchDetector {
  private track: { left: { t: number; z: number }[]; right: { t: number; z: number }[] } = { left: [], right: [] };
  private cool = { left: -Infinity, right: -Infinity };

  constructor(private readonly th: () => CamKitThresholds) {}

  reset(): void {
    this.track = { left: [], right: [] };
  }

  /**
   * @param t 時間（秒）
   * @param hands 玩家的左右手腕（看不到時 null）
   * @param sW 兩肩的距離（像素）
   * @returns 出拳的手與位置（像素），沒有時 null
   */
  push(
    t: number,
    hands: { left: PunchPoint | null; right: PunchPoint | null },
    sW: number,
  ): { hand: 'left' | 'right'; x: number; y: number } | null {
    const th = this.th();
    let hit: { hand: 'left' | 'right'; x: number; y: number } | null = null;
    for (const side of ['left', 'right'] as const) {
      const p = hands[side];
      const track = this.track[side];
      if (!p || !sW) {
        track.length = 0;
        continue;
      }
      track.push({ t, z: p.z });
      while (track.length && track[0].t < t - PUNCH_WINDOW) track.shift();
      const far = Math.max(...track.map((q) => q.z));
      const forward =
        far - p.z > th.punchDepth * sW &&
        p.z < p.sz - sW &&
        Math.abs(p.x - p.sx) < 0.8 * sW &&
        Math.abs(p.y - p.sy) < 0.6 * sW;
      if (forward && t >= this.cool[side] && !hit) {
        hit = { hand: side, x: p.x, y: p.y };
        this.cool[side] = t + PUNCH_COOLDOWN;
        track.length = 0;
      }
    }
    return hit;
  }
}
