/**
 * CamKit 本體：狀態機（idle → starting → learning → waiting → calibrating → tracking）、依 rate 處理、
 * 姿勢／手勢／按鈕的事件、提示。影像處理交給 vision.ts，判斷規則交給各個純函式模組。
 */
import { CamButtonImpl, type PxShape } from './buttons';
import type { CV, Mat } from './cv';
import { DEFAULT_THRESHOLDS } from './defaults';
import { ClapDetector } from './clap';
import { FingerTracker } from './fingers';
import { HandTracker, type SideHand } from './hand';
import { HandsOnlyTracker } from './handsOnly';
import { HeadGesture } from './headGesture';
import { LightWatch } from './lighting';
import type { HandDetection, HandModel, PoseModel } from './mediapipe';
import type { CamKitModels } from './model';
import {
  collectHands,
  type FocusRegion,
  HandIdentity,
  HandPresence,
  HandStabilizer,
  handFocusRegions,
  LM,
  modelPose,
  type PoseHand,
  type PoseLandmarks,
  type PosePoint,
  poseHands,
  wristDepth,
} from './pose';
import { type MotionGesture, MotionTracker } from './motion';
import { classifyPose, depthAmount, leanAmount, PoseFilter } from './posture';
import {
  renderSamplePerson,
  SAMPLE_BASIC,
  SAMPLE_GESTURES,
  type SampleClip,
  sampleButtonShown,
  sampleClip,
  sampleHands,
  sampleLandmarks,
} from './sample';
import { PunchDetector, SteerTracker } from './steer';
import { defaultMirror, type FrameBuffer, type FrameSource, openSource } from './source';
import type {
  CamAnchor,
  CamBaseline,
  CamBody,
  CamDetector,
  CamButton,
  CamButtonDef,
  CamDebugLayer,
  CamFingers,
  CamGesture,
  CamHand,
  CamKit,
  CamKitEvents,
  CamKitOptions,
  CamKitThresholds,
  CamPose,
  CamSource,
  CamStatus,
  DebugCanvas,
} from './types';
import { anchorPosition, type PxBody, UpperBody } from './upperBody';
import { SyncVision, type VisionBackend, VisionWorkerHost } from './visionBackend';
import { LiteVision } from './liteVision';
import type { VisionFrame } from './vision';
import { drawDebug } from './debug';

/** 外部裝置的按鍵（Input.registerDevice 用的 ButtonSet） */
export interface DeviceButtons {
  press(id: string): void;
  release(id: string): void;
  releaseAll(): void;
}

/** 要用 MediaPipe 模型卻沒有在安裝時給 models: camkitModel */
class MissingModelsError extends Error {}

/** 學背景幾秒、姿勢要連續幾秒才確認（預設；每秒 30 格時是 40 格、6 格） */
const LEARN_TIME = 4 / 3;
const HOLD_TIME = 0.2;
/** 姿勢的那一刻也是手勢（gesture 事件）；'Cam:<名稱>' 由姿勢按著，不另外按一下 */
const POSE_MOMENTS: ReadonlySet<string> = new Set(['duck', 'raiseLeft', 'raiseRight', 'raiseBoth']);
/** 一格最多代表幾秒（暫停、切到別的分頁回來後，第一格不會一次把學背景、校正走完） */
const MAX_FRAME_TIME = 0.25;
/** 送去 Worker 偵測的一格最多等幾秒（Worker 掉了時放掉、重送） */
const AWAIT_LIMIT = 1;
/** 頭頂離畫面上緣不到這個比例：太近了，舉手會超出畫面 */
const TOO_CLOSE = 0.08;
/** handFocus：每一塊手的範圍縮放成幾像素見方（手部模型的關鍵點模型輸入是 224） */
const FOCUS_TILE = 256;
/** handFocus：每幾次送出改送一次整個畫面（範圍外的手、身體模型沒看到的手也有機會被找到） */
const FOCUS_FULL_EVERY = 8;
/**
 * handsOnly 加 handFocus：每隻手要看的範圍是幾個臉寬見方（沒有手肘可以推方向，只用手掌的位置；
 * 比 model 模式大一點：結果晚一格才回來，手揮得快時還在範圍裡）
 */
const HANDS_ONLY_FOCUS_FACES = 4.5;
/**
 * model 模式：身體模型找不到人（手臂遮住臉：它要先看到臉才找得到人），但手部模型這麼多秒內還看得到手：
 * 人還在，不算離開，手的球跟著手部模型
 */
const HANDS_KEEP_PRESENT = 1;
/** 臉寬至少是肩寬的這麼多倍（耳朵被手臂擋住時量到的太小） */
const FACE_MIN_SPAN = 0.35;
/** 臉寬的平滑：每格往新量到的值靠多少 */
const FACE_SMOOTH = 0.1;
/** 肩寬和平常差超過這個比例：身體模型這一格亂掉了 */
const SPAN_GLITCH = 0.3;
/** 差很多的情況連續超過這麼多格：是真的變了（靠近、遠離鏡頭），接受 */
const SPAN_GLITCH_FRAMES = 5;

/** 提示文字 */
export const PROMPTS = {
  starting: '正在開啟攝影機…',
  /** classic 模式、範例影片第一次載入影像處理程式庫（opencv.js） */
  loadingCv: '正在載入影像處理程式庫…',
  /** detector: 'model' 第一次下載模型 */
  loadingModel: '正在載入身體偵測模型…',
  /** fingers: true 第一次下載手部模型 */
  loadingHands: '正在載入手部偵測模型…',
  learning: '請離開座位，正在學習背景',
  /** 倒數中：「請離開座位，3 秒後開始學背景」 */
  countdown: (seconds: number) => `請離開座位，${seconds} 秒後開始學背景`,
  waiting: '請坐到畫面中間',
  calibrating: '請坐好不動',
  tooClose: '太近了，請往後坐',
  light: '光線改變了，要重新學背景嗎？',
  /** 光線大變化、會自動重新學背景（autoRelearn） */
  lightAuto: '光線改變了，馬上重新學背景',
} as const;

type Listener = (e: unknown) => void;

/**
 * 給玩家的提示（純函式）
 * @param s 狀態、錯誤、這一格的頭頂與基準的頭頂（畫面座標）、剪影是不是突然變得很大
 */
export function promptFor(s: {
  status: CamStatus;
  error: string | null;
  top: number | null;
  baselineTop: number | null;
  lightChanged: boolean;
  /** 開始學背景前還剩幾秒（沒有倒數時 0） */
  countdown?: number;
  /** 光線大變化時會自動重新學背景 */
  autoRelearn?: boolean;
  /** 正在載入影像處理程式庫（opencv.js） */
  loadingCv?: boolean;
  /** 正在下載身體偵測模型 */
  loadingModel?: boolean;
  /** 正在下載手部模型 */
  loadingHands?: boolean;
}): string | null {
  if (s.loadingCv && s.status === 'starting') return PROMPTS.loadingCv;
  if (s.loadingModel && s.status === 'starting') return PROMPTS.loadingModel;
  if (s.loadingHands && s.status === 'starting') return PROMPTS.loadingHands;
  if (s.lightChanged && s.status !== 'learning' && s.status !== 'idle' && s.status !== 'error')
    return s.autoRelearn ? PROMPTS.lightAuto : PROMPTS.light;
  switch (s.status) {
    case 'starting':
      return PROMPTS.starting;
    case 'learning':
      return s.countdown && s.countdown > 0 ? PROMPTS.countdown(Math.ceil(s.countdown)) : PROMPTS.learning;
    case 'waiting':
      return PROMPTS.waiting;
    case 'calibrating':
      return s.top !== null && s.top < TOO_CLOSE ? PROMPTS.tooClose : PROMPTS.calibrating;
    case 'tracking':
      return s.baselineTop !== null && s.baselineTop < TOO_CLOSE ? PROMPTS.tooClose : null;
    case 'error':
      return s.error;
    default:
      return null;
  }
}

/** 沒找到的手：位置留在上一次（沒有時在畫面中間） */
function lostHand(prev: CamHand | null): CamHand {
  return { found: false, active: false, x: prev?.x ?? 0.5, y: prev?.y ?? 0.5, source: prev?.source ?? 'skin' };
}

export class CamKitImpl implements CamKit {
  status: CamStatus = 'idle';
  countdown = 0;
  error: string | null = null;
  prompt: string | null = null;
  mirror: boolean;
  fps = 0;
  body: CamBody | null = null;
  lean = 0;
  depth = 0;
  hand: CamHand = { found: false, active: false, x: 0.5, y: 0.5, source: 'skin' };
  hands: { left: CamHand; right: CamHand } = { left: lostHand(null), right: lostHand(null) };
  baseline: CamBaseline | null = null;
  thresholds: CamKitThresholds;
  /** 外部裝置（安裝時接上 Input） */
  device: DeviceButtons | null = null;

  private readonly options: CamKitOptions;
  private sourceSpec: CamSource;
  private source: FrameSource | null = null;
  private detectorKind: CamDetector;
  /** 身體關鍵點模型（detector: 'model'、不是範例影片時才載入；載入一次之後一直用） */
  private model: PoseModel | null = null;
  private loadingModel = false;
  /** 正在載入 opencv.js（start 時才載入的那一次） */
  private loadingCv = false;
  /** 手部模型（fingers: true，或 detector: 'model' 加 handCheck: true；不是範例影片時才載入） */
  private handModel: HandModel | null = null;
  private loadingHands = false;
  /**
   * 送去 Worker 偵測、還在等結果的那一格（model 模式、真的影像）：結果回來後才分析這一格
   * （this.frame 這段時間不換，分析用的畫面和關鍵點是同一格）
   */
  private awaiting: {
    /** pose：等身體模型；vision：等 Worker 裡的影像處理（classic） */
    kind: 'pose' | 'vision';
    source: FrameSource;
    W: number;
    H: number;
    now: number;
    at: number;
  } | null = null;
  /** 手部模型最近一次的結果（Worker 的結果可能晚一格） */
  private lastHands: HandDetection[] = [];
  /** 手部模型這一格的新結果（沒有新結果時 null；HandPresence 用） */
  private handsNow: HandDetection[] | null = null;
  /** 送出新的一格前先拿走的手部結果（在上一次分析之後才回來的），下一次分析時用 */
  private handsReady: HandDetection[] | null = null;
  /** handFocus：下一次送出時每隻手要看的範圍（上一格的分析算的；像素） */
  private focus: Record<'left' | 'right', FocusRegion | null> = { left: null, right: null };
  /** handFocus：最近一次送出的是哪些範圍（換算結果用）；送整個畫面時 null */
  private sentTiles: (FocusRegion | null)[] | null = null;
  private tileBuffer: Uint8Array | null = null;
  private handSends = 0;
  /** 手部模型最後一次看到手的時間（秒） */
  private handsSeenAt = Number.NEGATIVE_INFINITY;
  /** 平常的肩寬（像素，平滑過）與連續差很多的格數：找出身體模型亂掉的那一格 */
  private spanAvg = 0;
  private spanGlitches = 0;
  /** 平常左右肩在畫面上的順序（右肩 x − 左肩 x 的正負；0 是還不知道）與連續對調的格數 */
  private shoulderOrder = 0;
  private flipFrames = 0;
  /** 平滑過的臉寬（像素；HandPresence、handFocus 的距離單位）：身體模型暫時找不到人時照舊 */
  private lastFaceW = 0;
  /** 範例影片的人像遮罩（model 模式）：只畫人的 480×360、灰階、縮小後 */
  private sampleMats: { person: Mat; gray: Mat; small: Mat } | null = null;
  private readonly emptyMask: { data: Uint8Array | null } = { data: null };
  private vision: VisionBackend | null = null;
  /** classic 模式的影像處理 Worker（真的影像、visionWorker 不是 false、瀏覽器支援時；移除套件時才關） */
  private visionHost: VisionWorkerHost | null = null;
  /** 這一格的畫面（W×H×4 RGBA，已經鏡像） */
  private frame: FrameBuffer | null = null;
  private W = 0;
  private H = 0;
  private readonly upper: UpperBody;
  private readonly filter = new PoseFilter();
  private readonly motion: MotionTracker;
  private readonly clap: ClapDetector;
  private readonly handTracker: HandTracker;
  private readonly head: HeadGesture;
  private readonly steerTracker: SteerTracker;
  private readonly punch: PunchDetector;
  private readonly fingerTrackers: { left: FingerTracker; right: FingerTracker };
  /** model 模式：兩手靠近時模型偶爾對調左右標籤，用上一格的位置換回來 */
  private readonly handIdentity = new HandIdentity();
  private readonly handStabilizer = new HandStabilizer();
  /** model 模式加 handCheck：用手部模型確認手真的在畫面裡、左右是對的 */
  private readonly handPresence = new HandPresence();
  /** handsOnly：只用手部模型找手 */
  private readonly handsOnlyTracker = new HandsOnlyTracker();
  private _handsOnly = false;
  /** 'Cam:hand:<手形>' 目前按著的 */
  private heldShapes = new Set<string>();
  /** 方向盤用的玩家左右手（像素）：classic 是每一側膚色最上面的點，model 是手腕附近 */
  private wheelHands: {
    left: { found: boolean; x: number; y: number };
    right: { found: boolean; x: number; y: number };
  } = {
    left: { found: false, x: 0, y: 0 },
    right: { found: false, x: 0, y: 0 },
  };
  /** 這一格剛捏下去的位置（畫面座標；pinch 按鈕用） */
  private pinchesNow: { x: number; y: number }[] = [];
  private readonly buttonMap = new Map<string, CamButtonImpl>();
  private readonly listeners = new Map<keyof CamKitEvents, Set<Listener>>();
  private present = false;
  private lightChanged = false;
  private exposureLocked = false;
  private gain = 1;
  private readonly lightWatch = new LightWatch(() => this.thresholds);
  /** 最近一格的身體（像素，偵錯畫面用） */
  pxBody: PxBody | null = null;
  /** 最近一格的身體關鍵點（像素，model 模式；偵錯畫面用） */
  pxPose: PoseLandmarks | null = null;
  /** 最近一格的手指關鍵點（像素，fingers: true；偵錯畫面用） */
  pxFingers: { left: readonly PosePoint[] | null; right: readonly PosePoint[] | null } = { left: null, right: null };
  /** 最近一格的手（像素，偵錯畫面用） */
  pxHand: { x: number; y: number; active: boolean; shoulder: { x: number; y: number } | null } | null = null;
  private sampleTime = 0;
  private engineTime = 0;
  private acc = 0;
  private lastProcess = -1;
  /** 上一格的處理時間（算這一格代表多久）；重新開始時 -1 */
  private prevFrameTime = -1;
  private _time = 0;
  /** 開始的次數（stop、setSource 後，還在等的 start 就作廢） */
  private generation = 0;
  private disposed = false;

  /** opencv.js（classic 模式、範例影片才要；model 模式用攝影機時不載入）；還沒載入時 null */
  private cv: CV | null;
  private readonly loadCv: (() => Promise<CV>) | null;

  /**
   * @param cv opencv.js，或用到時才載入的函式（model 模式用攝影機時不需要 opencv）
   */
  constructor(cv: CV | (() => Promise<CV>), options: CamKitOptions = {}) {
    if (typeof cv === 'function') {
      this.cv = null;
      this.loadCv = cv;
    } else {
      this.cv = cv;
      this.loadCv = null;
    }
    this.options = options;
    this.sourceSpec = options.source ?? 'camera';
    this.detectorKind = options.detector ?? 'classic';
    // 範例影片不用模型，開發時不會出錯：先提醒，換成攝影機時才不會意外
    if (!options.models && (this.detectorKind === 'model' || options.fingers || options.handCheck))
      console.warn(
        "[camkit] detector: 'model'、fingers、handCheck 要用 MediaPipe 模型：import camkitModel from '@engine/packages/camkit/model'，安裝時加上 models: camkitModel（範例影片不需要）",
      );
    this.mirror = options.mirror ?? defaultMirror(this.sourceSpec);
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...options.thresholds };
    const th = () => this.thresholds;
    this.upper = new UpperBody(th);
    this.motion = new MotionTracker(th, () => this.rate);
    this.clap = new ClapDetector(th);
    this.handTracker = new HandTracker(th);
    this.head = new HeadGesture(th);
    this.steerTracker = new SteerTracker(th);
    this.punch = new PunchDetector(th);
    this.fingerTrackers = { left: new FingerTracker(th), right: new FingerTracker(th) };
    this.syncSampleButtons();
  }

  /** 範例影片的虛擬按鈕：來源是範例影片時加上（鏡像時左右對調），別的來源時拿掉 */
  private syncSampleButtons(): void {
    for (const clip of [SAMPLE_BASIC, SAMPLE_GESTURES]) for (const { def } of clip.buttons) this.removeButton(def.id);
    const clip = this.specClip;
    if (!clip || this.options.sampleButtons === false) return;
    for (const { def } of clip.buttons) {
      const flip = this.mirror && def.x !== undefined;
      this.addButton({ ...def, x: flip ? 1 - (def.x ?? 0) : def.x, enabled: false });
    }
  }

  /** 範例影片的按鈕只在影片用到的那一段啟用 */
  private showSampleButtons(): void {
    const clip = this.source?.clip;
    if (!clip) return;
    for (const sb of clip.buttons) {
      const b = this.buttonMap.get(sb.def.id);
      const on = sampleButtonShown(sb, this.sampleTime, clip);
      if (b && b.def.enabled !== on) b.set({ enabled: on });
    }
  }

  /** 來源是範例影片時是哪一支 */
  private get specClip(): SampleClip | null {
    const s = this.sourceSpec;
    return s === 'sample' || s === 'sampleGestures' ? sampleClip(s) : null;
  }

  // ───────── 狀態 ─────────

  get steer(): number {
    return this.steerTracker.steer;
  }

  get steering(): boolean {
    return this.steerTracker.steering;
  }

  get fingers(): { left: CamFingers; right: CamFingers } {
    return { left: this.fingerTrackers.left.state, right: this.fingerTrackers.right.state };
  }

  get detector(): CamDetector {
    return this.detectorKind;
  }

  get handsOnly(): boolean {
    return this._handsOnly;
  }

  set handsOnly(on: boolean) {
    if (on === this._handsOnly) return;
    this._handsOnly = on;
    // 換方式：兩邊的追蹤都重新開始（關掉時身體模型那邊的手是很久以前的）
    this.handsOnlyTracker.reset();
    this.handIdentity.reset();
    this.handStabilizer.reset();
    this.handPresence.reset();
    this.hands = { left: lostHand(this.hands.left), right: lostHand(this.hands.right) };
    this.hand = { ...this.hand, found: false, active: false };
  }

  /** 每秒處理幾次（預設 30） */
  private get rate(): number {
    return this.options.rate ?? 30;
  }

  /** model 模式：不學背景（人像遮罩） */
  /** 要不要手部模型：fingers，或 model 模式加 handCheck */
  private get needsHandModel(): boolean {
    return !!this.options.fingers || (!!this.options.handCheck && this.isModel);
  }

  /** 安裝時給的 MediaPipe 模型（models: camkitModel）；沒給時丟出 MissingModelsError */
  private requireModels(): CamKitModels {
    if (this.options.models) return this.options.models;
    const what = this.isModel ? "detector: 'model'" : this.options.fingers ? 'fingers' : 'handCheck';
    throw new MissingModelsError(
      `${what} 要用 MediaPipe 模型：import camkitModel from '@engine/packages/camkit/model'，安裝 camkit 時加上 models: camkitModel`,
    );
  }

  /** 這次執行有沒有要用影像處理的 Worker（失敗過就不再試） */
  private visionWorkerOff = false;
  private get wantVisionWorker(): boolean {
    return this.options.visionWorker !== false && !this.visionWorkerOff && typeof Worker !== 'undefined';
  }

  private get isModel(): boolean {
    return this.detectorKind === 'model';
  }

  get pose(): CamPose {
    return this.filter.confirmed;
  }

  get time(): number {
    return this._time;
  }

  get video(): HTMLVideoElement | HTMLCanvasElement | null {
    return this.source?.element ?? null;
  }

  get aspect(): number {
    const s = this.source?.size();
    return s?.width && s.height ? s.width / s.height : 4 / 3;
  }

  get sampleLabel(): string {
    return this.source?.label ?? '';
  }

  get buttons(): readonly CamButton[] {
    return [...this.buttonMap.values()];
  }

  /** 處理解析度（偵錯、測試用） */
  get processSize(): { width: number; height: number } {
    return { width: this.W, height: this.H };
  }

  /** 最大區塊的遮罩（處理解析度；偵錯畫面用）；沒有時 null */
  get silhouette(): Uint8Array | null {
    return this.vision?.bodyMask ?? null;
  }

  // ───────── 控制 ─────────

  async start(): Promise<void> {
    if (this.disposed) throw new Error('CamKit 已經移除');
    if (this.status !== 'idle' && this.status !== 'error') return;
    const gen = ++this.generation;
    this.error = null;
    this.setStatus('starting');
    let source: FrameSource;
    try {
      // classic 模式、範例影片要用 opencv.js：第一次用到時才載入
      if (!this.cv && (!this.isModel || this.specClip)) {
        this.loadingCv = true;
        this.updatePrompt();
        try {
          this.cv = await this.loadCv!();
        } catch (err) {
          throw new Error(
            `載入影像處理程式庫失敗（${err instanceof Error ? err.message : String(err)}），請檢查網路後重試`,
          );
        } finally {
          this.loadingCv = false;
        }
        if (gen !== this.generation) return;
      }
      source = await openSource(this.cv, this.sourceSpec, this.options.camera);
    } catch (err) {
      if (gen !== this.generation) return;
      this.error = (err as Error).message;
      this.setStatus('error');
      return;
    }
    if (gen !== this.generation) {
      source.stop();
      return;
    }
    // model 模式、真的影像：第一次要載入模型（範例影片用腳本的骨架，不用模型）
    if (this.isModel && !source.isSample && !this.model) {
      this.loadingModel = true;
      this.updatePrompt();
      try {
        const model = await this.requireModels().pose(this.options.modelWorker !== false);
        if (this.disposed) model.close();
        else this.model = model;
      } catch (err) {
        this.loadingModel = false;
        if (gen !== this.generation) return;
        source.stop();
        this.error =
          err instanceof MissingModelsError
            ? err.message
            : `身體偵測模型載入失敗（${(err as Error)?.message ?? err}），請檢查網路後重試，或改用 detector: 'classic'`;
        this.setStatus('error');
        return;
      }
      this.loadingModel = false;
      if (gen !== this.generation) {
        source.stop();
        return;
      }
    }
    // 手部模型（fingers: true，或 model 模式加 handCheck: true）、真的影像：第一次要載入（範例影片用腳本的手指）
    if (this.needsHandModel && !source.isSample && !this.handModel) {
      this.loadingHands = true;
      this.updatePrompt();
      try {
        const model = await this.requireModels().hand(
          this.options.modelWorker !== false,
          this.options.handFocus ? 2 : 0,
        );
        if (this.disposed) model.close();
        else this.handModel = model;
      } catch (err) {
        this.loadingHands = false;
        if (gen !== this.generation) return;
        source.stop();
        this.error =
          err instanceof MissingModelsError
            ? err.message
            : `手部偵測模型載入失敗（${(err as Error)?.message ?? err}），請檢查網路後重試，或不要用 ${this.options.fingers ? 'fingers' : 'handCheck'}`;
        this.setStatus('error');
        return;
      }
      this.loadingHands = false;
      if (gen !== this.generation) {
        source.stop();
        return;
      }
    }
    // classic、真的影像：影像處理放進 Worker（第一次要在 Worker 裡載入 opencv.js）
    if (!this.isModel && !source.isSample && !this.visionHost && this.wantVisionWorker) {
      try {
        const host = await VisionWorkerHost.start();
        if (this.disposed) host.close();
        else this.visionHost = host;
      } catch (err) {
        this.visionWorkerOff = true;
        console.warn(`[camkit] 影像處理不能在 Worker 裡執行，改在主執行緒上：${(err as Error)?.message ?? err}`);
      }
      if (gen !== this.generation) {
        source.stop();
        return;
      }
    }
    this.source = source;
    this.sampleTime = 0;
    this.acc = Number.POSITIVE_INFINITY; // 下一幀馬上處理
    this.resetTracking();
    this.disposeVision();
    this.countdown = this.learnDelay();
    if (this.countdown <= 0) this.setExposureLock(true);
    this.setStatus(this.isModel ? 'waiting' : 'learning');
    this.updatePrompt();
  }

  stop(): void {
    this.generation++;
    this.countdown = 0;
    this.exposureLocked = false;
    this.source?.stop();
    this.source = null;
    this.disposeVision();
    this.resetTracking();
    this.buttonMap.forEach((b) => b.step(this._time, null));
    this.setStatus('idle');
  }

  relearn(delay?: number): void {
    this.relearnFor('manual', delay);
  }

  private relearnFor(reason: 'manual' | 'light', delay?: number): void {
    if (!this.source) return;
    this.disposeVision();
    this.resetTracking();
    this.countdown = Math.max(0, delay ?? this.learnDelay());
    // 倒數時放開自動曝光（讓攝影機適應現在的光線），開始學背景時再鎖住
    this.setExposureLock(this.countdown <= 0);
    this.setStatus(this.isModel ? 'waiting' : 'learning');
    this.emit('relearn', { reason });
    this.updatePrompt();
  }

  /** 鎖住／放開攝影機的自動曝光與白平衡（lockExposure: false、不支援時不做事） */
  private setExposureLock(lock: boolean): void {
    const source = this.source;
    // model 模式不用背景，攝影機自動調整比較好
    if (!source?.setExposureLock || this.options.lockExposure === false || this.isModel) return;
    if (!lock) this.exposureLocked = false;
    // 放開後再鎖住：先放開讓攝影機回到自動，鎖住時用的是自動調好的值
    source.setExposureLock(lock).then(
      (ok) => {
        if (this.source === source && lock) this.exposureLocked = ok;
      },
      () => {},
    );
  }

  get lighting(): { exposureLocked: boolean; gain: number; changed: boolean } {
    return { exposureLocked: this.exposureLocked, gain: this.gain, changed: this.lightChanged };
  }

  /** 學背景前倒數幾秒：learnDelay；沒設定時攝影機 3 秒、範例影片 0；model 模式不學背景，不倒數 */
  private learnDelay(): number {
    if (this.isModel) return 0;
    return this.options.learnDelay ?? (this.specClip ? 0 : 3);
  }

  recalibrate(): void {
    this.upper.reset();
    this.baseline = null;
    this.setPose(this.filter.force('none'));
    this.lean = 0;
    this.refreshAnchors();
    if (this.status === 'tracking') this.setStatus('calibrating');
    this.updatePrompt();
  }

  async setSource(source: CamSource): Promise<void> {
    const running = this.status !== 'idle';
    this.stop();
    this.sourceSpec = source;
    this.mirror = this.options.mirror ?? defaultMirror(source);
    this.syncSampleButtons();
    if (running || this.options.autoStart !== false) await this.start();
  }

  async setDetector(detector: CamDetector): Promise<void> {
    if (detector === this.detectorKind) return;
    const running = this.status !== 'idle';
    this.stop();
    this.detectorKind = detector;
    if (running) await this.start();
  }

  async listCameras(): Promise<{ deviceId: string; label: string }[]> {
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!md?.enumerateDevices) return [];
    const list = await md.enumerateDevices();
    return list
      .filter((d) => d.kind === 'videoinput')
      .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `攝影機 ${i + 1}` }));
  }

  setThresholds(thresholds: Partial<CamKitThresholds>): void {
    this.thresholds = { ...this.thresholds, ...thresholds };
  }

  anchor(name: CamAnchor): { x: number; y: number } | null {
    const base = this.upper.base;
    return base ? anchorPosition(name, base, this.W, this.H) : null;
  }

  addButton(def: CamButtonDef): CamButton {
    if (!def.id) throw new Error('CamKit.addButton：要有 id');
    this.removeButton(def.id);
    const b = new CamButtonImpl(
      def,
      () => this.thresholds,
      (name) => this.anchor(name),
    );
    this.buttonMap.set(def.id, b);
    return b;
  }

  removeButton(id: string): void {
    const b = this.buttonMap.get(id);
    if (!b) return;
    b.resetState();
    this.buttonMap.delete(id);
  }

  /**
   * 不經過攝影機直接觸發按鈕（<UICamButton> 被滑鼠、觸控按下）：和攝影機觸發一樣有 button 事件、'Cam:button:<id>'
   * @param id 按鈕名稱
   */
  pressButton(id: string): void {
    const b = this.buttonMap.get(id);
    if (!b?.firePress()) return;
    this.emit('button', { id: b.id, button: b, trigger: b.trigger });
    this.devicePulse(`button:${b.id}`);
  }

  button(id: string): CamButton | undefined {
    return this.buttonMap.get(id);
  }

  drawDebug(ctx: DebugCanvas, width: number, height: number, layers?: readonly CamDebugLayer[]): void {
    drawDebug(this, ctx, width, height, layers);
  }

  // ───────── 事件 ─────────

  on<K extends keyof CamKitEvents>(type: K, fn: (e: CamKitEvents[K]) => void): () => void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(fn as Listener);
    return () => this.off(type, fn);
  }

  off<K extends keyof CamKitEvents>(type: K, fn: (e: CamKitEvents[K]) => void): void {
    this.listeners.get(type)?.delete(fn as Listener);
  }

  private emit<K extends keyof CamKitEvents>(type: K, e: CamKitEvents[K]): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(e);
  }

  // ───────── 每幀 ─────────

  /**
   * 引擎每幀呼叫：時間到了就處理一格
   * @param dt 這一幀的真實時間（秒）
   * @param elapsed 引擎經過的真實時間（秒）
   */
  tick(dt: number, elapsed: number): void {
    this.engineTime = elapsed;
    if (!this.source || this.status === 'idle' || this.status === 'starting' || this.status === 'error') return;
    // 學背景前的倒數：不處理畫面（還沒離開座位的人不能被學進背景）
    if (this.countdown > 0) {
      this.countdown = Math.max(0, this.countdown - dt);
      if (this.countdown === 0) this.setExposureLock(true);
      this.acc = Number.POSITIVE_INFINITY; // 倒數完下一幀馬上處理
      this.updatePrompt();
      return;
    }
    const interval = 1 / Math.max(1, this.rate);
    this.acc += dt;
    // Worker 還在算上一格：結果回來才分析，這段時間不擷取新的一格
    if (this.awaiting && !this.finishFrame()) return;
    const fresh = this.source.hasNewFrame?.();
    if (fresh !== undefined) {
      // 知道攝影機什麼時候有新的一格：間隔到了（差不多）、而且有新的一格就馬上處理，畫面最新；
      // 等太久（例如影片暫停、沒有通知）還是照時間處理
      if (this.acc < interval * 0.75 - 1e-6) return;
      if (!fresh && this.acc < interval * 3) return;
      this.acc = 0;
    } else {
      if (this.acc < interval - 1e-6) return;
      // 跟不上時不補（丟掉落後的格數）
      this.acc = this.acc - interval >= interval || !Number.isFinite(this.acc) ? 0 : this.acc - interval;
    }
    this.processFrame();
    if (this.source?.isSample) this.sampleTime += interval;
  }

  /** 處理一格（測試也可以直接呼叫） */
  processFrame(): void {
    const source = this.source;
    if (!source) return;
    const size = source.size();
    if (!size.width || !size.height) return;
    const W = Math.max(32, Math.round(this.options.processWidth ?? 480));
    const H = Math.max(24, Math.round((W * size.height) / size.width));
    // Worker 出錯：改回主執行緒（重新學背景）
    if (this.vision?.failed) {
      console.warn(`[camkit] 影像處理的 Worker 出錯，改在主執行緒上處理：${this.visionHost?.error ?? ''}`);
      this.visionHost?.close();
      this.visionHost = null;
      this.visionWorkerOff = true;
      this.disposeVision();
    }
    if (!this.vision || W !== this.W || H !== this.H) {
      // 第一次、或畫面大小改變：重新配置，重新學背景
      this.disposeVision();
      this.W = W;
      this.H = H;
      // model 模式：剪影是人像遮罩，不學背景，不用 opencv（LiteVision）。
      // classic、真的影像：在 Worker 裡處理；範例影片在主執行緒上
      this.vision = this.isModel
        ? new LiteVision(W, H)
        : this.visionHost && !source.isSample
          ? this.visionHost.open(W, H, this.options.learnTime ?? LEARN_TIME)
          : new SyncVision(this.cv!, W, H, this.options.learnTime ?? LEARN_TIME);
      this.frame = { data: new Uint8Array(W * H * 4) };
      if (this.status !== 'learning' && !this.isModel) {
        this.resetTracking();
        this.setStatus('learning');
      }
    }
    const now = source.isSample ? this.sampleTime : this.engineTime;
    if (!source.grab(this.frame!, W, H, this.mirror, this.sampleTime)) return;
    const rgba = this.frame!.data as Uint8Array;
    // handsOnly：只用手部模型找手（不跑身體模型、不分析這一格）
    if (this._handsOnly && this.handModel && !source.clip) {
      this.processHandsOnly(source, rgba, W, H, now);
      return;
    }
    // 手部模型（手指、確認手）：同一格送去（範例影片用腳本；沒有人時不偵測）。
    // 送出前先拿走已經算好、還沒用的結果：它常在分析之後才回來，送出新的一格時會被清掉
    if (this.handModel && !source.clip && this.present) {
      const done = this.takeHands();
      if (done) this.handsReady = done;
      this.sendHands(source, rgba, W, H);
    }
    // model 模式、真的影像：送去偵測，結果回來（Worker 裡要等推論；主執行緒上當下就有）才分析這一格
    if (this.isModel && !source.isSample && this.model) {
      if (!this.model.send(rgba, W, H, this.engineTime * 1000)) return;
      this.awaiting = { kind: 'pose', source, W, H, now, at: this.engineTime };
      this.finishFrame();
      return;
    }
    // classic、影像處理在 Worker 裡：送去處理（按鈕的範圍一起送），結果回來才分析這一格
    if (this.vision!.inWorker) {
      const sent = this.vision!.send(
        this.frame!,
        this.thresholds,
        true,
        { compensate: this.options.compensateBrightness !== false, frameTime: this.frameDt(now) },
        this.buttonShapes(W, H),
      );
      if (!sent) return;
      this.awaiting = { kind: 'vision', source, W, H, now, at: this.engineTime };
      this.finishFrame();
      return;
    }
    this.analyzeFrame(source, W, H, now, this.isModel ? this.detectPose(source, W, H) : null);
  }

  /**
   * handsOnly 的一格：拿手部模型上一次的結果（在 Worker 裡算，晚一格）更新左右手，再送這一格（最多兩隻手）。
   * handFocus 時兩隻手都追蹤到就只送每隻手附近（原始解析度切出來、放大：離鏡頭遠的小手、揮動時糊掉的手比較認得出來），
   * 有一隻手不見時每兩次送一次整個畫面（很快找回來）
   */
  private processHandsOnly(source: FrameSource, rgba: Uint8Array, W: number, H: number, now: number): void {
    this._time = now;
    if (this.lastProcess >= 0 && this.engineTime > this.lastProcess) {
      const inst = 1 / (this.engineTime - this.lastProcess);
      this.fps = this.fps ? this.fps * 0.9 + inst * 0.1 : inst;
    }
    this.lastProcess = this.engineTime;
    const done = this.takeHands();
    if (done) this.lastHands = done;
    // 距離的單位：身體模型量過的臉寬（開 handsOnly 之前），沒有時畫面寬的 0.1
    const unit = this.lastFaceW || W * 0.1;
    const seen = done ? collectHands(done, unit, this.mirror) : null;
    if (seen && seen.length > 0) this.handsSeenAt = now;
    const r = this.handsOnlyTracker.push(seen, now, unit);
    const toCam = (h: { found: boolean; x: number; y: number }, prev: CamHand): CamHand =>
      h.found ? { found: true, active: true, x: h.x / W, y: h.y / H, source: 'hand' } : lostHand(prev);
    this.hands = { left: toCam(r.left, this.hands.left), right: toCam(r.right, this.hands.right) };
    // 游標：畫面右邊的那一隻（和 model 模式一樣）
    const cursor = [this.hands.left, this.hands.right].filter((h) => h.found).sort((a, b) => b.x - a.x)[0];
    this.hand = cursor ? { ...cursor } : { ...this.hand, found: false, active: false };
    this.pxHand = cursor ? { x: cursor.x * W, y: cursor.y * H, active: true, shoulder: null } : null;
    // handFocus：下一次手部模型要看的範圍（追蹤到的手，以手掌為中心）
    if (this.options.handFocus) {
      const region = (h: { found: boolean; x: number; y: number }) =>
        h.found ? { x: h.x, y: h.y, size: HANDS_ONLY_FOCUS_FACES * unit } : null;
      this.focus = { left: region(r.left), right: region(r.right) };
    }
    const missing = !r.left.found || !r.right.found;
    this.sendHands(source, rgba, W, H, missing ? 2 : FOCUS_FULL_EVERY);
    // 體感按鈕：停留（dwell）照手的位置判斷；其他觸發方式要剪影或手指，這裡沒有算（見 stepButtons）
    this.stepButtons(now, true, true);
  }

  /**
   * 拿送去偵測那一格的結果並分析
   * @returns 有沒有做完（false：結果還沒回來）
   */
  private finishFrame(): boolean {
    const a = this.awaiting;
    if (!a) return true;
    // 影像處理的 Worker 出錯：不用等，放掉這一格（下一格改在主執行緒上處理）
    if (a.kind === 'vision' && this.vision?.failed) {
      this.awaiting = null;
      return true;
    }
    const d = a.kind === 'pose' ? this.model?.take() : null;
    const v = a.kind === 'vision' ? this.vision?.take() : null;
    if (!d && !v) {
      // 太久沒回來（Worker 掉了）：放掉這一格，下一格重送
      if (this.engineTime - a.at > AWAIT_LIMIT) this.awaiting = null;
      return !this.awaiting;
    }
    this.awaiting = null;
    // 等的時候開了 handsOnly：身體模型的結果不用了
    if (this._handsOnly && this.handModel && !a.source.clip) return true;
    // 等的時候換了來源、大小或釋放了畫面：這一格不算
    if (a.source !== this.source || a.W !== this.W || a.H !== this.H || !this.frame || !this.vision) return true;
    this.analyzeFrame(a.source, a.W, a.H, a.now, d ?? null, v ?? undefined);
    return true;
  }

  /**
   * 分析一格（this.frame 是這一格的畫面）
   * @param now 這一格的時間（秒）
   * @param detection model 模式的關鍵點與人像遮罩；classic 時 null
   * @param processed Worker 已經處理好的這一格（classic）；沒有時在這裡處理
   */
  private analyzeFrame(
    source: FrameSource,
    W: number,
    H: number,
    now: number,
    detection: { landmarks: PoseLandmarks | null; mask: Uint8Array | null } | null,
    processed?: VisionFrame,
  ): void {
    this._time = now;
    const dt = this.frameDt(now);
    this.prevFrameTime = now;
    if (this.lastProcess >= 0 && this.engineTime > this.lastProcess) {
      const inst = 1 / (this.engineTime - this.lastProcess);
      this.fps = this.fps ? this.fps * 0.9 + inst * 0.1 : inst;
    }
    this.lastProcess = this.engineTime;

    const th = this.thresholds;
    // model 模式：身體關鍵點與人像遮罩（範例影片用腳本的骨架）
    let pose: PoseLandmarks | null = null;
    let silhouette: Uint8Array | undefined;
    if (this.isModel && detection) {
      pose = detection.landmarks;
      silhouette = detection.mask ?? this.blankMask(W * H);
    }
    this.pxPose = pose;
    let v = processed;
    if (!v) {
      this.vision!.send(
        this.frame!,
        th,
        !this.isModel,
        { compensate: this.options.compensateBrightness !== false, frameTime: dt, silhouette },
        [],
      );
      v = this.vision!.take()!;
    }
    this.gain = v.gain;
    if (v.learning) {
      this.setStatus('learning');
      this.stepButtons(now, false);
      this.updatePrompt();
      return;
    }
    // 光線大變化持續一陣子：自動重新學背景（先倒數讓玩家離開座位）；model 模式沒有背景
    this.lightChanged = !this.isModel && v.silArea > th.lightArea;
    if (!this.isModel && this.options.autoRelearn !== false && this.lightWatch.push(now, v.silArea)) {
      this.relearnFor('light');
      return;
    }

    // 手部模型這一格的新結果（Worker 的可能晚一格；沒有新的時 null）：確認手、手指都用
    // 剛回來的比較新；沒有時用送出前先拿走的
    this.handsNow = this.handModel && !source.clip && this.present ? (this.takeHands() ?? this.handsReady) : null;
    this.handsReady = null;
    if (this.handsNow) this.lastHands = this.handsNow;
    else if (!this.present) this.lastHands = [];
    if (this.handsNow && this.handsNow.length > 0) this.handsSeenAt = now;

    // 半身：頭、基準。model 模式身體模型找不到人、手部模型剛剛還看得到手（手臂遮住臉）：人還在
    const holding =
      this.isModel && this.present && !v.body && now - this.handsSeenAt <= HANDS_KEEP_PRESENT && !source.clip;
    const r = holding ? this.upper.hold() : this.upper.update(v.body, W, H, v.box, dt);
    if (r.left) {
      this.present = false;
      this.baseline = null;
      this.setPose(this.filter.force('none'));
      this.lean = 0;
      this.depth = 0;
      this.motion.reset();
      this.clap.reset();
      this.head.reset();
      this.refreshAnchors();
      this.emit('leave', {});
    }
    if (r.found && !this.present) {
      this.present = true;
      this.emit('enter', {});
    }
    this.pxBody = r.body;
    this.body = r.body ? this.toBody(r.body, v.bodyArea) : null;
    if (r.calibrated && r.base) {
      this.baseline = { top: r.base.top / H, headX: r.base.hx / W, width: r.base.w / W };
      this.refreshAnchors();
    }
    this.setStatus(!this.present ? 'waiting' : this.upper.base ? 'tracking' : 'calibrating');
    if (r.calibrated && this.baseline) this.emit('calibrated', { baseline: this.baseline });

    // 姿勢
    const base = this.upper.base;
    if (base && r.body) {
      // model：先看只有關鍵點分得出來的姿勢（交叉、拉弓、摸頭、摸肩），其他用剪影
      const now =
        (this.isModel ? modelPose(pose, W, H, this.mirror) : null) ?? classifyPose(r.body, base, th, this.mirror);
      const change = this.filter.push(now, this.options.holdTime ?? HOLD_TIME, dt);
      this.setPose(change);
      this.lean = leanAmount(r.body.hx, base, this.mirror);
      this.depth = depthAmount(r.body.headW, base);
    }

    // 揮手、滑動（辨識中才算：坐進來、離開時整個身體在動）
    if (this.status === 'tracking' && base) {
      const m = v.motion && this.motion.areaOk(v.motion.area, W, H) ? v.motion : null;
      const moving = !!v.motion && v.motion.area > th.handMinArea * W * H;
      const wh = this.wheelHands;
      const seenHands = [wh.left, wh.right].filter((h) => h.found);
      // 握著方向盤時兩手一起轉，不算滑動、揮手
      if (this.steerTracker.steering) this.motion.reset();
      else {
        const g = this.motion.push(
          now,
          m,
          W,
          H,
          { top: base.top, S: base.w, hx: r.body?.hx },
          moving,
          seenHands,
          v.motion,
        );
        if (g) this.gesture(g, W, H);
      }
      // 點頭、搖頭
      const h = r.body ? this.head.push(now, r.body.top, r.body.headCx, base.w) : null;
      if (h) this.gesture({ gesture: h, x: r.body!.hx, y: r.body!.top }, W, H);
      // 出拳（要手腕的前後：只有 model）
      if (this.isModel) {
        const wd = wristDepth(pose, W, H, this.mirror);
        const p = this.punch.push(now, wd, wd.sW);
        if (p) this.gesture({ gesture: 'punch', x: p.x, y: p.y }, W, H, p.hand);
      }
    } else {
      this.motion.reset();
      this.head.reset();
      this.punch.reset();
    }

    // 手的游標、左右手、拍手
    if (r.found && this.isModel) {
      const sides = this.modelHands(pose, W, H, now);
      this.stepClap(now, sides.left, sides.right, []);
      const px = (h: CamHand) => ({ found: h.found, x: h.x * W, y: h.y * H });
      this.wheelHands = { left: px(this.hands.left), right: px(this.hands.right) };
    } else if (holding) {
      // 身體模型找不到人：手的球跟著手部模型（HandPresence 照預測的位置延續左右）
      this.modelHands(null, W, H, now);
      this.wheelHands = { left: { found: false, x: 0, y: 0 }, right: { found: false, x: 0, y: 0 } };
    } else if (r.found) {
      const h = this.handTracker.update(v.skin, W, H, r.body ? { x: r.body.hx, y: r.body.top } : undefined);
      this.pxHand = h.found ? { x: h.x, y: h.y, active: h.active, shoulder: h.shoulder } : null;
      if (h.found) this.hand = { found: true, active: h.active, x: h.x / W, y: h.y / H, source: 'skin' };
      else this.hand = { ...this.hand, found: false, active: false };
      // 左右手（以玩家為準）：鏡像時畫面左邊是玩家的左手，沒有鏡像時對調
      const side = (s: SideHand, prev: CamHand): CamHand =>
        s.found ? { found: true, active: s.active, x: s.x / W, y: s.y / H, source: 'skin' } : lostHand(prev);
      const { left, right } = h.sides;
      this.hands = this.mirror
        ? { left: side(left, this.hands.left), right: side(right, this.hands.right) }
        : { left: side(right, this.hands.left), right: side(left, this.hands.right) };
      this.stepClap(
        now,
        left,
        right,
        v.skin.map((b) => b.r),
      );
      // 方向盤：每一側膚色最上面的點（手在胸前時，離肩膀最遠的點是手肘）
      const top = (s: SideHand) => (s.top ? { found: true, ...s.top } : { found: false, x: 0, y: 0 });
      this.wheelHands = this.mirror ? { left: top(left), right: top(right) } : { left: top(right), right: top(left) };
    } else if (!this.present) {
      this.handTracker.reset();
      this.handIdentity.reset();
      this.handStabilizer.reset();
      this.handPresence.reset();
      this.pxHand = null;
      this.hand = { ...this.hand, found: false, active: false };
      this.hands = { left: lostHand(this.hands.left), right: lostHand(this.hands.right) };
    }

    // 雙手方向盤（辨識中才算）
    if (this.status === 'tracking' && base && r.found) {
      const { left, right } = this.wheelHands;
      // model：手要在肩膀前面（摸肩膀時兩手也在胸前兩側）
      const wd = this.isModel ? wristDepth(pose, W, H, this.mirror) : null;
      const front = (p: { z: number; sz: number } | null) => !!p && p.z < p.sz - 0.4 * (wd?.sW ?? 0);
      const inFront = !wd || (front(wd.left) && front(wd.right));
      this.steerTracker.push(left, right, this.mirror, base.top, r.body?.hx ?? base.hx, base.w, dt, inFront);
    } else this.steerTracker.reset();

    // 手指（fingers: true）
    this.pinchesNow = [];
    if (this.options.fingers) this.stepFingers(source, pose, W, H, dt);

    this.stepButtons(now, true);
    this.updatePrompt();
  }

  // ───────── 內部 ─────────

  /** 這一格代表的時間：和上一格的間隔（電腦忙、少處理幾格時比較長）；暫停後的第一格最多算 MAX_FRAME_TIME */
  private frameDt(now: number): number {
    return this.prevFrameTime >= 0 && now > this.prevFrameTime
      ? Math.min(MAX_FRAME_TIME, now - this.prevFrameTime)
      : 1 / Math.max(1, this.rate);
  }

  /** 要量剪影、變化的按鈕（停留、捏不用量）：Worker 處理那一格時一起量 */
  private buttonShapes(W: number, H: number): [string, PxShape][] {
    const out: [string, PxShape][] = [];
    for (const b of this.buttonMap.values()) {
      if (b.trigger === 'dwell' || b.trigger === 'pinch') continue;
      const shape = b.shape(W, H);
      if (shape) out.push([b.id, shape]);
    }
    return out;
  }

  /** 一次性的動作：事件與 'Cam:<動作>' */
  private gesture(g: MotionGesture, W: number, H: number, hand?: 'left' | 'right'): void {
    this.emit('gesture', {
      gesture: g.gesture,
      x: g.x / W,
      y: g.y / H,
      ...(hand ? { hand } : {}),
      ...(g.direction ? { direction: g.direction } : {}),
    });
    this.devicePulse(g.gesture);
  }

  /** 手指：範例影片用腳本，其他用手部模型；左右手的手形、捏 */
  private stepFingers(source: FrameSource, pose: PoseLandmarks | null, W: number, H: number, dt: number): void {
    let left: readonly PosePoint[] | null = null;
    let right: readonly PosePoint[] | null = null;
    if (this.present) {
      if (source.clip) ({ left, right } = sampleHands(this.sampleTime, W, H, this.mirror, source.clip));
      // 手部模型的結果（這一格新的，或上一次的）
      else if (this.handModel) ({ left, right } = this.assignHands(this.lastHands, pose, W, H));
    }
    this.pxFingers = { left, right };
    const held = new Set<string>();
    for (const side of ['left', 'right'] as const) {
      const r = this.fingerTrackers[side].push(side === 'left' ? left : right, W, H, dt);
      const f = this.fingerTrackers[side].state;
      if (r.shape) this.emit('handShape', { hand: side, shape: r.shape[0], previous: r.shape[1] });
      if (r.pinched) {
        this.pinchesNow.push({ x: f.pinchX, y: f.pinchY });
        this.emit('gesture', { gesture: 'pinch', x: f.pinchX, y: f.pinchY, hand: side });
        this.devicePulse('pinch');
      }
      if (f.shape !== 'none' && f.shape !== 'other') held.add(`hand:${f.shape}`);
    }
    // 'Cam:hand:<手形>'：任何一隻手是這個手形時按著
    for (const id of this.heldShapes) if (!held.has(id)) this.device?.release(id);
    for (const id of held) if (!this.heldShapes.has(id)) this.device?.press(id);
    this.heldShapes = held;
  }

  /**
   * 手部模型找到的手 → 玩家的左右手：有身體關鍵點時找最近的手腕；沒有時用模型的標籤
   * （模型假設畫面是鏡像的：鏡像時標籤就是玩家的左右，沒有鏡像時相反）
   */
  private assignHands(
    found: readonly { landmarks: PosePoint[]; label: 'Left' | 'Right' }[],
    pose: PoseLandmarks | null,
    W: number,
    H: number,
  ): { left: PosePoint[] | null; right: PosePoint[] | null } {
    const out: { left: PosePoint[] | null; right: PosePoint[] | null } = { left: null, right: null };
    const wrists = wristDepth(pose, W, H, this.mirror);
    for (const h of found) {
      const w = h.landmarks[0];
      let side: 'left' | 'right';
      if (wrists.left || wrists.right) {
        const d = (p: { x: number; y: number } | null) => (p ? Math.hypot(p.x - w.x, p.y - w.y) : Infinity);
        side = d(wrists.left) <= d(wrists.right) ? 'left' : 'right';
      } else {
        const byLabel = h.label === 'Left' ? 'left' : 'right';
        side = this.mirror ? byLabel : byLabel === 'left' ? 'right' : 'left';
      }
      if (!out[side]) out[side] = h.landmarks;
      else {
        const other = side === 'left' ? 'right' : 'left';
        if (!out[other]) out[other] = h.landmarks;
      }
    }
    return out;
  }

  /** 拍手（辨識中才算）：兩隻手分開後很快合在一起；left、right 是畫面左右的手（像素） */
  private stepClap(
    now: number,
    left: SideHand,
    right: SideHand,
    skin: { x: number; y: number; width: number; height: number }[],
  ): void {
    const base = this.upper.base;
    if (this.status !== 'tracking' || !base) {
      this.clap.reset();
      return;
    }
    const c = this.clap.push(now, { left, right, skin, S: base.w, H: this.H, head: { top: base.top, hx: base.hx } });
    if (c) {
      this.emit('gesture', { gesture: 'clap', x: c.x / this.W, y: c.y / this.H });
      this.devicePulse('clap');
    }
  }

  /**
   * 手部模型送一格：handFocus 時只送每隻手附近（從原始解析度的畫面切出來、放大），每 FOCUS_FULL_EVERY 次、
   * 或不知道手在哪裡時送整個畫面
   * @param fullEvery 每幾次送一次整個畫面
   */
  private sendHands(source: FrameSource, rgba: Uint8Array, W: number, H: number, fullEvery = FOCUS_FULL_EVERY): void {
    const model = this.handModel!;
    if (model.busy) return;
    const t = this.engineTime * 1000;
    const regions = [this.focus.left, this.focus.right];
    const full = this.handSends++ % fullEvery === 0;
    if (this.options.handFocus && source.grabTiles && !full && (regions[0] || regions[1])) {
      const S = FOCUS_TILE;
      const buffer = (this.tileBuffer ??= new Uint8Array(S * S * 2 * 4));
      const norm = regions.map(
        (r) => r && { x: (r.x - r.size / 2) / W, y: (r.y - r.size / 2) / H, width: r.size / W, height: r.size / H },
      );
      if (source.grabTiles(buffer, S, norm, this.mirror)) {
        if (model.send(buffer, S, S * 2, t, regions.map(Boolean))) this.sentTiles = regions;
        return;
      }
    }
    if (model.send(rgba, W, H, t)) this.sentTiles = null;
  }

  /** 拿手部模型的結果；分格偵測的換回整個畫面的像素座標 */
  private takeHands(): HandDetection[] | null {
    const result = this.handModel!.take();
    const tiles = this.sentTiles;
    if (!result || !tiles) return result;
    const out: HandDetection[] = [];
    for (const d of result) {
      if (d.tile === undefined) {
        out.push(d);
        continue;
      }
      const r = tiles[d.tile];
      if (!r) continue;
      const k = r.size / FOCUS_TILE;
      const x0 = r.x - r.size / 2;
      const y0 = r.y - r.size / 2;
      out.push({
        label: d.label,
        landmarks: d.landmarks.map((p) => ({ x: x0 + p.x * k, y: y0 + p.y * k, z: (p.z ?? 0) * k, v: p.v })),
      });
    }
    return out;
  }

  /** model 模式的手：關鍵點 → 游標、玩家的左右手；傳回畫面左右的手（拍手用） */
  private modelHands(
    pose: PoseLandmarks | null,
    W: number,
    H: number,
    now: number,
  ): { left: SideHand; right: SideHand } {
    const ph = poseHands(pose, W, H, this.mirror, this.thresholds);
    // 臉寬（距離門檻的單位）：手臂遮住耳朵時量到的會忽大忽小（一格之內 22 → 50 像素）：
    // 至少 0.35 個肩寬（肩膀不會被擋住），再平滑（每格只往新的值靠 10%）
    // 身體模型整個骨架亂掉一格（肩寬突然差很多、左右手肘對調）：這一格不判斷左右手（HandPresence 沿用上一格）。
    // 差很多的情況持續好幾格（真的靠近、遠離鏡頭）就接受新的肩寬
    const span = ph.arms.left?.span ?? ph.arms.right?.span ?? 0;
    let glitch = false;
    if (span > 0) {
      glitch = this.spanAvg > 0 && Math.abs(span - this.spanAvg) > SPAN_GLITCH * this.spanAvg;
      this.spanGlitches = glitch ? this.spanGlitches + 1 : 0;
      if (this.spanGlitches > SPAN_GLITCH_FRAMES) {
        this.spanAvg = span;
        this.spanGlitches = 0;
        glitch = false;
      } else if (!glitch) this.spanAvg = this.spanAvg > 0 ? this.spanAvg + (span - this.spanAvg) * FACE_SMOOTH : span;
    }
    // 左右肩對調（肩寬差不多，上面查不出來）：整個骨架左右翻過來一格，左手腕會放在右手上。
    // 平常左右肩在畫面上的順序固定（玩家面對鏡頭）；翻過來好幾格才當作真的轉身了
    const ls = ph.arms.left?.shoulder;
    const rs = ph.arms.right?.shoulder;
    if (ls && rs && span > 0) {
      const order = Math.sign(rs.x - ls.x);
      const flipped = this.shoulderOrder !== 0 && order !== this.shoulderOrder && Math.abs(rs.x - ls.x) > span * 0.3;
      this.flipFrames = flipped ? this.flipFrames + 1 : 0;
      if (flipped && this.flipFrames <= SPAN_GLITCH_FRAMES) glitch = true;
      else if (Math.abs(rs.x - ls.x) > span * 0.3) this.shoulderOrder = order;
    }
    if (ph.faceW > 0 && !glitch) {
      const measured = Math.max(ph.faceW, span * FACE_MIN_SPAN);
      this.lastFaceW = this.lastFaceW > 0 ? this.lastFaceW + (measured - this.lastFaceW) * FACE_SMOOTH : measured;
    }
    const faceW = this.lastFaceW || ph.faceW;
    const toCam = (s: PoseHand, prev: CamHand): CamHand =>
      s.found ? { found: true, active: s.active, x: s.x / W, y: s.y / H, source: 'pose' } : lostHand(prev);
    const c = ph.cursor;
    this.pxHand = c.found ? { x: c.x, y: c.y, active: c.active, shoulder: c.shoulder } : null;
    this.hand = toCam(c, this.hand);
    // 左右不交換（HandIdentity）→ 位置穩定（HandStabilizer：手放下到畫面外、兩手靠近、短暫看不到）
    const named = this.handIdentity.push(ph.weakLeft, ph.weakRight, ph.faceW);
    let { left, right } = this.handStabilizer.push(named.left, named.right, ph.faceW, W, H);
    // handCheck：手部模型確認手真的在畫面裡（放下、移出畫面、被擋住的手不算）、左右是對的
    if (this.handModel && this.options.handCheck)
      ({ left, right } = this.handPresence.push(
        left,
        right,
        ph.arms,
        this.handsNow,
        now,
        faceW,
        W,
        this.mirror,
        glitch,
      ));
    // handFocus：下一次手部模型要看的範圍
    if (this.handModel && this.options.handFocus && !glitch)
      this.focus = handFocusRegions({ left, right }, named, ph.arms, faceW, W);
    this.hands = { left: toCam(left, this.hands.left), right: toCam(right, this.hands.right) };
    return { left: ph.screenLeft, right: ph.screenRight };
  }

  /**
   * model 模式的一格（同步）：範例影片用腳本的骨架與只畫人的遮罩；真的影像由 processFrame 送去模型
   * @returns 關鍵點（像素）與人像遮罩（W×H，0／255；下一格之前有效）
   */
  private detectPose(
    source: FrameSource,
    W: number,
    H: number,
  ): { landmarks: PoseLandmarks | null; mask: Uint8Array | null } {
    if (source.isSample) {
      const cv = this.cv!;
      const m = (this.sampleMats ??= { person: new cv.Mat(), gray: new cv.Mat(), small: new cv.Mat() });
      renderSamplePerson(cv, m.person, this.sampleTime, source.clip);
      cv.cvtColor(m.person, m.gray, cv.COLOR_RGBA2GRAY);
      cv.resize(m.gray, m.small, new cv.Size(W, H), 0, 0, cv.INTER_NEAREST);
      if (this.mirror) {
        cv.flip(m.small, m.gray, 1);
        cv.threshold(m.gray, m.small, 0, 255, cv.THRESH_BINARY);
      } else cv.threshold(m.small, m.small, 0, 255, cv.THRESH_BINARY);
      const landmarks = sampleLandmarks(this.sampleTime, W, H, this.mirror, source.clip);
      return { landmarks: landmarks.some((p) => p.v > 0) ? landmarks : null, mask: m.small.data as Uint8Array };
    }
    // 真的影像由 processFrame 送去模型（這裡只在模型還沒載入時用到）
    return { landmarks: null, mask: null };
  }

  /** 全黑的遮罩（沒有人） */
  private blankMask(n: number): Uint8Array {
    if (this.emptyMask.data?.length !== n) this.emptyMask.data = new Uint8Array(n);
    return this.emptyMask.data;
  }

  private toBody(b: PxBody, area: number): CamBody {
    const { W, H } = this;
    return {
      box: { x: b.box.x / W, y: b.box.y / H, width: b.box.width / W, height: b.box.height / H },
      top: b.top / H,
      headX: b.hx / W,
      sideTop: { left: b.leftTop / H, right: b.rightTop / H },
      area,
      seated: b.seated,
      ...this.shoulders(),
    };
  }

  /** 兩肩（model 模式、兩肩都看得清楚、在畫面裡時） */
  private shoulders(): { shoulders: { x: number; y: number; width: number } } | Record<string, never> {
    const lm = this.isModel ? this.pxPose : null;
    if (!lm) return {};
    const { W, H } = this;
    const a = lm[LM.leftShoulder];
    const b = lm[LM.rightShoulder];
    const ok = (p: PosePoint | undefined) => !!p && (p.v ?? 1) >= 0.5 && p.x >= 0 && p.x <= W && p.y >= 0 && p.y <= H;
    if (!ok(a) || !ok(b)) return {};
    return {
      shoulders: { x: (a.x + b.x) / 2 / W, y: (a.y + b.y) / 2 / H, width: Math.hypot(a.x - b.x, a.y - b.y) / W },
    };
  }

  /**
   * 判斷體感按鈕（每處理一格呼叫一次）
   * @param measuring 這一格有沒有量（false：學背景中，按鈕不判斷）
   * @param handsOnly 只用手部模型找手的一格：只有手的位置，沒有剪影、變化像素與手指，
   *   所以只判斷停留（dwell）；碰（touch）、揮（wave）、捏（pinch）這一格不判斷（和學背景時一樣）
   */
  private stepButtons(now: number, measuring: boolean, handsOnly = false): void {
    this.showSampleButtons();
    const vision = this.vision;
    for (const b of this.buttonMap.values()) {
      const usable = handsOnly ? b.trigger === 'dwell' : vision !== null;
      const shape = measuring && usable ? b.shape(this.W, this.H) : null;
      let input = null;
      if (shape) {
        const m =
          b.trigger === 'dwell' || b.trigger === 'pinch' || !vision
            ? { overlap: 0, change: 0 }
            : vision.measure(b.id, shape);
        const h = this.hand;
        // 停留：游標、左手、右手，任何一隻舉起來的手在按鈕裡就算（畫面左邊的按鈕也按得到）
        let inside = false;
        if (b.trigger === 'dwell') {
          for (const c of [h, this.hands.left, this.hands.right]) {
            if (!c.found || !c.active) continue;
            const px = c.x * this.W;
            const py = c.y * this.H;
            if (
              shape.kind === 'circle'
                ? Math.hypot(px - shape.cx, py - shape.cy) < shape.r
                : Math.abs(px - shape.cx) < shape.w / 2 && Math.abs(py - shape.cy) < shape.h / 2
            )
              inside = true;
          }
        }
        // 捏：手指捏的位置在按鈕裡
        let pinched = false;
        if (b.trigger === 'pinch') {
          const hit = (x: number, y: number) => {
            const px = x * this.W;
            const py = y * this.H;
            return shape.kind === 'circle'
              ? Math.hypot(px - shape.cx, py - shape.cy) < shape.r
              : Math.abs(px - shape.cx) < shape.w / 2 && Math.abs(py - shape.cy) < shape.h / 2;
          };
          for (const f of [this.fingerTrackers.left.state, this.fingerTrackers.right.state])
            if (f.found && hit(f.pinchX, f.pinchY)) inside = true;
          pinched = this.pinchesNow.some((p) => hit(p.x, p.y));
        }
        input = { ...m, cursorInside: inside, pinched };
      }
      if (b.step(now, input)) {
        this.emit('button', { id: b.id, button: b, trigger: b.trigger });
        this.devicePulse(`button:${b.id}`);
      }
    }
  }

  /** 一次性的按鍵：這一幀按下又放開（wasPressed 成立一幀） */
  private devicePulse(id: string): void {
    // duck、舉手的手勢就是進入姿勢的那一刻，'Cam:duck'、'Cam:raiseLeft'… 已經由姿勢按下
    if (POSE_MOMENTS.has(id)) return;
    this.device?.press(id);
    this.device?.release(id);
  }

  private setPose(change: [CamPose, CamPose] | null): void {
    if (!change) return;
    const [pose, previous] = change;
    if (previous !== 'none') this.device?.release(previous);
    if (pose !== 'none') this.device?.press(pose);
    this.emit('pose', { pose, previous });
    if (pose === 'duck' && previous === 'neutral') this.emit('gesture', { gesture: 'duck', x: this.body?.headX });
    // 舉手的那一刻：從沒舉手變成舉手（張開雙臂放下來經過舉手不算）；舉了一隻再舉另一隻是 raiseBoth
    const raised = (p: CamPose) => p === 'raiseLeft' || p === 'raiseRight' || p === 'raiseBoth' || p === 'armsOpen';
    if (
      (pose === 'raiseBoth' && previous !== 'raiseBoth' && previous !== 'armsOpen') ||
      (raised(pose) && pose !== 'armsOpen' && pose !== 'raiseBoth' && !raised(previous))
    ) {
      const sides = this.body?.sideTop;
      const x = pose === 'raiseBoth' ? this.body?.headX : this.hands[pose === 'raiseLeft' ? 'left' : 'right'].x;
      this.emit('gesture', {
        gesture: pose as CamGesture,
        x,
        y: sides ? Math.min(sides.left, sides.right) : undefined,
      });
    }
  }

  private setStatus(status: CamStatus): void {
    if (status === this.status) return;
    const previous = this.status;
    this.status = status;
    this.emit('status', { status, previous });
    this.updatePrompt();
  }

  private updatePrompt(): void {
    const p =
      this.options.prompts === false
        ? null
        : promptFor({
            status: this.status,
            error: this.error,
            top: this.pxBody && this.H ? this.pxBody.top / this.H : null,
            baselineTop: this.baseline?.top ?? null,
            lightChanged: this.lightChanged,
            countdown: this.countdown,
            autoRelearn: this.options.autoRelearn !== false,
            loadingCv: this.loadingCv,
            loadingModel: this.loadingModel,
            loadingHands: this.loadingHands,
          });
    if (p !== this.prompt) {
      this.prompt = p;
      this.emit('prompt', { prompt: p });
    }
  }

  private refreshAnchors(): void {
    for (const b of this.buttonMap.values()) b.refreshAnchor();
  }

  /** 清掉辨識狀態（重新學背景、換來源） */
  private resetTracking(): void {
    this.upper.reset();
    this.motion.reset();
    this.clap.reset();
    this.handTracker.reset();
    this.baseline = null;
    this.body = null;
    this.pxBody = null;
    this.pxHand = null;
    this.pxPose = null;
    this.lean = 0;
    this.depth = 0;
    this.head.reset();
    this.steerTracker.reset();
    this.punch.reset();
    for (const f of [this.fingerTrackers.left, this.fingerTrackers.right]) f.reset();
    this.pxFingers = { left: null, right: null };
    for (const id of this.heldShapes) this.device?.release(id);
    this.heldShapes.clear();
    this.lightChanged = false;
    this.lightWatch.reset();
    this.hand = { found: false, active: false, x: 0.5, y: 0.5, source: 'skin' };
    this.hands = { left: lostHand(null), right: lostHand(null) };
    this.setPose(this.filter.force('none'));
    if (this.present) {
      this.present = false;
      this.emit('leave', {});
    }
    this.refreshAnchors();
    for (const b of this.buttonMap.values()) b.resetState();
  }

  private disposeVision(): void {
    this.vision?.delete();
    this.vision = null;
    this.frame = null;
    if (this.sampleMats) for (const m of Object.values(this.sampleMats)) m.delete();
    this.sampleMats = null;
    this.W = this.H = 0;
    this.prevFrameTime = -1;
    this.awaiting = null;
    this.lastHands = [];
    this.handsNow = null;
    this.handsReady = null;
    this.handPresence.reset();
    this.focus = { left: null, right: null };
    this.sentTiles = null;
    this.handsSeenAt = Number.NEGATIVE_INFINITY;
    this.lastFaceW = 0;
    this.spanAvg = 0;
    this.spanGlitches = 0;
    this.shoulderOrder = 0;
    this.flipFrames = 0;
  }

  /** 移除套件時：關攝影機、釋放所有 Mat、放開按鍵 */
  dispose(): void {
    this.stop();
    this.device?.releaseAll();
    this.device = null;
    this.listeners.clear();
    this.model?.close();
    this.model = null;
    this.handModel?.close();
    this.handModel = null;
    this.visionHost?.close();
    this.visionHost = null;
    this.disposed = true;
  }
}
