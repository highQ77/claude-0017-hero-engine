/**
 * 編輯器 3D 檢視區共用的背景色與輔助格線（3D 場景、粒子、地形、動畫、行為樹、骨骼檢視器、UI 預覽…）：
 * 每個編輯器的 3D 畫面看起來一樣。中性的深灰（不偏綠、不偏藍），和編輯器深色模式的灰階同一系；
 * 淺色模式時 3D 畫面也維持深色（和一般 3D 工具一樣，模型的顏色、光影比較好判斷）。
 */
import * as THREE from 'three';

/** 3D 檢視區的背景色 */
export const VIEWPORT_BG = 0x37373a;
/** 輔助格線：一般的線 */
export const GRID_COLOR = 0x4e4e52;
/** 輔助格線：中心的十字線（x、z 軸） */
export const GRID_CENTER_COLOR = 0x6e6e73;

/**
 * 輔助格線（灰色，地面上）
 * @param size 邊長（公尺）
 * @param divisions 格數
 */
export function viewportGrid(size: number, divisions: number): THREE.GridHelper {
  const grid = new THREE.GridHelper(size, divisions, GRID_CENTER_COLOR, GRID_COLOR);
  grid.raycast = () => {}; // 只是參考線，不參與點選
  return grid;
}
