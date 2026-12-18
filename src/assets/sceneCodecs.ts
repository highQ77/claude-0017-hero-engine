/** 資源元件的場景檔存讀規則：Model（AssetPlugin 安裝時登記） */
import { isMaterialDesc } from '../render/descriptors';
import { plainCodec, type ComponentCodec } from '../scene/SceneFile';
import { isPlainJson } from '../scene/json';
import { Model, type ModelData } from './Model';

const modelFields = plainCodec(Model, { skip: ['status', 'error', 'animations', 'materials'] });

/**
 * Model：{ url: 'models/tree.glb', castShadow, receiveShadow, materials }（網址相對於頁面，也就是專案的 public/）。
 * materials：{ glTF 的材質名稱: 材質描述 }，'*' 是全部；XML 寫成
 * <Model url="…"><materials><Body material="materials/red.material.json"/></materials></Model>
 */
export const modelCodec: ComponentCodec<ModelData> = {
  type: Model,
  read(data, ctx) {
    if (data === null || data === undefined) return {};
    if (typeof data !== 'object' || Array.isArray(data)) throw new Error('要是物件 { url, castShadow, … }');
    const { materials, ...rest } = data as Record<string, unknown>;
    const out: Partial<ModelData> = modelFields.read(rest, ctx);
    if (materials !== undefined && materials !== null) {
      if (typeof materials !== 'object' || Array.isArray(materials))
        throw new Error(
          'materials 要是 { 材質名稱: 材質描述 }，例如 { "Body": { "material": "materials/red.material.json" } }',
        );
      for (const [name, desc] of Object.entries(materials))
        if (!isMaterialDesc(desc) || !isPlainJson(desc))
          throw new Error(
            `materials.${name} 要是材質描述，例如 "#ff8800" 或 { "material": "…" }，收到 ${JSON.stringify(desc)}`,
          );
      out.materials = { ...(materials as ModelData['materials']) };
    }
    return out;
  },
  write(value) {
    const out = modelFields.write(value) as Record<string, unknown> | undefined;
    if (!out) return out;
    const materials = value.materials ?? {};
    if (!Object.keys(materials).length) return out;
    if (!Object.values(materials).every((d) => isPlainJson(d))) return undefined;
    return { ...out, materials: { ...materials } };
  },
};

/** 資源模組提供的所有存讀規則 */
export const assetCodecs: readonly ComponentCodec<never>[] = [modelCodec] as unknown as ComponentCodec<never>[];
