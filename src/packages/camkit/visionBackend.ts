/**
 * 影像處理放在哪裡：主執行緒（SyncVision，當下處理完）或 Web Worker（vision.worker.ts，晚一點才有結果），都是 classic 模式用（opencv）。
 * model 模式用 LiteVision（liteVision.ts，不用 opencv）。
 * 用法和 MediaPipe 一樣是「送一格、之後拿結果」：send() 送出（上一格還沒回來時 false），take() 拿那一格的結果。
 *
 * Worker 版本的按鈕量測：送出時把按鈕的範圍一起送過去，Worker 處理完那一格就量好（按鈕的位置是送出時的，晚一格）。
 * Worker 出錯時 failed 變成 true，CamKit 改回主執行緒（重新學背景）。
 */
import type { PxShape } from './buttons';
import type { CV, Mat } from './cv';
import type { FrameBuffer } from './source';
import type { CamKitThresholds } from './types';
import { Vision, type VisionFrame } from './vision';
import type { ButtonMeasure, VisionRequest, VisionResponse } from './vision.worker';

/** 送一格時的設定 */
export interface VisionSendOptions {
  compensate: boolean;
  frameTime: number;
  /** 外面給的剪影（model 模式的人像遮罩）；只有主執行緒版本支援 */
  silhouette?: Uint8Array;
}

/** 影像處理（主執行緒或 Worker） */
export interface VisionBackend {
  /** 是不是在 Worker 裡處理 */
  readonly inWorker: boolean;
  /** Worker 出錯了（CamKit 要改回主執行緒） */
  readonly failed: boolean;
  /**
   * 送一格去處理
   * @param frame 這一格的畫面（W×H×4 RGBA，已經鏡像）；會複製一份，送出後可以改
   * @param buttons 要量的按鈕（Worker 版本用；主執行緒版本之後直接 measure）
   * @returns 有沒有送出（上一格還在處理時 false）
   */
  send(
    frame: FrameBuffer,
    th: CamKitThresholds,
    wantSkin: boolean,
    opts: VisionSendOptions,
    buttons: readonly [string, PxShape][],
  ): boolean;
  /** 上次送出那一格的結果（只能拿一次）；還沒處理完時 null */
  take(): VisionFrame | null;
  /** 按鈕的剪影重疊比例、變化比例（最近處理完的那一格） */
  measure(id: string, shape: PxShape): ButtonMeasure;
  /** 最大區塊的遮罩（偵錯畫面用）；沒有時 null */
  readonly bodyMask: Uint8Array | null;
  /** 釋放（Worker 版本：之後回來的結果都不要） */
  delete(): void;
}

/** 主執行緒上處理：send() 當下就處理完 */
export class SyncVision implements VisionBackend {
  readonly inWorker = false;
  readonly failed = false;
  private readonly vision: Vision;
  /** 這一格的畫面（opencv 的 Mat；從 send 的像素複製過來） */
  private readonly mat: Mat;
  private result: VisionFrame | null = null;

  constructor(cv: CV, W: number, H: number, learnTime: number) {
    this.vision = new Vision(cv, W, H, learnTime);
    this.mat = new cv.Mat(H, W, cv.CV_8UC4);
  }

  send(frame: FrameBuffer, th: CamKitThresholds, wantSkin: boolean, opts: VisionSendOptions): boolean {
    (this.mat.data as Uint8Array).set(frame.data.subarray(0, this.vision.W * this.vision.H * 4));
    this.result = this.vision.process(this.mat, th, wantSkin, opts);
    return true;
  }

  take(): VisionFrame | null {
    const r = this.result;
    this.result = null;
    return r;
  }

  measure(_id: string, shape: PxShape): ButtonMeasure {
    return this.vision.measure(shape);
  }

  get bodyMask(): Uint8Array | null {
    return this.vision.hasBodyMask ? this.vision.bodyCopy : null;
  }

  delete(): void {
    this.vision.delete();
    this.mat.delete();
  }
}

/** Worker 這麼久沒回結果就當作掉了，可以再送（毫秒） */
const STALL_MS = 1000;

/**
 * 影像處理的 Worker（每個 CamKit 一個，重新學背景時沿用，只是重新開始）
 */
export class VisionWorkerHost {
  private gen = 0;
  /** 目前的那一份（gen 對得上的） */
  private current: WorkerVision | null = null;
  private closed = false;
  private failedWith: string | null = null;

  private constructor(private readonly worker: Worker) {
    worker.addEventListener('message', (e: MessageEvent<VisionResponse>) => {
      const msg = e.data;
      if (msg.type === 'error') this.fail(msg.message);
      else if (msg.type === 'frame' && this.current && msg.gen === this.current.gen) this.current.receive(msg.result);
    });
    worker.addEventListener('error', (e) => {
      e.preventDefault();
      this.fail(e.message || 'Worker 錯誤');
    });
  }

  /** 啟動 Worker、載入 opencv.js（失敗時丟出錯誤） */
  static start(): Promise<VisionWorkerHost> {
    const worker = new Worker(new URL('./vision.worker.ts', import.meta.url), { type: 'module' });
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        worker.removeEventListener('message', onMessage);
        worker.removeEventListener('error', onError);
      };
      const onMessage = (e: MessageEvent<VisionResponse>) => {
        if (e.data.type === 'ready') {
          cleanup();
          resolve(new VisionWorkerHost(worker));
        } else if (e.data.type === 'error') {
          cleanup();
          worker.terminate();
          reject(new Error(e.data.message));
        }
      };
      const onError = (e: ErrorEvent) => {
        e.preventDefault();
        cleanup();
        worker.terminate();
        reject(new Error(e.message || 'Worker 無法啟動'));
      };
      worker.addEventListener('message', onMessage);
      worker.addEventListener('error', onError);
      worker.postMessage({ type: 'init' } satisfies VisionRequest);
    });
  }

  /** 出錯的原因（沒有出錯時 null） */
  get error(): string | null {
    return this.failedWith;
  }

  /** （重新）開始：新的背景模型 */
  open(W: number, H: number, learnTime: number): VisionBackend {
    this.current?.delete();
    const gen = ++this.gen;
    if (!this.failedWith && !this.closed) this.post({ type: 'setup', gen, W, H, learnTime });
    this.current = new WorkerVision(this, gen, W, H);
    return this.current;
  }

  /** 送訊息給 Worker */
  post(msg: VisionRequest, transfer: Transferable[] = []): void {
    if (!this.failedWith && !this.closed) this.worker.postMessage(msg, transfer);
  }

  /** 沒有在用了（WorkerVision.delete） */
  release(v: WorkerVision): void {
    if (this.current === v) this.current = null;
  }

  private fail(why: string): void {
    if (this.failedWith || this.closed) return;
    this.failedWith = why;
    this.worker.terminate();
  }

  close(): void {
    if (this.closed) return;
    this.current?.delete();
    if (!this.failedWith) this.worker.postMessage({ type: 'close' } satisfies VisionRequest);
    this.closed = true;
  }
}

/** Worker 裡處理的一份（VisionWorkerHost.open 建立） */
class WorkerVision implements VisionBackend {
  readonly inWorker = true;
  private pending = false;
  private sentAt = 0;
  private result: VisionFrame | null = null;
  private measures = new Map<string, ButtonMeasure>();
  private mask: Uint8Array | null = null;
  private deleted = false;

  constructor(
    private readonly host: VisionWorkerHost,
    readonly gen: number,
    private readonly W: number,
    private readonly H: number,
  ) {}

  get failed(): boolean {
    return this.host.error !== null;
  }

  send(
    frame: FrameBuffer,
    th: CamKitThresholds,
    wantSkin: boolean,
    opts: VisionSendOptions,
    buttons: readonly [string, PxShape][],
  ): boolean {
    if (this.deleted || this.failed) return false;
    if (this.pending && performance.now() - this.sentAt < STALL_MS) return false;
    // 複製一份轉移過去（CamKit 下一格會重用自己的畫面）
    const buffer = frame.data.slice(0, this.W * this.H * 4).buffer;
    this.pending = true;
    this.sentAt = performance.now();
    this.result = null;
    this.host.post(
      {
        type: 'frame',
        gen: this.gen,
        buffer,
        th: { ...th },
        wantSkin,
        compensate: opts.compensate,
        frameTime: opts.frameTime,
        buttons: buttons.map(([id, s]) => [id, { ...s }]),
      },
      [buffer],
    );
    return true;
  }

  /** Worker 處理完一格 */
  receive(r: { frame: VisionFrame; measures: [string, ButtonMeasure][] }): void {
    if (this.deleted) return;
    this.pending = false;
    this.result = r.frame;
    this.measures = new Map(r.measures);
    this.mask = r.frame.body;
  }

  take(): VisionFrame | null {
    const r = this.result;
    this.result = null;
    return r;
  }

  measure(id: string): ButtonMeasure {
    return this.measures.get(id) ?? { overlap: 0, change: 0 };
  }

  get bodyMask(): Uint8Array | null {
    return this.mask;
  }

  delete(): void {
    this.deleted = true;
    this.host.release(this);
  }
}
