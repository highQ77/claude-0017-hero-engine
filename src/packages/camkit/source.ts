/**
 * 影像來源：攝影機（getUserMedia）、影片、畫布、MediaStream、內建的範例影片。
 * 每次處理把畫面縮到處理解析度、套用鏡像，寫進一格 RGBA 的像素（FrameBuffer）。
 * 只有範例影片用到 opencv（畫出來的）；攝影機、影片、畫布用 2D 畫布讀像素，不需要 opencv。
 */
import type { CV, Mat } from './cv';
import { renderSampleFrame, SAMPLE_HEIGHT, SAMPLE_WIDTH, type SampleClip, sampleClip } from './sample';
import { type ExposureCapabilities, type ExposureSettings, exposureConstraints } from './lighting';
import type { CamKitOptions, CamSource } from './types';

/** 一格畫面的像素（W×H×4，RGBA，已經鏡像） */
export interface FrameBuffer {
  data: Uint8Array;
}

/** 一個影像來源 */
export interface FrameSource {
  /** 顯示用的元素（沒有鏡像）；沒有 DOM 時（測試）是 null */
  readonly element: HTMLVideoElement | HTMLCanvasElement | null;
  /** 是不是範例影片（用影片自己的時間） */
  readonly isSample: boolean;
  /** 範例影片的腳本（其他來源沒有） */
  readonly clip?: SampleClip;
  /** 範例影片這一段的說明（其他來源沒有） */
  readonly label?: string;
  /** 原始畫面的寬高（還沒準備好時 0） */
  size(): { width: number; height: number };
  /**
   * 取一格：縮到 W×H、鏡像，寫進 dst（W×H×4，RGBA）
   * @param t 範例影片的時間（秒）
   * @returns 還沒有畫面時 false
   */
  grab(dst: FrameBuffer, W: number, H: number, mirror: boolean, t: number): boolean;
  /** 停止（關攝影機） */
  stop(): void;
  /**
   * 鎖住／放開攝影機的自動曝光與白平衡（只有攝影機、MediaStream 有）
   * @returns 有鎖住（或放開）時 true；不支援時 false
   */
  setExposureLock?(lock: boolean): Promise<boolean>;
  /**
   * 上次 grab 之後攝影機（影片）有沒有新的一格（requestVideoFrameCallback）。
   * 不支援時沒有這個方法：照時間處理
   */
  hasNewFrame?(): boolean;
  /**
   * 從原始解析度的畫面切出幾塊正方形（handFocus：手部模型只看手附近），各縮放成 S×S，上下疊起來寫進 dst
   * （S × S·regions.length × 4）。超出畫面的部分是黑的；regions[i] 為 null 的格子整格黑。
   * 和 grab 拿的是同一格畫面（grab 之後馬上呼叫）。只有影片、攝影機、畫布有
   * @param regions 範圍（畫面座標 0～1，已鏡像：和 grab 的畫面一樣）
   * @returns 還沒有畫面時 false
   */
  grabTiles?(
    dst: Uint8Array,
    S: number,
    regions: readonly ({ x: number; y: number; width: number; height: number } | null)[],
    mirror: boolean,
  ): boolean;
}

const hasDom = () => typeof document !== 'undefined';

/** 攝影機錯誤 → 中文說明 */
export function cameraErrorMessage(err: unknown): string {
  const name = (err as { name?: string } | null)?.name ?? '';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return '沒有攝影機的權限：請在瀏覽器網址列旁邊允許使用攝影機，再重新整理';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return '找不到攝影機：請確認攝影機已經接上';
    case 'NotReadableError':
    case 'AbortError':
      return '攝影機被別的程式使用中：請關掉其他使用攝影機的程式（視訊會議…）';
    default:
      return `攝影機無法使用：${(err as Error | null)?.message ?? String(err)}`;
  }
}

/** 內建的範例影片 */
class SampleSource implements FrameSource {
  readonly isSample = true;
  readonly element: HTMLCanvasElement | null;
  private readonly frame: Mat;
  private readonly scaled: Mat;
  private readonly flipped: Mat;
  label = '';

  constructor(
    private readonly cv: CV,
    readonly clip: SampleClip,
  ) {
    this.frame = new cv.Mat(SAMPLE_HEIGHT, SAMPLE_WIDTH, cv.CV_8UC4);
    this.scaled = new cv.Mat();
    this.flipped = new cv.Mat();
    if (hasDom()) {
      this.element = document.createElement('canvas');
      this.element.width = SAMPLE_WIDTH;
      this.element.height = SAMPLE_HEIGHT;
    } else this.element = null;
  }

  size() {
    return { width: SAMPLE_WIDTH, height: SAMPLE_HEIGHT };
  }

  grab(dst: FrameBuffer, W: number, H: number, mirror: boolean, t: number): boolean {
    const cv = this.cv;
    this.label = renderSampleFrame(cv, this.frame, t, this.clip);
    if (this.element) cv.imshow(this.element, this.frame);
    let src = this.frame;
    if (W !== SAMPLE_WIDTH || H !== SAMPLE_HEIGHT) {
      cv.resize(this.frame, this.scaled, new cv.Size(W, H), 0, 0, cv.INTER_AREA);
      src = this.scaled;
    }
    if (mirror) {
      cv.flip(src, this.flipped, 1);
      src = this.flipped;
    }
    dst.data.set((src.data as Uint8Array).subarray(0, W * H * 4));
    return true;
  }

  stop(): void {
    this.frame.delete();
    this.scaled.delete();
    this.flipped.delete();
  }
}

/** 影片、畫布、攝影機：畫進 2D 畫布再讀像素 */
class ElementSource implements FrameSource {
  readonly isSample = false;
  private canvas: HTMLCanvasElement | OffscreenCanvas | null = null;
  private g: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;

  /** 上次 grab 之後有新的一格（requestVideoFrameCallback） */
  private fresh = true;
  private stopped = false;
  /** 瀏覽器支援 requestVideoFrameCallback 時才有 hasNewFrame */
  readonly hasNewFrame?: () => boolean;

  constructor(
    readonly element: HTMLVideoElement | HTMLCanvasElement,
    private readonly stream: MediaStream | null,
    private readonly ownsStream: boolean,
  ) {
    // 攝影機、影片有新的一格時記下來：CamKit 一有新的一格就處理（不用等下一個固定的時間點，畫面不會已經舊了半格），
    // 也不會把同一格處理兩次
    const video = element as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
    };
    if (typeof video.requestVideoFrameCallback === 'function') {
      const watch = () => {
        if (this.stopped) return;
        this.fresh = true;
        video.requestVideoFrameCallback!(watch);
      };
      video.requestVideoFrameCallback(watch);
      this.hasNewFrame = () => this.fresh;
    }
  }

  size() {
    const el = this.element;
    if ('videoWidth' in el) return { width: el.videoWidth, height: el.videoHeight };
    return { width: el.width, height: el.height };
  }

  grab(dst: FrameBuffer, W: number, H: number, mirror: boolean): boolean {
    const el = this.element;
    if ('readyState' in el && el.readyState < 2) return false;
    const { width, height } = this.size();
    if (!width || !height) return false;
    if (!this.canvas || this.canvas.width !== W || this.canvas.height !== H) {
      this.canvas = hasDom() ? document.createElement('canvas') : new OffscreenCanvas(W, H);
      this.canvas.width = W;
      this.canvas.height = H;
      this.g = this.canvas.getContext('2d', { willReadFrequently: true }) as
        | CanvasRenderingContext2D
        | OffscreenCanvasRenderingContext2D;
    }
    const g = this.g!;
    g.save();
    if (mirror) {
      g.translate(W, 0);
      g.scale(-1, 1);
    }
    g.drawImage(el, 0, 0, W, H);
    g.restore();
    this.fresh = false;
    const img = g.getImageData(0, 0, W, H);
    dst.data.set(img.data);
    return true;
  }

  private tiles: {
    canvas: HTMLCanvasElement | OffscreenCanvas;
    g: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  } | null = null;

  grabTiles(
    dst: Uint8Array,
    S: number,
    regions: readonly ({ x: number; y: number; width: number; height: number } | null)[],
    mirror: boolean,
  ): boolean {
    const el = this.element;
    if ('readyState' in el && el.readyState < 2) return false;
    const { width, height } = this.size();
    if (!width || !height) return false;
    const n = regions.length;
    if (!this.tiles || this.tiles.canvas.width !== S || this.tiles.canvas.height !== S * n) {
      const canvas = hasDom() ? document.createElement('canvas') : new OffscreenCanvas(S, S * n);
      canvas.width = S;
      canvas.height = S * n;
      const g = canvas.getContext('2d', { willReadFrequently: true }) as
        | CanvasRenderingContext2D
        | OffscreenCanvasRenderingContext2D;
      this.tiles = { canvas, g };
    }
    const { g } = this.tiles;
    g.fillStyle = '#000';
    g.fillRect(0, 0, S, S * n);
    regions.forEach((r, i) => {
      if (!r) return;
      // 鏡像的畫面座標 → 原始畫面：x 反過來，畫的時候再左右翻
      const sx = (mirror ? 1 - (r.x + r.width) : r.x) * width;
      const sw = r.width * width;
      const sy = r.y * height;
      const sh = r.height * height;
      // 只畫在畫面裡的部分（超出的部分留黑；有些瀏覽器不接受超出影像的來源範圍）
      const x0 = Math.max(0, sx);
      const y0 = Math.max(0, sy);
      const x1 = Math.min(width, sx + sw);
      const y1 = Math.min(height, sy + sh);
      if (x1 <= x0 || y1 <= y0) return;
      const kx = S / sw;
      const ky = S / sh;
      const dx = (x0 - sx) * kx;
      const dw = (x1 - x0) * kx;
      g.save();
      g.beginPath();
      g.rect(0, i * S, S, S);
      g.clip();
      if (mirror) {
        g.translate(S, i * S);
        g.scale(-1, 1);
      } else g.translate(0, i * S);
      g.drawImage(el, x0, y0, x1 - x0, y1 - y0, dx, (y0 - sy) * ky, dw, (y1 - y0) * ky);
      g.restore();
    });
    const img = g.getImageData(0, 0, S, S * n);
    dst.set(img.data);
    return true;
  }

  async setExposureLock(lock: boolean): Promise<boolean> {
    const track = this.stream?.getVideoTracks()[0];
    if (track?.readyState !== 'live' || !track.getCapabilities) return false;
    const c = exposureConstraints(
      track.getCapabilities() as ExposureCapabilities,
      track.getSettings() as ExposureSettings,
      lock,
    );
    if (!c) return false;
    try {
      await track.applyConstraints({ advanced: [c as MediaTrackConstraintSet] });
      return true;
    } catch {
      return false; // 有些攝影機列出來了卻不接受，當成不支援
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.ownsStream) for (const t of this.stream?.getTracks() ?? []) t.stop();
    if (this.stream && 'srcObject' in this.element && this.element.srcObject === this.stream) {
      this.element.pause();
      this.element.srcObject = null;
    }
  }
}

/** 用 MediaStream 建立播放中的 <video> */
async function videoOf(stream: MediaStream): Promise<HTMLVideoElement> {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  await video.play();
  return video;
}

/**
 * 開啟影像來源
 * @param cv opencv.js（只有範例影片要用；其他來源可以是 null）
 * @param source 來源
 * @param camera 攝影機設定
 * @throws 攝影機不能用時丟出 Error（訊息是中文說明）
 */
export async function openSource(
  cv: CV | null,
  source: CamSource,
  camera: CamKitOptions['camera'] = {},
): Promise<FrameSource> {
  if (source === 'sample' || source === 'sampleGestures') {
    if (!cv) throw new Error('範例影片要用 opencv.js，但還沒有載入');
    return new SampleSource(cv, sampleClip(source));
  }
  if (source === 'camera') {
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!md?.getUserMedia) throw new Error('這個瀏覽器不能使用攝影機（網頁要用 https 或 localhost 打開）');
    let stream: MediaStream;
    try {
      stream = await md.getUserMedia({
        audio: false,
        video: {
          width: { ideal: camera.width ?? 640 },
          height: { ideal: camera.height ?? 480 },
          // 每秒幾格（攝影機支援時；越多，畫面越新、手的延遲越少）
          ...(camera.frameRate ? { frameRate: { ideal: camera.frameRate } } : {}),
          ...(camera.deviceId ? { deviceId: { exact: camera.deviceId } } : { facingMode: 'user' }),
        },
      });
    } catch (err) {
      throw new Error(cameraErrorMessage(err));
    }
    return new ElementSource(await videoOf(stream), stream, true);
  }
  if (typeof MediaStream !== 'undefined' && source instanceof MediaStream)
    return new ElementSource(await videoOf(source), source, false);
  return new ElementSource(source as HTMLVideoElement | HTMLCanvasElement, null, false);
}

/**
 * 預設是否鏡像：攝影機、MediaStream、範例影片是（像照鏡子：玩家的左手在畫面左邊），其他（影片、畫布）不是。
 * 範例影片也鏡像，看起來和用攝影機看自己一樣（「舉左手」時畫面左邊的手舉起來）
 */
export function defaultMirror(source: CamSource): boolean {
  return (
    source === 'camera' ||
    source === 'sample' ||
    source === 'sampleGestures' ||
    (typeof MediaStream !== 'undefined' && source instanceof MediaStream)
  );
}
