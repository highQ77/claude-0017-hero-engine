/**
 * 植被（樹、草、石頭…）：依植被密度圖散佈位置，用 InstancedMesh 畫。
 *
 * 散佈的方法：把地形切成間距 s 的格子（s 由密度決定），每格用「種子＋格子編號」算出固定的亂數：
 * 格子裡的位置、要不要長（密度圖的值當機率）、轉向、大小。
 * 同一張密度圖、同一個種子結果一樣；改一小塊密度圖只影響那一塊（編輯器只重建那一塊）。
 *
 * 畫的時候把地形切成 FOLIAGE_CHUNK 公尺的區塊，每塊每種植被一個 InstancedMesh：
 * 看不到的區塊不畫（視錐剔除），超過 distance 的區塊隱藏。
 */
import * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import type { TerrainFoliageShape } from './terrainFile';

export {
  FOLIAGE_CHUNK,
  type FoliageRect,
  foliageEstimate,
  foliageSpacing,
  MAX_FOLIAGE_INSTANCES,
  scatterFoliage,
} from './foliageScatter';

// ───────── 內建的形狀 ─────────

/** 把幾個零件（各自的顏色）合成一個幾何：position、normal、color */
function merge(parts: { geometry: THREE.BufferGeometry; color: THREE.Color }[]): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const col: number[] = [];
  for (const { geometry, color } of parts) {
    const g = geometry.index ? geometry.toNonIndexed() : geometry;
    g.computeVertexNormals();
    const p = g.getAttribute('position');
    const n = g.getAttribute('normal');
    for (let i = 0; i < p.count; i++) {
      pos.push(p.getX(i), p.getY(i), p.getZ(i));
      nor.push(n.getX(i), n.getY(i), n.getZ(i));
      col.push(color.r, color.g, color.b);
    }
    if (g !== geometry) g.dispose();
    geometry.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  out.computeBoundingSphere();
  return out;
}

/** 內建形狀的預設顏色 */
export const FOLIAGE_SHAPE_COLORS: Record<TerrainFoliageShape, string> = {
  tree: '#4f8a3a',
  pine: '#2f6b3f',
  bush: '#5c8f3c',
  grass: '#7fae4a',
  rock: '#8a857c',
};

/** 碰撞體的大小（形狀的單位大小；乘上每一棵的大小） */
export const FOLIAGE_SHAPE_COLLIDERS: Record<
  TerrainFoliageShape,
  { shape: 'cylinder' | 'sphere'; radius: number; halfHeight: number; y: number } | null
> = {
  tree: { shape: 'cylinder', radius: 0.2, halfHeight: 1.6, y: 1.6 },
  pine: { shape: 'cylinder', radius: 0.2, halfHeight: 1.8, y: 1.8 },
  bush: { shape: 'sphere', radius: 0.55, halfHeight: 0, y: 0.35 },
  grass: null,
  rock: { shape: 'sphere', radius: 0.5, halfHeight: 0, y: 0.15 },
};

/**
 * 內建形狀的幾何（低多邊形、頂點顏色；底部在 y = 0，大小約 1 公尺～4 公尺）
 * @param shape 形狀
 * @param color 主要的顏色（樹葉、草、石頭）
 */
export function foliageShapeGeometry(shape: TerrainFoliageShape, color: string): THREE.BufferGeometry {
  const main = new THREE.Color(color);
  const trunk = new THREE.Color('#6b4a2f');
  const darker = main.clone().multiplyScalar(0.8);
  switch (shape) {
    case 'tree': {
      const canopy = new THREE.IcosahedronGeometry(1.2, 0);
      canopy.translate(0, 2.7, 0);
      const top = new THREE.IcosahedronGeometry(0.8, 0);
      top.translate(0.3, 3.5, -0.2);
      return merge([
        { geometry: new THREE.CylinderGeometry(0.12, 0.2, 2, 6).translate(0, 1, 0), color: trunk },
        { geometry: canopy, color: main },
        { geometry: top, color: darker },
      ]);
    }
    case 'pine': {
      const parts = [{ geometry: new THREE.CylinderGeometry(0.1, 0.18, 1.2, 6).translate(0, 0.6, 0), color: trunk }];
      [
        [1.3, 1.6, 1.6],
        [1.0, 1.4, 2.5],
        [0.7, 1.2, 3.3],
      ].forEach(([r, h, y], k) =>
        parts.push({ geometry: new THREE.ConeGeometry(r, h, 7).translate(0, y, 0), color: k === 1 ? darker : main }),
      );
      return merge(parts);
    }
    case 'bush': {
      const a = new THREE.IcosahedronGeometry(0.6, 0).scale(1, 0.75, 1).translate(0, 0.4, 0);
      const b = new THREE.IcosahedronGeometry(0.4, 0).translate(0.35, 0.35, 0.2);
      return merge([
        { geometry: a, color: main },
        { geometry: b, color: darker },
      ]);
    }
    case 'grass': {
      // 幾片細長的三角形（兩面都畫）
      const pos: number[] = [];
      const blades = 9;
      for (let k = 0; k < blades; k++) {
        const a = (k / blades) * Math.PI * 2 + k * 0.7;
        const ox = Math.cos(a) * 0.15;
        const oz = Math.sin(a) * 0.15;
        const w = 0.07;
        const h = 0.55 + ((k * 37) % 10) * 0.04;
        const tx = Math.cos(a) * 0.25; // 往外彎
        const tz = Math.sin(a) * 0.25;
        const px = -Math.sin(a) * w;
        const pz = Math.cos(a) * w;
        pos.push(ox - px, 0, oz - pz, ox + px, 0, oz + pz, ox + tx, h, oz + tz);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      const out = merge([{ geometry: g, color: main }]);
      // 草的法線朝上（兩面看起來一樣亮）
      const n = out.getAttribute('normal');
      for (let i = 0; i < n.count; i++) n.setXYZ(i, 0, 1, 0);
      // 根部暗一點
      const c = out.getAttribute('color');
      const p = out.getAttribute('position');
      for (let i = 0; i < c.count; i++) {
        const t = 0.75 + 0.45 * Math.min(1, p.getY(i) / 0.6);
        c.setXYZ(i, main.r * t, main.g * t, main.b * t);
      }
      return out;
    }
    case 'rock': {
      const g = new THREE.DodecahedronGeometry(0.55, 0);
      const p = g.getAttribute('position');
      // 每個頂點稍微推一下，看起來不規則（固定的，不是亂數）
      for (let i = 0; i < p.count; i++) {
        const k = 1 + Math.sin(p.getX(i) * 7.1 + p.getZ(i) * 3.3) * 0.12;
        p.setXYZ(i, p.getX(i) * k, p.getY(i) * k * 0.65, p.getZ(i) * k);
      }
      g.translate(0, 0.15, 0);
      return merge([{ geometry: g, color: main }]);
    }
  }
}

/**
 * 內建形狀的材質（頂點顏色、低多邊形的平面著色；草兩面都畫）
 * @param shape 形狀
 */
export function foliageShapeMaterial(shape: TerrainFoliageShape): THREE.Material {
  const m = new MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.9, metalness: 0 });
  m.flatShading = shape !== 'grass';
  if (shape === 'grass') m.side = THREE.DoubleSide;
  return m;
}

/** 一種植被要畫的零件：幾何（已經套用模型裡的位置）與材質 */
export interface FoliagePart {
  geometry: THREE.BufferGeometry;
  material: THREE.Material | THREE.Material[];
}

/**
 * 模型（glTF 的 scene）→ 零件：每個網格一個（位置、旋轉、縮放套進幾何裡）
 * @param root 模型的根節點
 */
export function foliagePartsFromModel(root: THREE.Object3D): FoliagePart[] {
  root.updateMatrixWorld(true);
  const inv = root.matrixWorld.clone().invert();
  const parts: FoliagePart[] = [];
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || (mesh as unknown as THREE.SkinnedMesh).isSkinnedMesh) return;
    const g = mesh.geometry.clone();
    g.applyMatrix4(inv.clone().multiply(mesh.matrixWorld));
    g.computeBoundingSphere();
    parts.push({ geometry: g, material: mesh.material });
  });
  return parts;
}

/**
 * 一個區塊的 InstancedMesh（每個零件一個）
 * @param parts 零件
 * @param matrices 每一棵的矩陣（16 個數字一棵）
 * @param castShadow 投射陰影
 */
export function createFoliageMeshes(
  parts: FoliagePart[],
  matrices: Float32Array,
  castShadow: boolean,
): THREE.InstancedMesh[] {
  const count = matrices.length / 16;
  if (count === 0) return [];
  return parts.map((p) => {
    const mesh = new THREE.InstancedMesh(p.geometry, p.material, count);
    mesh.instanceMatrix.array.set(matrices);
    mesh.instanceMatrix.needsUpdate = true;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    mesh.computeBoundingSphere();
    mesh.name = 'foliage';
    return mesh;
  });
}
