/**
 * 點頭、搖頭：頭頂（上下）、頭的位置（左右）在短時間內來回擺動（純函式，不用 opencv）。
 * 剪影找到的頭，classic、model 都一樣。距離用肩寬 S。
 *
 * 和其他動作分開：
 * - 低頭閃躲（duck）、傾斜（lean）只往一個方向移動、而且移動得多（超過 headShakeMax）
 * - 點頭要上下來回 headShakeCrossings 次，左右幾乎不動；搖頭相反
 */
import type { CamKitThresholds } from './types';

interface HeadSample {
  t: number;
  top: number;
  hx: number;
}

/** 點頭、搖頭之後，頭要停下來這麼久（秒）才能再算下一次：一直點頭只算一次 */
const STILL_TIME = 0.4;

/**
 * 一串數字來回穿越中位數的次數（離中位數 margin 以內不算換邊）。
 * 用中位數：手經過頭的旁邊時頭的位置只往一邊偏一下（大部分時間在原位，中位數就是原位），不會被當成來回擺動
 * @returns 穿越次數與範圍（最大 - 最小）
 */
export function swings(values: readonly number[], margin: number): { crossings: number; range: number } {
  if (!values.length) return { crossings: 0, range: 0 };
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    min = Math.min(min, v);
    max = Math.max(max, v);
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted[sorted.length >> 1];
  let side = 0;
  let crossings = 0;
  for (const v of values) {
    const now = v > mid + margin ? 1 : v < mid - margin ? -1 : side;
    if (side && now !== side) crossings++;
    side = now;
  }
  return { crossings, range: max - min };
}

export class HeadGesture {
  private track: HeadSample[] = [];
  /** 剛算過一次，等頭停下來 */
  private waiting = false;

  constructor(private readonly th: () => CamKitThresholds) {}

  reset(): void {
    this.track = [];
    this.waiting = false;
  }

  /**
   * @param t 時間（秒）
   * @param top 頭頂 y（像素）
   * @param hx 頭的位置 x（像素）
   * @param S 肩寬（像素）
   * @returns 'nod'、'shake' 或 null
   */
  push(t: number, top: number, hx: number, S: number): 'nod' | 'shake' | null {
    const th = this.th();
    const track = this.track;
    track.push({ t, top, hx });
    while (track.length && track[0].t < t - th.headShakeTime) track.shift();
    const margin = (th.headShakeMin * S) / 2;
    if (this.waiting) {
      const recent = track.filter((p) => p.t >= t - STILL_TIME);
      const still =
        track[0].t <= t - STILL_TIME &&
        swings(
          recent.map((p) => p.top),
          margin,
        ).range <
          th.headShakeMin * S &&
        swings(
          recent.map((p) => p.hx),
          margin,
        ).range <
          th.headShakeMin * S;
      if (!still) return null;
      this.waiting = false;
      this.track = recent;
      return null;
    }
    if (track.length < 6) return null;
    const v = swings(
      track.map((p) => p.top),
      margin,
    );
    const h = swings(
      track.map((p) => p.hx),
      margin,
    );
    const ok = (a: { range: number }) => a.range >= th.headShakeMin * S && a.range <= th.headShakeMax * S;
    let g: 'nod' | 'shake' | null = null;
    if (v.crossings >= th.headShakeCrossings && ok(v) && h.range < v.range * 0.6) g = 'nod';
    else if (h.crossings >= th.headShakeCrossings && ok(h) && v.range < h.range * 0.6) g = 'shake';
    if (g) this.waiting = true;
    return g;
  }
}
