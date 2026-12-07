/**
 * 手的游標：剪影裡的膚色區塊 → 認出臉 → 推算畫面右側的肩膀 → 離肩膀最遠的膚色點就是手（純函式，不用 opencv）。
 * 照 kinect-gesture-half 的第 6 步。座標是處理解析度的像素。
 * 另外分別追蹤畫面左、右兩側的手：臉左邊的膚色區塊離左肩最遠的點、臉右邊的離右肩最遠的點
 * （兩隻手交叉到另一側時會對調）。
 */
import type { CamKitThresholds } from './types';

/** 一個膚色區塊（vision.ts 從遮罩找出來） */
export interface SkinBlob {
  area: number;
  /** 重心 */
  x: number;
  y: number;
  /** 外框 */
  r: { x: number; y: number; width: number; height: number };
  /** 輪廓點 [x0, y0, x1, y1, …] */
  pts: ArrayLike<number>;
}

/** 這一格找到的手（像素） */
export interface HandResult {
  found: boolean;
  active: boolean;
  x: number;
  y: number;
  face: { x: number; y: number } | null;
  /** 臉寬（平滑後） */
  faceW: number;
  shoulder: { x: number; y: number } | null;
  /** 畫面左、右兩側的手（像素，平滑後） */
  sides: { left: SideHand; right: SideHand };
}

/** 畫面一側的手（像素） */
export interface SideHand {
  found: boolean;
  /** 手舉到肩膀附近以上 */
  active: boolean;
  x: number;
  y: number;
  /** 這一側膚色最上面的點（像素；方向盤用：手在胸前時，離肩膀最遠的點是手肘，最上面的點才是手） */
  top?: { x: number; y: number };
}

const NO_SIDE: SideHand = { found: false, active: false, x: 0, y: 0 };

/** 區塊裡離 from 最遠的輪廓點，附近 0.5 個臉寬內的點平均（手心，比單一點穩定） */
function palm(blobs: readonly SkinBlob[], from: { x: number; y: number }, fw: number): { x: number; y: number } | null {
  let best: { x: number; y: number; blob: SkinBlob } | null = null;
  let bestD = 0;
  for (const b of blobs) {
    for (let i = 0; i < b.pts.length; i += 2) {
      const d = Math.hypot(b.pts[i] - from.x, b.pts[i + 1] - from.y);
      if (d > bestD) {
        bestD = d;
        best = { x: b.pts[i], y: b.pts[i + 1], blob: b };
      }
    }
  }
  if (!best) return null;
  let sx = 0;
  let sy = 0;
  let n = 0;
  const pts = best.blob.pts;
  for (let i = 0; i < pts.length; i += 2) {
    if (Math.hypot(pts[i] - best.x, pts[i + 1] - best.y) < 0.5 * fw) {
      sx += pts[i];
      sy += pts[i + 1];
      n++;
    }
  }
  return n ? { x: sx / n, y: sy / n } : { x: best.x, y: best.y };
}

/** 臉寬的初始猜測（480 寬時 60 像素） */
const FACE_W0 = 60 / 480;
/** 臉這幾格沒看到還沿用上一格的位置 */
const FACE_MISSES = 15;
/** 游標的平滑（每格往新位置移動的比例） */
const SMOOTH = 0.5;

/** 臉追蹤＋找手；游標平滑 */
export class HandTracker {
  private face: { x: number; y: number; misses: number } | null = null;
  private faceW = 0;
  /** 平滑後的游標（像素）；沒找過手時 null */
  cursor: { x: number; y: number } | null = null;
  /** 平滑後的左、右手（像素） */
  private side: { left: { x: number; y: number } | null; right: { x: number; y: number } | null } = {
    left: null,
    right: null,
  };

  constructor(private readonly th: () => CamKitThresholds) {}

  reset(): void {
    this.face = null;
    this.faceW = 0;
    this.cursor = null;
    this.side = { left: null, right: null };
  }

  /** 畫面一側的手：臉這一側的膚色區塊（臉、正下方的脖子除外）離這一側肩膀最遠的點 */
  private sideHand(
    which: 'left' | 'right',
    list: readonly SkinBlob[],
    face: SkinBlob | null,
    fc: { x: number; y: number },
    fw: number,
    H: number,
  ): SideHand {
    const dir = which === 'right' ? 1 : -1;
    const shoulder = { x: fc.x + dir * 0.85 * fw, y: fc.y + 0.95 * fw };
    const blobs = list.filter(
      (b) => b !== face && Math.hypot(b.x - fc.x, b.y - fc.y) >= 0.3 * fw && (b.x - fc.x) * dir > 0.45 * fw,
    );
    const p = palm(blobs, shoulder, fw);
    if (!p) {
      this.side[which] = null;
      return NO_SIDE;
    }
    const c = this.side[which];
    const s = c ? { x: c.x + (p.x - c.x) * SMOOTH, y: c.y + (p.y - c.y) * SMOOTH } : p;
    this.side[which] = s;
    // 最上面的點：不看碰到畫面底邊的區塊（放在桌上的前臂：手在畫面外）
    let top: { x: number; y: number } | undefined;
    for (const b of blobs)
      for (let i = 0; i < b.pts.length && b.r.y + b.r.height < H - 2; i += 2)
        if (!top || b.pts[i + 1] < top.y) top = { x: b.pts[i], y: b.pts[i + 1] };
    return { found: true, active: p.y < shoulder.y + this.th().activeBelowShoulder * fw, x: s.x, y: s.y, top };
  }

  /**
   * @param list 這一格的膚色區塊（已經只留剪影裡面的）
   * @param W 處理的寬
   * @param H 處理的高
   * @param head 剪影找到的頭（頭頂的中間，像素）：有的話臉選最靠近它的圓形膚色區塊，
   *   不會黏在放在桌上的手（沒有時沿用上一格的臉、或選最上面的）
   */
  update(list: readonly SkinBlob[], W: number, H: number, head?: { x: number; y: number }): HandResult {
    const none = (): HandResult => ({
      found: false,
      active: false,
      x: 0,
      y: 0,
      face: this.face,
      faceW: this.faceW,
      shoulder: null,
      sides: { left: NO_SIDE, right: NO_SIDE },
    });
    if (!list.length) {
      this.face = null;
      this.side = { left: null, right: null };
      return none();
    }
    const th = this.th();
    // 臉：夠大、接近圓形的膚色區塊；有上一格的臉就選最近的，沒有就選最上面的
    const minFace = th.faceMinArea * W * H;
    const round = list.filter((b) => b.area > minFace && b.r.width / b.r.height > 0.55 && b.r.width / b.r.height < 1.8);
    const face = this.face;
    const score = (b: SkinBlob) =>
      head ? Math.hypot(b.x - head.x, b.r.y - head.y) : face ? Math.hypot(b.x - face.x, b.y - face.y) : b.y;
    let f = round.length ? round.reduce((a, b) => (score(b) < score(a) ? b : a)) : null;
    if (f && head && Math.hypot(f.x - head.x, f.r.y - head.y) > 2 * (this.faceW || FACE_W0 * W)) f = null;
    else if (f && !head && face && Math.hypot(f.x - face.x, f.y - face.y) > 3 * (this.faceW || FACE_W0 * W)) f = null;
    if (f) {
      this.faceW = this.faceW ? this.faceW * 0.9 + f.r.width * 0.1 : f.r.width;
      this.face = { x: f.x, y: f.y, misses: 0 };
    } else if (face && ++face.misses < FACE_MISSES) {
      // 這一格沒看到圓形的臉（手擋到臉、和臉黏在一起），沿用上一格的位置
    } else {
      this.face = null;
      this.side = { left: null, right: null };
      return none();
    }
    const fc = this.face!;
    const fw = this.faceW;
    // 畫面右側的肩膀（鏡像時是玩家的右肩）
    const shoulder = { x: fc.x + 0.85 * fw, y: fc.y + 0.95 * fw };
    const sides = {
      left: this.sideHand('left', list, f, fc, fw, H),
      right: this.sideHand('right', list, f, fc, fw, H),
    };

    // 其他膚色區塊中，離肩膀最遠、而且不在畫面左半身的點就是游標手
    let best: { x: number; y: number; blob: SkinBlob } | null = null;
    let bestD = 0;
    for (const b of list) {
      if (b === f || Math.hypot(b.x - fc.x, b.y - fc.y) < 0.3 * fw || b.x < fc.x - 0.3 * fw) continue;
      for (let i = 0; i < b.pts.length; i += 2) {
        const d = Math.hypot(b.pts[i] - shoulder.x, b.pts[i + 1] - shoulder.y);
        if (d > bestD) {
          bestD = d;
          best = { x: b.pts[i], y: b.pts[i + 1], blob: b };
        }
      }
    }
    if (!best) return { ...none(), face: fc, shoulder, sides };

    // 手心：最遠點附近 0.5 個臉寬內的輪廓點平均，比單一點穩定
    let sx = 0;
    let sy = 0;
    let n = 0;
    const pts = best.blob.pts;
    for (let i = 0; i < pts.length; i += 2) {
      if (Math.hypot(pts[i] - best.x, pts[i + 1] - best.y) < 0.5 * fw) {
        sx += pts[i];
        sy += pts[i + 1];
        n++;
      }
    }
    const hx = n ? sx / n : best.x;
    const hy = n ? sy / n : best.y;
    const c = this.cursor;
    this.cursor = c ? { x: c.x + (hx - c.x) * SMOOTH, y: c.y + (hy - c.y) * SMOOTH } : { x: hx, y: hy };
    return {
      found: true,
      // 坐著時手放在桌上，前臂會出現在畫面底部：手舉到肩膀附近以上才啟用游標
      active: hy < shoulder.y + th.activeBelowShoulder * fw,
      x: this.cursor.x,
      y: this.cursor.y,
      face: fc,
      faceW: fw,
      shoulder,
      sides,
    };
  }
}
