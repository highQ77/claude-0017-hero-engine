/**
 * MediaPipe Pose Landmarker（detector: 'model'）：33 個身體關鍵點＋人像遮罩；
 * MediaPipe Hand Landmarker（fingers: true）：每隻手 21 個關鍵點。
 * camkit 裡只有這個檔案（與 mediapipeCore.ts、mediapipe.worker.ts）用到 MediaPipe，CamKit 的 API 看不到它；
 * 只有 model.ts（@engine/packages/camkit/model）引用這個檔案，而且是用到時才動態 import：
 * 遊戲沒有 import camkit/model 時打包結果裡沒有 MediaPipe；import 了但沒用到模型（classic、範例影片）時不會下載。
 *
 * 偵測在 Web Worker 裡做（mediapipe.worker.ts，每個模型一個 Worker）：推論要幾十毫秒，放在主執行緒上
 * 遊戲那一幀就會卡住。用法是「送一格、之後拿結果」：send() 把畫面複本送出去，take() 拿到那一格的結果
 * （還沒算完時 null）。不能用 Worker 時（沒有 Worker、啟動失敗、執行中出錯）自動改在主執行緒上偵測，
 * 介面一樣，只是 send() 當下就算完。
 *
 * 檔案全部跟著專案發布（不依賴 Google 的 CDN，離線、內網也能用）：
 *   @mediapipe/tasks-vision 的 WASM（約 15 MB）、models/pose_landmarker_lite.task（約 5.8 MB）與
 *   models/hand_landmarker.task（約 7.8 MB），都是 Apache 2.0
 */
import wasmLoaderPath from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmBinaryPath from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';
import type { WorkerRequest, WorkerResponse } from './mediapipe.worker';
import {
  createHandCore,
  createPoseCore,
  type HandDetection,
  type ModelPaths,
  type PoseDetection,
} from './mediapipeCore';
import handModelPath from './models/hand_landmarker.task?url';
import modelPath from './models/pose_landmarker_lite.task?url';

export type { HandDetection, PoseDetection } from './mediapipeCore';

/** 實際用的硬體：GPU（WebGL）或 CPU */
type Delegate = 'GPU' | 'CPU';

/** 偵測器（每個 CamKit 一個：VIDEO 模式會跟著前後格追蹤） */
export interface DetectModel<R> {
  /** 實際用的硬體 */
  readonly delegate: Delegate;
  /** 是不是在 Worker 裡偵測（false：在主執行緒上） */
  readonly inWorker: boolean;
  /**
   * 送一格去偵測
   * @param rgba 畫面（W×H×4，已經鏡像）；會複製一份，送出後可以改
   * @param timeMs 時間（毫秒，要一直變大）
   * @param tiles 手部模型分格偵測（見 mediapipeCore 的 HandModel.detect）；身體模型不用
   * @returns 有沒有送出（上一格還在算時 false，這一格不偵測）
   */
  send(rgba: Uint8Array, W: number, H: number, timeMs: number, tiles?: readonly boolean[]): boolean;
  /** 上一格還在算（send 會回傳 false）：送出前先看，可以省下準備畫面的時間 */
  readonly busy?: boolean;
  /** 上次送出那一格的結果（只能拿一次）；還沒算完時 null */
  take(): R | null;
  close(): void;
}

/** 身體偵測器 */
export type PoseModel = DetectModel<PoseDetection>;
/** 手部偵測器（最多兩隻手） */
export type HandModel = DetectModel<HandDetection[]>;

/** Worker 這麼久沒回結果就當作掉了，可以再送（毫秒） */
const STALL_MS = 1000;

/** 主執行緒上的同步偵測器 */
interface SyncModel<R> {
  readonly delegate: Delegate;
  detect(rgba: Uint8Array, W: number, H: number, timeMs: number, tiles?: readonly boolean[]): R;
  close(): void;
}

/** 完整網址：Worker 裡相對網址的基準是 Worker 的檔案，不是網頁 */
const absolute = (url: string) => new URL(url, location.href).href;

const paths = (model: string): ModelPaths => ({
  wasmLoader: absolute(wasmLoaderPath),
  wasmBinary: absolute(wasmBinaryPath),
  model: absolute(model),
});

/**
 * 建立身體偵測器：先試 Worker，不行就在主執行緒上
 * @param useWorker false 時直接在主執行緒上偵測
 */
export function createPoseModel(useWorker = true): Promise<PoseModel> {
  const p = paths(modelPath);
  return createModel<PoseDetection>(
    'pose',
    p,
    useWorker,
    () => createPoseCore(p),
    (msg) =>
      msg.type === 'pose'
        ? {
            landmarks: msg.landmarks,
            mask: msg.mask && msg.mask.byteLength >= msg.W * msg.H ? new Uint8Array(msg.mask) : null,
          }
        : null,
  );
}

/**
 * 建立手部偵測器：先試 Worker，不行就在主執行緒上
 * @param useWorker false 時直接在主執行緒上偵測
 * @param tiles 分格偵測最多幾格（handFocus 用 2）；0 不分格
 */
export function createHandModel(useWorker = true, tiles = 0): Promise<HandModel> {
  const p = paths(handModelPath);
  return createModel<HandDetection[]>(
    'hand',
    p,
    useWorker,
    () => createHandCore(p, tiles),
    (msg) => (msg.type === 'hands' ? msg.hands : null),
    tiles,
  );
}

async function createModel<R>(
  kind: 'pose' | 'hand',
  p: ModelPaths,
  useWorker: boolean,
  core: () => Promise<SyncModel<R>>,
  parse: (msg: WorkerResponse) => R | null,
  tiles = 0,
): Promise<DetectModel<R>> {
  if (useWorker && typeof Worker !== 'undefined') {
    try {
      const { worker, delegate } = await startWorker(kind, p, tiles);
      return fromWorker(worker, delegate, parse, core);
    } catch (err) {
      console.warn(`[camkit] MediaPipe 不能在 Worker 裡執行，改在主執行緒上偵測：${(err as Error)?.message ?? err}`);
    }
  }
  return fromSync(await core());
}

/** 啟動 Worker 並載入模型 */
function startWorker(kind: 'pose' | 'hand', p: ModelPaths, tiles = 0): Promise<{ worker: Worker; delegate: Delegate }> {
  const worker = new Worker(new URL('./mediapipe.worker.ts', import.meta.url), { type: 'module' });
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
    };
    const onMessage = (e: MessageEvent<WorkerResponse>) => {
      const msg = e.data;
      if (msg.type === 'ready') {
        cleanup();
        resolve({ worker, delegate: msg.delegate });
      } else if (msg.type === 'error') {
        cleanup();
        worker.terminate();
        reject(new Error(msg.message));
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
    const init: WorkerRequest = { type: 'init', kind, paths: p, ...(tiles ? { tiles } : {}) };
    worker.postMessage(init);
  });
}

/** 主執行緒上的偵測器：send() 當下就算完 */
function fromSync<R>(model: SyncModel<R>): DetectModel<R> {
  let result: R | null = null;
  return {
    get delegate() {
      return model.delegate;
    },
    inWorker: false,
    send(rgba, W, H, timeMs, tiles) {
      result = model.detect(rgba, W, H, timeMs, tiles);
      return true;
    },
    take() {
      const r = result;
      result = null;
      return r;
    },
    close() {
      model.close();
    },
  };
}

/** Worker 裡的偵測器；Worker 出錯時改在主執行緒上（換好之前不偵測） */
function fromWorker<R>(
  worker: Worker,
  initialDelegate: Delegate,
  parse: (msg: WorkerResponse) => R | null,
  core: () => Promise<SyncModel<R>>,
): DetectModel<R> {
  let delegate = initialDelegate;
  /** 送出、還沒回來的那一格（時間）；沒有時 null */
  let pending: number | null = null;
  let sentAt = 0;
  let result: R | null = null;
  /** 出錯後換成的主執行緒偵測器 */
  let fallback: DetectModel<R> | null = null;
  let failed = false;
  let closed = false;

  const fail = (why: string) => {
    if (failed || closed) return;
    failed = true;
    pending = null;
    worker.terminate();
    console.warn(`[camkit] MediaPipe 的 Worker 出錯，改在主執行緒上偵測：${why}`);
    core().then(
      (m) => {
        if (closed) m.close();
        else fallback = fromSync(m);
      },
      (err) => console.error('[camkit] MediaPipe 在主執行緒上也無法載入', err),
    );
  };
  worker.addEventListener('message', (e: MessageEvent<WorkerResponse>) => {
    const msg = e.data;
    if (msg.type === 'error') return fail(msg.message);
    if (msg.type === 'ready') return;
    // 等太久重送過的話，舊的那一格晚回來：不要
    if (msg.t !== pending) return;
    pending = null;
    delegate = msg.delegate;
    result = parse(msg);
  });
  worker.addEventListener('error', (e) => {
    e.preventDefault();
    fail(e.message || 'Worker 錯誤');
  });

  return {
    get delegate() {
      return fallback?.delegate ?? delegate;
    },
    get inWorker() {
      return !failed;
    },
    get busy() {
      return !fallback && pending !== null && performance.now() - sentAt < STALL_MS;
    },
    send(rgba, W, H, timeMs, tiles) {
      if (fallback) return fallback.send(rgba, W, H, timeMs, tiles);
      if (failed || closed) return false;
      if (pending !== null && performance.now() - sentAt < STALL_MS) return false;
      // 複製一份轉移過去（CamKit 下一格會重用自己的畫面）
      const buffer = rgba.slice(0, W * H * 4).buffer;
      pending = timeMs;
      sentAt = performance.now();
      result = null;
      const msg: WorkerRequest = { type: 'frame', buffer, W, H, t: timeMs, ...(tiles ? { tiles: [...tiles] } : {}) };
      worker.postMessage(msg, [buffer]);
      return true;
    },
    take() {
      if (fallback) return fallback.take();
      const r = result;
      result = null;
      return r;
    },
    close() {
      closed = true;
      fallback?.close();
      if (!failed) {
        const msg: WorkerRequest = { type: 'close' };
        worker.postMessage(msg);
      }
    },
  };
}
