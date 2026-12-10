/**
 * 地形的網格與材質。
 * - 網格：每個格點一個頂點，每格兩個三角形（對角線和 Heightmap.sample 一致）。網格本身是平的（y = 0、不會變），
 *   高度放在一張浮點數的高度貼圖（直接用高度圖的資料），頂點著色器從貼圖讀高度、用相鄰格點的高度差算法線
 *   （和 Heightmap.normalAt 一樣）。編輯器畫筆刷時只把改到的那一塊上傳到高度貼圖（updateTerrainHeights），
 *   CPU 不用重算法線、更新頂點緩衝。陰影也用同樣的位置
 * - 點選（射線）：網格是平的，所以換成沿著射線在高度圖上找交點（intersectTerrain）
 * - 材質：貼圖混合（最多 4 層，每層顏色或貼圖乘上顏色、重複次數），用 TSL 寫在 MeshStandardNodeMaterial 上
 * 編輯器畫貼圖時只更新貼圖混合（updateSplatTexture）。
 */
import * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { tsl } from '../render/tsl';
import type { ChannelMap } from './brushes';
import type { GridRect, Heightmap } from './heightmap';
import type { TerrainLayerDef } from './terrainFile';
import { takePrebuiltMesh, terrainMeshArrays } from './meshArrays';

/**
 * 建立地形的網格幾何（平的：高度由材質從高度貼圖讀；外框用高度圖的範圍）
 * @param hm 高度圖
 */
export function createTerrainGeometry(hm: Heightmap): THREE.BufferGeometry {
  // 載入時 Worker 已經算好的就直接用（x、z、UV、索引；高度在貼圖裡）
  const { position, uv, index } = takePrebuiltMesh(hm) ?? terrainMeshArrays(hm);
  for (let i = 1; i < position.length; i += 3) position[i] = 0;
  const normal = new Float32Array(position.length);
  for (let i = 1; i < normal.length; i += 3) normal[i] = 1;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(position, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(new THREE.BufferAttribute(index, 1));
  fitBounds(g, hm);
  return g;
}

/** 外框：用整張高度圖的範圍（視錐剔除用） */
function fitBounds(g: THREE.BufferGeometry, hm: Heightmap): void {
  const [lo, hi] = hm.range();
  const box = g.boundingBox ?? new THREE.Box3();
  box.min.set(-hm.sizeX / 2, lo, -hm.sizeZ / 2);
  box.max.set(hm.sizeX / 2, hi, hm.sizeZ / 2);
  g.boundingBox = box;
  g.boundingSphere = box.getBoundingSphere(g.boundingSphere ?? new THREE.Sphere());
}

/**
 * 高度貼圖：一個格點一個浮點數（直接用高度圖的資料，不另外複製）
 * @param hm 高度圖
 */
export function createHeightTexture(hm: Heightmap): THREE.DataTexture {
  const tex = new THREE.DataTexture(hm.data, hm.cols, hm.rows, THREE.RedFormat, THREE.FloatType);
  tex.minFilter = tex.magFilter = THREE.NearestFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

/** 可以在 GPU 上把一塊貼圖複製到另一張貼圖的繪製器（局部上傳用） */
export interface HeightCopier {
  copyTextureToTexture(src: THREE.Texture, dst: THREE.Texture, region?: THREE.Box2, position?: THREE.Vector2): void;
}

/** 局部上傳用的暫存（每張高度貼圖一份；大小取 32 的倍數，筆刷大小差不多時可以重複使用） */
const patches = new WeakMap<THREE.DataTexture, THREE.DataTexture>();
const PATCH_STEP = 32;
/** 改到的範圍超過整張的這個比例時整張上傳 */
const PATCH_MAX_AREA = 0.25;
const _region = new THREE.Box2();
const _pos = new THREE.Vector2();

/**
 * 高度改了之後更新：高度貼圖只上傳改到的那一塊（有繪製器時；沒有時整張上傳），外框跟著高度範圍
 * @param g createTerrainGeometry 建立的幾何
 * @param tex createHeightTexture 建立的高度貼圖
 * @param hm 高度圖（格點數要一樣）
 * @param rect 改到的範圍（不給時全部更新）
 * @param copier 繪製器（局部上傳用；沒有時整張上傳）
 */
export function updateTerrainHeights(
  g: THREE.BufferGeometry,
  tex: THREE.DataTexture,
  hm: Heightmap,
  rect?: GridRect | null,
  copier?: HeightCopier | null,
): void {
  fitBounds(g, hm);
  if (tex.image.data !== hm.data) tex.image.data = hm.data;
  const c0 = Math.max(0, rect?.c0 ?? 0);
  const c1 = Math.min(hm.cols - 1, rect?.c1 ?? hm.cols - 1);
  const r0 = Math.max(0, rect?.r0 ?? 0);
  const r1 = Math.min(hm.rows - 1, rect?.r1 ?? hm.rows - 1);
  const w = c1 - c0 + 1;
  const h = r1 - r0 + 1;
  if (w <= 0 || h <= 0) return;
  // 整張上傳：沒有繪製器、還沒上傳過、或改到的範圍很大
  if (!copier || !rect || tex.version === 0 || w * h > hm.cols * hm.rows * PATCH_MAX_AREA) {
    tex.needsUpdate = true;
    return;
  }
  const pw = Math.ceil(w / PATCH_STEP) * PATCH_STEP;
  const ph = Math.ceil(h / PATCH_STEP) * PATCH_STEP;
  let patch = patches.get(tex);
  if (!patch || patch.image.width < pw || patch.image.height < ph) {
    patch?.dispose();
    const pw2 = Math.max(pw, patch?.image.width ?? 0);
    const ph2 = Math.max(ph, patch?.image.height ?? 0);
    patch = new THREE.DataTexture(new Float32Array(pw2 * ph2), pw2, ph2, THREE.RedFormat, THREE.FloatType);
    patch.minFilter = patch.magFilter = THREE.NearestFilter;
    patch.generateMipmaps = false;
    patch.flipY = false;
    patches.set(tex, patch);
  }
  const pd = patch.image.data as Float32Array;
  const stride = patch.image.width;
  for (let r = 0; r < h; r++)
    pd.set(hm.data.subarray((r0 + r) * hm.cols + c0, (r0 + r) * hm.cols + c0 + w), r * stride);
  patch.needsUpdate = true;
  _region.min.set(0, 0);
  _region.max.set(w, h);
  _pos.set(c0, r0);
  copier.copyTextureToTexture(patch, tex, _region, _pos);
}

/**
 * 地形網格的材質節點：位置的高度、法線都從高度貼圖讀（和 Heightmap.normalAt 一樣的算法）
 * @param tex 高度貼圖
 * @param hm 高度圖（格點數、格子大小）
 */
function heightNodes(tex: THREE.DataTexture, hm: Heightmap) {
  const { textureLoad, ivec2, int, float, vec2, vec3, uv, clamp, select, positionLocal, normalize, vertexStage } = tsl;
  const cols = hm.cols;
  const rows = hm.rows;
  // 第幾個格點（UV 是 c / (cols - 1)、r / (rows - 1)）
  const cr = uv()
    .mul(vec2(cols - 1, rows - 1))
    .round();
  const c = int(cr.x);
  const r = int(cr.y);
  const at = (cc: unknown, rr: unknown) =>
    textureLoad(tex, ivec2(clamp(cc, int(0), int(cols - 1)), clamp(rr, int(0), int(rows - 1)))).r;
  const position = vec3(positionLocal.x, at(c, r), positionLocal.z);
  // 邊上的格點：用單邊的差（和 normalAt 一樣）
  const inX = c.greaterThan(int(0)).and(c.lessThan(int(cols - 1)));
  const inZ = r.greaterThan(int(0)).and(r.lessThan(int(rows - 1)));
  const dx = at(c.add(1), r)
    .sub(at(c.sub(1), r))
    .div(select(inX, float(2), float(1)).mul(hm.cellX));
  const dz = at(c, r.add(1))
    .sub(at(c, r.sub(1)))
    .div(select(inZ, float(2), float(1)).mul(hm.cellZ));
  const normal = vertexStage(normalize(vec3(dx.negate(), 1, dz.negate())));
  return { position, normal };
}

/** 射線（地形的區域座標） */
interface LocalRay {
  origin: THREE.Vector3;
  direction: THREE.Vector3;
}

/**
 * 射線和地形（高度圖）的交點：先算射線進出外框的範圍，沿著射線每半格走一步，跨過地面時用二分法找交點
 * @param hm 高度圖
 * @param ray 射線（地形的區域座標；方向是單位向量）
 * @param far 最遠距離
 * @returns 距離與交點；沒有打到時 null
 */
export function intersectTerrain(
  hm: Heightmap,
  ray: LocalRay,
  far = Number.POSITIVE_INFINITY,
): { distance: number; point: THREE.Vector3 } | null {
  const { origin: o, direction: d } = ray;
  const [lo, hi] = hm.range();
  const box = new THREE.Box3(
    new THREE.Vector3(-hm.sizeX / 2, lo - 0.01, -hm.sizeZ / 2),
    new THREE.Vector3(hm.sizeX / 2, hi + 0.01, hm.sizeZ / 2),
  );
  const r3 = new THREE.Ray(o, d);
  const enter = r3.intersectBox(box, new THREE.Vector3());
  if (!enter) return null;
  let t0 = enter.distanceTo(o);
  const step = Math.min(hm.cellX, hm.cellZ) * 0.5;
  const above = (t: number) => o.y + d.y * t - hm.sample(o.x + d.x * t, o.z + d.z * t);
  if (above(t0) < 0) return null; // 從地面下面看
  const end = Math.min(far, t0 + Math.hypot(hm.sizeX, hm.sizeZ, hi - lo) + step);
  for (let t1 = t0 + step; t1 <= end + step; t1 += step) {
    if (above(t1) <= 0) {
      let a = t0;
      let b = t1;
      for (let i = 0; i < 16; i++) {
        const m = (a + b) / 2;
        if (above(m) > 0) a = m;
        else b = m;
      }
      const x = o.x + d.x * b;
      const z = o.z + d.z * b;
      if (!hm.contains(x, z) || b > far) return null;
      return { distance: b, point: new THREE.Vector3(x, hm.sample(x, z), z) };
    }
    t0 = t1;
  }
  return null;
}

const _inv = new THREE.Matrix4();

/**
 * 地形網格的射線檢測（取代 three.js 的三角形檢測：網格是平的，高度在貼圖裡）
 * @param mesh 地形網格
 * @param heights 取得目前的高度圖
 */
export function terrainRaycast(mesh: THREE.Mesh, heights: () => Heightmap | null): THREE.Mesh['raycast'] {
  return (raycaster, intersects) => {
    const hm = heights();
    if (!hm) return;
    _inv.copy(mesh.matrixWorld).invert();
    const origin = raycaster.ray.origin.clone().applyMatrix4(_inv);
    const end = raycaster.ray.origin.clone().addScaledVector(raycaster.ray.direction, 1).applyMatrix4(_inv);
    const direction = end.sub(origin);
    const scale = direction.length(); // 區域座標每 1 單位 = 世界的 1 / scale
    direction.divideScalar(scale);
    const hit = intersectTerrain(hm, { origin, direction }, raycaster.far * scale);
    if (!hit) return;
    const point = hit.point.clone().applyMatrix4(mesh.matrixWorld);
    const distance = raycaster.ray.origin.distanceTo(point);
    if (distance < raycaster.near || distance > raycaster.far) return;
    const n = [0, 1, 0];
    hm.normal(hit.point.x, hit.point.z, n);
    const normal = new THREE.Vector3(n[0], n[1], n[2]);
    intersects.push({
      distance,
      point,
      object: mesh,
      face: { a: 0, b: 0, c: 0, normal, materialIndex: 0 },
      uv: new THREE.Vector2(hm.colOf(hit.point.x) / (hm.cols - 1), hm.rowOf(hit.point.z) / (hm.rows - 1)),
    });
  };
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
  /** 高度貼圖（頂點的高度、法線從這裡讀） */
  heights: THREE.DataTexture;
}

/**
 * 建立地形材質：每個像素依貼圖混合的權重，把各層的顏色（或貼圖 × 顏色）加起來
 * @param layers 貼圖層（最多 4 層）
 * @param splat 貼圖混合的貼圖（createSplatTexture）
 * @param textures 每層的貼圖（沒有貼圖的層是 null；貼圖要設定成重複）
 * @param heights 高度貼圖與高度圖（頂點的高度、法線從貼圖讀）
 */
export function createTerrainMaterial(
  layers: readonly TerrainLayerDef[],
  splat: THREE.DataTexture,
  textures: readonly (THREE.Texture | null)[],
  heights: { texture: THREE.DataTexture; heightmap: Heightmap },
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
  const hn = heightNodes(heights.texture, heights.heightmap);
  material.positionNode = hn.position;
  material.normalNode = tsl.transformNormalToView(hn.normal);
  material.name = 'terrain';
  return { material, colors, tiles, splat, heights: heights.texture };
}
