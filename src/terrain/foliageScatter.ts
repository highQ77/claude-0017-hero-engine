/**
 * 植被的散佈（只用數學，不用繪製：地形載入的 Web Worker 也用這個檔案）。
 *
 * 散佈的方法：把地形切成間距 s 的格子（s 由密度決定），每格用「種子＋格子編號」算出固定的亂數：
 * 格子裡的位置、要不要長（密度圖的值當機率）、轉向、大小。
 * 同一張密度圖、同一個種子結果一樣；改一小塊密度圖只影響那一塊（編輯器只重建那一塊）。
 */
import * as THREE from 'three';
import type { ChannelMap } from './brushes';
import type { Heightmap } from './heightmap';
import type { TerrainFoliageDef } from './terrainFile';

/** 植被區塊的大小（公尺） */
export const FOLIAGE_CHUNK = 32;
/** 每種植被最多幾棵（太多時只長這麼多，並警告） */
export const MAX_FOLIAGE_INSTANCES = 200_000;

/** 地形區域座標的矩形範圍（x0 ≤ x < x1、z0 ≤ z < z1） */
export interface FoliageRect {
  /** 最小的 x（包含） */
  x0: number;
  /** 最小的 z（包含） */
  z0: number;
  /** 最大的 x（不包含） */
  x1: number;
  /** 最大的 z（不包含） */
  z1: number;
}

/** 植被的間距（公尺）：密度是每 100 平方公尺幾棵 */
export function foliageSpacing(density: number): number {
  return density > 0 ? 10 / Math.sqrt(density) : Number.POSITIVE_INFINITY;
}

/** 整數雜湊 → 0～1（同樣的輸入一定一樣） */
function hash(seed: number, i: number, j: number, k: number): number {
  let h = (seed * 374761393 + i * 668265263 + j * 2147483647 + k * 1274126177) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const _up = new THREE.Vector3(0, 1, 0);
const _n = new THREE.Vector3();
const _nArr = [0, 0, 0];
const _q = new THREE.Quaternion();
const _yaw = new THREE.Quaternion();
const _pos = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _m = new THREE.Matrix4();

/**
 * 散佈一種植被：回傳每一棵的矩陣（地形的區域座標，16 個數字一棵）
 * @param def 植被種類
 * @param channel 植被密度圖的第幾個通道（第幾種植被）
 * @param heights 高度圖
 * @param density 植被密度圖
 * @param rect 只要這個範圍裡的（省略時整塊地形）
 * @param limit 最多幾棵
 */
export function scatterFoliage(
  def: TerrainFoliageDef,
  channel: number,
  heights: Heightmap,
  density: ChannelMap,
  rect?: FoliageRect,
  limit = MAX_FOLIAGE_INSTANCES,
): Float32Array {
  const s = foliageSpacing(def.density);
  const hx = heights.sizeX / 2;
  const hz = heights.sizeZ / 2;
  const r = rect ?? { x0: -hx, z0: -hz, x1: hx, z1: hz };
  if (!Number.isFinite(s)) return new Float32Array(0);
  // 格子從地形的角落 (-hx, -hz) 開始編號；位置在格子裡亂數，所以要看範圍外圍一格
  const i0 = Math.max(0, Math.floor((r.x0 + hx) / s));
  const i1 = Math.min(Math.ceil(heights.sizeX / s), Math.ceil((r.x1 + hx) / s));
  const j0 = Math.max(0, Math.floor((r.z0 + hz) / s));
  const j1 = Math.min(Math.ceil(heights.sizeZ / s), Math.ceil((r.z1 + hz) / s));
  const out: number[] = [];
  const [smin, smax] = def.scale;
  const [hmin, hmax] = def.height ?? [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
  const seed = def.seed * 7919 + channel;
  for (let j = j0; j < j1; j++) {
    for (let i = i0; i < i1; i++) {
      const x = -hx + (i + hash(seed, i, j, 1)) * s;
      const z = -hz + (j + hash(seed, i, j, 2)) * s;
      if (x < r.x0 || x >= r.x1 || z < r.z0 || z >= r.z1) continue;
      if (x > hx || z > hz) continue;
      if (hash(seed, i, j, 3) >= density.sample(x, z, channel)) continue;
      if (heights.slope(x, z) > def.maxSlope) continue;
      const y = heights.sample(x, z);
      if (y < hmin || y > hmax) continue;
      if (out.length / 16 >= limit) return new Float32Array(out);
      // 轉向：先繞上方向轉，再依 align 往地面的法線傾斜
      _yaw.setFromAxisAngle(_up, hash(seed, i, j, 4) * Math.PI * 2);
      if (def.align > 0) {
        heights.normal(x, z, _nArr);
        _n.set(_nArr[0], _nArr[1], _nArr[2])
          .lerp(_up, 1 - def.align)
          .normalize();
        _q.setFromUnitVectors(_up, _n).multiply(_yaw);
      } else _q.copy(_yaw);
      const k = smin + (smax - smin) * hash(seed, i, j, 5);
      _m.compose(_pos.set(x, y, z), _q, _scale.set(k, k, k));
      for (let e = 0; e < 16; e++) out.push(_m.elements[e]);
    }
  }
  return new Float32Array(out);
}

/**
 * 這個範圍裡的植被大約幾棵（密度圖畫滿時；編輯器提醒太多用）
 * @param def 植被種類
 * @param area 面積（平方公尺）
 */
export function foliageEstimate(def: TerrainFoliageDef, area: number): number {
  return Math.round((area * def.density) / 100);
}
