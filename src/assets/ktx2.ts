/**
 * KTX2（Basis Universal）壓縮貼圖：另外一個入口，用的遊戲才 import。
 * three.js 的 Basis 轉碼器（basis_transcoder.js／.wasm，約 600 KB）只要程式裡引用到就會被打包，
 * 放在這裡：沒有 import 的遊戲打包結果裡就沒有轉碼器。
 *
 *   import ktx2 from '@engine/assets/ktx2';
 *   engine.use(new AssetPlugin({ ktx2 }));
 *   const texture = await assets.load('textures/wood.ktx2');
 *
 * import 了也不會馬上下載：第一次載入 .ktx2（或有 KTX2 貼圖的 glTF）時才下載轉碼器。
 */
import type { Ktx2Provider, RendererProvider } from './loaders';

type KTX2Loader = import('three/examples/jsm/loaders/KTX2Loader.js').KTX2Loader;

/** KTX2 壓縮貼圖的載入器：建立一次重複使用（轉碼的 Worker、WASM 共用） */
export class Ktx2Support implements Ktx2Provider {
  private loader: Promise<KTX2Loader | null> | null = null;
  private provider: RendererProvider = async () => null;

  /**
   * 設定取得繪製器的方式（AssetPlugin 安裝時）
   * @param provider 傳回初始化完成的繪製器（沒有時 null）
   */
  setRenderer(provider: RendererProvider): void {
    this.provider = provider;
    this.loader = null;
  }

  /** KTX2Loader（已經偵測過 GPU 支援的格式）；沒有繪製器時 null */
  get(): Promise<KTX2Loader | null> {
    this.loader ??= (async () => {
      const renderer = await this.provider();
      if (!renderer) return null;
      const { KTX2Loader } = await import('three/examples/jsm/loaders/KTX2Loader.js');
      return new KTX2Loader().detectSupport(renderer as never);
    })().catch((err: unknown) => {
      this.loader = null;
      throw err;
    });
    return this.loader;
  }

  /** 釋放轉碼的 Worker */
  dispose(): void {
    const l = this.loader;
    this.loader = null;
    void l?.then((k) => k?.dispose()).catch(() => {});
  }
}

/** 給 AssetPlugin 的 ktx2 設定：new AssetPlugin({ ktx2 }) */
const ktx2 = (): Ktx2Provider => new Ktx2Support();
export default ktx2;
