/**
 * MediaPipe 的偵測本體（Worker 和主執行緒共用）：
 *   Pose Landmarker（detector: 'model'）：33 個身體關鍵點＋人像遮罩；
 *   Hand Landmarker（fingers: true）：每隻手 21 個關鍵點。
 * 這裡的偵測器是同步的（呼叫 detect 的執行緒會等推論做完）。平常由 mediapipe.worker.ts 在 Web Worker 裡執行，
 * 不能用 Worker 時 mediapipe.ts 才在主執行緒上直接用。
 */
import { HandLandmarker, PoseLandmarker } from '@mediapipe/tasks-vision';
import type { PosePoint } from './pose';

/** 模型的檔案網址（Worker 裡相對網址的基準不同，要給完整網址） */
export interface ModelPaths {
  /** vision_wasm_internal.js */
  wasmLoader: string;
  /** vision_wasm_internal.wasm */
  wasmBinary: string;
  /** .task 模型 */
  model: string;
}

/** 一格的結果（像素） */
export interface PoseDetection {
  /** 33 個關鍵點；沒有人時 null */
  landmarks: PosePoint[] | null;
  /** 人像遮罩（W×H，0／255）；沒有人時 null */
  mask: Uint8Array | null;
}

/** 一個偵測器（每個 CamKit 一個：VIDEO 模式會跟著前後格追蹤） */
export interface PoseModel {
  /** 實際用的硬體：GPU（WebGL）或 CPU */
  readonly delegate: 'GPU' | 'CPU';
  /**
   * 偵測一格
   * @param rgba 畫面（W×H×4，已經鏡像）
   * @param timeMs 時間（毫秒，要一直變大）
   */
  detect(rgba: Uint8Array, W: number, H: number, timeMs: number): PoseDetection;
  close(): void;
}

const OPTIONS = {
  runningMode: 'VIDEO' as const,
  numPoses: 1,
  outputSegmentationMasks: true,
  minPoseDetectionConfidence: 0.5,
  minPosePresenceConfidence: 0.5,
  minTrackingConfidence: 0.5,
};

/** GPU 找到人、遮罩卻一直是空的（有些顯示卡讀不回遮罩）幾格後改用 CPU */
const EMPTY_MASK_FRAMES = 5;

const create = (paths: ModelPaths, delegate: 'GPU' | 'CPU') =>
  PoseLandmarker.createFromOptions(
    { wasmLoaderPath: paths.wasmLoader, wasmBinaryPath: paths.wasmBinary },
    { ...OPTIONS, baseOptions: { modelAssetPath: paths.model, delegate } },
  );

/**
 * 建立偵測器（在呼叫的執行緒上同步偵測）：先用 GPU，不能用（或讀不回遮罩）時改用 CPU
 * @param paths 檔案網址
 */
export async function createPoseCore(paths: ModelPaths): Promise<PoseModel> {
  let delegate: 'GPU' | 'CPU' = 'GPU';
  let landmarker: PoseLandmarker;
  try {
    landmarker = await create(paths, 'GPU');
  } catch {
    delegate = 'CPU';
    landmarker = await create(paths, 'CPU');
  }

  let image: ImageData | null = null;
  let mask: Uint8Array | null = null;
  let last = -1;
  let emptyMasks = 0;
  let switching = false;
  let closed = false;
  /** 改用 CPU：建好之前繼續用 GPU 的結果 */
  const switchToCpu = () => {
    switching = true;
    create(paths, 'CPU').then(
      (cpu) => {
        if (closed) return cpu.close();
        landmarker.close();
        landmarker = cpu;
        delegate = 'CPU';
        last = -1;
      },
      () => {},
    );
  };
  return {
    get delegate() {
      return delegate;
    },
    detect(rgba, W, H, timeMs) {
      if (!image || image.width !== W || image.height !== H) {
        image = new ImageData(W, H);
        mask = new Uint8Array(W * H);
      }
      image.data.set(rgba.subarray(0, W * H * 4));
      // VIDEO 模式的時間要嚴格遞增
      const t = Math.max(last + 1, Math.round(timeMs));
      last = t;
      const out: PoseDetection = { landmarks: null, mask: null };
      landmarker.detectForVideo(image, t, (result) => {
        const lm = result.landmarks[0];
        if (!lm) return;
        out.landmarks = lm.map((p) => ({ x: p.x * W, y: p.y * H, z: p.z * W, v: p.visibility ?? 1 }));
        // 遮罩只在 callback 裡有效：複製出來（0～1 的機率 → 0／255）
        const m = result.segmentationMasks?.[0];
        if (m && mask) {
          const f = m.getAsFloat32Array();
          if (m.width === W && m.height === H) {
            for (let i = 0; i < f.length; i++) mask[i] = f[i] > 0.5 ? 255 : 0;
          } else {
            // 遮罩的大小和畫面不同：最近的點
            for (let y = 0; y < H; y++) {
              const row = Math.min(m.height - 1, Math.floor((y * m.height) / H)) * m.width;
              for (let x = 0; x < W; x++)
                mask[y * W + x] = f[row + Math.min(m.width - 1, Math.floor((x * m.width) / W))] > 0.5 ? 255 : 0;
            }
          }
          out.mask = mask;
        }
      });
      if (delegate === 'GPU' && !switching && out.landmarks) {
        emptyMasks = out.mask?.some((v) => v) ? 0 : emptyMasks + 1;
        if (emptyMasks >= EMPTY_MASK_FRAMES) switchToCpu();
      }
      return out;
    },
    close() {
      closed = true;
      landmarker.close();
    },
  };
}

/** 手部模型找到的一隻手（像素） */
export interface HandDetection {
  /** 21 個關鍵點 */
  landmarks: PosePoint[];
  /** 模型認為是哪一隻手（模型假設畫面是鏡像的：鏡像時就是玩家的左右） */
  label: 'Left' | 'Right';
}

/** 手部偵測器（fingers: true） */
export interface HandModel {
  readonly delegate: 'GPU' | 'CPU';
  /**
   * 偵測一格（最多兩隻手）
   * @param rgba 畫面（W×H×4，已經鏡像）
   * @param timeMs 時間（毫秒，要一直變大）
   */
  detect(rgba: Uint8Array, W: number, H: number, timeMs: number): HandDetection[];
  close(): void;
}

const createHands = (paths: ModelPaths, delegate: 'GPU' | 'CPU') =>
  HandLandmarker.createFromOptions(
    { wasmLoaderPath: paths.wasmLoader, wasmBinaryPath: paths.wasmBinary },
    {
      runningMode: 'VIDEO',
      numHands: 2,
      minHandDetectionConfidence: 0.5,
      minHandPresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
      baseOptions: { modelAssetPath: paths.model, delegate },
    },
  );

/**
 * 建立手部偵測器（在呼叫的執行緒上同步偵測）：先用 GPU，不能用時改用 CPU
 * @param paths 檔案網址
 */
export async function createHandCore(paths: ModelPaths): Promise<HandModel> {
  let delegate: 'GPU' | 'CPU' = 'GPU';
  let landmarker: HandLandmarker;
  try {
    landmarker = await createHands(paths, 'GPU');
  } catch {
    delegate = 'CPU';
    landmarker = await createHands(paths, 'CPU');
  }
  let image: ImageData | null = null;
  let last = -1;
  return {
    get delegate() {
      return delegate;
    },
    detect(rgba, W, H, timeMs) {
      if (!image || image.width !== W || image.height !== H) image = new ImageData(W, H);
      image.data.set(rgba.subarray(0, W * H * 4));
      const t = Math.max(last + 1, Math.round(timeMs));
      last = t;
      const r = landmarker.detectForVideo(image, t);
      return r.landmarks.map((lm, i) => ({
        landmarks: lm.map((p) => ({ x: p.x * W, y: p.y * H, z: p.z * W, v: 1 })),
        label: r.handedness[i]?.[0]?.categoryName === 'Left' ? 'Left' : 'Right',
      }));
    },
    close() {
      landmarker.close();
    },
  };
}
