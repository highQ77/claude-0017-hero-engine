/**
 * 程序生成工具的 3D 預覽：用引擎本身建造（和烘焙、遊戲裡一樣），網格登記在記憶體裡（不寫檔）。
 * 有地形時，地形也照烘焙的方式讓路（整平、清掉路上的植被），只放在記憶體裡。
 */
import * as THREE from 'three';
import { ShaderPlugin } from '../../shaders';
import { listenMaterialLive } from '../shared/materialLiveClient';
import { AssetPlugin } from '../../assets';
import ktx2 from '../../assets/ktx2';
import { Engine } from '../../core';
import { EcsPlugin, type Entity, type World } from '../../ecs';
import { type ProcgenFile, type ProcgenLevel, createProcgenLevel } from '../../procgen';
import { Camera, Light, OrbitControl, RenderPlugin } from '../../render';
import { Terrain, TerrainPlugin } from '../../terrain';
import {
  type SceneFileData,
  ScenePlugin,
  Transform,
  loadSceneFile,
  math,
  prefabPaths,
  spawnSceneFile,
} from '../../scene';
import { VIEWPORT_BG } from '../shared/viewport';
import { type LoadedGround, groundedTerrain } from './ground';

/** 編輯器攝影機的優先度：比生成的攝影機都高 */
const EDITOR_CAMERA_PRIORITY = 1_000_000;

export class Preview3D {
  readonly engine = new Engine({ pauseOnHidden: false });
  readonly world: World;
  readonly render: RenderPlugin;
  private readonly camera: Entity;
  private readonly sun: Entity;
  private entities: Entity[] = [];
  private level: ProcgenLevel | null = null;
  private running = true;
  /** 上次的範圍（只有範圍變了才重新對準攝影機） */
  private lastBounds = '';

  constructor(container: HTMLElement) {
    const ecs = new EcsPlugin();
    this.render = new RenderPlugin({ container, background: VIEWPORT_BG, shadows: true });
    this.engine
      .use(ecs)
      .use(new ScenePlugin())
      .use(this.render)
      .use(new AssetPlugin({ ktx2 }))
      .use(new TerrainPlugin())
      .use(new ShaderPlugin());
    listenMaterialLive();
    this.world = ecs.world;
    this.camera = this.world.spawn(
      Camera.with({ fov: 50, near: 0.1, far: 6000, priority: EDITOR_CAMERA_PRIORITY }),
      Transform,
    );
    this.world.add(this.camera, OrbitControl, { target: new THREE.Vector3(), damping: 0.12 });
    this.sun = this.world.spawn(
      Light.with({
        kind: 'directional',
        intensity: 2.4,
        color: new THREE.Color('#fff3e0'),
        castShadow: true,
        shadowArea: 200,
      }),
      Transform,
    );
    const st = this.world.get(this.sun, Transform)!;
    st.position.set(80, 140, 60);
    math.lookAt(st, new THREE.Vector3(0, 0, 0));
    this.world.spawn(
      Light.with({
        kind: 'hemisphere',
        intensity: 0.9,
        color: new THREE.Color('#dbe9ff'),
        groundColor: new THREE.Color('#5b5040'),
      }),
      Transform,
    );
    this.engine.start();
  }

  /** 暫停（切到 2D 時不畫） */
  setRunning(on: boolean): void {
    if (on === this.running) return;
    this.running = on;
    if (on) this.engine.resume();
    else this.engine.pause();
  }

  /**
   * 生成並顯示
   * @param file 生成設定（目前的種子、參數）
   * @param bounds 範圍（對準攝影機用）
   * @param loaded 生成設定用的地形（有 terrain 參數、載入好了的時候）
   * @returns 載入時的警告、花的時間
   */
  async show(
    file: ProcgenFile,
    bounds: [number, number, number, number],
    loaded: LoadedGround | null = null,
  ): Promise<{ warnings: string[]; ms: number; level: ProcgenLevel }> {
    const level = createProcgenLevel(file, { ground: loaded?.ground });
    const scene: SceneFileData = { ...level.scene, prefabs: {} };
    // 外觀用到的預製物件（樹、磚塊組）：和遊戲一樣下載
    const warnings: string[] = [];
    for (const path of prefabPaths(scene)) {
      try {
        const prefab = await loadSceneFile(path);
        scene.prefabs![path] = prefab;
        Object.assign(scene.prefabs!, prefab.prefabs ?? {});
      } catch (error) {
        warnings.push(`預製物件 ${path}：${(error as Error).message}`);
      }
    }
    this.clear();
    const spawned = spawnSceneFile(this.world, scene);
    warnings.push(...spawned.warnings);
    this.entities = [...spawned.entities.values()];
    // 地形：照烘焙的方式讓路（和烘焙出來的讓路後的地形一樣）
    if (level.ground && loaded) {
      const terrain = this.world.spawn(Transform, Terrain.with({ data: groundedTerrain(loaded.data, level.ground) }));
      this.world.get(terrain, Transform)!.position.set(...level.ground.offset);
      this.entities.push(terrain);
    }
    this.level = level;
    const key = bounds.map((v) => Math.round(v)).join(',');
    if (key !== this.lastBounds) {
      this.lastBounds = key;
      this.fit(bounds);
    }
    // 陰影的範圍跟著大小
    const size = Math.max(bounds[2] - bounds[0], bounds[3] - bounds[1]);
    const light = this.world.get(this.sun, Light);
    if (light) light.shadowArea = Math.min(400, Math.max(40, size * 0.7));
    return { warnings, ms: level.ms, level };
  }

  /** 移除目前生成的實體 */
  clear(): void {
    for (const e of this.entities) if (this.world.isAlive(e)) this.world.destroy(e);
    this.entities = [];
    // 下一幀實體的幾何才釋放；網格的記憶體登記晚一點再移除
    const old = this.level;
    this.level = null;
    if (old) setTimeout(() => old.dispose(), 1000);
  }

  /**
   * 攝影機看整個範圍
   * @param bounds [minX, minZ, maxX, maxZ]
   */
  fit(bounds: readonly number[]): void {
    const [x0, z0, x1, z1] = bounds;
    const center = new THREE.Vector3((x0 + x1) / 2, 0, (z0 + z1) / 2);
    const size = Math.max(x1 - x0, z1 - z0, 10);
    const t = this.world.get(this.camera, Transform)!;
    t.position.set(center.x, size * 0.6, center.z + size * 0.55);
    math.lookAt(t, center);
    const orbit = this.world.get(this.camera, OrbitControl);
    if (orbit) orbit.target = center.clone();
    const st = this.world.get(this.sun, Transform)!;
    st.position.set(center.x + size * 0.3, size * 0.6 + 60, center.z + size * 0.2);
    math.lookAt(st, center);
  }

  /** 畫面的畫布（截圖用） */
  get canvas(): HTMLCanvasElement {
    return this.render.renderer.domElement as HTMLCanvasElement;
  }
}
