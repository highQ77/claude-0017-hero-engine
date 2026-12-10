/**
 * 地形網格的頂點資料（只用數學，不用繪製：地形載入的 Web Worker 也用這個檔案）。
 * 每個格點一個頂點，每格兩個三角形（對角線和 Heightmap.sample 一致），法線用相鄰格點的高度差。
 */
import type { Heightmap } from './heightmap';

/** 地形網格的頂點資料 */
export interface TerrainMeshArrays {
  position: Float32Array;
  normal: Float32Array;
  uv: Float32Array;
  /** 頂點超過 65535 個時是 Uint32Array */
  index: Uint16Array | Uint32Array;
}

/**
 * 算出地形網格的頂點資料
 * @param hm 高度圖
 */
export function terrainMeshArrays(hm: Heightmap): TerrainMeshArrays {
  const { cols, rows } = hm;
  const n = cols * rows;
  const position = new Float32Array(n * 3);
  const normal = new Float32Array(n * 3);
  const uv = new Float32Array(n * 2);
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      position[i * 3] = hm.xOf(c);
      position[i * 3 + 1] = hm.data[i];
      position[i * 3 + 2] = hm.zOf(r);
      hm.normalAt(c, r, normal, i * 3);
      uv[i * 2] = c / (cols - 1);
      uv[i * 2 + 1] = r / (rows - 1);
    }
  const quads = (cols - 1) * (rows - 1);
  const index = n > 65535 ? new Uint32Array(quads * 6) : new Uint16Array(quads * 6);
  let k = 0;
  for (let r = 0; r < rows - 1; r++)
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c;
      const b = a + 1;
      const d = a + cols;
      const e = d + 1;
      // 從上面看是逆時針（法線朝上）：(a, d, e)、(a, e, b)，對角線 a–e
      index[k++] = a;
      index[k++] = d;
      index[k++] = e;
      index[k++] = a;
      index[k++] = e;
      index[k++] = b;
    }
  return { position, normal, uv, index };
}

/** Worker 已經算好的頂點資料（地形載入時；建立網格時用掉） */
const prebuilt = new WeakMap<Heightmap, TerrainMeshArrays>();

/**
 * 記下 Worker 算好的頂點資料（loadTerrain 用）
 * @param hm 高度圖
 * @param arrays 頂點資料
 */
export function setPrebuiltMesh(hm: Heightmap, arrays: TerrainMeshArrays): void {
  prebuilt.set(hm, arrays);
}

/**
 * 拿走 Worker 算好的頂點資料（只能拿一次；沒有時 null）
 * @param hm 高度圖
 */
export function takePrebuiltMesh(hm: Heightmap): TerrainMeshArrays | null {
  const a = prebuilt.get(hm) ?? null;
  prebuilt.delete(hm);
  return a;
}
