/**
 * 擺在地形上的模型（建築、道具；地形檔案的 props）：
 * - 位置貼著地面（地面改了跟著移動），轉向、大小、離地高度
 * - flattenFootprint：把模型底下（轉過的長方形）整平成一塊地基，四周平順地接回原本的地面
 * - bakeGeometry：模型的網格合成一份（給三角網格的碰撞體用）
 */
import * as THREE from 'three';
import { brushWeight } from './brushes';
import type { GridRect, Heightmap } from './heightmap';
import type { TerrainPropDef } from './terrainFile';

/**
 * 模型在地形的區域座標裡的矩陣（位置貼著地面）
 * @param def 模型
 * @param hm 高度圖
 * @param out 寫到這裡
 */
export function propMatrix(def: TerrainPropDef, hm: Heightmap, out = new THREE.Matrix4()): THREE.Matrix4 {
  const y = hm.sample(def.x, def.z) + (def.y ?? 0);
  const s = def.scale ?? 1;
  return out.compose(
    new THREE.Vector3(def.x, y, def.z),
    new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), ((def.rot ?? 0) * Math.PI) / 180),
    new THREE.Vector3(s, s, s),
  );
}

/** 模型底下的長方形（地形的區域座標）：中心、半寬、半深、轉向（弧度） */
export interface PropFootprint {
  /** 中心的 x（地形座標，公尺） */
  x: number;
  /** 中心的 z */
  z: number;
  /** 半寬（轉之前的 x 方向） */
  halfX: number;
  /** 半深（轉之前的 z 方向） */
  halfZ: number;
  /** 轉向（弧度，從上往下看逆時針） */
  angle: number;
}

/**
 * 模型底下的長方形
 * @param def 模型
 * @param box 模型本身（沒有縮放、轉向）的外框
 */
export function propFootprint(def: TerrainPropDef, box: THREE.Box3): PropFootprint {
  const s = def.scale ?? 1;
  const a = ((def.rot ?? 0) * Math.PI) / 180;
  const cx = ((box.min.x + box.max.x) / 2) * s;
  const cz = ((box.min.z + box.max.z) / 2) * s;
  // 繞 y 轉 a（從上往下看逆時針）：x' = x cos + z sin、z' = -x sin + z cos
  const c = Math.cos(a);
  const sn = Math.sin(a);
  return {
    x: def.x + cx * c + cz * sn,
    z: def.z - cx * sn + cz * c,
    halfX: ((box.max.x - box.min.x) / 2) * s,
    halfZ: ((box.max.z - box.min.z) / 2) * s,
    angle: a,
  };
}

/**
 * 地基：長方形裡整平到 target，外面 margin 公尺內平順地接回原本的地面
 * @param hm 高度圖（直接改）
 * @param f 長方形
 * @param target 地基的高度（公尺）
 * @param margin 四周的軟邊（公尺）
 * @returns 改到的範圍（在地形外面時 null）
 * @example
 * const rect = flattenFootprint(data.heights, { x: 10, z: 5, halfX: 4, halfZ: 3, angle: 0 }, 2.5, 3);
 * terrainPlugin.controller.refresh(ground, rect);
 */
export function flattenFootprint(hm: Heightmap, f: PropFootprint, target: number, margin = 3): GridRect | null {
  const reach = Math.hypot(f.halfX, f.halfZ) + margin;
  const c0 = Math.max(0, Math.floor(hm.colOf(f.x - reach)));
  const c1 = Math.min(hm.cols - 1, Math.ceil(hm.colOf(f.x + reach)));
  const r0 = Math.max(0, Math.floor(hm.rowOf(f.z - reach)));
  const r1 = Math.min(hm.rows - 1, Math.ceil(hm.rowOf(f.z + reach)));
  if (c0 > c1 || r0 > r1) return null;
  const c = Math.cos(f.angle);
  const s = Math.sin(f.angle);
  for (let r = r0; r <= r1; r++)
    for (let col = c0; col <= c1; col++) {
      const dx = hm.xOf(col) - f.x;
      const dz = hm.zOf(r) - f.z;
      // 轉回長方形的座標
      const u = Math.abs(dx * c - dz * s) - f.halfX;
      const v = Math.abs(dx * s + dz * c) - f.halfZ;
      // 離長方形的距離（裡面是 0）
      const d = Math.hypot(Math.max(0, u), Math.max(0, v));
      const w = d <= 0 ? 1 : brushWeight(d, Math.max(1e-3, margin), 1);
      if (w <= 0) continue;
      const i = r * hm.cols + col;
      hm.data[i] += (target - hm.data[i]) * w;
    }
  return { c0, r0, c1, r1 };
}

/**
 * 地基的高度：長方形裡地面的平均高度
 * @param hm 高度圖
 * @param f 長方形
 */
export function footprintHeight(hm: Heightmap, f: PropFootprint): number {
  const c = Math.cos(f.angle);
  const s = Math.sin(f.angle);
  let sum = 0;
  let n = 0;
  for (let i = -2; i <= 2; i++)
    for (let j = -2; j <= 2; j++) {
      const u = (i / 2) * f.halfX;
      const v = (j / 2) * f.halfZ;
      sum += hm.sample(f.x + u * c + v * s, f.z - u * s + v * c);
      n++;
    }
  return sum / n;
}

/**
 * 物件底下（和子孫）所有網格的三角形合成一份（套上 matrix；碰撞體用）
 * @param root 物件
 * @param matrix 再套上這個矩陣（例如模型在地形裡的位置）
 */
export function bakeGeometry(root: THREE.Object3D, matrix: THREE.Matrix4): THREE.BufferGeometry | null {
  const pos: number[] = [];
  const v = new THREE.Vector3();
  const m = new THREE.Matrix4();
  root.updateMatrixWorld(true);
  const rootInv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const p = mesh.geometry.getAttribute('position');
    if (!p) return;
    // 網格相對於 root 的矩陣，再套上 matrix
    m.multiplyMatrices(rootInv, mesh.matrixWorld).premultiply(matrix);
    const index = mesh.geometry.getIndex();
    const count = index ? index.count : p.count;
    for (let k = 0; k < count; k++) {
      v.fromBufferAttribute(p, index ? index.getX(k) : k).applyMatrix4(m);
      pos.push(v.x, v.y, v.z);
    }
  });
  if (!pos.length) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  return g;
}
