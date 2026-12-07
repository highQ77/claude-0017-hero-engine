/**
 * 體感（CamKit）範例的影像來源：程式碼裡有 source: 'sample'（或 'sampleGestures'）的範例，
 * 可以在標題列切換「範例影片／攝影機」。選攝影機時執行的程式把來源換成 source: 'camera'（編輯器裡的程式碼不變）。
 * 選擇記在瀏覽器裡（localStorage），所有範例共用。
 */

/** 體感範例的影像來源：sample 用程式碼裡的範例影片，camera 換成自己的攝影機 */
export type CamSourceChoice = 'sample' | 'camera';
const CAM_SOURCE_KEY = 'doc.camkit.source';
/** 程式碼裡的範例影片來源 */
const SAMPLE_SOURCE = /\bsource:\s*(['"])(sample|sampleGestures)\1/g;

function loadCamSource(): CamSourceChoice {
  try {
    return localStorage.getItem(CAM_SOURCE_KEY) === 'camera' ? 'camera' : 'sample';
  } catch {
    return 'sample';
  }
}
let camSource: CamSourceChoice = loadCamSource();

/** 目前的選擇 */
export function getCamSource(): CamSourceChoice {
  return camSource;
}

/** 選擇改變時通知（每個範例的切換按鈕） */
export const camSourceListeners = new Set<() => void>();

/** 換體感範例的影像來源：記下來，所有範例的切換一起更新 */
export function setCamSource(choice: CamSourceChoice): void {
  camSource = choice;
  try {
    localStorage.setItem(CAM_SOURCE_KEY, choice);
  } catch {
    // 不能存（隱私模式）：這次瀏覽有效就好
  }
  for (const f of camSourceListeners) f();
}

/** 是不是可以換成攝影機的體感範例：用 CamKit，而且來源是範例影片 */
export function isCamExample(code: string): boolean {
  SAMPLE_SOURCE.lastIndex = 0;
  return code.includes('@engine/packages/camkit') && SAMPLE_SOURCE.test(code);
}

/** 執行用的程式碼：選攝影機時把範例影片的來源換成 source: 'camera' */
export function withCamSource(code: string, choice: CamSourceChoice): string {
  return choice === 'camera' ? code.replace(SAMPLE_SOURCE, "source: 'camera'") : code;
}
