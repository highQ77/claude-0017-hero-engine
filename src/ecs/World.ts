import { ComponentStore, type ComponentType } from './Component';
import { EntityPool, type Entity } from './Entity';
import { EventBus } from './Events';
import { Query, type QueryOptions } from './Query';

import type { ResourceKey } from './Resource';
export { defineResource, type ResourceKey } from './Resource';

/** spawn 時的元件描述：只給類型，或給類型加初始值 */
export type ComponentInit = ComponentType<unknown> | readonly [ComponentType<unknown>, object];

type EntityHook = (e: Entity) => void;
type ComponentHook<T> = (e: Entity, value: T) => void;

/**
 * 世界：存放所有實體、元件、資源，並提供查詢。
 */
export class World {
  /** 事件：events.on(事件, 函式)、events.emit(事件, 內容)（實體銷毀時，綁定它的收聽自動取消） */
  readonly events = new EventBus();
  private readonly pool = new EntityPool();
  /** 以元件 id 為索引 */
  private readonly stores: ComponentStore<unknown>[] = [];
  /** 以元件 id 為索引（和 stores 一一對應） */
  private readonly types: ComponentType<unknown>[] = [];
  private readonly queries = new Map<string, Query<readonly ComponentType<unknown>[]>>();
  private readonly queriesByComponent = new Map<number, Query<readonly ComponentType<unknown>[]>[]>();
  private readonly addHooks = new Map<number, Set<ComponentHook<unknown>>>();
  private readonly removeHooks = new Map<number, Set<ComponentHook<unknown>>>();
  private readonly createHooks = new Set<EntityHook>();
  private readonly destroyHooks = new Set<EntityHook>();
  private readonly resources = new Map<ResourceKey<unknown>, unknown>();
  private readonly deferred: (() => void)[] = [];
  private readonly destroying = new Set<Entity>();

  // ───────── 實體 ─────────

  /** 建立沒有元件的實體 */
  create(): Entity {
    const e = this.pool.create();
    for (const hook of [...this.createHooks]) hook(e);
    return e;
  }

  /**
   * 建立實體並一次加上多個元件。
   * @param components 元件（例如 Player）、元件加初始值（Transform.with({ … })）、或 [元件, 初始值]
   * @example
   * world.spawn(Player, [Transform, { position: new Vector3(0, 1, 0) }], Health.with({ hp: 100 }));
   */
  spawn(...components: ComponentInit[]): Entity {
    const e = this.create();
    for (const c of components) {
      if (Array.isArray(c)) this.add(e, c[0], c[1]);
      else this.add(e, c as ComponentType<unknown>);
    }
    return e;
  }

  /**
   * 銷毀實體，移除它所有元件。回傳是否真的有銷毀
   * @param e 實體
   */
  destroy(e: Entity): boolean {
    if (!this.pool.isAlive(e) || this.destroying.has(e)) return false;
    this.destroying.add(e);
    try {
      for (const hook of [...this.destroyHooks]) hook(e);
      this.events.offOwner(e);
      this.stores.forEach((store, id) => {
        const value = store.delete(e);
        if (value !== undefined) this.afterRemove(id, e, value);
      });
      this.pool.release(e);
    } finally {
      this.destroying.delete(e);
    }
    return true;
  }

  /**
   * 實體是否還存在（沒有被銷毀）
   * @param e 實體
   */
  isAlive(e: Entity): boolean {
    return this.pool.isAlive(e);
  }

  /** 目前的實體數量 */
  get entityCount(): number {
    return this.pool.alive.size;
  }

  /** 目前所有的實體（除錯工具用；遊戲請用 query） */
  entities(): IterableIterator<Entity> {
    return this.pool.alive.values();
  }

  /** 銷毀所有實體（資源保留） */
  clear(): void {
    for (const e of [...this.pool.alive]) this.destroy(e);
  }

  // ───────── 元件 ─────────

  /**
   * 加上元件並回傳資料。若已有此元件，會把 init 合併進現有資料（不觸發 onAdd）。
   * @param e 實體
   * @param type 元件
   * @param init 初始值（其他欄位用預設值）
   */
  add<T>(e: Entity, type: ComponentType<T>, init?: Partial<T>): T {
    if (!this.pool.isAlive(e)) throw new Error(`無法對已銷毀的實體加上「${type.name}」`);
    const store = this.storeOf(type);
    const existing = store.get(e);
    if (existing !== undefined) {
      if (init) Object.assign(existing as object, init);
      return existing;
    }
    const value = type.create();
    if (init) Object.assign(value as object, init);
    store.set(e, value);
    this.invalidate(type.id);
    const hooks = this.addHooks.get(type.id);
    if (hooks) for (const hook of [...hooks]) hook(e, value);
    return value;
  }

  /**
   * 移除元件，回傳是否真的有移除
   * @param e 實體
   * @param type 元件
   */
  remove<T>(e: Entity, type: ComponentType<T>): boolean {
    const store = this.stores[type.id];
    const value = store?.delete(e);
    if (value === undefined) return false;
    this.afterRemove(type.id, e, value);
    return true;
  }

  /**
   * 取得元件資料（沒有時是 undefined）
   * @param e 實體
   * @param type 元件
   */
  get<T>(e: Entity, type: ComponentType<T>): T | undefined {
    return (this.stores[type.id] as ComponentStore<T> | undefined)?.get(e);
  }

  /**
   * 取得一定存在的元件；沒有時拋出清楚的錯誤（不用寫 world.get(e, T)!）
   * @param e 實體
   * @param type 元件
   */
  require<T>(e: Entity, type: ComponentType<T>): T {
    const value = this.get(e, type);
    if (value === undefined)
      throw new Error(
        this.isAlive(e) ? `實體 ${e} 沒有元件「${type.name}」` : `實體 ${e} 已經銷毀（要取得「${type.name}」）`,
      );
    return value;
  }

  /**
   * 是否有這個元件
   * @param e 實體
   * @param type 元件
   */
  has(e: Entity, type: ComponentType<unknown>): boolean {
    return this.stores[type.id]?.has(e) ?? false;
  }

  /**
   * 實體的所有元件（除錯工具用；遊戲請用 get）
   * @param e 實體
   */
  componentsOf(e: Entity): { type: ComponentType<unknown>; value: unknown }[] {
    const out: { type: ComponentType<unknown>; value: unknown }[] = [];
    this.stores.forEach((store, id) => {
      const value = store.get(e);
      if (value !== undefined) out.push({ type: this.types[id], value });
    });
    return out;
  }

  /**
   * 逐一處理用到的每種元件，以及有它的實體（除錯工具用）
   * @param fn 每種元件呼叫一次：元件、有它的實體
   */
  eachComponentType(fn: (type: ComponentType<unknown>, entities: readonly Entity[]) => void): void {
    this.stores.forEach((store, id) => {
      if (store.size) fn(this.types[id], store.entities);
    });
  }

  // ───────── 查詢 ─────────

  /**
   * 取得查詢（同樣條件會共用同一個快取）。
   * @param all 要有的元件
   * @param options 不能有的元件（none）
   * @example
   * const movers = world.query([Transform, Velocity], { none: [Frozen] });
   */
  query<const Cs extends readonly ComponentType<unknown>[]>(all: Cs, options: QueryOptions = {}): Query<Cs> {
    if (all.length === 0) throw new Error('查詢至少需要一種元件');
    const none = options.none ?? [];
    const key =
      all
        .map((c) => c.id)
        .sort((a, b) => a - b)
        .join(',') +
      '|' +
      none
        .map((c) => c.id)
        .sort((a, b) => a - b)
        .join(',');
    let q = this.queries.get(key) as Query<Cs> | undefined;
    if (!q) {
      q = new Query(
        all,
        none,
        all.map((c) => this.storeOf(c)),
        none.map((c) => this.storeOf(c)),
      );
      this.queries.set(key, q);
      for (const c of [...all, ...none]) {
        let list = this.queriesByComponent.get(c.id);
        if (!list) this.queriesByComponent.set(c.id, (list = []));
        list.push(q);
      }
    }
    return q;
  }

  // ───────── 事件掛鉤 ─────────

  /**
   * 元件加上後觸發（可用來建立對應的 three.js 物件）
   * @param type 元件
   * @param hook 元件加上後呼叫：實體、資料
   */
  onAdd<T>(type: ComponentType<T>, hook: ComponentHook<T>): () => void {
    return subscribe(this.addHooks, type.id, hook);
  }

  /**
   * 元件移除後觸發，帶著被移除的資料（可用來釋放資源）
   * @param type 元件
   * @param hook 元件移除後呼叫：實體、被移除的資料
   */
  onRemove<T>(type: ComponentType<T>, hook: ComponentHook<T>): () => void {
    return subscribe(this.removeHooks, type.id, hook);
  }

  /**
   * 有實體建立時通知，回傳取消監聽的函式
   * @param hook 實體建立時呼叫
   */
  onCreate(hook: EntityHook): () => void {
    this.createHooks.add(hook);
    return () => this.createHooks.delete(hook);
  }

  /**
   * 實體銷毀前觸發（此時元件都還在）
   * @param hook 實體銷毀前呼叫
   */
  onDestroy(hook: EntityHook): () => void {
    this.destroyHooks.add(hook);
    return () => this.destroyHooks.delete(hook);
  }

  // ───────── 資源 ─────────

  /**
   * 設定資源
   * @param key 資源的鍵（define.resource 定義的）
   * @param value 資源
   */
  setResource<T>(key: ResourceKey<T>, value: T): void {
    this.resources.set(key, value);
  }

  /**
   * 取得資源（沒有時是 undefined）
   * @param key 資源的鍵
   */
  getResource<T>(key: ResourceKey<T>): T | undefined {
    return this.resources.get(key) as T | undefined;
  }

  /**
   * 取得資源（沒有時拋出錯誤，說明要安裝哪個外掛）
   * @param key 資源的鍵
   */
  requireResource<T>(key: ResourceKey<T>): T {
    if (!this.resources.has(key)) throw new Error(`找不到資源「${key.name}」`);
    return this.resources.get(key) as T;
  }

  /**
   * 移除資源，回傳是否真的有移除
   * @param key 資源的鍵
   */
  removeResource(key: ResourceKey<unknown>): boolean {
    return this.resources.delete(key);
  }

  /** 目前所有的資源：[鍵, 值]（除錯工具用） */
  resourceEntries(): IterableIterator<[ResourceKey<unknown>, unknown]> {
    return this.resources.entries();
  }

  // ───────── 延後執行 ─────────

  /**
   * 排入延後執行，等目前階段的系統都跑完後才執行（適合在走訪中銷毀實體）
   * @param fn 要延後執行的函式
   */
  defer(fn: () => void): void {
    this.deferred.push(fn);
  }

  /** 執行所有延後的指令；指令中再排入的也會一併執行 */
  flush(): void {
    for (let i = 0; i < this.deferred.length; i++) this.deferred[i]();
    this.deferred.length = 0;
  }

  // ───────── 內部 ─────────

  private storeOf<T>(type: ComponentType<T>): ComponentStore<T> {
    let store = this.stores[type.id] as ComponentStore<T> | undefined;
    if (!store) this.stores[type.id] = store = new ComponentStore<T>() as ComponentStore<unknown> as ComponentStore<T>;
    this.types[type.id] ??= type;
    return store;
  }

  private invalidate(componentId: number): void {
    const list = this.queriesByComponent.get(componentId);
    if (list) for (const q of list) q._invalidate();
  }

  private afterRemove(componentId: number, e: Entity, value: unknown): void {
    this.invalidate(componentId);
    const hooks = this.removeHooks.get(componentId);
    if (hooks) for (const hook of [...hooks]) hook(e, value);
  }
}

function subscribe<H>(map: Map<number, Set<H>>, id: number, hook: H): () => void {
  let set = map.get(id);
  if (!set) map.set(id, (set = new Set()));
  set.add(hook);
  return () => set!.delete(hook);
}
