import { defaultPostFxSettings } from './settings';
export { PostProcessingPlugin, PostFxKey } from './PostProcessingPlugin';
export type { PostFxSettings, PostFxEffect, ToneMappingName, AntialiasMode, PassStage, RGBTriple } from './settings';
export { ColorGradeEffect } from './ColorGradeEffect';
// 預設檔（後製編輯器存的 .postfx.json）：通常用 postfx.apply('postfx/名稱.postfx.json') 就好，這些給工具、自己管理快取時用
export {
  type PostFxPresetFile,
  type PostFxPresetSettings,
  type PostFxPresetBase,
  type PostFxPresetEnvironment,
  checkPostFxFile,
  parsePostFxFile,
  stringifyPostFxFile,
  loadPostFxPreset,
} from './postfxFile';
export { PostFxVolume, type PostFxVolumeData, type PostFxVolumeShape } from './PostFxVolume';
export { type LutData, parseCube, loadLut } from './lut';
export type { DayCycleKey, DayCycleOptions, DayCycleState } from './dayCycle';

// ───────── 小工具函式（依用途分類）─────────

/** 建立物件：幾何、材質、貼圖、設定…（postfx 模組的部分；總入口 hero.create 有全部） */
export const create = {
  /** 預設的後製設定 */
  postFxSettings: defaultPostFxSettings,
} as const;
