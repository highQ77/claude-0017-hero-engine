import type { Entity, World } from '../ecs';

interface Group {
  entities: ReadonlyMap<string, Entity>;
  aliases?: ReadonlyMap<string, string>;
  /** 從哪個檔案載入的（相對於 public；不是從檔案來的時 undefined） */
  file?: string;
}

/**
 * 場景檔裡的 id 對應到哪個實體。建立場景（spawnSceneFile）時登記；
 * 元件用 id 指向別的實體時用 resolve 查，例如關節的 target。
 */
export class SceneIds {
  private groups: Group[] = [];
  /** 實體 → 自己的 id 與所屬的那一批 */
  private readonly owners = new Map<Entity, { id: string; group: Group }>();

  /**
   * @param world ECS 世界
   */
  constructor(private readonly world: World) {}

  /**
   * 登記一批實體（一個場景檔）；回傳取消登記的函式。實體銷毀後會自動忘記
   * @param entities id → 實體（保留參考：之後內容變了也查得到）
   * @param aliases 其他名稱 → id（預製物件的根實體改用實例的 id，原本的 id 記在這裡）
   * @param file 從哪個檔案載入的（相對於 public）
   */
  register(entities: ReadonlyMap<string, Entity>, aliases?: ReadonlyMap<string, string>, file?: string): () => void {
    this.prune();
    const group: Group = { entities, aliases, file };
    this.groups.push(group);
    for (const [id, e] of entities) this.owners.set(e, { id, group });
    return () => {
      this.groups = this.groups.filter((g) => g !== group);
      for (const [e, o] of [...this.owners]) if (o.group === group) this.owners.delete(e);
    };
  }

  /**
   * id 對應的實體；找不到時 undefined。
   * 給 from 時先在同一個場景檔裡找，預製物件裡面的實體先找同一個實例裡的
   * （bridge/plank-3 寫 plank-2 → bridge/plank-2），再往外找
   * @param id 場景檔裡的實體 id
   * @param from 從哪個實體查
   */
  resolve(id: string, from?: Entity): Entity | undefined {
    const own = from !== undefined ? this.owners.get(from) : undefined;
    if (own) {
      const path = own.id.split('/');
      // 從最裡面的實例往外：自己就是實例的根時，自己的 id 也是一層
      for (let n = path.length; n >= 0; n--) {
        const found = this.find(own.group, [...path.slice(0, n), id].join('/'));
        if (found !== undefined && found !== from) return found;
      }
    }
    // 其他場景檔：後來登記的優先
    for (let i = this.groups.length - 1; i >= 0; i--) {
      const found = this.find(this.groups[i], id);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /**
   * 實體在哪個場景檔、id 是什麼（除錯工具用）；不是從場景檔載入的時 null
   * @param e 實體
   */
  sourceOf(e: Entity): { file: string; id: string } | null {
    const own = this.world.isAlive(e) ? this.owners.get(e) : undefined;
    return own?.group.file !== undefined ? { file: own.group.file, id: own.id } : null;
  }

  /**
   * 某個場景檔裡某個 id 的實體（除錯工具用）；同一個檔案載入好幾次時是最後那次的
   * @param file 場景檔（相對於 public）
   * @param id 場景檔裡的實體 id
   */
  fromSource(file: string, id: string): Entity | undefined {
    for (let i = this.groups.length - 1; i >= 0; i--) {
      const g = this.groups[i];
      const e = g.file === file ? this.find(g, id) : undefined;
      if (e !== undefined) return e;
    }
    return undefined;
  }

  private find(group: Group, id: string): Entity | undefined {
    const e = group.entities.get(group.aliases?.get(id) ?? id);
    return e !== undefined && this.world.isAlive(e) ? e : undefined;
  }

  /** 忘記已經銷毀的 */
  private prune(): void {
    for (const e of [...this.owners.keys()]) if (!this.world.isAlive(e)) this.owners.delete(e);
    this.groups = this.groups.filter((g) => {
      for (const e of g.entities.values()) if (this.world.isAlive(e)) return true;
      return false;
    });
  }
}
