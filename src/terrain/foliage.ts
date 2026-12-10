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
import { foliageAtlas } from './foliageAtlas';
import { tsl } from '../render/tsl';
import type { TerrainFoliageDef, TerrainFoliageShape } from './terrainFile';
import { FOLIAGE_SHAPE_KINDS, foliageShapeCollider, foliageShapeParams, generateFoliageShape } from './foliageShapes';

export {
  FOLIAGE_CHUNK,
  type FoliageRect,
  foliageEstimate,
  foliageSpacing,
  MAX_FOLIAGE_INSTANCES,
  scatterFoliage,
} from './foliageScatter';

// ───────── 內建的形狀（程式產生，見 foliageShapes.ts） ─────────

/** 內建形狀的預設顏色 */
export const FOLIAGE_SHAPE_COLORS = Object.fromEntries(
  FOLIAGE_SHAPE_KINDS.map((k) => [k, foliageShapeParams(k).color as string]),
) as Record<TerrainFoliageShape, string>;

/**
 * 一種植被的內建形狀的幾何（參數、種子；舊的檔案只有 color）
 * @param def 植被種類
 */
export function foliageDefGeometry(def: TerrainFoliageDef): THREE.BufferGeometry {
  const shape = def.shape ?? 'tree';
  const params = { ...(def.color ? { color: def.color } : {}), ...def.params };
  return generateFoliageShape(shape, params, def.shapeSeed ?? 1);
}

/**
 * 內建形狀的幾何（低多邊形、頂點顏色；底部在 y = 0）
 * @param shape 形狀
 * @param color 主要的顏色
 */
export function foliageShapeGeometry(shape: TerrainFoliageShape, color: string): THREE.BufferGeometry {
  return generateFoliageShape(shape, { color });
}

/**
 * 一種植被（內建形狀）的碰撞體大小（單位大小；乘上每一棵的大小）；草、花沒有
 * @param def 植被種類
 * @param geometry 它的幾何
 */
export function foliageDefCollider(def: TerrainFoliageDef, geometry: THREE.BufferGeometry) {
  return foliageShapeCollider(
    def.shape ?? 'tree',
    { ...(def.color ? { color: def.color } : {}), ...def.params },
    geometry,
  );
}

/** 用葉片卡的形狀（風吹、兩面、不用平面著色） */
const LEAFY = new Set<TerrainFoliageShape>(['tree', 'pine', 'bush', 'grass', 'flower']);

/**
 * 內建形狀的材質（頂點顏色、低多邊形的平面著色；草兩面都畫）
 * @param shape 形狀
 * @param distance 顯示距離（公尺；0 是一直畫）：接近這個距離時逐個像素淡出
 */
export function foliageShapeMaterial(shape: TerrainFoliageShape, distance = 0): THREE.Material {
  const leafy = LEAFY.has(shape);
  // 葉片圖集（灰階＋透明度）乘上頂點顏色；透明的地方挖掉（陰影也一樣）
  const m = new MeshStandardNodeMaterial({ vertexColors: true, roughness: leafy ? 0.75 : 0.9, metalness: 0 });
  m.map = foliageAtlas();
  m.alphaTest = 0.5;
  // 葉片卡兩面都畫（法線是從樹冠往外的，兩面一樣亮）；實心的低多邊形用平面著色。樹樁、倒木的圓柱沒有封口
  m.side = leafy || shape === 'stump' || shape === 'log' ? THREE.DoubleSide : THREE.FrontSide;
  m.flatShading = !leafy;
  // 風吹：越高、越靠葉子晃得越多（每個頂點的 sway），每一棵的相位不同（instanceIndex）
  if (leafy) {
    const { positionLocal, attribute, time, sin, cos, float, instanceIndex, vec3 } = tsl;
    const sway = attribute('sway', 'float');
    const phase = float(instanceIndex).mul(1.618).add(positionLocal.x.mul(0.6)).add(positionLocal.z.mul(0.4));
    const amp = shape === 'grass' || shape === 'flower' ? 0.08 : 0.12;
    const wind = vec3(sin(time.mul(1.3).add(phase)), 0, cos(time.mul(1.1).add(phase.mul(1.3)))).mul(sway.mul(amp));
    m.positionNode = positionLocal.add(wind);
  }
  // 顯示距離：在 GPU 上逐個像素淡出（最後 20% 的距離用抖動慢慢變少），整塊區塊不會突然消失；
  // 超過距離的區塊整塊不畫（TerrainController.cullFoliage）
  if (distance > 0) {
    const { positionWorld, cameraPosition, screenCoordinate, clamp, fract, dot, vec2, length } = tsl;
    const d = length(positionWorld.sub(cameraPosition));
    const keep = clamp(
      d
        .negate()
        .add(distance)
        .div(distance * 0.2),
      0,
      1,
    );
    // 交錯梯度雜訊（每個像素一個 0～1 的門檻，沒有閃爍的花紋）
    const noise = fract(fract(dot(screenCoordinate.xy, vec2(0.06711056, 0.00583715))).mul(52.9829189));
    m.maskNode = keep.greaterThan(noise);
  }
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
