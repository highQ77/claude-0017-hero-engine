/**
 * 影像 → 數字：camkit 裡只有這裡（和範例影片、影像來源）用到 opencv。
 * Mat 全部預先配置、每格重複使用，delete() 時全部釋放。
 *
 *   亮度補償：背景區域（不是人的地方）現在的平均亮度 → 學到的亮度，整個畫面乘上倍率（自動曝光沒鎖住時）
 *   剪影：MOG2 背景相減（學 learnTime 秒後只用來比較）、去陰影、開運算、閉運算
 *   detector: 'model' 時剪影是外面給的人像遮罩（MediaPipe），不學背景、不補償、不更新背景
 *   選擇性更新背景：每 UPDATE_EVERY 格，把人的位置（放大一圈）換成背景，其他地方慢慢學（光線慢慢變也跟得上，人不會被學進去）
 *   最大區塊：外框、只有它的遮罩（給 upperBody.ts 讀像素）
 *   移動：前後格相減 → 按鈕用的變化遮罩、滑動用的移動區域（面積、重心、分散程度）
 *   膚色：YCrCb ∩ 補洞前的剪影 → 區塊（給 hand.ts）
 *   按鈕：剪影重疊比例、變化比例
 */
import type { CV, Mat, BackgroundSubtractor } from './cv';
import type { PxShape } from './buttons';
import type { SkinBlob } from './hand';
import type { MotionSample } from './motion';
import { gridGain } from './lighting';
import { Streak } from './streak';
import type { CamKitThresholds } from './types';
import type { PxBox } from './upperBody';

/** 一格的結果 */
export interface VisionFrame {
  /** 還在學背景 */
  learning: boolean;
  /** 剪影（所有前景）佔畫面的比例 */
  silArea: number;
  /** 最大區塊的遮罩（W×H，0／255；下一格之前有效）；沒有夠大的區塊時 null */
  body: Uint8Array | null;
  /** 最大區塊的外框 */
  box: PxBox | null;
  /** 最大區塊的面積佔畫面的比例 */
  bodyArea: number;
  /** 滑動用的移動區域（只看畫面上面 swipeRegion）；第一格時 null */
  motion: MotionSample | null;
  /** 剪影裡的膚色區塊（有最大區塊時才找） */
  skin: SkinBlob[];
  /** 這一格的亮度補償倍率（1：沒有補償） */
  gain: number;
}

/** 亮度補償的格子（16×12） */
const GRID_W = 16;
const GRID_H = 12;
/** 學背景至少要幾格（背景模型是統計出來的，處理次數很低時也要有足夠的樣本） */
const MIN_LEARN_FRAMES = 20;
/** 每幾格更新一次背景（更新要多跑一次背景相減） */
const UPDATE_EVERY = 10;
/** 背景區域少於畫面的這個比例時不補償亮度、不更新背景（大概是光線大變化，交給重新學背景） */
const MIN_BACKGROUND = 0.25;

/** 滑動用的變化門檻（亮度差，0～255） */
export const SWIPE_DIFF = 25;
/** 最大區塊的最小面積（480×360 時 3000 像素） */
export const MIN_BODY = 3000 / (480 * 360);
/** 膚色區塊的最小面積（480×360 時 30 像素） */
const MIN_SKIN = 30 / (480 * 360);

/** 奇數大小（至少 3），依處理解析度換算（480 寬時是 base） */
export const odd = (base: number, scale: number) => {
  const v = Math.max(3, Math.round(base * scale));
  return v % 2 ? v : v + 1;
};

export class Vision {
  readonly W: number;
  readonly H: number;
  private frames = 0;
  private readonly fgbg: BackgroundSubtractor;
  private readonly fg: Mat;
  private readonly raw: Mat;
  private readonly sil: Mat;
  private readonly body: Mat;
  private readonly hier: Mat;
  private readonly gray: Mat;
  private readonly prev: Mat;
  private readonly diff: Mat;
  private readonly diffBtn: Mat;
  private readonly diffSwipe: Mat;
  private readonly rgb: Mat;
  private readonly ycc: Mat;
  private readonly skin: Mat;
  private readonly low: Mat;
  private readonly high: Mat;
  private readonly tmp: Mat;
  private readonly k3: Mat;
  /** 3×3 的方形（和 k3 的十字交替：疊起來是八角形，接近圓） */
  private readonly kSquare: Mat;
  /** 閉運算的半徑（480 寬時 7，等於 15×15 的圓） */
  private readonly closeRadius: number;
  private readonly k5: Mat;
  private readonly k7: Mat;
  private readonly blur: number;
  /** 餵給背景相減的 RGB（補償過亮度） */
  private readonly input: Mat;
  /** 學到的背景亮度（學背景最後一格的灰階） */
  private readonly refGray: Mat;
  /** 背景區域的遮罩（上一格的剪影放大一圈再反過來） */
  private readonly bgMask: Mat;
  /** 背景更新用：人的位置換成背景的畫面、背景影像、丟掉的結果 */
  private readonly comp: Mat;
  private readonly bgImage: Mat;
  private readonly scratch: Mat;
  private readonly k11: Mat;
  /** 格子：現在的亮度、學到的亮度、背景比例 */
  private readonly gridCur: Mat;
  private readonly gridRef: Mat;
  private readonly gridBg: Mat;
  private gain = 1;
  /** 學背景：學了多久、學完了沒、最近一格是不是學背景的格 */
  private readonly learned = new Streak();
  private learnDone: boolean;
  private lastLearning: boolean;
  private hasPrev = false;
  private hasBody = false;
  private deleted = false;
  /** 最大區塊的遮罩（複製一份，偵錯畫面用） */
  readonly bodyCopy: Uint8Array;

  /**
   * @param cv opencv.js
   * @param W 處理的寬
   * @param H 處理的高
   * @param learnTime 學背景幾秒（至少 MIN_LEARN_FRAMES 格）；0：不學（剪影由外面給）
   */
  constructor(
    private readonly cv: CV,
    W: number,
    H: number,
    private readonly learnTime: number,
  ) {
    this.learnDone = learnTime <= 0;
    this.lastLearning = !this.learnDone;
    this.W = W;
    this.H = H;
    const s = W / 480;
    const el = (size: number) => cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(size, size));
    this.fgbg = new cv.BackgroundSubtractorMOG2(500, 25, true);
    const u8 = () => new cv.Mat(H, W, cv.CV_8UC1);
    this.fg = u8();
    this.raw = u8();
    this.sil = u8();
    this.body = cv.Mat.zeros(H, W, cv.CV_8UC1);
    this.hier = new cv.Mat();
    this.gray = u8();
    this.prev = u8();
    this.diff = u8();
    this.diffBtn = u8();
    this.diffSwipe = u8();
    this.rgb = new cv.Mat();
    this.ycc = new cv.Mat();
    this.skin = u8();
    this.low = new cv.Mat(H, W, cv.CV_8UC3, new cv.Scalar(0, 133, 77, 0));
    this.high = new cv.Mat(H, W, cv.CV_8UC3, new cv.Scalar(255, 173, 127, 0));
    this.tmp = new cv.Mat();
    this.k3 = el(3);
    this.kSquare = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
    this.closeRadius = (odd(15, s) - 1) / 2;
    this.k5 = el(odd(5, s));
    this.k7 = el(odd(7, s));
    this.blur = odd(5, s);
    this.bodyCopy = new Uint8Array(W * H);
    this.input = new cv.Mat();
    this.refGray = u8();
    this.bgMask = new cv.Mat(H, W, cv.CV_8UC1, new cv.Scalar(255));
    this.comp = new cv.Mat();
    this.bgImage = new cv.Mat();
    this.scratch = new cv.Mat();
    this.k11 = el(odd(11, s));
    this.gridCur = new cv.Mat();
    this.gridRef = new cv.Mat();
    this.gridBg = new cv.Mat();
  }

  /** 目前的亮度補償倍率 */
  get brightnessGain(): number {
    return this.gain;
  }

  /** 還在學背景（最近一格是學背景的格） */
  get learning(): boolean {
    return this.lastLearning;
  }

  /** 已經處理的格數 */
  get frameCount(): number {
    return this.frames;
  }

  /** 最大區塊的遮罩有內容（偵錯畫面用） */
  get hasBodyMask(): boolean {
    return this.hasBody;
  }

  /**
   * 處理一格
   * @param src 這一格的畫面（W×H CV_8UC4，已經鏡像）
   * @param th 門檻
   * @param wantSkin 要不要找膚色（手的游標）
   * @param opts compensate：亮度補償；frameTime：一格幾秒（背景更新的速度用）；
   *   silhouette：外面給的剪影（W×H，0／255，人像遮罩），有給時不做背景相減
   */
  process(
    src: Mat,
    th: CamKitThresholds,
    wantSkin = true,
    opts: { compensate?: boolean; frameTime?: number; silhouette?: Uint8Array } = {},
  ): VisionFrame {
    const cv = this.cv;
    const { W, H } = this;
    const external = opts.silhouette;
    const learnNow = !external && !this.learnDone;
    this.lastLearning = learnNow;
    cv.cvtColor(src, this.rgb, cv.COLOR_RGBA2RGB);
    cv.cvtColor(src, this.gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(this.gray, this.gray, new cv.Size(this.blur, this.blur), 0);

    // 0. 亮度補償：背景區域的平均亮度和學到的比，整個畫面乘上倍率
    let gain = 1;
    let bgShare = 1;
    if (external) {
      // 人像遮罩：不用背景
    } else if (learnNow) {
      this.gray.copyTo(this.refGray);
      cv.resize(this.refGray, this.gridRef, new cv.Size(GRID_W, GRID_H), 0, 0, cv.INTER_AREA);
    } else {
      bgShare = cv.countNonZero(this.bgMask) / (W * H);
      if (opts.compensate !== false && bgShare >= MIN_BACKGROUND) {
        // 每一格比亮度、取中位數（人、光斑只佔少數格子）；不平滑：自動曝光一跳就要跟上
        const size = new cv.Size(GRID_W, GRID_H);
        cv.resize(this.gray, this.gridCur, size, 0, 0, cv.INTER_AREA);
        cv.resize(this.bgMask, this.gridBg, size, 0, 0, cv.INTER_AREA);
        const bg = Array.from(this.gridBg.data as Uint8Array, (v) => v / 255);
        gain = gridGain(this.gridCur.data as Uint8Array, this.gridRef.data as Uint8Array, bg);
      }
    }
    this.gain = gain;
    if (external) {
      // 1. 剪影：人像遮罩
      (this.fg.data as Uint8Array).set(external.subarray(0, W * H));
    } else {
      if (gain !== 1) this.rgb.convertTo(this.input, -1, gain, 0);
      else this.rgb.copyTo(this.input);
      // 1. 剪影：前 learnTime 秒學背景，之後只比較（坐著不動是常態，人不能被學進背景）
      this.fgbg.apply(this.input, this.fg, learnNow ? -1 : 0);
      cv.threshold(this.fg, this.fg, 200, 255, cv.THRESH_BINARY); // 去掉陰影（127）
    }
    this.frames++;
    if (learnNow) {
      this.learned.push(true, opts.frameTime ?? 1 / 30);
      if (this.learned.reached(this.learnTime, MIN_LEARN_FRAMES)) this.learnDone = true;
    }
    cv.morphologyEx(this.fg, this.raw, cv.MORPH_OPEN, this.k3); // 去雜點
    this.closeDisk(this.raw, this.sil); // 補破洞

    // 2. 前後格相減
    let motion: MotionSample | null = null;
    if (this.hasPrev) {
      cv.absdiff(this.gray, this.prev, this.diff);
      cv.threshold(this.diff, this.diffBtn, th.diffThreshold, 255, cv.THRESH_BINARY);
      cv.dilate(this.diffBtn, this.diffBtn, this.k7);
      cv.threshold(this.diff, this.diffSwipe, SWIPE_DIFF, 255, cv.THRESH_BINARY);
      cv.dilate(this.diffSwipe, this.diffSwipe, this.k5);
      // 只看上面的部分：坐著時手放在桌上，前臂會在畫面底部動來動去
      const rows = Math.max(1, Math.round(H * th.swipeRegion));
      const upper = this.diffSwipe.roi(new cv.Rect(0, 0, W, rows));
      const M = cv.moments(upper, true);
      upper.delete();
      if (M.m00 > 0) {
        motion = {
          area: M.m00,
          x: M.m10 / M.m00,
          y: M.m01 / M.m00,
          sx: Math.sqrt(M.mu20 / M.m00),
          sy: Math.sqrt(M.mu02 / M.m00),
        };
      }
    } else {
      this.diffBtn.setTo(new cv.Scalar(0));
    }
    this.gray.copyTo(this.prev);
    this.hasPrev = true;

    const empty: VisionFrame = {
      learning: learnNow,
      silArea: 0,
      body: null,
      box: null,
      bodyArea: 0,
      motion,
      skin: [],
      gain,
    };
    if (learnNow) {
      this.hasBody = false;
      return empty;
    }
    empty.silArea = cv.countNonZero(this.sil) / (W * H);
    const update = () => {
      if (!external) this.updateBackground(th, empty.silArea, bgShare, opts.frameTime ?? 1 / 30);
    };

    // 3. 面積最大的區塊，只留下它（其他雜點不算）
    const cs = new cv.MatVector();
    let best = -1;
    let bestArea = MIN_BODY * W * H;
    let box: PxBox | null = null;
    try {
      cv.findContours(this.sil, cs, this.hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
      for (let i = 0; i < cs.size(); i++) {
        const c = cs.get(i);
        const a = cv.contourArea(c);
        if (a > bestArea) {
          bestArea = a;
          best = i;
        }
        c.delete();
      }
      if (best < 0) {
        this.hasBody = false;
        update();
        return empty;
      }
      const c = cs.get(best);
      const r = cv.boundingRect(c);
      c.delete();
      box = { x: r.x, y: r.y, width: r.width, height: r.height };
      this.body.setTo(new cv.Scalar(0));
      cv.drawContours(this.body, cs, best, new cv.Scalar(255), -1);
    } finally {
      cs.delete();
    }
    const data = this.body.data as Uint8Array;
    this.bodyCopy.set(data);
    this.hasBody = true;
    update();

    return {
      learning: false,
      silArea: empty.silArea,
      body: data,
      box,
      bodyArea: bestArea / (W * H),
      motion,
      skin: wantSkin ? this.findSkin() : [],
      gain,
    };
  }

  /**
   * 下一格的背景區域、選擇性更新背景。
   * 人（最大區塊）放大一圈以外都是背景：其他剪影（慢慢出現的光斑、被移動的東西）也會被學進去，人不會
   */
  private updateBackground(th: CamKitThresholds, silArea: number, bgShare: number, frameTime: number): void {
    const cv = this.cv;
    // 光線大變化（剪影佔一大半）：背景區域不可信，沿用上一次的、也不學
    if (silArea > th.lightArea) return;
    if (this.hasBody) {
      cv.dilate(this.body, this.bgMask, this.k11);
      cv.dilate(this.bgMask, this.bgMask, this.k11);
      cv.bitwise_not(this.bgMask, this.bgMask);
    } else {
      this.bgMask.setTo(new cv.Scalar(255));
    }
    const adapt = th.backgroundAdapt;
    // 光線大變化時不學（交給重新學背景）
    if (adapt <= 0 || this.frames % UPDATE_EVERY !== 0 || bgShare < MIN_BACKGROUND) return;
    // 新的東西在背景模型裡的比重到 0.1（MOG2 的 1 - backgroundRatio）就算背景：約 adapt 秒
    const rate = Math.min(1, (0.1 * UPDATE_EVERY * frameTime) / adapt);
    this.fgbg.getBackgroundImage(this.bgImage);
    this.input.copyTo(this.comp);
    cv.bitwise_not(this.bgMask, this.scratch);
    this.bgImage.copyTo(this.comp, this.scratch); // 人的位置換成背景
    this.fgbg.apply(this.comp, this.scratch, rate);
  }

  /**
   * 閉運算（先膨脹再侵蝕），結構元素是半徑 closeRadius 的八角形：3×3 的十字、方形交替做 closeRadius 次。
   * 和 15×15 的橢圓幾乎一樣，但快 5 倍（橢圓不能拆開計算，480×360 時要 16 ms）
   */
  private closeDisk(src: Mat, dst: Mat): void {
    const cv = this.cv;
    const n = this.closeRadius;
    const anchor = new cv.Point(-1, -1);
    const border = cv.BORDER_CONSTANT;
    // 膨脹時畫面外當成沒有剪影、侵蝕時當成有（和 morphologyEx 的預設一樣，邊緣不會被吃掉）
    const outside = cv.morphologyDefaultBorderValue();
    for (let i = 0; i < n; i++)
      cv.dilate(i ? dst : src, dst, i % 2 ? this.kSquare : this.k3, anchor, 1, border, outside);
    for (let i = 0; i < n; i++) cv.erode(dst, dst, i % 2 ? this.kSquare : this.k3, anchor, 1, border, outside);
  }

  /** 膚色，而且只保留剪影裡面的（木頭家具的顏色在膚色範圍裡，靠剪影排除） */
  private findSkin(): SkinBlob[] {
    const cv = this.cv;
    cv.cvtColor(this.rgb, this.ycc, cv.COLOR_RGB2YCrCb);
    cv.inRange(this.ycc, this.low, this.high, this.skin);
    cv.bitwise_and(this.skin, this.raw, this.skin);
    cv.morphologyEx(this.skin, this.skin, cv.MORPH_OPEN, this.k3);
    const minArea = MIN_SKIN * this.W * this.H;
    const cs = new cv.MatVector();
    const out: SkinBlob[] = [];
    try {
      cv.findContours(this.skin, cs, this.hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);
      for (let i = 0; i < cs.size(); i++) {
        const c = cs.get(i);
        const area = cv.contourArea(c);
        if (area >= minArea) {
          const M = cv.moments(c);
          const r = cv.boundingRect(c);
          out.push({
            area,
            x: M.m10 / M.m00,
            y: M.m01 / M.m00,
            r: { x: r.x, y: r.y, width: r.width, height: r.height },
            pts: Int32Array.from(c.data32S),
          });
        }
        c.delete();
      }
    } finally {
      cs.delete();
    }
    return out;
  }

  /**
   * 量一個按鈕：剪影佔按鈕的比例、前後格變化佔按鈕的比例
   * @param shape 按鈕的範圍（像素）
   */
  measure(shape: PxShape): { overlap: number; change: number } {
    const cv = this.cv;
    const { W, H } = this;
    const x0 = Math.max(0, Math.floor(shape.cx - shape.w / 2));
    const y0 = Math.max(0, Math.floor(shape.cy - shape.h / 2));
    const x1 = Math.min(W, Math.ceil(shape.cx + shape.w / 2));
    const y1 = Math.min(H, Math.ceil(shape.cy + shape.h / 2));
    if (x1 - x0 < 1 || y1 - y0 < 1 || this.learning) return { overlap: 0, change: 0 };
    const rect = new cv.Rect(x0, y0, x1 - x0, y1 - y0);
    const sil = this.sil.roi(rect);
    const diff = this.diffBtn.roi(rect);
    try {
      if (shape.kind === 'rect') {
        const area = rect.width * rect.height;
        return { overlap: cv.countNonZero(sil) / area, change: cv.countNonZero(diff) / area };
      }
      // 圓形：只算圓裡面
      const mask = cv.Mat.zeros(rect.height, rect.width, cv.CV_8UC1);
      try {
        cv.circle(
          mask,
          new cv.Point(Math.round(shape.cx - x0), Math.round(shape.cy - y0)),
          Math.max(1, Math.round(shape.r)),
          new cv.Scalar(255),
          -1,
        );
        const area = Math.max(1, cv.countNonZero(mask));
        cv.bitwise_and(sil, mask, this.tmp);
        const overlap = cv.countNonZero(this.tmp) / area;
        cv.bitwise_and(diff, mask, this.tmp);
        return { overlap, change: cv.countNonZero(this.tmp) / area };
      } finally {
        mask.delete();
      }
    } finally {
      sil.delete();
      diff.delete();
    }
  }

  /** 釋放所有 Mat */
  delete(): void {
    if (this.deleted) return;
    this.deleted = true;
    for (const m of [
      this.fgbg,
      this.fg,
      this.raw,
      this.sil,
      this.body,
      this.hier,
      this.gray,
      this.prev,
      this.diff,
      this.diffBtn,
      this.diffSwipe,
      this.rgb,
      this.ycc,
      this.skin,
      this.low,
      this.high,
      this.tmp,
      this.k3,
      this.kSquare,
      this.k5,
      this.k7,
      this.input,
      this.refGray,
      this.bgMask,
      this.comp,
      this.bgImage,
      this.scratch,
      this.k11,
      this.gridCur,
      this.gridRef,
      this.gridBg,
    ])
      m.delete();
  }
}
