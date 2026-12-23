/**
 * 開發時，執行期檢查器（/runtime-inspector.html）和遊戲之間的連線：
 * 同一個瀏覽器的 BroadcastChannel('hero-runtime-debug')。只在開發伺服器時建立（ScenePlugin 安裝時）。
 *
 * 一問一答：檢查器送 { type: 'request', id, req, method, params }，遊戲回 { type: 'reply', id, req, result | error }。
 * 遊戲自己不會定時送資料，檢查器沒開時沒有額外的工作。
 *   { type: 'list' }  → 每個遊戲回 { type: 'hello', id, title, url, embedded }；頁面關閉時送 { type: 'bye', id }
 */
import { Color, Euler, MathUtils, Matrix3, Matrix4, Quaternion, Vector2, Vector3, Vector4 } from 'three';
import type { Engine } from '../core/Engine';
import type { EcsPlugin, Entity } from '../ecs';
import type { Hierarchy } from './Hierarchy';
import { isPlainObject } from './json';
import { Name } from './Name';
import { type SceneManager, SceneMember } from './SceneManager';

export const RUNTIME_DEBUG_CHANNEL = 'hero-runtime-debug';

/** 元件欄位的值（可以用 postMessage 送出去） */
export type DebugValue =
  /** entity：這個數字是一個還活著的實體 */
  | { t: 'number'; v: number; entity?: boolean }
  | { t: 'string'; v: string }
  | { t: 'bool'; v: boolean }
  /** three.js 的向量 */
  | { t: 'vec'; v: number[] }
  /** Quaternion、Euler：度（X、Y、Z） */
  | { t: 'rotation'; v: number[] }
  /** '#rrggbb' */
  | { t: 'color'; v: string }
  | { t: 'object'; fields: [string, DebugValue][]; more: number }
  | { t: 'array'; items: DebugValue[]; more: number }
  /** 只能看的：null、函式、類別的實例、太深的物件 */
  | { t: 'other'; v: string };

/** 送回遊戲的值：數字、文字、布林，或數字陣列（向量、旋轉的度數）、'#rrggbb' */
export type DebugInput = number | string | boolean | number[];

export interface DebugEntity {
  e: number;
  parent: number | null;
  name: string;
  scene: string;
  /** 元件（DebugTree.types 的索引） */
  c: number[];
}

export interface DebugTree {
  /** 內容的代號：下次帶著它來問，沒變時回 null */
  hash: string;
  types: string[];
  entities: DebugEntity[];
}

export interface DebugInfo {
  state: string;
  /** 遊戲的分頁看不到（引擎會自動暫停） */
  hidden: boolean;
  fps: number;
  frame: number;
  elapsed: number;
  timeScale: number;
  entities: number;
  scene: string | null;
  systems: ReturnType<EcsPlugin['systemList']>;
  plugins: { name: string; dependencies: string[] }[];
  resources: { name: string; kind: string }[];
}

/** 檢查器可以問的事：方法 → [參數, 回答] */
export interface RuntimeDebugMethods {
  tree: [{ hash?: string }, DebugTree | null];
  /** 實體已經銷毀時是 null */
  entity: [{ e: number }, { components: { name: string; value: DebugValue }[] } | null];
  /** 改元件的一個欄位；回傳改完的值 */
  set: [{ e: number; component: string; path: (string | number)[]; value: DebugInput }, DebugValue];
  info: [Record<string, never>, DebugInfo];
  resource: [{ name: string }, DebugValue];
  control: [{ action: 'pause' | 'resume' | 'step' } | { action: 'timeScale'; value: number }, null];
  system: [{ name: string; enabled: boolean }, null];
}
export type RuntimeDebugMethod = keyof RuntimeDebugMethods;

export type RuntimeDebugCommand =
  | { type: 'list' }
  | { type: 'request'; id: string; req: string; method: RuntimeDebugMethod; params: unknown };

export type RuntimeDebugMessage =
  /** embedded：遊戲在 iframe 裡（檢查器中間打開的） */
  | { type: 'hello'; id: string; title: string; url: string; embedded: boolean }
  | { type: 'reply'; id: string; req: string; result?: unknown; error?: string }
  | { type: 'bye'; id: string };

/** 只能看的元件 */
export const READ_ONLY: ReadonlySet<string> = new Set(['Parent', 'SceneMember']);

const MAX_DEPTH = 5;
const MAX_ITEMS = 60;

type Vec = Vector2 | Vector3 | Vector4;
const isVec = (v: unknown): v is Vec => v instanceof Vector3 || v instanceof Vector2 || v instanceof Vector4;
const degrees = (e: Euler) => [e.x, e.y, e.z].map((r) => MathUtils.radToDeg(r));

/** 類別名稱（three.js 打包後有些類別叫 _Matrix4） */
const kindOf = (v: object): string => (v.constructor?.name || '物件').replace(/^_/, '');

const describe = (v: unknown): string => {
  if (v === null || v === undefined) return String(v);
  if (typeof v === 'function') return '函式';
  if (typeof v !== 'object') return String(v);
  const kind = kindOf(v);
  if (v instanceof Map || v instanceof Set) return `${kind}（${v.size} 項）`;
  if (ArrayBuffer.isView(v)) return `${kind}（${(v as unknown as ArrayLike<number>).length ?? v.byteLength}）`;
  if (v instanceof Matrix4 || v instanceof Matrix3) return kind;
  const name = (v as { name?: unknown }).name;
  return typeof name === 'string' && name ? `${kind}「${name}」` : kind;
};

/**
 * 元件的資料 → 可以送出去的樣子
 * @param value 值
 * @param isEntity 這個欄位的數字是不是活著的實體（欄位名稱、數字）
 */
export function encodeDebugValue(
  value: unknown,
  isEntity: (key: string, v: number) => boolean = () => false,
  key = '',
  depth = 0,
): DebugValue {
  switch (typeof value) {
    case 'number':
      return isEntity(key, value) ? { t: 'number', v: value, entity: true } : { t: 'number', v: value };
    case 'string':
      return { t: 'string', v: value };
    case 'boolean':
      return { t: 'bool', v: value };
  }
  if (isVec(value)) return { t: 'vec', v: value.toArray() };
  if (value instanceof Quaternion) return { t: 'rotation', v: degrees(new Euler().setFromQuaternion(value, 'XYZ')) };
  if (value instanceof Euler) return { t: 'rotation', v: degrees(value) };
  if (value instanceof Color) return { t: 'color', v: `#${value.getHexString()}` };
  if (depth >= MAX_DEPTH) return { t: 'other', v: describe(value) };
  if (Array.isArray(value))
    return {
      t: 'array',
      items: value.slice(0, MAX_ITEMS).map((v) => encodeDebugValue(v, isEntity, key, depth + 1)),
      more: Math.max(0, value.length - MAX_ITEMS),
    };
  if (isPlainObject(value)) {
    const all = Object.entries(value);
    return {
      t: 'object',
      fields: all.slice(0, MAX_ITEMS).map(([k, v]) => [k, encodeDebugValue(v, isEntity, k, depth + 1)]),
      more: Math.max(0, all.length - MAX_ITEMS),
    };
  }
  return { t: 'other', v: describe(value) };
}

const numbers = (v: DebugInput, count: number): number[] => {
  if (!Array.isArray(v) || v.length !== count || !v.every((n) => Number.isFinite(n)))
    throw new Error(`要是 ${count} 個數字`);
  return v;
};

/** 把送來的值放進原本的值：回傳要存回去的值（向量、旋轉、顏色直接改原本的物件） */
function assign(old: unknown, v: DebugInput): unknown {
  if (isVec(old)) return old.fromArray(numbers(v, old.toArray().length) as [number, number, number, number]);
  if (old instanceof Quaternion || old instanceof Euler) {
    const [x, y, z] = numbers(v, 3).map((d) => MathUtils.degToRad(d));
    return old instanceof Quaternion ? old.setFromEuler(new Euler(x, y, z, 'XYZ')) : old.set(x, y, z);
  }
  if (old instanceof Color) {
    if (typeof v !== 'string' || !/^#[0-9a-f]{6}$/i.test(v)) throw new Error('顏色要寫成 #rrggbb');
    return old.set(v);
  }
  if (typeof old !== typeof v || typeof old === 'object') throw new Error('這個欄位不能改');
  if (typeof v === 'number' && !Number.isFinite(v)) throw new Error('要是有限的數字');
  return v;
}

/**
 * 改元件的一個欄位。裡面的一般物件、陣列（材質描述等）換成新的一份：
 * 很多實體可能共用同一個描述，而且系統用「是不是同一個物件」判斷有沒有改。
 * @param data 元件的資料
 * @param path 欄位的路徑，例如 ['material', 'standard', 'roughness']
 * @param value 新的值
 */
export function setDebugValue(data: object, path: readonly (string | number)[], value: DebugInput): void {
  const put = (box: unknown, i: number): unknown => {
    if (i === path.length) return assign(box, value);
    const key = path[i];
    if (!(Array.isArray(box) || isPlainObject(box)) || !Object.hasOwn(box, key))
      throw new Error(`沒有「${path.slice(0, i + 1).join('.')}」這個欄位`);
    const old = (box as Record<string | number, unknown>)[key];
    const next = put(old, i + 1);
    if (next === old) return box;
    const copy = (Array.isArray(box) ? [...box] : { ...box }) as Record<string | number, unknown>;
    copy[key] = next;
    return copy;
  };
  if (!path.length) throw new Error('沒有指定欄位');
  const root = data as Record<string | number, unknown>;
  if (!Object.hasOwn(root, path[0])) throw new Error(`沒有「${path[0]}」這個欄位`);
  const old = root[path[0]];
  const next = put(old, 1);
  if (next !== old) root[path[0]] = next;
}

/** 內容的代號（FNV-1a） */
function hashOf(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return `${text.length}-${(h >>> 0).toString(36)}`;
}

type Handlers = {
  [M in RuntimeDebugMethod]: (params: RuntimeDebugMethods[M][0]) => RuntimeDebugMethods[M][1];
};

/** 回答檢查器的函式（和 BroadcastChannel 分開，方便測試） */
export function createRuntimeDebug(
  engine: Engine,
  ecs: EcsPlugin,
  hierarchy: Hierarchy,
  scenes: SceneManager,
): Handlers {
  const { world } = ecs;
  /** 名稱像實體的欄位（entity、target、owner…），而且那個實體還在 */
  const isEntity = (key: string, v: number) =>
    /(entity|entities|target|owner|parent)$/i.test(key) && world.isAlive(v as Entity);
  const find = (e: number, name: string) => {
    const found = world.componentsOf(e as Entity).find((c) => c.type.name === name);
    if (!found) throw new Error(world.isAlive(e as Entity) ? `沒有元件「${name}」` : '實體已經銷毀');
    return found.value as object;
  };
  return {
    tree({ hash }) {
      const types: string[] = [];
      const byEntity = new Map<Entity, number[]>();
      for (const e of world.entities()) byEntity.set(e, []);
      world.eachComponentType((type, entities) => {
        const i = types.push(type.name) - 1;
        for (const e of entities) byEntity.get(e)?.push(i);
      });
      const entities: DebugEntity[] = [];
      for (const [e, c] of byEntity)
        entities.push({
          e,
          parent: hierarchy.parentOf(e),
          name: world.get(e, Name)?.value ?? '',
          scene: world.get(e, SceneMember)?.scene ?? '',
          c,
        });
      const now = hashOf(JSON.stringify([types, entities]));
      return now === hash ? null : { hash: now, types, entities };
    },
    entity({ e }) {
      if (!world.isAlive(e as Entity)) return null;
      return {
        components: world
          .componentsOf(e as Entity)
          .map(({ type, value }) => ({ name: type.name, value: encodeDebugValue(value, isEntity) })),
      };
    },
    set({ e, component, path, value }) {
      // 父子關係、所屬場景另外有索引，直接改會對不上
      if (READ_ONLY.has(component)) throw new Error(`${component} 不能在這裡改`);
      const data = find(e, component);
      setDebugValue(data, path, value);
      let v: unknown = data;
      for (const key of path) v = (v as Record<string | number, unknown>)[key];
      return encodeDebugValue(v, isEntity, String(path.at(-1)));
    },
    info: () => ({
      state: engine.state,
      hidden: typeof document !== 'undefined' && document.hidden,
      fps: engine.time.fps,
      frame: engine.time.frame,
      elapsed: engine.time.elapsed,
      timeScale: engine.time.timeScale,
      entities: world.entityCount,
      scene: scenes.active,
      systems: ecs.systemList(),
      plugins: engine.pluginList().map((p) => ({ name: p.name, dependencies: [...(p.dependencies ?? [])] })),
      resources: [...world.resourceEntries()].map(([key, v]) => ({
        name: key.name,
        // 不寫項數：會一直變，清單就要一直重畫
        kind: typeof v === 'object' && v !== null ? kindOf(v) : describe(v),
      })),
    }),
    resource({ name }) {
      for (const [key, value] of world.resourceEntries()) {
        if (key.name !== name) continue;
        // 類別的實例：列出它的欄位（一層，裡面的只看說明）
        const fields = typeof value === 'object' && value !== null && !Array.isArray(value) ? { ...value } : {};
        return encodeDebugValue(Object.keys(fields).length ? fields : value, isEntity, '', MAX_DEPTH - 2);
      }
      throw new Error(`沒有資源「${name}」`);
    },
    control(p) {
      if (p.action === 'timeScale') engine.time.timeScale = p.value;
      else if (p.action === 'pause') engine.pause();
      else if (p.action === 'resume') engine.resume();
      else engine.stepFrame();
      return null;
    },
    system({ name, enabled }) {
      ecs.setEnabled(name, enabled);
      return null;
    },
  };
}

/** 開始和執行期檢查器連線；回傳結束的函式 */
export function startRuntimeDebug(
  engine: Engine,
  ecs: EcsPlugin,
  hierarchy: Hierarchy,
  scenes: SceneManager,
): () => void {
  if (typeof BroadcastChannel === 'undefined' || typeof document === 'undefined') return () => {};
  const channel = new BroadcastChannel(RUNTIME_DEBUG_CHANNEL);
  const id = Math.random().toString(36).slice(2, 10);
  const handlers = createRuntimeDebug(engine, ecs, hierarchy, scenes);
  const send = (m: RuntimeDebugMessage) => channel.postMessage(m);
  const hello = () =>
    send({
      type: 'hello',
      id,
      title: document.title,
      url: location.pathname + location.search,
      embedded: window.parent !== window,
    });
  channel.onmessage = (event: MessageEvent<RuntimeDebugCommand>) => {
    const m = event.data;
    if (m.type === 'list') return hello();
    if (m.type !== 'request' || m.id !== id) return;
    try {
      const handler = handlers[m.method] as (p: unknown) => unknown;
      send({ type: 'reply', id, req: m.req, result: handler(m.params) });
    } catch (error) {
      send({ type: 'reply', id, req: m.req, error: (error as Error).message });
    }
  };
  const bye = () => send({ type: 'bye', id });
  addEventListener('pagehide', bye);
  hello();
  return () => {
    bye();
    removeEventListener('pagehide', bye);
    channel.close();
  };
}
