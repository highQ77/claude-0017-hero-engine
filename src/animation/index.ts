import { playAnimation } from './Animator';
import { getAnimationInput, setAnimationInput, triggerAnimation, updateStateMachines } from './StateMachine';
import { resolveEasing } from './Easing';
import { createClip } from './clips';
export type { ClipTrack } from './clips';
// 模型動畫片段的型別（Animator.clips、Model.animations），遊戲程式不用 import three
export type { AnimationClip } from 'three';
export { Easing } from './Easing';
export type { EasingFn, EasingName } from './Easing';
export { Timeline, Tween, TweenManager } from './Tween';
export type { TweenOptions, StepOptions, PlayOptions, TweenProps, TweenState } from './Tween';
export { Animator, AnimatorController, AnimationClipEvent, animatorLayer } from './Animator';
export { animatorCodec } from './sceneCodecs';
export { animationStateMachineCodec } from './StateMachineLoader';
export { loadAnimationStateMachine } from './smFile';
export type { AnimSMFile } from './smFile';
export { loadAnimationEvents } from './eventsFile';
export type { AnimEventsFile, AnimationEventDef, AnimationClipEvents } from './eventsFile';
export type {
  AnimatorData,
  AnimatorLayerData,
  AnimationLayerMode,
  AnimationRootMotion,
  PlayAnimationOptions,
} from './Animator';
// 設定輸入、觸發器用 play.setInput／play.getInput／play.fireTrigger（play.trigger）
export {
  AnimationStateMachine,
  AnimationStateChanged,
  blendWeights,
  checkAnimationStateMachine,
} from './StateMachine';
export type {
  AnimationStateMachineData,
  AnimationStateMachineDef,
  AnimationStateDef,
  AnimationBlendDef,
  AnimationBlendClipDef,
  AnimationLayerDef,
  AnimationLayerState,
  AnimationTransitionDef,
  AnimationParams,
  AnimationInputDef,
  AnimationInputType,
  AnimationConditionDef,
  AnimationConditionOp,
} from './StateMachine';
export {
  AnimationPlugin,
  AnimationControlKey,
  TweensKey,
  TWEEN_PRIORITY,
  STATE_MACHINE_PRIORITY,
  ANIMATOR_PRIORITY,
} from './AnimationPlugin';
export type { AnimationControl, AnimationStatus } from './keys';

// ───────── 小工具函式（依用途分類）─────────

/** 建立物件：模型動畫片段（animation 模組的部分；總入口 hero.create 有全部） */
export const create = {
  /** 用資料建立模型動畫片段：create.clip('wave', { 'arm.rotation': { times: [0, 1], values: [[0, 0, 0], [0, 0, 1]] } }) */
  clip: createClip,
} as const;

/** 播放：動畫、觸發器、音效、粒子爆發（animation 模組的部分；總入口 hero.play 有全部） */
export const play = {
  /** 播放模型動畫（Animator） */
  animation: playAnimation,
  /** 觸發動畫狀態機的觸發器：play.trigger(sm, 'jump') */
  trigger: triggerAnimation,
  /** 觸發動畫狀態機的觸發器（同 trigger；和 OpenBone 的 player.fireTrigger 同名） */
  fireTrigger: triggerAnimation,
  /** 設定動畫狀態機的輸入：play.setInput(sm, 'speed', 3) */
  setInput: setAnimationInput,
  /** 讀取動畫狀態機的輸入：play.getInput(sm, 'speed') */
  getInput: getAnimationInput,
} as const;

/** 數學小工具：朝向、世界座標、向量轉換、緩動曲線（animation 模組的部分；總入口 hero.math 有全部） */
export const math = {
  /** 取得緩動函式：math.easing('quadOut')(0.5) */
  easing: resolveEasing,
} as const;

/** 立刻更新（平常由外掛每幀自動更新；需要馬上拿到結果時用）（animation 模組的部分；總入口 hero.tick 有全部） */
export const tick = {
  /** 立刻更新所有動畫狀態機（平常由動畫外掛每幀自動更新） */
  stateMachines: updateStateMachines,
} as const;
