/**
 * 程序生成：用種子與參數產生賽道、地城、城市街道，預覽後烘焙成場景檔（預製物件＋網格檔），或在遊戲裡直接生成。
 *
 *   // 遊戲載入烘焙好的（程序生成工具 /procgen-editor.html 烘焙）
 *   const level = await load.sceneFile('prefabs/procgen/crypt.xml');
 *
 *   // 執行時生成（每次不一樣）
 *   const level = await loadProcgen('procgen/crypt.procgen.json', { seed: Date.now() });
 *   spawnSceneFile(world, level.scene);
 *
 *   // 賽道配合地形（生成設定的 terrain 參數）：先載入地形，用 ground 傳進去；烘焙時地形另外寫一份讓路後的
 *   const level = createProcgenLevel(file, { ground: groundFromHeights(terrain.heights, 'terrain/hills.terrain.json') });
 *
 * 內建的生成器：track（賽道）、dungeon（地城）、city（城市街道）；registerGenerator 可以加自己的。
 */
import { cityGenerator } from './city';
import { dungeonGenerator } from './dungeon';
import { registerGenerator } from './generator';
import { trackGenerator } from './track';

registerGenerator(trackGenerator);
registerGenerator(dungeonGenerator);
registerGenerator(cityGenerator);

export { registerGenerator, generatorOf, generators, generateLayout, forkRandom, contextOf } from './generator';
export type {
  GeneratorDef,
  GenerateInput,
  GeneratedLayout,
  ProcgenBuild,
  ProcgenIssue,
  Draw2DOptions,
  ProcgenContext,
} from './generator';
export {
  applyGroundEdit,
  clearGroundEdit,
  groundEditDistance,
  groundField,
  groundFromHeights,
  groundWeight,
} from './ground';
export type { GroundChannels, GroundEdit, GroundGrid, GroundHeights, ProcgenGround } from './ground';
export { resolveParams, checkParams, changedParams, paramVisible, styleMaterial, terrainParam } from './params';
export type { ParamSpec, ParamKind, ParamValues } from './params';
export { MeshBuilder, rgb, shade, signedArea } from './meshBuilder';
export type { MeshBuilderOptions, RGB, P2, P3 } from './meshBuilder';
export {
  PROCGEN_FILE_FORMAT,
  PROCGEN_FILE_VERSION,
  checkProcgenFile,
  parseProcgenFile,
  stringifyProcgenFile,
  procgenOutput,
} from './procgenFile';
export type { ProcgenFile, ProcgenOutput, ProcgenEditorSettings, ProcgenFileIssue } from './procgenFile';
export { PROCGEN_TERRAIN_NAME, bakeProcgen, procgenStarterScene, createProcgenLevel, loadProcgen } from './bake';
export type {
  BakedFile,
  ProcgenBakeOptions,
  ProcgenReport,
  ProcgenBakeResult,
  ProcgenLevel,
  ProcgenLevelOptions,
} from './bake';
export { TrackPath, loadTrack, trackGenerator } from './track';
export type { TrackPoint, TrackFileData, TrackWidths, TrackLayout } from './track';
export { DungeonCell, DUNGEON_ROLE_NAMES, dungeonGenerator } from './dungeon';
export type { DungeonLayout, DungeonRoom, DungeonDoor, DungeonItem, RoomRole } from './dungeon';
export { RoadGraph, loadRoadGraph, insetPolygon, cityGenerator } from './city';
export type { CityLayout, CityLot, LotKind, RoadGraphData } from './city';
