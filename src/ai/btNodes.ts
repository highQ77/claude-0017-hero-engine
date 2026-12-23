/**
 * 行為樹檔案（*.bt.json）的節點種類：流程（sequence、selector…）、裝飾（invert、cooldown…）、
 * 內建的條件與動作（看到目標、移動、巡邏、追擊…），以及遊戲自己註冊的節點（registerBTNode）。
 *
 * 參數的值可以是固定值，也可以是 '$名稱'：每次執行時讀黑板的值。
 * - 目標（target）：實體名稱（Name 元件，例如 'Player'）或 '$名稱'（黑板裡的實體）
 * - 位置（position）：[x, y, z]、實體名稱，或 '$名稱'（黑板裡的位置或實體）
 * - 黑板欄位（key）：欄位名稱（不加 $），例如 canSee 把看到的實體存進去
 *
 * 移動類的節點（moveTo、chase、flee、wander、patrol）需要實體上有 SteeringAgent；
 * 同時有 PathFollower 而且有導航網格時用找路（會繞過牆），否則直線前往。
 */
import * as THREE from 'three';
import { type AnimationControl, AnimationControlKey } from '../animation/keys';
import type { Entity, World } from '../ecs';
import { defineEvent } from '../ecs/Events';
import { Name, Parent, Transform } from '../scene';
import { BT, type BTContext, BTNode, type BTStatus } from './BehaviorTree';
import { PathFollower, SteeringAgent, type SteeringAgentData } from './components';
import { NavGridKey } from './keys';
import { canSee } from './perception';

// ───────── 型別 ─────────

/** 節點的分類：流程（多個子節點）、裝飾（一個子節點）、條件、動作（沒有子節點） */
export type BTNodeCategory = 'composite' | 'decorator' | 'condition' | 'action';

/** 黑板欄位的型別 */
export type BTValueType = 'number' | 'boolean' | 'string' | 'vec3' | 'vec3[]' | 'entity';

/**
 * 參數的型別（決定編輯器的輸入方式與執行時怎麼解讀）：
 * number、boolean、string、select（從 options 選）、key（黑板欄位名稱）、
 * target（實體）、position（位置）、value（任何值，例如 set 寫進黑板的值）
 */
export type BTParamType = 'number' | 'boolean' | 'string' | 'select' | 'key' | 'target' | 'position' | 'value';

/** 節點參數的定義 */
export interface BTParamDef {
  /** 參數的型別（決定編輯器的輸入方式與執行時怎麼解讀） */
  type: BTParamType;
  /** 顯示名稱 */
  label: string;
  /** 說明（編輯器滑鼠移到名稱上顯示） */
  hint?: string;
  /** 預設值（省略這個參數時使用） */
  default: unknown;
  /** 數字：最小值 */
  min?: number;
  /** 數字：最大值 */
  max?: number;
  /** 數字：編輯器每次加減多少 */
  step?: number;
  /** 單位（秒、公尺、度） */
  unit?: string;
  /** select：可選的值與顯示名稱 */
  options?: readonly (readonly [string, string])[];
  /** key：可以選哪些型別的黑板欄位（省略是全部） */
  keyTypes?: readonly BTValueType[];
  /** key：可以留空（不使用） */
  optional?: boolean;
}

/** 葉節點（條件、動作）執行時拿到的資訊 */
export interface BTLeafContext extends BTContext<Record<string, unknown>> {
  /** 這個節點在行為樹檔案裡的 id（用程式建立時是 null） */
  id: string | null;
  /** 這次執行的參數（'$名稱' 已經換成黑板的值） */
  params: Record<string, unknown>;
  /** 這個節點自己的暫存資料（節點結束或被中斷時清空） */
  state: Record<string, unknown>;
}

/** 節點種類的定義（內建的或 registerBTNode 註冊的） */
export interface BTNodeDef {
  /** 檔案裡的 type */
  type: string;
  /** 分類：流程（多個子節點）、裝飾（一個子節點）、條件、動作 */
  category: BTNodeCategory;
  /** 顯示名稱 */
  title: string;
  /** 說明 */
  description: string;
  /** 編輯器顯示的圖示（一個字元） */
  icon?: string;
  /** 參數 */
  params: Readonly<Record<string, BTParamDef>>;
  /**
   * 流程、裝飾節點：用子節點建立節點
   * @param params 參數（省略的已經換成預設值）
   * @param children 已經建立好的子節點
   */
  compose?(
    params: Record<string, unknown>,
    children: BTNode<Record<string, unknown>>[],
  ): BTNode<Record<string, unknown>>;
  /**
   * 條件、動作：每次執行時呼叫。條件回傳 true／false；動作回傳 'running'（還在做）、'failure'，不回傳視為成功
   * @param ctx 實體、世界、黑板、這次的參數與節點自己的暫存資料
   */
  tick?(ctx: BTLeafContext): BTStatus | boolean | void;
  /**
   * 執行中被中斷（例如優先度高的行為接手）時呼叫：清理自己的狀態
   * @param ctx 被中斷前最後一次執行的資訊
   */
  interrupt?(ctx: BTLeafContext): void;
  /** 內建節點 */
  builtin?: boolean;
}

/** registerBTNode 的設定（type、category、title、tick 必填） */
export type BTNodeRegistration = Omit<BTNodeDef, 'builtin' | 'compose' | 'description' | 'params'> & {
  /** 自訂節點只能是條件或動作 */
  category: 'condition' | 'action';
  /** 說明（編輯器的節點清單與屬性面板顯示） */
  description?: string;
  /** 參數（編輯器依型別顯示輸入欄位） */
  params?: Readonly<Record<string, BTParamDef>>;
};

/**
 * 行為樹的 emit 節點發出的事件：world.events.on(BTEvent, ({ entity, name, value }) => …)
 * name 是節點設定的事件名稱（例如 'attack'），value 是節點設定的值。
 */
export const BTEvent = defineEvent<{ entity: Entity; name: string; value: unknown }>('BTEvent');

// ───────── 參數的值 ─────────

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();

/** 實體目前的世界位置（沒有父節點時直接用 position：剛移動的值，世界矩陣要到這一幀的變換計算才更新） */
export function entityPosition(world: World, e: Entity, out = new THREE.Vector3()): THREE.Vector3 | null {
  const t = world.get(e, Transform);
  if (!t) return null;
  return world.has(e, Parent) ? out.setFromMatrixPosition(t.worldMatrix) : out.copy(t.position);
}

/** 依名稱（Name 元件）找實體 */
export function findEntityByName(world: World, name: string): Entity | null {
  let found: Entity | null = null;
  world.query([Name]).each((e, n) => {
    if (found === null && n.value === name) found = e;
  });
  return found;
}

/** '$名稱' → 黑板的值；其他值不變 */
export function resolveParam(value: unknown, blackboard: Record<string, unknown>): unknown {
  return typeof value === 'string' && value.startsWith('$') ? blackboard[value.slice(1)] : value;
}

/** 黑板的值是不是實體（ECS 的實體是整數） */
const isEntity = (v: unknown): v is Entity => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** 目標參數 → 實體（找不到、已銷毀時是 null） */
function targetOf(ctx: BTLeafContext, raw: unknown, cache: Record<string, unknown>): Entity | null {
  const { world } = ctx;
  if (isEntity(raw)) return world.isAlive(raw) ? raw : null;
  if (typeof raw !== 'string' || !raw) return null;
  if (raw === 'self') return ctx.entity;
  // 用名稱找：記住上次找到的（還活著、名稱沒變就不用再找）
  const prev = cache.entity as Entity | undefined;
  if (prev !== undefined && cache.name === raw && world.isAlive(prev) && world.get(prev, Name)?.value === raw)
    return prev;
  const e = findEntityByName(world, raw);
  cache.name = raw;
  cache.entity = e ?? undefined;
  return e;
}

/** 位置參數 → 世界座標（實體、[x, y, z]、{ x, y, z }；沒有時是 null） */
function positionOf(ctx: BTLeafContext, raw: unknown, cache: Record<string, unknown>, out: THREE.Vector3) {
  if (Array.isArray(raw) && raw.length >= 3 && raw.every((n) => typeof n === 'number'))
    return out.set(raw[0], raw[1], raw[2]);
  if (raw && typeof raw === 'object' && 'x' in raw && 'z' in raw) {
    const p = raw as { x: number; y?: number; z: number };
    return out.set(p.x, p.y ?? 0, p.z);
  }
  const e = targetOf(ctx, raw, cache);
  return e === null ? null : entityPosition(ctx.world, e, out);
}

/** 寫進黑板的值：[x, y, z] 轉成 Vector3，其他不變 */
function toBlackboardValue(v: unknown): unknown {
  if (Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number'))
    return new THREE.Vector3(v[0], v[1], v[2]);
  return v;
}

// ───────── 移動 ─────────

/** 正在控制每個角色移動的節點：被中斷的節點只在自己還是擁有者時才停下（避免蓋掉接手節點剛設定的目標） */
const movers = new WeakMap<SteeringAgentData, object>();

interface Mover {
  agent: SteeringAgentData;
  /** 有 PathFollower 而且有導航網格 */
  path: boolean;
}

function moverOf(ctx: BTLeafContext, owner: object, speed: unknown): Mover | null {
  const agent = ctx.world.get(ctx.entity, SteeringAgent);
  if (!agent) {
    warnOnce(ctx, 'no-agent', '移動類的節點需要實體上有 SteeringAgent');
    return null;
  }
  movers.set(agent, owner);
  if (typeof speed === 'number' && speed > 0) agent.maxSpeed = speed;
  const path = ctx.world.has(ctx.entity, PathFollower) && !!ctx.world.getResource(NavGridKey);
  return { agent, path };
}

/** 停下（只在自己還是擁有者時） */
function stopMoving(world: World, e: Entity, owner: object): void {
  const agent = world.get(e, SteeringAgent);
  if (!agent || movers.get(agent) !== owner) return;
  movers.delete(agent);
  const pf = world.get(e, PathFollower);
  if (pf) {
    pf.destination = null;
    pf.targetEntity = null;
  }
  agent.mode = 'idle';
  agent.target = null;
  agent.targetEntity = null;
}

/** 前往位置；回傳 'success'（到了）、'failure'（到不了）、'running' */
function goTo(ctx: BTLeafContext, m: Mover, p: THREE.Vector3, stopDistance: number): BTStatus {
  const { world, entity } = ctx;
  const self = entityPosition(world, entity, _b);
  if (self && Math.hypot(self.x - p.x, self.z - p.z) <= stopDistance) return 'success';
  if (m.path) {
    const pf = world.get(entity, PathFollower)!;
    pf.targetEntity = null;
    const d = pf.destination;
    // 目的地移動超過一點點才換（一直換會一直重新找路）
    if (!d || Math.hypot(d.x - p.x, d.z - p.z) > 0.05) pf.destination = { x: p.x, y: p.y, z: p.z };
    if (pf.status === 'unreachable') return 'failure';
    return pf.status === 'arrived' ? 'success' : 'running';
  }
  m.agent.targetEntity = null;
  m.agent.target = { x: p.x, y: p.y, z: p.z };
  m.agent.mode = 'arrive';
  return m.agent.arrived ? 'success' : 'running';
}

// ───────── 動畫 ─────────

/** 動畫控制（需要 AnimationPlugin；沒有時警告一次） */
function animOf(ctx: BTLeafContext): AnimationControl | null {
  const c = ctx.world.getResource(AnimationControlKey);
  if (!c) warnOnce(ctx, 'no-anim', '動畫類的節點需要 AnimationPlugin');
  return c ?? null;
}

const animLayer: BTParamDef = {
  type: 'string',
  label: '圖層',
  default: '',
  hint: '狀態機的圖層名稱；留空是基本的狀態',
};

// ───────── 警告 ─────────

const warned = new WeakMap<object, Set<string>>();
function warnOnce(ctx: BTLeafContext, key: string, message: string): void {
  let set = warned.get(ctx.state);
  if (!set) warned.set(ctx.state, (set = new Set()));
  if (set.has(key)) return;
  set.add(key);
  console.warn(`[行為樹] ${message}`);
}

// ───────── 節點定義 ─────────

/** 'default, terrain' → ['default', 'terrain']；空白是 undefined（全部） */
function layerNames(text: unknown): string[] | undefined {
  const names = String(text ?? '')
    .split(/[,，、\s]+/)
    .filter(Boolean);
  return names.length ? names : undefined;
}

const num = (label: string, def: number, extra: Partial<BTParamDef> = {}): BTParamDef => ({
  type: 'number',
  label,
  default: def,
  ...extra,
});
const target = (label = '目標', hint = '實體名稱（例如 Player），或 $黑板欄位（存著實體）'): BTParamDef => ({
  type: 'target',
  label,
  default: 'Player',
  hint,
});
const speedParam = num('速度', 0, {
  min: 0,
  max: 20,
  step: 0.1,
  unit: '公尺/秒',
  hint: '0：不改（用 SteeringAgent 的最快速度）',
});

const BUILTIN_DEFS: BTNodeDef[] = [
  // ── 流程 ──
  {
    type: 'sequence',
    category: 'composite',
    title: '依序執行',
    icon: '→',
    description:
      '由左到右執行子節點：全部成功才成功，有一個失敗就停下（「先做 A 再做 B」）。會記得做到哪一個，下次從那裡繼續（前面的條件不會重新檢查；要一直檢查請用「條件依序」）。',
    params: {},
    compose: (_p, children) => BT.sequence(...children),
  },
  {
    type: 'reactive',
    category: 'composite',
    title: '條件依序',
    icon: '⇶',
    description:
      '和「依序執行」一樣由左到右，但每次都從最左邊重新執行：前面的條件不成立時，中斷後面正在做的動作（例如「看得到玩家 → 追擊」，看不到就停止追擊）。',
    params: {},
    compose: (_p, children) => new ReactiveSequence('reactive', children),
  },
  {
    type: 'selector',
    category: 'composite',
    title: '優先選擇',
    icon: '?',
    description:
      '由左到右嘗試子節點，第一個不失敗的生效（越左邊優先度越高）。每次都從最左邊重新判斷，所以優先度高的條件成立時會中斷正在做的低優先行為。',
    params: {},
    compose: (_p, children) => BT.selector(...children),
  },
  {
    type: 'parallel',
    category: 'composite',
    title: '同時執行',
    icon: '⇉',
    description: '每次都執行所有子節點。',
    params: {
      policy: {
        type: 'select',
        label: '成功條件',
        default: 'all',
        options: [
          ['all', '全部成功'],
          ['one', '一個成功'],
        ],
      },
    },
    compose: (p, children) => BT.parallel(p.policy === 'one' ? 'one' : 'all', ...children),
  },
  // ── 裝飾 ──
  {
    type: 'invert',
    category: 'decorator',
    title: '反轉',
    icon: '!',
    description: '成功變失敗、失敗變成功（例如「看不到玩家」）。',
    params: {},
    compose: (_p, [child]) => BT.invert(child),
  },
  {
    type: 'succeed',
    category: 'decorator',
    title: '一定成功',
    icon: '✓',
    description: '子節點不論成功或失敗都當作成功（可有可無的步驟）。',
    params: {},
    compose: (_p, [child]) => BT.succeed(child),
  },
  {
    type: 'repeat',
    category: 'decorator',
    title: '重複',
    icon: '↻',
    description: '重複執行子節點幾次；子節點失敗就失敗。',
    params: { times: num('次數', 0, { min: 0, step: 1, hint: '0：無限次' }) },
    compose: (p, [child]) => BT.repeat(child, (p.times as number) > 0 ? (p.times as number) : Infinity),
  },
  {
    type: 'cooldown',
    category: 'decorator',
    title: '冷卻',
    icon: '⏲',
    description: '子節點做完後，幾秒內直接回傳失敗（例如攻擊之間的間隔）。',
    params: { seconds: num('秒數', 1, { min: 0, step: 0.1, unit: '秒' }) },
    compose: (p, [child]) => BT.cooldown(p.seconds as number, child),
  },
  {
    type: 'timeout',
    category: 'decorator',
    title: '逾時',
    icon: '⌛',
    description: '子節點執行超過幾秒就中斷並失敗（例如找太久就放棄）。',
    params: { seconds: num('秒數', 5, { min: 0, step: 0.1, unit: '秒' }) },
    compose: (p, [child]) => BT.timeout(p.seconds as number, child),
  },
  {
    type: 'subtree',
    category: 'action',
    title: '子樹',
    icon: '⧉',
    description:
      '執行另一個行為樹檔案（例如共用的「受傷逃跑」），和這棵樹共用同一份黑板；子樹的結果就是這個節點的結果。子樹的黑板欄位會加進這棵樹的黑板。',
    params: {
      src: { type: 'string', label: '行為樹檔案', default: '', hint: '例如 ai/flee.bt.json（相對網站根目錄）' },
    },
    // 由 buildBehaviorTree 換成子樹的根節點；直接執行到這裡代表沒有載入子樹
    tick: () => 'failure',
  },
  // ── 條件 ──
  {
    type: 'canSee',
    category: 'condition',
    title: '看得到',
    icon: '👁',
    description: '目標在視野內（距離、視角），中間沒有被擋住。可以把看到的實體與位置存進黑板。',
    params: {
      target: target(),
      range: num('視距', 10, { min: 0, step: 0.5, unit: '公尺' }),
      fov: num('視角', 120, { min: 1, max: 360, step: 1, unit: '度', hint: '360：全方位' }),
      eyeHeight: num('眼睛高度', 0, { step: 0.1, unit: '公尺', hint: '相對實體原點' }),
      occlusion: {
        type: 'select',
        label: '遮擋',
        default: 'physics',
        hint: '物理：用物理射線檢查（需要 PhysicsPlugin）；導航網格：中間的格子都可以走才算看得到',
        options: [
          ['physics', '物理'],
          ['navgrid', '導航網格'],
          ['none', '不檢查'],
        ],
      },
      layers: {
        type: 'string',
        label: '擋視線的層',
        default: '',
        optional: true,
        hint: '遮擋是「物理」時：物理編輯器的碰撞層名稱，用逗號分開（例如 default,terrain）；空白是全部都會擋',
      },
      store: { type: 'key', label: '存實體到', default: '', optional: true, keyTypes: ['entity'] },
      storePosition: { type: 'key', label: '存位置到', default: '', optional: true, keyTypes: ['vec3'] },
    },
    tick(ctx) {
      const { params: p, world, entity, blackboard } = ctx;
      const t = targetOf(ctx, p.target, ctx.state);
      if (t === null) return false;
      // 先用目前的位置判斷距離（世界矩陣要到這一幀的變換計算才更新，剛移動或剛產生的實體還是舊的）
      const a = entityPosition(world, entity, _a);
      const b = entityPosition(world, t, _b);
      if (!a || !b || a.distanceTo(b) > (p.range as number)) return false;
      const occlusion = p.occlusion as string;
      const sees = canSee(world, entity, t, {
        range: p.range as number,
        fov: p.fov as number,
        eyeHeight: p.eyeHeight as number,
        occlusion: occlusion === 'physics',
        layers: layerNames(p.layers),
      });
      if (!sees) return false;
      if (occlusion === 'navgrid') {
        const grid = world.getResource(NavGridKey);
        if (grid && !grid.lineOfSight(a, b)) return false;
      }
      if (p.store) blackboard[p.store as string] = t;
      if (p.storePosition) {
        const pos = entityPosition(world, t, new THREE.Vector3());
        if (pos) blackboard[p.storePosition as string] = pos;
      }
      return true;
    },
  },
  {
    type: 'inRange',
    category: 'condition',
    title: '在範圍內',
    icon: '◎',
    description: '和目標（實體或位置）的水平距離在幾公尺內。',
    params: {
      target: { type: 'position', label: '目標', default: 'Player', hint: '實體名稱、[x, y, z]，或 $黑板欄位' },
      distance: num('距離', 2, { min: 0, step: 0.1, unit: '公尺' }),
    },
    tick(ctx) {
      const p = positionOf(ctx, ctx.params.target, ctx.state, _a);
      const self = entityPosition(ctx.world, ctx.entity, _b);
      return !!p && !!self && Math.hypot(p.x - self.x, p.z - self.z) <= (ctx.params.distance as number);
    },
  },
  {
    type: 'check',
    category: 'condition',
    title: '檢查黑板',
    icon: '≟',
    description: '比較黑板的值，例如「血量 < 30」「有線索（不是空的）」。',
    params: {
      key: { type: 'key', label: '欄位', default: '' },
      op: {
        type: 'select',
        label: '比較',
        default: 'set',
        options: [
          ['set', '有值（不是空的）'],
          ['empty', '是空的'],
          ['==', '='],
          ['!=', '≠'],
          ['>', '>'],
          ['>=', '≥'],
          ['<', '<'],
          ['<=', '≤'],
        ],
      },
      value: { type: 'value', label: '值', default: 0, hint: '數字、true／false、文字，或 $黑板欄位' },
    },
    tick(ctx) {
      const { params: p, blackboard } = ctx;
      const v = blackboard[p.key as string];
      const empty = v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);
      const w = p.value;
      switch (p.op) {
        case 'set':
          return !empty;
        case 'empty':
          return empty;
        case '==':
          return v === w;
        case '!=':
          return v !== w;
        case '>':
          return (v as number) > (w as number);
        case '>=':
          return (v as number) >= (w as number);
        case '<':
          return (v as number) < (w as number);
        case '<=':
          return (v as number) <= (w as number);
      }
      return false;
    },
  },
  {
    type: 'chance',
    category: 'condition',
    title: '機率',
    icon: '🎲',
    description: '有一定機率成功（讓行為帶一點隨機）。',
    params: { probability: num('機率', 0.5, { min: 0, max: 1, step: 0.05, hint: '0～1，例如 0.3 是 30%' }) },
    tick: (ctx) => Math.random() < (ctx.params.probability as number),
  },
  // ── 動作 ──
  {
    type: 'wait',
    category: 'action',
    title: '等待',
    icon: '⏸',
    description: '等幾秒後成功。「最多」大於「秒數」時，每次在兩者之間隨機。',
    params: {
      seconds: num('秒數', 1, { min: 0, step: 0.1, unit: '秒' }),
      max: num('最多', 0, { min: 0, step: 0.1, unit: '秒', hint: '0：固定秒數' }),
    },
    tick(ctx) {
      const { params: p, state } = ctx;
      if (state.target === undefined) {
        const lo = p.seconds as number;
        const hi = p.max as number;
        state.target = hi > lo ? lo + Math.random() * (hi - lo) : lo;
        state.elapsed = 0;
      }
      state.elapsed = (state.elapsed as number) + ctx.dt;
      return (state.elapsed as number) >= (state.target as number) ? 'success' : 'running';
    },
  },
  {
    type: 'moveTo',
    category: 'action',
    title: '前往',
    icon: '➜',
    description: '走到目標位置，到了就成功；到不了（導航網格找不到路）就失敗。',
    params: {
      target: { type: 'position', label: '目的地', default: [0, 0, 0], hint: '[x, y, z]、實體名稱，或 $黑板欄位' },
      speed: speedParam,
      stopDistance: num('抵達距離', 0.3, { min: 0, step: 0.05, unit: '公尺' }),
    },
    tick(ctx) {
      const p = positionOf(ctx, ctx.params.target, ctx.state, _a);
      if (!p) return 'failure';
      const m = moverOf(ctx, ctx.state, ctx.params.speed);
      return m ? goTo(ctx, m, p, ctx.params.stopDistance as number) : 'failure';
    },
    interrupt: (ctx) => stopMoving(ctx.world, ctx.entity, ctx.state),
  },
  {
    type: 'chase',
    category: 'action',
    title: '追擊',
    icon: '⇢',
    description:
      '追著目標跑（預測它的移動）。一直執行，直到被中斷、目標消失（失敗），或追到「抓到距離」以內（成功）。可以持續把目標位置記在黑板（追丟時去那裡找）。',
    params: {
      target: target(),
      speed: speedParam,
      catchDistance: num('抓到距離', 0, { min: 0, step: 0.1, unit: '公尺', hint: '0：不會因為追到而結束' }),
      remember: { type: 'key', label: '記住位置到', default: '', optional: true, keyTypes: ['vec3'] },
    },
    tick(ctx) {
      const { world, entity, params: p } = ctx;
      const t = targetOf(ctx, p.target, ctx.state);
      if (t === null) return 'failure';
      const m = moverOf(ctx, ctx.state, p.speed);
      if (!m) return 'failure';
      const tp = entityPosition(world, t, _a);
      if (p.remember && tp) blackboard(ctx)[p.remember as string] = tp.clone();
      const self = entityPosition(world, entity, _b);
      if (
        (p.catchDistance as number) > 0 &&
        tp &&
        self &&
        Math.hypot(tp.x - self.x, tp.z - self.z) <= (p.catchDistance as number)
      )
        return 'success';
      if (m.path) {
        const pf = world.get(entity, PathFollower)!;
        pf.destination = null;
        pf.targetEntity = t;
        if (pf.status === 'unreachable') return 'failure';
      } else {
        m.agent.target = null;
        m.agent.targetEntity = t;
        m.agent.mode = 'pursue';
      }
      return 'running';
    },
    interrupt: (ctx) => stopMoving(ctx.world, ctx.entity, ctx.state),
  },
  {
    type: 'flee',
    category: 'action',
    title: '逃離',
    icon: '⇠',
    description: '遠離目標（預測它的移動），離開到「安全距離」以外就成功。',
    params: {
      target: target('威脅'),
      speed: speedParam,
      distance: num('安全距離', 8, { min: 0, step: 0.5, unit: '公尺' }),
    },
    tick(ctx) {
      const { world, entity, params: p } = ctx;
      const t = targetOf(ctx, p.target, ctx.state);
      if (t === null) return 'success';
      const tp = entityPosition(world, t, _a);
      const self = entityPosition(world, entity, _b);
      if (tp && self && Math.hypot(tp.x - self.x, tp.z - self.z) >= (p.distance as number)) {
        stopMoving(world, entity, ctx.state);
        return 'success';
      }
      const m = moverOf(ctx, ctx.state, p.speed);
      if (!m) return 'failure';
      const pf = world.get(entity, PathFollower);
      if (pf) {
        pf.destination = null;
        pf.targetEntity = null;
      }
      m.agent.target = null;
      m.agent.targetEntity = t;
      m.agent.mode = 'evade';
      return 'running';
    },
    interrupt: (ctx) => stopMoving(ctx.world, ctx.entity, ctx.state),
  },
  {
    type: 'wander',
    category: 'action',
    title: '漫步',
    icon: '〰',
    description: '隨機走來走去（一直執行）。搭配「逾時」可以只走一段時間。',
    params: { speed: speedParam },
    tick(ctx) {
      const m = moverOf(ctx, ctx.state, ctx.params.speed);
      if (!m) return 'failure';
      const pf = ctx.world.get(ctx.entity, PathFollower);
      if (pf) {
        pf.destination = null;
        pf.targetEntity = null;
      }
      m.agent.target = null;
      m.agent.targetEntity = null;
      m.agent.mode = 'wander';
      return 'running';
    },
    interrupt: (ctx) => stopMoving(ctx.world, ctx.entity, ctx.state),
  },
  {
    type: 'patrol',
    category: 'action',
    title: '巡邏',
    icon: '⟲',
    description: '依序走過巡邏點，每到一點停幾秒，走完再從頭（一直執行）。目前走到第幾點存在黑板，被中斷後會接著走。',
    params: {
      points: { type: 'key', label: '巡邏點', default: '', keyTypes: ['vec3[]'], hint: '黑板裡的位置清單（vec3[]）' },
      index: {
        type: 'key',
        label: '目前第幾點',
        default: '',
        optional: true,
        keyTypes: ['number'],
        hint: '黑板的數字欄位；留空時每次從第一點開始',
      },
      speed: speedParam,
      pause: num('每點停留', 1, { min: 0, step: 0.1, unit: '秒' }),
      stopDistance: num('抵達距離', 0.3, { min: 0, step: 0.05, unit: '公尺' }),
    },
    tick(ctx) {
      const { params: p, state } = ctx;
      const bb = blackboard(ctx);
      const points = bb[p.points as string];
      if (!Array.isArray(points) || !points.length) {
        warnOnce(ctx, 'no-points', `巡邏：黑板的「${String(p.points)}」沒有巡邏點`);
        return 'failure';
      }
      const indexKey = p.index as string;
      let i = indexKey ? Number(bb[indexKey]) || 0 : ((state.i as number | undefined) ?? 0);
      i = ((Math.floor(i) % points.length) + points.length) % points.length;
      const m = moverOf(ctx, state, p.speed);
      if (!m) return 'failure';
      if (state.waiting !== undefined) {
        state.waiting = (state.waiting as number) - ctx.dt;
        if ((state.waiting as number) > 0) return 'running';
        state.waiting = undefined;
        i = (i + 1) % points.length;
      }
      const pt = positionOf(ctx, points[i], {}, _a);
      if (indexKey) bb[indexKey] = i;
      else state.i = i;
      if (!pt) return 'failure';
      const s = goTo(ctx, m, pt, p.stopDistance as number);
      if (s === 'success') {
        stopMoving(ctx.world, ctx.entity, state);
        movers.set(m.agent, state);
        state.waiting = p.pause as number;
      } else if (s === 'failure') {
        // 到不了的點：跳過
        i = (i + 1) % points.length;
        if (indexKey) bb[indexKey] = i;
        else state.i = i;
      }
      return 'running';
    },
    interrupt: (ctx) => stopMoving(ctx.world, ctx.entity, ctx.state),
  },
  {
    type: 'stop',
    category: 'action',
    title: '停下',
    icon: '■',
    description: '停止移動。',
    params: {},
    tick(ctx) {
      const agent = ctx.world.get(ctx.entity, SteeringAgent);
      if (agent) movers.set(agent, ctx.state);
      stopMoving(ctx.world, ctx.entity, ctx.state);
    },
  },
  {
    type: 'lookAt',
    category: 'action',
    title: '面向',
    icon: '↗',
    description: '轉身面向目標（水平方向，前方是 -Z）。',
    params: {
      target: { type: 'position', label: '目標', default: 'Player', hint: '實體名稱、[x, y, z]，或 $黑板欄位' },
    },
    tick(ctx) {
      const p = positionOf(ctx, ctx.params.target, ctx.state, _a);
      const t = ctx.world.get(ctx.entity, Transform);
      const self = entityPosition(ctx.world, ctx.entity, _b);
      if (!p || !t || !self) return 'failure';
      const dx = p.x - self.x;
      const dz = p.z - self.z;
      if (Math.hypot(dx, dz) > 1e-4) t.rotation.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(-dx, -dz));
    },
  },
  {
    type: 'set',
    category: 'action',
    title: '設定黑板',
    icon: '✎',
    description: '把值寫進黑板（值是 $名稱 時複製另一個欄位；null 清空）。',
    params: {
      key: { type: 'key', label: '欄位', default: '' },
      value: {
        type: 'value',
        label: '值',
        default: null,
        hint: '數字、true／false、文字、[x, y, z]、null，或 $黑板欄位',
      },
    },
    tick(ctx) {
      const v = ctx.params.value;
      blackboard(ctx)[ctx.params.key as string] = v instanceof THREE.Vector3 ? v.clone() : toBlackboardValue(v);
    },
  },
  {
    type: 'add',
    category: 'action',
    title: '加減數值',
    icon: '±',
    description: '黑板的數字欄位加上一個值（負數是減），例如計數、扣體力。',
    params: {
      key: { type: 'key', label: '欄位', default: '', keyTypes: ['number'] },
      amount: num('加上', 1, { step: 1 }),
    },
    tick(ctx) {
      const bb = blackboard(ctx);
      const k = ctx.params.key as string;
      bb[k] = (Number(bb[k]) || 0) + (ctx.params.amount as number);
    },
  },
  {
    type: 'emit',
    category: 'action',
    title: '發出事件',
    icon: '📣',
    description:
      '發出 BTEvent 事件讓遊戲程式處理（播動畫、音效、攻擊…）：world.events.on(BTEvent, ({ entity, name, value }) => …)。',
    params: {
      event: { type: 'string', label: '事件名稱', default: 'event' },
      value: { type: 'value', label: '值', default: null, hint: '一起送出的值（可以是 $黑板欄位）' },
    },
    tick(ctx) {
      ctx.world.events.emit(BTEvent, { entity: ctx.entity, name: ctx.params.event as string, value: ctx.params.value });
    },
  },
  // ── 動畫 ──
  {
    type: 'animInput',
    category: 'action',
    title: '設定動畫輸入',
    icon: '🎚',
    description:
      '設定動畫狀態機的輸入（數字或開關），例如追擊時 speed 設成 4。實體要有 AnimationStateMachine；觸發器請用「觸發動畫」。',
    params: {
      input: { type: 'string', label: '輸入', default: 'speed', hint: '動畫編輯器裡的輸入名稱' },
      value: { type: 'value', label: '值', default: 0, hint: '數字、true／false，或 $黑板欄位' },
    },
    tick(ctx) {
      const c = animOf(ctx);
      const v = ctx.params.value;
      if (!c) return 'failure';
      if (typeof v !== 'number' && typeof v !== 'boolean') {
        warnOnce(ctx, 'anim-value', `設定動畫輸入：值要是數字或 true／false（現在是 ${JSON.stringify(v)}）`);
        return 'failure';
      }
      if (c.setInput(ctx.entity, ctx.params.input as string, v)) return 'success';
      warnOnce(ctx, 'no-sm', '設定動畫輸入：實體沒有 AnimationStateMachine');
      return 'failure';
    },
  },
  {
    type: 'animTrigger',
    category: 'action',
    title: '觸發動畫',
    icon: '⚡',
    description:
      '觸發動畫狀態機的觸發器（攻擊、跳躍這類發生一次的事）。觸發後馬上成功；要等動作做完，後面接「等待動畫」。',
    params: {
      input: { type: 'string', label: '觸發器', default: 'attack', hint: '動畫編輯器裡 trigger 型別的輸入名稱' },
    },
    tick(ctx) {
      const c = animOf(ctx);
      if (!c) return 'failure';
      if (c.fireTrigger(ctx.entity, ctx.params.input as string)) return 'success';
      warnOnce(ctx, 'no-sm', '觸發動畫：實體沒有 AnimationStateMachine');
      return 'failure';
    },
  },
  {
    type: 'animWait',
    category: 'action',
    title: '等待動畫',
    icon: '⏳',
    description:
      '等動畫狀態機進入某個狀態、那個狀態的片段播完一次，或離開那個狀態。從下一幀開始看（前面的「觸發動畫」這時才換狀態），狀態留空是那時的狀態：「觸發動畫 → 等待動畫（播完一次）」就是等攻擊做完。超過時間限制就失敗。',
    params: {
      state: { type: 'string', label: '狀態', default: '', hint: '留空：下一幀的狀態（剛觸發的動作）' },
      until: {
        type: 'select',
        label: '等到',
        default: 'finish',
        options: [
          ['enter', '進入狀態'],
          ['finish', '播完一次'],
          ['leave', '離開狀態'],
        ],
      },
      layer: animLayer,
      timeout: num('時間限制', 5, { min: 0, step: 0.5, unit: '秒', hint: '0：不限' }),
    },
    tick(ctx) {
      const c = animOf(ctx);
      if (!c) return 'failure';
      const { params: p, state } = ctx;
      const st = c.status(ctx.entity, p.layer as string);
      if (!st) {
        warnOnce(ctx, 'no-sm', '等待動畫：實體沒有 Animator（或沒有這個圖層）');
        return 'failure';
      }
      if (state.elapsed === undefined) {
        // 第一次：狀態機還沒處理這一幀的觸發器、輸入（它在 lateUpdate），下一幀才開始看
        state.elapsed = 0;
        state.entered = false;
        return 'running';
      }
      if (state.target === undefined) state.target = (p.state as string) || st.state;
      state.elapsed = (state.elapsed as number) + ctx.dt;
      const want = state.target as string | null;
      const inState = st.state === want;
      if (inState) state.entered = true;
      const until = p.until as string;
      if (until === 'enter' && inState) return 'success';
      if (until === 'leave' && !inState && (state.entered || want === null)) return 'success';
      if (until === 'finish') {
        if (inState && (st.finished || (st.duration > 0 && st.stateTime >= st.duration))) return 'success';
        // 進去過又離開了（被別的轉換換掉）也算結束
        if (state.entered && !inState) return 'success';
      }
      const timeout = p.timeout as number;
      return timeout > 0 && (state.elapsed as number) >= timeout ? 'failure' : 'running';
    },
  },
  {
    type: 'animState',
    category: 'condition',
    title: '動畫狀態是',
    icon: '🎞',
    description: '動畫狀態機目前在這個狀態（例如還在攻擊時不要移動）。',
    params: {
      state: { type: 'string', label: '狀態', default: 'idle' },
      layer: animLayer,
    },
    tick(ctx) {
      const st = animOf(ctx)?.status(ctx.entity, ctx.params.layer as string);
      return st?.state === ctx.params.state;
    },
  },
  {
    type: 'animPlay',
    category: 'action',
    title: '播放動畫',
    icon: '▶',
    description: '直接播放模型的動畫片段（實體沒有動畫狀態機時用；有狀態機時請用輸入控制）。不循環時可以等播完才成功。',
    params: {
      clip: { type: 'string', label: '片段', default: '', hint: '模型裡的動畫片段名稱' },
      loop: { type: 'boolean', label: '循環', default: false },
      fade: num('淡入', 0.25, { min: 0, step: 0.05, unit: '秒' }),
      wait: { type: 'boolean', label: '等播完', default: true, hint: '不循環時等片段播完才成功' },
    },
    tick(ctx) {
      const c = animOf(ctx);
      if (!c) return 'failure';
      const { params: p, state } = ctx;
      const clip = p.clip as string;
      if (!state.started) {
        if (!c.play(ctx.entity, clip, { loop: p.loop as boolean, fade: p.fade as number, restart: true })) {
          warnOnce(ctx, 'no-animator', '播放動畫：實體沒有 Animator');
          return 'failure';
        }
        state.started = true;
        if (p.loop || !p.wait) return 'success';
        return 'running';
      }
      const st = c.status(ctx.entity);
      // 模型裡沒有這個片段（或模型還在載入）
      if (!st || st.clip === null) {
        state.waited = ((state.waited as number) ?? 0) + ctx.dt;
        if ((state.waited as number) < 5) return 'running';
        warnOnce(ctx, 'no-clip', `播放動畫：沒有片段「${clip}」`);
        return 'failure';
      }
      // 被別的程式換掉片段也算結束
      if (st.clip !== clip) return 'success';
      return st.finished ? 'success' : 'running';
    },
  },
  {
    type: 'log',
    category: 'action',
    title: '輸出訊息',
    icon: '✉',
    description: '在主控台印出訊息（除錯用）；{名稱} 會換成黑板的值。',
    params: { message: { type: 'string', label: '訊息', default: '' } },
    tick(ctx) {
      const bb = blackboard(ctx);
      const text = String(ctx.params.message).replace(/\{(\w+)\}/g, (_m, k: string) => String(bb[k]));
      console.log(`[行為樹 #${ctx.entity}] ${text}`);
    },
  },
];

/** 黑板（ctx.blackboard 的型別比較寬鬆，這裡統一當成物件） */
function blackboard(ctx: BTLeafContext): Record<string, unknown> {
  return ctx.blackboard;
}

// ───────── 註冊 ─────────

const registry = new Map<string, BTNodeDef>(BUILTIN_DEFS.map((d) => [d.type, { ...d, builtin: true }]));

/** 檔案裡的 type 規則：英文字母開頭，英數字、_、-、. */
const VALID_TYPE = /^[A-Za-z][\w.-]*$/;

/**
 * 註冊自己的條件或動作節點，行為樹檔案就能用 type 引用它（要在載入行為樹之前註冊）。
 * 行為樹編輯器會掃描專案程式裡的 registerBTNode 呼叫，列在節點清單的「自訂」。
 * @example
 * registerBTNode({
 *   type: 'attack', category: 'action', title: '攻擊',
 *   params: { damage: { type: 'number', label: '傷害', default: 10 } },
 *   tick(ctx) { hurt(ctx.blackboard.target, ctx.params.damage); },
 * });
 * @param def 節點種類：type、category、title、params、tick（interrupt 可省略）
 * @returns 取消註冊的函式
 */
export function registerBTNode(def: BTNodeRegistration): () => void {
  if (!VALID_TYPE.test(def.type)) throw new Error(`行為樹節點的 type「${def.type}」不合法：要是英文字母開頭的英數字`);
  const existing = registry.get(def.type);
  if (existing?.builtin) throw new Error(`「${def.type}」是內建的行為樹節點，請換一個名稱`);
  if (def.category !== 'condition' && def.category !== 'action')
    throw new Error(`自訂節點「${def.type}」的 category 要是 'condition' 或 'action'`);
  const full: BTNodeDef = { description: '', params: {}, ...def, builtin: false };
  registry.set(def.type, full);
  return () => {
    if (registry.get(def.type) === full) registry.delete(def.type);
  };
}

/**
 * 取得節點種類的定義（沒有時是 undefined）
 * @param type 檔案裡的節點種類，例如 'patrol'
 */
export function btNodeDef(type: string): BTNodeDef | undefined {
  return registry.get(type);
}

/** 所有節點種類（內建的在前面） */
export function btNodeDefs(): BTNodeDef[] {
  return [...registry.values()];
}

/** 每個分類要幾個子節點：[最少, 最多] */
export function childLimits(category: BTNodeCategory): [number, number] {
  if (category === 'composite') return [1, Infinity];
  if (category === 'decorator') return [1, 1];
  return [0, 0];
}

// ───────── 條件依序 ─────────

/** 每次都從第一個子節點重新執行的依序執行：前面的子節點失敗或還在執行時，中斷後面正在執行的 */
class ReactiveSequence extends BTNode<Record<string, unknown>> {
  constructor(
    label: string,
    readonly nodes: BTNode<Record<string, unknown>>[],
  ) {
    super(label);
  }
  get children(): readonly BTNode<Record<string, unknown>>[] {
    return this.nodes;
  }
  /** 中斷 from 之後還在執行的子節點 */
  private stopAfter(from: number): void {
    for (let i = from + 1; i < this.nodes.length; i++)
      if (this.nodes[i].lastStatus === 'running') this.nodes[i].reset();
  }
  protected run(ctx: BTContext<Record<string, unknown>>): BTStatus {
    for (let i = 0; i < this.nodes.length; i++) {
      const s = this.nodes[i].tick(ctx);
      if (s === 'success') continue;
      this.stopAfter(i);
      return s;
    }
    return 'success';
  }
  override reset(): void {
    super.reset();
    for (const c of this.nodes) c.reset();
  }
}

// ───────── 葉節點 ─────────

/** 條件、動作節點：每次執行時把參數的 $名稱 換成黑板的值，再呼叫定義的 tick */
export class BTLeaf extends BTNode<Record<string, unknown>> {
  private readonly state: Record<string, unknown> = {};
  private lastCtx: BTContext<Record<string, unknown>> | null = null;

  /**
   * @param def 節點種類
   * @param params 參數（檔案裡的值，省略的用預設值）
   * @param label 顯示名稱
   * @param override 取代 def.tick（編輯器預覽沒有註冊的自訂節點時用）
   */
  constructor(
    readonly def: BTNodeDef,
    readonly params: Readonly<Record<string, unknown>>,
    label: string,
    private readonly override?: (ctx: BTLeafContext) => BTStatus,
  ) {
    super(label);
  }

  get children(): readonly BTNode<Record<string, unknown>>[] {
    return [];
  }

  private context(ctx: BTContext<Record<string, unknown>>): BTLeafContext {
    const resolved: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(this.params)) {
      // 黑板欄位名稱（key）不解析：本來就是名稱
      resolved[k] = this.def.params[k]?.type === 'key' ? v : resolveParam(v, ctx.blackboard);
    }
    return { ...ctx, id: this.id, params: resolved, state: this.state };
  }

  protected run(ctx: BTContext<Record<string, unknown>>): BTStatus {
    this.lastCtx = ctx;
    const lc = this.context(ctx);
    const r = this.override ? this.override(lc) : this.def.tick?.(lc);
    if (r === true || r === undefined) return 'success';
    if (r === false) return 'failure';
    return r;
  }

  protected override onFinish(): void {
    for (const k of Object.keys(this.state)) delete this.state[k];
  }

  override reset(): void {
    const wasRunning = this.lastStatus === 'running';
    if (wasRunning && this.lastCtx && this.def.interrupt) this.def.interrupt(this.context(this.lastCtx));
    super.reset();
  }
}
