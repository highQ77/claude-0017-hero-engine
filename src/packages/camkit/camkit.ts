/**
 * CamKit 本體：狀態機（idle → starting → learning → waiting → calibrating → tracking）、依 rate 處理、
 * 姿勢／手勢／按鈕的事件、提示。影像處理交給 vision.ts，判斷規則交給各個純函式模組。
 */
import { CamButtonImpl } from './buttons';
import type { CV, Mat } from './cv';
import { DEFAULT_THRESHOLDS } from './defaults';
import { ClapDetector } from './clap';
import { HandTracker, type SideHand } from './hand';
import { LightWatch } from './lighting';
import type { PoseModel } from './mediapipe';
import { type PoseHand, type PoseLandmarks, poseHands } from './pose';
import { MotionTracker } from './motion';
import { classifyPose, leanAmount, PoseFilter } from './posture';
import { renderSamplePerson, SAMPLE_BUTTONS, sampleButtonShown, sampleLandmarks } from './sample';
import { defaultMirror, type FrameSource, openSource } from './source';
import type {
  CamAnchor,
  CamBaseline,
  CamBody,
  CamDetector,
  CamButton,
  CamButtonDef,
  CamDebugLayer,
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
import { Vision } from './vision';
import { drawDebug } from './debug';

/** 外部裝置的按鍵（Input.registerDevice 用的 ButtonSet） */
export interface DeviceButtons {
  press(id: string): void;
  release(id: string): void;
  releaseAll(): void;
}

/** 學背景幾秒、姿勢要連續幾秒才確認（預設；每秒 30 格時是 40 格、6 格） */
const LEARN_TIME = 4 / 3;
const HOLD_TIME = 0.2;
/** 一格最多代表幾秒（暫停、切到別的分頁回來後，第一格不會一次把學背景、校正走完） */
const MAX_FRAME_TIME = 0.25;
/** 頭頂離畫面上緣不到這個比例：太近了，舉手會超出畫面 */
const TOO_CLOSE = 0.08;

/** 提示文字 */
export const PROMPTS = {
  starting: '正在開啟攝影機…',
  /** detector: 'model' 第一次下載模型 */
  loadingModel: '正在載入身體偵測模型…',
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
  /** 正在下載身體偵測模型 */
  loadingModel?: boolean;
}): string | null {
  if (s.loadingModel && s.status === 'starting') return PROMPTS.loadingModel;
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
  /** 範例影片的人像遮罩（model 模式）：只畫人的 480×360、灰階、縮小後 */
  private sampleMats: { person: Mat; gray: Mat; small: Mat } | null = null;
  private readonly emptyMask: { data: Uint8Array | null } = { data: null };
  private vision: Vision | null = null;
  private frame: Mat | null = null;
  private W = 0;
  private H = 0;
  private readonly upper: UpperBody;
  private readonly filter = new PoseFilter();
  private readonly motion: MotionTracker;
  private readonly clap: ClapDetector;
  private readonly handTracker: HandTracker;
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

  constructor(
    private readonly cv: CV,
    options: CamKitOptions = {},
  ) {
    this.options = options;
    this.sourceSpec = options.source ?? 'camera';
    this.detectorKind = options.detector ?? 'classic';
    this.mirror = options.mirror ?? defaultMirror(this.sourceSpec);
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...options.thresholds };
    const th = () => this.thresholds;
    this.upper = new UpperBody(th);
    this.motion = new MotionTracker(th, () => this.rate);
    this.clap = new ClapDetector(th);
    this.handTracker = new HandTracker(th);
    this.syncSampleButtons();
  }

  /** 範例影片的虛擬按鈕：來源是範例影片時加上（鏡像時左右對調），別的來源時拿掉 */
  private syncSampleButtons(): void {
    for (const { def } of SAMPLE_BUTTONS) this.removeButton(def.id);
    if (this.sourceSpec !== 'sample' || this.options.sampleButtons === false) return;
    for (const { def } of SAMPLE_BUTTONS) {
      const flip = this.mirror && def.x !== undefined;
      this.addButton({ ...def, x: flip ? 1 - (def.x ?? 0) : def.x, enabled: false });
    }
  }

  /** 範例影片的按鈕只在影片用到的那一段啟用 */
  private showSampleButtons(): void {
    if (!this.source?.isSample) return;
    for (const sb of SAMPLE_BUTTONS) {
      const b = this.buttonMap.get(sb.def.id);
      const on = sampleButtonShown(sb, this.sampleTime);
      if (b && b.def.enabled !== on) b.set({ enabled: on });
    }
  }

  // ───────── 狀態 ─────────

  get detector(): CamDetector {
    return this.detectorKind;
  }

  /** 每秒處理幾次（預設 30） */
  private get rate(): number {
    return this.options.rate ?? 30;
  }

  /** model 模式：不學背景（人像遮罩） */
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
    return this.vision?.hasBodyMask ? this.vision.bodyCopy : null;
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
        const { createPoseModel } = await import('./mediapipe');
        const model = await createPoseModel();
        if (this.disposed) model.close();
        else this.model = model;
      } catch (err) {
        this.loadingModel = false;
        if (gen !== this.generation) return;
        source.stop();
        this.error = `身體偵測模型載入失敗（${(err as Error)?.message ?? err}），請檢查網路後重試，或改用 detector: 'classic'`;
        this.setStatus('error');
        return;
      }
      this.loadingModel = false;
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
    return this.options.learnDelay ?? (this.sourceSpec === 'sample' ? 0 : 3);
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
    if (this.acc < interval - 1e-6) return;
    // 跟不上時不補（丟掉落後的格數）
    this.acc = this.acc - interval >= interval || !Number.isFinite(this.acc) ? 0 : this.acc - interval;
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
    if (!this.vision || W !== this.W || H !== this.H) {
      // 第一次、或畫面大小改變：重新配置，重新學背景
      this.disposeVision();
      this.W = W;
      this.H = H;
      // model 模式不學背景（剪影是人像遮罩）
      this.vision = new Vision(this.cv, W, H, this.isModel ? 0 : (this.options.learnTime ?? LEARN_TIME));
      this.frame = new this.cv.Mat(H, W, this.cv.CV_8UC4);
      if (this.status !== 'learning' && !this.isModel) {
        this.resetTracking();
        this.setStatus('learning');
      }
    }
    const now = source.isSample ? this.sampleTime : this.engineTime;
    if (!source.grab(this.frame!, W, H, this.mirror, this.sampleTime)) return;
    this._time = now;
    // 這一格代表的時間：和上一格的間隔（電腦忙、少處理幾格時比較長）；暫停後的第一格最多算 MAX_FRAME_TIME
    const dt =
      this.prevFrameTime >= 0 && now > this.prevFrameTime
        ? Math.min(MAX_FRAME_TIME, now - this.prevFrameTime)
        : 1 / Math.max(1, this.rate);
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
    if (this.isModel) {
      const d = this.detectPose(source, W, H);
      pose = d.landmarks;
      silhouette = d.mask ?? this.blankMask(W * H);
    }
    this.pxPose = pose;
    const v = this.vision!.process(this.frame!, th, !this.isModel, {
      compensate: this.options.compensateBrightness !== false,
      frameTime: dt,
      silhouette,
    });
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

    // 半身：頭、基準
    const r = this.upper.update(v.body, W, H, v.box, dt);
    if (r.left) {
      this.present = false;
      this.baseline = null;
      this.setPose(this.filter.force('none'));
      this.lean = 0;
      this.motion.reset();
      this.clap.reset();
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
      const change = this.filter.push(
        classifyPose(r.body, base, th, this.mirror),
        this.options.holdTime ?? HOLD_TIME,
        dt,
      );
      this.setPose(change);
      this.lean = leanAmount(r.body.hx, base, this.mirror);
    }

    // 揮手、滑動（辨識中才算：坐進來、離開時整個身體在動）
    if (this.status === 'tracking') {
      const m = v.motion && this.motion.areaOk(v.motion.area, W, H) ? v.motion : null;
      const g = this.motion.push(now, m, W, H);
      if (g) {
        this.emit('gesture', { gesture: g.gesture, x: g.x / W, y: g.y / H });
        this.devicePulse(g.gesture);
      }
    } else this.motion.reset();

    // 手的游標、左右手、拍手
    if (r.found && this.isModel) {
      const sides = this.modelHands(pose, W, H);
      this.stepClap(now, sides.left, sides.right, []);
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
    } else if (!this.present) {
      this.handTracker.reset();
      this.pxHand = null;
      this.hand = { ...this.hand, found: false, active: false };
      this.hands = { left: lostHand(this.hands.left), right: lostHand(this.hands.right) };
    }

    this.stepButtons(now, true);
    this.updatePrompt();
  }

  // ───────── 內部 ─────────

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
    const c = this.clap.push(now, { left, right, skin, S: base.w, H: this.H });
    if (c) {
      this.emit('gesture', { gesture: 'clap', x: c.x / this.W, y: c.y / this.H });
      this.devicePulse('clap');
    }
  }

  /** model 模式的手：關鍵點 → 游標、玩家的左右手；傳回畫面左右的手（拍手用） */
  private modelHands(pose: PoseLandmarks | null, W: number, H: number): { left: SideHand; right: SideHand } {
    const ph = poseHands(pose, W, H, this.mirror, this.thresholds);
    const toCam = (s: PoseHand, prev: CamHand): CamHand =>
      s.found ? { found: true, active: s.active, x: s.x / W, y: s.y / H, source: 'pose' } : lostHand(prev);
    const c = ph.cursor;
    this.pxHand = c.found ? { x: c.x, y: c.y, active: c.active, shoulder: c.shoulder } : null;
    this.hand = toCam(c, this.hand);
    this.hands = { left: toCam(ph.left, this.hands.left), right: toCam(ph.right, this.hands.right) };
    return { left: ph.screenLeft, right: ph.screenRight };
  }

  /**
   * model 模式的一格：範例影片用腳本的骨架與只畫人的遮罩；其他來源用模型
   * @returns 關鍵點（像素）與人像遮罩（W×H，0／255；下一格之前有效）
   */
  private detectPose(
    source: FrameSource,
    W: number,
    H: number,
  ): { landmarks: PoseLandmarks | null; mask: Uint8Array | null } {
    if (source.isSample) {
      const cv = this.cv;
      const m = (this.sampleMats ??= { person: new cv.Mat(), gray: new cv.Mat(), small: new cv.Mat() });
      renderSamplePerson(cv, m.person, this.sampleTime);
      cv.cvtColor(m.person, m.gray, cv.COLOR_RGBA2GRAY);
      cv.resize(m.gray, m.small, new cv.Size(W, H), 0, 0, cv.INTER_NEAREST);
      if (this.mirror) {
        cv.flip(m.small, m.gray, 1);
        cv.threshold(m.gray, m.small, 0, 255, cv.THRESH_BINARY);
      } else cv.threshold(m.small, m.small, 0, 255, cv.THRESH_BINARY);
      const landmarks = sampleLandmarks(this.sampleTime, W, H, this.mirror);
      return { landmarks: landmarks.some((p) => p.v > 0) ? landmarks : null, mask: m.small.data as Uint8Array };
    }
    if (!this.model || !this.frame) return { landmarks: null, mask: null };
    return this.model.detect(this.frame.data as Uint8Array, W, H, this.engineTime * 1000);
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
    };
  }

  private stepButtons(now: number, measuring: boolean): void {
    this.showSampleButtons();
    const vision = this.vision;
    for (const b of this.buttonMap.values()) {
      const shape = measuring && vision ? b.shape(this.W, this.H) : null;
      let input = null;
      if (shape && vision) {
        const m = b.trigger === 'dwell' ? { overlap: 0, change: 0 } : vision.measure(shape);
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
        input = { ...m, cursorInside: inside };
      }
      if (b.step(now, input)) {
        this.emit('button', { id: b.id, button: b, trigger: b.trigger });
        this.devicePulse(`button:${b.id}`);
      }
    }
  }

  /** 一次性的按鍵：這一幀按下又放開（wasPressed 成立一幀） */
  private devicePulse(id: string): void {
    // duck 手勢就是進入 duck 姿勢的那一刻，'Cam:duck' 已經由姿勢按下
    if (id === 'duck') return;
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
            loadingModel: this.loadingModel,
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
    this.frame?.delete();
    this.frame = null;
    if (this.sampleMats) for (const m of Object.values(this.sampleMats)) m.delete();
    this.sampleMats = null;
    this.W = this.H = 0;
    this.prevFrameTime = -1;
  }

  /** 移除套件時：關攝影機、釋放所有 Mat、放開按鍵 */
  dispose(): void {
    this.stop();
    this.device?.releaseAll();
    this.device = null;
    this.listeners.clear();
    this.model?.close();
    this.model = null;
    this.disposed = true;
  }
}
