import * as THREE from 'three';
import type { Engine, Plugin } from '../core/Engine';
import type { EcsPlugin, World } from '../ecs';
import type { RenderPlugin } from '../render/RenderPlugin';
import { Physics, type RapierModule, type Vec3 } from './Physics';
import type { PhysicsRequest, PhysicsResponse } from './physics.worker';
import { PhysicsKey } from './keys';
import {
  type PhysicsSettings,
  PHYSICS_SETTINGS_URL,
  loadPhysicsSettings,
  onPhysicsSettingsChanged,
  physicsSettingsData,
} from './physicsSettings';
import { registerSceneCodecs } from '../scene/SceneFile';
import { physicsCodecs } from './sceneCodecs';
export { PhysicsKey } from './keys';

/** 物理更新在 fixedUpdate 的優先度（使用者施力的系統預設 0，先執行） */
export const PHYSICS_STEP_PRIORITY = 100;
/** 寫回 Transform 在 lateUpdate 的優先度（變換系統是 1000） */
export const PHYSICS_WRITE_PRIORITY = 900;

/** PhysicsPlugin 的設定 */
export interface PhysicsOptions {
  /** 重力；省略時用物理設定檔的 gravity，都沒有時 (0, -9.81, 0) */
  gravity?: Vec3;
  /**
   * 物理設定檔（碰撞層、物理材質、重力；物理編輯器存的）的網址，預設 'physics/project.physics.json'
   * （沒有這個檔案時略過）；false 不讀
   */
  settings?: string | false;
  /** 每一步求解幾次（預設 4）：關節很多、兩邊質量差很多會抖時加大 */
  solverIterations?: number;
  /** 畫面插值，預設 true */
  interpolate?: boolean;
  /** 顯示碰撞形狀的線框（需要 RenderPlugin） */
  debug?: boolean;
  /**
   * 模擬（world.step）放在 Web Worker，預設 false。剛體很多時主執行緒不用等物理；
   * 代價是畫面上的物理晚一幀，碰撞事件也晚一幀才收到。射線、範圍查詢、讀速度照常同步（用主執行緒上的查詢用世界）。
   * 直接操作 Rapier 物件（physics.world、bodyOf）不會影響 Worker 裡的模擬。
   * 瀏覽器不支援或 Worker 出錯時自動在主執行緒上模擬
   */
  worker?: boolean;
}

let rapierReady: Promise<RapierModule> | null = null;

/**
 * 載入並初始化 Rapier（下載並編譯 WebAssembly，只會做一次）。
 * 用動態匯入：沒用到物理的遊戲不必下載物理引擎。
 */
export function initRapier(): Promise<RapierModule> {
  return (rapierReady ??= import('@dimforge/rapier3d-compat').then(async (m) => {
    const rapier = m.default;
    await rapier.init();
    return rapier;
  }));
}

/** 啟動物理的 Worker、載入 Rapier；失敗時 null（在主執行緒上模擬） */
async function startPhysicsWorker(gravity?: Vec3, solverIterations?: number): Promise<Worker | null> {
  let worker: Worker | null = null;
  try {
    const w = (worker = new Worker(new URL('./physics.worker.ts', import.meta.url), { type: 'module' }));
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        w.removeEventListener('message', onMessage);
        w.removeEventListener('error', onError);
      };
      const onMessage = (e: MessageEvent<PhysicsResponse>) => {
        if (e.data.type === 'ready') {
          cleanup();
          resolve();
        } else if (e.data.type === 'error') {
          cleanup();
          reject(new Error(e.data.message));
        }
      };
      const onError = (e: ErrorEvent) => {
        e.preventDefault();
        cleanup();
        reject(new Error(e.message || 'Worker 無法啟動'));
      };
      w.addEventListener('message', onMessage);
      w.addEventListener('error', onError);
      w.postMessage({
        type: 'init',
        gravity: gravity ?? { x: 0, y: -9.81, z: 0 },
        solverIterations,
      } satisfies PhysicsRequest);
    });
    return w;
  } catch (err) {
    worker?.terminate();
    console.warn(`[physics] 物理不能在 Worker 裡模擬，改在主執行緒上：${(err as Error)?.message ?? err}`);
    return null;
  }
}

const gravityOf = (s: PhysicsSettings | null): Vec3 => {
  const [x, y, z] = s?.gravity ?? [0, -9.81, 0];
  return { x, y, z };
};

/**
 * 物理外掛：剛體、碰撞、射線、碰撞事件。需先安裝 EcsPlugin 與 ScenePlugin。
 * Rapier 需要非同步初始化，所以請用 create() 建立：
 * @example
 * engine.use(await PhysicsPlugin.create({ gravity: { x: 0, y: -9.81, z: 0 } }));
 */
export class PhysicsPlugin implements Plugin {
  readonly name = 'physics';
  readonly dependencies = ['ecs', 'scene'] as const;
  private _physics: Physics | null = null;
  private ecs: EcsPlugin | null = null;
  private world: World | null = null;
  private engine: Engine | null = null;
  private offs: (() => void)[] = [];
  private debugLines: THREE.LineSegments | null = null;
  private _debug: boolean;
  /** 取消登記場景檔存讀規則 */
  private offCodecs: () => void = () => {};

  private constructor(
    private readonly rapier: RapierModule,
    private readonly options: PhysicsOptions,
    private readonly simWorker: Worker | null = null,
  ) {
    this._debug = options.debug ?? false;
  }

  /**
   * @param options 重力、是否平滑插值、是否顯示碰撞體（debug）、是否在 Worker 裡模擬
   */
  static async create(options: PhysicsOptions = {}): Promise<PhysicsPlugin> {
    const [rapier, worker] = await Promise.all([
      initRapier(),
      options.worker && typeof Worker !== 'undefined'
        ? startPhysicsWorker(options.gravity, options.solverIterations)
        : null,
      // 設定檔不正確、下載失敗：警告後照沒有設定檔執行
      options.settings === false
        ? null
        : loadPhysicsSettings(options.settings).catch((error: Error) => console.warn(`[physics] ${error.message}`)),
    ]);
    return new PhysicsPlugin(rapier, options, worker);
  }

  /** 物理世界（也可以用 world.requireResource(PhysicsKey) 取得） */
  get physics(): Physics {
    if (!this._physics) throw new Error('PhysicsPlugin 尚未安裝');
    return this._physics;
  }

  /** 顯示碰撞形狀線框 */
  get debug(): boolean {
    return this._debug;
  }

  set debug(on: boolean) {
    this._debug = on;
    if (!on && this.debugLines) this.debugLines.visible = false;
  }

  /**
   * @param engine 引擎
   */
  install(engine: Engine): void {
    const ecs = engine.getPlugin<EcsPlugin>('ecs')!;
    this.ecs = ecs;
    this.world = ecs.world;
    this.engine = engine;
    const url = this.options.settings === false ? null : (this.options.settings ?? PHYSICS_SETTINGS_URL);
    const settings = url !== null ? physicsSettingsData(url) : null;
    const physics = (this._physics = new Physics(this.rapier, ecs.world, {
      ...this.options,
      gravity: this.options.gravity ?? gravityOf(settings),
      worker: this.simWorker ?? undefined,
    }));
    physics.settings = settings;
    if (url !== null)
      this.offs.push(
        onPhysicsSettingsChanged((changed, file) => {
          if (changed !== url.replace(/^\.?\//, '')) return;
          // 設定檔的重力改了才換（遊戲執行中自己改過的重力不要蓋掉）
          const before = gravityOf(physics.settings);
          const after = gravityOf(file);
          physics.settings = file;
          if (!this.options.gravity && (before.x !== after.x || before.y !== after.y || before.z !== after.z))
            physics.gravity = after;
        }),
      );
    ecs.world.setResource(PhysicsKey, physics);
    this.offCodecs = registerSceneCodecs(ecs.world, physicsCodecs);

    this.offs.push(engine.on('input', () => physics.beginFrame(), -2000, 'physics-begin'));
    ecs.addSystem({
      name: 'physics-step',
      phase: 'fixedUpdate',
      priority: PHYSICS_STEP_PRIORITY,
      run: (_w, time) => physics.step(time.fixedDelta),
    });
    ecs.addSystem({
      name: 'physics-write',
      phase: 'lateUpdate',
      priority: PHYSICS_WRITE_PRIORITY,
      run: (_w, time) => physics.writeTransforms(time.alpha),
    });
    ecs.addSystem({ name: 'physics-debug', phase: 'render', priority: 850, run: () => this.drawDebug() });
  }

  uninstall(): void {
    this.offCodecs();
    this.offCodecs = () => {};
    for (const off of this.offs.splice(0)) off();
    this.ecs?.removeSystem('physics-debug').removeSystem('physics-write').removeSystem('physics-step');
    if (this.debugLines) {
      this.debugLines.removeFromParent();
      this.debugLines.geometry.dispose();
      (this.debugLines.material as THREE.Material).dispose();
      this.debugLines = null;
    }
    this._physics?.dispose();
    if (this.world?.getResource(PhysicsKey) === this._physics) this.world?.removeResource(PhysicsKey);
    this._physics = null;
    this.ecs = this.world = this.engine = null;
  }

  private drawDebug(): void {
    if (!this._debug) return;
    const render = this.engine?.getPlugin<RenderPlugin>('render');
    if (!render) return;
    if (!this.debugLines) {
      const material = new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true });
      this.debugLines = new THREE.LineSegments(new THREE.BufferGeometry(), material);
      this.debugLines.renderOrder = 999;
      this.debugLines.frustumCulled = false;
    }
    if (this.debugLines.parent !== render.scene) render.scene.add(this.debugLines);
    const { vertices, colors } = this.physics.debugBuffers();
    const geometry = this.debugLines.geometry;
    geometry.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 4));
    this.debugLines.visible = true;
  }
}
