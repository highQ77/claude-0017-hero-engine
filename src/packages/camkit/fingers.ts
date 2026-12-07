/**
 * 手指：手部模型的 21 個關鍵點 → 伸直的手指、手形、捏（純函式，不用 MediaPipe）。
 *
 * 關鍵點用 MediaPipe Hand 的編號：0 手腕、1～4 拇指（CMC、MCP、IP、指尖）、5～8 食指、9～12 中指、
 * 13～16 無名指、17～20 小指（指根、第二節、第三節、指尖）。座標是處理畫面的像素。
 */
import type { PosePoint } from './pose';
import { Streak } from './streak';
import type { CamFingers, CamHandShape, CamKitThresholds } from './types';

/** 手指的分析（這一格） */
export interface FingerReading {
  /** 伸直的手指：拇指、食指、中指、無名指、小指 */
  extended: [boolean, boolean, boolean, boolean, boolean];
  /** 這一格的手形 */
  shape: CamHandShape;
  /** 拇指尖和食指尖的距離 ÷ 手掌長（手腕到中指根） */
  pinchRatio: number;
  /** 手心、捏的位置（像素） */
  palm: { x: number; y: number };
  tips: { x: number; y: number };
}

const d = (a: PosePoint, b: PosePoint) => Math.hypot(a.x - b.x, a.y - b.y);
/** 手掌（手腕到中指根）在畫面上至少要畫面寬的這個比例才分析 */
const MIN_PALM = 0.03;

/**
 * 分析一隻手
 * @param lm 21 個點（像素）
 */
export function readFingers(lm: readonly PosePoint[], W = 0): FingerReading {
  const wrist = lm[0];
  const palmLen = Math.max(1, d(wrist, lm[9]));
  // 手掌在畫面上太短（手指朝著鏡頭）：分不出手指，當成其他、不算捏
  if (W && palmLen < MIN_PALM * W)
    return {
      extended: [false, false, false, false, false],
      shape: 'other',
      pinchRatio: Infinity,
      palm: { x: wrist.x, y: wrist.y },
      tips: { x: wrist.x, y: wrist.y },
    };
  // 食指到小指：指尖離手腕比第二節遠就是伸直
  const straight = (tip: number, pip: number) => d(wrist, lm[tip]) > d(wrist, lm[pip]) * 1.1;
  // 拇指：指尖離小指根比 IP 關節遠，而且離食指根夠遠（收起來時橫過手心）
  const thumb = d(lm[4], lm[17]) > d(lm[3], lm[17]) * 1.05 && d(lm[4], lm[5]) > 0.35 * palmLen;
  const ext: [boolean, boolean, boolean, boolean, boolean] = [
    thumb,
    straight(8, 6),
    straight(12, 10),
    straight(16, 14),
    straight(20, 18),
  ];
  const [t, i, m, r, p] = ext;
  let shape: CamHandShape = 'other';
  if (i && m && r && p) shape = 'open';
  else if (i && !m && !r && !p) shape = 'point';
  else if (i && m && !r && !p) shape = 'victory';
  else if (!i && !m && !r && !p) shape = t && lm[4].y < wrist.y - 0.5 * palmLen ? 'thumbsUp' : 'fist';
  const palm = {
    x: (wrist.x + lm[5].x + lm[9].x + lm[17].x) / 4,
    y: (wrist.y + lm[5].y + lm[9].y + lm[17].y) / 4,
  };
  return {
    extended: ext,
    shape,
    pinchRatio: d(lm[4], lm[8]) / palmLen,
    palm,
    tips: { x: (lm[4].x + lm[8].x) / 2, y: (lm[4].y + lm[8].y) / 2 },
  };
}

/** 手形要連續幾秒（至少 2 格）才確認 */
const SHAPE_HOLD = 0.15;
/** 放開：拇指和食指的距離要超過手掌長的這個比例（比 pinchClose 大，避免在門檻附近一直切換） */
const PINCH_OPEN = 0.4;

export const NO_FINGERS: CamFingers = Object.freeze({
  found: false,
  x: 0,
  y: 0,
  shape: 'none',
  extended: Object.freeze([false, false, false, false, false]) as unknown as CamFingers['extended'],
  count: 0,
  pinch: false,
  pinchX: 0,
  pinchY: 0,
});

/** 一隻手的手指追蹤：手形要連續一陣子才確認、捏有遲滯 */
export class FingerTracker {
  state: CamFingers = NO_FINGERS;
  private candidate: CamHandShape = 'none';
  private readonly streak = new Streak();

  constructor(private readonly th: () => CamKitThresholds) {}

  reset(): void {
    this.state = NO_FINGERS;
    this.candidate = 'none';
    this.streak.reset();
  }

  /**
   * @param lm 21 個點（像素）；看不到這隻手時 null
   * @param W 處理的寬
   * @param H 處理的高
   * @param dt 這一格代表的時間（秒）
   * @returns shape：確認的手形改變時 [新, 舊]；pinched：這一格剛捏下去
   */
  push(
    lm: readonly PosePoint[] | null,
    W: number,
    H: number,
    dt: number,
  ): { shape: [CamHandShape, CamHandShape] | null; pinched: boolean } {
    const prev = this.state;
    const r = lm && lm.length >= 21 ? readFingers(lm, W) : null;
    const now: CamHandShape = r ? r.shape : 'none';
    if (now !== this.candidate) {
      this.candidate = now;
      this.streak.reset();
    }
    this.streak.push(true, dt);
    // 手不見了馬上算 none；其他手形要連續一陣子
    const shape = now === 'none' || this.streak.reached(SHAPE_HOLD, 2) ? now : prev.shape;
    const th = this.th();
    const pinch = r ? (prev.pinch ? r.pinchRatio < PINCH_OPEN : r.pinchRatio < th.pinchClose) : false;
    this.state = r
      ? {
          found: true,
          x: r.palm.x / W,
          y: r.palm.y / H,
          shape,
          extended: r.extended,
          count: r.extended.filter(Boolean).length,
          pinch,
          pinchX: r.tips.x / W,
          pinchY: r.tips.y / H,
        }
      : { ...NO_FINGERS, shape };
    return { shape: shape !== prev.shape ? [shape, prev.shape] : null, pinched: pinch && !prev.pinch };
  }
}
