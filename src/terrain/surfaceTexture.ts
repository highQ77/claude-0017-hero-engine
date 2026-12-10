/**
 * 地表貼圖（surfaces.ts 的像素）做成 three.js 的貼圖：第一次用到時先放一張很快算好的低解析度版本，
 * 完整的在地形的 Web Worker 裡算（一張約 0.15 秒，8 層不卡畫面），算好再換上；沒有 Worker 時當場算。
 * 同樣的種類、種子共用同一張貼圖。
 */
import * as THREE from 'three';
import { SURFACE_SIZE, type SurfacePixelsKind, surfacePixels } from './surfaces';
import { surfaceInWorker, terrainWorkerAvailable } from './terrainWorker';

const cache = new Map<string, THREE.DataTexture>();

/**
 * 地表貼圖（RGB 顏色、A 表面的高度；可以無縫重複）
 * @param kind 種類（plain：只用顏色的層的灰階雜訊）
 * @param seed 種子（換一個就是另一張）
 */
export function surfaceTexture(kind: SurfacePixelsKind, seed = 1): THREE.DataTexture {
  const key = `${kind}:${seed}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const size = SURFACE_SIZE;
  let data: Uint8Array;
  if (terrainWorkerAvailable()) {
    // 先放低解析度的（32×32 放大），完整的在 Worker 裡算
    const low = 32;
    const small = surfacePixels(kind, seed, low);
    data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const o = (y * size + x) * 4;
        const so = (Math.floor((y * low) / size) * low + Math.floor((x * low) / size)) * 4;
        data.set(small.subarray(so, so + 4), o);
      }
  } else data = surfacePixels(kind, seed, size);
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  cache.set(key, tex);
  if (terrainWorkerAvailable())
    surfaceInWorker(kind, seed, size).then(
      (pixels) => {
        (tex.image.data as Uint8Array).set(pixels);
        tex.needsUpdate = true;
      },
      () => {
        (tex.image.data as Uint8Array).set(surfacePixels(kind, seed, size));
        tex.needsUpdate = true;
      },
    );
  return tex;
}
