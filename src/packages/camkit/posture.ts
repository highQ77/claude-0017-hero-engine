/**
 * 姿勢：和坐好時的基準比較（純函式，不用 opencv）。門檻用肩寬 S 表示；左右以玩家為準。
 * 照 kinect-gesture-half 的第 3 步。
 */
import { Streak } from './streak';
import type { CamKitThresholds, CamPose } from './types';
import type { PxBaseline, PxBody } from './upperBody';

/**
 * 這一格的姿勢（還沒經過 holdTime 確認）。依優先順序：張開雙臂、舉雙手、舉單手、低頭、傾斜、坐好
 * @param b 這一格的身體（像素）
 * @param base 基準（像素）
 * @param th 門檻
 * @param mirror 畫面是否鏡像（鏡像時畫面右邊是玩家的右手）
 */
export function classifyPose(b: PxBody, base: PxBaseline, th: CamKitThresholds, mirror: boolean): CamPose {
  const S = base.w;
  const upL = b.leftTop < b.top - th.raise * S;
  const upR = b.rightTop < b.top - th.raise * S;
  const shift = b.hx - base.hx;
  if (b.box.width > th.armsOpen * S) return 'armsOpen';
  if (upL && upR) return 'raiseBoth';
  // 畫面右邊是玩家的哪一手：鏡像時是右手
  if (upL || upR) return upR === mirror ? 'raiseRight' : 'raiseLeft';
  if (b.top - base.top > th.duck * S) return 'duck';
  if (Math.abs(shift) > th.lean * S) return shift > 0 === mirror ? 'leanRight' : 'leanLeft';
  return 'neutral';
}

/**
 * 傾斜量 -1～1：頭的位置偏移 ÷ 0.4 個肩寬，往玩家的右邊為正
 * @param hx 頭的位置（像素）
 * @param base 基準（像素）
 * @param mirror 畫面是否鏡像
 */
export function leanAmount(hx: number, base: PxBaseline, mirror: boolean): number {
  const v = (hx - base.hx) / (0.4 * base.w);
  const signed = mirror ? v : -v;
  return Math.max(-1, Math.min(1, signed)) || 0;
}

/** 確認姿勢至少要幾格（處理次數很低時，一兩格的雜訊不會被確認） */
const MIN_HOLD_FRAMES = 2;

/** 同一個姿勢連續 holdTime 秒（至少 2 格）才確認（避免轉換途中閃過別的姿勢） */
export class PoseFilter {
  /** 確認的姿勢 */
  confirmed: CamPose = 'none';
  private candidate: CamPose = 'none';
  private readonly streak = new Streak();

  /**
   * @param now 這一格的姿勢
   * @param holdTime 要連續幾秒
   * @param dt 這一格代表的時間（秒）
   * @returns 確認的姿勢改變時傳回 [新的, 之前的]，沒改變時 null
   */
  push(now: CamPose, holdTime: number, dt: number): [CamPose, CamPose] | null {
    if (now !== this.candidate) {
      this.candidate = now;
      this.streak.reset();
    }
    this.streak.push(true, dt);
    if (this.streak.reached(holdTime, MIN_HOLD_FRAMES) && now !== this.confirmed) {
      const previous = this.confirmed;
      this.confirmed = now;
      return [now, previous];
    }
    return null;
  }

  /**
   * 立刻改成某個姿勢（人離開時回到 none）
   * @returns 有改變時傳回 [新的, 之前的]
   */
  force(pose: CamPose): [CamPose, CamPose] | null {
    this.candidate = pose;
    this.streak.reset();
    if (pose === this.confirmed) return null;
    const previous = this.confirmed;
    this.confirmed = pose;
    return [pose, previous];
  }
}
