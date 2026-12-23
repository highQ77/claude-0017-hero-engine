/** 編輯器共用的 glTF、KTX2 載入器：和引擎一樣支援 meshopt 壓縮與 KTX2 貼圖（用到時才載入） */
import type * as THREE from 'three';
import type { GLTF, GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { Ktx2Support } from '../../assets/ktx2';

let support: Ktx2Support | null = null;

/** 讀 .ktx2；第一次用到時才建立繪製器（要知道 GPU 支援哪些壓縮格式）與下載轉碼器 */
export async function loadKtx2(url: string): Promise<THREE.CompressedTexture> {
  if (!support) {
    support = new Ktx2Support();
    support.setRenderer(async () => {
      const { WebGPURenderer } = await import('three/webgpu');
      const renderer = new WebGPURenderer();
      await renderer.init();
      return renderer;
    });
  }
  return (await support.get())!.loadAsync(url);
}

let loader: Promise<GLTFLoader> | null = null;

/**
 * 讀 .glb、.gltf
 * @param url 網址
 */
export async function loadGltf(url: string): Promise<GLTF> {
  loader ??= (async () => {
    const [{ GLTFLoader }, { MeshoptDecoder }] = await Promise.all([
      import('three/examples/jsm/loaders/GLTFLoader.js'),
      import('three/examples/jsm/libs/meshopt_decoder.module.js'),
    ]);
    const l = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
    // GLTFLoader 只會呼叫 load：模型真的有 KTX2 貼圖時才準備轉碼器
    const lazy = {
      load: (u: string, done: (t: THREE.CompressedTexture) => void, _progress: unknown, fail: (e: unknown) => void) =>
        void loadKtx2(u).then(done, fail),
    };
    return l.setKTX2Loader(lazy as never);
  })();
  return (await loader).loadAsync(url);
}
