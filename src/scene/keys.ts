/**
 * scene 模組的資源鍵（不包含其他程式：其他模組只需要鍵時引用這裡，不會連帶包含整個模組）。
 */
import { defineResource } from '../ecs/Resource';
import type { BufferGeometry } from 'three';
import type { Entity } from '../ecs/Entity';
import type { Hierarchy } from './Hierarchy';
import type { SceneCodecs } from './SceneFile';
import type { SceneIds } from './SceneIds';

/** 讓系統取得父子關係：world.requireResource(HierarchyKey) */
export const HierarchyKey = defineResource<Hierarchy>('Hierarchy');

/**
 * 實體的網格幾何（繪製外掛安裝時提供）。
 * 物理用它從網格建立 convexHull、trimesh 碰撞體，不需要知道繪製的細節。temporary 為 true 時用完要 dispose()。
 */
export interface MeshGeometrySource {
  /**
   * 實體的網格幾何（沒有網格時是 null）
   * @param entity 實體
   */
  geometryOf(entity: Entity): { geometry: BufferGeometry; temporary: boolean } | null;
}

/** 讓其他模組取得實體的網格幾何（繪製外掛提供） */
export const MeshGeometryKey = defineResource<MeshGeometrySource>('MeshGeometry');

/**
 * 高度場：cols × rows 個格點的高度，平均分布在以實體原點為中心的 sizeX × sizeZ 範圍
 * （x 從 -sizeX/2 到 sizeX/2，第 0 列在 z = -sizeZ/2）；第 row 列第 col 欄是 data[row * cols + col]。
 * 地形的 Heightmap 就是這個形狀。
 */
export interface HeightfieldShape {
  /** 欄數（x 方向的格點數） */
  readonly cols: number;
  /** 列數（z 方向的格點數） */
  readonly rows: number;
  /** x 方向的大小（公尺） */
  readonly sizeX: number;
  /** z 方向的大小（公尺） */
  readonly sizeZ: number;
  /** 高度（公尺） */
  readonly data: Float32Array;
  /**
   * 洞：每個三角形 1 是洞（每一格兩個：第 row 列第 col 格的是 holes[2 × (row × (cols − 1) + col)] 與下一個，
   * 第一個是 (c, r)、(c, r+1)、(c+1, r+1)，第二個是 (c, r)、(c+1, r+1)、(c+1, r)）；沒有洞時省略
   */
  readonly holes?: Uint8Array | null;
}

/** 實體的高度場（地形外掛安裝時提供）：物理用它建立 heightfield 碰撞體 */
export interface HeightfieldSource {
  /**
   * 實體的高度場；還沒載入或沒有時是 null
   * @param entity 實體
   */
  heightfieldOf(entity: Entity): HeightfieldShape | null;
}

/** 讓其他模組取得實體的高度場（地形外掛提供） */
export const HeightfieldKey = defineResource<HeightfieldSource>('Heightfield');

/** 場景檔的元件存讀規則（場景外掛安裝時建立；其他外掛用 register() 登記自己的元件） */
export const SceneCodecsKey = defineResource<SceneCodecs>('SceneCodecs');

/** 場景檔的 id → 實體（場景外掛安裝時建立）：元件用 id 指向別的實體時查（例如關節的 target） */
export const SceneIdsKey = defineResource<SceneIds>('SceneIds');
