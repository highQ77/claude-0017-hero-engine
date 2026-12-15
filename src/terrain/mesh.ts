/**
 * 地形的網格與材質。
 * - 網格：每個格點一個頂點，每格兩個三角形（對角線和 Heightmap.sample 一致）。網格本身是平的（y = 0、不會變），
 *   高度放在一張浮點數的高度貼圖（直接用高度圖的資料），頂點著色器從貼圖讀高度、用相鄰格點的高度差算法線
 *   （和 Heightmap.normalAt 一樣）。編輯器畫筆刷時只把改到的那一塊上傳到高度貼圖（updateTerrainHeights），
 *   CPU 不用重算法線、更新頂點緩衝。陰影也用同樣的位置
 * - 點選（射線）：網格是平的，所以換成沿著射線在高度圖上找交點（intersectTerrain）
 * - 材質：貼圖混合（最多 4 層，每層顏色或貼圖乘上顏色、重複次數），用 TSL 寫在 MeshStandardNodeMaterial 上。
 *   貼圖從三個方向投影（triplanar）、依法線混合：平地從上往下，陡坡、懸崖用側面的投影，貼圖不會被拉長
 * 編輯器畫貼圖時只更新貼圖混合（updateSplatTexture）。
 */
import * as THREE from 'three';
import { surfaceAverage } from './surfaces';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { tsl } from '../render/tsl';
import type { ChannelMap } from './brushes';
import type { GridRect, Heightmap } from './heightmap';
import type { TerrainEdges, TerrainLayerDef, TerrainWaterDef } from './terrainFile';
import { takePrebuiltMesh, terrainMeshArrays } from './meshArrays';
import { gerstnerWaves, waterRippleTexture } from './waterWaves';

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
  // 裙邊（LOD 區塊的邊往下垂，蓋住粗細不同的區塊之間的縫）：整塊的網格沒有
  g.setAttribute('skirt', new THREE.BufferAttribute(new Float32Array(position.length / 3), 1));
  g.setIndex(new THREE.BufferAttribute(index, 1));
  fitBounds(g, hm);
  return g;
}

/** 每邊超過幾格時切成區塊、遠處用比較粗的網格（LOD） */
export const TERRAIN_LOD_MIN = 256;
/** 一個區塊幾格（每邊） */
export const TERRAIN_CHUNK = 64;
/** 每個區塊的細節層級：每隔幾個格點一個頂點 */
const LOD_STRIDES = [1, 2, 4, 8];

/**
 * 一個區塊、一種粗細的網格：格點 (c0..c1, r0..r1) 每隔 stride 一個頂點（最後一個一定包含），
 * 四邊多一圈往下垂的頂點（裙邊，skirt = 1）
 */
function chunkGeometry(
  hm: Heightmap,
  c0: number,
  c1: number,
  r0: number,
  r1: number,
  stride: number,
  center: { x: number; z: number },
) {
  const cs: number[] = [];
  for (let c = c0; c < c1; c += stride) cs.push(c);
  cs.push(c1);
  const rs: number[] = [];
  for (let r = r0; r < r1; r += stride) rs.push(r);
  rs.push(r1);
  const nx = cs.length;
  const nz = rs.length;
  const pos: number[] = [];
  const uvs: number[] = [];
  const skirt: number[] = [];
  const add = (c: number, r: number, k: number) => {
    // 相對區塊的中心（LOD 依區塊的位置和攝影機的距離換粗細）
    pos.push(hm.xOf(c) - center.x, 0, hm.zOf(r) - center.z);
    uvs.push(c / (hm.cols - 1), r / (hm.rows - 1));
    skirt.push(k);
    return skirt.length - 1;
  };
  for (const r of rs) for (const c of cs) add(c, r, 0);
  const idx: number[] = [];
  const at = (i: number, j: number) => j * nx + i;
  for (let j = 0; j < nz - 1; j++)
    for (let i = 0; i < nx - 1; i++) {
      const a = at(i, j);
      const b = at(i + 1, j);
      const d = at(i, j + 1);
      const e = at(i + 1, j + 1);
      idx.push(a, d, e, a, e, b);
    }
  // 裙邊：沿著四邊，邊上的頂點複製一份往下垂，和原本的邊連成一條帶子（兩面都有三角形）
  const edge = (list: number[]) => {
    const down = list.map((v) => add(cs[v % nx], rs[Math.floor(v / nx)], 1));
    for (let k = 0; k < list.length - 1; k++) {
      const a = list[k];
      const b = list[k + 1];
      const c = down[k];
      const d = down[k + 1];
      idx.push(a, c, d, a, d, b, a, d, c, a, b, d);
    }
  };
  edge(cs.map((_, i) => at(i, 0)));
  edge(cs.map((_, i) => at(i, nz - 1)));
  edge(rs.map((_, j) => at(0, j)));
  edge(rs.map((_, j) => at(nx - 1, j)));
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute(
    'normal',
    new THREE.Float32BufferAttribute(
      pos.map((_, k) => (k % 3 === 1 ? 1 : 0)),
      3,
    ),
  );
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setAttribute('skirt', new THREE.Float32BufferAttribute(skirt, 1));
  g.setIndex(idx);
  return g;
}

/**
 * 地形的繪製物件：小地形是一整塊網格；大地形（每邊超過 TERRAIN_LOD_MIN 格）是一個容器，
 * 底下每 TERRAIN_CHUNK 格一個區塊（THREE.LOD：近的每個格點一個頂點，遠的每 2、4、8 個格點一個），
 * 看不到的區塊不畫（視錐剔除）。區塊的邊有往下垂的裙邊，粗細不同的區塊之間不會有縫。
 * 所有區塊共用同一個材質（高度、法線從高度貼圖讀）
 * @param hm 高度圖
 * @param material 地形材質
 */
export function createTerrainObject(hm: Heightmap, material: THREE.Material): THREE.Mesh {
  if (Math.max(hm.cols, hm.rows) - 1 <= TERRAIN_LOD_MIN) return new THREE.Mesh(createTerrainGeometry(hm), material);
  // 容器：沒有三角形（射線、外框用），區塊是子物件
  const holder = new THREE.BufferGeometry();
  holder.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
  holder.userData.xz = [-hm.sizeX / 2, hm.sizeX / 2, -hm.sizeZ / 2, hm.sizeZ / 2];
  fitBounds(holder, hm);
  const root = new THREE.Mesh(holder, material);
  // 容器本身不畫（沒有三角形；畫的話地形材質會用沒有 uv、skirt 的幾何編譯一次）；子物件照常畫，射線照常打得到
  root.frustumCulled = true;
  root.intersectsFrustum = () => false;
  const chunks: THREE.Mesh[] = [];
  root.userData.terrainChunks = chunks;
  const chunkWorld = TERRAIN_CHUNK * Math.max(hm.cellX, hm.cellZ);
  for (let r0 = 0; r0 < hm.rows - 1; r0 += TERRAIN_CHUNK)
    for (let c0 = 0; c0 < hm.cols - 1; c0 += TERRAIN_CHUNK) {
      const c1 = Math.min(hm.cols - 1, c0 + TERRAIN_CHUNK);
      const r1 = Math.min(hm.rows - 1, r0 + TERRAIN_CHUNK);
      const lod = new THREE.LOD();
      lod.name = `terrain-chunk ${c0},${r0}`;
      const center = {
        x: (hm.xOf(c0) + hm.xOf(c1)) / 2,
        z: (hm.zOf(r0) + hm.zOf(r1)) / 2,
      };
      lod.position.set(center.x, 0, center.z);
      LOD_STRIDES.forEach((stride, k) => {
        const g = chunkGeometry(hm, c0, c1, r0, r1, stride, center);
        fitBounds(g, hm);
        const m = new THREE.Mesh(g, material);
        m.raycast = () => {}; // 射線由容器處理（在高度圖上找交點）
        chunks.push(m);
        // 第 k 層從 1.5 × 區塊大小 × 2^(k-1) 開始
        lod.addLevel(m, k === 0 ? 0 : chunkWorld * 1.5 * 2 ** (k - 1));
      });
      root.add(lod);
    }
  return root;
}

/** 地形物件（createTerrainObject）所有要畫的網格：整塊的網格本身，或每個區塊、每種粗細的網格 */
export function terrainMeshes(root: THREE.Mesh): THREE.Mesh[] {
  return (root.userData.terrainChunks as THREE.Mesh[] | undefined) ?? [root];
}

/**
 * 高度改了之後更新所有區塊的外框（視錐剔除用；y 用整塊的高度範圍）
 * @param root createTerrainObject 建立的物件
 * @param hm 高度圖
 */
export function fitTerrainBounds(root: THREE.Mesh, hm: Heightmap): void {
  fitBounds(root.geometry, hm);
  for (const m of terrainMeshes(root)) if (m !== root) fitBounds(m.geometry, hm);
}

/** 外框：x、z 是網格頂點的範圍（區塊只有自己那一塊），y 用整張高度圖的範圍（視錐剔除用） */
function fitBounds(g: THREE.BufferGeometry, hm: Heightmap): void {
  const [lo, hi] = hm.range();
  const box = g.boundingBox ?? new THREE.Box3();
  const p = g.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!g.userData.xz && p && p.count > 0) {
    let x0 = Number.POSITIVE_INFINITY;
    let x1 = Number.NEGATIVE_INFINITY;
    let z0 = Number.POSITIVE_INFINITY;
    let z1 = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < p.count; i++) {
      x0 = Math.min(x0, p.getX(i));
      x1 = Math.max(x1, p.getX(i));
      z0 = Math.min(z0, p.getZ(i));
      z1 = Math.max(z1, p.getZ(i));
    }
    g.userData.xz = [x0, x1, z0, z1];
  }
  const [x0, x1, z0, z1] = (g.userData.xz as number[] | undefined) ?? [
    -hm.sizeX / 2,
    hm.sizeX / 2,
    -hm.sizeZ / 2,
    hm.sizeZ / 2,
  ];
  // 裙邊往下垂：外框往下多一點
  box.min.set(x0, lo - skirtDepth(hm), z0);
  box.max.set(x1, hi, z1);
  g.boundingBox = box;
  g.boundingSphere = box.getBoundingSphere(g.boundingSphere ?? new THREE.Sphere());
}

/**
 * 邊外面一格的高度（4 列：左、右、上、下；寬是 max(cols, rows)）：有相鄰區塊的高度（edges）時用它，
 * 沒有時往外延伸（2 × 邊 − 裡面一格，算出來的法線和只用單邊的差一樣）
 * @param hm 高度圖
 * @param edges 地形檔案的 edges（切成區塊時存的）
 */
export function createEdgeTexture(hm: Heightmap, edges?: TerrainEdges | null): THREE.DataTexture {
  const w = Math.max(hm.cols, hm.rows);
  const tex = new THREE.DataTexture(new Float32Array(w * 4), w, 4, THREE.RedFormat, THREE.FloatType);
  tex.minFilter = tex.magFilter = THREE.NearestFilter;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.flipY = false;
  updateEdgeTexture(tex, hm, edges);
  return tex;
}

/**
 * 高度改了之後更新邊外面一格的高度（沒有相鄰區塊的邊跟著往外延伸）
 * @param tex createEdgeTexture 建立的
 * @param hm 高度圖
 * @param edges 地形檔案的 edges
 */
export function updateEdgeTexture(tex: THREE.DataTexture, hm: Heightmap, edges?: TerrainEdges | null): void {
  const w = tex.image.width as number;
  const d = tex.image.data as Float32Array;
  const { cols, rows } = hm;
  const side = (
    row: number,
    n: number,
    given: number[] | undefined,
    edge: (i: number) => number,
    inner: (i: number) => number,
  ) => {
    for (let i = 0; i < n; i++) d[row * w + i] = given?.length === n ? given[i] : 2 * edge(i) - inner(i);
  };
  side(
    0,
    rows,
    edges?.left,
    (r) => hm.at(0, r),
    (r) => hm.at(1, r),
  );
  side(
    1,
    rows,
    edges?.right,
    (r) => hm.at(cols - 1, r),
    (r) => hm.at(cols - 2, r),
  );
  side(
    2,
    cols,
    edges?.top,
    (c) => hm.at(c, 0),
    (c) => hm.at(c, 1),
  );
  side(
    3,
    cols,
    edges?.bottom,
    (c) => hm.at(c, rows - 1),
    (c) => hm.at(c, rows - 2),
  );
  tex.needsUpdate = true;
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

/** 依高度混合的預設強度（0：一般的淡入淡出，越大交界越依表面的高度） */
export const DEFAULT_HEIGHT_BLEND = 0.6;

/**
 * 地形網格的材質節點：位置的高度、法線都從高度貼圖讀（和 Heightmap.normalAt 一樣的算法）
 * @param tex 高度貼圖
 * @param hm 高度圖（格點數、格子大小）
 */
function heightNodes(
  base: { load(uv: unknown): { r: unknown } },
  hm: Heightmap,
  edges: { load(uv: unknown): { r: unknown } } | null = null,
) {
  const { ivec2, int, float, vec2, vec3, uv, clamp, select, positionLocal, normalize, vertexStage, attribute } = tsl;
  const cols = hm.cols;
  const rows = hm.rows;
  // 第幾個格點（UV 是 c / (cols - 1)、r / (rows - 1)）
  const cr = uv()
    .mul(vec2(cols - 1, rows - 1))
    .round();
  const c = int(cr.x);
  const r = int(cr.y);
  const at = (cc: unknown, rr: unknown) =>
    base.load(ivec2(clamp(cc, int(0), int(cols - 1)), clamp(rr, int(0), int(rows - 1)))).r as ReturnType<typeof float>;
  // 裙邊的頂點往下垂（LOD 區塊之間的縫被它蓋住）
  const skirt = attribute('skirt', 'float');
  const position = vec3(positionLocal.x, at(c, r).sub(skirt.mul(skirtDepth(hm))), positionLocal.z);
  let dx: ReturnType<typeof float>;
  let dz: ReturnType<typeof float>;
  if (edges) {
    // 有邊外面一格的高度（相鄰區塊的，沒有時是往外延伸的）：每一點都用兩邊的差，區塊的接縫光影接得上
    const edge = (side: number, i: unknown) =>
      edges.load(ivec2(clamp(i, int(0), int(Math.max(cols, rows) - 1)), int(side))).r as ReturnType<typeof float>;
    const left = select(c.equal(int(0)), edge(0, r), at(c.sub(1), r));
    const right = select(c.equal(int(cols - 1)), edge(1, r), at(c.add(1), r));
    const top = select(r.equal(int(0)), edge(2, c), at(c, r.sub(1)));
    const bottom = select(r.equal(int(rows - 1)), edge(3, c), at(c, r.add(1)));
    dx = right.sub(left).div(2 * hm.cellX);
    dz = bottom.sub(top).div(2 * hm.cellZ);
  } else {
    // 邊上的格點：用單邊的差（和 normalAt 一樣）
    const inX = c.greaterThan(int(0)).and(c.lessThan(int(cols - 1)));
    const inZ = r.greaterThan(int(0)).and(r.lessThan(int(rows - 1)));
    dx = at(c.add(1), r)
      .sub(at(c.sub(1), r))
      .div(select(inX, float(2), float(1)).mul(hm.cellX));
    dz = at(c, r.add(1))
      .sub(at(c, r.sub(1)))
      .div(select(inZ, float(2), float(1)).mul(hm.cellZ));
  }
  const normal = vertexStage(normalize(vec3(dx.negate(), 1, dz.negate())));
  // 片段著色器用的高度（側面投影貼圖的縱向座標；不含裙邊往下垂的部分）
  const height = vertexStage(at(c, r));
  return { position, normal, height };
}

/** 裙邊往下垂多深：最粗的網格（每 8 格一個頂點）可能差的高度，至少 1 公尺 */
function skirtDepth(hm: Heightmap): number {
  const [lo, hi] = hm.range();
  return Math.max(1, Math.min(hi - lo, 8 * Math.max(hm.cellX, hm.cellZ)));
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
  const hit = intersectWithin(hm, ray, far, cachedRange(hm, false));
  // 快取的範圍可能舊了（剛畫高的山）：從地面下面開始時用最新的範圍再試一次
  if (hit !== BELOW) return hit;
  const again = intersectWithin(hm, ray, far, cachedRange(hm, true));
  return again === BELOW ? null : again;
}

const BELOW = Symbol('below');
/** 高度範圍的快取：滑鼠每次移動都要點選，每次掃整張高度圖（1025² 是一百萬個點）太慢 */
const ranges = new WeakMap<Heightmap, { lo: number; hi: number; at: number }>();

/** 高度範圍（最多 0.3 秒前算的，上下多留一點；fresh 時重新算） */
function cachedRange(hm: Heightmap, fresh: boolean): [number, number] {
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  let c = ranges.get(hm);
  if (fresh || !c || now - c.at > 300) {
    const [lo, hi] = hm.range();
    c = { lo, hi, at: now };
    ranges.set(hm, c);
  }
  if (fresh) return [c.lo, c.hi];
  const margin = (c.hi - c.lo) * 0.1 + 1;
  return [c.lo - margin, c.hi + margin];
}

function intersectWithin(
  hm: Heightmap,
  ray: LocalRay,
  far: number,
  [lo, hi]: [number, number],
): { distance: number; point: THREE.Vector3 } | null | typeof BELOW {
  const { origin: o, direction: d } = ray;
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
  if (above(t0) < 0) return BELOW; // 從地面下面看（或範圍舊了）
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
 * @param holes 取得目前的洞（打到洞裡時不算）
 */
export function terrainRaycast(
  mesh: THREE.Mesh,
  heights: () => Heightmap | null,
  holes: () => {
    sample(x: number, z: number, channel: number): number;
  } | null = () => null,
): THREE.Mesh['raycast'] {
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
    if ((holes()?.sample(hit.point.x, hit.point.z, 0) ?? 0) >= 0.5) return;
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
  /** 第 5～8 層的貼圖混合（4 層以內時 null） */
  splat2: THREE.DataTexture | null;
  /** 洞（沒有洞時 null；第一個通道 ≥ 0.5 的地方不畫） */
  holes: THREE.DataTexture | null;
  /** 洞的貼圖節點（有洞時；換 value 就換貼圖，不用重新編譯著色器） */
  holesNode: {
    /** 現在用的洞貼圖 */
    value: THREE.Texture;
  } | null;
  /** 高度貼圖（頂點的高度、法線從這裡讀） */
  heights: THREE.DataTexture;
  /** 邊外面一格的高度（createEdgeTexture；有給時） */
  edges: THREE.DataTexture | null;
  /** 著色器讀高度的貼圖節點（GPU 筆刷畫的時候把 value 換成 GPU 上的那一張） */
  heightNode: HeightNode;
  /** 疊加顯示（編輯器用；改了馬上生效）：見 setTerrainOverlay */
  overlay: TerrainOverlayUniforms;
}

/** 疊加顯示的種類：none 不顯示、slope 坡度（綠→黃→紅）、contour 等高線、walkable 能走（綠）與不能走（紅） */
export type TerrainOverlayMode = 'none' | 'slope' | 'contour' | 'walkable' | 'diff';

/** 疊加顯示的設定 */
export interface TerrainOverlay {
  /** 種類 */
  mode: TerrainOverlayMode;
  /** walkable：最大坡度（度），slope：這個坡度顯示成紅色 */
  maxSlope?: number;
  /** contour：等高線的間距（公尺）；diff：差這麼多公尺時顏色最深 */
  step?: number;
  /** walkable：水位（比這個低的地方不能走；沒有水時省略） */
  water?: number;
  /** walkable：每個格點的水位（湖；和高度圖一樣大的單色浮點貼圖，見 createWaterLevelMap；沒有湖時省略） */
  waterMap?: THREE.DataTexture | null;
  /** diff：比較的高度（每個格點，見 createWaterLevelMap；高的地方紅、低的地方藍） */
  baseMap?: THREE.DataTexture | null;
}

/**
 * 每個格點的水位貼圖（疊加「能不能走」用）：level(x, z) 回傳那一點的水位，沒有水時 null
 * @param hm 高度圖（格點的位置）
 * @param level 水位
 */
export function createWaterLevelMap(hm: Heightmap, level: (x: number, z: number) => number | null): THREE.DataTexture {
  const out = new Float32Array(hm.cols * hm.rows);
  for (let r = 0; r < hm.rows; r++)
    for (let c = 0; c < hm.cols; c++) out[r * hm.cols + c] = level(hm.xOf(c), hm.zOf(r)) ?? -1e9;
  const t = new THREE.DataTexture(out, hm.cols, hm.rows, THREE.RedFormat, THREE.FloatType);
  t.magFilter = t.minFilter = THREE.NearestFilter;
  t.needsUpdate = true;
  return t;
}

/** 沒有湖時的水位貼圖（1×1，很低） */
const NO_WATER_MAP = (() => {
  const t = new THREE.DataTexture(new Float32Array([-1e9]), 1, 1, THREE.RedFormat, THREE.FloatType);
  t.needsUpdate = true;
  return t;
})();

const OVERLAY_MODES: TerrainOverlayMode[] = ['none', 'slope', 'contour', 'walkable', 'diff'];

/** 疊加顯示的 uniform（setTerrainOverlay 設定） */
export interface TerrainOverlayUniforms {
  /** 顯示什麼（0 不疊加、1 坡度、2 等高線、3 能不能走、4 高度差） */
  mode: {
    /** 數值 */
    value: number;
  };
  /** 能走的最大坡度（度） */
  maxSlope: {
    /** 數值 */
    value: number;
  };
  /** 等高線的間距（公尺） */
  step: {
    /** 數值 */
    value: number;
  };
  /** 水位（能不能走：水面下不能走；沒有水時很低） */
  water: {
    /** 數值 */
    value: number;
  };
  /** 每個格點的水位（湖）；高度差時是比較的高度 */
  waterMap: {
    /** 貼圖 */
    value: THREE.Texture;
  };
  /** 水位貼圖的大小（格點數） */
  waterMapSize: {
    /** 數值 */
    value: THREE.Vector2;
  };
}

/**
 * 設定地形的疊加顯示（馬上生效，不用重建材質）
 * @param m 地形材質
 * @param overlay 設定
 */
export function setTerrainOverlay(m: TerrainMaterial, overlay: TerrainOverlay): void {
  m.overlay.mode.value = Math.max(0, OVERLAY_MODES.indexOf(overlay.mode));
  m.overlay.maxSlope.value = overlay.maxSlope ?? 35;
  m.overlay.step.value = Math.max(0.01, overlay.step ?? 2);
  m.overlay.water.value = overlay.water ?? -1e9;
  const map = (overlay.mode === 'diff' ? overlay.baseMap : overlay.waterMap) ?? NO_WATER_MAP;
  m.overlay.waterMap.value = map;
  m.overlay.waterMapSize.value.set(map.image.width as number, map.image.height as number);
}

/** 讀高度的貼圖節點（地形、水面共用；value 可以換） */
export interface HeightNode {
  /** 現在讀的貼圖（GPU 筆刷畫的時候換成 GPU 上的那一張） */
  value: THREE.Texture;
  /**
   * 讀一個格點（不內插）
   * @param uv 格點的座標（ivec2）
   */
  load(uv: unknown): { r: unknown };
}

/**
 * 讀高度的貼圖節點（地形、水面共用同一個，GPU 筆刷換它的 value 時兩個都跟著換）
 * @param tex 高度貼圖
 */
export function heightTextureNode(tex: THREE.Texture): HeightNode {
  return tsl.texture(tex) as HeightNode;
}

/**
 * 建立地形材質：每個像素依貼圖混合的權重，把各層的顏色（或貼圖 × 顏色）加起來
 * @param layers 貼圖層（最多 4 層）
 * @param splat 貼圖混合的貼圖（createSplatTexture）
 * @param textures 每層的貼圖（沒有貼圖的層是 null；貼圖要設定成重複）
 * @param heights 高度貼圖與高度圖（頂點的高度、法線從貼圖讀）
 * @param splat2 第 5～8 層的貼圖混合（超過 4 層時）
 * @param holes 洞（createSplatTexture 建立；沒有洞時省略）
 */
export function createTerrainMaterial(
  layers: readonly TerrainLayerDef[],
  splat: THREE.DataTexture,
  textures: readonly (THREE.Texture | null)[],
  heights: {
    texture: THREE.DataTexture;
    heightmap: Heightmap;
    node?: HeightNode;
    edges?: THREE.DataTexture | null;
  },
  splat2: THREE.DataTexture | null = null,
  holes: THREE.DataTexture | null = null,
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
  if (splat2) {
    const s2 = texture(splat2, sUv);
    weights.push(s2.x, s2.y, s2.z, s2.w);
  }
  const colors: THREE.Color[] = [];
  const tiles: { value: number }[] = [];
  const hm = heights.heightmap;
  const { mix, mx_noise_float, luminance, clamp } = tsl;
  // 大範圍的色差（幾十公尺一塊亮暗）：遠看不會一格一格重複
  const world = uv().mul(vec2(hm.sizeX, hm.sizeZ));
  const macro = mx_noise_float(world.mul(0.025)).mul(0.5).add(0.5);
  const detail = mx_noise_float(world.mul(0.11)).mul(0.5).add(0.5);
  const heightNode = heights.node ?? heightTextureNode(heights.texture);
  const hn = heightNodes(heightNode, hm, heights.edges ? (texture(heights.edges) as unknown as HeightNode) : null);
  // 三個方向投影貼圖（triplanar）的權重：平地只用從上往下的投影；陡坡、懸崖改用側面的投影，貼圖不會被拉長
  const { abs, pow } = tsl;
  const an = pow(abs(hn.normal), vec3(4, 4, 4));
  const tw = an.div(max(an.x.add(an.y).add(an.z), float(1e-4)));
  // 每一層：顏色、表面的高度（地表貼圖的 A；圖片用亮度）、依高度混合的強度
  const layerColors: unknown[] = [];
  const values: ReturnType<typeof float>[] = [];
  layers.slice(0, weights.length).forEach((layer, i) => {
    const color = new THREE.Color(layer.color);
    colors.push(color);
    const cu = uniform(color);
    const tu = uniform(layer.tile);
    tiles.push(tu);
    const tex = textures[i];
    let c: ReturnType<typeof vec3>;
    let hgt: ReturnType<typeof float>;
    if (tex) {
      const tuv = uv().mul(tu);
      // 從上往下：兩個尺度取樣、依雜訊混合，重複的花紋被打散
      const near = texture(tex, tuv);
      const far = texture(tex, tuv.mul(0.31).add(vec2(0.37, 0.71)));
      const top = mix(near, far, detail.mul(0.6));
      // 側面：沿著 X（用 z、高度）、沿著 Z（用 x、高度）投影，每公尺的重複次數和上面一樣；
      // 和上面一樣兩個尺度混合（懸崖很大一面時，只有一個尺度的重複花紋很明顯）
      const side = hn.height.mul(tu);
      const sideUvX = vec2(tuv.y, side.div(hm.sizeZ));
      const sideUvZ = vec2(tuv.x, side.div(hm.sizeX));
      const sideMix = (p: ReturnType<typeof vec2>) =>
        mix(texture(tex, p), texture(tex, p.mul(0.31).add(vec2(0.61, 0.23))), detail.mul(0.6));
      const sideX = sideMix(sideUvX);
      const sideZ = sideMix(sideUvZ);
      const sample = top.mul(tw.y).add(sideX.mul(tw.x)).add(sideZ.mul(tw.z));
      // 地表：貼圖 × 顏色 ÷ 平均（顏色就是整體的顏色，明暗細節保留）；圖片、只用顏色：貼圖 × 顏色
      const avg = layer.surface && !layer.texture ? surfaceAverage(layer.surface, layer.surfaceSeed ?? 1).linear : null;
      c = (avg ? sample.rgb.mul(cu).div(vec3(...avg.map((v) => Math.max(v, 1e-3)))) : sample.rgb.mul(cu)) as ReturnType<
        typeof vec3
      >;
      // 程式產生的貼圖（地表、只用顏色的雜訊）A 是高度；專案的圖片用亮度
      hgt = (layer.texture ? luminance(sample.rgb) : sample.a) as ReturnType<typeof float>;
    } else {
      c = cu as unknown as ReturnType<typeof vec3>;
      hgt = float(0.5);
    }
    layerColors.push(c);
    // 依高度混合：權重加上表面的高度 × 強度，高的先冒出來（石頭從草縫裡露出）
    values.push(weights[i].add(hgt.mul(layer.heightBlend ?? DEFAULT_HEIGHT_BLEND)) as ReturnType<typeof float>);
  });
  let top = values[0];
  for (const v of values.slice(1)) top = max(top, v);
  const edge = top.sub(0.18);
  let sum = vec3(0, 0, 0);
  let total = float(0);
  values.forEach((v, i) => {
    const b = max(v.sub(edge), float(0));
    sum = sum.add((layerColors[i] as ReturnType<typeof vec3>).mul(b));
    total = total.add(b);
  });
  const blended = sum.div(max(total, float(1e-4))).mul(clamp(macro.mul(0.24).add(0.88), 0.7, 1.2));
  const material = new MeshStandardNodeMaterial({
    roughness: 0.95,
    metalness: 0,
  });
  // 疊加顯示（編輯器）：坡度、等高線、能不能走
  const overlayMode = uniform(0, 'int');
  const overlay: TerrainOverlayUniforms = {
    mode: overlayMode,
    maxSlope: uniform(35),
    step: uniform(2),
    water: uniform(-1e9),
    waterMap: texture(NO_WATER_MAP) as unknown as { value: THREE.Texture },
    waterMapSize: uniform(new THREE.Vector2(1, 1)),
  };
  const { acos, fwidth, select, smoothstep } = tsl;
  const slopeDeg = acos(clamp(hn.normal.y, 0, 1)).mul(180 / Math.PI);
  const ov = overlay as unknown as Record<'maxSlope' | 'step' | 'water', ReturnType<typeof float>>;
  const slopeT = clamp(slopeDeg.div(max(ov.maxSlope, float(1))), 0, 1);
  const slopeColor = mix(
    mix(vec3(0.15, 0.75, 0.2), vec3(0.95, 0.85, 0.1), clamp(slopeT.mul(2), 0, 1)),
    vec3(0.9, 0.12, 0.08),
    clamp(slopeT.mul(2).sub(1), 0, 1),
  );
  const hs = hn.height.div(ov.step);
  // 等高線：每 step 公尺一條細線（螢幕上大約 1.5 像素寬），每 5 條粗一點
  const line = (v: ReturnType<typeof float>, width: number) =>
    float(1).sub(smoothstep(0, width, abs(v.sub(v.round())).div(max(fwidth(v), float(1e-5)))));
  const contour = max(line(hs, 1.5), line(hs.div(5), 2.5));
  // 這一點的水位：水面與湖（水位貼圖，格點的中心對齊地形的邊）裡高的那個
  const wSize = overlay.waterMapSize as unknown as ReturnType<typeof vec2>;
  const wUv = uv().mul(wSize.sub(1).div(wSize)).add(vec2(0.5).div(wSize));
  const lakeLevel = (overlay.waterMap as unknown as ReturnType<typeof texture>).sample(wUv).x;
  const walk = slopeDeg.lessThanEqual(ov.maxSlope).and(hn.height.greaterThanEqual(max(ov.water, lakeLevel)));
  const walkColor = select(walk, vec3(0.2, 0.85, 0.3), vec3(0.95, 0.15, 0.1));
  // 高度差：比較的高度（存檔的版本）比現在低的地方紅、高的地方藍，差 step 公尺最深；沒變的地方原色
  const dT = clamp(hn.height.sub(lakeLevel).div(ov.step), -1, 1);
  const diffColor = select(dT.greaterThan(0), vec3(0.95, 0.2, 0.1), vec3(0.15, 0.35, 0.95));
  const diffMix = select(lakeLevel.lessThan(-1e8), float(0), smoothstep(0.02, 1, abs(dT)).mul(0.8));
  const m = overlayMode;
  material.colorNode = select(
    m.equal(1),
    mix(blended, slopeColor, 0.55),
    select(
      m.equal(2),
      mix(blended, vec3(0.05, 0.05, 0.05), contour.mul(0.85)),
      select(
        m.equal(3),
        mix(blended, walkColor, 0.45),
        select(m.equal(4), mix(blended.mul(0.85), diffColor, diffMix), blended),
      ),
    ),
  );
  material.positionNode = hn.position;
  material.normalNode = tsl.transformNormalToView(hn.normal);
  // 洞：那裡不畫（陰影也一樣）
  const holesNode = holes ? texture(holes, sUv) : null;
  if (holesNode) {
    material.maskNode = holesNode.x.lessThan(0.5);
    // 洞的邊緣：越靠近洞越暗（像洞口的陰影，不是一刀切開的邊）
    const rim = mix(float(1), float(0.3), smoothstep(0.2, 0.5, holesNode.x));
    material.colorNode = (material.colorNode as ReturnType<typeof vec3>).mul(rim);
  }
  material.name = 'terrain';
  return {
    material,
    colors,
    tiles,
    splat,
    splat2,
    holes,
    holesNode: holesNode as unknown as { value: THREE.Texture } | null,
    heights: heights.texture,
    edges: heights.edges ?? null,
    heightNode,
    overlay,
  };
}

/**
 * 水面：一片水平的網格放在水位，顏色依水深（水位減地面的高度，從高度貼圖算，不用深度緩衝）
 * 從淺水漸變到深水、越深越不透明。波紋是程式產生的法線貼圖（兩種大小往不同方向捲動，加上陣風：有的地方強、有的地方平靜）；
 * 岸邊的浪花一波一波往岸上推（被雜訊打散）。swell 大於 0 時水面真的起伏：幾組隨機的 Gerstner 波
 * （方向集中在風向 wind、速度照深水的色散關係，波峰尖、波谷寬，尖的波峰有白浪；淺水的地方變小，不會淹上岸）。
 * 同一個 seed 同樣的海；斜著看時反射天空的顏色（菲涅耳）。見 waterWaves.ts
 * 改了高度（筆刷）水深跟著變，不用重建
 * @param water 水面的設定
 * @param heights 地形的高度貼圖與高度圖
 * @param rect 只畫這個範圍 [x0, z0, x1, z1]（地形的區域座標；湖、池塘）；不給時整塊地形
 * @param quads 只畫這些長方形（有形狀的湖：lakeQuads）；給了時 rect 只用來裁切
 */
export function createWaterMesh(
  water: TerrainWaterDef,
  heights: {
    texture: THREE.DataTexture;
    heightmap: Heightmap;
    node?: HeightNode;
  },
  rect?: readonly [number, number, number, number] | null,
  quads?: readonly (readonly [number, number, number, number])[] | null,
): THREE.Mesh {
  const hm = heights.heightmap;
  const base = heights.node ?? heightTextureNode(heights.texture);
  const {
    ivec2,
    int,
    float,
    vec3,
    clamp,
    mix,
    smoothstep,
    positionLocal,
    normalize,
    cos,
    sin,
    time,
    transformNormalToView,
    uniform,
    positionWorld,
    cameraPosition,
    dot,
    pow,
    max,
    positionGeometry,
    texture,
    vec2,
  } = tsl;
  const cols = hm.cols;
  const rows = hm.rows;
  // 地面的高度：這一點周圍四個格點雙線性內插（和 Heightmap.sample 差不多）
  // （用網格原本的位置：海浪會把頂點前後移動）
  const fc = clamp(positionGeometry.x.add(hm.sizeX / 2).div(hm.cellX), 0, cols - 1);
  const fr = clamp(positionGeometry.z.add(hm.sizeZ / 2).div(hm.cellZ), 0, rows - 1);
  const c0 = int(fc.floor());
  const r0 = int(fr.floor());
  const c1 = int(clamp(fc.floor().add(1), 0, cols - 1));
  const r1 = int(clamp(fr.floor().add(1), 0, rows - 1));
  const at = (c: unknown, r: unknown) => base.load(ivec2(c, r)).r as ReturnType<typeof float>;
  const u = fc.fract();
  const v = fr.fract();
  const ground = mix(mix(at(c0, r0), at(c1, r0), u), mix(at(c0, r1), at(c1, r1), u), v);
  const level = uniform(water.level);
  const P = positionGeometry; // 水面網格原本的位置（地形的區域座標；海浪的移動不算）
  const seed = water.seed ?? 1;
  const wind = water.wind ?? 30;
  // 海浪：幾組隨機的 Gerstner 波（waterWaves.ts），水深 2 公尺以內慢慢變小
  const swell = water.swell ?? 0;
  const calm = smoothstep(0, 2, level.sub(ground));
  let wave = float(0);
  let shiftX = float(0);
  let shiftZ = float(0);
  let wdx = float(0);
  let wdz = float(0);
  // 水面被擠壓的程度（Jacobian 的近似）：小於 1 的地方是尖的波峰，會有白浪
  let squeeze = float(0);
  for (const w of gerstnerWaves(swell, wind, seed)) {
    const phase = P.x
      .mul(w.k * w.dirX)
      .add(P.z.mul(w.k * w.dirZ))
      .sub(time.mul(w.omega))
      .add(w.phase);
    const s = sin(phase);
    const c = cos(phase);
    wave = wave.add(s.mul(w.amplitude));
    shiftX = shiftX.add(c.mul(w.steepness * w.amplitude * w.dirX));
    shiftZ = shiftZ.add(c.mul(w.steepness * w.amplitude * w.dirZ));
    const ka = c.mul(w.k * w.amplitude);
    wdx = wdx.add(ka.mul(w.dirX));
    wdz = wdz.add(ka.mul(w.dirZ));
    squeeze = squeeze.add(s.mul(w.steepness * w.k * w.amplitude));
  }
  wave = wave.mul(calm);
  const baseDepth = level.sub(ground);
  const depth = level.add(wave).sub(ground);
  const t = clamp(depth.div(water.depth), 0, 1);
  const shallow = uniform(new THREE.Color(water.color));
  const deep = uniform(new THREE.Color(water.deepColor));
  // 波紋：程式產生的法線貼圖，兩種大小往不同方向捲動（大的順著風、小的斜著），疊起來看不出重複；
  // 再用很大的尺度當陣風：有的地方波紋強、有的地方平靜
  const ripple = waterRippleTexture(seed);
  const flow = (sx: number, sz: number, speed: number, angle: number) => {
    const a = (angle * Math.PI) / 180;
    return vec2(P.x.div(sx), P.z.div(sz)).add(vec2(time.mul(speed * Math.cos(a)), time.mul(speed * Math.sin(a))));
  };
  const ripA = texture(ripple, flow(11, 11, 0.045, wind));
  const ripB = texture(ripple, flow(4.3, 4.3, 0.09, wind + 70));
  const gust = texture(ripple, flow(97, 97, 0.006, wind)).b;
  // 遠的地方波紋變弱（太細的波紋在遠處會變成一條一條反光的線）
  const far = float(1).div(cameraPosition.sub(positionWorld).length().div(45).add(1));
  const strength = mix(float(0.3), float(1.3), smoothstep(0.25, 0.75, gust))
    .mul(water.waves * 0.45)
    .mul(far.mul(0.75).add(0.25));
  const slope = ripA.xy.mul(2).sub(1).add(ripB.xy.mul(2).sub(1).mul(0.55)).mul(strength);
  // 浪花：岸邊一波一波往岸上推（水深的等高線往淺的地方移動，被雜訊打散），最靠岸的一圈一直是白的；
  // 有海浪時波峰（被擠壓的地方）有白浪
  const lively = Math.min(1, water.waves + swell);
  const breakup = texture(ripple, flow(2.7, 2.7, 0.05, wind + 20)).b;
  const bands = sin(baseDepth.mul(5).sub(time.mul(1.3)).add(gust.mul(6)))
    .mul(0.5)
    .add(0.5);
  const shore = smoothstep(0.7, 0.98, bands)
    .mul(float(1).sub(smoothstep(0.1, 1.2, baseDepth)))
    .mul(lively);
  const edge = float(1)
    .sub(smoothstep(0, 0.25, depth))
    .mul(smoothstep(-0.05, 0.02, depth));
  const crest = smoothstep(0.55, 0.75, squeeze).mul(calm);
  const foamMask = max(edge, max(shore.mul(0.85), crest.mul(0.9)));
  const foam = clamp(foamMask.sub(float(1).sub(breakup).mul(0.75)).mul(2.6), 0, 1).max(edge.mul(0.55));
  // 顏色：淺水到深水；波峰透光、亮一點（水的次表面散射的感覺）
  const lift = clamp(wave.div(Math.max(0.01, swell)), 0, 1).mul(0.12);
  const color = mix(shallow, deep, t)
    .mul(float(1).add(lift))
    .add(vec3(0.85, 0.9, 0.95).mul(foam).mul(0.65));
  // 延伸到地形外面時：外面沒有海底，透過去是背景，接近地形的邊（最後 15 公尺）慢慢變成不透明，看不出接縫
  const outside =
    (water.extend ?? 0) > 0 && !rect && !quads
      ? smoothstep(-15, 0, max(P.x.abs().sub(hm.sizeX / 2), P.z.abs().sub(hm.sizeZ / 2)))
      : float(0);
  const alpha = clamp(mix(float(0.25), float(water.opacity), t.sqrt()).add(foam.mul(0.5)).add(outside), 0, 1);
  const normal = normalize(
    vec3(
      slope.x.add(wdx.mul(calm)).negate(),
      float(1).sub(squeeze.mul(calm).mul(0.5)),
      slope.y.add(wdz.mul(calm)).negate(),
    ),
  );
  // 反射天空：越斜著看越像天空的顏色、越不透明（菲涅耳）
  const reflection = water.reflection ?? 0.6;
  const sky = uniform(new THREE.Color(water.sky ?? '#9cc7f0'));
  const view = normalize(cameraPosition.sub(positionWorld));
  const fresnel = pow(float(1).sub(clamp(dot(normal, view), 0, 1)), 4)
    .mul(reflection)
    .mul(float(1).sub(foam));
  const material = new MeshStandardNodeMaterial({
    transparent: true,
    depthWrite: false,
    roughness: 0.04,
    metalness: 0,
  });
  material.colorNode = mix(color, sky, fresnel);
  material.opacityNode = clamp(max(alpha, fresnel), 0, 1);
  // 浪花是粗糙的（不反光）
  material.roughnessNode = mix(float(0.04), float(0.85), foam);
  material.normalNode = transformNormalToView(normal);
  if (swell > 0) material.positionNode = positionLocal.add(vec3(shiftX.mul(calm), wave, shiftZ.mul(calm)));
  // 從水面下往上看也看得到水面
  if (water.underwater !== false) material.side = THREE.DoubleSide;
  material.name = 'water';
  // 有海浪時水面要分成小格子才能起伏（每 2 公尺左右一格，最多 256 × 256）
  const seg = (n: number) => (swell > 0 ? Math.max(1, Math.min(256, Math.ceil(n / 2))) : 1);
  // 湖：範圍裁到地形裡（網格的頂點就是地形的區域座標，著色器用它找地面的高度）
  // 整塊地形的水面（海）可以延伸到地形外面（extend 公尺）：外面的地面高度照地形邊緣（著色器把座標夾在地形裡）
  const out = rect || quads ? 0 : Math.max(0, water.extend ?? 0);
  const x0 = rect ? Math.max(-hm.sizeX / 2, rect[0]) : -hm.sizeX / 2 - out;
  const z0 = rect ? Math.max(-hm.sizeZ / 2, rect[1]) : -hm.sizeZ / 2 - out;
  const x1 = rect ? Math.min(hm.sizeX / 2, rect[2]) : hm.sizeX / 2 + out;
  const z1 = rect ? Math.min(hm.sizeZ / 2, rect[3]) : hm.sizeZ / 2 + out;
  const w = Math.max(0.01, x1 - x0);
  const d = Math.max(0.01, z1 - z0);
  let geometry: THREE.BufferGeometry;
  if (quads) {
    // 有形狀的湖：每個長方形兩個三角形（朝上）
    const pos: number[] = [];
    for (const q of quads) {
      const a = Math.max(x0, q[0]);
      const b = Math.max(z0, q[1]);
      const c = Math.min(x1, q[2]);
      const e = Math.min(z1, q[3]);
      if (a >= c || b >= e) continue;
      pos.push(a, 0, b, a, 0, e, c, 0, e, a, 0, b, c, 0, e, c, 0, b);
    }
    geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const n = pos.length / 3;
    geometry.setAttribute(
      'normal',
      new THREE.Float32BufferAttribute(
        new Float32Array(n * 3).map((_, i) => (i % 3 === 1 ? 1 : 0)),
        3,
      ),
    );
    geometry.setAttribute(
      'uv',
      new THREE.Float32BufferAttribute(
        pos.flatMap((v, i) =>
          i % 3 === 0 ? [(v + hm.sizeX / 2) / hm.sizeX] : i % 3 === 2 ? [(v + hm.sizeZ / 2) / hm.sizeZ] : [],
        ),
        2,
      ),
    );
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
  } else {
    geometry = new THREE.PlaneGeometry(w, d, seg(w), seg(d));
    geometry.rotateX(-Math.PI / 2);
    geometry.translate((x0 + x1) / 2, 0, (z0 + z1) / 2);
  }
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'water';
  mesh.position.y = water.level;
  mesh.renderOrder = 1; // 地形之後（透明）
  mesh.receiveShadow = true;
  mesh.raycast = () => {}; // 點選穿過水面打到地面
  // 編輯器即時調整：水位、顏色（不用重建著色器）
  mesh.userData.water = { level, shallow, deep, sky };
  return mesh;
}

/**
 * 即時改水面的水位、顏色（地形編輯器拖拉滑桿時）；深度、不透明度、波紋要重建水面
 * @param mesh createWaterMesh 建立的水面
 * @param water 新的設定
 */
export function updateWaterMesh(mesh: THREE.Mesh, water: TerrainWaterDef): void {
  const u = mesh.userData.water as
    | {
        level: { value: number };
        shallow: { value: THREE.Color };
        deep: { value: THREE.Color };
        sky?: { value: THREE.Color };
      }
    | undefined;
  if (!u) return;
  u.level.value = water.level;
  u.shallow.value.set(water.color);
  u.deep.value.set(water.deepColor);
  u.sky?.value.set(water.sky ?? '#9cc7f0');
  mesh.position.y = water.level;
}
