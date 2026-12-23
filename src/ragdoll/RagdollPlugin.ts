import type { Engine, Plugin } from '../core/Engine';
import type { EcsPlugin, World } from '../ecs';
import { type ComponentCodec, registerSceneCodecs } from '../scene/SceneFile';
import { Ragdolls } from './Ragdolls';
import { ragdollCodec } from './components';
import { RagdollsKey } from './keys';

/** 在 lateUpdate 的優先度：動畫（狀態機 400、播放 500）之前，把骨頭放回動畫的姿勢 */
const BEFORE_ANIMATION = 390;
/** 在 lateUpdate 的優先度：物理寫回（900）、Transform 計算（1000）之後，寫骨頭 */
const AFTER_TRANSFORMS = 1010;

/**
 * 布娃娃外掛：Ragdoll 元件讓角色倒下時由物理控制。需先安裝 EcsPlugin、ScenePlugin、RenderPlugin、AssetPlugin、PhysicsPlugin。
 * @example
 * engine.use(new RagdollPlugin());
 * world.add(soldier, Ragdoll);
 * world.require(soldier, Ragdoll).active = true; // 倒下
 */
export class RagdollPlugin implements Plugin {
  readonly name = 'ragdoll';
  readonly dependencies = ['ecs', 'scene', 'render', 'assets', 'physics'] as const;
  private _ragdolls: Ragdolls | null = null;
  private ecs: EcsPlugin | null = null;
  private world: World | null = null;
  private offCodecs: () => void = () => {};

  /** 布娃娃的控制（推一下、查各段的實體；也可以用 world.requireResource(RagdollsKey) 取得） */
  get ragdolls(): Ragdolls {
    if (!this._ragdolls) throw new Error('RagdollPlugin 尚未安裝');
    return this._ragdolls;
  }

  /**
   * @param engine 引擎
   */
  install(engine: Engine): void {
    const ecs = engine.getPlugin<EcsPlugin>('ecs')!;
    this.ecs = ecs;
    this.world = ecs.world;
    const ragdolls = (this._ragdolls = new Ragdolls(ecs.world));
    ecs.world.setResource(RagdollsKey, ragdolls);
    this.offCodecs = registerSceneCodecs(ecs.world, [ragdollCodec] as unknown as ComponentCodec<never>[]);
    ecs.addSystem({
      name: 'ragdoll-before-animation',
      phase: 'lateUpdate',
      priority: BEFORE_ANIMATION,
      run: () => ragdolls.beforeAnimation(),
    });
    ecs.addSystem({
      name: 'ragdoll',
      phase: 'lateUpdate',
      priority: AFTER_TRANSFORMS,
      run: (_w, time) => ragdolls.update(time.delta),
    });
  }

  uninstall(): void {
    this.offCodecs();
    this.offCodecs = () => {};
    this.ecs?.removeSystem('ragdoll').removeSystem('ragdoll-before-animation');
    this._ragdolls?.dispose();
    if (this.world?.getResource(RagdollsKey) === this._ragdolls) this.world?.removeResource(RagdollsKey);
    this._ragdolls = null;
    this.ecs = this.world = null;
  }
}
