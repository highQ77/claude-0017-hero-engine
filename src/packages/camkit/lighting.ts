/**
 * 光線（純函式，不用 opencv）：
 * - 鎖住攝影機的自動曝光、白平衡（學背景時鎖住：人坐進來時攝影機不會自己把整個畫面調亮調暗）
 * - 全域亮度補償的倍率（背景區域現在的亮度 → 學到的亮度）
 * - 突然的大變化（開關燈、拉窗簾）：剪影佔畫面一大半而且持續一陣子 → 自動重新學背景
 */
import type { CamKitThresholds } from './types';

/** 攝影機軌道支援的設定（只列用到的；TypeScript 內建的型別還沒有這些） */
export interface ExposureCapabilities {
  exposureMode?: string[];
  whiteBalanceMode?: string[];
}

/** 攝影機軌道目前的設定（只列用到的） */
export interface ExposureSettings {
  exposureMode?: string;
  exposureTime?: number;
  whiteBalanceMode?: string;
  colorTemperature?: number;
}

/**
 * 鎖住（或放開）自動曝光與白平衡的設定；攝影機都不支援時 null。
 * 鎖住時帶上目前的曝光時間與色溫，畫面維持現在的樣子
 * @param caps track.getCapabilities()
 * @param settings track.getSettings()
 * @param lock true 鎖住（manual）、false 放開（continuous）
 */
export function exposureConstraints(
  caps: ExposureCapabilities,
  settings: ExposureSettings,
  lock: boolean,
): Record<string, string | number> | null {
  const mode = lock ? 'manual' : 'continuous';
  const out: Record<string, string | number> = {};
  if (caps.exposureMode?.includes(mode)) {
    out.exposureMode = mode;
    if (lock && settings.exposureTime !== undefined) out.exposureTime = settings.exposureTime;
  }
  if (caps.whiteBalanceMode?.includes(mode)) {
    out.whiteBalanceMode = mode;
    if (lock && settings.colorTemperature !== undefined) out.colorTemperature = settings.colorTemperature;
  }
  return Object.keys(out).length ? out : null;
}

/** 亮度補償的倍率範圍（超出時當成光線大變化，交給自動重新學背景） */
const GAIN_MIN = 0.5;
const GAIN_MAX = 2;
/** 倍率和 1 差不到這麼多時不補償（雜訊） */
const GAIN_DEAD = 0.02;

/**
 * 全域亮度補償的倍率：背景區域現在的平均亮度要乘上多少才回到學到的亮度
 * @param current 背景區域現在的平均亮度（0～255）
 * @param reference 同一個區域學到的平均亮度（0～255）
 * @returns 倍率；差很少（雜訊）時是 1
 */
export function brightnessGain(current: number, reference: number): number {
  if (!(current > 1) || !(reference > 1)) return 1;
  const g = Math.min(GAIN_MAX, Math.max(GAIN_MIN, reference / current));
  return Math.abs(g - 1) < GAIN_DEAD ? 1 : g;
}

/**
 * 用格子估計亮度補償的倍率：每一格（大部分是背景的）現在的亮度和學到的比，取中位數。
 * 人、光斑只佔少數格子，不會把倍率帶偏（直接比整個畫面的平均時，深色衣服的人一坐進來就整個畫面被補亮）
 * @param cur 每一格現在的平均亮度
 * @param ref 每一格學到的平均亮度
 * @param bg 每一格有多少比例是背景（0～1）
 * @returns 倍率；可以用的格子太少、差很少時 1
 */
export function gridGain(cur: ArrayLike<number>, ref: ArrayLike<number>, bg: ArrayLike<number>): number {
  const ratios: number[] = [];
  for (let i = 0; i < cur.length; i++) if (bg[i] >= 0.9 && cur[i] > 8 && ref[i] > 8) ratios.push(ref[i] / cur[i]);
  if (ratios.length < Math.max(4, cur.length * 0.15)) return 1;
  ratios.sort((a, b) => a - b);
  const m = ratios.length >> 1;
  const median = ratios.length % 2 ? ratios[m] : (ratios[m - 1] + ratios[m]) / 2;
  return brightnessGain(100, 100 * median);
}

/** 突然的大變化：剪影佔畫面超過 lightArea、持續 lightTime 秒 */
export class LightWatch {
  private since: number | null = null;

  constructor(private readonly th: () => CamKitThresholds) {}

  reset(): void {
    this.since = null;
  }

  /**
   * @param t 現在的時間（秒）
   * @param silArea 剪影佔畫面的比例
   * @returns 該重新學背景了（觸發後重新計時）
   */
  push(t: number, silArea: number): boolean {
    const th = this.th();
    if (silArea <= th.lightArea || th.lightTime <= 0) {
      this.since = null;
      return false;
    }
    if (this.since === null) this.since = t;
    if (t - this.since < th.lightTime) return false;
    this.since = null;
    return true;
  }
}
