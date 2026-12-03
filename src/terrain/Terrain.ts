/**
 * Terrain 元件：載入地形檔案（地形編輯器存的 public/terrain/*.terrain.json），建立網格與貼圖混合的材質。
 *
 * 場景檔：<Entity><Transform/><Terrain src="terrain/island.terrain.json"/></Entity>
 * 程式：  world.spawn(Transform, Terrain.with({ src: 'terrain/island.terrain.json' }))
 *        terrain.heightAt(world, e, x, z)   // 世界座標 (x, z) 的地面高度
 *
 * - 地形的中心在實體的位置；可以移動、繞上方向旋轉、縮放（不要繞 x、z 軸傾斜）
 * - 改 src 換地形；開發時存檔後自動重新載入
 * - 程式也可以直接給 data（例如程式產生的地形），這時 src 留空
 */
import * as THREE from 'three';
import type { AssetManager } from '../assets/AssetManager';
import { AssetsKey } from '../assets/keys';
import { createLogger } from '../core/Logger';
import type { Entity, World } from '../ecs';
import { defineComponent } from '../ecs/Component';
import { SceneObject } from '../render/components';
import { Transform } from '../scene';
import { type ComponentCodec, plainCodec } from '../scene/SceneFile';
import type { GridRect } from './heightmap';
import {
  createSplatTexture,
  createTerrainGeometry,
  createTerrainMaterial,
  type TerrainMaterial,
  updateTerrainGeometry,
} from './mesh';
import { type TerrainData, loadTerrain } from './terrainData';
import { normalizeTerrainUrl } from './terrainFile';

const log = createLogger('terrain');

/** 地形的載入狀態 */
export type TerrainStatus = 'idle' | 'loading' | 'ready' | 'error';

/** Terrain 元件的資料 */
export interface TerrainComponentData {
  /** 地形檔案的網址（例如 'terrain/island.terrain.json'）；空字串時用 data */
  src: string;
  /** 投射陰影（地形擋住別的東西的光；山很多時才需要） */
  castShadow: boolean;
  /** 接收陰影 */
  receiveShadow: boolean;
  /** 以下由系統填寫：載入狀態 */
  status: TerrainStatus;
  /** 載入失敗時的錯誤 */
  error: Error | null;
  /** 地形資料（src 載入後由系統填寫；程式也可以直接給） */
  data: TerrainData | null;
}

/** 地形元件：載入地形檔案，建立網格、材質 */
export const Terrain = defineComponent<TerrainComponentData>('Terrain', () => ({
  src: '',
  castShadow: false,
  receiveShadow: true,
  status: 'idle',
  error: null,
  data: null,
}));

/** Terrain 的場景檔存讀規則：src、陰影（地形資料是執行時的資料，不存） */
export const terrainCodec: ComponentCodec<TerrainComponentData> = plainCodec(Terrain, {
  skip: ['status', 'error', 'data'],
});

/** 建立好的地形物件（網格、材質），編輯器改高度、畫貼圖時直接更新它 */
export interface TerrainView {
  /** 網格 */
  mesh: THREE.Mesh;
  /** 材質與可以即時改的設定 */
  material: TerrainMaterial;
  /** 用到的資料 */
  data: TerrainData;
}

interface Tracked {
  src: string;
  data: TerrainData | null;
  serial: number;
  view: TerrainView | null;
  textures: THREE.Texture[];
  castShadow: boolean;
  receiveShadow: boolean;
}

/** 每個世界的控制器（開發時存檔後通知它們重新載入） */
const controllers = new Set<TerrainController>();
/** 載入過的檔案（同一個檔案只抓一次；存檔後清掉） */
const cache = new Map<string, Promise<TerrainData>>();

function load(url: string): Promise<TerrainData> {
  const key = normalizeTerrainUrl(url);
  let p = cache.get(key);
  if (!p) {
    p = loadTerrain(key);
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  return p;
}

/** 複製地形資料（同一個檔案用在好幾個實體時，各自可以改高度） */
function cloneData(d: TerrainData): TerrainData {
  return { file: d.file, heights: d.heights.clone(), splat: d.splat.clone(), foliage: d.foliage?.clone() ?? null };
}

/** Terrain 的載入與建立（TerrainPlugin 安裝） */
export class TerrainController {
  private readonly tracked = new Map<Entity, Tracked>();
  private readonly results: (() => void)[] = [];
  private readonly offs: (() => void)[] = [];
  private serial = 0;

  /**
   * @param world ECS 世界
   */
  constructor(private readonly world: World) {
    controllers.add(this);
    this.offs.push(world.onRemove(Terrain, (e) => this.stop(e, true)));
  }

  /**
   * 這個實體的地形物件（還沒建立時 null；編輯器用）
   * @param e 有 Terrain 的實體
   */
  viewOf(e: Entity): TerrainView | null {
    return this.tracked.get(e)?.view ?? null;
  }

  /**
   * 程式改了地形資料的高度或貼圖混合之後呼叫：更新網格（只更新 rect 的範圍）與貼圖混合
   * @param e 有 Terrain 的實體
   * @param rect 改到的高度範圍（applyHeightBrush 的回傳值；不給時全部更新）
   * @example
   * const rect = applyHeightBrush(data.heights, 'lower', brush, 0.5);
   * terrainPlugin.controller.refresh(ground, rect);
   */
  refresh(e: Entity, rect?: GridRect | null): void {
    const view = this.tracked.get(e)?.view;
    if (!view) return;
    if (rect !== null) updateTerrainGeometry(view.mesh.geometry, view.data.heights, rect);
    view.material.splat.needsUpdate = true;
  }

  /** 每幀呼叫：套用載入結果、偵測 src、data、陰影的變更 */
  update(): void {
    for (const apply of this.results.splice(0)) apply();
    this.world.query([Terrain]).each((e, t) => {
      const tr = this.tracked.get(e);
      if (!tr || tr.src !== t.src || (!t.src && t.data !== tr.data)) {
        if (tr) this.stop(e, false);
        this.start(e, t);
      } else if (t.data && t.data !== tr.data && t.status === 'ready') {
        // 程式換了 data（src 有值時是重新載入的結果）
        this.build(e, tr, t.data);
      } else if (tr.view && (tr.castShadow !== t.castShadow || tr.receiveShadow !== t.receiveShadow)) {
        tr.view.mesh.castShadow = tr.castShadow = t.castShadow;
        tr.view.mesh.receiveShadow = tr.receiveShadow = t.receiveShadow;
      }
    });
  }

  /**
   * 這個網址的地形重新載入（開發伺服器通知存檔時）
   * @param path 地形檔案的網址
   */
  reload(path: string): void {
    const key = normalizeTerrainUrl(path);
    for (const [e, tr] of this.tracked) {
      if (!tr.src || normalizeTerrainUrl(tr.src) !== key) continue;
      const t = this.world.get(e, Terrain);
      if (t) this.fetch(e, tr, t);
    }
  }

  /** 移除所有地形 */
  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const e of [...this.tracked.keys()]) this.stop(e, false);
    this.results.length = 0;
    controllers.delete(this);
  }

  private start(e: Entity, t: TerrainComponentData): void {
    const tr: Tracked = {
      src: t.src,
      data: null,
      serial: 0,
      view: null,
      textures: [],
      castShadow: t.castShadow,
      receiveShadow: t.receiveShadow,
    };
    this.tracked.set(e, tr);
    t.error = null;
    if (t.src) {
      t.data = null;
      this.fetch(e, tr, t);
    } else if (t.data) {
      this.build(e, tr, t.data);
      t.status = 'ready';
    } else t.status = 'idle';
  }

  private fetch(e: Entity, tr: Tracked, t: TerrainComponentData): void {
    const serial = (tr.serial = ++this.serial);
    t.status = 'loading';
    load(tr.src).then(
      (data) =>
        this.results.push(() => {
          if (this.tracked.get(e) !== tr || tr.serial !== serial) return;
          const comp = this.world.get(e, Terrain);
          if (!comp) return;
          comp.data = cloneData(data);
          comp.status = 'ready';
          comp.error = null;
          this.build(e, tr, comp.data);
        }),
      (error: Error) =>
        this.results.push(() => {
          if (this.tracked.get(e) !== tr || tr.serial !== serial) return;
          const comp = this.world.get(e, Terrain);
          if (!comp) return;
          comp.status = 'error';
          comp.error = error;
          log.error(`地形 ${tr.src} 載入失敗：${error.message}`);
        }),
    );
  }

  /** 建立網格與材質（換掉舊的） */
  private build(e: Entity, tr: Tracked, data: TerrainData): void {
    this.disposeView(tr);
    tr.data = data;
    const t = this.world.get(e, Terrain)!;
    const textures = data.file.layers.map((l) => (l.texture ? this.texture(l.texture, tr) : null));
    const splat = createSplatTexture(data.splat);
    const material = createTerrainMaterial(data.file.layers, splat, textures);
    const mesh = new THREE.Mesh(createTerrainGeometry(data.heights), material.material);
    mesh.name = 'terrain';
    mesh.castShadow = tr.castShadow = t.castShadow;
    mesh.receiveShadow = tr.receiveShadow = t.receiveShadow;
    tr.view = { mesh, material, data };
    this.world.add(e, SceneObject).object = mesh;
  }

  /** 載入一層的貼圖（重複、sRGB）；載入完成前是白色 */
  private texture(url: string, tr: Tracked): THREE.Texture {
    const tex = new THREE.Texture();
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    tr.textures.push(tex);
    const assets = this.world.getResource(AssetsKey) as AssetManager | undefined;
    const loaded: Promise<THREE.Texture> = assets
      ? assets.load(url, 'texture')
      : new THREE.TextureLoader().loadAsync(url);
    loaded.then(
      (src) => {
        tex.image = src.image;
        tex.needsUpdate = true;
      },
      (error: Error) => log.warn(`地形的貼圖 ${url} 載入失敗：${error.message}`),
    );
    return tex;
  }

  private disposeView(tr: Tracked): void {
    if (!tr.view) return;
    tr.view.mesh.geometry.dispose();
    tr.view.material.material.dispose();
    tr.view.material.splat.dispose();
    for (const tex of tr.textures) tex.dispose();
    tr.textures = [];
    tr.view = null;
  }

  private stop(e: Entity, removed: boolean): void {
    const tr = this.tracked.get(e);
    if (!tr) return;
    this.tracked.delete(e);
    const mesh = tr.view?.mesh;
    this.disposeView(tr);
    const so = this.world.isAlive(e) ? this.world.get(e, SceneObject) : undefined;
    if (so && mesh && so.object === mesh) {
      if (removed) this.world.remove(e, SceneObject);
      else so.object = null;
    }
  }
}

/**
 * 地形檔案改了：重新抓這個檔案，用到它的地形換上新的內容（開發伺服器通知時呼叫）
 * @param path 地形檔案或它旁邊的圖的網址（例如 'terrain/island.height.png'）
 */
export function terrainFileChanged(path: string): void {
  const m = /^(.*)\.(terrain\.json|height\.png|splat\.png|foliage\.png)$/.exec(normalizeTerrainUrl(path));
  if (!m) return;
  const url = `${m[1]}.terrain.json`;
  cache.delete(url);
  for (const c of controllers) c.reload(url);
}

// Vite 開發伺服器：tools/terrain-files-plugin.ts 在地形檔案存檔時送出（打包後整段會被去掉）
if (import.meta.hot) {
  import.meta.hot.on('hero:file-changed', (data: { path: string }) => terrainFileChanged(data.path));
}

// ───────── 查詢 ─────────

const _inv = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _n = [0, 0, 0];

/**
 * 世界座標 (x, z) 的地面高度（世界座標的 y）；地形還沒載入、或 (x, z) 不在地形上時回傳 NaN
 * @param world ECS 世界
 * @param e 有 Terrain 的實體
 * @param x 世界座標的 x
 * @param z 世界座標的 z
 * @example
 * const y = terrainHeightAt(world, island, player.x, player.z);
 */
export function terrainHeightAt(world: World, e: Entity, x: number, z: number): number {
  const data = world.get(e, Terrain)?.data;
  const tr = world.get(e, Transform);
  if (!data || !tr) return Number.NaN;
  _inv.copy(tr.worldMatrix).invert();
  _p.set(x, 0, z).applyMatrix4(_inv);
  if (!data.heights.contains(_p.x, _p.z)) return Number.NaN;
  _p.y = data.heights.sample(_p.x, _p.z);
  return _p.applyMatrix4(tr.worldMatrix).y;
}

/**
 * 世界座標 (x, z) 的地面法線（世界座標的方向），寫進 out；不在地形上時回傳 false
 * @param world ECS 世界
 * @param e 有 Terrain 的實體
 * @param x 世界座標的 x
 * @param z 世界座標的 z
 * @param out 結果（單位向量）
 */
export function terrainNormalAt(world: World, e: Entity, x: number, z: number, out: THREE.Vector3): boolean {
  const data = world.get(e, Terrain)?.data;
  const tr = world.get(e, Transform);
  if (!data || !tr) return false;
  _inv.copy(tr.worldMatrix).invert();
  _p.set(x, 0, z).applyMatrix4(_inv);
  if (!data.heights.contains(_p.x, _p.z)) return false;
  data.heights.normal(_p.x, _p.z, _n);
  // 法線用反轉置矩陣換到世界座標（縮放不一樣時方向才對）
  out.set(_n[0], _n[1], _n[2]).transformDirection(_inv.transpose());
  return true;
}
