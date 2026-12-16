/**
 * 陰影品質：整個遊戲共用的上限（設定選單、慢的裝置用），不必一盞一盞改燈。
 *
 * | 品質    | 陰影貼圖最大 | 其他                     |
 * | off     | —            | 所有陰影都關掉           |
 * | low     | 1024         | 點光源不投射陰影（6 面） |
 * | medium  | 2048         |                          |
 * | high    | 4096（預設） |                          |
 * | ultra   | 8192         |                          |
 *
 * 燈自己的 shadowMapSize 比上限小時照燈的。render.shadowQuality = 'low'、場景設定 <lighting quality="low"/>。
 */

/** 陰影品質 */
export type ShadowQuality = 'off' | 'low' | 'medium' | 'high' | 'ultra';
/** 所有的陰影品質（由低到高） */
export const SHADOW_QUALITIES: readonly ShadowQuality[] = ['off', 'low', 'medium', 'high', 'ultra'];
/** 每個品質的陰影貼圖上限 */
export const SHADOW_MAP_LIMIT: Readonly<Record<ShadowQuality, number>> = {
  off: 0,
  low: 1024,
  medium: 2048,
  high: 4096,
  ultra: 8192,
};

const state = { quality: 'high' as ShadowQuality, version: 0 };

/** 目前的陰影品質 */
export function shadowQuality(): ShadowQuality {
  return state.quality;
}

/**
 * 改陰影品質（下一幀生效）
 * @param quality 品質
 */
export function setShadowQuality(quality: ShadowQuality): void {
  if (!SHADOW_QUALITIES.includes(quality))
    throw new Error(`陰影品質要是 ${SHADOW_QUALITIES.join('、')} 其中之一，收到 ${JSON.stringify(quality)}`);
  if (state.quality === quality) return;
  state.quality = quality;
  state.version++;
}

/** 品質改過幾次（燈的設定用它判斷要不要重新套用） */
export function shadowQualityVersion(): number {
  return state.version;
}

/**
 * 這種燈現在可以投射陰影嗎
 * @param kind 燈的種類
 */
export function shadowAllowed(kind: string): boolean {
  if (state.quality === 'off') return false;
  return !(state.quality === 'low' && kind === 'point');
}

/**
 * 套用上限之後的陰影貼圖大小
 * @param size 燈自己的設定
 */
export function limitShadowMapSize(size: number): number {
  return Math.max(256, Math.min(size, SHADOW_MAP_LIMIT[state.quality] || size));
}
