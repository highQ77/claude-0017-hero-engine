/**
 * 後製的場景設定（PostProcessingPlugin 安裝時登記）：
 *   "postfx": { "toneMapping": "aces", "exposure": 1.2, "bloom": { "enabled": true, "strength": 0.8 }, "vignette": { "enabled": true } }
 * 欄位和 PostFxSettings 一樣（只寫要改的），dof.focusOn 不能寫在檔案裡；卸載場景時恢復原本的設定。
 * 自訂效果寫在 effects（整個清單替換）：
 *   "effects": ["pixelate", { "graph": "shaders/crt.shader.json", "uniforms": { "uMouse": [0.5, 0.5] } }]
 * 引用預設檔（public/postfx/*.postfx.json）：
 *   "postfx": { "src": "postfx/night.postfx.json", "exposure": 0.7 }
 * 先套預設檔，再套同一個設定裡直接寫的欄位（場景可以局部覆寫）。
 * 檢查規則在 postfxFile.ts（checkPostFxSettings），預設檔、編輯器共用。
 *
 * 日夜循環（dayCycle.ts）：
 *   <dayCycle keys="6 postfx/dawn.postfx.json, 13 postfx/noon.postfx.json, 22 postfx/night.postfx.json" hour="8" secondsPerHour="30"/>
 */
import type { SceneSettingHandler } from '../scene/SceneFile';
import { checkPostFxSettings } from './postfxFile';
import { type DayCycleOptions, parseDayCycleKeys } from './dayCycle';
import type { DeepPartial, PostFxSettings } from './settings';

/** 場景設定引用預設檔時，由後製外掛處理（載入、套用、存檔後重新套用） */
export interface PostFxSceneHost {
  /**
   * 套用預設檔與覆寫的欄位；回傳恢復原本設定的函式
   * @param src 預設檔的路徑
   * @param overrides 同一個設定裡直接寫的欄位
   */
  applySceneSrc(src: string, overrides: DeepPartial<PostFxSettings>): () => void;
  /**
   * 開始日夜循環
   * @param options 設定
   */
  startDayCycle?(options: DayCycleOptions): Promise<void>;
  /** 停止日夜循環 */
  stopDayCycle?(): void;
}

/**
 * 場景設定 dayCycle → startDayCycle 的設定；格式錯誤時拋出錯誤
 * @param value 場景設定的值（{ keys: "6 postfx/a.postfx.json, …", hour, secondsPerHour, paused }）
 */
export function dayCycleSetting(value: unknown): DayCycleOptions {
  if (!isObject(value) || typeof value.keys !== 'string')
    throw new Error('dayCycle 要有 keys，例如 keys="6 postfx/dawn.postfx.json, 12 postfx/noon.postfx.json"');
  for (const k of Object.keys(value))
    if (!['keys', 'hour', 'secondsPerHour', 'paused'].includes(k)) throw new Error(`dayCycle 不認識的欄位「${k}」`);
  const out: DayCycleOptions = { keys: parseDayCycleKeys(value.keys) };
  if (value.hour !== undefined) {
    if (typeof value.hour !== 'number' || value.hour < 0 || value.hour > 24) throw new Error('hour 要是 0～24 的數字');
    out.hour = value.hour;
  }
  if (value.secondsPerHour !== undefined) {
    if (typeof value.secondsPerHour !== 'number' || !(value.secondsPerHour > 0))
      throw new Error('secondsPerHour 要是大於 0 的數字');
    out.secondsPerHour = value.secondsPerHour;
  }
  if (value.paused !== undefined) {
    if (typeof value.paused !== 'boolean') throw new Error('paused 要是 true 或 false');
    out.paused = value.paused;
  }
  return out;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * 建立場景設定 postfx 的處理方式
 * @param settings 取得目前的設定
 * @param _defaults 預設值（舊的參數，保留相容）
 * @param host 處理 src（引用預設檔）的後製外掛；沒有時不能寫 src
 */
export function postfxSettings(
  settings: () => PostFxSettings,
  _defaults?: () => PostFxSettings,
  host?: PostFxSceneHost,
): SceneSettingHandler[] {
  return [
    {
      key: 'postfx',
      apply(value) {
        const errors = checkPostFxSettings(value, { allowSrc: true });
        if (errors.length) throw new Error(errors.join('；'));
        const { src, ...rest } = value as Record<string, unknown>;
        if (typeof src === 'string') {
          if (!host) throw new Error('src（引用預設檔）需要安裝後製外掛');
          return host.applySceneSrc(src, rest as DeepPartial<PostFxSettings>);
        }
        const target = settings() as unknown as Record<string, unknown>;
        // 記下要改的欄位原本的值（巢狀的只記改到的那幾個）
        const before: [Record<string, unknown>, string, unknown][] = [];
        for (const [k, v] of Object.entries(rest)) {
          if (isObject(v)) {
            const obj = target[k] as Record<string, unknown>;
            for (const [kk, vv] of Object.entries(v)) {
              before.push([obj, kk, obj[kk]]);
              obj[kk] = Array.isArray(vv) ? [...vv] : vv;
            }
          } else {
            before.push([target, k, target[k]]);
            target[k] = v;
          }
        }
        return () => {
          for (const [obj, k, v] of before.reverse()) obj[k] = v;
        };
      },
    },
    {
      key: 'dayCycle',
      apply(value) {
        const options = dayCycleSetting(value);
        if (!host?.startDayCycle || !host.stopDayCycle) throw new Error('dayCycle 需要安裝後製外掛');
        host.startDayCycle(options).catch((error: Error) => console.warn(`場景設定 dayCycle：${error.message}`));
        return () => host.stopDayCycle?.();
      },
    },
  ];
}
