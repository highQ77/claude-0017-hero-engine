/**
 * MediaPipe 的偵測本體（Worker 和主執行緒共用）：
 *   Pose Landmarker（detector: 'model'）：33 個身體關鍵點＋人像遮罩；
 *   Hand Landmarker（fingers: true）：每隻手 21 個關鍵點。
 * 這裡的偵測器是同步的（呼叫 detect 的執行緒會等推論做完）。平常由 mediapipe.worker.ts 在 Web Worker 裡執行，
 * 不能用 Worker 時 mediapipe.ts 才在主執行緒上直接用。
 */
import { HandLandmarker, type MPMask, PoseLandmarker } from '@mediapipe/tasks-vision';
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

/** 讀 GPU 遮罩用的 framebuffer 與緩衝（每個 WebGL context 一份，重複用） */
const maskReaders = new WeakMap<WebGL2RenderingContext, { fb: WebGLFramebuffer; buf: Uint8Array }>();

/**
 * GPU 的遮罩（WebGL 貼圖）用 RGBA／UNSIGNED_BYTE 讀回來（R 通道是 0～255 的機率）。
 * MediaPipe 1.3.0 的 getAsFloat32Array 一律用 FLOAT 讀貼圖，但有些 GPU（實測 Apple GPU 的 Safari、Chrome）
 * 遮罩貼圖只能用 RGBA／UNSIGNED_BYTE 讀（IMPLEMENTATION_COLOR_READ_TYPE），FLOAT 會 INVALID_OPERATION、
 * 讀回來全是 0，遮罩一直是空的就改用 CPU 了。在 320×240 讀一次約 1 毫秒
 * @returns RGBA 像素（m.width×m.height×4）；這個 GPU 可以用 FLOAT 讀、或讀失敗時 null（改用 MediaPipe 的讀法）
 */
function readMaskTexture(m: MPMask): Uint8Array | null {
  const gl = m.canvas?.getContext('webgl2') as WebGL2RenderingContext | null | undefined;
  if (!gl) return null;
  let r = maskReaders.get(gl);
  if (!r) {
    const fb = gl.createFramebuffer();
    if (!fb) return null;
    r = { fb, buf: new Uint8Array(0) };
    maskReaders.set(gl, r);
  }
  const n = m.width * m.height * 4;
  if (r.buf.length !== n) r.buf = new Uint8Array(n);
  // 借用 MediaPipe 的 context：改過的綁定都要還原
  const prevFb = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const pack = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING) as WebGLBuffer | null;
  gl.bindFramebuffer(gl.FRAMEBUFFER, r.fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, m.getAsWebGLTexture(), 0);
  let ok =
    gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE &&
    gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE) === gl.UNSIGNED_BYTE;
  if (ok) {
    if (pack) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    while (gl.getError() !== gl.NO_ERROR) {
      // 清掉之前的錯誤，才知道這次讀有沒有成功
    }
    gl.readPixels(0, 0, m.width, m.height, gl.RGBA, gl.UNSIGNED_BYTE, r.buf);
    ok = gl.getError() === gl.NO_ERROR;
    if (pack) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
  }
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, prevFb);
  return ok ? r.buf : null;
}

/**
 * 遮罩（機率）→ 0／255，縮放成 W×H（最近的點）
 * @param m MediaPipe 的遮罩（只在 callback 裡有效）
 * @param out 結果（W×H）
 */
function writeMask(m: MPMask, W: number, H: number, out: Uint8Array): void {
  const u8 = !m.hasFloat32Array() && !m.hasUint8Array() && m.hasWebGLTexture() ? readMaskTexture(m) : null;
  const f = u8 ? null : m.getAsFloat32Array();
  const mw = m.width;
  const mh = m.height;
  for (let y = 0; y < H; y++) {
    const row = (mh === H ? y : Math.min(mh - 1, Math.floor((y * mh) / H))) * mw;
    for (let x = 0; x < W; x++) {
      const k = row + (mw === W ? x : Math.min(mw - 1, Math.floor((x * mw) / W)));
      out[y * W + x] = (u8 ? u8[k * 4] > 127 : f![k] > 0.5) ? 255 : 0;
    }
  }
}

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
        // 遮罩只在 callback 裡有效：複製出來（0～1 的機率 → 0／255；大小和畫面不同時取最近的點）
        const m = result.segmentationMasks?.[0];
        if (m && mask) {
          writeMask(m, W, H, mask);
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
  /** 分格偵測時：在第幾格找到的（座標是那一格裡的像素）；整個畫面偵測時沒有 */
  tile?: number;
}

/** 手部偵測器（fingers: true） */
export interface HandModel {
  readonly delegate: 'GPU' | 'CPU';
  /**
   * 偵測一格（最多兩隻手）
   * @param rgba 畫面（W×H×4，已經鏡像）
   * @param timeMs 時間（毫秒，要一直變大）
   * @param tiles 分格偵測（handFocus）：畫面是上下疊起來的正方形小格（每格 W×W，共 tiles.length 格），
   *   tiles[i] 為 true 的格子各自找一隻手（每格有自己的追蹤）。沒有時整個畫面找最多兩隻
   */
  detect(rgba: Uint8Array, W: number, H: number, timeMs: number, tiles?: readonly boolean[]): HandDetection[];
  close(): void;
}

const createHands = (paths: ModelPaths, delegate: 'GPU' | 'CPU', numHands = 2) =>
  HandLandmarker.createFromOptions(
    { wasmLoaderPath: paths.wasmLoader, wasmBinaryPath: paths.wasmBinary },
    {
      runningMode: 'VIDEO',
      numHands,
      minHandDetectionConfidence: 0.5,
      minHandPresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
      baseOptions: { modelAssetPath: paths.model, delegate },
    },
  );

/**
 * 建立手部偵測器（在呼叫的執行緒上同步偵測）：先用 GPU，不能用時改用 CPU
 * @param paths 檔案網址
 * @param tiles 分格偵測最多幾格（handFocus 用 2）：每格各有一個找一隻手的偵測器（各自追蹤）；0 不分格
 */
export async function createHandCore(paths: ModelPaths, tiles = 0): Promise<HandModel> {
  let delegate: 'GPU' | 'CPU' = 'GPU';
  let landmarker: HandLandmarker;
  try {
    landmarker = await createHands(paths, 'GPU');
  } catch {
    delegate = 'CPU';
    landmarker = await createHands(paths, 'CPU');
  }
  const tileMarkers: HandLandmarker[] = [];
  for (let i = 0; i < tiles; i++) tileMarkers.push(await createHands(paths, delegate, 1));

  /** 每個偵測器的時間要一直變大、影像緩衝重用 */
  const last = new Map<HandLandmarker, number>();
  const images = new Map<string, ImageData>();
  const imageOf = (w: number, h: number) => {
    const key = `${w}x${h}`;
    let img = images.get(key);
    if (!img) images.set(key, (img = new ImageData(w, h)));
    return img;
  };
  const run = (marker: HandLandmarker, image: ImageData, timeMs: number, tile?: number): HandDetection[] => {
    const t = Math.max((last.get(marker) ?? -1) + 1, Math.round(timeMs));
    last.set(marker, t);
    const r = marker.detectForVideo(image, t);
    const { width: w, height: h } = image;
    return r.landmarks.map((lm, i) => ({
      landmarks: lm.map((p) => ({ x: p.x * w, y: p.y * h, z: p.z * w, v: 1 })),
      label: r.handedness[i]?.[0]?.categoryName === 'Left' ? ('Left' as const) : ('Right' as const),
      ...(tile !== undefined ? { tile } : {}),
    }));
  };
  return {
    get delegate() {
      return delegate;
    },
    detect(rgba, W, H, timeMs, tileList) {
      if (tileList && tileMarkers.length > 0) {
        // 上下疊起來的正方形小格：每格的像素是連續的一段，直接切出來
        const S = W;
        const out: HandDetection[] = [];
        const n = Math.min(tileList.length, tileMarkers.length, Math.floor(H / S));
        for (let i = 0; i < n; i++) {
          if (!tileList[i]) continue;
          const image = imageOf(S, S);
          image.data.set(rgba.subarray(i * S * S * 4, (i + 1) * S * S * 4));
          out.push(...run(tileMarkers[i], image, timeMs, i));
        }
        return out;
      }
      const image = imageOf(W, H);
      image.data.set(rgba.subarray(0, W * H * 4));
      return run(landmarker, image, timeMs);
    },
    close() {
      landmarker.close();
      for (const m of tileMarkers) m.close();
    },
  };
}
