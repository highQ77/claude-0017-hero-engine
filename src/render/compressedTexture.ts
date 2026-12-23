/**
 * 材質的貼圖網址是 .ktx2 時怎麼載入。引擎的渲染模組不引用 KTX2 的轉碼器（沒用到的遊戲不會打包它）：
 * AssetPlugin 有設定 ktx2 時把載入的方法登記在這裡。
 */
import * as THREE from 'three';

/** 載入 KTX2 壓縮貼圖 */
export type CompressedTextureLoader = (url: string) => Promise<THREE.Texture>;

let current: CompressedTextureLoader | null = null;

/**
 * 登記載入 .ktx2 的方法（AssetPlugin 安裝時）；傳回取消登記的函式
 * @param loader 載入的方法
 */
export function setCompressedTextureLoader(loader: CompressedTextureLoader): () => void {
  current = loader;
  return () => {
    if (current === loader) current = null;
  };
}

/** 網址是不是 KTX2 壓縮貼圖 */
export const isKtx2 = (url: string): boolean => /\.ktx2(\?.*)?$/i.test(url);

/** 馬上傳回空的貼圖，載入完成後填入內容（和 TextureLoader.load 一樣）；色彩空間由呼叫的人設定 */
export function loadCompressedTexture(url: string): THREE.Texture {
  const tex = new THREE.CompressedTexture([], 1, 1);
  tex.name = url;
  if (!current) {
    console.error(
      `[render] ${url}：KTX2 壓縮貼圖要另外 import：import ktx2 from '@engine/assets/ktx2'，new AssetPlugin({ ktx2 })`,
    );
    return tex;
  }
  let disposed = false;
  const onDispose = () => {
    disposed = true;
  };
  tex.addEventListener('dispose', onDispose);
  current(url).then(
    (loaded) => {
      tex.removeEventListener('dispose', onDispose);
      if (disposed) return;
      const from = loaded as THREE.CompressedTexture;
      tex.image = from.image;
      tex.mipmaps = from.mipmaps;
      tex.format = from.format;
      tex.type = from.type;
      // 沒有 mipmap 的檔案不能用需要 mipmap 的取樣方式
      if ((from.mipmaps?.length ?? 0) <= 1 && tex.minFilter === THREE.LinearMipmapLinearFilter)
        tex.minFilter = THREE.LinearFilter;
      tex.needsUpdate = true;
    },
    (error: Error) => console.error(`[render] 載入 ${url} 失敗：${error.message}`),
  );
  return tex;
}
