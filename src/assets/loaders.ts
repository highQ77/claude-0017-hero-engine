import * as THREE from 'three';
import type { AssetLoader, AssetManager } from './AssetManager';
import { disposeObject3D } from './dispose';
import type { Font, GLTF } from './types';

/** 內建載入器的設定（例如 glTF 的 Draco 解碼器位置） */
export interface DefaultLoaderOptions {
  /**
   * Draco 解碼器所在路徑（例如 'https://www.gstatic.com/draco/versioned/decoders/1.5.7/'）。
   * 沒給就不支援 Draco 壓縮的模型。
   */
  dracoDecoderPath?: string;
}

/**
 * 取得初始化完成的繪製器（KTX2 壓縮貼圖要知道 GPU 支援哪些壓縮格式）；沒有繪製器時 null。
 * AssetPlugin 安裝時從 RenderPlugin 取得
 */
export type RendererProvider = () => Promise<unknown | null>;

type KTX2Loader = import('three/examples/jsm/loaders/KTX2Loader.js').KTX2Loader;

/**
 * KTX2 壓縮貼圖的支援（@engine/assets/ktx2 的 Ktx2Support；用的遊戲才 import，
 * 沒用到的遊戲打包結果裡沒有 Basis 轉碼器）
 */
export interface Ktx2Provider {
  /**
   * 設定取得繪製器的方式（AssetPlugin 安裝時）
   * @param provider 傳回初始化完成的繪製器（沒有時 null）
   */
  setRenderer(provider: RendererProvider): void;
  /** KTX2Loader（已經偵測過 GPU 支援的格式）；沒有繪製器時 null */
  get(): Promise<KTX2Loader | null>;
  /** 釋放轉碼的 Worker */
  dispose(): void;
}

async function fetchOk(url: string): Promise<Response> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

/**
 * 內建載入器。three.js 的進階載入器用動態匯入，用到時才下載
 * @param manager 資源管理器
 * @param options Draco 解碼器路徑
 * @param ktx2 KTX2 壓縮貼圖（AssetPlugin 的 ktx2 設定；沒給時不支援 .ktx2）
 */
export function registerDefaultLoaders(
  manager: AssetManager,
  options: DefaultLoaderOptions = {},
  ktx2: Ktx2Provider | null = null,
): void {
  manager.registerLoader('texture', {
    extensions: ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp'],
    async load(url) {
      const texture = await new THREE.TextureLoader().loadAsync(url);
      // 預設當作顏色貼圖；法線、粗糙度等資料貼圖請改回 NoColorSpace
      texture.colorSpace = THREE.SRGBColorSpace;
      return texture;
    },
    dispose: (t) => t.dispose(),
  });

  // KTX2（Basis Universal）壓縮貼圖：在 GPU 上維持壓縮，比 PNG／JPG 省很多顯示記憶體、上傳也快（手機最明顯）
  manager.registerLoader('ktx2', {
    extensions: ['.ktx2'],
    async load(url): Promise<THREE.Texture> {
      if (!ktx2)
        throw new Error(
          "KTX2 壓縮貼圖要另外 import：import ktx2 from '@engine/assets/ktx2'，AssetPlugin 加上 ktx2（new AssetPlugin({ ktx2 })）",
        );
      const loader = await ktx2.get();
      if (!loader) throw new Error('KTX2 壓縮貼圖要有繪製器（RenderPlugin）才能載入：要知道 GPU 支援哪些壓縮格式');
      return loader.loadAsync(url);
    },
    dispose: (t: THREE.Texture) => t.dispose(),
  });

  manager.registerLoader('hdr', {
    extensions: ['.hdr'],
    async load(url) {
      // three.js r180 起 RGBELoader 改名為 HDRLoader
      const { HDRLoader } = await import('three/examples/jsm/loaders/HDRLoader.js');
      const texture = await new HDRLoader().loadAsync(url);
      texture.mapping = THREE.EquirectangularReflectionMapping;
      return texture;
    },
    dispose: (t) => t.dispose(),
  });

  manager.registerLoader('gltf', createGltfLoader(options, ktx2));

  manager.registerLoader('font', {
    extensions: ['.typeface.json'],
    async load(url): Promise<Font> {
      const { FontLoader } = await import('three/examples/jsm/loaders/FontLoader.js');
      return new FontLoader().loadAsync(url);
    },
  });

  // TrueType / OpenType 字型：轉成 three.js 的 Font（可以用來產生立體文字，包含中文字型）
  manager.registerLoader('ttf', {
    extensions: ['.ttf', '.otf'],
    async load(url): Promise<Font> {
      const [{ TTFLoader }, { Font: FontClass }] = await Promise.all([
        import('three/examples/jsm/loaders/TTFLoader.js'),
        import('three/examples/jsm/loaders/FontLoader.js'),
      ]);
      const buffer = await (await fetchOk(url)).arrayBuffer();
      return new FontClass(new TTFLoader().parse(buffer) as never);
    },
  });

  manager.registerLoader('json', {
    extensions: ['.json'],
    load: async (url) => (await fetchOk(url)).json(),
  });

  manager.registerLoader('text', {
    extensions: ['.txt', '.glsl', '.vert', '.frag', '.wgsl', '.csv'],
    load: async (url) => (await fetchOk(url)).text(),
  });

  manager.registerLoader('audio', {
    extensions: ['.mp3', '.ogg', '.wav', '.m4a', '.aac', '.flac'],
    load: (url) => new THREE.AudioLoader().loadAsync(url),
  });
}

function createGltfLoader(options: DefaultLoaderOptions, ktx2: Ktx2Provider | null): AssetLoader<GLTF> {
  // 載入器建立一次重複使用（Draco 解碼器的工作執行緒可以共用）
  let loaderPromise: Promise<import('three/examples/jsm/loaders/GLTFLoader.js').GLTFLoader> | null = null;

  const getLoader = () =>
    (loaderPromise ??= (async () => {
      const [{ GLTFLoader }, { MeshoptDecoder }] = await Promise.all([
        import('three/examples/jsm/loaders/GLTFLoader.js'),
        import('three/examples/jsm/libs/meshopt_decoder.module.js'),
      ]);
      const loader = new GLTFLoader();
      loader.setMeshoptDecoder(MeshoptDecoder);
      if (options.dracoDecoderPath) {
        const { DRACOLoader } = await import('three/examples/jsm/loaders/DRACOLoader.js');
        loader.setDRACOLoader(new DRACOLoader().setDecoderPath(options.dracoDecoderPath));
      }
      // 模型裡的 KTX2 貼圖（KHR_texture_basisu）：有繪製器時才支援
      const k = ktx2 ? await ktx2.get().catch(() => null) : null;
      if (k) loader.setKTX2Loader(k);
      return loader;
    })());

  return {
    extensions: ['.gltf', '.glb'],
    async load(url) {
      return (await getLoader()).loadAsync(url);
    },
    dispose: (gltf) => disposeObject3D(gltf.scene),
  };
}
