/** 效能分析器：場景裡每個物件、貼圖、燈光用了多少（按「分析場景」時才算，走訪整個場景） */
import {
  type BufferGeometry,
  Frustum,
  type InstancedMesh,
  type Light as ThreeLight,
  type Material,
  Matrix4,
  type Mesh,
  type Object3D,
  Sphere,
  type Texture,
} from 'three';
import type { Entity, World } from '../ecs';
import type { RenderPlugin } from '../render/RenderPlugin';
import { Name } from './Name';

/** 一個實體畫出來的東西（模型的子網格加在一起） */
export interface ProfileObject {
  /** 不屬於任何實體的（直接加到 three.js 場景）是 null */
  e: number | null;
  name: string;
  /** 第一個網格的形狀（Box、Sphere…），沒有名稱時用來認 */
  shape: string;
  /** 網格數、繪製呼叫（一趟；多個材質分開算） */
  meshes: number;
  calls: number;
  /** 一趟的三角形數（含 instances） */
  triangles: number;
  instances: number;
  /** 顯示中，而且在攝影機看得到的範圍裡 */
  inView: boolean;
  castShadow: boolean;
  skinned: boolean;
  transparent: boolean;
  /** 透光材質（transmission）：每幀要先多畫一次整個場景 */
  transmission: boolean;
  /** 幾何的大小（位元組） */
  geometryBytes: number;
  /** 用到的貼圖（ProfileScene.textures 的索引） */
  textures: number[];
}

/** 同樣的幾何、同樣的材質，各自是一個網格 */
export interface ProfileRepeat {
  count: number;
  triangles: number;
  /** 前幾個實體 */
  entities: number[];
  name: string;
}

export interface ProfileTexture {
  name: string;
  /** 材質的哪個欄位（map、normalMap…） */
  slot: string;
  width: number;
  height: number;
  bytes: number;
  compressed: boolean;
  /** 用到它的物件（前幾個） */
  users: string[];
}

export interface ProfileLight {
  e: number | null;
  name: string;
  type: string;
  castShadow: boolean;
  shadowMapSize: number;
  /** 每幀為了它的陰影，場景要多畫幾趟（點光源 6） */
  shadowPasses: number;
}

export interface ProfileScene {
  /** 全部有幾個（objects 只留最耗的 400 個） */
  objectCount: number;
  objects: ProfileObject[];
  repeats: ProfileRepeat[];
  textures: ProfileTexture[];
  lights: ProfileLight[];
  /** 畫布的像素大小與像素比 */
  width: number;
  height: number;
  pixelRatio: number;
  adaptive: boolean;
}

const MAX_OBJECTS = 400;

const triangleCount = (g: BufferGeometry): number => {
  const total = g.index?.count ?? g.attributes.position?.count ?? 0;
  const { start, count } = g.drawRange;
  return Math.max(0, Math.min(total - start, count)) / 3;
};

const geometryBytes = (g: BufferGeometry): number => {
  let bytes = g.index?.array.byteLength ?? 0;
  for (const a of Object.values(g.attributes)) bytes += (a as { array?: ArrayBufferView }).array?.byteLength ?? 0;
  return bytes;
};

const isTexture = (v: unknown): v is Texture => (v as Texture | null)?.isTexture === true;

/** 材質用到的貼圖與欄位；節點材質（TSL）的也找得到，不含繪製時產生的 */
function materialTextures(m: Material): [Texture, string][] {
  const out = new Map<Texture, string>();
  const add = (v: unknown, slot: string) => {
    if (isTexture(v) && !(v as { isRenderTargetTexture?: boolean }).isRenderTargetTexture && !out.has(v))
      out.set(v, slot);
  };
  for (const [slot, v] of Object.entries(m)) {
    add(v, slot);
    const node = v as { isNode?: boolean; traverse?(fn: (n: { value?: unknown }) => void): void } | null;
    if (node?.isNode) node.traverse?.((n) => add(n.value, slot));
  }
  return [...out];
}

function textureInfo(t: Texture, sizes: WeakMap<object, unknown> | undefined): Omit<ProfileTexture, 'slot' | 'users'> {
  const image = (Array.isArray(t.image) ? t.image[0] : t.image) as
    | { width?: number; height?: number; src?: string }
    | undefined;
  const width = image?.width ?? 0;
  const height = image?.height ?? 0;
  const known = sizes?.get(t);
  const compressed = (t as { isCompressedTexture?: boolean }).isCompressedTexture === true;
  const src = image?.src && !image.src.startsWith('data:') && !image.src.startsWith('blob:') ? image.src : '';
  return {
    name: t.name || decodeURIComponent(src.split('?')[0].split('/').pop() ?? '') || '（沒有名稱）',
    width,
    height,
    // three.js 記的大小；還沒上傳時估計（RGBA，有 mipmap 多三分之一）
    bytes: typeof known === 'number' ? known : width * height * 4 * (t.generateMipmaps ? 4 / 3 : 1),
    compressed,
  };
}

/** 陰影一幀要多畫幾趟 */
const shadowPasses = (l: ThreeLight): number =>
  !l.castShadow ? 0 : (l as { isPointLight?: boolean }).isPointLight ? 6 : 1;

/** 走訪場景，算出每個實體用了多少 */
export function profileScene(root: Object3D, render: SceneSource, world: World): ProfileScene {
  const objects = new Map<Entity | Object3D, ProfileObject>();
  const repeats = new Map<string, ProfileRepeat>();
  const textures = new Map<Texture, { index: number; info: ProfileTexture }>();
  const lights: ProfileLight[] = [];
  const camera = render.activeCameraObject;
  const frustum = camera
    ? new Frustum().setFromProjectionMatrix(
        new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
        (camera as { coordinateSystem?: 2000 | 2001 }).coordinateSystem,
        (camera as { reversedDepth?: boolean }).reversedDepth,
      )
    : null;
  const sphere = new Sphere();
  const nameOf = (e: Entity | null, o: Object3D) =>
    (e !== null ? world.get(e, Name)?.value : '') || o.name || (e !== null ? '' : o.type);

  const found = new Map<Material, [Texture, string][]>();
  const texturesOf = (m: Material) => {
    let list = found.get(m);
    if (!list) found.set(m, (list = materialTextures(m)));
    return list;
  };

  const visit = (o: Object3D, shown: boolean) => {
    const visible = shown && o.visible;
    const light = o as ThreeLight;
    if (light.isLight && visible) {
      const e = render.entityOf(o);
      lights.push({
        e,
        name: nameOf(e, o),
        type: o.type,
        castShadow: light.castShadow,
        shadowMapSize: light.castShadow
          ? ((light as { shadow?: { mapSize: { width: number } } }).shadow?.mapSize.width ?? 0)
          : 0,
        shadowPasses: shadowPasses(light),
      });
    }
    const mesh = o as Mesh;
    const geometry = mesh.geometry as BufferGeometry | undefined;
    const drawable = mesh.isMesh || (o as { isPoints?: boolean }).isPoints || (o as { isLine?: boolean }).isLine;
    if (drawable && geometry?.attributes?.position) {
      const e = render.entityOf(o);
      const key = e ?? o;
      let item = objects.get(key);
      if (!item) {
        item = {
          e,
          name: nameOf(e, o),
          shape: geometry.type.replace(/Geometry$/, '').replace('Buffer', ''),
          meshes: 0,
          calls: 0,
          triangles: 0,
          instances: 0,
          inView: false,
          castShadow: false,
          skinned: false,
          transparent: false,
          transmission: false,
          geometryBytes: 0,
          textures: [],
        };
        objects.set(key, item);
      }
      const materials = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]) as Material[];
      const instances = (mesh as InstancedMesh).isInstancedMesh ? (mesh as InstancedMesh).count : 1;
      const triangles = mesh.isMesh ? triangleCount(geometry) * instances : 0;
      // 藏起來的（例如 LOD 現在沒用到的層級）不會畫，只佔記憶體
      if (visible) {
        item.meshes++;
        item.calls += Array.isArray(mesh.material) ? Math.max(1, geometry.groups.length) : 1;
        item.triangles += triangles;
        item.instances += instances;
      }
      item.geometryBytes += geometryBytes(geometry);
      item.castShadow ||= mesh.castShadow;
      const skinned = (mesh as { isSkinnedMesh?: boolean }).isSkinnedMesh === true;
      item.skinned ||= skinned;
      if (visible && !item.inView) {
        if (!frustum || !o.frustumCulled) item.inView = true;
        else {
          if (!geometry.boundingSphere) geometry.computeBoundingSphere();
          item.inView = frustum.intersectsSphere(sphere.copy(geometry.boundingSphere!).applyMatrix4(o.matrixWorld));
        }
      }
      for (const m of materials) {
        if (!m) continue;
        item.transparent ||= m.transparent;
        item.transmission ||= Number((m as { transmission?: number }).transmission ?? 0) > 0;
        for (const [v, slot] of texturesOf(m)) {
          let t = textures.get(v);
          if (!t) {
            t = { index: textures.size, info: { ...textureInfo(v, render.textureSizes), slot, users: [] } };
            textures.set(v, t);
          }
          if (!item.textures.includes(t.index)) {
            item.textures.push(t.index);
            if (t.info.users.length < 5) t.info.users.push(item.name || `#${e}`);
          }
        }
      }
      // 可以合成一次畫的：同樣的幾何與材質、不是骨架動畫
      if (visible && mesh.isMesh && instances === 1 && !skinned && !Array.isArray(mesh.material)) {
        const id = `${geometry.uuid}|${mesh.material.uuid}`;
        const r = repeats.get(id) ?? { count: 0, triangles: 0, entities: [], name: item.name || item.shape };
        r.count++;
        r.triangles += triangles;
        if (e !== null && r.entities.length < 5) r.entities.push(e);
        repeats.set(id, r);
      }
    }
    for (const c of o.children) visit(c, visible);
  };
  visit(root, true);

  return {
    objectCount: objects.size,
    objects: [...objects.values()]
      .sort((a, b) => b.triangles + b.calls * 1000 - (a.triangles + a.calls * 1000))
      .slice(0, MAX_OBJECTS),
    repeats: [...repeats.values()].filter((r) => r.count >= 10).sort((a, b) => b.count - a.count),
    textures: [...textures.values()].map((t) => t.info),
    lights,
    width: Math.round(render.size.width * render.pixelRatio),
    height: Math.round(render.size.height * render.pixelRatio),
    pixelRatio: render.pixelRatio,
    adaptive: render.adaptive,
  };
}

/** RenderPlugin 用到的部分 */
export interface SceneSource {
  activeCameraObject: RenderPlugin['activeCameraObject'];
  entityOf: RenderPlugin['entityOf'];
  size: { width: number; height: number };
  pixelRatio: number;
  adaptive: boolean;
  /** three.js 記的每張貼圖大小 */
  textureSizes?: WeakMap<object, unknown>;
}

export function sceneSourceOf(render: RenderPlugin): SceneSource {
  return {
    activeCameraObject: render.activeCameraObject,
    entityOf: (o) => render.entityOf(o),
    size: render.size,
    pixelRatio: render.pixelRatio,
    adaptive: render.adaptiveResolution !== null,
    textureSizes: (render.renderer as unknown as { info?: { memoryMap?: WeakMap<object, unknown> } }).info?.memoryMap,
  };
}
