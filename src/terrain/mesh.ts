/**
 * 地形的網格與材質。
 * - 網格：每個格點一個頂點，每格兩個三角形（對角線和 Heightmap.sample 一致），法線用相鄰格點的高度差
 * - 材質：貼圖混合（最多 4 層，每層顏色或貼圖乘上顏色、重複次數），用 TSL 寫在 MeshStandardNodeMaterial 上
 * 編輯器改高度、畫貼圖時只更新改到的範圍（updateTerrainGeometry、updateSplatTexture）。
 */
import * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { tsl } from '../render/tsl';
import type { ChannelMap } from './brushes';
import type { GridRect, Heightmap } from './heightmap';
import type { TerrainLayerDef } from './terrainFile';

/**
 * 建立地形的網格幾何
 * @param hm 高度圖
 */
export function createTerrainGeometry(hm: Heightmap): THREE.BufferGeometry {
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
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(position, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(new THREE.BufferAttribute(index, 1));
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

/**
 * 高度改了之後更新網格（只更新 rect 和它旁邊一圈，法線會受影響）
 * @param g createTerrainGeometry 建立的幾何
 * @param hm 高度圖（格點數要一樣）
 * @param rect 改到的範圍（不給時全部更新）
 */
export function updateTerrainGeometry(g: THREE.BufferGeometry, hm: Heightmap, rect?: GridRect | null): void {
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const nor = g.getAttribute('normal') as THREE.BufferAttribute;
  const p = pos.array as Float32Array;
  const n = nor.array as Float32Array;
  const c0 = Math.max(0, (rect?.c0 ?? 0) - 1);
  const c1 = Math.min(hm.cols - 1, (rect?.c1 ?? hm.cols - 1) + 1);
  const r0 = Math.max(0, (rect?.r0 ?? 0) - 1);
  const r1 = Math.min(hm.rows - 1, (rect?.r1 ?? hm.rows - 1) + 1);
  for (let r = r0; r <= r1; r++)
    for (let c = c0; c <= c1; c++) {
      const i = r * hm.cols + c;
      p[i * 3 + 1] = hm.data[i];
      hm.normalAt(c, r, n, i * 3);
    }
  // 只上傳改到的列
  const start = r0 * hm.cols * 3;
  const count = (r1 - r0 + 1) * hm.cols * 3;
  pos.clearUpdateRanges();
  pos.addUpdateRange(start, count);
  nor.clearUpdateRanges();
  nor.addUpdateRange(start, count);
  pos.needsUpdate = true;
  nor.needsUpdate = true;
  // 外框：用整張高度圖的範圍（射線、視錐剔除用）
  const [lo, hi] = hm.range();
  const box = g.boundingBox ?? new THREE.Box3();
  box.min.set(-hm.sizeX / 2, lo, -hm.sizeZ / 2);
  box.max.set(hm.sizeX / 2, hi, hm.sizeZ / 2);
  g.boundingBox = box;
  g.boundingSphere = box.getBoundingSphere(g.boundingSphere ?? new THREE.Sphere());
}

/**
 * 貼圖混合的貼圖（RGBA，線性內插）
 * @param splat 通道圖
 */
export function createSplatTexture(splat: ChannelMap): THREE.DataTexture {
  const tex = new THREE.DataTexture(splat.data, splat.width, splat.height, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

/** 通道圖改了之後更新貼圖（貼圖直接用通道圖的資料，只要重新上傳） */
export function updateSplatTexture(tex: THREE.DataTexture): void {
  tex.needsUpdate = true;
}

/** 地形材質與可以即時改的設定 */
export interface TerrainMaterial {
  /** 材質（給 Mesh 用） */
  material: MeshStandardNodeMaterial;
  /** 每層的顏色（改了馬上生效） */
  colors: THREE.Color[];
  /** 每層的重複次數（改了馬上生效） */
  tiles: { value: number }[];
  /** 貼圖混合的貼圖 */
  splat: THREE.DataTexture;
}

/**
 * 建立地形材質：每個像素依貼圖混合的權重，把各層的顏色（或貼圖 × 顏色）加起來
 * @param layers 貼圖層（最多 4 層）
 * @param splat 貼圖混合的貼圖（createSplatTexture）
 * @param textures 每層的貼圖（沒有貼圖的層是 null；貼圖要設定成重複）
 */
export function createTerrainMaterial(
  layers: readonly TerrainLayerDef[],
  splat: THREE.DataTexture,
  textures: readonly (THREE.Texture | null)[],
): TerrainMaterial {
  const { texture, uv, vec2, vec3, uniform, max, float } = tsl;
  const w = splat.image.width as number;
  const h = splat.image.height as number;
  // 第 0 個像素的中心對齊地形的邊（和高度圖的格點一樣）
  const sUv = uv()
    .mul(vec2((w - 1) / w, (h - 1) / h))
    .add(vec2(0.5 / w, 0.5 / h));
  const s = texture(splat, sUv);
  const weights = [s.x, s.y, s.z, s.w];
  const colors: THREE.Color[] = [];
  const tiles: { value: number }[] = [];
  let sum = vec3(0, 0, 0);
  let total = float(0);
  layers.slice(0, 4).forEach((layer, i) => {
    const color = new THREE.Color(layer.color);
    colors.push(color);
    const cu = uniform(color);
    const tu = uniform(layer.tile);
    tiles.push(tu);
    const tex = textures[i];
    const c = tex ? texture(tex, uv().mul(tu)).rgb.mul(cu) : cu;
    sum = sum.add(c.mul(weights[i]));
    total = total.add(weights[i]);
  });
  const material = new MeshStandardNodeMaterial({ roughness: 0.95, metalness: 0 });
  material.colorNode = sum.div(max(total, float(1e-4)));
  material.name = 'terrain';
  return { material, colors, tiles, splat };
}
