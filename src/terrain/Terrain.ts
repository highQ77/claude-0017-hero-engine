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
 * - 有 PhysicsPlugin 時自動加上高度場的碰撞體（Collider shape 'heightfield'）；collider: false 時不加
 */
import { lakeQuads } from './lakes';
import * as THREE from 'three';
import type { AssetManager } from '../assets/AssetManager';
import { AssetsKey } from '../assets/keys';
import { createLogger } from '../core/Logger';
import { Collider } from '../physics/components';
import { PhysicsKey } from '../physics/keys';
import type { Entity, World } from '../ecs';
import { defineComponent } from '../ecs/Component';
import { SceneObject } from '../render/components';
import { RenderKey } from '../render/keys';
import { Parent, Transform } from '../scene';
import { type ComponentCodec, plainCodec } from '../scene/SceneFile';
import {
  createFoliageMeshes,
  foliageMeshCount,
  type FoliageChunkMesh,
  updateFoliageMeshes,
  FOLIAGE_CHUNK,
  foliageDefCollider,
  foliageDefGeometry,
  type FoliagePart,
  type FoliageRect,
  foliagePartsFromModel,
  foliageShapeMaterial,
  foliageSpacing,
  scatterFoliage,
} from './foliage';
import type { FoliageContext } from './foliageScatter';
import type { GridRect } from './heightmap';
import { ChannelMap, applyHeightBrush, type HeightTool, type HeightToolOptions, type TerrainBrush } from './brushes';
import { type GpuBrushRenderer, GpuHeightBrush } from './gpuBrush';
import {
  createSplatTexture,
  createHeightTexture,
  createWaterMesh,
  createTerrainMaterial,
  createTerrainObject,
  fitTerrainBounds,
  terrainMeshes,
  type HeightCopier,
  type TerrainMaterial,
  terrainRaycast,
  updateTerrainHeights,
  createEdgeTexture,
  updateEdgeTexture,
} from './mesh';
import { type TerrainData, isHole, loadTerrain } from './terrainData';
import { type FoliageImpostor, type ImpostorRenderer, createFoliageImpostor, foliageLod } from './foliageImpostor';
import { createRiverMesh } from './paths';
import { createRoadObject } from './roads';
import { bakeGeometry, propMatrix } from './props';
import { createDecalMesh, decalGeometry } from './decals';
import { createHoleRim } from './holeRim';
import { setPrebuiltMesh, takePrebuiltMesh } from './meshArrays';
import { scatterFoliageInWorker, terrainWorkerAvailable } from './terrainWorker';
import { surfaceTexture } from './surfaceTexture';
import {
  defaultTerrainWater,
  normalizeTerrainUrl,
  type TerrainFoliageDef,
  type TerrainFoliageShape,
  type TerrainPropDef,
  type TerrainWaterDef,
} from './terrainFile';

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
  /** 有 PhysicsPlugin 時自動加上碰撞體（Collider shape 'heightfield'，高度改了自動更新），預設 true */
  collider: boolean;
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
  collider: true,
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
  /** 網格（植被是它的子物件） */
  mesh: THREE.Mesh;
  /** 植被（每種植被、每個區塊的 InstancedMesh） */
  foliage: THREE.Group;
  /** 水面（地形檔案有 water 時；沒有時 null） */
  water: THREE.Mesh | null;
  /** 河的水面（地形檔案的 paths 裡的河） */
  rivers: THREE.Group;
  /** 路面、橋、隧道口的網格（地形檔案的 paths 裡的路） */
  roads: THREE.Group;
  /** 湖、池塘的水面（地形檔案的 lakes） */
  lakes: THREE.Group;
  /** 擺在地形上的模型（地形檔案的 props；第 i 個子物件是第 i 個模型，載入完成前是空的群組） */
  props: THREE.Group;
  /** 貼花（地形檔案的 decals；第 i 個子物件是第 i 個貼花） */
  decals: THREE.Group;
  /** 洞口的岩石（地形檔案的 holeRim） */
  rim: THREE.Group;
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
  /** 自動加上的 Collider（移除地形或關掉 collider 時一起拿掉） */
  autoCollider: boolean;
  /** 每種植被 */
  foliage: FoliageType[];
  /** 植被重建的次數（Worker 的結果回來時用來判斷是不是舊的） */
  foliageVersion: number;
  /** 正在畫的一筆（beginStroke～endStroke）：改到的範圍；碰撞體、植被等放開滑鼠才更新 */
  stroke?: { rect: GridRect | null } | null;
  /** GPU 上的高度筆刷（WebGPU、用到時才建立） */
  gpuBrush?: GpuHeightBrush | null;
  /** 模型、橋、隧道口的碰撞體（有物理時） */
  extraColliders?: Entity[];
}

interface FoliageType {
  def: TerrainFoliageDef;
  /** 零件（模型載入完成前是 null） */
  parts: FoliagePart[] | null;
  /** 內建形狀的零件是自己建立的（移除時 dispose） */
  ownParts: boolean;
  /** 區塊 'ci,cj' → InstancedMesh */
  chunks: Map<string, FoliageChunkMesh[]>;
  /** 每一棵的碰撞體實體（每一塊區塊一組） */
  colliders: Map<string, Entity[]>;
  /** 碰撞體要重建的區塊（'all'：全部）；植被改完停一下才重建，畫植被時不會每幀重建 */
  colliderDirty?: Set<string> | 'all';
  /** 上次植被改了的時間（毫秒） */
  colliderTime?: number;
  /** 遠處用的假植被（def.impostor 有設、有繪製器時才有） */
  impostor?: FoliageImpostor | null;
}

/** 內建形狀的材質：同樣的形狀、顯示距離共用一個（地形重建時不用重新編譯著色器） */
const shapeMaterials = new Map<string, THREE.Material>();

/**
 * 內建形狀共用的材質
 * @param shape 形狀
 * @param distance 顯示距離（公尺；0 是一直畫）
 */
function sharedShapeMaterial(shape: TerrainFoliageShape, distance: number): THREE.Material {
  const key = `${shape}:${distance}`;
  let m = shapeMaterials.get(key);
  if (!m) shapeMaterials.set(key, (m = foliageShapeMaterial(shape, distance)));
  return m;
}

/** 背景編譯著色器時暫時放的圖層（攝影機看不到） */
const COMPILE_LAYER = 31;

/** 植被停止改變多久之後重建碰撞體（毫秒） */
const FOLIAGE_COLLIDER_DELAY = 250;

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
  const heights = d.heights.clone();
  // Worker 載入時算好的網格頂點：第一個用的實體拿去（之後的自己算）
  const mesh = takePrebuiltMesh(d.heights);
  if (mesh) setPrebuiltMesh(heights, mesh);
  return {
    file: d.file,
    heights,
    splat: d.splat.clone(),
    foliage: d.foliage?.clone() ?? null,
    splat2: d.splat2?.clone() ?? null,
    foliage2: d.foliage2?.clone() ?? null,
    holes: d.holes?.clone() ?? null,
  };
}

/** Terrain 的載入與建立（TerrainPlugin 安裝） */
export class TerrainController {
  /** 高度筆刷（paintHeights）在 WebGPU 時用 GPU 算，預設 true；false 時一律在 CPU 上算 */
  gpuBrush = true;
  /**
   * 材質一開始就能挖洞（地形編輯器用）：第一次挖洞時不用重建材質、重新編譯著色器（會卡一下）。
   * 遊戲裡不用設：沒有洞的地形不需要多算這一步
   */
  holesReady = false;
  private readonly tracked = new Map<Entity, Tracked>();
  private readonly results: (() => void)[] = [];
  private readonly offs: (() => void)[] = [];
  private serial = 0;
  /** 還在 Worker 裡算的植被（整個重建） */
  private foliageJobs = 0;
  /** whenIdle 等待中的 */
  private idleWaiters: (() => void)[] = [];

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
    const tr0 = this.tracked.get(e);
    const view = tr0?.view;
    if (!view) return;
    if (rect !== null) {
      const hm = view.data.heights;
      const tex = view.material.heights;
      // 換了格點數（例如重新取樣）：著色器裡的格點數不一樣了，重建網格與材質
      if (tex.image.width !== hm.cols || tex.image.height !== hm.rows) {
        this.build(e, this.tracked.get(e)!, view.data);
        return;
      }
      updateTerrainHeights(view.mesh.geometry, tex, hm, rect, this.copier());
      this.placeProps(view);
      this.placeDecals(view);
      // 改到邊上：邊外面一格（沒有相鄰區塊的往外延伸）跟著更新
      if (
        view.material.edges &&
        (!rect || rect.c0 <= 1 || rect.r0 <= 1 || rect.c1 >= hm.cols - 2 || rect.r1 >= hm.rows - 2)
      )
        updateEdgeTexture(view.material.edges, hm, view.data.file.edges);
      fitTerrainBounds(view.mesh, hm);
      // 正在畫一筆：碰撞體、植被放開滑鼠時（endStroke）才更新
      if (tr0?.stroke) {
        tr0.stroke.rect = mergeRect(tr0.stroke.rect, rect ?? fullRect(hm));
        view.material.splat.needsUpdate = true;
        if (view.material.splat2) view.material.splat2.needsUpdate = true;
        return;
      }
      this.rebuildCollider(e);
      // 植被跟著地面的高度
      const tr = this.tracked.get(e)!;
      if (tr.foliage.length)
        this.rebuildFoliage(
          e,
          tr,
          rect ? { x0: hm.xOf(rect.c0), z0: hm.zOf(rect.r0), x1: hm.xOf(rect.c1), z1: hm.zOf(rect.r1) } : undefined,
        );
    }
    view.material.splat.needsUpdate = true;
    if (view.material.splat2) view.material.splat2.needsUpdate = true;
    if (view.material.holes) view.material.holes.needsUpdate = true;
  }

  /**
   * 洞改了（data.holes）：更新畫面與碰撞體。第一次有洞（或洞全部拿掉）時重建材質
   * @param e 有 Terrain 的實體
   */
  refreshHoles(e: Entity): void {
    const tr = this.tracked.get(e);
    const view = tr?.view;
    if (!tr || !view) return;
    const m = view.material;
    const holes = view.data.holes;
    if (holes && !m.holesNode) {
      // 材質沒有洞：重建（會重新編譯著色器）
      this.build(e, tr, view.data);
      return;
    }
    if (m.holes && m.holesNode) {
      // 換成這張洞的圖（第一次挖洞、換了大小），或沒有洞時換成空的
      const want = holes ?? null;
      if (want && m.holes.image.data !== want.data) {
        const t = createSplatTexture(want);
        m.holes.dispose();
        m.holes = t;
        m.holesNode.value = t;
      } else if (!want && m.holes.image.width !== 2) {
        const t = createSplatTexture(new ChannelMap(2, 2, 1, 1));
        m.holes.dispose();
        m.holes = t;
        m.holesNode.value = t;
      } else m.holes.needsUpdate = true;
    }
    this.buildRim(view);
    this.rebuildCollider(e);
  }

  /**
   * 開始畫一筆（地形編輯器按下滑鼠時）：之後 paintHeights 改的高度，碰撞體、植被到 endStroke 才更新
   * （畫的時候不用每一下都重建）
   * @param e 有 Terrain 的實體
   */
  beginStroke(e: Entity): void {
    const tr = this.tracked.get(e);
    if (tr?.view) tr.stroke ??= { rect: null };
  }

  /**
   * 用高度筆刷改高度（和 applyHeightBrush 一樣的參數）。WebGPU 時圓形筆刷的升高、降低、平滑、整平在 GPU 上算
   * （放開滑鼠 endStroke 時才讀回 CPU 的高度圖）；其他情況在 CPU 上算並更新畫面
   * @param e 有 Terrain 的實體
   * @param tool 筆刷種類
   * @param b 筆刷
   * @param dt 這一下的秒數
   * @param options 整平的高度、雜訊的大小與種子
   * @returns 改到的格點範圍（沒有改到時 null）
   */
  paintHeights(
    e: Entity,
    tool: HeightTool,
    b: TerrainBrush,
    dt: number,
    options: HeightToolOptions = {},
  ): GridRect | null {
    const tr = this.tracked.get(e);
    const view = tr?.view;
    if (!tr || !view) return null;
    this.beginStroke(e);
    // 形狀圖、遮罩也在 GPU 上算（遮罩每一筆算一次）
    const gpu = this.gpuBrushFor(tr, tool);
    if (gpu) {
      const rect = gpu.apply(tool, b, dt, options);
      if (rect && tr.stroke) tr.stroke.rect = mergeRect(tr.stroke.rect, rect);
      return rect;
    }
    const rect = applyHeightBrush(view.data.heights, tool, b, dt, options);
    if (rect) this.refresh(e, rect);
    return rect;
  }

  /**
   * 放開滑鼠：GPU 上畫的高度讀回 CPU，再更新這一筆改到的範圍的碰撞體、植被
   * @param e 有 Terrain 的實體
   * @returns 這一筆改到的範圍（沒有改到時 null）
   */
  async endStroke(e: Entity): Promise<GridRect | null> {
    const tr = this.tracked.get(e);
    const stroke = tr?.stroke;
    if (!tr || !stroke) return null;
    tr.stroke = null;
    let rect = stroke.rect;
    if (tr.gpuBrush) {
      const r = await tr.gpuBrush.end();
      if (r) rect = mergeRect(rect, r);
    }
    const view = tr.view;
    if (!rect || !view || this.tracked.get(e) !== tr) return rect;
    fitTerrainBounds(view.mesh, view.data.heights);
    this.placeProps(view);
    this.placeDecals(view);
    if (view.data.file.holeRim) this.buildRim(view);
    this.rebuildCollider(e);
    if (view.data.file.props?.length) this.syncExtraColliders(e, tr);
    if (tr.foliage.length) {
      const hm = view.data.heights;
      this.rebuildFoliage(e, tr, {
        x0: hm.xOf(rect.c0),
        z0: hm.zOf(rect.r0),
        x1: hm.xOf(rect.c1),
        z1: hm.zOf(rect.r1),
      });
    }
    return rect;
  }

  /**
   * 畫的過程中某一點現在的高度：WebGPU 筆刷正在畫時從 GPU 讀回一格（CPU 的高度圖要放開滑鼠才更新），
   * 其他時候用 CPU 的高度圖
   * @param e 有 Terrain 的實體
   * @param x 地形座標的 x
   * @param z 地形座標的 z
   */
  async peekHeight(e: Entity, x: number, z: number): Promise<number | null> {
    const tr = this.tracked.get(e);
    if (!tr?.view) return null;
    const v = tr.gpuBrush ? await tr.gpuBrush.peek(x, z) : null;
    return v ?? tr.view.data.heights.sample(x, z);
  }

  /**
   * 先把 GPU 筆刷的著色器編譯好（地形編輯器載入地形後呼叫）：第一筆畫下去時不會卡住。
   * 用強度 0 在地形的一角畫一下（高度不變）
   * @param e 有 Terrain 的實體
   */
  async prewarmBrush(e: Entity): Promise<void> {
    const tr = this.tracked.get(e);
    const view = tr?.view;
    if (!tr || !view || tr.stroke) return;
    const gpu = this.gpuBrushFor(tr, 'raise');
    if (!gpu) return;
    const hm = view.data.heights;
    const x = hm.xOf(0);
    const z = hm.zOf(0);
    const r = Math.min(hm.cellX, hm.cellZ);
    // 一般、形狀、遮罩的分支都在同一個著色器裡，畫一次就全部編譯好
    gpu.apply('raise', { x, z, radius: r, strength: 0, falloff: 0.5 }, 0);
    await gpu.end();
  }

  /** WebGPU 而且這種筆刷算得了時的 GPU 筆刷（用到時才建立）；否則 null（在 CPU 上算） */
  private gpuBrushFor(tr: Tracked, tool: HeightTool): GpuHeightBrush | null {
    if (!this.gpuBrush || !GpuHeightBrush.supports(tool) || !tr.view) return null;
    const render = this.world.getResource(RenderKey);
    if (render?.gpuApi !== 'webgpu') return null;
    if (!tr.gpuBrush) {
      const m = tr.view.material;
      tr.gpuBrush = new GpuHeightBrush(
        render.renderer as unknown as GpuBrushRenderer,
        tr.view.data.heights,
        m.heights,
        m.heightNode,
      );
    }
    return tr.gpuBrush;
  }

  /**
   * 程式改了植被密度圖或植被種類之後呼叫：重建植被
   * @param e 有 Terrain 的實體
   * @param rect 改到的密度圖範圍（paintChannel 的回傳值）；不給時全部重建（植被種類改了時）
   * @example
   * const rect = paintChannel(data.foliage!, 0, brush, 0.5, false);
   * terrainPlugin.controller.refreshFoliage(ground, rect);
   */
  refreshFoliage(e: Entity, rect?: GridRect | null): void {
    const tr = this.tracked.get(e);
    if (!tr?.view || rect === null) return;
    const map = tr.view.data.foliage ?? tr.view.data.foliage2;
    if (rect && map) {
      this.rebuildFoliage(e, tr, {
        x0: map.xOf(rect.c0),
        z0: map.zOf(rect.r0),
        x1: map.xOf(rect.c1),
        z1: map.zOf(rect.r1),
      });
    } else {
      this.disposeFoliage(tr);
      this.buildFoliage(e, tr);
    }
  }

  /**
   * 程式改了植被（例如擺放的位置）或植被規則用到的資料（貼圖混合、路）之後呼叫：重建這個範圍的植被
   * @param e 有 Terrain 的實體
   * @param rect 地形區域座標的範圍
   */
  refreshFoliageArea(e: Entity, rect: FoliageRect): void {
    const tr = this.tracked.get(e);
    if (tr?.view) this.rebuildFoliage(e, tr, rect);
  }

  /**
   * 這個實體的植被一共幾棵（每種植被一個數字；編輯器顯示用）
   * @param e 有 Terrain 的實體
   */
  foliageCounts(e: Entity): number[] {
    const tr = this.tracked.get(e);
    return (tr?.foliage ?? []).map((t) => {
      let n = 0;
      for (const meshes of t.chunks.values()) n += meshes[0] ? foliageMeshCount(meshes[0]) : 0;
      return n;
    });
  }

  /**
   * 可以局部上傳高度貼圖的繪製器：只用 WebGPU（WebGL2 複製浮點數貼圖要看顯示卡支不支援，整張上傳比較保險）；
   * 還沒初始化、WebGL2、測試時 null：整張上傳
   */
  private copier(): HeightCopier | null {
    const render = this.world.getResource(RenderKey);
    return render?.gpuApi === 'webgpu' ? (render.renderer as unknown as HeightCopier) : null;
  }

  /**
   * 還在載入或產生：地形檔還在下載、植被還在 Worker 裡算、結果還沒套用（載入畫面用：等到 false 才進遊戲）
   */
  get busy(): boolean {
    if (this.results.length || this.foliageJobs) return true;
    let busy = false;
    this.world.query([Terrain]).each((e, t) => {
      const tr = this.tracked.get(e);
      if (t.status === 'loading') busy = true;
      // 還沒開始（下一幀才會開始載入）、或載入好了但還沒建立網格
      else if ((t.src || t.data) && t.status !== 'error' && (!tr || tr.src !== t.src || !tr.view)) busy = true;
    });
    return busy;
  }

  /**
   * 等到所有地形都載入好、植被都產生好（busy 變成 false；每幀的 update 檢查，引擎要在執行中）
   * @example
   * scenes.load('main');
   * await terrainPlugin.controller.whenIdle(); // 地形、植被都好了才關掉載入畫面
   */
  whenIdle(): Promise<void> {
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /** 每幀呼叫：套用載入結果、偵測 src、data、陰影的變更 */
  update(): void {
    for (const apply of this.results.splice(0)) apply();
    this.world.query([Terrain]).each((e, t) => {
      const tr = this.tracked.get(e);
      // 欄位被整個換掉（例如場景編輯器改了陰影）：data、status 回到預設，換回已經建立好的
      if (tr?.view && tr.src === t.src && t.data === null && t.status === 'idle') {
        t.data = tr.data;
        t.status = 'ready';
      }
      if (!tr || tr.src !== t.src || (!t.src && t.data !== tr.data)) {
        if (tr) this.stop(e, false);
        this.start(e, t);
      } else if (t.data && t.data !== tr.data && t.status === 'ready') {
        // 程式換了 data（src 有值時是重新載入的結果）
        this.build(e, tr, t.data);
      } else if (tr.view && (tr.castShadow !== t.castShadow || tr.receiveShadow !== t.receiveShadow)) {
        tr.castShadow = t.castShadow;
        tr.receiveShadow = t.receiveShadow;
        for (const m of terrainMeshes(tr.view.mesh)) {
          m.castShadow = t.castShadow;
          m.receiveShadow = t.receiveShadow;
        }
      }
      const current = this.tracked.get(e);
      if (current?.view) this.syncCollider(e, current, t);
      if (current?.view && current.foliage.length) {
        this.cullFoliage(current);
        for (const type of current.foliage) this.flushFoliageColliders(e, type);
      }
    });
    this.updateUnderwater();
    if (this.idleWaiters.length && !this.busy) for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  /** 攝影機在水面下時改掉的霧與背景（離開水面時換回來） */
  private underwater: { fog: THREE.Scene['fog']; background: THREE.Scene['background'] } | null = null;
  private readonly underwaterFog = new THREE.FogExp2(0x0d3550, 0.05);

  /** 攝影機在某個地形的水面下：霧氣、背景換成水的顏色（水面的 underwater 是 false 時不做） */
  private updateUnderwater(): void {
    const render = this.world.getResource(RenderKey);
    const cam = render?.activeCameraObject;
    if (!render || !cam) return;
    let hit: { color: string; depth: number } | null = null;
    for (const tr of this.tracked.values()) {
      const v = tr.view;
      const file = v?.data.file;
      const w = file?.water;
      if (!v || !file || (!w && !file.lakes?.length) || w?.underwater === false) continue;
      v.mesh.updateWorldMatrix(true, false);
      cam.getWorldPosition(this._cam).applyMatrix4(this._inv.copy(v.mesh.matrixWorld).invert());
      const { x, y, z } = this._cam;
      if (!v.data.heights.contains(x, z) || y < v.data.heights.sample(x, z)) continue;
      // 湖：在範圍裡、水位以下
      const lake = (file.lakes ?? []).find(
        (l) => y < l.level && x >= l.rect[0] && x <= l.rect[2] && z >= l.rect[1] && z <= l.rect[3],
      );
      if (lake) {
        hit = { color: lake.deepColor ?? w?.deepColor ?? '#0d3550', depth: lake.depth ?? w?.depth ?? 6 };
        break;
      }
      if (w && y < w.level) {
        hit = { color: w.deepColor, depth: w.depth };
        break;
      }
    }
    const scene = render.scene;
    if (hit) {
      this.underwater ??= { fog: scene.fog, background: scene.background };
      this.underwaterFog.color.set(hit.color);
      // 大約 depth × 3 公尺外就看不清楚
      this.underwaterFog.density = 1.6 / Math.max(1, hit.depth * 3);
      scene.fog = this.underwaterFog;
      scene.background = this.underwaterFog.color;
    } else if (this.underwater) {
      scene.fog = this.underwater.fog;
      scene.background = this.underwater.background;
      this.underwater = null;
    }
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
    // 等待中的 whenIdle 不要永遠卡住
    for (const resolve of this.idleWaiters.splice(0)) resolve();
    const scene = this.world.getResource(RenderKey)?.scene;
    if (scene && this.underwater) {
      scene.fog = this.underwater.fog;
      scene.background = this.underwater.background;
      this.underwater = null;
    }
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
      autoCollider: false,
      foliage: [],
      foliageVersion: 0,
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
    // 貼圖：專案的圖片，或程式產生的地表貼圖；只用顏色的層用灰階雜訊（不是平平的一塊顏色）。地表貼圖共用，不在這裡釋放
    const textures = data.file.layers.map((l) =>
      l.texture ? this.texture(l.texture, tr) : surfaceTexture(l.surface ?? 'plain', l.surfaceSeed ?? 1),
    );
    const splat = createSplatTexture(data.splat);
    const heights = createHeightTexture(data.heights);
    const edges = createEdgeTexture(data.heights, data.file.edges);
    const splat2 = data.file.layers.length > 4 && data.splat2 ? createSplatTexture(data.splat2) : null;
    const holes = data.holes
      ? createSplatTexture(data.holes)
      : this.holesReady
        ? createSplatTexture(new ChannelMap(2, 2, 1, 1))
        : null;
    const material = createTerrainMaterial(
      data.file.layers,
      splat,
      textures,
      { texture: heights, heightmap: data.heights, edges },
      splat2,
      holes,
    );
    // 大地形：切成區塊、遠處用比較粗的網格（LOD）
    const mesh = createTerrainObject(data.heights, material.material);
    mesh.name = 'terrain';
    // 網格是平的（高度在貼圖裡）：射線改成在高度圖上找交點（render.pick 點得到地面）
    mesh.raycast = terrainRaycast(
      mesh,
      () => (tr.view?.mesh === mesh ? tr.view.data.heights : null),
      () => (tr.view?.mesh === mesh ? (tr.view.data.holes ?? null) : null),
    );
    tr.castShadow = t.castShadow;
    tr.receiveShadow = t.receiveShadow;
    for (const m of terrainMeshes(mesh)) {
      m.castShadow = t.castShadow;
      m.receiveShadow = t.receiveShadow;
    }
    const foliage = new THREE.Group();
    foliage.name = 'foliage';
    mesh.add(foliage);
    const water = data.file.water
      ? createWaterMesh(data.file.water, { texture: heights, heightmap: data.heights, node: material.heightNode })
      : null;
    if (water) mesh.add(water);
    const rivers = new THREE.Group();
    rivers.name = 'rivers';
    mesh.add(rivers);
    const roads = new THREE.Group();
    roads.name = 'roads';
    mesh.add(roads);
    const lakes = new THREE.Group();
    lakes.name = 'lakes';
    mesh.add(lakes);
    const props = new THREE.Group();
    props.name = 'props';
    mesh.add(props);
    const decals = new THREE.Group();
    decals.name = 'decals';
    mesh.add(decals);
    const rim = new THREE.Group();
    rim.name = 'holeRim';
    mesh.add(rim);
    tr.view = { mesh, foliage, material, data, water, rivers, roads, lakes, props, decals, rim };
    this.buildDecals(tr.view);
    this.buildRim(tr.view);
    this.buildRivers(tr.view);
    this.buildLakes(tr.view);
    this.world.add(e, SceneObject).object = mesh;
    this.rebuildCollider(e);
    this.buildFoliage(e, tr);
    this.buildProps(e, tr);
  }

  /** 湖、池塘的水面（依地形檔案的 lakes 重建） */
  private buildLakes(view: TerrainView): void {
    for (const m of [...view.lakes.children] as THREE.Mesh[]) {
      m.removeFromParent();
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    for (const lake of view.data.file.lakes ?? []) {
      const def: TerrainWaterDef = { ...defaultTerrainWater(lake.level), ...(view.data.file.water ?? {}), ...lake };
      def.swell = 0;
      const m = createWaterMesh(
        def,
        { texture: view.material.heights, heightmap: view.data.heights, node: view.material.heightNode },
        lake.rect,
        lake.mask ? lakeQuads(lake) : null,
      );
      m.name = `lake:${lake.name}`;
      view.lakes.add(m);
    }
  }

  /**
   * 湖、池塘改了（地形檔案的 lakes）：重建它們的水面
   * @param e 有 Terrain 的實體
   */
  refreshLakes(e: Entity): void {
    const view = this.tracked.get(e)?.view;
    if (view) this.buildLakes(view);
  }

  /** 模型（同一個網址只載入一次） */
  private readonly propModels = new Map<string, Promise<THREE.Object3D>>();

  /** 擺在地形上的模型：依地形檔案的 props 重建（模型載入完成後放上去） */
  private buildProps(e: Entity, tr: Tracked): void {
    const view = tr.view;
    if (!view) return;
    for (const g of [...view.props.children]) g.removeFromParent();
    const defs = view.data.file.props ?? [];
    const assets = this.world.getResource(AssetsKey) as AssetManager | undefined;
    if (defs.length && !assets) log.warn('地形上的模型（props）需要安裝 AssetPlugin');
    let pending = 0;
    defs.forEach((def, i) => {
      const holder = new THREE.Group();
      holder.name = def.name ?? `prop:${i}`;
      holder.userData.prop = def;
      holder.matrixAutoUpdate = false;
      propMatrix(def, view.data.heights, holder.matrix);
      view.props.add(holder);
      if (!assets) return;
      let p = this.propModels.get(def.model);
      if (!p) {
        p = assets.load(def.model, 'gltf').then((g) => g.scene as THREE.Object3D);
        this.propModels.set(def.model, p);
        p.catch(() => this.propModels.delete(def.model));
      }
      pending++;
      p.then(
        (scene) =>
          this.results.push(() => {
            if (tr.view !== view || holder.parent !== view.props) return;
            const obj = scene.clone(true);
            obj.traverse((o) => {
              const m = o as THREE.Mesh;
              if (m.isMesh) m.castShadow = m.receiveShadow = true;
            });
            holder.add(obj);
            if (--pending === 0) this.syncExtraColliders(e, tr);
          }),
        (error: Error) => {
          log.warn(`地形上的模型 ${def.model} 載入失敗：${error.message}`);
          if (--pending === 0) this.results.push(() => this.syncExtraColliders(e, tr));
        },
      );
    });
    if (!pending) this.syncExtraColliders(e, tr);
  }

  /** 洞口的岩石：依洞與地形檔案的 holeRim 重建 */
  private buildRim(view: TerrainView): void {
    disposeTree(view.rim);
    view.rim.clear();
    const def = view.data.file.holeRim;
    if (!def) return;
    const m = createHoleRim(def, view.data.holes, view.data.heights);
    if (m) view.rim.add(m);
  }

  /** 貼花：依地形檔案的 decals 重建 */
  private buildDecals(view: TerrainView): void {
    for (const m of [...view.decals.children] as THREE.Mesh[]) {
      m.removeFromParent();
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    for (const def of view.data.file.decals ?? []) view.decals.add(createDecalMesh(def, view.data.heights));
  }

  /**
   * 貼花改了（地形檔案的 decals：新增、刪掉、換種類）：重建
   * @param e 有 Terrain 的實體
   */
  refreshDecals(e: Entity): void {
    const view = this.tracked.get(e)?.view;
    if (view) this.buildDecals(view);
  }

  /**
   * 貼花的位置、大小、轉向、顏色改了（數量、種類沒變）：只重新貼
   * @param e 有 Terrain 的實體
   */
  updateDecals(e: Entity): void {
    const view = this.tracked.get(e)?.view;
    if (!view) return;
    const defs = view.data.file.decals ?? [];
    if (defs.length !== view.decals.children.length) return this.buildDecals(view);
    view.decals.children.forEach((m, i) => {
      const mesh = m as THREE.Mesh;
      decalGeometry(defs[i], view.data.heights, mesh.geometry);
      const mat = mesh.material as THREE.MeshStandardMaterial;
      mat.color.set(defs[i].color ?? '#ffffff');
      mat.opacity = defs[i].opacity ?? 1;
    });
  }

  /** 地面改了：貼花跟著重新貼 */
  private placeDecals(view: TerrainView): void {
    const defs = view.data.file.decals ?? [];
    view.decals.children.forEach((m, i) => {
      if (defs[i]) decalGeometry(defs[i], view.data.heights, (m as THREE.Mesh).geometry);
    });
  }

  /**
   * 找地形上有這個名稱的模型（地形檔案 props 的 name；地形編輯器「物件」面板設定）。
   * 回傳放模型的群組（模型載入後在它下面；位置用 getWorldPosition）；找不到時 null
   * @param e 有 Terrain 的實體
   * @param name 名稱
   */
  findProp(e: Entity, name: string): THREE.Object3D | null {
    const view = this.tracked.get(e)?.view;
    return view?.props.children.find((g) => (g.userData.prop as TerrainPropDef | undefined)?.name === name) ?? null;
  }

  /**
   * 找地形上有這個標籤的所有模型（地形檔案 props 的 tags）
   * @param e 有 Terrain 的實體
   * @param tag 標籤
   */
  findProps(e: Entity, tag: string): THREE.Object3D[] {
    const view = this.tracked.get(e)?.view;
    return (view?.props.children ?? []).filter((g) =>
      (g.userData.prop as TerrainPropDef | undefined)?.tags?.includes(tag),
    );
  }

  /**
   * 擺在地形上的模型改了（地形檔案的 props：新增、刪掉、移動、換模型）：重新放上去
   * @param e 有 Terrain 的實體
   */
  refreshProps(e: Entity): void {
    const tr = this.tracked.get(e);
    if (tr?.view) this.buildProps(e, tr);
  }

  /**
   * 模型的位置、轉向、大小改了（地形檔案的 props；數量、模型沒變）：只重新擺放，不重新載入
   * @param e 有 Terrain 的實體
   */
  updateProps(e: Entity): void {
    const view = this.tracked.get(e)?.view;
    if (view) this.placeProps(view);
  }

  /** 地面改了：模型跟著地面的高度 */
  private placeProps(view: TerrainView): void {
    const defs = view.data.file.props ?? [];
    view.props.children.forEach((g, i) => {
      if (!defs[i]) return;
      propMatrix(defs[i], view.data.heights, g.matrix);
      g.userData.prop = defs[i];
      g.name = defs[i].name ?? `prop:${i}`;
    });
  }

  /** 模型、橋、隧道口的碰撞體（有物理時；三角網格，固定的） */
  private syncExtraColliders(e: Entity, tr: Tracked): void {
    for (const c of tr.extraColliders ?? []) if (this.world.isAlive(c)) this.world.destroy(c);
    tr.extraColliders = [];
    const view = tr.view;
    if (!view || !this.world.getResource(PhysicsKey)) return;
    const world = this.world.get(e, Transform)?.worldMatrix ?? new THREE.Matrix4();
    const layer = this.physicsLayer();
    const add = (obj: THREE.Object3D, matrix: THREE.Matrix4) => {
      const g = bakeGeometry(obj, matrix);
      if (!g) return;
      const c = this.world.spawn(Transform, Collider);
      Object.assign(this.world.get(c, Collider)!, { shape: 'trimesh', geometry: g, events: false, layer });
      tr.extraColliders!.push(c);
    };
    const defs = view.data.file.props ?? [];
    view.props.children.forEach((holder, i) => {
      if (defs[i]?.collider === false || !holder.children.length) return;
      add(holder.children[0], new THREE.Matrix4().multiplyMatrices(world, holder.matrix));
    });
    for (const road of view.roads.children) for (const m of road.children) if (m.userData.collide) add(m, world);
  }

  /** 河的水面、路面、橋、隧道口（依地形檔案的 paths 重建） */
  private buildRivers(view: TerrainView): void {
    for (const m of [...view.rivers.children] as THREE.Mesh[]) {
      m.removeFromParent();
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    disposeTree(view.roads);
    for (const p of view.data.file.paths ?? []) {
      if (p.kind === 'road') {
        const g = createRoadObject(p, view.data.heights);
        if (g) view.roads.add(g);
        continue;
      }
      const m = createRiverMesh(p, view.data.heights);
      if (m) view.rivers.add(m);
    }
  }

  /**
   * 路與河改了（地形檔案的 paths）：重建河的水面（高度跟著現在的河床）
   * @param e 有 Terrain 的實體
   */
  refreshPaths(e: Entity): void {
    const tr = this.tracked.get(e);
    const view = tr?.view;
    if (!tr || !view) return;
    this.buildRivers(view);
    this.syncExtraColliders(e, tr);
  }

  // ───────── 植被 ─────────

  private buildFoliage(e: Entity, tr: Tracked): void {
    const view = tr.view!;
    const { data } = view;
    if (!data.foliage && !data.foliage2) return;
    tr.foliage = data.file.foliage.map((def) => {
      const type: FoliageType = { def, parts: null, ownParts: false, chunks: new Map(), colliders: new Map() };
      if (def.model) this.loadFoliageModel(e, tr, type, def.model);
      else {
        const shape = def.shape ?? 'tree';
        // 程式產生的形狀（參數、形狀的種子）
        type.parts = [{ geometry: foliageDefGeometry(def), material: sharedShapeMaterial(shape, def.distance ?? 0) }];
        type.ownParts = true;
      }
      return type;
    });
    this.rebuildFoliage(e, tr);
  }

  private loadFoliageModel(e: Entity, tr: Tracked, type: FoliageType, url: string): void {
    const assets = this.world.getResource(AssetsKey) as AssetManager | undefined;
    if (!assets) {
      log.warn(`植被「${type.def.name}」用模型 ${url}：需要安裝 AssetPlugin`);
      return;
    }
    assets.load(url, 'gltf').then(
      (gltf) =>
        this.results.push(() => {
          if (!tr.foliage.includes(type) || this.tracked.get(e) !== tr) return;
          type.parts = foliagePartsFromModel(gltf.scene);
          type.ownParts = false;
          if (!type.parts.length) log.warn(`植被「${type.def.name}」的模型 ${url} 裡沒有網格`);
          this.rebuildFoliage(e, tr, undefined, type);
        }),
      (error: Error) => log.warn(`植被「${type.def.name}」的模型 ${url} 載入失敗：${error.message}`),
    );
  }

  /** 重建 rect 範圍裡的區塊（省略時全部）；only 只重建這一種 */
  private rebuildFoliage(e: Entity, tr: Tracked, rect?: FoliageRect, only?: FoliageType): void {
    const view = tr.view;
    const density = view?.data.foliage ?? null;
    const density2 = view?.data.foliage2 ?? null;
    if (!view || (!density && !density2)) return;
    const version = ++tr.foliageVersion;
    // 整個重建（載入、改了植被種類）：每一棵的位置在 Worker 裡算；改一小塊（筆刷）在這裡算，馬上看得到
    if (!rect && terrainWorkerAvailable()) {
      const types = tr.foliage
        .map((type, channel) => ({ type, channel }))
        .filter(({ type }) => (!only || type === only) && type.parts?.length);
      if (!types.length) return;
      this.foliageJobs++;
      const settled = () => {
        this.foliageJobs--;
      };
      scatterFoliageInWorker(
        view.data.heights,
        density,
        density2,
        types.map(({ type, channel }) => ({ def: type.def, channel })),
        FOLIAGE_CHUNK,
        {
          splat: view.data.splat,
          splat2: view.data.splat2 ?? null,
          paths: view.data.file.paths ?? null,
          props: view.data.file.props ?? null,
          foliage: view.data.file.foliage,
        },
      ).then(
        (result) =>
          this.results.push(() => {
            settled();
            if (this.tracked.get(e) !== tr || tr.view !== view) return;
            // 等的時候又改過（例如畫了植被）：用現在的資料重算一次
            if (tr.foliageVersion !== version) return this.rebuildFoliage(e, tr, undefined, only);
            types.forEach(({ type }, i) => this.applyFoliage(e, tr, type, new Map(result[i])));
            this.cullFoliage(tr);
          }),
        () =>
          this.results.push(() => {
            settled();
            if (this.tracked.get(e) === tr && tr.view === view && tr.foliageVersion === version)
              this.rebuildFoliage(e, tr, undefined, only);
          }),
      );
      return;
    }
    const hm = view.data.heights;
    const hx = hm.sizeX / 2;
    const hz = hm.sizeZ / 2;
    const cols = Math.ceil(hm.sizeX / FOLIAGE_CHUNK);
    const rows = Math.ceil(hm.sizeZ / FOLIAGE_CHUNK);
    const context: FoliageContext = {
      splat: view.data.splat,
      splat2: view.data.splat2 ?? null,
      paths: view.data.file.paths ?? null,
      props: view.data.file.props ?? null,
      foliage: view.data.file.foliage,
      density,
      density2,
    };
    tr.foliage.forEach((type, k) => {
      if (only && type !== only) return;
      if (!type.parts?.length) return;
      // 位置在格子裡亂數：範圍往外多算一個間距；長在別的植被附近時再多算那個距離（那一種改了，這一種也要跟著）
      const pad = Math.min(foliageSpacing(type.def.density), FOLIAGE_CHUNK) + (type.def.rules?.near?.radius ?? 0) + 2;
      const ci0 = rect ? Math.max(0, Math.floor((rect.x0 - pad + hx) / FOLIAGE_CHUNK)) : 0;
      const ci1 = rect ? Math.min(cols - 1, Math.floor((rect.x1 + pad + hx) / FOLIAGE_CHUNK)) : cols - 1;
      const cj0 = rect ? Math.max(0, Math.floor((rect.z0 - pad + hz) / FOLIAGE_CHUNK)) : 0;
      const cj1 = rect ? Math.min(rows - 1, Math.floor((rect.z1 + pad + hz) / FOLIAGE_CHUNK)) : rows - 1;
      const shadow = type.def.castShadow ?? type.def.shape !== 'grass';
      const changed: string[] = [];
      for (let cj = cj0; cj <= cj1; cj++) {
        for (let ci = ci0; ci <= ci1; ci++) {
          const key = `${ci},${cj}`;
          changed.push(key);
          const old = type.chunks.get(key);
          const x0 = -hx + ci * FOLIAGE_CHUNK;
          const z0 = -hz + cj * FOLIAGE_CHUNK;
          // 最後一塊包含地形的邊
          const x1 = ci === cols - 1 ? hx + 1e-6 : x0 + FOLIAGE_CHUNK;
          const z1 = cj === rows - 1 ? hz + 1e-6 : z0 + FOLIAGE_CHUNK;
          // 第 5～8 種的密度在 foliage2
          const map = k < 4 ? density : density2;
          const matrices = map
            ? scatterFoliage(type.def, k % 4, hm, map, { x0, z0, x1, z1 }, undefined, context)
            : new Float32Array(0);
          // 原本的放得下：只換矩陣（畫植被時每幀都會到這裡，重新建立會重新編譯著色器）
          if (old && updateFoliageMeshes(old, matrices)) continue;
          for (const m of old ?? []) {
            m.removeFromParent();
            m.dispose();
          }
          // 多留一些容量，之後畫多一點還放得下
          const meshes = this.chunkMeshes(type, matrices, shadow, Math.ceil((matrices.length / 16) * 1.5) + 16);
          for (const m of meshes) {
            m.userData.chunkCenter = [x0 + FOLIAGE_CHUNK / 2, z0 + FOLIAGE_CHUNK / 2];
            view.foliage.add(m);
          }
          // 只改一塊（畫植被）時新的網格先在背景編譯好才顯示（每個 InstancedMesh 都要編譯一次著色器，同步編譯會卡一下）
          if (rect) this.compileLater(view.foliage, meshes);
          if (meshes.length) type.chunks.set(key, meshes);
          else type.chunks.delete(key);
        }
      }
      this.markFoliageColliders(type, rect ? changed : null);
      // 整個重建（載入、換了植被種類）：馬上更新；畫植被（只改一塊）時等停下來
      if (!rect) this.flushFoliageColliders(e, type, true);
    });
    this.cullFoliage(tr);
  }

  /** 換上 Worker 算好的一種植被（每一塊區塊的矩陣） */
  private applyFoliage(e: Entity, tr: Tracked, type: FoliageType, chunks: Map<string, Float32Array>): void {
    const view = tr.view;
    if (!view || !type.parts?.length || !tr.foliage.includes(type)) return;
    for (const meshes of type.chunks.values())
      for (const m of meshes) {
        m.removeFromParent();
        m.dispose();
      }
    type.chunks.clear();
    const hm = view.data.heights;
    const hx = hm.sizeX / 2;
    const hz = hm.sizeZ / 2;
    const shadow = type.def.castShadow ?? type.def.shape !== 'grass';
    for (const [key, matrices] of chunks) {
      const [ci, cj] = key.split(',').map(Number);
      const meshes = this.chunkMeshes(type, matrices, shadow);
      const x0 = -hx + ci * FOLIAGE_CHUNK;
      const z0 = -hz + cj * FOLIAGE_CHUNK;
      for (const m of meshes) {
        m.userData.chunkCenter = [x0 + FOLIAGE_CHUNK / 2, z0 + FOLIAGE_CHUNK / 2];
        view.foliage.add(m);
      }
      if (meshes.length) type.chunks.set(key, meshes);
    }
    this.markFoliageColliders(type, null);
    this.flushFoliageColliders(e, type, true);
  }

  /**
   * 新的網格先放在攝影機看不到的圖層，在背景編譯好著色器之後才換回原本的圖層（沒有 compileAsync 時直接顯示）
   * @param root 網格所在的物件（要在場景裡）
   * @param meshes 新的網格
   */
  private compileLater(root: THREE.Object3D, meshes: THREE.Object3D[]): void {
    const render = this.world.getResource(RenderKey);
    const r = render?.renderer as unknown as {
      compileAsync?: (o: THREE.Object3D, c: THREE.Camera, s: THREE.Scene) => Promise<void>;
    };
    const cam = render?.activeCameraObject;
    if (!render || !r?.compileAsync || !cam || !meshes.length) return;
    const masks = meshes.map((m) => m.layers.mask);
    for (const m of meshes) m.layers.set(COMPILE_LAYER);
    const tmp = cam.clone();
    tmp.layers.enableAll();
    const done = () => meshes.forEach((m, i) => (m.layers.mask = masks[i]));
    r.compileAsync(root, tmp, render.scene).then(done, done);
  }

  /** 一塊區塊的網格：真的模型（每個零件一個），有假植被時再加一個（userData.impostor） */
  private chunkMeshes(
    type: FoliageType,
    matrices: Float32Array,
    shadow: boolean,
    capacity?: number,
  ): FoliageChunkMesh[] {
    const meshes = createFoliageMeshes(type.parts!, matrices, shadow, capacity);
    const imp = this.impostorOf(type);
    if (imp && meshes.length) {
      const m = createFoliageMeshes([{ geometry: imp.geometry, material: imp.material }], matrices, false, capacity)[0];
      m.userData.impostor = true;
      m.name = 'foliage-impostor';
      m.visible = false;
      meshes.push(m);
    }
    return meshes;
  }

  /** 假植被（第一次用到時畫；沒有繪製器、畫不出來時 null，遠處就照常畫真的） */
  private impostorOf(type: FoliageType): FoliageImpostor | null {
    if (!type.def.impostor || !type.parts?.length) return null;
    if (type.impostor !== undefined) return type.impostor;
    type.impostor = null;
    try {
      const render = this.world.getResource(RenderKey);
      if (render) type.impostor = createFoliageImpostor(render.renderer as unknown as ImpostorRenderer, type.parts);
    } catch (error) {
      log.warn(`植被「${type.def.name}」的遠景圖畫不出來：${(error as Error).message}`);
    }
    return type.impostor;
  }

  private readonly _cam = new THREE.Vector3();
  private readonly _inv = new THREE.Matrix4();

  /** 超過 distance 的區塊不畫；超過 impostor 的換成假的 */
  private cullFoliage(tr: Tracked): void {
    if (!tr.view || !tr.foliage.some((t) => t.def.distance || t.def.impostor)) return;
    const cam = this.world.getResource(RenderKey)?.activeCameraObject;
    if (!cam) return;
    tr.view.mesh.updateWorldMatrix(true, false);
    cam.getWorldPosition(this._cam).applyMatrix4(this._inv.copy(tr.view.mesh.matrixWorld).invert());
    const half = FOLIAGE_CHUNK * 0.71;
    for (const type of tr.foliage) {
      const d = type.def.distance ?? 0;
      // 沒有假植被（畫不出來）時遠處照常畫真的
      const imp = type.impostor ? (type.def.impostor ?? 0) : 0;
      for (const meshes of type.chunks.values()) {
        const [cx, cz] = meshes[0].userData.chunkCenter as [number, number];
        const lod = foliageLod(Math.hypot(cx - this._cam.x, cz - this._cam.z) - half, imp, d);
        for (const m of meshes) m.visible = lod === (m.userData.impostor ? 'impostor' : 'mesh');
      }
    }
  }

  /** 一種植被的碰撞體大小（單位大小；內建形狀用固定的，模型用網格的範圍；草、花沒有時 null） */
  private colliderSize(type: FoliageType) {
    if (!type.parts?.length) return null;
    if (!type.def.model) return foliageDefCollider(type.def, type.parts[0].geometry);
    // 模型：樹幹粗細約寬度的 1/5
    const box = new THREE.Box3();
    for (const p of type.parts) {
      p.geometry.computeBoundingBox();
      box.union(p.geometry.boundingBox!);
    }
    const s = box.getSize(new THREE.Vector3());
    return {
      shape: 'cylinder' as const,
      radius: Math.max(0.05, Math.max(s.x, s.z) * 0.1),
      halfHeight: s.y / 2,
      y: box.min.y + s.y / 2,
    };
  }

  /** 每一棵的碰撞體（地形的區域座標）：callback(位置, 旋轉, 形狀, 半徑, 半高) */
  private eachFoliageCollider(
    type: FoliageType,
    fn: (pos: THREE.Vector3, rot: THREE.Quaternion, shape: string, radius: number, halfHeight: number) => void,
    world?: THREE.Matrix4,
    keys?: Iterable<string>,
  ): void {
    const size = this.colliderSize(type);
    if (!size) return;
    const m = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const rot = new THREE.Quaternion();
    const scl = new THREE.Vector3();
    const list = keys ? [...keys].map((k) => type.chunks.get(k)).filter((x) => !!x) : type.chunks.values();
    for (const meshes of list) {
      const im = meshes[0];
      for (let i = 0, n = foliageMeshCount(im); i < n; i++) {
        im.getMatrixAt(i, m);
        if (world) m.premultiply(world);
        m.decompose(pos, rot, scl);
        const k = scl.y;
        pos.add(new THREE.Vector3(0, size.y * k, 0).applyQuaternion(rot));
        fn(pos, rot, size.shape, size.radius * k, size.halfHeight * k);
      }
    }
  }

  /**
   * 植被的碰撞體（設了 collider 的植被，每一棵一個；地形的區域座標）。編輯器的疊加顯示用
   * @param e 有 Terrain 的實體
   */
  foliageColliders(
    e: Entity,
  ): { position: THREE.Vector3; rotation: THREE.Quaternion; shape: string; radius: number; halfHeight: number }[] {
    const out: ReturnType<TerrainController['foliageColliders']> = [];
    for (const type of this.tracked.get(e)?.foliage ?? []) {
      if (!type.def.collider) continue;
      this.eachFoliageCollider(type, (position, rotation, shape, radius, halfHeight) =>
        out.push({ position: position.clone(), rotation: rotation.clone(), shape, radius, halfHeight }),
      );
    }
    return out;
  }

  /**
   * 植被改了：記下要重建碰撞體的區塊（停一下才重建）
   * @param keys 改了的區塊；null：全部
   */
  private markFoliageColliders(type: FoliageType, keys: string[] | null): void {
    if (!type.def.collider && !type.colliders.size) return;
    if (!keys) type.colliderDirty = 'all';
    else if (type.colliderDirty !== 'all') {
      type.colliderDirty ??= new Set();
      for (const k of keys) type.colliderDirty.add(k);
    }
    type.colliderTime = performance.now();
  }

  /** 每一棵一個固定的碰撞體（有物理時）：只重建改了的區塊，植被停止改變 0.25 秒之後才做（now：馬上） */
  private flushFoliageColliders(e: Entity, type: FoliageType, now = false): void {
    const dirty = type.colliderDirty;
    if (!dirty) return;
    if (!now && performance.now() - (type.colliderTime ?? 0) < FOLIAGE_COLLIDER_DELAY) return;
    type.colliderDirty = undefined;
    const keys = dirty === 'all' ? [...new Set([...type.colliders.keys(), ...type.chunks.keys()])] : [...dirty];
    for (const k of keys) {
      for (const c of type.colliders.get(k) ?? []) if (this.world.isAlive(c)) this.world.destroy(c);
      type.colliders.delete(k);
    }
    if (!type.def.collider || !this.world.getResource(PhysicsKey) || !type.parts?.length) return;
    const world = this.world.get(e, Transform)?.worldMatrix ?? new THREE.Matrix4();
    const layer = this.physicsLayer();
    for (const k of keys) {
      const list: Entity[] = [];
      this.eachFoliageCollider(
        type,
        (pos, rot, shape, radius, halfHeight) => {
          const c = this.world.spawn(Transform.at(pos.x, pos.y, pos.z), Collider);
          this.world.get(c, Transform)!.rotation.copy(rot);
          Object.assign(this.world.get(c, Collider)!, {
            shape,
            radius,
            halfHeight,
            events: false,
            layer,
          });
          list.push(c);
        },
        world,
        [k],
      );
      if (list.length) type.colliders.set(k, list);
    }
  }

  /**
   * 植被的碰撞體馬上更新（平常植被停止改變 0.25 秒之後才更新）
   * @param e 有 Terrain 的實體
   */
  flushColliders(e: Entity): void {
    for (const type of this.tracked.get(e)?.foliage ?? []) this.flushFoliageColliders(e, type, true);
  }

  private disposeFoliage(tr: Tracked): void {
    for (const type of tr.foliage) {
      for (const meshes of type.chunks.values())
        for (const m of meshes) {
          m.removeFromParent();
          m.dispose();
        }
      // 幾何都是自己建立的（模型的是複製的）；內建形狀的材質是共用的（sharedShapeMaterial），模型的材質是模型的，都不釋放
      for (const p of type.parts ?? []) p.geometry.dispose();
      type.impostor?.dispose();
      type.impostor = null;
      for (const list of type.colliders.values())
        for (const c of list) if (this.world.isAlive(c)) this.world.destroy(c);
      type.colliders.clear();
    }
    tr.foliage = [];
  }

  /** 自動的碰撞體放在哪一層：物理設定檔有 terrain 層時用它 */
  private physicsLayer(): string {
    return this.world.getResource(PhysicsKey)?.settings?.layers.includes('terrain') ? 'terrain' : '';
  }

  /** 有物理時加上（或拿掉）自動的碰撞體 */
  private syncCollider(e: Entity, tr: Tracked, t: TerrainComponentData): void {
    if (t.collider && !tr.autoCollider && this.world.getResource(PhysicsKey) && !this.world.has(e, Collider)) {
      this.world.add(e, Collider, {
        shape: 'heightfield',
        friction: 0.8,
        events: false,
        layer: this.physicsLayer(),
      });
      tr.autoCollider = true;
    } else if (!t.collider && tr.autoCollider) this.removeAutoCollider(e, tr);
  }

  private removeAutoCollider(e: Entity, tr: Tracked): void {
    tr.autoCollider = false;
    if (this.world.isAlive(e) && this.world.get(e, Collider)?.shape === 'heightfield') this.world.remove(e, Collider);
  }

  /** 高度改了：高度場的碰撞體重新建立 */
  private rebuildCollider(e: Entity): void {
    const physics = this.world.getResource(PhysicsKey);
    if (physics && this.world.get(e, Collider)?.shape === 'heightfield') physics.rebuildCollider(e);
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
    tr.gpuBrush?.dispose();
    tr.gpuBrush = null;
    tr.stroke = null;
    this.disposeFoliage(tr);
    if (!tr.view) return;
    for (const m of terrainMeshes(tr.view.mesh)) m.geometry.dispose();
    tr.view.mesh.geometry.dispose();
    tr.view.material.heights.dispose();
    if (tr.view.water) {
      tr.view.water.geometry.dispose();
      (tr.view.water.material as THREE.Material).dispose();
    }
    for (const m of tr.view.rivers.children as THREE.Mesh[]) {
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    disposeTree(tr.view.roads);
    disposeTree(tr.view.rim);
    for (const m of [...tr.view.lakes.children, ...tr.view.decals.children] as THREE.Mesh[]) {
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    for (const c of tr.extraColliders ?? []) if (this.world.isAlive(c)) this.world.destroy(c);
    tr.extraColliders = [];
    tr.view.material.material.dispose();
    tr.view.material.splat.dispose();
    tr.view.material.splat2?.dispose();
    tr.view.material.holes?.dispose();
    tr.view.material.edges?.dispose();
    for (const tex of tr.textures) tex.dispose();
    tr.textures = [];
    tr.view = null;
  }

  private stop(e: Entity, removed: boolean): void {
    const tr = this.tracked.get(e);
    if (!tr) return;
    this.tracked.delete(e);
    if (tr.autoCollider) this.removeAutoCollider(e, tr);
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
  const m = /^(.*)\.(terrain\.json|height\.png|splat\.png|splat2\.png|foliage2?\.png|holes\.png)$/.exec(
    normalizeTerrainUrl(path),
  );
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
  if (!data.heights.contains(_p.x, _p.z) || isHole(data.holes, _p.x, _p.z)) return Number.NaN;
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

// ───────── 貼著地面 ─────────

/** StickToTerrain 元件的資料 */
export interface StickToTerrainData {
  /** 離地面的高度（公尺；例如膠囊的中心在半身高） */
  offset: number;
  /** 啟用 */
  enabled: boolean;
}

/**
 * 貼著地形：每幀把實體的高度設成腳下地形的高度（加上 offset）。
 * 給沒有物理的角色、AI（轉向移動只在水平面上動）用；有動態剛體的角色由碰撞體處理，不需要。
 * 實體要沒有父節點；腳下沒有地形時不動。
 */
export const StickToTerrain = defineComponent<StickToTerrainData>('StickToTerrain', () => ({
  offset: 0,
  enabled: true,
}));

/** StickToTerrain 的場景檔存讀規則 */
export const stickToTerrainCodec: ComponentCodec<StickToTerrainData> = plainCodec(StickToTerrain);

/**
 * 世界座標 (x, z) 底下的地形高度：所有地形裡最高的那個（沒有地形時 NaN）
 * @param world ECS 世界
 * @param x 世界座標的 x
 * @param z 世界座標的 z
 * @example
 * const y = terrainGroundAt(world, player.x, player.z);
 */
export function terrainGroundAt(world: World, x: number, z: number): number {
  let best = Number.NaN;
  world.query([Terrain]).each((e) => {
    const h = terrainHeightAt(world, e, x, z);
    if (Number.isFinite(h) && !(h <= best)) best = h;
  });
  return best;
}

/**
 * 每幀讓有 StickToTerrain 的實體貼著地面（TerrainPlugin 在 lateUpdate 呼叫）
 * @param world ECS 世界
 */
export function stickToTerrain(world: World): void {
  world.query([StickToTerrain, Transform]).each((e, s, t) => {
    if (!s.enabled || world.has(e, Parent)) return;
    const h = terrainGroundAt(world, t.position.x, t.position.z);
    if (Number.isFinite(h)) t.position.y = h + s.offset;
  });
}

/** 兩個範圍合在一起 */
function mergeRect(a: GridRect | null, b: GridRect): GridRect {
  if (!a) return { ...b };
  return { c0: Math.min(a.c0, b.c0), r0: Math.min(a.r0, b.r0), c1: Math.max(a.c1, b.c1), r1: Math.max(a.r1, b.r1) };
}

/** 整張高度圖的範圍 */
function fullRect(hm: { cols: number; rows: number }): GridRect {
  return { c0: 0, r0: 0, c1: hm.cols - 1, r1: hm.rows - 1 };
}

/** 釋放群組底下所有網格的幾何與材質，拿掉子物件 */
function disposeTree(group: THREE.Object3D): void {
  for (const child of [...group.children]) {
    child.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      m.geometry.dispose();
      for (const mat of Array.isArray(m.material) ? m.material : [m.material]) mat.dispose();
    });
    child.removeFromParent();
  }
}
