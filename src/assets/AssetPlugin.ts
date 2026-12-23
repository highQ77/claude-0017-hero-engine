import type { Engine, Plugin } from '../core/Engine';
import type { EcsPlugin, Entity, World } from '../ecs';
import { AssetManager, type AssetManagerOptions } from './AssetManager';
import { type Ktx2Provider, registerDefaultLoaders, type DefaultLoaderOptions } from './loaders';
import { ModelController } from './Model';
import { AssetsKey } from './keys';
import { registerSceneCodecs } from '../scene/SceneFile';
import { assetCodecs } from './sceneCodecs';
import { setCompressedTextureLoader } from '../render/compressedTexture';
export { AssetsKey } from './keys';

/** AssetPlugin 的設定 */
export interface AssetPluginOptions extends AssetManagerOptions, DefaultLoaderOptions {
  /** 不註冊內建載入器（全部自己提供） */
  noDefaultLoaders?: boolean;
  /**
   * KTX2 壓縮貼圖：import ktx2 from '@engine/assets/ktx2' 後傳進來（new AssetPlugin({ ktx2 })）。
   * 沒給時不支援 .ktx2（打包結果裡沒有 Basis 轉碼器）
   */
  ktx2?: () => Ktx2Provider;
}

/** 套用模型載入結果的優先度（update 階段最前面） */
export const MODEL_PRIORITY = -1000;

/**
 * 資源外掛：提供 AssetManager 與 Model 元件的自動載入。需先安裝 EcsPlugin。
 * Model 載入後會加上 SceneObject，要顯示出來還需要 RenderPlugin。
 */
export class AssetPlugin implements Plugin {
  readonly name = 'assets';
  readonly dependencies = ['ecs'] as const;
  /** 資源管理器（也可以用 world.requireResource(AssetsKey) 取得） */
  readonly assets: AssetManager;
  private models: ModelController | null = null;
  private ecs: EcsPlugin | null = null;
  private world: World | null = null;
  /** 取消登記場景檔存讀規則 */
  private offCodecs: () => void = () => {};
  /** KTX2 壓縮貼圖（要用繪製器偵測 GPU 支援的格式；沒有設定 ktx2 時 null） */
  private readonly ktx2: Ktx2Provider | null;
  private offKtx2 = () => {};

  /**
   * @param options 網址前綴（baseUrl）、Draco 解碼器路徑、是否不註冊預設的載入器
   */
  constructor(options: AssetPluginOptions = {}) {
    this.assets = new AssetManager(options);
    this.ktx2 = options.ktx2?.() ?? null;
    if (!options.noDefaultLoaders) registerDefaultLoaders(this.assets, options, this.ktx2);
  }

  /**
   * @param engine 引擎
   */
  install(engine: Engine): void {
    const ecs = engine.getPlugin<EcsPlugin>('ecs')!;
    this.ecs = ecs;
    // KTX2：等繪製器初始化完成（RenderPlugin 可能比這個外掛晚安裝，用到時才找）
    this.ktx2?.setRenderer(async () => {
      const render = engine.getPlugin<Plugin & { ready: Promise<void>; renderer: unknown }>('render');
      if (!render) return null;
      await render.ready;
      return render.renderer;
    });
    // 材質描述、場景檔的貼圖網址也可以是 .ktx2
    const { ktx2 } = this;
    if (ktx2)
      this.offKtx2 = setCompressedTextureLoader(async (url) => {
        const loader = await ktx2.get();
        if (!loader) throw new Error('要有繪製器（RenderPlugin）');
        return loader.loadAsync(url);
      });
    this.world = ecs.world;
    ecs.world.setResource(AssetsKey, this.assets);
    this.offCodecs = registerSceneCodecs(ecs.world, assetCodecs);
    const models = (this.models = new ModelController(ecs.world, this.assets));
    ecs.addSystem({ name: 'model-loader', priority: MODEL_PRIORITY, run: () => models.update() });
  }

  /**
   * 模型裡的材質名稱（Model.materials 的鍵；載入完成前是空陣列）
   * @param e 有 Model 元件的實體
   */
  modelMaterialNames(e: Entity): string[] {
    return this.models?.materialNames(e) ?? [];
  }

  uninstall(): void {
    this.offCodecs();
    this.offCodecs = () => {};
    this.offKtx2();
    this.offKtx2 = () => {};
    this.ecs?.removeSystem('model-loader');
    this.models?.dispose();
    this.models = null;
    if (this.world?.getResource(AssetsKey) === this.assets) this.world.removeResource(AssetsKey);
    this.assets.disposeAll();
    this.ktx2?.dispose();
    this.ecs = this.world = null;
  }
}
