/**
 * LUT → 3D 貼圖。和 lut.ts 分開：後製外掛靜態引用這個小檔案，讀取、解析 LUT 的程式（lut.ts）
 * 用到 LUT 時才動態載入，沒用 LUT 的遊戲打包時不包含它們。
 */
import * as THREE from 'three';
import type { LutData } from './lut';

const to8 = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255);

/**
 * LUT → 3D 貼圖（RGBA 8 位元、線性內插、邊緣夾住）
 * @param lut LUT
 */
export function lutTexture(lut: LutData): THREE.Data3DTexture {
  const n = lut.size;
  const rgba = new Uint8Array(n * n * n * 4);
  for (let i = 0, j = 0; i < lut.data.length; i += 3, j += 4) {
    rgba[j] = to8(lut.data[i]);
    rgba[j + 1] = to8(lut.data[i + 1]);
    rgba[j + 2] = to8(lut.data[i + 2]);
    rgba[j + 3] = 255;
  }
  const tex = new THREE.Data3DTexture(rgba, n, n, n);
  tex.format = THREE.RGBAFormat;
  tex.type = THREE.UnsignedByteType;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}
