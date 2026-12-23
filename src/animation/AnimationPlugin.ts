import type { Engine, Plugin } from '../core/Engine';
import type { EcsPlugin, Entity, World } from '../ecs';
import { SceneObject } from '../render/components';
import type { RenderPlugin } from '../render/RenderPlugin';
import * as THREE from 'three';
import { AudioKey } from '../audio/keys';
import { AnimatorController } from './Animator';
import { AnimDebugBridge } from './animDebug';
import { AnimationEventsLoader } from './EventsLoader';
import { updateStateMachines } from './StateMachine';
import { StateMachineLoader } from './StateMachineLoader';
import { TweenManager } from './Tween';
import { type AnimationControl, AnimationControlKey, TweensKey } from './keys';
import { createAnimationControl } from './control';
import { registerSceneCodecs } from '../scene/SceneFile';
import { animationCodecs } from './sceneCodecs';
export { AnimationControlKey, TweensKey } from './keys';

/** 補間在 update 階段的優先度（使用者系統預設 0，先執行） */
export const TWEEN_PRIORITY = 100;
/** 狀態機在 lateUpdate 的優先度 */
export const STATE_MACHINE_PRIORITY = 400;
/** 動畫播放在 lateUpdate 的優先度（變換系統是 1000） */
export const ANIMATOR_PRIORITY = 500;

/**
 * 動畫外掛：補間、時間軸、動畫片段播放、動畫狀態機（AnimationStateMachine 的 src 自動載入狀態機檔案）、
 * 動畫事件（Animator 的 events 自動載入事件檔案；事件的音效在有 AudioPlugin 時播放）。
 * 需先安裝 EcsPlugin 與 RenderPlugin（動畫要作用在 three.js 物件上）。
 */
export class AnimationPlugin implements Plugin {
  readonly name = 'animation';
  readonly dependencies = ['ecs', 'render'] as const;
  /** 取消登記場景檔存讀規則 */
  private offCodecs: () => void = () => {};
  private _tweens: TweenManager | null = null;
  private _animators: AnimatorController | null = null;
  private control: AnimationControl | null = null;
  private loader: StateMachineLoader | null = null;
  private eventsLoader: AnimationEventsLoader | null = null;
  /** 開發時：讓動畫編輯器看得到這個遊戲裡的狀態機（animDebug.ts） */
  private debug: AnimDebugBridge | null = null;
  private ecs: EcsPlugin | null = null;
  private world: World | null = null;

  /** 補間動畫（也可以用 world.requireResource(TweensKey) 取得） */
  get tweens(): TweenManager {
    if (!this._tweens) throw new Error('AnimationPlugin 尚未安裝');
    return this._tweens;
  }

  /** 模型動畫的控制器 */
  get animators(): AnimatorController {
    if (!this._animators) throw new Error('AnimationPlugin 尚未安裝');
    return this._animators;
  }

  /**
   * @param engine 引擎
   */
  install(engine: Engine): void {
    const ecs = engine.getPlugin<EcsPlugin>('ecs')!;
    const render = engine.getPlugin<RenderPlugin>('render')!;
    const world = ecs.world;
    this.ecs = ecs;
    this.world = world;

    const tweens = (this._tweens = new TweenManager(world));
    world.setResource(TweensKey, tweens);
    // 行為樹節點、腳本不用引用動畫模組就能控制動畫
    const control = (this.control = createAnimationControl(world));
    world.setResource(AnimationControlKey, control);
    this.offCodecs = registerSceneCodecs(ecs.world, animationCodecs);

    // 只在開發伺服器（有熱更新）時；打包後的遊戲不會連線
    if (import.meta.hot && typeof BroadcastChannel !== 'undefined') this.debug = new AnimDebugBridge(world);

    // 動畫根物件：優先用 SceneObject（模型），否則用網格
    const getRoot = (e: Entity) => world.get(e, SceneObject)?.object ?? render.getObject(e, 'mesh');
    // 動畫事件的音效：有 AudioPlugin 時在角色的位置播放（3D 音效）
    const at = new THREE.Vector3();
    const animators = (this._animators = new AnimatorController(world, getRoot, (_e, root, ev) => {
      const audio = world.getResource(AudioKey);
      if (!audio || !ev.sound) return;
      root.getWorldPosition(at);
      audio.play(ev.sound, { volume: ev.volume ?? 1, spatial: {}, position: { x: at.x, y: at.y, z: at.z } });
    }));

    ecs.addSystem({
      name: 'tweens',
      priority: TWEEN_PRIORITY,
      run: (_w, time) => tweens.update(time.delta, time.unscaledDelta),
    });
    const loader = (this.loader = new StateMachineLoader(world));
    ecs.addSystem({
      name: 'animation-state-machine-load',
      phase: 'lateUpdate',
      priority: STATE_MACHINE_PRIORITY - 1,
      run: () => loader.update(),
    });
    ecs.addSystem({
      name: 'animation-state-machine',
      phase: 'lateUpdate',
      priority: STATE_MACHINE_PRIORITY,
      run: (w, time) => updateStateMachines(w, time.delta),
    });
    const eventsLoader = (this.eventsLoader = new AnimationEventsLoader(world));
    ecs.addSystem({
      name: 'animation-events-load',
      phase: 'lateUpdate',
      priority: ANIMATOR_PRIORITY - 1,
      run: () => eventsLoader.update(),
    });
    ecs.addSystem({
      name: 'animator',
      phase: 'lateUpdate',
      priority: ANIMATOR_PRIORITY,
      run: (_w, time) => {
        animators.update(time.delta);
        this.debug?.update(time.delta);
      },
    });
  }

  uninstall(): void {
    this.offCodecs();
    this.offCodecs = () => {};
    this.ecs
      ?.removeSystem('animator')
      .removeSystem('animation-events-load')
      .removeSystem('animation-state-machine')
      .removeSystem('animation-state-machine-load')
      .removeSystem('tweens');
    this.debug?.dispose();
    this.debug = null;
    this.loader?.dispose();
    this.loader = null;
    this.eventsLoader?.dispose();
    this.eventsLoader = null;
    this._tweens?.stopAll();
    this._animators?.dispose();
    if (this.world?.getResource(TweensKey) === this._tweens) this.world?.removeResource(TweensKey);
    if (this.control && this.world?.getResource(AnimationControlKey) === this.control)
      this.world?.removeResource(AnimationControlKey);
    this.control = null;
    this._tweens = this._animators = null;
    this.ecs = this.world = null;
  }
}
