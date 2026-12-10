import * as THREE from 'three';
import type { Engine, Plugin } from '../core/Engine';
import type { EcsPlugin, Entity, World } from '../ecs';
import { PhysicsKey } from '../physics/keys';
import { RigidBody } from '../physics/components';
import { Parent, Transform, type TransformData } from '../scene';
import { Brain, PathFollower, SteeringAgent } from './components';
import type { NavGrid } from './NavGrid';
import { arrive, evade, flee, pursue, seek, separation, truncate, wander } from './steering';
import { NavGridKey } from './keys';
import { registerSceneCodecs, registerSceneSettings } from '../scene/SceneFile';
import { aiSettings } from './sceneSettings';
import { BrainLoader } from './BrainLoader';
import { BTDebugBridge } from './btDebug';
import { aiCodecs } from './sceneCodecs';
export { NavGridKey } from './keys';

/** update 階段的順序：大腦（決定要做什麼）→ 找路 → 轉向移動 */
export const BRAIN_PRIORITY = 250;
/** 找路系統在 update 階段的優先度 */
export const PATH_PRIORITY = 280;
/** 轉向系統在 update 階段的優先度（在找路之後） */
export const STEERING_PRIORITY = 300;

const _pos = new THREE.Vector3();
const _target = new THREE.Vector3();
const _force = new THREE.Vector3();
const _tmp = new THREE.Vector3();
const _targetVel = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _yAxis = new THREE.Vector3(0, 1, 0);

/** AI 外掛的設定 */
export interface AIPluginOptions {
  /**
   * 找路（PathFollower）在 Web Worker 裡算，預設 false。導航網格很大、很多角色同時找路時打開：
   * 主執行緒不用等 A*，路徑晚一兩幀才回來（等的時候角色照舊路線走，第一次找路時先站著）
   */
  pathWorker?: boolean;
}

/**
 * AI 外掛：行為樹大腦、導航網格找路、轉向移動。需先安裝 EcsPlugin 與 ScenePlugin。
 * 有 PhysicsPlugin 時，動態剛體的角色會用物理速度移動。
 */
export class AIPlugin implements Plugin {
  readonly name = 'ai';
  readonly dependencies = ['ecs', 'scene'] as const;
  private ecs: EcsPlugin | null = null;
  private world: World | null = null;
  private pendingGrid: NavGrid | null = null;
  private readonly lastRepath = new Map<Entity, { time: number; target: THREE.Vector3 }>();
  private elapsed = 0;
  /** 已經錯開思考時間的大腦（tickRate > 0） */
  private readonly staggered = new Set<Entity>();
  /** 分離用的鄰居格子（每幀重建、重複使用） */
  private readonly cells = new Map<number, Entity[]>();
  private readonly cellPool: Entity[][] = [];
  private readonly neighbors: THREE.Vector3[] = [];
  private offRemove: (() => void) | null = null;
  /** 取消登記場景設定 */
  private offSettings: () => void = () => {};
  /** 取消登記場景檔存讀規則（Brain） */
  private offCodecs: () => void = () => {};
  /** Brain.src：載入行為樹檔案 */
  private loader: BrainLoader | null = null;
  /**
   * false：不執行大腦、找路、轉向移動（例如 3D 場景編輯器在編輯時，角色不會自己走掉；試玩時才打開）。
   * 行為樹檔案照樣載入。
   */
  running = true;
  /** 開發時：讓行為樹編輯器看得到這個遊戲裡的大腦（btDebug.ts） */
  private debug: BTDebugBridge | null = null;
  /** pathWorker：還在等路徑的角色、回來的結果（下一幀套用） */
  private readonly pendingPaths = new Set<Entity>();
  private readonly pathResults: (() => void)[] = [];

  /** @param options 找路要不要在 Worker 裡算 */
  constructor(private readonly options: AIPluginOptions = {}) {}

  /** 設定或取得導航網格 */
  get navGrid(): NavGrid | null {
    return this.world?.getResource(NavGridKey) ?? this.pendingGrid;
  }

  set navGrid(grid: NavGrid | null) {
    if (!this.world) {
      this.pendingGrid = grid;
      return;
    }
    if (grid) this.world.setResource(NavGridKey, grid);
    else this.world.removeResource(NavGridKey);
    // 網格改變：所有角色重新找路
    this.lastRepath.clear();
  }

  /**
   * 重新載入所有用行為樹檔案（Brain.src）的大腦：樹與黑板重新建立。
   * 例如晚一點才用 registerBTNode 註冊自訂節點時，之前因為不認識節點而載入失敗的大腦可以重新載入。
   */
  reloadBrains(): void {
    this.loader?.reloadAll();
  }

  /**
   * @param engine 引擎
   */
  install(engine: Engine): void {
    const ecs = engine.getPlugin<EcsPlugin>('ecs')!;
    this.ecs = ecs;
    this.world = ecs.world;
    if (this.pendingGrid) this.navGrid = this.pendingGrid;
    this.offSettings = registerSceneSettings(ecs.world, aiSettings(this));
    this.offCodecs = registerSceneCodecs(ecs.world, aiCodecs);
    const loader = (this.loader = new BrainLoader(ecs.world));
    // 只在開發伺服器（有熱更新）時；打包後的遊戲不會連線
    if (import.meta.hot && typeof BroadcastChannel !== 'undefined') this.debug = new BTDebugBridge(ecs.world);
    const offPath = ecs.world.onRemove(PathFollower, (e) => this.lastRepath.delete(e));
    const offBrain = ecs.world.onRemove(Brain, (e) => this.staggered.delete(e));
    this.offRemove = () => {
      offPath();
      offBrain();
    };
    ecs.addSystem({ name: 'ai-brain-load', priority: BRAIN_PRIORITY - 1, run: () => loader.update() });
    ecs.addSystem({
      name: 'ai-brain',
      priority: BRAIN_PRIORITY,
      run: (w, t) => {
        if (this.running) this.updateBrains(w, t.delta);
        this.debug?.update(t.delta);
      },
    });
    ecs.addSystem({
      name: 'ai-path',
      priority: PATH_PRIORITY,
      run: (w, t) => this.running && this.updatePaths(w, t.delta),
    });
    ecs.addSystem({
      name: 'ai-steering',
      priority: STEERING_PRIORITY,
      run: (w, t) => this.running && this.updateSteering(w, t.delta),
    });
  }

  uninstall(): void {
    this.ecs
      ?.removeSystem('ai-steering')
      .removeSystem('ai-path')
      .removeSystem('ai-brain')
      .removeSystem('ai-brain-load');
    this.loader?.dispose();
    this.loader = null;
    this.debug?.dispose();
    this.debug = null;
    this.offCodecs();
    this.offCodecs = () => {};
    this.offRemove?.();
    this.staggered.clear();
    this.pendingPaths.clear();
    this.pathResults.length = 0;
    this.offSettings();
    this.offSettings = () => {};
    this.lastRepath.clear();
    this.ecs = this.world = null;
  }

  // ───────── 大腦 ─────────

  private updateBrains(world: World, dt: number): void {
    world.query([Brain]).each((entity, brain) => {
      if (!brain.enabled || !brain.tree) return;
      let step = dt;
      if (brain.tickRate > 0) {
        const interval = 1 / brain.tickRate;
        // 錯開：同樣頻率的大腦不要擠在同一幀思考（依實體編號分散在一個間隔裡，結果固定）
        if (!this.staggered.has(entity)) {
          this.staggered.add(entity);
          brain.accumulator += (((entity as number) * 0.618034) % 1) * interval;
        }
        brain.accumulator += dt;
        if (brain.accumulator + 1e-9 < interval) return; // 容許浮點誤差
        step = brain.accumulator;
        brain.accumulator = 0;
      }
      brain.status = brain.tree.tick({ entity, world, dt: step, blackboard: brain.blackboard });
    });
  }

  // ───────── 找路 ─────────

  private updatePaths(world: World, dt: number): void {
    this.elapsed += dt;
    for (const apply of this.pathResults.splice(0)) apply();
    const grid = world.getResource(NavGridKey);
    world.query([PathFollower, SteeringAgent, Transform]).each((e, pf, agent, t) => {
      // 目標位置
      let goal: THREE.Vector3 | null = null;
      if (pf.targetEntity !== null) {
        const tt = world.get(pf.targetEntity, Transform);
        if (tt) goal = worldPosition(world, pf.targetEntity, tt, _target);
        else pf.targetEntity = null; // 目標已消失
      }
      if (!goal && pf.destination) goal = _target.set(pf.destination.x, pf.destination.y, pf.destination.z);
      if (!goal) {
        if (pf.status !== 'idle') this.stop(pf, agent);
        return;
      }
      if (!grid) return; // 還沒有導航網格

      worldPosition(world, e, t, _pos);
      const last = this.lastRepath.get(e);
      const needRepath =
        !last ||
        pf.status === 'idle' ||
        (this.elapsed - last.time >= pf.repathInterval && last.target.distanceTo(goal) > pf.repathDistance);
      if (needRepath && this.options.pathWorker) {
        // Worker 裡找路：結果回來的下一幀套用；等的時候照舊路線走（第一次找路時先站著）
        if (!this.pendingPaths.has(e)) {
          const target = goal.clone();
          this.lastRepath.set(e, { time: this.elapsed, target });
          this.pendingPaths.add(e);
          const settle = (path: THREE.Vector3[] | null) =>
            this.pathResults.push(() => {
              this.pendingPaths.delete(e);
              const f = world.get(e, PathFollower);
              const a = world.get(e, SteeringAgent);
              if (f && a) this.applyPath(f, a, path);
            });
          grid.findPathAsync(_pos, target).then(settle, () => settle(null));
        }
        if (pf.status === 'idle') return;
      } else if (needRepath) {
        const path = grid.findPath(_pos, goal);
        this.lastRepath.set(e, { time: this.elapsed, target: goal.clone() });
        if (!this.applyPath(pf, agent, path)) return;
      }
      if (pf.status !== 'moving' && pf.status !== 'arrived') return;

      // 經過路徑點就換下一個
      while (pf.index < pf.path.length - 1 && horizontalDistance(_pos, pf.path[pf.index]) < pf.waypointRadius)
        pf.index++;
      const isLast = pf.index >= pf.path.length - 1;
      const waypoint = pf.path[pf.index];
      agent.targetEntity = null;
      agent.target = { x: waypoint.x, y: _pos.y, z: waypoint.z };
      agent.mode = isLast ? 'arrive' : 'seek';
      pf.status = isLast && horizontalDistance(_pos, waypoint) <= agent.stopDistance + 0.05 ? 'arrived' : 'moving';
    });
  }

  /** 換上新的路徑（找不到時停下、狀態是 unreachable）；有路時 true */
  private applyPath(
    pf: { path: THREE.Vector3[]; index: number; status: string },
    agent: { mode: string; target: unknown },
    path: THREE.Vector3[] | null,
  ): boolean {
    if (!path) {
      pf.path = [];
      pf.status = 'unreachable';
      agent.mode = 'idle';
      agent.target = null;
      return false;
    }
    pf.path = path;
    pf.index = path.length > 1 ? 1 : 0; // 第 0 點是自己的位置
    pf.status = 'moving';
    return true;
  }

  private stop(pf: { path: THREE.Vector3[]; status: string }, agent: { mode: string; target: unknown }): void {
    pf.path = [];
    pf.status = 'idle';
    agent.mode = 'idle';
    agent.target = null;
  }

  // ───────── 轉向移動 ─────────

  private updateSteering(world: World, dt: number): void {
    if (dt <= 0) return;
    const physics = world.getResource(PhysicsKey);
    const agents = world.query([SteeringAgent, Transform]);
    // 鄰居位置（分離用）：放進均勻的格子（格子大小 = 最大的分離半徑），每個角色只比較附近 27 格，
    // 角色很多時不用兩兩比較
    const positions = new Map<Entity, THREE.Vector3>();
    let cellSize = 0;
    for (const e of agents.entities) {
      positions.set(e, worldPosition(world, e, world.get(e, Transform)!, new THREE.Vector3()));
      const a = world.get(e, SteeringAgent)!;
      if (a.separation > 0) cellSize = Math.max(cellSize, a.separationRadius);
    }
    const cells = this.cells;
    for (const list of cells.values()) {
      list.length = 0;
      this.cellPool.push(list);
    }
    cells.clear();
    if (cellSize > 0)
      for (const [e, p] of positions) {
        const key = cellKey(Math.floor(p.x / cellSize), Math.floor(p.y / cellSize), Math.floor(p.z / cellSize));
        let list = cells.get(key);
        if (!list) cells.set(key, (list = this.cellPool.pop() ?? []));
        list.push(e);
      }

    agents.each((e, a, t) => {
      const pos = positions.get(e)!;
      const v = a.velocity;
      _force.set(0, 0, 0);

      // 目標
      let target: THREE.Vector3 | null = null;
      _targetVel.set(0, 0, 0);
      if (a.targetEntity !== null) {
        const tt = world.get(a.targetEntity, Transform);
        if (tt) {
          target = worldPosition(world, a.targetEntity, tt, _target);
          const other = world.get(a.targetEntity, SteeringAgent);
          if (other) _targetVel.copy(other.velocity);
          else if (physics?.bodyOf(a.targetEntity)) physics.getLinearVelocity(a.targetEntity, _targetVel);
        }
      } else if (a.target) {
        target = _target.set(a.target.x, a.target.y, a.target.z);
      }
      if (target && a.planar) target.y = pos.y;

      a.arrived = false;
      switch (a.mode) {
        case 'seek':
          if (target) seek(pos, v, target, a.maxSpeed, _force);
          if (target && horizontalDistance(pos, target) <= a.stopDistance) a.arrived = true;
          break;
        case 'arrive':
          if (target) {
            arrive(pos, v, target, a.maxSpeed, a.slowRadius, _force);
            if (horizontalDistance(pos, target) <= a.stopDistance) a.arrived = true;
          }
          break;
        case 'flee':
          if (target) flee(pos, v, target, a.maxSpeed, _force);
          break;
        case 'pursue':
          if (target) pursue(pos, v, target, _targetVel, a.maxSpeed, _force);
          break;
        case 'evade':
          if (target) evade(pos, v, target, _targetVel, a.maxSpeed, _force);
          break;
        case 'wander': {
          const state = { angle: a.wanderAngle };
          wander(pos, v, state, a.maxSpeed, dt, {}, _force);
          a.wanderAngle = state.angle;
          break;
        }
        default:
          _force.copy(v).multiplyScalar(-4); // idle：逐漸停下
      }
      // 轉向力 =（期望速度 − 目前速度）× 靈敏度。
      // 只用速度差當力時，力最多只有 maxSpeed，速度要好幾秒才跟得上；
      // 乘上 maxForce / maxSpeed 後，差距最大時能用滿 maxForce，反應才靈活。
      if (a.mode !== 'idle') _force.multiplyScalar(a.maxForce / Math.max(a.maxSpeed, 1e-6));

      if (a.separation > 0) {
        const neighbors = this.neighbors;
        neighbors.length = 0;
        const cx = Math.floor(pos.x / cellSize);
        const cy = Math.floor(pos.y / cellSize);
        const cz = Math.floor(pos.z / cellSize);
        for (let dx = -1; dx <= 1; dx++)
          for (let dy = -1; dy <= 1; dy++)
            for (let dz = -1; dz <= 1; dz++)
              for (const other of cells.get(cellKey(cx + dx, cy + dy, cz + dz)) ?? []) {
                const p = positions.get(other)!;
                if (other !== e && p.distanceTo(pos) < a.separationRadius) neighbors.push(p);
              }
        if (neighbors.length)
          _force.addScaledVector(separation(pos, neighbors, a.separationRadius, a.maxSpeed, _tmp), a.separation);
      }

      if (a.planar) _force.y = 0;
      truncate(_force, a.maxForce);
      v.addScaledVector(_force, dt);
      if (a.planar) v.y = 0;
      truncate(v, a.maxSpeed);
      if (a.arrived && a.mode === 'arrive') v.multiplyScalar(0.5); // 抵達後收住，避免來回晃動

      // 移動
      const body = world.get(e, RigidBody);
      if (physics && body?.type === 'dynamic') {
        const current = physics.getLinearVelocity(e, _tmp);
        physics.setLinearVelocity(e, { x: v.x, y: a.planar ? current.y : v.y, z: v.z });
      } else {
        t.position.addScaledVector(v, dt); // 角色最好沒有父節點，區域座標即世界座標
      }

      // 朝向移動方向（-Z 為前方）
      if (a.faceMovement && Math.hypot(v.x, v.z) > 0.05) {
        const yaw = Math.atan2(-v.x, -v.z);
        _q.setFromAxisAngle(_yAxis, yaw);
        const k = 1 - Math.exp(-a.turnSpeed * dt);
        if (physics && body?.type === 'dynamic') {
          // 經過 physics（物理在 Worker 裡模擬時也會送過去）
          if (physics.bodyOf(e)) physics.setRotation(e, physics.getRotation(e, _q2).slerp(_q, k));
        } else {
          t.rotation.slerp(_q, k);
        }
      }
    });
  }
}

/**
 * 實體目前的世界位置。沒有父節點時直接用 position（永遠是最新的）；
 * 世界矩陣要到這一幀的變換計算才更新，剛生成的實體還是初始值。
 */
function worldPosition(world: World, e: Entity, t: TransformData, out: THREE.Vector3): THREE.Vector3 {
  return world.has(e, Parent) ? out.setFromMatrixPosition(t.worldMatrix) : out.copy(t.position);
}

function horizontalDistance(a: { x: number; z: number }, b: { x: number; z: number }): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

/** 格子的編號（三個整數雜湊成一個數字；不同格子撞到同一個編號時只是多比較幾個角色） */
function cellKey(x: number, y: number, z: number): number {
  return ((x * 73856093) ^ (y * 19349663) ^ (z * 83492791)) | 0;
}
