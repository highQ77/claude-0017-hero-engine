/** 動畫元件的場景檔存讀規則：Animator、AnimationStateMachine（AnimationPlugin 安裝時登記） */
import { plainCodec, type ComponentCodec } from '../scene/SceneFile';
import { Animator } from './Animator';
import { animationStateMachineCodec } from './StateMachineLoader';

/**
 * Animator：{ play: '片段名稱', loop, speed, fade, paused, events: '事件檔案', rootMotion, rootBone }
 * （自訂片段 clips、程式給的 clipEvents、混合的權重 blend、圖層 layers 不能存：用 Model 附帶的動畫、events 檔案、狀態機的混合樹與圖層）
 */
export const animatorCodec = plainCodec(Animator, {
  nullable: ['play'],
  skip: [
    'clips',
    'clipEvents',
    'blend',
    'layers',
    'token',
    'current',
    'time',
    'duration',
    'clip',
    'finished',
    'rootDelta',
    'rootYaw',
  ],
});

/** 動畫模組提供的所有存讀規則 */
export const animationCodecs: readonly ComponentCodec<never>[] = [
  animatorCodec,
  animationStateMachineCodec,
] as unknown as ComponentCodec<never>[];
