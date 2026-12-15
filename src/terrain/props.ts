/**
 * 擺在地形上的模型（建築、道具；地形檔案的 props）：
 * - 位置貼著地面（地面改了跟著移動），轉向、大小、離地高度
 * - flattenFootprint：把模型底下（轉過的長方形）整平成一塊地基，四周平順地接回原本的地面
 * - bakeGeometry：模型的網格合成一份（給三角網格的碰撞體用）
 */
import * as THREE from 'three';
import { brushWeight } from './brushes';
import { samplePath } from './paths';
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
  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), ((def.rot ?? 0) * Math.PI) / 180);
  const tilt = Math.max(0, Math.min(1, def.tilt ?? 0));
  if (tilt > 0) {
    // 跟著地面傾斜：朝上的方向轉到地面的法線（tilt 是轉多少）
    const n = groundNormal(hm, def.x, def.z);
    const lean = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), n);
    q.premultiply(new THREE.Quaternion().slerp(lean, tilt));
  }
  return out.compose(new THREE.Vector3(def.x, y, def.z), q, new THREE.Vector3(s, s, s));
}

/**
 * 地面在 (x, z) 的法線（左右、前後各一格的高度差）
 * @param hm 高度圖
 * @param x 地形座標的 x
 * @param z 地形座標的 z
 */
export function groundNormal(hm: Heightmap, x: number, z: number): THREE.Vector3 {
  const ex = hm.cellX;
  const ez = hm.cellZ;
  const dx = (hm.sample(x + ex, z) - hm.sample(x - ex, z)) / (2 * ex);
  const dz = (hm.sample(x, z + ez) - hm.sample(x, z - ez)) / (2 * ez);
  return new THREE.Vector3(-dx, 1, -dz).normalize();
}

/**
 * 沿著路排列物件（路燈、圍欄）：每隔 spacing 公尺放一個，離路中心 offset 公尺（左邊、右邊或兩邊），轉向跟著路的方向
 * @param points 路的控制點
 * @param opts 模型、間距、離路中心多遠、哪一邊、轉向再加幾度
 */
export function propsAlongPath(
  points: readonly (readonly [number, number])[],
  opts: {
    /** 模型的網址（相對 public） */
    model: string;
    /** 間距（公尺） */
    spacing: number;
    /** 離路中心多遠（公尺） */
    offset: number;
    /** 放在路的哪一邊（沿著控制點的方向看） */
    side: 'left' | 'right' | 'both';
    /** 轉向再加幾度（預設 0） */
    rot?: number;
  },
): TerrainPropDef[] {
  const line = samplePath(points, 0.5);
  if (line.length < 2 || opts.spacing <= 0) return [];
  const total = line[line.length - 1].s;
  const out: TerrainPropDef[] = [];
  const r2 = (v: number) => Math.round(v * 100) / 100;
  let k = 0;
  for (let s = 0; s <= total + 1e-6; s += opts.spacing) {
    while (k < line.length - 2 && line[k + 1].s < s) k++;
    const a = line[k];
    const b = line[k + 1];
    const t = Math.max(0, Math.min(1, (s - a.s) / Math.max(1e-6, b.s - a.s)));
    const x = a.x + (b.x - a.x) * t;
    const z = a.z + (b.z - a.z) * t;
    const len = Math.hypot(b.x - a.x, b.z - a.z) || 1;
    const tx = (b.x - a.x) / len;
    const tz = (b.z - a.z) / len;
    // 左邊：往前看的左手邊（從上往下看，x 往右、z 往前時是 (−tz, tx) 的反方向）
    const sides = opts.side === 'both' ? [1, -1] : opts.side === 'left' ? [1] : [-1];
    for (const sd of sides) {
      // 模型的前面（+z）朝著路的前進方向
      const rot = (Math.atan2(tx, tz) * 180) / Math.PI + (opts.rot ?? 0) + (sd < 0 ? 180 : 0);
      out.push({
        model: opts.model,
        x: r2(x + tz * opts.offset * sd),
        z: r2(z - tx * opts.offset * sd),
        rot: r2(((rot % 360) + 360) % 360),
      });
    }
  }
  return out;
}

/**
 * 排成一排：選的物件照它們在連線上的順序，平均放在最遠的兩個之間（轉向不變）
 * @param list 物件（直接改）
 */
export function distributeProps(list: TerrainPropDef[]): void {
  if (list.length < 3) return;
  let a = list[0];
  let b = list[1];
  let best = -1;
  for (const p of list)
    for (const q of list) {
      const d = Math.hypot(p.x - q.x, p.z - q.z);
      if (d > best) {
        best = d;
        a = p;
        b = q;
      }
    }
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len2 = dx * dx + dz * dz || 1;
  const sorted = [...list].sort(
    (p, q) => ((p.x - a.x) * dx + (p.z - a.z) * dz) / len2 - ((q.x - a.x) * dx + (q.z - a.z) * dz) / len2,
  );
  const ax = a.x;
  const az = a.z;
  sorted.forEach((p, i) => {
    const t = i / (sorted.length - 1);
    p.x = Math.round((ax + dx * t) * 100) / 100;
    p.z = Math.round((az + dz * t) * 100) / 100;
  });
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
