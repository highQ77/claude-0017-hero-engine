/** 壓縮的設定與規則（不碰畫面；Worker 與頁面共用） */
import type { ImageRole } from './glb';
import { type AssetFile, baseName } from './model';

/** keep：不換格式（圖片只縮小、模型的貼圖不動） */
export type TextureFormat = 'keep' | 'webp' | 'etc1s' | 'uastc';
export interface CompressSettings {
  format: TextureFormat;
  /** 長邊最多幾個像素；0 是不縮小 */
  maxSize: number;
  /** 1～100（WebP 與 KTX2 小檔案） */
  quality: number;
  /** 單張圖片的用途；auto 依檔名猜（模型裡的貼圖看材質） */
  role: 'auto' | ImageRole;
}
export const DEFAULTS: CompressSettings = { format: 'webp', maxSize: 0, quality: 85, role: 'auto' };

export interface CompressJob {
  id: number;
  name: string;
  bytes: Uint8Array;
  settings: CompressSettings;
}
export interface CompressStats {
  /** 貼圖佔的顯示記憶體 */
  gpuBefore: number;
  gpuAfter: number;
}
export type CompressReply = { id: number; bytes: Uint8Array; stats: CompressStats } | { id: number; error: string };

export const isKtx2Format = (f: TextureFormat) => f === 'etc1s' || f === 'uastc';

/** 可以壓縮的檔案：.glb 與一般圖片（高度圖這類一個像素都不能變的不行） */
export const canCompress = (f: AssetFile): boolean =>
  (f.kind === 'model' && /\.glb$/i.test(f.path)) || (f.kind === 'texture' && /\.(png|jpe?g|webp)$/i.test(f.path));

/** 壓縮後的檔名 */
export function targetPath(path: string, format: TextureFormat): string {
  if (/\.glb$/i.test(path) || format === 'keep' || (format === 'webp' && /\.webp$/i.test(path))) return path;
  return path.replace(/\.[^./]+$/, format === 'webp' ? '.webp' : '.ktx2');
}

/** 從檔名猜圖片的用途 */
export function guessRole(path: string): ImageRole {
  const name = baseName(path).replace(/\.[^.]*$/, '');
  if (/(^|[-_. ])(normal|normals|nrm|nor|n)($|[-_. ])|normal(map|gl|dx)?$/i.test(name)) return 'normal';
  if (
    /(^|[-_. ])(ao|orm|arm|rough|roughness|metal|metalness|metallic|height|disp|displacement|mask|bump)($|[-_. ])/i.test(
      name,
    )
  )
    return 'data';
  return 'color';
}

/**
 * 壓縮後的尺寸：長邊不超過 maxSize；KTX2 要是 4 的倍數（GPU 的壓縮格式以 4×4 為一塊）
 */
export function targetSize(width: number, height: number, s: CompressSettings): [number, number] {
  const scale = s.maxSize ? Math.min(1, s.maxSize / Math.max(width, height)) : 1;
  const fit = (n: number) => {
    const v = Math.max(1, Math.round(n * scale));
    return isKtx2Format(s.format) ? Math.max(4, Math.round(v / 4) * 4) : v;
  };
  return [fit(width), fit(height)];
}

/** 含 mipmap：一般格式每像素 4 個位元組，KTX2 解開成 BC7／ASTC／ETC2 後約 1 個 */
export const textureMemory = (width: number, height: number, compressed: boolean) =>
  Math.round((width * height * (compressed ? 1 : 4) * 4) / 3);
