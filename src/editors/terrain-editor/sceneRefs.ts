/**
 * 地形編輯器顯示 3D 場景編輯器的物件（唯讀的參考）：
 * 找出用到這塊地形的場景（<Terrain src="..."/>），把場景裡有模型（Model 元件）的實體換到地形的區域座標。
 * 反過來，3D 場景編輯器裝了 TerrainPlugin，地形上的物件（props）在那邊本來就看得到。
 */
import * as THREE from 'three';
import { type SceneFileData, type SceneFileEntity, parseSceneFile } from '../../scene/SceneFile';
import { normalizeTerrainUrl } from '../../terrain/terrainFile';

/** 場景裡的一個模型（地形的區域座標） */
export interface SceneModelRef {
  /** 實體的 id */
  id: string;
  /** 實體的名稱（沒有時 id） */
  name: string;
  /** 模型的網址（相對 public） */
  url: string;
  /** 地形的區域座標裡的矩陣 */
  matrix: THREE.Matrix4;
}

/** 場景檔裡的 Transform（位置、旋轉（度，XYZ）、縮放）→ 矩陣 */
function transformMatrix(t: unknown): THREE.Matrix4 {
  const o = (t ?? {}) as { position?: number[]; rotation?: number[]; scale?: number[] | number };
  const p = o.position ?? [0, 0, 0];
  const r = o.rotation ?? [0, 0, 0];
  const s = typeof o.scale === 'number' ? [o.scale, o.scale, o.scale] : (o.scale ?? [1, 1, 1]);
  const d = Math.PI / 180;
  return new THREE.Matrix4().compose(
    new THREE.Vector3(p[0] ?? 0, p[1] ?? 0, p[2] ?? 0),
    new THREE.Quaternion().setFromEuler(new THREE.Euler((r[0] ?? 0) * d, (r[1] ?? 0) * d, (r[2] ?? 0) * d, 'XYZ')),
    new THREE.Vector3(s[0] ?? 1, s[1] ?? 1, s[2] ?? 1),
  );
}

/** 實體在場景裡的矩陣（父節點的一路乘上去） */
function worldMatrix(e: SceneFileEntity, byId: Map<string, SceneFileEntity>): THREE.Matrix4 {
  const m = transformMatrix(e.components?.Transform);
  const seen = new Set([e.id]);
  let parent = e.parent ? byId.get(e.parent) : undefined;
  while (parent && !seen.has(parent.id)) {
    seen.add(parent.id);
    m.premultiply(transformMatrix(parent.components?.Transform));
    parent = parent.parent ? byId.get(parent.parent) : undefined;
  }
  return m;
}

/** 用到這塊地形的實體（Terrain 元件的 src 是這個網址）；沒有時 null */
export function terrainEntityIn(data: SceneFileData, terrainUrl: string): SceneFileEntity | null {
  const want = normalizeTerrainUrl(terrainUrl);
  return (
    data.entities.find((e) => {
      const src = (e.components?.Terrain as { src?: string } | undefined)?.src;
      return typeof src === 'string' && normalizeTerrainUrl(src) === want;
    }) ?? null
  );
}

/**
 * 場景裡有模型的實體（地形的區域座標；地形本身、預製物件的實例不算）
 * @param data 場景
 * @param terrain 地形的實體（terrainEntityIn）
 */
export function sceneModels(data: SceneFileData, terrain: SceneFileEntity): SceneModelRef[] {
  const byId = new Map(data.entities.map((e) => [e.id, e]));
  const toLocal = worldMatrix(terrain, byId).invert();
  const out: SceneModelRef[] = [];
  for (const e of data.entities) {
    if (e === terrain) continue;
    const url = (e.components?.Model as { url?: string } | undefined)?.url;
    if (typeof url !== 'string' || !url) continue;
    out.push({
      id: e.id,
      name: e.name ?? e.id,
      url: url.replace(/^\/+/, ''),
      matrix: worldMatrix(e, byId).premultiply(toLocal),
    });
  }
  return out;
}

/**
 * 專案裡用到這塊地形的場景（public/scenes 裡的每一個檔案都讀一次）
 * @param terrainUrl 地形檔案的網址（terrain/island.terrain.json）
 */
export async function scenesUsing(terrainUrl: string): Promise<{ name: string; models: SceneModelRef[] }[]> {
  const res = await fetch('/__scenes/files', { cache: 'no-store' });
  if (!res.ok) return [];
  const list = (await res.json()) as { name: string }[];
  const out: { name: string; models: SceneModelRef[] }[] = [];
  for (const f of list) {
    try {
      const r = await fetch(`/__scenes/files/${encodeURIComponent(f.name)}`, { cache: 'no-store' });
      if (!r.ok) continue;
      const data = parseSceneFile(await r.text());
      const terrain = terrainEntityIn(data, terrainUrl);
      if (terrain) out.push({ name: f.name, models: sceneModels(data, terrain) });
    } catch {
      // 讀不到、格式不對的場景：略過
    }
  }
  return out;
}

// 寫進場景檔的設定（XML）：共用的程式在 editors/shared/sceneXml.ts
export { setXmlSceneSetting } from '../shared/sceneXml';
