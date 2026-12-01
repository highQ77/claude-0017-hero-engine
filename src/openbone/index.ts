/**
 * OpenBone 骨骼動畫（.obonb 二進位、.obon JSON）：骨架、網格變形、IK、動畫、狀態機、腳本、事件音效，
 * 用 three.js 的 WebGPURenderer 繪製（WebGPU；瀏覽器不支援時自動改用 WebGL2）。介面裡用 <UIOpenBone>（2D 介面、3D 介面面板都可以），也可以單獨用 OBonePlayer。
 */
export { decodeOBone, loadOBone, OBoneFormatError } from './format';
export { OBonePlayer } from './player';
export type { OBonePlayerOptions, OBoneFit } from './player';
export { UIOpenBone, registerUIOpenBone } from './UIOpenBone';
export { OpenBonePlugin, OBONE_ABOVE_UI_ORDER, OBONE_BELOW_UI_ORDER } from './OpenBonePlugin';
export type { OBoneLayer, OBoneScreenLayer, OBoneScreenOptions, OBoneScreenItem } from './OpenBonePlugin';
export { hasWebGPU, OBoneRenderer } from './gpu';
export type { OBoneBackend } from './gpu';
export type { OBoneFiredEvent, OBoneInputValue } from './stateMachine';
export type { OBoneDocument } from './types';
