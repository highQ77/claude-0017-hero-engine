/**
 * 洞的邊緣：沿著洞口放一圈岩石（地形檔案的 holeRim），洞和洞穴、懸崖的模型接得比較自然。
 * holeRimPoints 找出洞旁邊（不是洞的那一邊）的位置，每隔 spacing 公尺一顆；createHoleRim 用程式產生的石頭畫成一個 InstancedMesh
 */
import * as THREE from 'three';
import type { ChannelMap } from './brushes';
import { generateFoliageShape } from './foliageShapes';
import type { Heightmap } from './heightmap';
import type { TerrainHoleRimDef } from './terrainFile';

/** 洞口的一顆石頭：位置、大小、轉向（弧度） */
export interface HoleRimPoint {
  /** 地形座標的 x */
  x: number;
  /** 地形座標的 z */
  z: number;
  /** 大小（倍數） */
  scale: number;
  /** 轉向（弧度） */
  rot: number;
}

/** 簡單的雜湊亂數（0～1） */
function hash(a: number, b: number, k: number): number {
  let h = Math.imul(a, 374761393) ^ Math.imul(b, 668265263) ^ Math.imul(k + 1, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/**
 * 洞口旁邊的位置（不是洞、旁邊有洞的格子），每隔 spacing 公尺最多一顆
 * @param holes 洞（第 0 個通道 0.5 以上是洞）
 * @param spacing 間距（公尺）
 * @param size 石頭的大小（倍數；每顆再隨機 0.6～1.3 倍）
 */
export function holeRimPoints(holes: ChannelMap, spacing = 1.6, size = 1): HoleRimPoint[] {
  const { width: w, height: h } = holes;
  const isHole = (px: number, py: number) =>
    px >= 0 && py >= 0 && px < w && py < h && holes.data[(py * w + px) * 4] >= 128;
  const cellX = holes.sizeX / Math.max(1, w - 1);
  const cellZ = holes.sizeZ / Math.max(1, h - 1);
  const s = Math.max(0.2, spacing);
  // 間距：s 公尺一格分桶，附近的桶裡有比 s 近的就不放
  const buckets = new Map<string, HoleRimPoint[]>();
  const out: HoleRimPoint[] = [];
  for (let py = 0; py < h; py++)
    for (let px = 0; px < w; px++) {
      if (isHole(px, py)) continue;
      if (!(isHole(px - 1, py) || isHole(px + 1, py) || isHole(px, py - 1) || isHole(px, py + 1))) continue;
      const x = holes.xOf(px) + (hash(px, py, 1) - 0.5) * cellX * 0.6;
      const z = holes.zOf(py) + (hash(px, py, 2) - 0.5) * cellZ * 0.6;
      const gx = Math.floor(x / s);
      const gz = Math.floor(z / s);
      let near = false;
      for (let dz = -1; dz <= 1 && !near; dz++)
        for (let dx = -1; dx <= 1 && !near; dx++)
          near = (buckets.get(`${gx + dx},${gz + dz}`) ?? []).some((p) => Math.hypot(p.x - x, p.z - z) < s);
      if (near) continue;
      const p = { x, z, scale: size * (0.6 + hash(px, py, 3) * 0.7), rot: hash(px, py, 4) * Math.PI * 2 };
      const key = `${gx},${gz}`;
      buckets.set(key, [...(buckets.get(key) ?? []), p]);
      out.push(p);
    }
  return out;
}

/**
 * 洞口的一圈石頭（InstancedMesh；石頭埋進地面一點）。沒有洞、沒有位置時 null
 * @param def 設定
 * @param holes 洞
 * @param hm 高度圖
 */
export function createHoleRim(
  def: TerrainHoleRimDef,
  holes: ChannelMap | null | undefined,
  hm: Heightmap,
): THREE.InstancedMesh | null {
  if (!holes) return null;
  const pts = holeRimPoints(holes, def.spacing ?? 1.6, def.size ?? 1);
  if (!pts.length) return null;
  const geometry = generateFoliageShape('rock', { color: def.color ?? '#7d776c' }, 3);
  const material = new THREE.MeshStandardMaterial({ vertexColors: !!geometry.getAttribute('color'), roughness: 0.95 });
  if (!geometry.getAttribute('color')) material.color.set(def.color ?? '#7d776c');
  const mesh = new THREE.InstancedMesh(geometry, material, pts.length);
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  pts.forEach((p, i) => {
    const sc = p.scale;
    q.setFromAxisAngle(up, p.rot);
    m.compose(new THREE.Vector3(p.x, hm.sample(p.x, p.z) - 0.25 * sc, p.z), q, new THREE.Vector3(sc, sc * 0.8, sc));
    mesh.setMatrixAt(i, m);
  });
  mesh.instanceMatrix.needsUpdate = true;
  mesh.computeBoundingSphere();
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.name = 'holeRim';
  return mesh;
}
