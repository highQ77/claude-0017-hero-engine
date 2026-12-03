/**
 * animation 模組的資源鍵（不包含其他程式：其他模組只需要鍵時引用這裡，不會連帶包含整個模組）。
 */
import { defineResource } from '../ecs/Resource';
import type { Entity } from '../ecs';
import type { TweenManager } from './Tween';

/** 讓系統取得補間管理：world.requireResource(TweensKey) */
export const TweensKey = defineResource<TweenManager>('Tweens');

/** 動畫目前播放的情形（AnimationControl.status） */
export interface AnimationStatus {
  /** 狀態機目前的狀態（沒有狀態機時 null） */
  state: string | null;
  /** 目前播放的片段（混合時是混合的名稱；沒有時 null） */
  clip: string | null;
  /** 進入目前狀態後播放的時間（秒；循環時一直累加；沒有狀態機時等於 time） */
  stateTime: number;
  /** 片段播放的時間（秒；循環時回到 0） */
  time: number;
  /** 片段長度（秒） */
  duration: number;
  /** 不循環的片段播完了 */
  finished: boolean;
}

/**
 * 不用引用 animation 模組就能控制動畫（行為樹節點、腳本用）：
 * world.getResource(AnimationControlKey)?.setInput(e, 'speed', 3)。AnimationPlugin 安裝時提供。
 * 實體沒有動畫狀態機（或 Animator）時回傳 false／null。
 */
export interface AnimationControl {
  /**
   * 設定狀態機的輸入（bool、number；trigger 輸入是 true 時觸發）
   * @param e 實體
   * @param name 輸入名稱
   * @param value 值
   */
  setInput(e: Entity, name: string, value: boolean | number): boolean;
  /**
   * 觸發狀態機的觸發器
   * @param e 實體
   * @param name 輸入名稱
   */
  fireTrigger(e: Entity, name: string): boolean;
  /**
   * 狀態機輸入的目前值
   * @param e 實體
   * @param name 輸入名稱
   */
  getInput(e: Entity, name: string): boolean | number | undefined;
  /**
   * 目前播放的情形
   * @param e 實體
   * @param layer 圖層名稱（省略或 '' 是基本的狀態）
   */
  status(e: Entity, layer?: string): AnimationStatus | null;
  /**
   * 直接播放片段（不用狀態機時；有狀態機時它會換回自己的狀態）
   * @param e 實體
   * @param clip 片段名稱
   * @param options 循環、淡入秒數、從頭播
   */
  play(e: Entity, clip: string, options?: AnimationControlPlayOptions): boolean;
}

/** AnimationControl.play 的選項 */
interface AnimationControlPlayOptions {
  /** 是否循環（省略時不改） */
  loop?: boolean;
  /** 淡入秒數（省略時用 Animator 的 fade） */
  fade?: number;
  /** 正在播同一個片段時也從頭播 */
  restart?: boolean;
}

/** 動畫控制：world.getResource(AnimationControlKey) */
export const AnimationControlKey = defineResource<AnimationControl>('AnimationControl');
