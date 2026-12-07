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
import { MotionTracker } from './motion';
import { classifyPose, leanAmount, PoseFilter } from './posture';
import { SAMPLE_BUTTONS, sampleButtonShown } from './sample';
import { defaultMirror, type FrameSource, openSource } from './source';
import type {
  CamAnchor,
  CamBaseline,
  CamBody,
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

/** 頭頂離畫面上緣不到這個比例：太近了，舉手會超出畫面 */
const TOO_CLOSE = 0.08;

/** 提示文字 */
export const PROMPTS = {
  starting: '正在開啟攝影機…',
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
}): string | null {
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
  return { found: false, active: false, x: prev?.x ?? 0.5, y: prev?.y ?? 0.5, source: 'skin' };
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
  /** 最近一格的手（像素，偵錯畫面用） */
  pxHand: { x: number; y: number; active: boolean; shoulder: { x: number; y: number } | null } | null = null;
  private sampleTime = 0;
  private engineTime = 0;
  private acc = 0;
  private lastProcess = -1;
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
    this.mirror = options.mirror ?? defaultMirror(this.sourceSpec);
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...options.thresholds };
    const th = () => this.thresholds;
    this.upper = new UpperBody(th);
    this.motion = new MotionTracker(th);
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
    this.source = source;
    this.sampleTime = 0;
    this.acc = Number.POSITIVE_INFINITY; // 下一幀馬上處理
    this.resetTracking();
    this.disposeVision();
    this.countdown = this.learnDelay();
    if (this.countdown <= 0) this.setExposureLock(true);
    this.setStatus('learning');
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
    this.setStatus('learning');
    this.emit('relearn', { reason });
    this.updatePrompt();
  }

  /** 鎖住／放開攝影機的自動曝光與白平衡（lockExposure: false、不支援時不做事） */
  private setExposureLock(lock: boolean): void {
    const source = this.source;
    if (!source?.setExposureLock || this.options.lockExposure === false) return;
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

  /** 學背景前倒數幾秒：learnDelay；沒設定時攝影機 3 秒、範例影片 0 */
  private learnDelay(): number {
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
    const interval = 1 / Math.max(1, this.options.rate ?? 30);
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
      this.vision = new Vision(this.cv, W, H, this.options.learnFrames ?? 40);
      this.frame = new this.cv.Mat(H, W, this.cv.CV_8UC4);
      if (this.status !== 'learning') {
        this.resetTracking();
        this.setStatus('learning');
      }
    }
    const now = source.isSample ? this.sampleTime : this.engineTime;
    if (!source.grab(this.frame!, W, H, this.mirror, this.sampleTime)) return;
    this._time = now;
    if (this.lastProcess >= 0 && this.engineTime > this.lastProcess) {
      const inst = 1 / (this.engineTime - this.lastProcess);
      this.fps = this.fps ? this.fps * 0.9 + inst * 0.1 : inst;
    }
    this.lastProcess = this.engineTime;

    const th = this.thresholds;
    const v = this.vision!.process(this.frame!, th, true, {
      compensate: this.options.compensateBrightness !== false,
      frameTime: 1 / Math.max(1, this.options.rate ?? 30),
    });
    this.gain = v.gain;
    if (v.learning) {
      this.setStatus('learning');
      this.stepButtons(now, false);
      this.updatePrompt();
      return;
    }
    this.lightChanged = v.silArea > th.lightArea;
    // 光線大變化持續一陣子：自動重新學背景（先倒數讓玩家離開座位）
    if (this.options.autoRelearn !== false && this.lightWatch.push(now, v.silArea)) {
      this.relearnFor('light');
      return;
    }

    // 半身：頭、基準
    const r = this.upper.update(v.body, W, H, v.box);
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
      const change = this.filter.push(classifyPose(r.body, base, th, this.mirror), this.options.hold ?? 6);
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

    // 手的游標
    if (r.found) {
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
      // 拍手（辨識中才算）：兩隻手分開後很快合在一起
      const base = this.upper.base;
      if (this.status === 'tracking' && base) {
        const c = this.clap.push(now, { left, right, skin: v.skin.map((b) => b.r), S: base.w, H });
        if (c) {
          this.emit('gesture', { gesture: 'clap', x: c.x / W, y: c.y / H });
          this.devicePulse('clap');
        }
      } else this.clap.reset();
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
    this.W = this.H = 0;
  }

  /** 移除套件時：關攝影機、釋放所有 Mat、放開按鍵 */
  dispose(): void {
    this.stop();
    this.device?.releaseAll();
    this.device = null;
    this.listeners.clear();
    this.disposed = true;
  }
}
