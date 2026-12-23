/**
 * 幾何與材質的「描述」：遊戲程式只寫資料，由繪製外掛轉成 three.js 物件。
 *
 *   MeshRenderer.with({
 *     geometry: { box: [1, 2, 1] },
 *     material: { standard: { color: '#ffb347', roughness: 0.4 } },
 *   })
 *
 * 好處：
 * - 遊戲程式不用 import three.js（以後換繪製技術只要改這裡）
 * - 內容一樣的描述共用同一份幾何、材質（例如 100 個一樣的箱子只有一份材質）
 * - 沒有實體在用時自動釋放（不用自己呼叫 dispose()）
 * - 描述是一般資料，可以寫進場景檔、存檔
 *
 * 需要特別的東西（自訂著色器、載入的模型、貼圖）時，照樣直接給 three.js 物件。
 * 注意：描述在建立後不要直接修改裡面的值；要換外觀請指定一個新的描述（或改用 three.js 物件）。
 */
import * as THREE from 'three';
import { isKtx2, loadCompressedTexture } from './compressedTexture';
import { createLogger } from '../core/Logger';
import {
  type MaterialFile,
  materialFileData,
  loadMaterialFile,
  normalizeMaterialUrl,
  onMaterialFileChanged,
  withMaterialOverrides,
} from './materialFile';
import { meshFileData } from './meshFile';

const log = createLogger('render');

/** 三維向量的寫法：[x, y, z]、{ x, y, z } 或 THREE.Vector3 */
export type Vec3Like =
  | readonly [number, number, number]
  | { readonly x: number; readonly y: number; readonly z: number };

/**
 * @param v [x, y, z] 或有 x、y、z 的物件
 * @param out 寫入結果的向量
 */
export function toVector3(v: Vec3Like, out = new THREE.Vector3()): THREE.Vector3 {
  return Array.isArray(v)
    ? out.set(v[0], v[1], v[2])
    : out.set((v as THREE.Vector3).x, (v as THREE.Vector3).y, (v as THREE.Vector3).z);
}

// ───────── 幾何 ─────────

/**
 * 幾何描述（尺寸單位是公尺）：
 * - box：邊長，或 [寬, 高, 深]
 * - sphere：半徑，或 [半徑, 經線數, 緯線數]
 * - plane：邊長，或 [寬, 高, 橫向分段, 縱向分段]（面向 +Z；當地板時把 Transform 轉 -90° 繞 X 軸；頂點動畫需要分段）
 * - circle：半徑，或 [半徑, 分段數]
 * - cylinder、cone：[半徑, 高]，可加分段數
 * - capsule：[半徑, 中間的長度]
 * - torus、torusKnot：[半徑, 管子半徑]
 * - dodecahedron、icosahedron、octahedron、tetrahedron：半徑，或 [半徑, 細分]（正多面體）
 * - vertices：自己給頂點 [x, y, z, x, y, z, …]（每三個頂點一個三角形，逆時針是正面）；
 *   可以加 indices（頂點編號，三個一組）、colors（[r, g, b, …] 0~1，搭配材質 vertexColors: true）、uvs；
 *   沒給 normals 時自動計算，例如三角形 { vertices: [-1, 0, 0, 1, 0, 0, 0, 1, 0] }
 * 都可以加 rotation: [x, y, z]（弧度）：先把幾何本身轉好，例如立起來的硬幣 { cylinder: [0.3, 0.06], rotation: [Math.PI / 2, 0, 0] }；
 * 和 offset: [x, y, z]：再移動幾何，例如以底部為中心縮放的方塊 { box: 1, offset: [0, 0.5, 0] }
 */
export type GeometryDesc = (
  | {
      /** 方塊：邊長，或 [寬, 高, 深]，例如 { box: 1 }、{ box: [2, 1, 0.5] } */
      readonly box: number | readonly number[];
    }
  | {
      /** 球：半徑，或 [半徑, 經線數, 緯線數] */
      readonly sphere: number | readonly number[];
    }
  | {
      /** 平面：邊長，或 [寬, 高, 橫向分段, 縱向分段]（面向 +Z；當地板時把 Transform 轉 -90° 繞 X 軸） */
      readonly plane: number | readonly number[];
    }
  | {
      /** 圓盤：半徑，或 [半徑, 分段數]（預設 48） */
      readonly circle: number | readonly number[];
    }
  | {
      /** 圓柱：[半徑, 高]，或 [半徑, 高, 分段數]（預設 32） */
      readonly cylinder: readonly number[];
    }
  | {
      /** 圓錐：[半徑, 高]，或 [半徑, 高, 分段數]（預設 32） */
      readonly cone: readonly number[];
    }
  | {
      /** 膠囊：[半徑, 中間的長度]（總高度 = 長度 + 2 × 半徑） */
      readonly capsule: readonly number[];
    }
  | {
      /** 甜甜圈：[半徑, 管子半徑] */
      readonly torus: readonly number[];
    }
  | {
      /** 環結：[半徑, 管子半徑] */
      readonly torusKnot: readonly number[];
    }
  | {
      /** 正十二面體：半徑，或 [半徑, 細分] */
      readonly dodecahedron: number | readonly number[];
    }
  | {
      /** 正二十面體：半徑，或 [半徑, 細分]（細分越多越接近球） */
      readonly icosahedron: number | readonly number[];
    }
  | {
      /** 正八面體：半徑，或 [半徑, 細分] */
      readonly octahedron: number | readonly number[];
    }
  | {
      /** 正四面體：半徑，或 [半徑, 細分] */
      readonly tetrahedron: number | readonly number[];
    }
  | {
      /** 自己給頂點：[x, y, z, x, y, z, …]，每三個頂點一個三角形（逆時針是正面） */
      readonly vertices: readonly number[];
      /** 頂點編號，三個一組一個三角形（共用頂點時用） */
      readonly indices?: readonly number[];
      /** 頂點顏色 [r, g, b, …]（0~1），搭配材質 vertexColors: true */
      readonly colors?: readonly number[];
      /** 貼圖座標 [u, v, …] */
      readonly uvs?: readonly number[];
      /** 法線 [x, y, z, …]；沒給時自動計算 */
      readonly normals?: readonly number[];
    }
  | {
      /**
       * 網格檔（.mesh.bin，程序生成工具烘焙的）：網址，例如 'procgen/track/road.mesh.bin'。
       * 載入場景檔時會先下載；自己用程式建立時先 await loadMeshFile(網址)
       */
      readonly mesh: string;
    }
) & {
  /** 先把幾何轉好（弧度，依 X、Y、Z 順序） */
  readonly rotation?: readonly number[];
  /** 再把幾何移動（例如 [0, 0.5, 0] 讓方塊以底部為中心縮放） */
  readonly offset?: readonly number[];
};

const asArray = (v: number | readonly number[]): (number | undefined)[] => (typeof v === 'number' ? [v] : [...v]);

function shape(desc: GeometryDesc): THREE.BufferGeometry {
  if ('box' in desc) {
    const [w, h = w, d = w] = asArray(desc.box) as number[];
    return new THREE.BoxGeometry(w, h, d);
  }
  if ('sphere' in desc) {
    const [r, ws = 32, hs = 16] = asArray(desc.sphere);
    return new THREE.SphereGeometry(r, ws, hs);
  }
  if ('plane' in desc) {
    const [w, h = w, sx = 1, sy = 1] = asArray(desc.plane) as number[];
    return new THREE.PlaneGeometry(w, h, sx, sy);
  }
  if ('circle' in desc) {
    const [r, seg = 48] = asArray(desc.circle);
    return new THREE.CircleGeometry(r, seg);
  }
  if ('cylinder' in desc) {
    const [r, h, seg = 32] = desc.cylinder;
    return new THREE.CylinderGeometry(r, r, h, seg);
  }
  if ('cone' in desc) {
    const [r, h, seg = 32] = desc.cone;
    return new THREE.ConeGeometry(r, h, seg);
  }
  if ('capsule' in desc) return new THREE.CapsuleGeometry(desc.capsule[0], desc.capsule[1], 8, 16);
  if ('torus' in desc) return new THREE.TorusGeometry(desc.torus[0], desc.torus[1], 24, 64);
  if ('torusKnot' in desc) return new THREE.TorusKnotGeometry(desc.torusKnot[0], desc.torusKnot[1], 128, 16);
  const poly = (v: number | readonly number[]): [number, number] =>
    typeof v === 'number' ? [v, 0] : [v[0], v[1] ?? 0];
  if ('dodecahedron' in desc) return new THREE.DodecahedronGeometry(...poly(desc.dodecahedron));
  if ('icosahedron' in desc) return new THREE.IcosahedronGeometry(...poly(desc.icosahedron));
  if ('octahedron' in desc) return new THREE.OctahedronGeometry(...poly(desc.octahedron));
  if ('tetrahedron' in desc) return new THREE.TetrahedronGeometry(...poly(desc.tetrahedron));
  if ('vertices' in desc) return customGeometry(desc);
  if ('mesh' in desc) return meshFileGeometry(desc.mesh);
  throw new Error(
    `不認識的幾何描述：${JSON.stringify(desc)}（可用：box、sphere、plane、circle、cylinder、cone、capsule、torus、torusKnot、dodecahedron、icosahedron、octahedron、tetrahedron、vertices、mesh）`,
  );
}

/** 網格檔的幾何（要先載入；沒有時是空的幾何並警告） */
function meshFileGeometry(url: string): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  const data = meshFileData(url);
  if (!data) {
    log.warn(`網格檔 ${url} 還沒載入（場景檔會自動先下載；自己建立時先 await loadMeshFile('${url}')）`);
    g.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
    return g;
  }
  g.setAttribute('position', new THREE.BufferAttribute(data.vertices, 3));
  if (data.normals) g.setAttribute('normal', new THREE.BufferAttribute(data.normals, 3));
  if (data.uvs) g.setAttribute('uv', new THREE.BufferAttribute(data.uvs, 2));
  if (data.colors) g.setAttribute('color', new THREE.BufferAttribute(data.colors, 3));
  if (data.indices) g.setIndex(new THREE.BufferAttribute(data.indices, 1));
  if (!data.normals) g.computeVertexNormals();
  return g;
}

/** 自己給頂點的幾何（vertices、indices、colors、uvs、normals） */
function customGeometry(desc: Extract<GeometryDesc, { readonly vertices: unknown }>): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  if (desc.vertices.length % 3)
    throw new Error(`vertices 的數量要是 3 的倍數（x, y, z），現在是 ${desc.vertices.length}`);
  const count = desc.vertices.length / 3;
  g.setAttribute('position', new THREE.Float32BufferAttribute(desc.vertices as number[], 3));
  const attr = (name: string, list: readonly number[] | undefined, size: number) => {
    if (!list) return;
    if (list.length !== count * size)
      throw new Error(`${name} 要有 ${count * size} 個數字（每個頂點 ${size} 個），現在是 ${list.length}`);
    g.setAttribute(
      name === 'uvs' ? 'uv' : name === 'colors' ? 'color' : 'normal',
      new THREE.Float32BufferAttribute(list as number[], size),
    );
  };
  attr('colors', desc.colors, 3);
  attr('uvs', desc.uvs, 2);
  attr('normals', desc.normals, 3);
  if (desc.indices) g.setIndex(desc.indices as number[]);
  if (!desc.normals) g.computeVertexNormals();
  return g;
}

/**
 * @param desc 幾何描述，例如 { box: 1 }、{ sphere: [0.5, 32, 16] }
 */
export function createGeometry(desc: GeometryDesc): THREE.BufferGeometry {
  const g = shape(desc);
  if (desc.rotation) {
    const [x, y, z] = desc.rotation;
    if (x) g.rotateX(x);
    if (y) g.rotateY(y);
    if (z) g.rotateZ(z);
  }
  if (desc.offset) g.translate(desc.offset[0] ?? 0, desc.offset[1] ?? 0, desc.offset[2] ?? 0);
  return g;
}

// ───────── 材質 ─────────

/** 可以寫網址的貼圖欄位（例如 map: 'textures/wood.png'） */
const TEXTURE_KEYS = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'emissiveMap',
  'aoMap',
  'alphaMap',
  'bumpMap',
  'displacementMap',
  'lightMap',
  'specularMap',
  // physical
  'clearcoatMap',
  'clearcoatRoughnessMap',
  'clearcoatNormalMap',
  'transmissionMap',
  'thicknessMap',
  'sheenColorMap',
  'sheenRoughnessMap',
  'iridescenceMap',
  'iridescenceThicknessMap',
  'specularIntensityMap',
  'specularColorMap',
  'anisotropyMap',
] as const;
type TextureKey = (typeof TEXTURE_KEYS)[number];
/** 顏色貼圖（sRGB）；其他是資料貼圖（法線、粗糙度…，不做色彩轉換） */
const COLOR_TEXTURES = new Set<string>(['map', 'emissiveMap', 'specularMap', 'sheenColorMap', 'specularColorMap']);

const SIDES = { front: THREE.FrontSide, back: THREE.BackSide, double: THREE.DoubleSide } as const;
const BLENDINGS = {
  none: THREE.NoBlending,
  normal: THREE.NormalBlending,
  additive: THREE.AdditiveBlending,
  subtractive: THREE.SubtractiveBlending,
  multiply: THREE.MultiplyBlending,
} as const;
const WRAPS = {
  repeat: THREE.RepeatWrapping,
  clamp: THREE.ClampToEdgeWrapping,
  mirror: THREE.MirroredRepeatWrapping,
} as const;

/** 重疊方式（例如發光特效用 'additive'） */
export type BlendingName = keyof typeof BLENDINGS;
/** 貼圖超出 0～1 時：重複、延伸邊緣、鏡像重複 */
export type WrapName = keyof typeof WRAPS;

/**
 * 材質描述的參數：和 three.js 材質的參數一樣，另外：
 * - side：'front'、'back'、'double'
 * - blending：'normal'、'additive'、'subtractive'、'multiply'、'none'
 * - map、normalMap 等貼圖：可以直接寫網址（'textures/wood.png'），自動載入
 * - repeat：貼圖重複幾次（數字或 [橫, 縱]），有設定時預設 wrap: 'repeat'
 * - offset：貼圖位移 [橫, 縱]；rotation：貼圖旋轉（弧度，繞中心）
 * - normalScale、clearcoatNormalScale：可以寫數字或 [x, y]
 * - ormMap：一張 ORM 貼圖（紅 AO、綠粗糙度、藍金屬度）同時當作 aoMap、roughnessMap、metalnessMap
 */
export type MaterialParams<P> = Omit<P, 'side' | 'blending' | 'normalScale' | 'clearcoatNormalScale' | TextureKey> & {
  /** 畫哪一面：'front'（預設）、'back'、'double' */
  readonly side?: keyof typeof SIDES | THREE.Side;
  /** 混合方式：'normal'（預設）、'additive'（疊加發光）、'subtractive'、'multiply'、'none' */
  readonly blending?: BlendingName | THREE.Blending;
  /** 貼圖重複幾次：數字或 [橫, 縱]；有設定時預設 wrap: 'repeat' */
  readonly repeat?: number | readonly [number, number];
  /** 貼圖超出 0～1 時：'repeat' 重複、'clamp' 延伸邊緣、'mirror' 鏡像重複 */
  readonly wrap?: WrapName;
  /** 貼圖位移 [橫, 縱] */
  readonly offset?: readonly [number, number];
  /** 貼圖旋轉（弧度，繞貼圖中心） */
  readonly rotation?: number;
  /** 法線強度：數字或 [x, y] */
  readonly normalScale?: number | readonly [number, number] | THREE.Vector2;
  /** 清漆的法線強度：數字或 [x, y] */
  readonly clearcoatNormalScale?: number | readonly [number, number] | THREE.Vector2;
  /** ORM 貼圖（紅色 AO、綠色粗糙度、藍色金屬度，glTF 常見）：同時當作 aoMap、roughnessMap、metalnessMap（standard、physical） */
  readonly ormMap?: string | THREE.Texture | null;
} & { readonly [K in TextureKey & keyof P]?: string | THREE.Texture | null };

/**
 * 材質描述：
 * - standard：一般的 PBR 材質（color、roughness、metalness、emissive…），大多數情況用這個
 * - physical：進階 PBR（clearcoat、transmission…）
 * - basic：不受光照（純色、介面、特效）
 * - lambert、phong：較便宜的光照
 * - toon：卡通風格（一階一階的明暗）
 * - normal：依表面方向上色（不需要燈光，除錯、示範用）
 * - material：材質編輯器的材質檔網址，例如 { material: 'materials/brick.material.json' }（檔案載入前物件不顯示；
 *   場景檔用到的會先下載）；只改幾個參數時加 params：{ material: '…', params: { color: '#cc3322' } }
 * - shaderGraph：著色器編輯器的節點圖檔網址，例如 { shaderGraph: 'shaders/lava.shader.json' }（需要安裝 ShaderPlugin；
 *   節點圖載入前物件不顯示）
 * - 也可以直接寫顏色字串或數字：'#ffb347' 等於 { standard: { color: '#ffb347' } }
 */
export type MaterialDesc =
  | string
  | number
  | {
      /** 一般的 PBR 材質（color、roughness、metalness、emissive、map…），大多數情況用這個 */
      readonly standard: MaterialParams<THREE.MeshStandardMaterialParameters>;
    }
  | {
      /** 進階 PBR：另外有 clearcoat（亮光漆）、transmission（玻璃透光）、sheen（絨布）等 */
      readonly physical: MaterialParams<THREE.MeshPhysicalMaterialParameters>;
    }
  | {
      /** 不受光照：顏色就是看到的顏色（介面、特效、天空） */
      readonly basic: MaterialParams<THREE.MeshBasicMaterialParameters>;
    }
  | {
      /** 較便宜的光照：只有漫反射，沒有高光 */
      readonly lambert: MaterialParams<THREE.MeshLambertMaterialParameters>;
    }
  | {
      /** 較便宜的光照：漫反射＋高光（shininess、specular） */
      readonly phong: MaterialParams<THREE.MeshPhongMaterialParameters>;
    }
  | {
      /** 卡通風格：明暗一階一階的 */
      readonly toon: MaterialParams<THREE.MeshToonMaterialParameters> & {
        /** 明暗分幾階（2～8，預設 2：一明一暗） */
        readonly steps?: number;
        /** 最暗那一階的亮度（0～1，預設 0.7） */
        readonly shade?: number;
      };
    }
  | {
      /** 依表面方向上色（不需要燈光；除錯、示範用） */
      readonly normal: MaterialParams<THREE.MeshNormalMaterialParameters>;
    }
  | {
      /** 著色器編輯器的節點圖檔網址，例如 'shaders/lava.shader.json'（需要安裝 ShaderPlugin；載入前物件不顯示） */
      readonly shaderGraph: string;
      /** 改節點圖的開放參數（Parameter、Color Parameter 節點的名稱）：數字或 '#rrggbb'；沒寫的用節點圖裡的值 */
      readonly params?: Readonly<Record<string, unknown>>;
    }
  | {
      /** 材質編輯器的材質檔網址，例如 'materials/brick.material.json' */
      readonly material: string;
      /** 這個物件自己的參數（名稱和材質檔一樣）：只寫要改的，其他的跟著材質檔，例如 { color: '#cc3322' } */
      readonly params?: Readonly<Record<string, unknown>>;
    };

/**
 * 描述對應的材質類別（create.material({ standard: … }) 回傳 MeshStandardMaterial）。
 * 材質檔是 basic、toon、節點圖的實例時，實際的類別不是 MeshPhysicalMaterial（先 await loadMaterialFile 再建立）
 */
export type MaterialOf<D> = D extends { readonly shaderGraph: unknown }
  ? THREE.Material
  : D extends { readonly material: unknown }
    ? THREE.MeshPhysicalMaterial
    : D extends { readonly physical: unknown }
      ? THREE.MeshPhysicalMaterial
      : D extends { readonly basic: unknown }
        ? THREE.MeshBasicMaterial
        : D extends { readonly lambert: unknown }
          ? THREE.MeshLambertMaterial
          : D extends { readonly phong: unknown }
            ? THREE.MeshPhongMaterial
            : D extends { readonly toon: unknown }
              ? THREE.MeshToonMaterial
              : D extends { readonly normal: unknown }
                ? THREE.MeshNormalMaterial
                : THREE.MeshStandardMaterial;

/** 貼圖的設定（同樣的網址、設定共用同一張） */
export interface TextureOptions {
  /** 色彩空間：顏色貼圖用 srgb，資料貼圖（法線、粗糙度）用 none */
  colorSpace: 'srgb' | 'none';
  /** 重複次數 [橫, 縱]（null：不設定） */
  repeat: readonly [number, number] | null;
  /** 超出 0～1 時的方式（null：不設定） */
  wrap: WrapName | null;
  /** 位移 [橫, 縱]（省略或 null：不設定） */
  offset?: readonly [number, number] | null;
  /** 旋轉（弧度，繞中心；省略或 null：不設定） */
  rotation?: number | null;
  /** 像素風：放大時不模糊（最近點取樣） */
  pixelated?: boolean;
}

/** 取得貼圖（預設直接載入；RenderResources 會共用並管理釋放） */
export type TextureSource = (url: string, options: TextureOptions) => THREE.Texture;

/** 載入貼圖並套用設定 */
export function loadTexture(url: string, options: TextureOptions): THREE.Texture {
  const tex = isKtx2(url) ? loadCompressedTexture(url) : new THREE.TextureLoader().load(url);
  configureTexture(tex, options);
  return tex;
}

/** 可以直接做成貼圖的圖片來源：畫布、圖片、ImageBitmap、影片 */
export type TextureImage = HTMLCanvasElement | OffscreenCanvas | HTMLImageElement | ImageBitmap | HTMLVideoElement;

/** 用畫布（或圖片、影片）建立貼圖；畫布畫了新內容後設定 texture.needsUpdate = true */
export function imageTexture(image: TextureImage, options: TextureOptions): THREE.Texture {
  const tex =
    typeof HTMLVideoElement !== 'undefined' && image instanceof HTMLVideoElement
      ? new THREE.VideoTexture(image)
      : new THREE.CanvasTexture(image as HTMLCanvasElement);
  configureTexture(tex, options);
  return tex;
}

function configureTexture(tex: THREE.Texture, o: TextureOptions): void {
  if (o.colorSpace === 'srgb') tex.colorSpace = THREE.SRGBColorSpace;
  const wrap = o.wrap ?? (o.repeat ? 'repeat' : null);
  if (wrap) tex.wrapS = tex.wrapT = WRAPS[wrap];
  if (o.repeat) tex.repeat.set(o.repeat[0], o.repeat[1]);
  if (o.offset) tex.offset.set(o.offset[0], o.offset[1]);
  if (o.rotation) {
    tex.rotation = o.rotation;
    tex.center.set(0.5, 0.5);
  }
  if (o.pixelated) {
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
  }
}

/** 把 side、blending 的名稱（'double'、'additive'…）換成 three.js 的常數；其他欄位不變（自訂著色器的材質參數也用這個） */
export function materialConstants<T extends Record<string, unknown>>(options: T): T {
  const out: Record<string, unknown> = { ...options };
  if (typeof out.side === 'string') out.side = SIDES[out.side as keyof typeof SIDES];
  if (typeof out.blending === 'string') out.blending = BLENDINGS[out.blending as BlendingName];
  return out as T;
}

/** 數字或 [x, y] → Vector2 */
function vector2(v: unknown): unknown {
  if (typeof v === 'number') return new THREE.Vector2(v, v);
  if (Array.isArray(v) && v.length === 2) return new THREE.Vector2(v[0], v[1]);
  return v;
}

/** 每個 toon 材質自己的階梯貼圖（改階數、亮度時直接改內容，不用重新編譯） */
const toonRamps = new WeakMap<THREE.Material, THREE.DataTexture>();
const RAMP_SIZE = 128;

/** 設定 toon 的明暗階數與最暗的亮度（都是預設值時用 three.js 內建的一明一暗） */
function setToonRamp(m: THREE.MeshToonMaterial, steps = 2, shade = 0.7): void {
  let tex = toonRamps.get(m);
  if (steps === 2 && shade === 0.7) {
    if (tex && m.gradientMap === tex) m.gradientMap = null;
    return;
  }
  if (!tex) {
    tex = new THREE.DataTexture(new Uint8Array(RAMP_SIZE), RAMP_SIZE, 1, THREE.RedFormat);
    toonRamps.set(m, tex);
    m.addEventListener('dispose', () => toonRamps.get(m)?.dispose());
  }
  const n = Math.min(8, Math.max(2, Math.round(steps)));
  const data = tex.image.data as Uint8Array;
  for (let i = 0; i < RAMP_SIZE; i++) {
    // 橫軸是「法線與光的夾角」-1～1：背光的一半都是最暗的，向光的一半分成 n 階
    const t = Math.max(0, ((i + 0.5) / RAMP_SIZE) * 2 - 1);
    const level = Math.min(n - 1, Math.floor(t * n)) / (n - 1);
    data[i] = Math.round((shade + (1 - shade) * level) * 255);
  }
  tex.needsUpdate = true;
  m.gradientMap = tex;
}

function params<P extends object>(p: MaterialParams<P>, textures: TextureSource): P {
  const { side, blending, repeat, wrap, offset, rotation, ormMap, ...rest } = p as MaterialParams<P> &
    Record<string, unknown>;
  const out: Record<string, unknown> = { ...rest };
  // ORM（glTF 常見）：一張圖的紅色 AO、綠色粗糙度、藍色金屬度；自己另外指定的槽優先
  if (ormMap !== undefined && ormMap !== null)
    for (const key of ['aoMap', 'roughnessMap', 'metalnessMap'])
      if (out[key] === undefined || out[key] === null) out[key] = ormMap;
  if (side !== undefined) out.side = typeof side === 'string' ? SIDES[side] : side;
  if (blending !== undefined) out.blending = typeof blending === 'string' ? BLENDINGS[blending] : blending;
  if (out.normalScale !== undefined) out.normalScale = vector2(out.normalScale);
  if (out.clearcoatNormalScale !== undefined) out.clearcoatNormalScale = vector2(out.clearcoatNormalScale);
  // 材質檔用 0 代表「不吸收」（JSON 不能寫 Infinity）
  if (out.attenuationDistance === 0) out.attenuationDistance = Number.POSITIVE_INFINITY;
  const rep = repeat === undefined ? null : typeof repeat === 'number' ? ([repeat, repeat] as const) : repeat;
  const off = Array.isArray(offset) && (offset[0] || offset[1]) ? (offset as readonly [number, number]) : null;
  const rot = typeof rotation === 'number' && rotation ? rotation : null;
  for (const key of TEXTURE_KEYS) {
    const v = out[key];
    const options: TextureOptions = {
      colorSpace: COLOR_TEXTURES.has(key) ? 'srgb' : 'none',
      repeat: rep,
      wrap: wrap ?? null,
      ...(off ? { offset: off } : {}),
      ...(rot ? { rotation: rot } : {}),
    };
    if (typeof v === 'string') out[key] = textures(v, options);
    else if (v instanceof THREE.Texture && (rep || wrap || off || rot)) configureTexture(v, options);
  }
  return out as unknown as P;
}

// ───────── 材質檔 { material: 網址 } ─────────

type FileParams = Pick<MaterialFile, 'params'> & Partial<Pick<MaterialFile, 'type'>>;

/** 套用過材質檔的材質：上次設定了哪些參數 */
interface AppliedState {
  /** 上次設定的參數名稱（換內容時，這次沒寫的恢復成預設值） */
  keys: Set<string>;
  /** 會影響著色器的設定（變了才重新編譯） */
  shape: string;
}
const appliedStates = new WeakMap<THREE.Material, AppliedState>();

/** 材質檔的種類對應的 three.js 材質（standard 也用 MeshPhysicalMaterial：兩種互換不用換物件） */
const FILE_CLASSES = {
  pbr: THREE.MeshPhysicalMaterial,
  basic: THREE.MeshBasicMaterial,
  toon: THREE.MeshToonMaterial,
} as const;
type FileClass = keyof typeof FILE_CLASSES;
const classOf = (type: string | undefined): FileClass => (type === 'basic' || type === 'toon' ? type : 'pbr');
const fileDefaults = new Map<string, THREE.Material>();

/** 影響著色器的設定：用哪些貼圖、透明、雙面、混合、鏤空、平面著色、頂點顏色 */
function materialShape(material: THREE.Material): string {
  const m = material as THREE.MeshPhysicalMaterial & { gradientMap?: THREE.Texture | null };
  // 換一張貼圖也重新建立（綁定的貼圖跟著換）
  const maps = TEXTURE_KEYS.map((k) => (m as unknown as Record<string, THREE.Texture | null>)[k]?.uuid ?? '').join(',');
  return [
    maps,
    m.gradientMap?.uuid ?? '',
    m.transparent,
    m.side,
    m.blending,
    m.alphaTest > 0,
    m.flatShading,
    m.vertexColors,
    m.depthWrite,
  ].join('|');
}

/**
 * 建立可以套用這個種類材質檔的空材質（shaderGraph 以外）
 * @param type 材質檔的種類
 */
export const blankFileMaterial = (type?: string): THREE.Material => new FILE_CLASSES[classOf(type)]();

/**
 * 把材質檔的內容套到一個材質（材質描述 { material } 與材質編輯器的預覽用；shaderGraph 以外的種類）：
 * 上次有、這次沒寫的參數恢復成預設值；只有影響著色器的設定變了才 needsUpdate（拖滑桿時不會重新編譯）。
 * @param material 要套用的材質（類別要對：standard、physical 用 MeshPhysicalMaterial，見 blankFileMaterial）
 * @param file 材質檔（null：恢復成預設值）
 * @param textures 取得貼圖的方式
 */
export function applyMaterialFile(
  material: THREE.Material,
  file: FileParams | null,
  textures: TextureSource = loadTexture,
): void {
  let st = appliedStates.get(material);
  if (!st) appliedStates.set(material, (st = { keys: new Set(), shape: materialShape(material) }));
  let defaultMaterial = fileDefaults.get(material.type);
  if (!defaultMaterial)
    fileDefaults.set(material.type, (defaultMaterial = new (material.constructor as new () => THREE.Material)()));
  const { steps, shade, ...given } = (file?.params ?? {}) as Record<string, unknown>;
  const values = params(given as MaterialParams<THREE.MeshPhysicalMaterialParameters>, textures) as Record<
    string,
    unknown
  >;
  const target = material as unknown as Record<string, unknown>;
  const defaults = defaultMaterial as unknown as Record<string, unknown>;
  for (const key of st.keys) {
    if (key in values) continue;
    const def = defaults[key];
    if (def instanceof THREE.Color) (target[key] as THREE.Color).copy(def);
    else if (def instanceof THREE.Vector2) target[key] = def.clone();
    else if (Array.isArray(def)) target[key] = [...def];
    else target[key] = def;
  }
  // 貼圖的參數名稱（offset 這些已經併進貼圖，不是材質的屬性）
  st.keys = new Set(Object.keys(values));
  material.setValues(values as THREE.MaterialParameters);
  if (material instanceof THREE.MeshToonMaterial)
    setToonRamp(material, steps as number | undefined, shade as number | undefined);
  const shape = materialShape(material);
  if (shape !== st.shape) {
    st.shape = shape;
    material.needsUpdate = true;
  }
}

/** 材質物件換掉時的通知：新的、舊的（舊的由收到通知的人釋放） */
export type MaterialReplaced = (next: THREE.Material, old: THREE.Material) => void;

/** 可以改開放參數的材質（ShaderPlugin 的節點圖材質） */
interface ParamMaterial extends THREE.Material {
  setGraphParams?(params: Readonly<Record<string, unknown>>): void;
}

/** 網址 → 用到它的材質 */
const fileMaterials = new Map<string, Set<FileMaterial>>();
/** 已經在聽材質檔的變更（第一次建立材質檔的材質時開始，之後一直聽） */
let listeningFiles = false;

/**
 * 一個 { material: 網址 } 描述的材質。材質檔的內容改了直接套用；換了種類（basic、toon、節點圖…）要換成另一種材質物件，
 * 這時用 onReplace 通知（網格、模型由 RenderResources 重新取用；create.mesh 換掉網格的材質）。
 */
class FileMaterial {
  material: THREE.Material;
  /** 目前的材質物件是哪一種：pbr、basic、toon，或 'graph:網址' */
  private kind: string;
  private readonly onDispose = () => {
    fileMaterials.get(this.url)?.delete(this);
  };

  constructor(
    private readonly url: string,
    private readonly textures: TextureSource,
    private readonly overrides: Readonly<Record<string, unknown>> | undefined,
    private readonly onReplace: MaterialReplaced | undefined,
  ) {
    const ready = materialFileData(url);
    const file = ready && withMaterialOverrides(ready, overrides);
    this.kind = file ? FileMaterial.kindOf(file) : 'pbr';
    this.material = this.build(file ?? null) ?? this.fallback();
    this.track();
    if (file) this.apply(file);
    else this.material.visible = false; // 載入前不顯示
  }

  private static kindOf(file: MaterialFile): string {
    return file.type === 'shaderGraph' ? `graph:${normalizeMaterialUrl(file.shader ?? '')}` : classOf(file.type);
  }

  /** 依種類建立材質；節點圖但沒有安裝 ShaderPlugin 時是 null */
  private build(file: MaterialFile | null): THREE.Material | null {
    if (file?.type !== 'shaderGraph') return blankFileMaterial(file?.type);
    const factory = materialFactories.get('shaderGraph');
    if (factory) return factory(file.shader, { shaderGraph: file.shader, params: file.params });
    log.warn(`材質檔 ${this.url} 是節點圖材質，需要先安裝 ShaderPlugin（@engine/shaders）`);
    return null;
  }

  /** 洋紅色（一看就知道少了材質），不要整個不見 */
  private fallback(): THREE.Material {
    this.kind = 'error';
    const m = new THREE.MeshPhysicalMaterial();
    applyMaterialFile(m, { params: { color: '#ff00ff', roughness: 0.6 } }, this.textures);
    return m;
  }

  private track(): void {
    this.material.name = this.url;
    this.material.addEventListener('dispose', this.onDispose);
  }

  private apply(file: MaterialFile): void {
    if (this.kind === 'error') return;
    // 節點圖材質自己決定什麼時候顯示（節點圖載入後）
    if (this.kind.startsWith('graph:')) (this.material as ParamMaterial).setGraphParams?.(file.params);
    else {
      applyMaterialFile(this.material, file, this.textures);
      this.material.visible = true;
    }
  }

  private swap(next: THREE.Material): void {
    const old = this.material;
    old.removeEventListener('dispose', this.onDispose);
    this.material = next;
    this.track();
    this.onReplace!(next, old);
  }

  /** 材質檔載入或改了 */
  update(data: MaterialFile | null, error: Error | null): void {
    if (!fileMaterials.get(this.url)?.has(this)) return; // 已經釋放
    if (!data) {
      log.warn(error?.message ?? `材質檔 ${this.url} 讀不到`);
      if (this.kind === 'pbr') {
        applyMaterialFile(this.material, { params: { color: '#ff00ff', roughness: 0.6 } }, this.textures);
        this.material.visible = true;
      } else if (this.onReplace && this.kind !== 'error') this.swap(this.fallback());
      return;
    }
    const file = withMaterialOverrides(data, this.overrides);
    const kind = FileMaterial.kindOf(file);
    if (kind !== this.kind) {
      if (this.onReplace) {
        this.kind = kind;
        const next = this.build(file) ?? this.fallback();
        // 先套好再通知（換上去就是正確的樣子）
        const old = this.material;
        this.material = next;
        this.apply(file);
        this.material = old;
        this.swap(next);
        return;
      }
      // create.material 直接拿到的材質換不了物件：用最接近的樣子顯示，並說明怎麼做
      log.warn(
        `材質檔 ${this.url} 的種類是 ${file.type}，已經建立的材質不能換種類：請先 await loadMaterialFile('${this.url}') 再 create.material`,
      );
      if (file.type === 'shaderGraph' || !(this.kind in FILE_CLASSES)) {
        this.material.visible = true;
        return;
      }
    }
    this.apply(file);
  }

  /** 開始聽材質檔的變更；還沒載入時下載 */
  start(): void {
    let set = fileMaterials.get(this.url);
    if (!set) fileMaterials.set(this.url, (set = new Set()));
    set.add(this);
    if (!listeningFiles) {
      listeningFiles = true;
      onMaterialFileChanged((changed, file, error) => {
        for (const fm of [...(fileMaterials.get(changed) ?? [])]) fm.update(file, error);
      });
    }
    if (!materialFileData(this.url))
      loadMaterialFile(this.url).then(
        (file) => this.update(file, null),
        (error: Error) => this.update(null, error),
      );
  }
}

/** 自訂的材質描述：描述裡這個鍵的值 → 材質（例如 ShaderPlugin 登記的 { shaderGraph: '網址' }） */
export type MaterialFactory = (value: unknown, desc: Readonly<Record<string, unknown>>) => THREE.Material;
const materialFactories = new Map<string, MaterialFactory>();

/**
 * 登記一種自訂的材質描述（其他模組擴充材質描述用，例如 ShaderPlugin 登記 shaderGraph）。
 * 回傳取消登記的函式。
 * @param key 描述的鍵（例如 'shaderGraph'）
 * @param factory 建立材質的函式：拿到鍵的值與整個描述
 * @example
 * const off = registerMaterialType('shaderGraph', (url) => makeGraphMaterial(String(url)));
 */
export function registerMaterialType(key: string, factory: MaterialFactory): () => void {
  materialFactories.set(key, factory);
  return () => {
    if (materialFactories.get(key) === factory) materialFactories.delete(key);
  };
}

/**
 * @param desc 材質描述，例如 '#f80'、{ standard: { color: '#f80', roughness: 0.4 } }
 * @param textures 載入貼圖的方式（測試可替換）
 * @param onReplace 材質檔換了種類、要換成另一種材質物件時呼叫（{ material } 描述才會；省略時只能維持原本的物件）
 */
export function createMaterial<D extends MaterialDesc>(
  desc: D,
  textures: TextureSource = loadTexture,
  onReplace?: MaterialReplaced,
): MaterialOf<D> {
  const d = desc as MaterialDesc;
  let m: THREE.Material;
  /** params 以外的鍵（材質檔、節點圖可以加 params） */
  const keys = typeof d === 'object' ? Object.keys(d).filter((k) => k !== 'params') : [];
  const own = typeof d === 'object' ? (d as { params?: unknown }).params : undefined;
  if (own !== undefined && (typeof own !== 'object' || own === null || Array.isArray(own)))
    throw new Error(`材質 ${JSON.stringify(desc)}：params 要是物件，例如 { color: '#cc3322' }`);
  if (typeof d === 'string' || typeof d === 'number') m = new THREE.MeshStandardMaterial({ color: d });
  else if ('standard' in d) m = new THREE.MeshStandardMaterial(params(d.standard, textures));
  else if ('physical' in d) m = new THREE.MeshPhysicalMaterial(params(d.physical, textures));
  else if ('basic' in d) m = new THREE.MeshBasicMaterial(params(d.basic, textures));
  else if ('lambert' in d) m = new THREE.MeshLambertMaterial(params(d.lambert, textures));
  else if ('phong' in d) m = new THREE.MeshPhongMaterial(params(d.phong, textures));
  else if ('toon' in d) {
    const { steps, shade, ...rest } = d.toon;
    const toon = new THREE.MeshToonMaterial(params(rest as MaterialParams<THREE.MeshToonMaterialParameters>, textures));
    if (steps !== undefined || shade !== undefined) setToonRamp(toon, steps, shade);
    m = toon;
  } else if ('normal' in d) m = new THREE.MeshNormalMaterial(params(d.normal, textures));
  else if ('material' in d && keys.length === 1) {
    if (typeof d.material !== 'string' || !d.material)
      throw new Error(`材質 ${JSON.stringify(desc)}：material 要是材質檔的網址，例如 'materials/brick.material.json'`);
    const fm = new FileMaterial(normalizeMaterialUrl(d.material), textures, d.params, onReplace);
    fm.start();
    m = fm.material;
  } else if (keys.length === 1 && materialFactories.has(keys[0])) {
    const key = keys[0];
    m = materialFactories.get(key)!((d as Record<string, unknown>)[key], d as Record<string, unknown>);
  } else if ('shaderGraph' in d)
    throw new Error(`材質 ${JSON.stringify(desc)} 是節點圖，需要先安裝 ShaderPlugin（@engine/shaders）`);
  else
    throw new Error(
      `不認識的材質描述：${JSON.stringify(desc)}（可用：standard、physical、basic、lambert、phong、toon、normal，或顏色）`,
    );
  return m as MaterialOf<D>;
}

export const isGeometryDesc = (v: unknown): v is GeometryDesc =>
  typeof v === 'object' && v !== null && !(v instanceof THREE.BufferGeometry);
export const isMaterialDesc = (v: unknown): v is MaterialDesc =>
  typeof v === 'string' ||
  typeof v === 'number' ||
  (typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof THREE.Material));

// ───────── 共用與釋放 ─────────

/** 鍵的順序不影響結果的 JSON（{ a: 1, b: 2 } 和 { b: 2, a: 1 } 是同一個描述） */
export function stableKey(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  const keys = Object.keys(value as object).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableKey((value as Record<string, unknown>)[k])}`).join(',')}}`;
}

interface Entry<T> {
  value: T;
  refs: number;
  /** 材質用到的貼圖（材質釋放時一起歸還） */
  textures?: string[];
}

/**
 * 描述建立的幾何、材質、貼圖：內容一樣的共用同一份，用參考計數管理。
 * 沒有人用的會在下一次 sweep()（每幀同步之後）釋放；同一幀裡換場景（先刪後建）可以直接重用，不會重新編譯著色器。
 * 貼圖：同一個網址、同樣設定（重複次數、色彩空間）共用一張，用到它的材質都釋放後才釋放。
 */
export class RenderResources {
  private readonly geometries = new Map<string, Entry<THREE.BufferGeometry>>();
  private readonly materials = new Map<string, Entry<THREE.Material>>();
  private readonly textures = new Map<string, Entry<THREE.Texture>>();
  private _materialVersion = 0;

  /** 材質物件被換掉的次數（材質檔換了種類時加一）：借用的人看到它變了，用 material(鍵) 重新取得 */
  get materialVersion(): number {
    return this._materialVersion;
  }

  /**
   * 目前的材質物件（借用中的；不會增加參考次數）
   * @param key acquireMaterial 時拿到的鍵
   */
  material(key: string): THREE.Material | undefined {
    return this.materials.get(key)?.value;
  }

  /**
   * 載入貼圖的方式（測試可替換）
   * @param load 載入貼圖的方式（測試可替換）
   */
  constructor(private readonly load: (url: string, options: TextureOptions) => THREE.Texture = loadTexture) {}

  /**
   * 取得描述對應的幾何（共用；用完要 release）
   * @param desc 幾何描述
   */
  acquireGeometry(desc: GeometryDesc): { key: string; value: THREE.BufferGeometry } {
    return this.acquire(this.geometries, `g${stableKey(desc)}`, () => createGeometry(desc));
  }

  /**
   * 取得描述對應的材質（共用；用完要 release）
   * @param desc 材質描述
   */
  acquireMaterial(desc: MaterialDesc): { key: string; value: THREE.Material } {
    const key = `m${stableKey(desc)}`;
    const found = this.materials.get(key);
    if (found) {
      found.refs++;
      return { key, value: found.value };
    }
    const used: string[] = [];
    const value: THREE.Material = createMaterial(
      desc,
      (url, options) => {
        const t = this.acquire(this.textures, `t${stableKey({ url, ...options })}`, () => this.load(url, options));
        used.push(t.key);
        return t.value;
      },
      (next, old) => {
        entry.value = next;
        this._materialVersion++;
        old.dispose();
      },
    );
    const entry: Entry<THREE.Material> = { value, refs: 1, textures: used };
    this.materials.set(key, entry);
    return { key, value };
  }

  /**
   * 歸還（參考次數減一；沒人用的在下一次 sweep 釋放）
   * @param key acquire 時拿到的鍵
   */
  release(key: string): void {
    const map = key[0] === 'g' ? this.geometries : key[0] === 't' ? this.textures : this.materials;
    const entry = map.get(key) as Entry<unknown> | undefined;
    if (entry && entry.refs > 0) entry.refs--;
  }

  /** 釋放沒有人用的（材質先釋放，歸還它的貼圖，再釋放沒有材質在用的貼圖） */
  sweep(): void {
    for (const map of [this.geometries, this.materials, this.textures] as Map<string, Entry<{ dispose(): void }>>[]) {
      for (const [key, entry] of map) {
        if (entry.refs > 0) continue;
        entry.value.dispose();
        for (const t of entry.textures ?? []) this.release(t);
        map.delete(key);
      }
    }
  }

  /** 目前的數量（除錯、測試用） */
  get stats(): {
    /** 幾何數量 */
    geometries: number;
    /** 材質數量 */
    materials: number;
    /** 貼圖數量 */
    textures: number;
  } {
    return { geometries: this.geometries.size, materials: this.materials.size, textures: this.textures.size };
  }

  /** 釋放全部 */
  dispose(): void {
    for (const map of [this.geometries, this.materials, this.textures] as Map<string, Entry<{ dispose(): void }>>[]) {
      for (const e of map.values()) e.value.dispose();
      map.clear();
    }
  }

  private acquire<T>(map: Map<string, Entry<T>>, key: string, create: () => T): { key: string; value: T } {
    let entry = map.get(key);
    if (!entry) map.set(key, (entry = { value: create(), refs: 0 }));
    entry.refs++;
    return { key, value: entry.value };
  }
}
