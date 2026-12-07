/**
 * 影像來源：攝影機（getUserMedia）、影片、畫布、MediaStream、內建的範例影片。
 * 每次處理把畫面縮到處理解析度、套用鏡像，寫進一張 RGBA 的 Mat。
 */
import type { CV, Mat } from './cv';
import { renderSampleFrame, SAMPLE_HEIGHT, SAMPLE_WIDTH, type SampleClip, sampleClip } from './sample';
import { type ExposureCapabilities, type ExposureSettings, exposureConstraints } from './lighting';
import type { CamKitOptions, CamSource } from './types';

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
   * 取一格：縮到 W×H、鏡像，寫進 dst（CV_8UC4）
   * @param t 範例影片的時間（秒）
   * @returns 還沒有畫面時 false
   */
  grab(dst: Mat, W: number, H: number, mirror: boolean, t: number): boolean;
  /** 停止（關攝影機） */
  stop(): void;
  /**
   * 鎖住／放開攝影機的自動曝光與白平衡（只有攝影機、MediaStream 有）
   * @returns 有鎖住（或放開）時 true；不支援時 false
   */
  setExposureLock?(lock: boolean): Promise<boolean>;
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
  label = '';

  constructor(
    private readonly cv: CV,
    readonly clip: SampleClip,
  ) {
    this.frame = new cv.Mat(SAMPLE_HEIGHT, SAMPLE_WIDTH, cv.CV_8UC4);
    this.scaled = new cv.Mat();
    if (hasDom()) {
      this.element = document.createElement('canvas');
      this.element.width = SAMPLE_WIDTH;
      this.element.height = SAMPLE_HEIGHT;
    } else this.element = null;
  }

  size() {
    return { width: SAMPLE_WIDTH, height: SAMPLE_HEIGHT };
  }

  grab(dst: Mat, W: number, H: number, mirror: boolean, t: number): boolean {
    const cv = this.cv;
    this.label = renderSampleFrame(cv, this.frame, t, this.clip);
    if (this.element) cv.imshow(this.element, this.frame);
    let src = this.frame;
    if (W !== SAMPLE_WIDTH || H !== SAMPLE_HEIGHT) {
      cv.resize(this.frame, this.scaled, new cv.Size(W, H), 0, 0, cv.INTER_AREA);
      src = this.scaled;
    }
    if (mirror) cv.flip(src, dst, 1);
    else src.copyTo(dst);
    return true;
  }

  stop(): void {
    this.frame.delete();
    this.scaled.delete();
  }
}

/** 影片、畫布、攝影機：畫進 2D 畫布再讀像素 */
class ElementSource implements FrameSource {
  readonly isSample = false;
  private canvas: HTMLCanvasElement | OffscreenCanvas | null = null;
  private g: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;

  constructor(
    readonly element: HTMLVideoElement | HTMLCanvasElement,
    private readonly stream: MediaStream | null,
    private readonly ownsStream: boolean,
  ) {}

  size() {
    const el = this.element;
    if ('videoWidth' in el) return { width: el.videoWidth, height: el.videoHeight };
    return { width: el.width, height: el.height };
  }

  grab(dst: Mat, W: number, H: number, mirror: boolean): boolean {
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
    const img = g.getImageData(0, 0, W, H);
    (dst.data as Uint8Array).set(img.data);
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
 * @param cv opencv.js
 * @param source 來源
 * @param camera 攝影機設定
 * @throws 攝影機不能用時丟出 Error（訊息是中文說明）
 */
export async function openSource(
  cv: CV,
  source: CamSource,
  camera: CamKitOptions['camera'] = {},
): Promise<FrameSource> {
  if (source === 'sample' || source === 'sampleGestures') return new SampleSource(cv, sampleClip(source));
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
