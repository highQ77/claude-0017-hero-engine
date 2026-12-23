import type { AnimationClip, Material, Mesh, Object3D } from 'three';
import type { Entity, World } from '../ecs';
import { defineComponent } from '../ecs/Component';
import { SceneObject } from '../render/components';
import type { MaterialDesc } from '../render/descriptors';
import { RenderKey } from '../render/keys';
import type { AssetManager } from './AssetManager';
import { instantiate } from './dispose';
import { createLogger } from '../core/Logger';

const log = createLogger('assets');

/** 模型狀態：尚未載入、載入中、可以使用、載入失敗 */
export type ModelStatus = 'idle' | 'loading' | 'ready' | 'error';

/**
 * 模型：給網址就會自動載入 glTF，完成後加上 SceneObject 顯示出來。
 * 改 url 會換模型；移除元件或銷毀實體會自動釋放資源。
 * materials 可以把模型裡的材質換掉（依 glTF 的材質名稱；'*' 是全部），改了不用重新載入模型。
 */
export interface ModelData {
  /** 模型網址（glTF／GLB） */
  url: string;
  /** 投射陰影 */
  castShadow: boolean;
  /** 接收陰影 */
  receiveShadow: boolean;
  /**
   * 換掉模型裡的材質：{ glTF 裡的材質名稱: 材質描述 }，'*' 代表其他全部；通常是材質檔
   * { material: 'materials/x.material.json' }。同樣的描述共用同一個材質（和 MeshRenderer 一樣）；改了重新套用，
   * 拿掉的名稱恢復模型原本的材質。例如 { Body: { material: 'materials/red-paint.material.json' }, Glass: '#88ccff' }
   */
  materials: Record<string, MaterialDesc>;
  /** 以下由系統填寫，請勿手動修改 */
  status: ModelStatus;
  /** 載入失敗時的錯誤（成功時是 null） */
  error: Error | null;
  /** 模型附帶的動畫片段（給動畫模組使用） */
  animations: AnimationClip[];
}

/** 模型元件：載入 glTF 模型並放在實體的位置 */
export const Model = defineComponent<ModelData>('Model', () => ({
  url: '',
  castShadow: false,
  receiveShadow: false,
  materials: {},
  status: 'idle',
  error: null,
  animations: [],
}));

interface Tracked {
  url: string;
  token: number;
  object: Object3D | null;
  castShadow: boolean;
  receiveShadow: boolean;
  /** 套用的 materials（stableKey；'' 是沒有） */
  materialsKey: string;
  /** 換過材質的網格與原本的材質 */
  originals: Map<Mesh, Material | Material[]>;
  /** 向 RenderResources 借的材質（換掉或移除時歸還） */
  acquired: string[];
  /** 借材質時 RenderResources 的 materialVersion（材質檔換了種類時要重新借） */
  materialVersion: number;
}

/** 鍵的順序不影響結果的 JSON（材質描述有沒有改） */
function stableKey(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? '';
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  const keys = Object.keys(value as object).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableKey((value as Record<string, unknown>)[k])}`).join(',')}}`;
}
const materialsKeyOf = (m: Record<string, unknown> | undefined) => {
  if (!m) return '';
  for (const _ in m) return stableKey(m);
  return '';
};
/** glTF 材質的名稱（沒有名稱時是空字串） */
const nameOf = (m: Material) => m.name ?? '';

/**
 * 模型載入控制：載入結果先排入佇列，下一次 update 開頭才寫回 ECS，
 * 避免非同步回呼在系統走訪途中修改資料。
 */
export class ModelController {
  private readonly tracked = new Map<Entity, Tracked>();
  private readonly results: (() => void)[] = [];
  private readonly offs: (() => void)[] = [];
  private nextToken = 1;

  /**
   * @param world ECS 世界
   * @param assets 資源管理器
   */
  constructor(
    private readonly world: World,
    private readonly assets: AssetManager,
  ) {
    this.offs.push(
      world.onAdd(Model, (e) => this.start(e)),
      world.onRemove(Model, (e) => this.stop(e, true)),
    );
    for (const e of world.query([Model]).entities) this.start(e);
  }

  /** 每幀呼叫：套用已完成的載入、偵測網址或陰影設定的變更 */
  update(): void {
    for (const apply of this.results.splice(0)) apply();
    for (const [e, t] of [...this.tracked]) {
      const model = this.world.get(e, Model);
      if (!model) continue;
      if (model.url !== t.url) {
        this.stop(e, false);
        this.start(e);
      } else if (t.object) {
        if (model.castShadow !== t.castShadow || model.receiveShadow !== t.receiveShadow) this.applyShadows(t, model);
        const key = materialsKeyOf(model.materials);
        // 材質檔換了種類（標準 → 卡通…）時，共用的材質物件換了：重新套用
        const version = t.acquired.length ? this.world.getResource(RenderKey)?.resources.materialVersion : undefined;
        if (key !== t.materialsKey || (version !== undefined && version !== t.materialVersion))
          this.applyMaterials(t, model, key);
      }
    }
  }

  /** 移除所有模型 */
  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const e of [...this.tracked.keys()]) this.stop(e, false);
    this.results.length = 0;
  }

  private start(e: Entity): void {
    const model = this.world.get(e, Model)!;
    const t: Tracked = {
      url: model.url,
      token: this.nextToken++,
      object: null,
      castShadow: false,
      receiveShadow: false,
      materialsKey: '',
      originals: new Map(),
      acquired: [],
      materialVersion: 0,
    };
    this.tracked.set(e, t);
    model.error = null;
    model.animations = [];
    if (!model.url) {
      model.status = 'idle';
      return;
    }
    model.status = 'loading';
    this.assets.load(model.url, 'gltf').then(
      (gltf) => this.results.push(() => this.finish(e, t, gltf.scene, gltf.animations)),
      (error: Error) => this.results.push(() => this.fail(e, t, error)),
    );
  }

  private finish(e: Entity, t: Tracked, source: Object3D, animations: AnimationClip[]): void {
    if (this.tracked.get(e) !== t) return; // 已換網址或已移除
    const model = this.world.get(e, Model)!;
    const object = instantiate(source);
    t.object = object;
    this.applyShadows(t, model);
    this.applyMaterials(t, model, materialsKeyOf(model.materials));
    model.status = 'ready';
    model.animations = animations;
    this.world.add(e, SceneObject).object = object;
  }

  private fail(e: Entity, t: Tracked, error: Error): void {
    if (this.tracked.get(e) !== t) return;
    const model = this.world.get(e, Model)!;
    model.status = 'error';
    model.error = error;
    log.error(error);
  }

  private stop(e: Entity, removed: boolean): void {
    const t = this.tracked.get(e);
    if (!t) return;
    this.tracked.delete(e);
    this.releaseMaterials(t);
    if (t.url) this.assets.release(t.url, 'gltf');
    // 拿掉自己放上去的物件（實體銷毀時 SceneObject 會自動移除）
    const so = this.world.isAlive(e) ? this.world.get(e, SceneObject) : undefined;
    if (so && t.object && so.object === t.object) {
      if (removed) this.world.remove(e, SceneObject);
      else so.object = null;
    }
  }

  /** 依 materials 換掉模型的材質（先恢復原本的、歸還上次借的） */
  private applyMaterials(t: Tracked, model: ModelData, key: string): void {
    t.materialsKey = key;
    for (const [mesh, original] of t.originals) {
      mesh.material = original;
      delete mesh.userData.originalMaterial;
    }
    t.originals.clear();
    this.releaseMaterials(t);
    const table = model.materials;
    if (!key || !t.object) return;
    const resources = this.world.getResource(RenderKey)?.resources;
    if (!resources) return; // 沒有繪製模組（伺服器、測試）：不用換
    t.materialVersion = resources.materialVersion;
    const shared = new Map<string, Material>();
    const replace = (m: Material): Material => {
      const name = nameOf(m);
      const desc = Object.hasOwn(table, name) ? table[name] : table['*'];
      if (desc === undefined || desc === null) return m;
      const k = stableKey(desc);
      let value = shared.get(k);
      if (!value) {
        try {
          const got = resources.acquireMaterial(desc);
          t.acquired.push(got.key);
          value = got.value;
        } catch (error) {
          log.warn(`模型 ${t.url} 的材質「${name}」：${(error as Error).message}`);
          return m;
        }
        shared.set(k, value);
      }
      return value;
    };
    t.object.traverse((o) => {
      const mesh = o as Mesh;
      if (!mesh.isMesh) return;
      const original = mesh.material;
      const next = Array.isArray(original) ? original.map(replace) : replace(original);
      const changed = Array.isArray(next) ? next.some((m, i) => m !== (original as Material[])[i]) : next !== original;
      if (!changed) return;
      t.originals.set(mesh, original);
      // 編輯器點到網格時查原本的材質名稱（Model.materials 的鍵）
      mesh.userData.originalMaterial = original;
      mesh.material = next;
    });
  }

  private releaseMaterials(t: Tracked): void {
    if (!t.acquired.length) return;
    const resources = this.world.getResource(RenderKey)?.resources;
    for (const k of t.acquired) resources?.release(k);
    t.acquired.length = 0;
  }

  /**
   * 模型裡的材質名稱（載入完成後才有；給編輯器列出可以換的材質）
   * @param e 實體
   */
  materialNames(e: Entity): string[] {
    const t = this.tracked.get(e);
    if (!t?.object) return [];
    const names = new Set<string>();
    const visit = (m: Material) => names.add(nameOf(m));
    for (const original of t.originals.values()) (Array.isArray(original) ? original : [original]).forEach(visit);
    t.object.traverse((o) => {
      const mesh = o as Mesh;
      if (!mesh.isMesh || t.originals.has(mesh)) return;
      (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).forEach(visit);
    });
    return [...names];
  }

  private applyShadows(t: Tracked, model: ModelData): void {
    t.castShadow = model.castShadow;
    t.receiveShadow = model.receiveShadow;
    t.object?.traverse((o) => {
      o.castShadow = model.castShadow;
      o.receiveShadow = model.receiveShadow;
    });
  }
}
