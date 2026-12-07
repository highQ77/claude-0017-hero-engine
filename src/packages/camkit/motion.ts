/**
 * 揮手與滑動：前後格相減的移動區域 → 軌跡 → 手勢（純函式，不用 opencv）。
 * 照 kinect-gesture-half 的第 4 步：滑動要「像一隻手」（上下窄、左右不散），
 * 坐進來、傾斜、離開時變的是身體或頭的邊緣（上下很長），兩手同時動時左右很散，都不算。
 *
 * 往上滑、往下滑、斜劈看「一筆」：連續在動的一段（停下來 STROKE_GAP 秒就結束），結束時看起點與終點。
 * 舉手、放下手也是上下的一筆，靠起點、終點分開：
 * - 往上滑：從胸前（不是桌上）開始，停在頭頂上方。舉手是從桌上開始
 * - 往下滑：從頭頂附近開始，停在胸前（不是桌上）。放下手是停在桌上
 * - 斜劈：從頭頂上方開始往斜下方揮，左右也移動很多、很快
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

/** 一筆的結束：多久沒有移動（秒；處理次數少時至少 1.6 格） */
const STROKE_GAP = 0.15;
/** 上下滑動：一筆最多幾秒（慢慢把手移上去、移下來不算） */
const VERTICAL_TIME = 0.4;
/** 臉的正前方：離頭的位置幾個 S 以內 */
const FACE_FRONT = 0.15;
/** 移動區域的下緣（重心 + 2 個上下分散）到了畫面底部的這個比例：手是從桌上來、或放到桌上去 */
const DESK = 0.95;

/** 身體的參考（像素）：坐好時的頭頂、肩寬 */
export interface BodyRef {
  top: number;
  S: number;
  /** 這一格頭的位置 x（揮手不算頭的移動：點頭、搖頭） */
  hx?: number;
}

/** 偵測到的手勢（像素）；斜劈有方向（單位向量） */
export interface MotionGesture {
  gesture: CamGesture;
  x: number;
  y: number;
  direction?: { x: number; y: number };
}

interface TrackPoint {
  t: number;
  x: number;
  y: number;
  sx: number;
  sy: number;
  high: boolean;
  /** 這一格看到的手（像素；一筆的起點、終點用） */
  hands?: readonly { x: number; y: number }[];
  /** 移動區域太大（快速揮動的中間幾格）：只用位置，不算「像一隻手」 */
  big?: boolean;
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
  private stroke: TrackPoint[] = [];
  /** 最後一次有東西在動（秒） */
  private lastMove = -Infinity;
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
    this.stroke = [];
    this.lastMove = -Infinity;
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
   * @param ref 坐好時的頭頂與肩寬（往上滑、往下滑、斜劈用；沒有時不偵測這三個）
   * @param moving 有東西在動（s 是 null 但移動的面積太大時也是 true：快速揮動時中間幾格常常太大，一筆不中斷）
   * @param hands 這一格看到的手（像素）：往上滑要從看得到的手開始、往下滑要停在看得到的手（手從桌上舉起來、放回桌上不算）
   * @param raw 這一格的移動區域（面積不在範圍內也給）：一筆的位置用，快速揮動時開頭、結尾才不會少掉
   * @returns 偵測到的手勢與位置（像素），沒有時 null
   */
  push(
    t: number,
    s: MotionSample | null,
    W: number,
    H: number,
    ref?: BodyRef | null,
    moving = !!s,
    hands?: readonly { x: number; y: number }[],
    raw?: MotionSample | null,
  ): MotionGesture | null {
    const th = this.th();
    const track = this.track;
    // 一筆：停下來就結束
    const gap = Math.max(STROKE_GAP, 1.6 / Math.max(1, this.rate()));
    if (moving || s) this.lastMove = t;
    let ended: TrackPoint[] | null = null;
    if (this.stroke.length && t - this.lastMove > gap) {
      ended = this.stroke;
      this.stroke = [];
    }
    if (s) {
      const prev = track[track.length - 1];
      if (prev && Math.hypot(s.x - prev.x, s.y - prev.y) > JUMP * this.stretch * W) track.length = 0;
      // 在頭的範圍裡的移動（點頭、搖頭）不算揮手
      const onHead = ref?.hx !== undefined && Math.abs(s.x - ref.hx) < th.headSide * ref.S;
      const p = { t, x: s.x, y: s.y, sx: s.sx, sy: s.sy, high: s.y < H * th.waveRegion && !onHead, hands };
      track.push(p);
      this.stroke.push(p);
    } else if (raw && moving) {
      this.stroke.push({ t, x: raw.x, y: raw.y, sx: raw.sx, sy: raw.sy, high: false, hands, big: true });
    }
    while (track.length && track[0].t < t - th.waveTime) track.shift();
    if (t <= this.cool) return null;
    const g = this.swipeOrWave(t, W, H) ?? (ended && ref ? this.strokeGesture(ended, W, H, ref, hands) : null);
    if (!g) return null;
    this.cool = t + GESTURE_COOLDOWN;
    this.track = [];
    this.stroke = [];
    return g;
  }

  /** 往上滑、往下滑、斜劈：看結束的一筆 */
  /**
   * 一筆結束時看是不是往上、往下滑或斜劈
   * @param now 一筆結束（停下來一陣子）時看到的手：往下滑要停在胸前；手一路放回桌上時，一筆可能在半路就斷掉（處理次數少），這時手已經不在終點
   */
  private strokeGesture(
    stroke: readonly TrackPoint[],
    W: number,
    H: number,
    ref: BodyRef,
    now?: readonly { x: number; y: number }[],
  ): MotionGesture | null {
    if (stroke.length < 3) return null;
    const th = this.th();
    const avg = (pts: readonly TrackPoint[], k: 'x' | 'y' | 'sx' | 'sy') =>
      pts.reduce((a, p) => a + p[k], 0) / pts.length;
    // 起點、終點：點夠多時取前後兩格的平均（比較穩）；處理次數少、只有幾格時取端點（平均會讓距離變短）
    const ends = stroke.length >= 6 ? 2 : 1;
    const head = stroke.slice(0, ends);
    const tail = stroke.slice(-ends);
    const first = { x: avg(head, 'x'), y: avg(head, 'y') };
    const last = { x: avg(tail, 'x'), y: avg(tail, 'y') };
    const dur = stroke[stroke.length - 1].t - stroke[0].t;
    const dx = last.x - first.x;
    const dy = last.y - first.y;
    // 像一隻手：左右不散（兩手同時動時重心在中間、左右很散）；太大的幾格不算
    const normal = stroke.filter((p) => !p.big);
    if (!normal.length || avg(normal, 'sx') > th.handSpreadX * 1.5 * W) return null;
    const { top, S } = ref;
    const mid = { x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 };
    // 手從桌上舉起來、放回桌上：起點（終點）附近沒有舉在胸前以上的手
    const handAt = (p: TrackPoint, at: { x: number; y: number }) =>
      p.hands
        ? p.hands.some((h) => h.y < ref.top + 1.1 * S && Math.abs(h.x - at.x) < 0.6 * S)
        : avg([p], 'y') + 2 * avg([p], 'sy') < DESK * H;
    const fromDesk = !handAt(stroke[0], first);
    const toDesk = !handAt(now ? { ...stroke[stroke.length - 1], hands: now } : stroke[stroke.length - 1], last);
    // 在臉的正前方上下移動（摸頭、雙手一起放下）不算滑動：滑動的手在肩膀前面
    const inFront = ref.hx !== undefined && Math.abs(mid.x - ref.hx) < FACE_FRONT * S;
    if (
      !inFront &&
      Math.abs(dy) > th.swipeUpDistance * H &&
      Math.abs(dx) <= 0.5 * Math.abs(dy) &&
      dur <= VERTICAL_TIME
    ) {
      if (dy < 0 && !fromDesk && first.y < top + S && last.y < top + 0.25 * S) return { gesture: 'swipeUp', ...mid };
      if (dy > 0 && !toDesk && first.y < top + 0.25 * S && last.y > top + 0.3 * S && last.y < top + S)
        return { gesture: 'swipeDown', ...mid };
    }
    const slope = dy / Math.max(1, Math.abs(dx));
    if (
      dy > 0.15 * H &&
      Math.abs(dx) > th.slashDistance * W &&
      slope > 0.4 &&
      slope < 2.5 &&
      dur <= th.slashTime &&
      first.y < top &&
      last.y < top + 1.3 * S
    ) {
      const len = Math.hypot(dx, dy);
      return { gesture: 'slash', ...mid, direction: { x: dx / len, y: dy / len } };
    }
    return null;
  }

  /** 左右滑動、揮手：看最近的軌跡 */
  private swipeOrWave(t: number, W: number, H: number): MotionGesture | null {
    const th = this.th();
    const track = this.track;
    if (track.length <= 5) return null;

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
    return gesture ? { gesture, x, y } : null;
  }
}
