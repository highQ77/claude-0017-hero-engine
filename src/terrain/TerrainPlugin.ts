import type { Engine, Plugin } from '../core/Engine';
import type { EcsPlugin, World } from '../ecs';
import { HeightfieldKey } from '../scene/keys';
import { registerSceneCodecs } from '../scene/SceneFile';
import { TerrainKey } from './keys';
import { holeCells } from './terrainData';
import { streamTerrain, terrainStreamerCodec } from './tiles';
import { StickToTerrain, TerrainController, stickToTerrain, stickToTerrainCodec, terrainCodec } from './Terrain';
export { TerrainKey } from './keys';

/** 套用地形載入結果的優先度（update 階段前面，和模型一樣） */
export const TERRAIN_PRIORITY = -990;

/**
 * 地形外掛：Terrain 元件（載入地形檔案、建立網格與材質）。需先安裝 EcsPlugin、ScenePlugin、RenderPlugin；
 * 有 AssetPlugin 時貼圖用資源管理器載入（共用快取）；有 PhysicsPlugin 時地形自動有碰撞體（高度場）。
 */
export class TerrainPlugin implements Plugin {
  readonly name = 'terrain';
  readonly dependencies = ['ecs', 'scene', 'render'] as const;
  private _controller: TerrainController | null = null;
  private ecs: EcsPlugin | null = null;
  private world: World | null = null;
  /** 取消登記場景檔存讀規則 */
  private offCodecs: () => void = () => {};

  /** 地形的控制器（也可以用 world.requireResource(TerrainKey) 取得） */
  get controller(): TerrainController {
    if (!this._controller) throw new Error('TerrainPlugin 尚未安裝');
    return this._controller;
  }

  /**
   * @param engine 引擎
   */
  install(engine: Engine): void {
    const ecs = engine.getPlugin<EcsPlugin>('ecs')!;
    this.ecs = ecs;
    this.world = ecs.world;
    const controller = (this._controller = new TerrainController(ecs.world));
    ecs.world.setResource(TerrainKey, controller);
    // 物理的 heightfield 碰撞體用地形的高度
    // 有洞時加上每一格是不是洞（物理改用三角形網格，洞的地方沒有碰撞）
    ecs.world.setResource(HeightfieldKey, {
      heightfieldOf: (e) => {
        const d = controller.viewOf(e)?.data;
        if (!d) return null;
        const holes = holeCells(d.holes, d.heights);
        if (!holes) return d.heights;
        const { cols, rows, sizeX, sizeZ, data } = d.heights;
        return { cols, rows, sizeX, sizeZ, data, holes };
      },
    });
    this.offCodecs = registerSceneCodecs(ecs.world, [
      terrainCodec as never,
      stickToTerrainCodec as never,
      terrainStreamerCodec as never,
    ]);
    ecs.addSystem({ name: 'terrain', priority: TERRAIN_PRIORITY, run: () => controller.update() });
    // 很大的地圖：依攝影機載入、卸載區塊
    ecs.addSystem({
      name: 'terrain-stream',
      priority: TERRAIN_PRIORITY + 1,
      run: () => streamTerrain(ecs.world),
    });
    // 貼著地面：在移動（AI、腳本）之後
    const world = ecs.world;
    ecs.addSystem({
      name: 'terrain-stick',
      phase: 'lateUpdate',
      run: () => {
        if (world.query([StickToTerrain]).entities.length) stickToTerrain(world);
      },
    });
  }

  uninstall(): void {
    this.offCodecs();
    this.offCodecs = () => {};
    this.ecs?.removeSystem('terrain');
    this.ecs?.removeSystem('terrain-stick');
    this._controller?.dispose();
    if (this.world?.getResource(TerrainKey) === this._controller) this.world?.removeResource(TerrainKey);
    this.world?.removeResource(HeightfieldKey);
    this._controller = null;
    this.ecs = this.world = null;
  }
}
