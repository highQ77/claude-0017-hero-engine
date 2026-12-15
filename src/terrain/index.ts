/**
 * 地形模組：Terrain 元件（地形編輯器存的 public/terrain/*.terrain.json）、高度圖、筆刷、自動上色、PNG 讀寫。
 * 安裝 TerrainPlugin 後，實體加上 Terrain.with({ src }) 就會建立地形。
 * 網格、材質、PNG 以外的細節（mesh.ts、terrainFile.ts 的常數）給地形編輯器直接引用，不放在這裡。
 */
import { autoPaint } from './terrainData';
import { terrainGroundAt, terrainHeightAt, terrainNormalAt } from './Terrain';

export { StickToTerrain, stickToTerrainCodec, Terrain, TerrainController, terrainCodec } from './Terrain';
export type { StickToTerrainData, TerrainComponentData, TerrainStatus, TerrainView } from './Terrain';
export { TerrainPlugin, TerrainKey, TERRAIN_PRIORITY } from './TerrainPlugin';
export { Heightmap } from './heightmap';
export type { GridRect } from './heightmap';
export {
  ChannelMap,
  applyHeightBrush,
  applyRamp,
  brushWeightAt,
  brushClipAt,
  paintChannel,
  paintLayer,
  fillNoise,
  hydraulicErosion,
  planeHeight,
  terrace,
  thermalErosion,
} from './brushes';
export type {
  BrushPlane,
  BrushStamp,
  TerrainBrush,
  HeightTool,
  HeightToolOptions,
  FillNoiseOptions,
  HydraulicErosionOptions,
  RampPoint,
  ThermalErosionOptions,
} from './brushes';
export { BRUSH_SHAPES, BRUSH_SHAPE_KINDS, brushMask, brushShape, stampFromImage } from './brushShapes';
export type { BrushMaskOptions, BrushShapeKind } from './brushShapes';
export { applyPath, createRiverMesh, samplePath } from './paths';
export { createRoadObject } from './roads';
export {
  bakeGeometry,
  distributeProps,
  flattenFootprint,
  footprintHeight,
  groundNormal,
  propFootprint,
  propMatrix,
  propsAlongPath,
} from './props';
export {
  encodeLakeMask,
  floodLake,
  lakeCellSize,
  lakeContains,
  lakeMaskCell,
  lakeQuads,
  refloodLake,
  resampleLakeMask,
} from './lakes';
export { DECALS, DECAL_KINDS, createDecalMesh, decalGeometry, decalSize, decalTexture, drawDecal } from './decals';
export type { DecalKind } from './decals';
export { createHoleRim, holeRimPoints } from './holeRim';
export type { HoleRimPoint } from './holeRim';
export type { PropFootprint } from './props';
export type { PathSample } from './paths';
export { parseTerrainFile, stringifyTerrainFile, waterLevelAt } from './terrainFile';
export type {
  TerrainFile,
  TerrainLayerDef,
  TerrainAutoPaintRule,
  TerrainFoliageDef,
  TerrainFoliageShape,
  TerrainPathDef,
  TerrainEdges,
  TerrainWaterDef,
  TerrainLakeDef,
  TerrainLakeMask,
  TerrainPropDef,
  TerrainDecalDef,
  TerrainHoleRimDef,
} from './terrainFile';
export { scatterFoliage } from './foliage';
export { generateFoliageShape } from './foliageShapes';
export type { FoliageRect } from './foliage';
export { loadTerrain, createTerrainData, heightmapToPng, channelMapToPng, decodeR16 } from './terrainData';
export type { LoadTerrainOptions } from './terrainData';
export type { TerrainData } from './terrainData';
export { encodePng, decodePng } from './png';
export type { PngImage } from './png';
export { holeCells, isHole } from './terrainData';
export { decodeHgt, decodeTerrarium, elevationToHeightmap, looksLikeTerrarium } from './elevation';
export type { ElevationGrid } from './elevation';
export {
  TerrainStreamer,
  parseTerrainTiles,
  planTiles,
  splitTerrainData,
  mergeTerrainTiles,
  streamTerrain,
  stringifyTerrainTiles,
} from './tiles';
export type { TerrainStreamerData, TerrainTileDef, TerrainTilePiece, TerrainTiles } from './tiles';
export { createFoliageImpostor, foliageLod } from './foliageImpostor';
export type { FoliageImpostor } from './foliageImpostor';

// ───────── 小工具函式（依用途分類）─────────

/** 地形：查高度、法線、自動上色（terrain 模組；總入口 hero.terrain 也有） */
export const terrain = {
  /** 世界座標 (x, z) 的地面高度：terrain.heightAt(world, 地形實體, x, z)（不在地形上時 NaN） */
  heightAt: terrainHeightAt,
  /** 世界座標 (x, z) 底下所有地形裡最高的地面：terrain.groundAt(world, x, z)（沒有地形時 NaN；不用知道是哪個地形實體） */
  groundAt: terrainGroundAt,
  /** 世界座標 (x, z) 的地面法線，寫進 out：terrain.normalAt(world, 地形實體, x, z, out) */
  normalAt: terrainNormalAt,
  /** 依高度、坡度的規則重新畫貼圖混合 */
  autoPaint,
} as const;
