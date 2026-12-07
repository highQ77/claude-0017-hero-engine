/**
 * 揮手與滑動：前後格相減的移動區域 → 軌跡 → 手勢（純函式，不用 opencv）。
 * 照 kinect-gesture-half 的第 4 步：滑動要「像一隻手」（上下窄、左右不散），
 * 坐進來、傾斜、離開時變的是身體或頭的邊緣（上下很長），兩手同時動時左右很散，都不算。
 */
import type { CamGesture, CamKitThresholds } from './types';

/** 一格的移動區域（像素，處理解析度）；面積不在範圍內時不給 */
export interface MotionSample {
  /** 面積（像素數） */
  area: number;
  /** 重心 */
  x: number;
  y: number;
  /** 左右、上下的分散程度（標準差 √(mu20/m00)、√(mu02/m00)） */
  sx: number;
  sy: number;
}

interface TrackPoint {
  t: number;
  x: number;
  y: number;
  sx: number;
  sy: number;
  high: boolean;
}

/** 揮手：左右判斷的緩衝（480 寬時 8 像素） */
const WAVE_MARGIN = 8 / 480;
/** 換成另一個東西在動：重心一格跳超過畫面寬的比例 */
const JUMP = 0.12;
/** 手勢之後的冷卻（秒） */
const GESTURE_COOLDOWN = 1;
/**
 * 滑動的上下移動最多是左右移動的幾倍（斜率）。
 * 手從桌上舉起來準備滑動時，前後格相減的重心會從手肘斜斜移到手（往旁邊、往上），
 * 上下移動的絕對值不大（不到 swipeVertical），處理次數少時常被當成反方向的滑動；真的滑動幾乎是水平的
 */
const SWIPE_SLOPE = 0.2;
/** 面積上限與重心跳動的門檻是在每秒 30 格時定的 */
const BASE_RATE = 30;

/** 移動軌跡 → 手勢 */
export class MotionTracker {
  private track: TrackPoint[] = [];
  private cool = 0;

  /**
   * @param th 門檻
   * @param rate 每秒處理幾格：格數少時兩格之間手移動得比較遠，前後格相減的面積與重心的跳動跟著放大
   */
  constructor(
    private readonly th: () => CamKitThresholds,
    private readonly rate: () => number = () => BASE_RATE,
  ) {}

  /** 兩格之間的時間是每秒 30 格時的幾倍（至少 1） */
  private get stretch(): number {
    return Math.max(1, BASE_RATE / Math.max(1, this.rate()));
  }

  reset(): void {
    this.track = [];
    this.cool = 0;
  }

  /** 移動區域的面積是否像一隻手（太小是雜訊，太大是整個人在動） */
  areaOk(area: number, W: number, H: number): boolean {
    const th = this.th();
    return area > th.handMinArea * W * H && area < th.handMaxArea * this.stretch * W * H;
  }

  /**
   * @param t 時間（秒）
   * @param s 這一格的移動區域（面積不在範圍內時 null）
   * @param W 處理的寬
   * @param H 處理的高
   * @returns 偵測到的手勢與位置（像素），沒有時 null
   */
  push(t: number, s: MotionSample | null, W: number, H: number): { gesture: CamGesture; x: number; y: number } | null {
    const th = this.th();
    const track = this.track;
    if (s) {
      const prev = track[track.length - 1];
      if (prev && Math.hypot(s.x - prev.x, s.y - prev.y) > JUMP * this.stretch * W) track.length = 0;
      track.push({ t, x: s.x, y: s.y, sx: s.sx, sy: s.sy, high: s.y < H * th.waveRegion });
    }
    while (track.length && track[0].t < t - th.waveTime) track.shift();
    if (t <= this.cool || track.length <= 5) return null;

    const recent = track.filter((p) => p.t > t - th.swipeTime);
    const first = recent[0];
    const last = recent[recent.length - 1];
    const dx = recent.length > 2 ? last.x - first.x : 0;
    const dy = recent.length > 2 ? Math.abs(last.y - first.y) : 0;
    let same = 0;
    for (let i = 1; i < recent.length; i++) if ((recent[i].x - recent[i - 1].x) * dx > 0) same++;
    const steady = recent.length > 3 && same >= th.swipeSteady * (recent.length - 1);
    const avg = (k: 'sx' | 'sy') => recent.reduce((a, p) => a + p[k], 0) / Math.max(1, recent.length);
    const handLike = avg('sy') < th.handSpreadY * H && avg('sx') < th.handSpreadX * W;

    const mid = track.reduce((a, p) => a + p.x, 0) / track.length;
    let side = 0;
    let crossings = 0;
    for (const p of track) {
      // 揮手要一直在頭頂附近
      if (!p.high) {
        side = 0;
        crossings = 0;
        continue;
      }
      const m = WAVE_MARGIN * W;
      const now = p.x > mid + m ? 1 : p.x < mid - m ? -1 : side;
      if (side && now !== side) crossings++;
      side = now;
    }

    let gesture: CamGesture | null = null;
    let x = 0;
    let y = 0;
    const flat = dy < th.swipeVertical * H && dy <= SWIPE_SLOPE * Math.abs(dx);
    if (Math.abs(dx) > th.swipeDistance * W && flat && steady && handLike) {
      gesture = dx < 0 ? 'swipeLeft' : 'swipeRight';
      x = (first.x + last.x) / 2;
      y = (first.y + last.y) / 2;
    } else if (crossings >= th.waveCrossings) {
      gesture = 'wave';
      x = mid;
      y = track.reduce((a, p) => a + p.y, 0) / track.length;
    }
    if (!gesture) return null;
    this.cool = t + GESTURE_COOLDOWN;
    this.track = [];
    return { gesture, x, y };
  }
}
