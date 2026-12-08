/**
 * MediaPipe 的 Web Worker：身體或手部偵測在這裡做，主執行緒（遊戲的每一幀）不用等推論。
 * 一個 Worker 只放一個模型（身體、手部各一個 Worker，可以同時算）。
 *
 * 訊息（mediapipe.ts 送來 → 這裡回）：
 *   init  { kind, paths, tiles? }    → ready { delegate } 或 error { message }（tiles：手部模型分格偵測最多幾格）
 *   frame { buffer, W, H, t, tiles? } → pose { landmarks, mask, t, W, H, delegate } 或 hands { hands, t, W, H, delegate }
 *   close                            → 關掉模型，結束 Worker
 * buffer 是畫面（W×H×4，已經鏡像）的複本，用轉移（transfer）送過來；回傳的遮罩也用轉移。
 */
import { createHandCore, createPoseCore, type HandModel, type ModelPaths, type PoseModel } from './mediapipeCore';
import type { PosePoint } from './pose';

/** 主執行緒送來的訊息 */
export type WorkerRequest =
  | { type: 'init'; kind: 'pose' | 'hand'; paths: ModelPaths; tiles?: number }
  | { type: 'frame'; buffer: ArrayBuffer; W: number; H: number; t: number; tiles?: boolean[] }
  | { type: 'close' };

/** 回給主執行緒的訊息 */
export type WorkerResponse =
  | { type: 'ready'; delegate: 'GPU' | 'CPU' }
  | { type: 'error'; message: string }
  | {
      type: 'pose';
      landmarks: PosePoint[] | null;
      mask: ArrayBuffer | null;
      /** 送來那一格的時間（對應是哪一格） */
      t: number;
      W: number;
      H: number;
      delegate: 'GPU' | 'CPU';
    }
  | {
      type: 'hands';
      hands: { landmarks: PosePoint[]; label: 'Left' | 'Right'; tile?: number }[];
      t: number;
      W: number;
      H: number;
      delegate: 'GPU' | 'CPU';
    };

interface WorkerScope {
  postMessage(message: WorkerResponse, transfer?: Transferable[]): void;
  addEventListener(type: 'message', fn: (e: MessageEvent<WorkerRequest>) => void): void;
  close(): void;
  /** MediaPipe 載入 WASM 載入程式的掛鉤（見下面） */
  import?: (url: string) => Promise<void>;
}
const scope = self as unknown as WorkerScope;

// MediaPipe 1.3.0 用 importScripts 載入 vision_wasm_internal.js；module worker 沒有 importScripts（丟出 TypeError），
// 這時它改呼叫 self.import(url)，沒有的話用 import(url)。那支程式不是 ES 模組：用 import() 執行時
// 它的 var ModuleFactory 只在模組裡，MediaPipe 找不到（「ModuleFactory not set」）。
// 所以這裡提供 self.import：下載程式碼，在函式裡執行後把 ModuleFactory 放到全域（每次建立模型都會用掉一次）。
const loaderSource = new Map<string, Promise<string>>();
scope.import = async (url: string) => {
  let src = loaderSource.get(url);
  if (!src) {
    src = fetch(url).then((r) => {
      if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
      return r.text();
    });
    loaderSource.set(url, src);
  }
  new Function(`${await src}\n;self.ModuleFactory = ModuleFactory;`)();
};

let pose: PoseModel | null = null;
let hand: HandModel | null = null;

scope.addEventListener('message', async (e) => {
  const msg = e.data;
  if (msg.type === 'init') {
    try {
      if (msg.kind === 'pose') pose = await createPoseCore(msg.paths);
      else hand = await createHandCore(msg.paths, msg.tiles ?? 0);
      scope.postMessage({ type: 'ready', delegate: (pose ?? hand)!.delegate });
    } catch (err) {
      scope.postMessage({ type: 'error', message: (err as Error)?.message ?? String(err) });
    }
    return;
  }
  if (msg.type === 'close') {
    pose?.close();
    hand?.close();
    pose = hand = null;
    scope.close();
    return;
  }
  const rgba = new Uint8Array(msg.buffer);
  try {
    if (pose) {
      const d = pose.detect(rgba, msg.W, msg.H, msg.t);
      // 偵測器的遮罩會在下一格重用：複製一份再轉移
      const mask = d.mask ? d.mask.slice().buffer : null;
      scope.postMessage(
        { type: 'pose', landmarks: d.landmarks, mask, t: msg.t, W: msg.W, H: msg.H, delegate: pose.delegate },
        mask ? [mask] : [],
      );
    } else if (hand) {
      const hands = hand.detect(rgba, msg.W, msg.H, msg.t, msg.tiles);
      scope.postMessage({ type: 'hands', hands, t: msg.t, W: msg.W, H: msg.H, delegate: hand.delegate });
    }
  } catch (err) {
    scope.postMessage({ type: 'error', message: (err as Error)?.message ?? String(err) });
  }
});
