/**
 * 半身：從「最大區塊」的遮罩找頭頂、頭的位置、頭兩側的最高點，坐好時記下基準（純函式與狀態，不用 opencv）。
 * 座標是處理解析度的像素（W×H）；門檻用肩寬 S 表示。
 * 照 kinect-gesture-half 的 createUpperBody。
 */
import { Streak } from './streak';
import type { CamAnchor, CamKitThresholds } from './types';

/** 外框（像素） */
export interface PxBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 坐好時的基準（像素） */
export interface PxBaseline {
  /** 頭頂 y */
  top: number;
  /** 頭的位置 x */
  hx: number;
  /** 肩寬 S（外框寬） */
  w: number;
  /** 頭的寬度（前後靠的基準） */
  headW: number;
  /** 胸口的寬度（前後靠的基準） */
  torsoW: number;
}

/** 一格的量測結果（像素） */
export interface PxBody {
  box: PxBox;
  top: number;
  hx: number;
  /** 頭的範圍（左右各幾個像素） */
  half: number;
  /** 頭兩側的最高點（沒有時是 H） */
  leftTop: number;
  rightTop: number;
  /** 頭的寬度（頭頂往下 0.12～0.25 個 S，頭的位置左右連著的剪影）；量不到時 0 */
  headW: number;
  /** 胸口的寬度（頭頂往下 0.9～1 個 S，頭的位置左右連著的剪影）；量不到時 0 */
  torsoW: number;
  /** 頭的中心 x：頭的寬度那幾列的中點（只看連著頭的剪影，手經過頭的旁邊不會影響；搖頭用） */
  headCx: number;
  /** 畫面的寬（外框碰到左右邊：手伸出畫面） */
  frameW: number;
  seated: boolean;
}

/** UpperBody.update 的結果 */
export interface UpperBodyResult {
  /** 有坐著的人 */
  found: boolean;
  body: PxBody | null;
  base: PxBaseline | null;
  /** 這一格剛校正 */
  calibrated: boolean;
  /** 這一格剛判定人離開（清掉基準） */
  left: boolean;
}

/** 校正時「幾乎不變」的範圍（480 寬時的像素：寬 6、頭頂 4），依處理解析度換算 */
const STABLE_W = 6 / 480;
const STABLE_TOP = 4 / 480;

/**
 * 在遮罩的某個水平範圍裡，從 y0 往下找第一個有剪影的列
 * @returns 列號；沒有時是 H
 */
export function topIn(mask: Uint8Array, W: number, H: number, x0: number, x1: number, y0 = 0): number {
  const a = Math.max(0, Math.round(x0));
  const b = Math.min(W - 1, Math.round(x1));
  for (let y = Math.max(0, y0); y < H; y++) {
    const row = y * W;
    for (let x = a; x <= b; x++) if (mask[row + x]) return y;
  }
  return H;
}

/** 校正至少要坐好不動幾格、判定離開至少要看不到人幾格（處理次數很低時不會一兩格就決定） */
const MIN_CALIBRATE_FRAMES = 5;
const MIN_LEAVE_FRAMES = 3;

/**
 * 頭的寬度：頭頂往下 0.12～0.25 個 S 的每一列，從頭的位置往左右數連著的剪影，取平均。
 * 靠近鏡頭時頭變大（往前靠），離遠時變小（往後仰）；舉起的手在頭旁邊、沒有連著，不會算進去
 * @returns 像素；量不到時 0
 */
export function headWidth(
  mask: Uint8Array,
  W: number,
  H: number,
  hx: number,
  top: number,
  S: number,
  from = 0.12,
  to = 0.25,
): number {
  return headRun(mask, W, H, hx, top, S, from, to).width;
}

/**
 * 頭（或胸口）那幾列、從頭的位置往左右連著的剪影：平均寬度與中點
 * @returns 像素；量不到時寬度 0、中點是 hx
 */
export function headRun(
  mask: Uint8Array,
  W: number,
  H: number,
  hx: number,
  top: number,
  S: number,
  from = 0.12,
  to = 0.25,
): { width: number; center: number } {
  const x = Math.round(hx);
  if (x < 0 || x >= W) return { width: 0, center: hx };
  let sum = 0;
  let mid = 0;
  let n = 0;
  for (let y = Math.round(top + from * S); y <= Math.round(top + to * S) && y < H; y++) {
    const row = y * W;
    if (y < 0 || !mask[row + x]) continue;
    let a = x;
    let b = x;
    while (a > 0 && mask[row + a - 1]) a--;
    while (b < W - 1 && mask[row + b + 1]) b++;
    // 碰到畫面左右邊（人走出畫面）：寬度被切掉，不算
    if (a === 0 || b === W - 1) continue;
    sum += b - a + 1;
    mid += (a + b) / 2;
    n++;
  }
  return n ? { width: sum / n, center: mid / n } : { width: 0, center: hx };
}

/**
 * 半身追蹤：每一格給最大區塊的遮罩（沒有區塊時給 null），算出頭與基準。
 * 狀態：基準、校正的穩定格數、上一格的頭、連續看不到人的格數。
 */
export class UpperBody {
  base: PxBaseline | null = null;
  /** 坐好不動（外框、頭頂幾乎不變）連續多久 */
  private readonly stable = new Streak();
  private prev: { w: number; top: number } | null = null;
  /** 連續多久看不到人 */
  private readonly missing = new Streak();
  private hx = 0;
  private lastTop = -1;

  constructor(private readonly th: () => CamKitThresholds) {}

  /** 重新校正：清掉基準 */
  reset(): void {
    this.base = null;
    this.prev = null;
    this.stable.reset();
    this.lastTop = -1;
  }

  /** 這一格沒有坐著的人；連續超過 leaveTime 秒（至少 3 格）沒有就清掉基準（left：之前有人，現在判定離開） */
  private lost(dt: number): UpperBodyResult {
    let left = false;
    this.missing.push(true, dt);
    const m = this.missing;
    if (m.frames > MIN_LEAVE_FRAMES && m.seconds > this.th().leaveTime + 1e-6 && (this.base || this.prev)) {
      left = true;
      this.reset();
    }
    return { found: false, body: null, base: this.base, calibrated: false, left };
  }

  /**
   * 這一格看不到人，但知道人還在（model 模式：手臂遮住臉時身體模型找不到人，手部模型還看得到手）：
   * 不算離開、不清掉基準，也不累計「不在」的時間
   */
  hold(): UpperBodyResult {
    this.missing.reset();
    return { found: false, body: null, base: this.base, calibrated: false, left: false };
  }

  /**
   * @param mask 只有最大區塊的遮罩（0／非 0），W×H；null：這一格沒有夠大的區塊
   * @param W 寬
   * @param H 高
   * @param box 區塊的外框
   * @param dt 這一格代表的時間（秒，和上一格的間隔），預設每秒 30 格
   */
  update(mask: Uint8Array | null, W: number, H: number, box: PxBox | null, dt = 1 / 30): UpperBodyResult {
    if (!mask || !box) return this.lost(dt);
    // 半身：腰以下在畫面外，剪影一定碰到底邊（沒碰到 = 有人走過、站著，不算）
    if (box.y + box.height < H - 2) return this.lost(dt);
    this.missing.reset();
    const th = this.th();
    const base = this.base;

    // 頭頂：只看上一格頭的正中央（左右各 headCore 個肩寬）最高的剪影點，舉起的手在頭旁邊，不會被當成頭頂。
    // 一格之內往上跳很多 = 手伸到頭的正上方，沿用上一格的頭頂。還沒校正時，頭就是整個剪影的最高點
    const S = base ? base.w : box.width;
    const half = Math.round(th.headSide * S);
    const core = Math.round(th.headCore * S);
    if (!base) {
      const y = topIn(mask, W, H, box.x, box.x + box.width - 1, box.y);
      if (y < H) {
        const row = y * W;
        for (let x = box.x; x < box.x + box.width; x++)
          if (mask[row + x]) {
            this.hx = x;
            break;
          }
      }
    }
    let top = topIn(mask, W, H, this.hx - core, this.hx + core, box.y);
    // headJump 是每秒 30 格時一格的跳動；處理次數少時兩格之間頭移動得比較遠（低頭後抬起來），門檻跟著放大
    const jump = th.headJump * S * Math.max(1, dt * 30);
    if (base && this.lastTop >= 0 && top < this.lastTop - jump) top = this.lastTop;
    this.lastTop = top;
    // 頭的中心：頭頂往下 0.25 個肩寬、左右各 headSide 個肩寬內的剪影像素平均（傾斜時跟著頭移動）
    const x0 = Math.max(0, Math.round(this.hx - half));
    const x1 = Math.min(W - 1, Math.round(this.hx + half));
    let sx = 0;
    let n = 0;
    const yEnd = Math.min(H, top + 0.25 * S);
    for (let y = top; y < yEnd; y++) {
      const row = y * W;
      for (let x = x0; x <= x1; x++)
        if (mask[row + x]) {
          sx += x;
          n++;
        }
    }
    if (n) this.hx = sx / n;
    const hx = this.hx;

    // 頭以外，左右兩側的最高點：舉起的手
    let leftTop = H;
    let rightTop = H;
    for (let y = box.y; y < H && (leftTop === H || rightTop === H); y++) {
      const row = y * W;
      for (let x = box.x; x < box.x + box.width; x++) {
        if (!mask[row + x]) continue;
        if (x < hx - half && leftTop === H) leftTop = y;
        if (x > hx + half && rightTop === H) rightTop = y;
      }
    }

    // 校正：沒碰到左右邊、外框和頭頂連續 calibrateTime 秒（至少 5 格）幾乎不變，就記下坐好時的頭頂、頭的位置、肩寬
    let calibrated = false;
    if (!base) {
      const inside = box.x > 2 && box.x + box.width < W - 2;
      const prev = this.prev;
      this.stable.push(
        !!inside && !!prev && Math.abs(box.width - prev.w) < STABLE_W * W && Math.abs(top - prev.top) < STABLE_TOP * W,
        dt,
      );
      this.prev = { w: box.width, top };
      if (this.stable.reached(th.calibrateTime, MIN_CALIBRATE_FRAMES)) {
        this.base = {
          top,
          hx,
          w: box.width,
          headW: headWidth(mask, W, H, hx, top, box.width),
          torsoW: headWidth(mask, W, H, hx, top, box.width, 0.9, 1),
        };
        calibrated = true;
      }
    }
    return {
      found: true,
      body: {
        box,
        top,
        hx,
        half,
        leftTop,
        rightTop,
        ...(() => {
          const h = headRun(mask, W, H, hx, top, S);
          return { headW: h.width, headCx: h.center };
        })(),
        // 胸口：從坐好時的頭頂量（低頭時不跟著往下）
        torsoW: headWidth(mask, W, H, hx, base ? base.top : top, S, 0.9, 1),
        frameW: W,
        seated: true,
      },
      base: this.base,
      calibrated,
      left: false,
    };
  }
}

/** anchor 的位置：頭的位置 + dx 個肩寬、頭頂 + dy 個肩寬 */
const ANCHORS: Record<CamAnchor, [number, number]> = {
  aboveLeft: [-0.75, -0.25],
  aboveRight: [0.75, -0.25],
  shoulderLeft: [-1.05, 0.55],
  shoulderRight: [1.05, 0.55],
  sideLeft: [-0.7, 0.1],
  sideRight: [0.7, 0.1],
};

/** anchor 超出畫面時往內收，離邊緣至少這麼多（畫面的比例） */
const ANCHOR_MARGIN = 0.05;

/**
 * 跟著玩家擺放的位置：依坐好時的頭和肩寬算出（畫面座標，超出畫面時往內收）
 * @param name 位置名稱
 * @param base 基準（像素）
 * @param W 處理的寬
 * @param H 處理的高
 */
export function anchorPosition(name: CamAnchor, base: PxBaseline, W: number, H: number): { x: number; y: number } {
  const [dx, dy] = ANCHORS[name];
  const x = (base.hx + dx * base.w) / W;
  const y = (base.top + dy * base.w) / H;
  const c = (v: number) => Math.max(ANCHOR_MARGIN, Math.min(1 - ANCHOR_MARGIN, v));
  return { x: c(x), y: c(y) };
}
