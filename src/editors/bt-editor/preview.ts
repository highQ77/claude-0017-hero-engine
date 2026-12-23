/**
 * 行為樹編輯器的預覽：用引擎本身（AIPlugin 的找路、轉向移動）在測試場地執行正在編輯的行為樹。
 *
 * - 場地：20×20 公尺的地面、幾道牆（導航網格把牆標記成不能走）
 * - 「AI」：執行行為樹的角色（SteeringAgent，開著「找路」時加上 PathFollower）
 * - 「Player」：可以用滑鼠拖曳的玩家；行為樹參數裡用到的其他實體名稱也會各放一個
 * - 黑板的位置欄位（vec3、vec3[]）顯示成標記，拖曳可以修改初始值
 * - 視野：看得到（canSee）節點的視野範圍；找到的路徑
 *
 * 行為樹不是由 Brain 執行，而是預覽自己每幀呼叫 tree.tick：才能暫停、單步、記錄每個節點這一次的結果。
 */
import * as THREE from 'three';
import {
  AIPlugin,
  type BTFile,
  type BTNode,
  type BTStatus,
  type BehaviorTree,
  NavGrid,
  type SubtreeResolver,
  PathFollower,
  SteeringAgent,
  buildBehaviorTree,
  createBlackboard,
} from '../../ai';
import { Engine } from '../../core';
import { EcsPlugin, type Entity, type World } from '../../ecs';
import { OrbitControl, RenderPlugin, spawn } from '../../render';
import { HierarchyKey, ScenePlugin, Transform } from '../../scene';
import type { NodeRunState } from './canvas';
import { defOf, walk } from './model';
import { GRID_CENTER_COLOR, GRID_COLOR, VIEWPORT_BG } from '../shared/viewport';

/** 牆：[中心 x, 中心 z, 寬, 深] */
const WALLS: [number, number, number, number][] = [
  [-1.5, -2, 6, 0.6],
  [3.5, 1.5, 0.6, 5],
  [-5, 3, 0.6, 4],
  [0, 6.5, 5, 0.6],
];
const HALF = 10;
const AGENT_START = new THREE.Vector3(-6, 0, -6);
const PLAYER_START = new THREE.Vector3(5, 0, 6);
/** 黑板位置標記的顏色（依欄位順序） */
const MARKER_COLORS = ['#ffd166', '#8ecae6', '#f4a261', '#c39bd3', '#90be6d', '#ff6b9a'];

/** 預覽每一次執行的結果 */
export interface TickInfo {
  /** 節點 id → 這一次的結果 */
  states: Map<string, NodeRunState>;
  /** 整棵樹的結果 */
  status: BTStatus;
  /** 目前執行中的節點名稱 */
  path: string[];
  blackboard: Record<string, unknown>;
}

export class BTPreview {
  readonly engine = new Engine({ pauseOnHidden: false });
  private readonly world: World;
  private readonly render: RenderPlugin;
  private readonly ai = new AIPlugin();
  private readonly grid: NavGrid;
  private readonly wallEntities: Entity[] = [];
  private readonly agent: Entity;
  /** 名稱 → 可以拖曳的實體（Player 與參數裡用到的其他名稱） */
  private readonly actors = new Map<string, Entity>();
  /** 黑板位置標記：實體 → [欄位, 第幾個（vec3 是 -1）] */
  private markers = new Map<Entity, [string, number]>();
  private markerSig = '';
  private file: BTFile | null = null;
  private tree: BehaviorTree<Record<string, unknown>> | null = null;
  private blackboard: Record<string, unknown> = {};
  /** 每個節點最後一次執行：[第幾次, 結果] */
  private readonly visits = new Map<string, [number, BTStatus]>();
  private tickNo = 0;
  private playing = false;
  private stepping = false;
  private _speed = 1;
  private _walls = true;
  /** 顯示視野、路徑 */
  showSight = true;
  /** 有中斷點的節點 */
  breakpoints: ReadonlySet<string> = new Set();
  /** 沒有註冊的自訂節點：預覽時回傳的結果（節點 id → 結果；沒設定是成功） */
  stubs = new Map<string, BTStatus>();
  /** 找子樹檔案（編輯器讀進來的 public/ai 檔案） */
  subtrees: SubtreeResolver = () => undefined;
  /** 每次執行後 */
  onTick: ((info: TickInfo) => void) | null = null;
  /** 停在中斷點 */
  onBreak: ((id: string) => void) | null = null;
  /** 建立行為樹失敗（檔案有錯誤） */
  onError: ((message: string | null) => void) | null = null;
  /** 拖曳黑板位置標記放開後：欄位、第幾個（vec3 是 -1）、新位置 */
  onMarkerMoved: ((key: string, index: number, pos: [number, number, number]) => void) | null = null;
  /** 播放狀態改變 */
  onPlayingChange: ((playing: boolean) => void) | null = null;

  constructor(private readonly container: HTMLElement) {
    const ecs = new EcsPlugin();
    this.render = new RenderPlugin({ container, background: VIEWPORT_BG, shadows: true });
    this.engine.use(ecs).use(new ScenePlugin()).use(this.render).use(this.ai);
    this.world = ecs.world;
    const w = this.world;

    spawn.defaultLights(w, { shadows: true });
    spawn.mesh(w, {
      geometry: { box: [HALF * 2, 0.1, HALF * 2] },
      material: '#414144',
      position: [0, -0.05, 0],
      receiveShadow: true,
      name: '地面',
    });
    spawn.grid(w, {
      size: HALF * 2,
      divisions: HALF * 2,
      color: GRID_COLOR,
      centerColor: GRID_CENTER_COLOR,
      position: [0, 0.01, 0],
    });

    this.grid = new NavGrid({ min: { x: -HALF, z: -HALF }, max: { x: HALF, z: HALF }, cellSize: 0.5 });
    for (const [x, z, wd, d] of WALLS)
      this.wallEntities.push(
        spawn.mesh(w, {
          geometry: { box: [wd, 1.2, d] },
          material: '#6e6e73',
          position: [x, 0.6, z],
          castShadow: true,
          receiveShadow: true,
        }),
      );
    this.applyWalls();

    this.agent = this.body('#ff9f43', 'AI', AGENT_START);
    w.add(this.agent, SteeringAgent, { maxSpeed: 3, maxForce: 14 });
    w.add(this.agent, PathFollower, { repathInterval: 0.3 });
    this.actor('Player');

    const cam = spawn.camera(w, { position: [0, 17, 13], target: [0, 0, 0.5], fov: 45 });
    w.add(cam, OrbitControl, { target: new THREE.Vector3(0, 0, 0.5), minDistance: 6, maxDistance: 45 });

    ecs.addSystem({ name: 'bt-preview', priority: 249, run: (_w, t) => this.tick(t.delta) });
    ecs.addSystem({ name: 'bt-preview-draw', phase: 'lateUpdate', priority: 900, run: () => this.draw() });
    this.bindDrag();
    this.engine.time.timeScale = 0;
    this.engine.start();
  }

  // ───────── 控制 ─────────

  /** 換成新的行為樹內容：執行中時重新建立樹（保留黑板目前的值與位置） */
  setFile(file: BTFile): void {
    const first = this.file === null;
    this.file = file;
    this.syncActors();
    this.syncMarkers();
    if (first || !this.playing) return this.rebuild(first || this.tickNo === 0);
    this.rebuild(false);
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  play(): void {
    if (!this.tree) this.rebuild(true);
    if (!this.tree) return;
    this.playing = true;
    this.engine.time.timeScale = this._speed;
    this.onPlayingChange?.(true);
  }

  /** 整個預覽停下來、不再繪製（嵌在執行期檢查器裡，只看遊戲的狀態時） */
  sleep(): void {
    this.engine.pause();
  }

  pause(): void {
    this.playing = false;
    this.engine.time.timeScale = 0;
    this.onPlayingChange?.(false);
  }

  /** 執行一次（暫停中） */
  step(): void {
    if (!this.tree) this.rebuild(true);
    if (!this.tree) return;
    if (this.playing) this.pause();
    this.stepping = true;
    this.engine.time.timeScale = 1;
  }

  /** 從頭開始：位置、黑板、樹都重設 */
  reset(): void {
    this.pause();
    const t = this.world.get(this.agent, Transform)!;
    t.position.copy(AGENT_START);
    t.rotation.identity();
    const agent = this.world.get(this.agent, SteeringAgent)!;
    agent.velocity.set(0, 0, 0);
    agent.mode = 'idle';
    agent.target = null;
    agent.targetEntity = null;
    const pf = this.world.get(this.agent, PathFollower);
    if (pf) {
      pf.destination = null;
      pf.targetEntity = null;
    }
    this.world.get(this.actors.get('Player')!, Transform)!.position.copy(PLAYER_START);
    this.rebuild(true);
  }

  set speed(v: number) {
    this._speed = v;
    if (this.playing) this.engine.time.timeScale = v;
  }

  /** 牆與導航網格 */
  set showWalls(on: boolean) {
    this._walls = on;
    this.applyWalls();
  }

  /** AI 用導航網格找路（PathFollower）；關掉時直線前往 */
  set pathfinding(on: boolean) {
    if (on && !this.world.has(this.agent, PathFollower))
      this.world.add(this.agent, PathFollower, { repathInterval: 0.3 });
    if (!on && this.world.has(this.agent, PathFollower)) this.world.remove(this.agent, PathFollower);
  }

  /** 目前的黑板（執行中的值） */
  get currentBlackboard(): Record<string, unknown> {
    return this.blackboard;
  }

  // ───────── 內部 ─────────

  private applyWalls(): void {
    this.grid.setArea(-HALF, -HALF, HALF, HALF, true);
    for (const [i, e] of this.wallEntities.entries()) {
      const [x, z, wd, d] = WALLS[i];
      const t = this.world.get(e, Transform)!;
      t.scale.setScalar(this._walls ? 1 : 0.0001);
      if (this._walls) this.grid.setArea(x - wd / 2 - 0.3, z - d / 2 - 0.3, x + wd / 2 + 0.3, z + d / 2 + 0.3, false);
    }
    this.ai.navGrid = null;
    this.ai.navGrid = this.grid;
  }

  /** 角色：原點在腳底（距離、視線都用地面上的位置算），子物件是膠囊身體與白色鼻子（看得出面向哪裡） */
  private body(color: string, name: string, at: THREE.Vector3): Entity {
    const e = spawn.entity(this.world, { position: [at.x, 0, at.z], name });
    spawn.mesh(this.world, {
      geometry: { capsule: [0.3, 0.55] },
      material: color,
      position: [0, 0.58, 0],
      castShadow: true,
      parent: e,
    });
    spawn.mesh(this.world, {
      geometry: { cone: [0.13, 0.3], rotation: [-Math.PI / 2, 0, 0] },
      material: '#ffffff',
      position: [0, 0.78, -0.34],
      parent: e,
    });
    return e;
  }

  /** 可以拖曳的實體（依名稱） */
  private actor(name: string): Entity {
    let e = this.actors.get(name);
    if (e !== undefined) return e;
    const i = this.actors.size;
    const at = name === 'Player' ? PLAYER_START : new THREE.Vector3(Math.cos(i * 2.1) * 6, 0, Math.sin(i * 2.1) * 6);
    e = this.body(name === 'Player' ? '#5aa9e6' : '#c39bd3', name, at);
    this.actors.set(name, e);
    return e;
  }

  /** 行為樹參數裡用到的實體名稱，各放一個 */
  private syncActors(): void {
    const names = new Set<string>();
    walk(this.file?.root ?? null, (n) => {
      const def = defOf(n.type);
      for (const [k, p] of Object.entries(def?.params ?? {})) {
        const v = n.params?.[k] ?? p.default;
        if (
          (p.type === 'target' || p.type === 'position') &&
          typeof v === 'string' &&
          v &&
          !v.startsWith('$') &&
          v !== 'self'
        )
          names.add(v);
      }
    });
    for (const n of names) this.actor(n);
  }

  /** 黑板的位置欄位 → 標記 */
  private syncMarkers(): void {
    const bb = this.file?.blackboard ?? {};
    const sig = JSON.stringify(Object.entries(bb).filter(([, f]) => f.type === 'vec3' || f.type === 'vec3[]'));
    if (sig === this.markerSig) return;
    this.markerSig = sig;
    for (const e of this.markers.keys()) this.world.destroy(e);
    this.markers.clear();
    let ci = 0;
    for (const [key, f] of Object.entries(bb)) {
      if (f.type !== 'vec3' && f.type !== 'vec3[]') continue;
      const color = MARKER_COLORS[ci++ % MARKER_COLORS.length];
      const points = f.type === 'vec3' ? (f.default ? [f.default as number[]] : []) : (f.default as number[][]);
      points.forEach((p, i) => {
        const e = spawn.mesh(this.world, {
          geometry: { cylinder: [0.28, 0.06, 24] },
          material: { standard: { color, emissive: color, emissiveIntensity: 0.35 } },
          position: [p[0], 0.04, p[2]],
          name: `${key}${f.type === 'vec3[]' ? `[${i}]` : ''}`,
        });
        this.markers.set(e, [key, f.type === 'vec3' ? -1 : i]);
      });
    }
  }

  /** 重新建立行為樹（fresh：黑板也重新建立） */
  private rebuild(fresh: boolean): void {
    if (!this.file) return;
    let tree: BehaviorTree<Record<string, unknown>>;
    try {
      tree = buildBehaviorTree(this.file, {
        stub: (n) => {
          return () => this.stubs.get(n.id) ?? 'success';
        },
        subtrees: this.subtrees,
      });
    } catch (error) {
      this.tree = null;
      this.onError?.((error as Error).message);
      if (this.playing) this.pause();
      return;
    }
    this.onError?.(null);
    // 舊的樹執行中的移動要停下（新樹從頭開始）
    this.tree?.reset();
    this.tree = tree;
    this.visits.clear();
    if (fresh) {
      this.blackboard = createBlackboard(this.file, {}, this.subtrees);
      this.tickNo = 0;
    } else {
      const next = createBlackboard(this.file, {}, this.subtrees);
      for (const k of Object.keys(next)) if (k in this.blackboard) next[k] = this.blackboard[k];
      this.blackboard = next;
    }
    // 記錄每個節點這一次的結果
    const wrap = (node: BTNode<Record<string, unknown>>) => {
      const id = node.id;
      if (id) {
        const orig = node.tick.bind(node);
        node.tick = (ctx) => {
          const s = orig(ctx);
          this.visits.set(id, [this.tickNo, s]);
          return s;
        };
      }
      for (const c of node.children) wrap(c);
    };
    wrap(tree.root);
    this.report(null);
  }

  private tick(dt: number): void {
    if (!this.tree || (!this.playing && !this.stepping) || dt <= 0) return;
    this.tickNo++;
    const status = this.tree.tick({ entity: this.agent, world: this.world, dt, blackboard: this.blackboard });
    this.report(status);
    if (this.stepping) {
      this.stepping = false;
      this.engine.time.timeScale = 0;
    }
    // 中斷點：這一次執行到有中斷點的節點就暫停
    for (const id of this.breakpoints) {
      if (this.visits.get(id)?.[0] === this.tickNo) {
        if (this.playing) this.pause();
        this.onBreak?.(id);
        break;
      }
    }
  }

  private report(status: BTStatus | null): void {
    const states = new Map<string, NodeRunState>();
    for (const [id, [no, s]] of this.visits) states.set(id, { status: s, fresh: no === this.tickNo });
    this.onTick?.({
      states,
      status: status ?? 'running',
      path: this.tree?.activePath ?? [],
      blackboard: this.blackboard,
    });
  }

  /** 視野、路徑、黑板裡執行中的位置 */
  private draw(): void {
    const d = this.render.debug;
    const w = this.world;
    const t = w.get(this.agent, Transform)!;
    const pos = t.position;
    if (this.showSight && this.file) {
      const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(t.rotation);
      const yaw = Math.atan2(-forward.x, -forward.z);
      walk(this.file.root, (n) => {
        if (n.type !== 'canSee' || n.disabled) return;
        const range = Number(n.params?.range ?? 10);
        const fov = Math.min(360, Number(n.params?.fov ?? 120));
        if (!(range > 0)) return;
        const seen = this.visits.get(n.id);
        const color = seen?.[0] === this.tickNo && seen[1] === 'success' ? '#ff5050' : '#9fb0a0';
        const half = ((fov / 2) * Math.PI) / 180;
        const at = (a: number, r: number): [number, number, number] => [
          pos.x - Math.sin(yaw + a) * r,
          0.06,
          pos.z - Math.cos(yaw + a) * r,
        ];
        const o: [number, number, number] = [pos.x, 0.06, pos.z];
        if (fov < 360) {
          d.line(o, at(-half, range), { color });
          d.line(o, at(half, range), { color });
        }
        const steps = Math.max(8, Math.round(fov / 8));
        for (let i = 0; i < steps; i++)
          d.line(at(-half + (2 * half * i) / steps, range), at(-half + (2 * half * (i + 1)) / steps, range), { color });
      });
    }
    const pf = w.get(this.agent, PathFollower);
    if (this.showSight && pf && pf.path.length > 1 && pf.status === 'moving') {
      for (let i = Math.max(0, pf.index - 1); i < pf.path.length - 1; i++) {
        const a = pf.path[i];
        const b = pf.path[i + 1];
        d.line([a.x, 0.08, a.z], [b.x, 0.08, b.z], { color: '#ffd166' });
      }
    }
    // 黑板裡的位置（執行中改變的值，例如最後看到玩家的地方）
    for (const [k, v] of Object.entries(this.blackboard)) {
      if (!(v instanceof THREE.Vector3) || this.file?.blackboard[k]?.type !== 'vec3') continue;
      d.sphere([v.x, 0.3, v.z], 0.3, { color: '#ffd166' });
    }
  }

  // ───────── 拖曳 ─────────

  private ndc(e: PointerEvent): [number, number] {
    const r = this.container.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1];
  }

  /** 滑鼠下的地面位置（y = 0 的平面） */
  private groundAt(e: PointerEvent): THREE.Vector3 | null {
    const cam = this.render.activeCameraObject;
    if (!cam) return null;
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(...this.ndc(e)), cam);
    return ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Vector3());
  }

  private bindDrag(): void {
    const hierarchy = this.world.requireResource(HierarchyKey);
    const draggable = (e: Entity | null) => {
      for (let x = e; x !== null; x = hierarchy.parentOf(x)) {
        if ([...this.actors.values()].includes(x) || this.markers.has(x) || x === this.agent) return x;
      }
      return null;
    };
    this.container.addEventListener(
      'pointerdown',
      (ev) => {
        if (ev.button !== 0) return;
        const hit = this.render.pick(...this.ndc(ev), (h) => draggable(h.entity) !== null);
        const target = hit ? draggable(hit.entity) : null;
        if (target === null) return;
        // 拖曳實體時不要轉動攝影機
        ev.stopPropagation();
        ev.preventDefault();
        this.container.style.cursor = 'grabbing';
        const t = this.world.get(target, Transform)!;
        const move = (e: PointerEvent) => {
          const p = this.groundAt(e);
          if (!p) return;
          p.x = THREE.MathUtils.clamp(p.x, -HALF + 0.3, HALF - 0.3);
          p.z = THREE.MathUtils.clamp(p.z, -HALF + 0.3, HALF - 0.3);
          t.position.x = p.x;
          t.position.z = p.z;
          if (target === this.agent) this.world.get(this.agent, SteeringAgent)!.velocity.set(0, 0, 0);
        };
        const up = () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          this.container.style.cursor = '';
          const m = this.markers.get(target);
          if (m) {
            const r = (n: number) => Math.round(n * 10) / 10;
            this.onMarkerMoved?.(m[0], m[1], [r(t.position.x), 0, r(t.position.z)]);
          }
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
      },
      true,
    );
  }
}
