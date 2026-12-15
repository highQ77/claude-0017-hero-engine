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
import { MeshPhysicalNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu';
import { foliageAtlas } from './foliageAtlas';
import { type FoliageSurface, SHAPE_SURFACES, SURFACE_STYLE, foliageSurfaceTexture } from './foliageSurfaces';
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

type Node = ReturnType<typeof tsl.float>;

/** 一種表面取樣的結果（零件座標）：擾動過的法線、高度（0 凹～1 凸）、粗糙度 */
interface SurfaceSample {
  normal: Node;
  height: Node;
  roughness: Node;
}

/** 圓管零件：照 tubeUv 貼，法線貼圖的切線座標由沿著中心線的方向（axis）與法線算出來 */
function tubeSurface(kind: FoliageSurface, n: Node): SurfaceSample {
  const { attribute, texture, normalize, cross, dot } = tsl;
  const t = texture(foliageSurfaceTexture(kind), attribute('tubeUv', 'vec2'));
  const g = t.xy.mul(2).sub(1).mul(SURFACE_STYLE[kind].normal);
  const axis = attribute('axis', 'vec3');
  const b = normalize(axis.sub(n.mul(dot(axis, n))));
  const tn = cross(b, n);
  return { normal: normalize(n.add(tn.mul(g.x)).add(b.mul(g.y))), height: t.z, roughness: t.w };
}

/** 其他實心零件：三向投影（照法線的方向混合 x、y、z 三個平面的投影），法線用 UDN 混合 */
function triplanarSurface(kind: FoliageSurface, n: Node): SurfaceSample {
  const { texture, positionGeometry, abs, pow, normalize, vec3 } = tsl;
  const style = SURFACE_STYLE[kind];
  const map = foliageSurfaceTexture(kind);
  const p = positionGeometry.mul(style.scale);
  const w0 = pow(abs(n), vec3(4, 4, 4));
  const w = w0.div(w0.x.add(w0.y).add(w0.z));
  const tx = texture(map, p.zy);
  const ty = texture(map, p.xz);
  const tz = texture(map, p.xy);
  const gx = tx.xy.mul(2).sub(1);
  const gy = ty.xy.mul(2).sub(1);
  const gz = tz.xy.mul(2).sub(1);
  const detail = vec3(0, gx.y, gx.x)
    .mul(w.x)
    .add(vec3(gy.x, 0, gy.y).mul(w.y))
    .add(vec3(gz.x, gz.y, 0).mul(w.z))
    .mul(style.normal);
  const mix3 = (c: 'z' | 'w') => tx[c].mul(w.x).add(ty[c].mul(w.y)).add(tz[c].mul(w.z));
  return { normal: normalize(n.add(detail)), height: mix3('z'), roughness: mix3('w') };
}

/**
 * 內建形狀的材質：物理材質（PBR，金屬度 0、粗糙度照表面）。
 * - 葉片卡：葉片圖集（透明的地方挖掉）乘上頂點顏色，兩面都畫、風吹
 * - 樹皮、岩石、木頭切面、蘑菇：程式產生的表面貼圖（foliageSurfaces.ts）給法線、凹凸、粗糙度；
 *   凹的地方顏色暗一點、環境光被遮（AO）。岩石朝上的面長一點苔蘚
 * - 烘焙的遮蔽（頂點的 occl）：樹冠裡面、草的根部、貼著地面的地方環境光比較少
 * - 水晶：清漆、高折射率、薄膜干涉的物理材質，邊緣稍微發光
 * @param shape 形狀
 * @param distance 顯示距離（公尺；0 是一直畫）：接近這個距離時逐個像素淡出
 */
export function foliageShapeMaterial(shape: TerrainFoliageShape, distance = 0): THREE.Material {
  const leafy = LEAFY.has(shape);
  const crystal = shape === 'crystal';
  const { attribute, normalGeometry, normalLocal, transformNormalToView, select, float, vec3, vec4, mix, clamp } = tsl;
  // 葉片卡的粗糙度：葉子有一層蠟（有一點反光），草、花瓣霧一點
  const cardRoughness = shape === 'grass' ? 0.7 : shape === 'flower' ? 0.55 : 0.6;
  const m = crystal
    ? new MeshPhysicalNodeMaterial({
        roughness: 0.06,
        metalness: 0,
        clearcoat: 1,
        clearcoatRoughness: 0.04,
        ior: 1.55,
        iridescence: 0.35,
        iridescenceIOR: 1.3,
      })
    : new MeshStandardNodeMaterial({ roughness: cardRoughness, metalness: 0 });
  // 葉片圖集（灰階＋透明度）：透明的地方挖掉（陰影也一樣）；實心零件取圖集右下角的白色
  m.map = foliageAtlas();
  m.alphaTest = 0.5;
  // 葉片卡、樹幹、蘑菇的菌褶、花瓣從背面也看得到：兩面都畫。石頭、水晶是封閉的：只畫正面
  m.side = shape === 'rock' || crystal ? THREE.FrontSide : THREE.DoubleSide;
  // 風吹：越高、越靠葉子晃得越多（每個頂點的 sway），每一棵的相位不同（instanceIndex）
  if (leafy) {
    const { positionLocal, time, sin, cos, instanceIndex } = tsl;
    const sway = attribute('sway', 'float');
    const phase = float(instanceIndex).mul(1.618).add(positionLocal.x.mul(0.6)).add(positionLocal.z.mul(0.4));
    const amp = shape === 'grass' || shape === 'flower' ? 0.08 : 0.12;
    const wind = vec3(sin(time.mul(1.3).add(phase)), 0, cos(time.mul(1.1).add(phase.mul(1.3)))).mul(sway.mul(amp));
    m.positionNode = positionLocal.add(wind);
  }
  // 表面：surf 0 葉片卡、1 圓管、2 其他實心零件（foliageShapes 的 merge）
  const surf = attribute('surf', 'float');
  const occl = attribute('occl', 'float');
  // 葉片卡直接用頂點的法線（預設的兩面材質從背面看時法線會翻過來，朝上的法線變朝下、變黑）；
  // 石頭、水晶的頂點法線就是每一面的法線（平面的樣子）
  const n0 = leafy ? normalLocal : normalGeometry;
  let normal: Node = n0;
  let height: Node = float(0.5);
  let roughness: Node = float(crystal ? 0.06 : cardRoughness);
  let cavity: Node = float(1);
  const { tube: tubeKind, solid: solidKind } = SHAPE_SURFACES[shape];
  const layers: [Node, FoliageSurface, SurfaceSample][] = [];
  if (tubeKind) layers.push([surf.sub(1).abs().lessThan(0.5), tubeKind, tubeSurface(tubeKind, n0)]);
  if (solidKind) layers.push([surf.greaterThan(1.5), solidKind, triplanarSurface(solidKind, n0)]);
  for (const [on, kind, s] of layers) {
    normal = select(on, s.normal, normal);
    height = select(on, s.height, height);
    roughness = select(on, s.roughness, roughness);
    cavity = select(on, float(SURFACE_STYLE[kind].cavity), cavity);
  }
  // 顏色：圖集 × 頂點顏色 × 凹凸（凹的暗、凸的亮一點，平均不變）
  const { materialColor, vertexColor, smoothstep } = tsl;
  const relief = clamp(height.sub(0.5).mul(float(1).sub(cavity)).mul(2).add(1), 0, 1.25);
  let rgb = materialColor.rgb.mul(vertexColor(0).rgb).mul(relief);
  if (solidKind === 'rock') {
    // 苔蘚：朝上、凹下去的地方（零件座標的上方；石頭只會繞著垂直軸轉）
    const moss = smoothstep(0.55, 0.9, normal.y)
      .mul(smoothstep(0.62, 0.35, height))
      .mul(0.55);
    rgb = mix(rgb, vec3(0.2, 0.27, 0.11), moss);
    roughness = mix(roughness, float(0.95), moss);
  }
  m.colorNode = vec4(rgb, materialColor.a);
  m.roughnessNode = roughness;
  // 環境光的遮蔽：烘焙的（樹冠裡、根部）× 凹處
  m.aoNode = occl.mul(mix(float(1), height.mul(0.7).add(0.3), float(1).sub(cavity)));
  if (crystal) {
    // 邊緣稍微發光（看起來像光在水晶裡面散射）
    const { normalView, positionViewDirection, dot, pow } = tsl;
    const fresnel = pow(float(1).sub(dot(normalView, positionViewDirection).abs()), 3);
    m.emissiveNode = rgb.mul(fresnel.mul(0.6).add(0.08));
  }
  // 法線：零件座標的（FoliageMesh 再乘上每一棵的轉向，見 instancedFoliageMaterial）
  m.normalNode = transformNormalToView(normal).normalize();
  m.userData.localNormal = normal;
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
 * 一個區塊的一種零件：一般的 Mesh ＋ InstancedBufferGeometry，每一棵的矩陣是幾何的 instance 屬性（iMat0～3），
 * 材質自己乘上矩陣（instancedFoliageMaterial）。
 * 不用 THREE.InstancedMesh 的原因：three 的 WebGPU 繪製器每個 InstancedMesh 都要重新編譯一次著色器（快取的 key 含物件的 uuid），
 * 畫植被畫到新的區塊時會卡一下；這樣同一種植被的所有區塊共用一份著色器。
 * 和 InstancedMesh 一樣有 count、instanceMatrix（.array、.needsUpdate）、getMatrixAt、computeBoundingSphere
 */
export class FoliageMesh extends THREE.Mesh<THREE.InstancedBufferGeometry, THREE.Material> {
  /** 每一棵的矩陣（16 個數字一棵，和 InstancedMesh.instanceMatrix 一樣是 column-major） */
  readonly instanceMatrix: THREE.InstancedInterleavedBuffer;
  /** 基本形狀的外接球（算整塊的外框用） */
  private readonly baseSphere: THREE.Sphere;

  /**
   * @param part 零件（材質要是 NodeMaterial）
   * @param capacity 最多幾棵
   */
  constructor(part: FoliagePart, capacity: number) {
    const g = new THREE.InstancedBufferGeometry();
    g.index = part.geometry.index;
    for (const [name, attr] of Object.entries(part.geometry.attributes)) g.setAttribute(name, attr);
    const buf = new THREE.InstancedInterleavedBuffer(new Float32Array(Math.max(1, capacity) * 16), 16, 1);
    buf.setUsage(THREE.DynamicDrawUsage);
    for (let k = 0; k < 4; k++) g.setAttribute(`iMat${k}`, new THREE.InterleavedBufferAttribute(buf, 4, k * 4));
    g.instanceCount = 0;
    super(g, instancedFoliageMaterial(part.material as THREE.Material));
    this.instanceMatrix = buf;
    part.geometry.computeBoundingSphere();
    this.baseSphere = part.geometry.boundingSphere?.clone() ?? new THREE.Sphere();
  }

  /** 現在畫幾棵（不能用 count：Mesh.count 大於 1 時 three 又會每個物件編譯一次著色器） */
  get instances(): number {
    return this.geometry.instanceCount;
  }
  set instances(n: number) {
    this.geometry.instanceCount = n;
  }

  /** 第 i 棵的矩陣 */
  getMatrixAt(i: number, out: THREE.Matrix4): THREE.Matrix4 {
    return out.fromArray(this.instanceMatrix.array as Float32Array, i * 16);
  }

  /** 外框（視錐剔除用）：所有的棵 */
  computeBoundingSphere(): void {
    const box = new THREE.Box3();
    const m = new THREE.Matrix4();
    const s = new THREE.Sphere();
    for (let i = 0; i < this.instances; i++) {
      this.getMatrixAt(i, m);
      s.copy(this.baseSphere).applyMatrix4(m);
      box.expandByPoint(s.center.clone().addScalar(s.radius));
      box.expandByPoint(s.center.clone().addScalar(-s.radius));
    }
    const sphere = this.geometry.boundingSphere ?? new THREE.Sphere();
    if (box.isEmpty()) sphere.set(new THREE.Vector3(), 0);
    else box.getBoundingSphere(sphere);
    this.geometry.boundingSphere = sphere;
  }

  /** 射線：每一棵各自打（和 InstancedMesh 一樣） */
  raycast(raycaster: THREE.Raycaster, hits: THREE.Intersection[]): void {
    const mesh = foliageRaycastMesh;
    mesh.geometry = this.geometry as unknown as THREE.BufferGeometry;
    mesh.material = this.material;
    const m = new THREE.Matrix4();
    const found: THREE.Intersection[] = [];
    for (let i = 0; i < this.instances; i++) {
      mesh.matrixWorld.multiplyMatrices(this.matrixWorld, this.getMatrixAt(i, m));
      found.length = 0;
      THREE.Mesh.prototype.raycast.call(mesh, raycaster, found);
      for (const h of found) hits.push({ ...h, instanceId: i, object: this });
    }
  }

  /** 釋放（只有這一塊的矩陣；零件的幾何、材質是共用的，先拿掉才不會被一起釋放） */
  dispose(): void {
    const g = this.geometry;
    for (const name of Object.keys(g.attributes)) if (!name.startsWith('iMat')) g.deleteAttribute(name);
    g.index = null;
    g.dispose();
  }
}

/** 射線用的暫存網格 */
const foliageRaycastMesh = new THREE.Mesh();

/** 零件的材質 → 乘上每一棵矩陣的材質（同一個材質只做一次，所有區塊共用） */
const instancedMaterials = new WeakMap<THREE.Material, THREE.Material>();

/**
 * 零件的材質換成「自己乘上每一棵的矩陣」的版本（FoliageMesh 用）：位置（原本的 positionNode，例如風吹，先在零件的座標算）
 * 乘上矩陣；不是平面著色的話法線也跟著轉。陰影也一樣（繪製器會沿用 positionNode）
 * @param base 零件的材質（NodeMaterial）
 */
export function instancedFoliageMaterial(base: THREE.Material): THREE.Material {
  let m = instancedMaterials.get(base);
  if (m) return m;
  const { attribute, mat4, vec4, positionLocal, normalLocal, transformNormalToView, mat3 } = tsl;
  const node = base as THREE.Material & {
    positionNode: unknown;
    normalNode: unknown;
    flatShading?: boolean;
    clone(): THREE.Material;
  };
  const im = mat4(
    attribute('iMat0', 'vec4'),
    attribute('iMat1', 'vec4'),
    attribute('iMat2', 'vec4'),
    attribute('iMat3', 'vec4'),
  );
  const local = (node.positionNode ?? positionLocal) as ReturnType<typeof vec4>;
  // NodeMaterial.clone 只複製 Material 本身的設定（map 之類的會不見）：其他的一個一個抄過去
  const out = node.clone() as THREE.Material & { positionNode: unknown; normalNode: unknown };
  const skip = new Set(['uuid', 'id', 'version', '_listeners']);
  for (const [k, v] of Object.entries(node)) if (!skip.has(k)) (out as unknown as Record<string, unknown>)[k] = v;
  out.positionNode = im.mul(vec4(local.xyz, 1)).xyz;
  // 法線也乘上每一棵的轉向（內建形狀的材質把零件座標的法線放在 userData.localNormal：頂點法線或貼圖擾動過的）
  const localNormal = (base.userData.localNormal ?? normalLocal) as typeof normalLocal;
  if (!node.flatShading && (!node.normalNode || base.userData.localNormal))
    out.normalNode = transformNormalToView(mat3(im).mul(localNormal).normalize()).normalize();
  m = out;
  instancedMaterials.set(base, m);
  return m;
}

/** 一個區塊的網格（每個零件一個）：FoliageMesh，或模型的材質不是 NodeMaterial 時的 InstancedMesh */
export type FoliageChunkMesh = FoliageMesh | THREE.InstancedMesh;

/**
 * 區塊的網格現在畫幾棵
 * @param m createFoliageMeshes 建立的
 */
export function foliageMeshCount(m: FoliageChunkMesh): number {
  return m instanceof FoliageMesh ? m.instances : m.count;
}

function setCount(m: FoliageChunkMesh, n: number): void {
  if (m instanceof FoliageMesh) m.instances = n;
  else m.count = n;
}

/**
 * 一個區塊的網格（每個零件一個）
 * @param parts 零件
 * @param matrices 每一棵的矩陣（16 個數字一棵）
 * @param castShadow 投射陰影
 * @param capacity 最多可以放幾棵（預設剛好；之後要用 updateFoliageMeshes 改棵數時多留一點）
 */
export function createFoliageMeshes(
  parts: FoliagePart[],
  matrices: Float32Array,
  castShadow: boolean,
  capacity = matrices.length / 16,
): FoliageChunkMesh[] {
  const count = matrices.length / 16;
  if (count === 0) return [];
  return parts.map((p) => {
    const cap = Math.max(count, capacity);
    // 內建形狀、假植被的材質是 NodeMaterial：所有區塊共用一份著色器
    const node = (p.material as { isNodeMaterial?: boolean }).isNodeMaterial === true;
    const mesh: FoliageChunkMesh = node
      ? new FoliageMesh(p, cap)
      : new THREE.InstancedMesh(p.geometry, p.material, cap);
    setCount(mesh, count);
    (mesh.instanceMatrix.array as Float32Array).set(matrices);
    mesh.instanceMatrix.needsUpdate = true;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    mesh.computeBoundingSphere();
    mesh.name = 'foliage';
    return mesh;
  });
}

/**
 * 換掉區塊裡每一棵的矩陣，沿用原本的 InstancedMesh（不用重新編譯著色器，畫植被時才不會卡）。
 * 放不下（棵數超過容量）時回傳 false，要重新建立
 * @param meshes createFoliageMeshes 建立的
 * @param matrices 每一棵的矩陣（16 個數字一棵）
 */
export function updateFoliageMeshes(meshes: readonly FoliageChunkMesh[], matrices: Float32Array): boolean {
  const count = matrices.length / 16;
  if (count === 0 || meshes.some((m) => m.instanceMatrix.array.length < matrices.length)) return false;
  for (const m of meshes) {
    (m.instanceMatrix.array as Float32Array).set(matrices);
    m.instanceMatrix.needsUpdate = true;
    setCount(m, count);
    m.computeBoundingSphere();
  }
  return true;
}
