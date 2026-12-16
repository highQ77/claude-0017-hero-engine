/**
 * 電影感（按 V 開關，預設關閉）：兩組後製預設檔，切換時慢慢漸變（postfx.apply）
 * - public/postfx/cinematic.postfx.json：ACES、偏暖、對比高一點，暗角、底片顆粒、邊緣淡淡的色差，
 *   淺景深（對焦在玩家的車上，遠處的山和樹微微模糊）
 * - public/postfx/normal.postfx.json：一般的畫面（ACES、輕微暗角），比賽時看得比較清楚
 * 兩個檔案都可以用後製編輯器（/postfx-editor.html）調整，存檔後遊戲馬上更新。
 */
import type { Entity } from '@engine/ecs';
import { postfx } from './engine';

const CINEMATIC = 'postfx/cinematic.postfx.json';
const NORMAL = 'postfx/normal.postfx.json';

let on = false;
let first = true;

/** 目前是否開著電影感 */
export const cinematicOn = () => on;

/**
 * 開關電影感
 * @param enabled 開或關
 * @param focus 景深對焦的實體（玩家的車）
 */
export function setCinematic(enabled: boolean, focus: Entity | null): void {
  on = enabled;
  // 對焦的實體不能寫在預設檔裡：程式設定（預設檔切換時保留）
  postfx.settings.dof.focusOn = focus;
  // 第一次立刻套用；之後切換時 0.6 秒漸變過去
  void postfx.apply(enabled ? CINEMATIC : NORMAL, { duration: first ? 0 : 0.6 });
  if (first) {
    first = false;
    // 先編譯另一組的著色器，第一次按 V 不會頓一下
    void postfx.prewarmPresets([CINEMATIC]);
  }
}
