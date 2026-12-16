/**
 * 烘焙的光影（BakedLighting）：把外部（例如 Blender）烘焙好的光照貼圖（lightmap）與環境遮蔽（AO）套到模型上。
 *
 * 場景檔：
 *   <Entity id="ship">
 *     <Model url="models/ship.glb"/>
 *     <BakedLighting lightMap="models/ship/baked/{name}_Lightmap.hdr" aoMap="models/ship/baked/{name}_AO.png" unlit="true"/>
 *   </Entity>
 * - {name}：模型最上層的物件名稱（每個物件各有一組烘焙貼圖時；Blender 依物件名稱存檔）
 * - unlit true：換成不受燈光影響的材質，最終顏色 = 底色 × 光照貼圖 × AO（光影全部烘焙好，和 Blender 的結果一樣）；
 *   false：保留原本的材質（受場景燈光影響），光照貼圖當成額外的間接光
 * - 光照貼圖用 .hdr（Blender 的 EXR 用 node tools/exr-to-hdr.mjs 轉）或 PNG；UV 用 uv（第幾組，預設 0）
 *
 * 程式：loadBakedTexture、bakedMaterial（自己組合材質時用）。
 */
import * as THREE from 'three';
import { defineComponent } from '../ecs/Component';
import type { Entity } from '../ecs/Entity';
import type { World } from '../ecs/World';
import { type ComponentCodec, plainCodec } from '../scene/SceneFile';

/** 烘焙的光影的欄位 */
export interface BakedLightingData {
  /** 光照貼圖（相對於 public；{name} 換成最上層物件的名稱；'' 沒有） */
  lightMap: string;
  /** 環境遮蔽貼圖（同上；'' 沒有） */
  aoMap: string;
  /** 光照貼圖的亮度倍率（1 = 和烘焙的一樣） */
  intensity: number;
  /** 環境遮蔽的強度（0 不套用～1 完整） */
  aoIntensity: number;
  /** true：換成不受燈光影響的材質（光影全部烘焙好）；false：保留原本的材質 */
  unlit: boolean;
  /** 貼圖用第幾組 UV（0 或 1） */
  uv: number;
}

/** 烘焙的光影元件 */
export const BakedLighting = defineComponent<BakedLightingData>('BakedLighting', () => ({
  lightMap: '',
  aoMap: '',
  intensity: 1,
  aoIntensity: 1,
  unlit: true,
  uv: 0,
}));

/** BakedLighting 的場景檔存讀規則 */
export const bakedLightingCodec: ComponentCodec<BakedLightingData> = plainCodec(BakedLighting, {});

const textures = new Map<string, Promise<THREE.Texture>>();

/**
 * 載入烘焙的貼圖（同一張只載入一次）：.hdr 用 HDRLoader，其他是一般圖片。
 * 照模型內嵌貼圖的慣例不上下翻轉；AO 是資料（不做色彩轉換），光照貼圖的 PNG 是 sRGB
 * @param url 相對於 public 的路徑
 * @param kind light：光照貼圖；ao：環境遮蔽
 */
export function loadBakedTexture(url: string, kind: 'light' | 'ao'): Promise<THREE.Texture> {
  const key = `${kind}:${url.replace(/^\.?\//, '')}`;
  let hit = textures.get(key);
  if (!hit) {
    hit = (async () => {
      const path = key.slice(key.indexOf(':') + 1);
      let texture: THREE.Texture;
      if (/\.hdr$/i.test(path)) {
        const { HDRLoader } = await import('three/examples/jsm/loaders/HDRLoader.js');
        texture = await new HDRLoader().loadAsync(path);
      } else {
        texture = await new THREE.TextureLoader().loadAsync(path);
        texture.colorSpace = kind === 'ao' ? THREE.NoColorSpace : THREE.SRGBColorSpace;
      }
      texture.mapping = THREE.UVMapping;
      texture.flipY = false;
      texture.needsUpdate = true;
      return texture;
    })();
    hit.catch(() => textures.delete(key));
    textures.set(key, hit);
  }
  return hit;
}

/** bakedMaterial 的選項 */
export interface BakedMaterialOptions {
  /** 光照貼圖 */
  lightMap?: THREE.Texture | null;
  /** 環境遮蔽貼圖 */
  aoMap?: THREE.Texture | null;
  /** 光照貼圖的亮度倍率（預設 1） */
  intensity?: number;
  /** 環境遮蔽的強度（預設 1） */
  aoIntensity?: number;
  /** true（預設）：不受燈光影響的材質；false：沿用原本的材質（複製一份） */
  unlit?: boolean;
  /** 底色貼圖（預設：原本材質的 map，沒有時用 emissiveMap——Blender 匯出烘焙底色時常放在那裡） */
  map?: THREE.Texture | null;
  /** 貼圖用第幾組 UV（預設 0） */
  uv?: number;
}

/**
 * 套上烘焙光影的材質（不改原本的材質）
 * @param original 原本的材質
 * @param options 貼圖與強度
 */
export function bakedMaterial(original: THREE.Material, options: BakedMaterialOptions): THREE.Material {
  const old = original as THREE.MeshStandardMaterial;
  const uv = options.uv ?? 0;
  const lightMap = options.lightMap ?? null;
  const aoMap = options.aoMap ?? null;
  for (const t of [lightMap, aoMap]) if (t) t.channel = uv;
  if (options.unlit === false) {
    const m = old.clone();
    m.lightMap = lightMap;
    m.lightMapIntensity = options.intensity ?? 1;
    m.aoMap = aoMap;
    m.aoMapIntensity = options.aoIntensity ?? 1;
    m.needsUpdate = true;
    return m;
  }
  return new THREE.MeshBasicMaterial({
    name: old.name,
    map: options.map !== undefined ? options.map : (old.map ?? old.emissiveMap ?? null),
    color: old.map || old.emissiveMap ? 0xffffff : (old.color ?? 0xffffff),
    lightMap,
    // three.js 的基本材質會把光照貼圖除以 π，這裡乘回來（和烘焙的亮度一樣）
    lightMapIntensity: Math.PI * (options.intensity ?? 1),
    aoMap,
    aoMapIntensity: options.aoIntensity ?? 1,
    side: old.side,
    transparent: old.transparent,
    opacity: old.opacity,
    alphaTest: old.alphaTest,
  });
}

/**
 * 模型最上層的物件名稱（{name} 用）
 * @param mesh 網格
 * @param root 模型的根
 */
function topName(mesh: THREE.Object3D, root: THREE.Object3D): string {
  let o = mesh;
  while (o.parent && o.parent !== root) o = o.parent;
  return o === root ? mesh.name : o.name;
}

/**
 * 把烘焙的光影套到一個物件底下所有的網格（已經套過的跳過）；回傳套了幾個
 * @param root 物件（模型的根）
 * @param data 設定
 */
export async function applyBakedLighting(root: THREE.Object3D, data: BakedLightingData): Promise<number> {
  const key = JSON.stringify(data);
  const meshes: THREE.Mesh[] = [];
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh && m.userData.bakedLighting !== key) meshes.push(m);
  });
  await Promise.all(
    meshes.map(async (mesh) => {
      const name = topName(mesh, root);
      const url = (t: string) => (t ? t.replaceAll('{name}', name) : '');
      const [lightMap, aoMap] = await Promise.all([
        data.lightMap ? loadBakedTexture(url(data.lightMap), 'light') : null,
        data.aoMap ? loadBakedTexture(url(data.aoMap), 'ao') : null,
      ]);
      // 第一次套用時記下原本的材質（之後改設定從原本的材質重新做）
      const original = (mesh.userData.bakedOriginal ??= mesh.material) as THREE.Material | THREE.Material[];
      const make = (m: THREE.Material) =>
        bakedMaterial(m, {
          lightMap,
          aoMap,
          intensity: data.intensity,
          aoIntensity: data.aoIntensity,
          unlit: data.unlit,
          uv: data.uv,
        });
      const current = mesh.material;
      mesh.material = Array.isArray(original) ? original.map(make) : make(original);
      if (current !== original) for (const m of Array.isArray(current) ? current : [current]) m.dispose();
      mesh.userData.bakedLighting = key;
    }),
  );
  return meshes.length;
}

/**
 * 每幀檢查有 BakedLighting 的實體：物件（模型載入完成）或設定改了就套用（RenderPlugin 安裝時建立）
 * @param world 世界
 * @param objectOf 實體的 three.js 物件
 */
export function bakedLightingSystem(
  world: World,
  objectOf: (e: Entity) => THREE.Object3D | undefined,
): (time: number) => void {
  const state = new Map<Entity, { object: THREE.Object3D; key: string; count: number; at: number; busy: boolean }>();
  return (time) => {
    for (const e of state.keys()) if (!world.has(e, BakedLighting)) state.delete(e);
    world.query([BakedLighting]).each((e, data) => {
      const object = objectOf(e);
      if (!object) return;
      const key = JSON.stringify(data);
      const s = state.get(e);
      // 模型的子物件可能晚一點才出現：每秒重新數一次網格
      if (s && s.object === object && s.key === key && (s.busy || time - s.at < 1)) return;
      let count = 0;
      object.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) count++;
      });
      if (s && s.object === object && s.key === key && s.count === count) {
        s.at = time;
        return;
      }
      const entry = { object, key, count, at: time, busy: true };
      state.set(e, entry);
      applyBakedLighting(object, { ...data })
        .catch((error: Error) => console.warn(`BakedLighting：${error.message}`))
        .finally(() => {
          entry.busy = false;
        });
    });
  };
}
