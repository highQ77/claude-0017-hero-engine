import type { Engine, Plugin } from '../core/Engine';
import type { EcsPlugin, World } from '../ecs';
import type { RenderPlugin } from '../render/RenderPlugin';
import { type ParticleComputeRenderer, ParticleController } from './ParticleController';
import { ParticleFxController, particleFxCodec } from './ParticleFx';
import { ParticlesKey } from './keys';
import { registerSceneCodecs } from '../scene/SceneFile';
import { particleCodecs } from './sceneCodecs';
export { ParticlesKey } from './keys';

/** 粒子模擬在 update 階段的優先度（補間是 100） */
export const PARTICLE_PRIORITY = 200;

/** 粒子外掛的設定 */
export interface ParticlePluginOptions {
  /**
   * WebGPU 時粒子的移動、變老在 GPU 上算（compute 著色器），預設 true；CPU 只負責發射。
   * WebGL2（不支援 WebGPU 的瀏覽器）一律在 CPU 上算。false 時一律在 CPU 上（偵錯、比較用）
   */
  gpu?: boolean;
}

/**
 * 粒子外掛。需先安裝 EcsPlugin、ScenePlugin 與 RenderPlugin。
 * 粒子物件直接放在繪製外掛的 three.js 場景裡，不經過 ECS 的網格綁定。
 */
export class ParticlePlugin implements Plugin {
  readonly name = 'particles';
  readonly dependencies = ['ecs', 'scene', 'render'] as const;
  private _controller: ParticleController | null = null;
  private fx: ParticleFxController | null = null;
  private ecs: EcsPlugin | null = null;
  private world: World | null = null;
  /** 取消登記場景檔存讀規則 */
  private offCodecs: () => void = () => {};

  /** @param options GPU 模擬（預設開） */
  constructor(private readonly options: ParticlePluginOptions = {}) {}

  /** 粒子的控制器（也可以用 world.requireResource(ParticlesKey) 取得） */
  get controller(): ParticleController {
    if (!this._controller) throw new Error('ParticlePlugin 尚未安裝');
    return this._controller;
  }

  /**
   * @param engine 引擎
   */
  install(engine: Engine): void {
    const ecs = engine.getPlugin<EcsPlugin>('ecs')!;
    const render = engine.getPlugin<RenderPlugin>('render')!;
    this.ecs = ecs;
    this.world = ecs.world;
    // WebGPU 而且初始化完成：粒子在 GPU 上模擬（發射器建立時決定）
    const gpu = (): ParticleComputeRenderer | null =>
      this.options.gpu !== false && render.gpuApi === 'webgpu'
        ? (render.renderer as unknown as ParticleComputeRenderer)
        : null;
    const controller = (this._controller = new ParticleController(ecs.world, render.scene, gpu));
    ecs.world.setResource(ParticlesKey, controller);
    this.offCodecs = registerSceneCodecs(ecs.world, [...particleCodecs, particleFxCodec as never]);
    const fx = (this.fx = new ParticleFxController(ecs.world));
    // 粒子特效元件（ParticleFx）：先產生、移除發射器，再模擬
    ecs.addSystem({ name: 'particle-fx', priority: PARTICLE_PRIORITY - 1, run: (_w, time) => fx.update(time.delta) });
    ecs.addSystem({ name: 'particles', priority: PARTICLE_PRIORITY, run: (_w, time) => controller.update(time.delta) });
    ecs.addSystem({ name: 'particles-sync', phase: 'render', priority: 850, run: () => controller.syncMatrices() });
  }

  uninstall(): void {
    this.offCodecs();
    this.offCodecs = () => {};
    this.ecs?.removeSystem('particles-sync').removeSystem('particles').removeSystem('particle-fx');
    this.fx?.dispose();
    this.fx = null;
    this._controller?.dispose();
    if (this.world?.getResource(ParticlesKey) === this._controller) this.world?.removeResource(ParticlesKey);
    this._controller = null;
    this.ecs = this.world = null;
  }
}
