/**
 * 地形編輯器：編輯專案 public/terrain 裡的地形（<名稱>.terrain.json ＋ 高度圖、貼圖混合的 PNG）。
 *
 * - 高度模式：升高、降低、平滑、整平、雜訊的筆刷
 * - 貼圖模式：畫某一層貼圖（其他層一起減少）
 * - 右邊：大小、格點數（重新取樣）、匯入高度圖、產生起伏；貼圖層（顏色、貼圖、重複）；自動上色的規則
 * - 預覽用引擎本身（TerrainPlugin），和遊戲裡一樣
 *
 * 格式與筆刷、自動上色都在引擎（src/terrain），遊戲和編輯器用同一份程式。
 */
import { ChannelMap, Heightmap, applyHeightBrush, fillNoise, paintChannel, type HeightTool } from '../../terrain';
import {
  type BrushPlane,
  type BrushStamp,
  type RampPoint,
  type TerrainBrush,
  applyRamp,
  hydraulicErosion,
  paintLayer as paintLayerWeights,
  thermalErosion,
  writeWeights,
} from '../../terrain/brushes';
import { applyPath, samplePath } from '../../terrain/paths';
import type { GridRect } from '../../terrain/heightmap';
import {
  BRUSH_SHAPES,
  BRUSH_SHAPE_KINDS,
  type BrushShapeKind,
  brushMask,
  brushShape,
  stampFromImage,
} from '../../terrain/brushShapes';
import { decodePng } from '../../terrain/png';
import {
  autoPaint,
  channelMapToPng,
  createTerrainData,
  decodeR16,
  fitHeightRange,
  heightmapFromPng,
  heightmapToPng,
} from '../../terrain/terrainData';
import { FOLIAGE_SHAPE_COLORS } from '../../terrain/foliage';
import {
  MAX_TERRAIN_FOLIAGE,
  MAX_TERRAIN_LAYERS,
  TERRAIN_FILE_FORMAT,
  TERRAIN_FILE_VERSION,
  type TerrainAutoPaintRule,
  type TerrainFile,
  type TerrainFoliageDef,
  type TerrainDecalDef,
  type TerrainLakeDef,
  type TerrainFoliageShape,
  type TerrainPathDef,
  type TerrainPropDef,
  defaultTerrainWater,
  waterLevelAt,
} from '../../terrain/terrainFile';
import type { TerrainData } from '../../terrain';
import { showAlert, showConfirm, showPrompt, dialogOpen } from '../shared/dialog';
import { storage } from '../shared/storage';
import {
  deleteTerrain,
  fileNameOf,
  listModels,
  listTerrainFiles,
  listTextures,
  listTiledMaps,
  readLayerBytes,
  readTilesManifest,
  readTerrain,
  terrainNameOf,
  writeNavGrid,
  writeLayerBytes,
  writeTerrain,
  writeTilesManifest,
} from './files';
import { HeightLayers } from './heightLayers';
import {
  type TileLayout,
  type TileSlot,
  remapTile,
  sameLayout,
  stitchTiles,
  tileFingerprint,
  tileSlots,
} from './tileWindow';
import { type PathfindResult, findPath } from './pathfind';
import { distributeProps, flattenFootprint, footprintHeight, propFootprint, propsAlongPath } from '../../terrain/props';
import { deleteBackup, loadBackup, makeBackup, readBackup, writeBackup } from './autosave';
import {
  type ClipItems,
  type ClipParts,
  type ClipTransform,
  type RegionClip,
  type WorldRect,
  clearRegion,
  clipSize,
  clipToStamp,
  copyItems,
  copyRegion,
  pasteItems,
  pasteRect,
  pasteRegion,
  rectFrom,
  removeItems,
} from './regionClip';
import { decodeHgt, decodeTerrarium, elevationToHeightmap, looksLikeTerrarium } from '../../terrain/elevation';
import {
  mergeTerrainTiles,
  parseTerrainTiles,
  splitTerrainData,
  stringifyTerrainTiles,
  type TerrainTiles,
} from '../../terrain/tiles';
import { TerrainView3D, type TerrainPoint } from './view';
import { type Buf, expand, fullBuf, shrink } from './undoPatch';
import { type LibraryItem, ObjectLibrary } from './library';
import { loadGltf } from '../shared/gltf';
import { type SceneModelRef, scenesUsing } from './sceneRefs';
import { setXmlSceneAttribute, setXmlSceneSetting } from '../shared/sceneXml';
import { loadPostFxPreset, presetEnvironment } from '../../postfx/postfxFile';
import {
  SURFACES,
  SURFACE_KINDS,
  type SurfaceKind,
  surfaceAverage,
  surfaceFromName,
  surfacePixels,
} from '../../terrain/surfaces';
import { colorWheel } from '../shared/colorWheel';
import { NavGrid } from '../../ai/NavGrid';
import type { EnvironmentSettings } from '../../render/environment';
import { parseSceneFile, stringifySceneFile } from '../../scene';
import { stringifyNavGridFile } from '../../ai/navGridFile';
import { DECALS, DECAL_KINDS, type DecalKind, decalSize } from '../../terrain/decals';
import { DEFAULT_HEIGHT_BLEND, type TerrainOverlayMode, createWaterLevelMap } from '../../terrain/mesh';
import { floodLake, lakeContains, refloodLake } from '../../terrain/lakes';
import * as THREE from 'three';
import { FOLIAGE_SHAPES, FOLIAGE_SHAPE_KINDS, foliageShapeParams } from '../../terrain/foliageShapes';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** 建立元素：el('input', { type: 'number', title: '…' }, 子元素或文字…) */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'value' && 'value' in e) (e as HTMLInputElement).value = v;
    else e.setAttribute(k, v);
  }
  e.append(...children);
  return e;
}

/** 記住的偏好（localStorage） */
function preferences<T extends Record<string, unknown>>(key: string, defaults: T) {
  const values = { ...defaults, ...storage.getJson<Partial<T>>(key, {}) };
  return {
    get: <K extends keyof T>(k: K): T[K] => values[k],
    set: <K extends keyof T>(k: K, v: T[K]) => {
      values[k] = v;
      storage.setJson(key, values);
    },
  };
}

const RESOLUTIONS = [65, 129, 257, 513, 1025];
const LAYER_COLORS = ['#6f8f3a', '#7d776c', '#c9b27c', '#f2f4f8'];
const LAYER_NAMES = ['草', '岩石', '沙', '雪'];

// ───────── 狀態 ─────────

type Mode = 'height' | 'paint' | 'foliage' | 'path' | 'select' | 'props' | 'decal' | 'measure';
/** 高度模式的工具：引擎的高度筆刷，加上坡道（拖曳兩點）、洞 */
type Tool = HeightTool | 'ramp' | 'hole';

interface Snapshot {
  file: string;
  heights: Buf<Float32Array>;
  splat: Buf<Uint8Array>;
  /** 第 5～8 層（超過 4 層時） */
  splat2: Buf<Uint8Array> | null;
  foliage: Buf<Uint8Array> | null;
  /** 第 5～8 種植被的密度 */
  foliage2: Buf<Uint8Array> | null;
  /** 洞 */
  holes: Buf<Uint8Array> | null;
  /** 編輯圖層（toBytes 的內容；null：沒有圖層；undefined：沒記錄，復原時沿用現在的圖層） */
  layers?: Uint8Array | null;
  /** 還是整份、等著縮小成改到的那一塊 */
  pending: boolean;
  /** 這一步的名稱（歷史面板） */
  label?: string;
  /** 大地圖：那時候的貼圖層、植被種類的排列 */
  layout?: TileLayout;
}

const prefs = preferences('hero-terrain-editor', {
  mode: 'height' as Mode,
  tool: 'raise' as Tool,
  radius: 6,
  strength: 0.4,
  falloff: 0.5,
  erase: false,
  file: '',
  /** 筆刷形狀（'custom'：匯入的圖） */
  shape: 'circle' as BrushShapeKind | 'custom',
  /** 旋轉（度） */
  angle: 0,
  /** 每一下隨機旋轉 */
  randomAngle: false,
  maskSlopeOn: false,
  maskSlope: [30, 90] as [number, number],
  maskHeightOn: false,
  maskHeight: [0, 10] as [number, number],
  maskLayerOn: false,
  maskLayer: 0,
  terraceStep: 2,
  stampHeight: 6,
  pressureStrength: true,
  pressureSize: false,
  erosionAmount: 1,
  talus: 35,
  /** 疊加顯示 */
  overlay: 'none' as TerrainOverlayMode,
  overlaySlope: 35,
  contourStep: 2,
  colliders: false,
  /** 小地圖（M 開關） */
  minimap: true,
  /** 植被模式：畫密度，或一棵一棵擺放 */
  place: false,
  /** 相機書籤（每個地形檔案一組） */
  bookmarks: {} as Record<string, Bookmark[]>,
  /** 選取範圍：複製、貼上哪些；高度相對新位置 */
  selParts: { heights: true, splat: true, foliage: true, objects: true } as ClipParts,
  selRelative: true,
  /** 試玩的角色模型（public 裡的路徑；'' 是膠囊） */
  playModel: '',
  /** 自己存的筆刷預設 */
  presets: [] as BrushPreset[],
  /** 對稱繪製：x 左右、z 前後、xz 四向（對地形的中心線鏡像） */
  symmetry: 'none' as Symmetry,
  /** 整平到固定的高度（⌘/Ctrl＋點一下吸取），不勾時整平到按下的地方的高度 */
  flattenFixed: false,
  flattenHeight: 0,
  /** 物件模式要放的模型 */
  propModel: '',
  /** 顯示哪一個場景的物件（'' 不顯示） */
  sceneRef: '',
  /** 貼花模式要貼的（內建的種類，或 'image:網址'） */
  decalKind: 'crack',
  /** 新放的物件清掉附近的植被 */
  propClear: true,
  /** 物件貼齊格點（公尺；0：不貼齊） */
  propSnap: 0,
  /** 導航網格的格子大小（公尺） */
  navCell: 1,
  /** 和存檔比較：差幾公尺顏色最深 */
  diffStep: 2,
  /** 沿著路排列：間距、離路中心、哪一邊 */
  propAlong: { spacing: 8, offset: 4, side: 'both' as 'both' | 'left' | 'right' },
  /** 量測模式：放開時找走得過去的路線 */
  measurePath: false,
  /** 大地圖一次載入幾塊（每邊；0：自動） */
  tileWindow: 0,
  /** 光線預覽（只在編輯器裡） */
  lighting: {
    on: false,
    hour: 10,
    azimuth: 0,
    intensity: 1,
    fog: 0,
    fogColor: '#c8d6e5',
    /** 真實光影（物理天空、天空光、陰影；遊戲裡用場景設定 environment） */
    realistic: false,
    clouds: 0.35,
    haze: 3,
    exposure: 0.5,
    /** 外觀預設檔（postfx/*.postfx.json，帶光線的）：真實光影用它的設定；空字串：用上面的滑桿 */
    look: '',
    /** 環境光遮蔽（後製的 GTAO；遊戲裡是場景設定 postfx 的 ao） */
    ao: false,
    aoIntensity: 1,
    aoRadius: 2,
  },
  /** 右邊收起來的面板（標題） */
  collapsed: [] as string[],
  /** 最近開過的地形（最新的在前面，最多 6 個） */
  recent: [] as string[],
});

type Symmetry = 'none' | 'x' | 'z' | 'xz';

/** 筆刷預設：工具、半徑、強度、形狀、只畫在… */
interface BrushPreset {
  name: string;
  mode: Mode;
  tool: Tool;
  radius: number;
  strength: number;
  falloff: number;
  shape: BrushShapeKind | 'custom';
  angle: number;
  randomAngle: boolean;
  maskSlopeOn: boolean;
  maskSlope: [number, number];
  maskHeightOn: boolean;
  maskHeight: [number, number];
  terraceStep: number;
  stampHeight: number;
}

/** 內建的預設（不能刪） */
const BUILTIN_PRESETS: (Partial<BrushPreset> & { name: string; tip: string })[] = [
  {
    name: '大山丘',
    tip: '大範圍、柔和地升高',
    mode: 'height',
    tool: 'raise',
    radius: 24,
    strength: 0.3,
    falloff: 0.9,
    shape: 'circle',
    maskSlopeOn: false,
    maskHeightOn: false,
  },
  {
    name: '懸崖',
    tip: '小範圍、硬邊，很快拉出陡壁',
    mode: 'height',
    tool: 'raise',
    radius: 5,
    strength: 0.9,
    falloff: 0.1,
    shape: 'circle',
    maskSlopeOn: false,
    maskHeightOn: false,
  },
  {
    name: '細修',
    tip: '小範圍平滑',
    mode: 'height',
    tool: 'smooth',
    radius: 3,
    strength: 0.5,
    falloff: 0.5,
    shape: 'circle',
    maskSlopeOn: false,
    maskHeightOn: false,
  },
  {
    name: '山坡上色',
    tip: '只畫在 30° 以上的坡（換到「貼圖」模式）',
    mode: 'paint',
    radius: 10,
    strength: 0.6,
    falloff: 0.5,
    shape: 'circle',
    maskSlopeOn: true,
    maskSlope: [30, 90],
    maskHeightOn: false,
  },
  {
    name: '平地植被',
    tip: '只畫在 0～20° 的坡（換到「植被」模式）',
    mode: 'foliage',
    radius: 12,
    strength: 0.6,
    falloff: 0.6,
    shape: 'circle',
    maskSlopeOn: true,
    maskSlope: [0, 20],
    maskHeightOn: false,
  },
];

/** 相機書籤 */
interface Bookmark {
  name: string;
  position: [number, number, number];
  target: [number, number, number];
}

/** 匯入的筆刷形狀（灰階圖；存在 localStorage，下次打開還在） */
/** 匯入的筆刷形狀存在這台電腦（localStorage） */
const CUSTOM_STAMP_KEY = 'hero-terrain-editor-stamp';
let customStamp: BrushStamp | null = loadCustomStamp();

let fileName = ''; // island.terrain.json；新的還沒存檔時也有名稱
let file: TerrainFile | null = null;
let data: TerrainData | null = null;
let dirty = false;
let paintLayer = 0;
let paintFoliage = 0;
let textures: string[] = [];
let models: string[] = [];
let flattenTarget = 0;
let strokeBefore: Snapshot | null = null;
const undoStack: Snapshot[] = [];
const redoStack: Snapshot[] = [];

const view = new TerrainView3D($('viewport'));

/** 物件庫（右邊面板）：程式產生的物件，預覽、調參數與種子 */
const library = new ObjectLibrary($('library'), {
  onAdd: (item) => addFoliageItem(item),
  onApply: (item) => applyFoliageItem(item),
  onAddModel: (url) => addFoliageModel(url),
  applyTarget: () => {
    const def = file?.foliage[paintFoliage];
    return def && !def.model ? def.name : null;
  },
});

// ───────── 復原 ─────────

/**
 * 現在的樣子（記錄復原用）
 * @param withLayers 連圖層一起記（圖層的操作：開關、不透明度、新增、合併…）。
 *   一般的筆刷不用：復原時資料回到之前，sync 會把差的部分從目前的圖層扣回去
 */
function snapshot(withLayers = false): Snapshot {
  const d = data!;
  const map = (m: ChannelMap | null | undefined) => (m ? fullBuf(m.data, m.width, m.height) : null);
  const layers = currentHeightLayers();
  layers?.sync(layerSource(d));
  return {
    layers: withLayers ? (layers?.toBytes() ?? null) : undefined,
    layout: tiled?.layout,
    file: JSON.stringify(file),
    heights: fullBuf(d.heights.data, d.heights.cols, d.heights.rows),
    splat: fullBuf(d.splat.data, d.splat.width, d.splat.height),
    splat2: map(d.splat2),
    foliage: map(d.foliage),
    foliage2: map(d.foliage2),
    holes: map(d.holes),
    pending: true,
  };
}

type NextState = Pick<Snapshot, 'heights' | 'splat' | 'splat2' | 'foliage' | 'foliage2' | 'holes'>;

/** 現在的資料（當成 shrink 的下一個狀態） */
function currentState(): NextState | null {
  if (!data) return null;
  const d = data;
  const map = (m: ChannelMap | null | undefined) =>
    m ? ({ kind: 'full', data: m.data, width: m.width, height: m.height } as Buf<Uint8Array>) : null;
  return {
    heights: { kind: 'full', data: d.heights.data, width: d.heights.cols, height: d.heights.rows },
    splat: map(d.splat)!,
    splat2: map(d.splat2),
    foliage: map(d.foliage),
    foliage2: map(d.foliage2),
    holes: map(d.holes),
  };
}

/** s 縮小成和 next 不一樣的部分（next 要是整份） */
function compress(s: Snapshot, next: NextState): void {
  const full = <T extends Float32Array | Uint8Array>(b: Buf<T> | null) => (b && b.kind === 'full' ? b : null);
  s.heights = shrink(s.heights, full(next.heights))!;
  s.splat = shrink(s.splat, full(next.splat))!;
  s.splat2 = shrink(s.splat2, full(next.splat2));
  s.foliage = shrink(s.foliage, full(next.foliage));
  s.foliage2 = shrink(s.foliage2, full(next.foliage2));
  s.holes = shrink(s.holes, full(next.holes));
  s.pending = false;
}

/** 等著縮小的紀錄：從舊到新，每一筆和它的下一筆（最新的和現在的資料）比較 */
function compressPending(stack: Snapshot[]): void {
  const now = currentState();
  if (!now) return;
  for (let i = 0; i < stack.length; i++) {
    if (!stack[i].pending) continue;
    const next: NextState = i + 1 < stack.length ? stack[i + 1] : now;
    // 下一筆已經縮小了：和它比較不準，保留整份
    if (next !== now && !(next as Snapshot).pending) {
      stack[i].pending = false;
      continue;
    }
    compress(stack[i], next);
  }
}

let compressTimer = 0;
/** 改完之後（這一次的事件處理完）縮小 */
function scheduleCompress(): void {
  if (compressTimer) return;
  compressTimer = window.setTimeout(() => {
    compressTimer = 0;
    compressPending(undoStack);
  }, 0);
}

/** 紀錄佔的記憶體（位元組） */
function snapshotBytes(s: Snapshot): number {
  return (
    [s.heights, s.splat, s.splat2, s.foliage, s.foliage2, s.holes].reduce((n, b) => n + (b?.data.byteLength ?? 0), 0) +
    s.file.length * 2 +
    (s.layers?.byteLength ?? 0)
  );
}

/** 復原最多保留的記憶體與步數 */
const UNDO_BYTES = 200e6;
const UNDO_STEPS = 200;

function trimUndo(): void {
  let total = 0;
  for (const s of undoStack) total += snapshotBytes(s);
  // 每一筆只記錄「和下一個狀態不一樣的地方」，丟掉最舊的不影響其他筆
  while (undoStack.length > 1 && (undoStack.length > UNDO_STEPS || total > UNDO_BYTES))
    total -= snapshotBytes(undoStack.shift()!);
}

/** 改之前呼叫（記錄改之前的樣子） */
function pushUndo(s: Snapshot = snapshot(), label?: string): void {
  s.label = label ?? s.label ?? eventLabel() ?? '修改';
  undoStack.push(s);
  redoStack.length = 0;
  scheduleCompress();
  trimUndo();
  markDirty();
}

function restore(s: Snapshot): void {
  if (tiled && s.layout) tiled.layout = s.layout;
  if (restoreInPlace(s)) return;
  file = JSON.parse(s.file) as TerrainFile;
  const cur = data;
  const sameSize = cur && cur.heights.cols === s.heights.width && cur.heights.rows === s.heights.height;
  const heights = new Heightmap(
    s.heights.width,
    s.heights.height,
    file.size[0],
    file.size[1],
    expand(s.heights, cur?.heights.data ?? null),
  );
  const map = (b: Buf<Uint8Array> | null, base: ChannelMap | null | undefined) =>
    b ? new ChannelMap(b.width, b.height, file!.size[0], file!.size[1], expand(b, base?.data ?? null)) : null;
  const splat = map(s.splat, cur?.splat)!;
  data = {
    file,
    heights,
    splat,
    foliage: map(s.foliage, cur?.foliage),
    splat2: map(s.splat2, cur?.splat2),
    foliage2: map(s.foliage2, cur?.foliage2),
    holes: map(s.holes, cur?.holes),
  };
  // 圖層也回到那時候（那時候的圖層和那時候的資料是一致的）；沒記錄時：差的部分收進目前的圖層
  if (s.layers !== undefined) heightLayers = s.layers ? HeightLayers.fromBytes(s.layers, layerSource(data)) : null;
  else currentHeightLayers()?.sync(layerSource(data));
  view.setData(data, !sameSize);
  paintLayer = Math.min(paintLayer, file.layers.length - 1);
  paintFoliage = Math.max(0, Math.min(paintFoliage, file.foliage.length - 1));
  renderAll();
}

/**
 * 只有資料不一樣（地形檔案的設定一樣、大小一樣、有的圖一樣）：直接把內容抄回去，
 * 不換新的 data（換新的會重建整個地形與材質，很慢）
 */
function restoreInPlace(s: Snapshot): boolean {
  const d = data;
  if (!d || !file || s.file !== JSON.stringify(file)) return false;
  if (d.heights.cols !== s.heights.width || d.heights.rows !== s.heights.height) return false;
  const pairs: [ChannelMap | null | undefined, Buf<Uint8Array> | null][] = [
    [d.splat, s.splat],
    [d.splat2, s.splat2],
    [d.foliage, s.foliage],
    [d.foliage2, s.foliage2],
    [d.holes, s.holes],
  ];
  for (const [m, b] of pairs) {
    if (!m !== !b) return false;
    if (m && b && (m.width !== b.width || m.height !== b.height)) return false;
  }
  d.heights.data.set(expand(s.heights, d.heights.data));
  for (const [m, b] of pairs) if (m && b) m.data.set(expand(b, m.data));
  if (s.layers !== undefined) heightLayers = s.layers ? HeightLayers.fromBytes(s.layers, layerSource(d)) : null;
  else currentHeightLayers()?.sync(layerSource(d));
  view.refresh();
  view.refreshFoliage();
  if (d.holes) view.refreshHoles();
  renderTerrainInfo();
  renderFoliageCounts();
  renderHeightLayers();
  renderStatus();
  return true;
}

function undo(): void {
  compressPending(undoStack);
  const s = undoStack.pop();
  if (!s || !data) return;
  const cur = snapshot(s.layers !== undefined);
  cur.label = s.label;
  restore(s);
  // 重做的紀錄：和還原後的狀態比較，只留改到的那一塊
  compress(cur, currentState()!);
  redoStack.push(cur);
  markDirty();
}

function redo(): void {
  const s = redoStack.pop();
  if (!s || !data) return;
  const cur = snapshot(s.layers !== undefined);
  cur.label = s.label;
  restore(s);
  compress(cur, currentState()!);
  undoStack.push(cur);
  trimUndo();
  markDirty();
}

function markDirty(): void {
  dirty = true;
  renderHistory();
  if (tiled) refreshTileMarks();
  mapVersion++;
  editVersion++;
  renderHeader();
}

// ───────── 檔案 ─────────

function defaultFile(): TerrainFile {
  return {
    format: TERRAIN_FILE_FORMAT,
    version: TERRAIN_FILE_VERSION,
    size: [100, 100],
    height: [0, 30],
    layers: (['grass', 'rock', 'sand'] as const).map((surface) => ({
      name: SURFACES[surface].label,
      color: surfaceAverage(surface).hex,
      tile: SURFACES[surface].tile,
      surface,
    })),
    autoPaint: [
      { layer: 2, height: [-1000, 0.8], blend: 1 },
      { layer: 1, slope: [30, 90], blend: 8 },
    ],
    foliage: [],
  };
}

async function refreshFileList(): Promise<string[]> {
  let names: string[] = [];
  try {
    names = (await listTerrainFiles()).map((f) => f.name);
  } catch (e) {
    await showAlert(`讀取地形清單失敗：${(e as Error).message}`);
  }
  // 切成區塊的大地圖（區塊本身不列出來：用大地圖整張改）
  const maps = (await listTiledMaps().catch(() => [])).map((b) => TILED + b);
  const pieces = new Set<string>();
  for (const m of maps)
    for (const n of names)
      if (n.startsWith(`${m.slice(TILED.length)}_`) && /_\d+_\d+\.terrain\.json$/.test(n)) pieces.add(n);
  names = [...names.filter((n) => !pieces.has(n)), ...maps];
  const sel = $<HTMLSelectElement>('fileSelect');
  sel.replaceChildren();
  const all = fileName && !names.includes(fileName) ? [...names, fileName] : names;
  if (!all.length) sel.append(el('option', { value: '' }, '（public/terrain 還沒有地形）'));
  // 最近開過的（還在的、不是現在這個）放最上面
  const recent = prefs.get('recent').filter((n) => names.includes(n) && n !== fileName);
  if (recent.length) {
    const g = el('optgroup', { label: '最近開過' });
    for (const n of recent) g.append(el('option', { value: n }, displayName(n)));
    const rest = el('optgroup', { label: '全部' });
    for (const n of all)
      rest.append(el('option', { value: n }, displayName(n) + (names.includes(n) ? '' : '（未儲存）')));
    sel.append(g, rest);
  } else
    for (const n of all)
      sel.append(el('option', { value: n }, displayName(n) + (names.includes(n) ? '' : '（未儲存）')));
  sel.value = fileName;
  return names;
}

/**
 * 舊地形只用顏色的層：依名稱換成對應的地表（草→草地、岩石→岩石…）；有換的話回傳 true（要存檔）
 * @param f 地形檔案
 */
function upgradeLayers(f: TerrainFile): boolean {
  let changed = false;
  for (const layer of f.layers) {
    if (layer.texture) continue;
    // 之前的版本：地表的顏色是白色（乘上去）；現在顏色是地表整體的顏色
    if (layer.surface) {
      if (layer.color.toLowerCase() === '#ffffff') {
        layer.color = surfaceAverage(layer.surface, layer.surfaceSeed ?? 1).hex;
        changed = true;
      }
      continue;
    }
    const kind = surfaceFromName(layer.name);
    if (!kind) continue;
    layer.surface = kind;
    layer.color = surfaceAverage(kind).hex;
    changed = true;
  }
  return changed;
}

function setTerrain(name: string, f: TerrainFile, d: TerrainData, saved: boolean): void {
  // 舊的層換成地表（重複次數保留）；換了就要存檔
  if (upgradeLayers(f)) saved = false;
  const changedFile = fileName !== name;
  fileName = name;
  file = f;
  data = d;
  if (changedFile) void loadSceneRefs();
  rememberSaved();
  if (saved && name) prefs.set('recent', [name, ...prefs.get('recent').filter((n) => n !== name)].slice(0, 6));
  if (!name.startsWith(TILED)) tiled = null;
  dirty = !saved;
  undoStack.length = redoStack.length = 0;
  heightLayers = null;
  // 打開時的狀態不用備份（自動升級舊格式也會標成沒存，但不是使用者的修改）：之後真的改了才備份
  backupVersion = editVersion;
  layerLoading = saved ? loadHeightLayers(name, d) : Promise.resolve();
  paintLayer = Math.min(paintLayer, f.layers.length - 1);
  prefs.set('file', name);
  $<HTMLSelectElement>('fileSelect').value = name;
  view.setData(d, true);
  $('viewMsg').hidden = true;
  renderAll();
}

async function open(name: string): Promise<void> {
  if (!(await confirmDiscard())) {
    $<HTMLSelectElement>('fileSelect').value = fileName;
    return;
  }
  try {
    if (name.startsWith(TILED)) await openTiled(name.slice(TILED.length));
    else {
      const d = await readTerrain(name);
      setTerrain(name, d.file, d, true);
    }
  } catch (e) {
    await showAlert(`開啟 ${name} 失敗：${(e as Error).message}`);
    return;
  }
  void refreshFileList(); // 「最近開過」跟著更新
  await offerRestore(name);
}

// ───────── 自動備份 ─────────

/** 修改的次數（markDirty 時加一；備份用，和小地圖重畫用的 mapVersion 分開） */
let editVersion = 0;
/** 上次備份（或打開檔案）時的 editVersion：一樣就不用備份 */
let backupVersion = -1;
let backupBusy = false;
/** 編輯圖層還在讀（恢復備份要等它讀完，免得被蓋掉） */
let layerLoading: Promise<void> = Promise.resolve();

/** 沒存的修改備份到這台電腦（每 20 秒、切到別的分頁、關掉分頁時） */
function backupNow(): void {
  if (!dirty || !file || !data || !fileName || backupBusy || editVersion === backupVersion || view.playing) return;
  // 大地圖只載入一部分時不備份（備份的是那一部分，恢復時對不上）
  if (tiled && tiled.k < tiled.n) return;
  backupBusy = true;
  const version = editVersion;
  const layers = currentHeightLayers();
  layers?.sync(layerSource(data));
  const name = fileName;
  writeBackup(makeBackup(name, file, data, layers?.toBytes() ?? null))
    .then(() => {
      if (name === fileName) backupVersion = version;
    })
    .catch((e: Error) => console.warn('自動備份失敗：', e.message))
    .finally(() => (backupBusy = false));
}
setInterval(backupNow, 20000);
addEventListener('pagehide', backupNow);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) backupNow();
});

/** 打開檔案時：有沒存的備份就問要不要恢復 */
async function offerRestore(name: string): Promise<void> {
  const b = await loadBackup(name);
  if (!b || name !== fileName) return;
  const when = new Date(b.time).toLocaleString();
  const ok = await showConfirm(`「${terrainNameOf(name)}」有沒存的修改（自動備份於 ${when}），要恢復嗎？`, {
    title: '恢復沒存的修改',
    ok: '恢復',
    cancel: '丟掉備份',
  });
  if (!ok) {
    await deleteBackup(name);
    return;
  }
  const r = readBackup(b);
  if (!r) {
    await showAlert('備份的內容讀不出來，沒有恢復');
    return;
  }
  await layerLoading;
  if (name !== fileName) return;
  setTerrain(name, r.file, r.data, false);
  heightLayers = r.layers ? HeightLayers.fromBytes(r.layers, layerSource(r.data)) : null;
  renderHeightLayers();
}

async function confirmDiscard(): Promise<boolean> {
  if (!dirty) return true;
  const ok = await showConfirm(`「${displayName(fileName)}」還沒儲存，要放棄修改嗎？`, {
    ok: '放棄修改',
    danger: true,
  });
  if (ok) await deleteBackup(fileName);
  return ok;
}

async function newTerrain(): Promise<void> {
  if (!(await confirmDiscard())) return;
  const input = await showPrompt('新地形的名稱（英數字、-、_）', 'terrain', {
    title: '新增地形',
    validate: (v) => (fileNameOf(v) ? null : '名稱只能有英數字、-、_'),
  });
  if (input === null) return;
  const name = fileNameOf(input)!;
  const names = (await listTerrainFiles().catch(() => [])).map((f) => f.name);
  if (names.includes(name) && !(await showConfirm(`${name} 已經存在，要覆蓋嗎？`, { ok: '覆蓋', danger: true })))
    return;
  const f = defaultFile();
  const d = createTerrainData(f, 257);
  fillNoise(d.heights, { height: 12, scale: 40, seed: 1 });
  autoPaint(d.heights, d.splat, f.autoPaint);
  await deleteBackup(name);
  setTerrain(name, f, d, false);
  await refreshFileList();
}

async function save(): Promise<void> {
  if (!file || !data || !fileName) return;
  // 洞全部補回去了：不用存洞的圖
  if (data.holes && !data.holes.data.some((v, i) => i % 4 === 0 && v >= 128)) {
    data.holes = null;
    delete file.holes;
    view.refreshHoles();
  }
  // 高度範圍包含所有的高度（存成 16 位元時不會被切掉）
  file.height = fitHeightRange(data.heights, file.height);
  data.file = file;
  const layers = currentHeightLayers();
  layers?.sync(layerSource(data));
  try {
    // 大地圖：切開放回每一塊，只寫回改了的區塊
    if (tiled) {
      const n = await saveTiles();
      setStatus(n ? `存好了：寫回 ${n} 塊改了的區塊` : '存好了：沒有區塊改過', true);
    } else {
      const diff = diffSummary();
      await writeTerrain(fileName, file, data);
      if (diff)
        setStatus(
          diff.changed
            ? `存好了：和上次存檔比，${diff.changed} 個格點的高度變了（最多升高 ${diff.up.toFixed(2)} m、降低 ${diff.down.toFixed(2)} m；右上角疊加「和存檔比較」可以看在哪裡）`
            : '存好了：高度和上次存檔一樣',
          true,
        );
    }
    rememberSaved();
    if (prefs.get('overlay') === 'diff') renderOverlay();
    if ((layers || hadLayerFile) && !(tiled && tiled.k < tiled.n))
      await writeLayerBytes(layerFileOf(fileName), layers?.toBytes() ?? null);
    hadLayerFile = !!layers;
    dirty = false;
    void deleteBackup(fileName);
    backupVersion = -1;
    renderHeader();
    await refreshFileList();
  } catch (e) {
    await showAlert(`儲存失敗：${(e as Error).message}`);
  }
}

async function remove(): Promise<void> {
  if (!fileName) return;
  if (tiled) {
    await showAlert(
      `大地圖有很多個檔案：要刪掉的話，到 public/terrain 刪掉 ${tiled.base}.tiles.json 與 ${tiled.base}_*_*.terrain.json`,
    );
    return;
  }
  if (
    !(await showConfirm(`刪除「${terrainNameOf(fileName)}」（連同高度圖、貼圖混合）？`, { ok: '刪除', danger: true }))
  )
    return;
  try {
    await deleteTerrain(fileName).catch((e: Error) => {
      if (!/404|找不到|ENOENT/.test(e.message)) throw e;
    });
  } catch (e) {
    await showAlert(`刪除失敗：${(e as Error).message}`);
    return;
  }
  dirty = false;
  fileName = '';
  const names = await refreshFileList();
  if (names.length) await open(names[0]);
  else {
    file = data = null;
    $('viewMsg').hidden = false;
    $('viewMsg').textContent = '還沒有地形：按「新增」建立一個';
    renderAll();
  }
}

// ───────── 筆刷 ─────────

/** 現在的筆刷形狀圖（圓形時 null） */
function currentStamp(): BrushStamp | null {
  const shape = prefs.get('shape');
  return shape === 'custom' ? customStamp : brushShape(shape);
}

/** 「只畫在」的遮罩（沒有勾選時 null） */
function currentMask(): TerrainBrush['mask'] {
  if (!data) return null;
  const layer = prefs.get('maskLayer');
  return brushMask(data.heights, {
    slope: prefs.get('maskSlopeOn') ? prefs.get('maskSlope') : null,
    height: prefs.get('maskHeightOn') ? prefs.get('maskHeight') : null,
    layer:
      prefs.get('maskLayerOn') && file && layer < file.layers.length
        ? { splat: data.splat, splat2: data.splat2 ?? null, index: layer }
        : null,
  });
}

/** 這一筆的旋轉（隨機時每一下換一個） */
let strokeAngle = 0;

function brushAt(p: TerrainPoint, pressure = 1): TerrainBrush {
  const size = prefs.get('pressureSize') ? Math.max(0.15, pressure) : 1;
  const force = prefs.get('pressureStrength') ? pressure : 1;
  return {
    x: p.x,
    z: p.z,
    radius: prefs.get('radius') * size,
    strength: prefs.get('strength') * force,
    falloff: prefs.get('falloff'),
    stamp: currentStamp(),
    angle: strokeAngle,
    mask: currentMask(),
  };
}

/** 坡道：按下的點（拖到放開的點） */
let rampStart: RampPoint | null = null;
let rampEnd: RampPoint | null = null;

/** 斜面整平的斜面（⌘/Ctrl＋拖曳兩點設定；還沒設定時第一筆拖曳就是設定） */
let planeDef: BrushPlane | null = null;
/** 正在設定斜面：按下的點 */
let planeStart: RampPoint | null = null;
/** 推移：上一下的位置 */
let lastStrokePoint: { x: number; z: number } | null = null;

/** 對稱繪製：這一點與鏡像的點（sx、sz 是 -1 時那個方向鏡像） */
function mirrorsOf(x: number, z: number): { x: number; z: number; sx: number; sz: number }[] {
  const out = [{ x, z, sx: 1, sz: 1 }];
  const m = prefs.get('symmetry');
  if (m === 'x' || m === 'xz') out.push({ x: -x, z, sx: -1, sz: 1 });
  if (m === 'z' || m === 'xz') out.push({ x, z: -z, sx: 1, sz: -1 });
  if (m === 'xz') out.push({ x: -x, z: -z, sx: -1, sz: -1 });
  return out;
}

/** 左右或前後翻過來的形狀圖（快取：同一個形狀每次拿到同一張，GPU 不用重新上傳） */
const flippedStamps = new WeakMap<BrushStamp, { x?: BrushStamp; z?: BrushStamp }>();
function flipStamp(stamp: BrushStamp, axis: 'x' | 'z'): BrushStamp {
  let cache = flippedStamps.get(stamp);
  if (!cache) flippedStamps.set(stamp, (cache = {}));
  const hit = cache[axis];
  if (hit) return hit;
  const n = stamp.size;
  const data = new Float32Array(n * n);
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++)
      data[y * n + x] = axis === 'x' ? stamp.data[y * n + (n - 1 - x)] : stamp.data[(n - 1 - y) * n + x];
  return (cache[axis] = { size: n, data });
}

/**
 * 筆刷換到鏡像的位置：位置、形狀（一個方向鏡像時翻過來、旋轉相反；兩個方向都鏡像時轉 180°）
 * @param b 原本的筆刷
 * @param m 鏡像
 */
function mirrorBrush(b: TerrainBrush, m: { x: number; z: number; sx: number; sz: number }): TerrainBrush {
  // 對稱：每一個只畫在自己那一邊（筆刷蓋到對稱軸時，重疊的地方不會畫兩次）
  const sym = prefs.get('symmetry');
  if (sym !== 'none') {
    const clip: [number, number][] = [];
    if (sym === 'x' || sym === 'xz') clip.push([(Math.sign(b.x) || 1) * m.sx, 0]);
    if (sym === 'z' || sym === 'xz') clip.push([0, (Math.sign(b.z) || 1) * m.sz]);
    b = { ...b, clip };
  }
  if (m.sx > 0 && m.sz > 0) return b;
  const angle = b.angle ?? 0;
  if (m.sx < 0 && m.sz < 0) return { ...b, x: m.x, z: m.z, angle: angle + Math.PI };
  return {
    ...b,
    x: m.x,
    z: m.z,
    angle: -angle,
    stamp: b.stamp ? flipStamp(b.stamp, m.sx < 0 ? 'x' : 'z') : b.stamp,
  };
}

/** 斜面鏡像 */
function mirrorPlane(p: BrushPlane, sx: number, sz: number): BrushPlane {
  return { x0: p.x0 * sx, z0: p.z0 * sz, y0: p.y0, x1: p.x1 * sx, z1: p.z1 * sz, y1: p.y1 };
}

/** 斜面整平：畫出斜面的兩點（設定中的、或設定好的） */
function showPlaneGuide(): void {
  if (prefs.get('mode') !== 'height' || prefs.get('tool') !== 'plane') return;
  const p = planeDef;
  view.setGuide(
    p
      ? [
          { x: p.x0, z: p.z0 },
          { x: p.x1, z: p.z1 },
        ]
      : null,
    0xff8fd0,
  );
  view.setMarkers(
    p
      ? [
          { x: p.x0, z: p.z0 },
          { x: p.x1, z: p.z1 },
        ]
      : [],
    -1,
  );
}

/** 畫的時候游標的高度從 GPU 讀回（WebGPU 筆刷畫的時候 CPU 的高度圖是舊的） */
let peekAt = 0;
let peeking = false;
function peekHover(p: TerrainPoint): void {
  const now = performance.now();
  if (peeking || now - peekAt < 120) return;
  peekAt = now;
  peeking = true;
  void view
    .peekHeight(p.x, p.z)
    .then((y) => {
      if (y !== null && view.isStroking) showHoverInfo({ ...p, y });
    })
    .finally(() => (peeking = false));
}

/** 上一筆還在讀回 GPU 上畫的高度：這一筆不畫（復原要用正確的高度） */
let strokeEnding: Promise<unknown> | null = null;
let skipStroke = false;
/** 下一次點地形是「填滿成湖」 */
let lakePick = false;
/** 這一筆已經處理掉了（填滿成湖）：拖曳、放開都不做別的 */
let swallowStroke = false;

view.modStrokes = () => {
  const mode = prefs.get('mode');
  const tool = prefs.get('tool');
  return (
    (mode === 'height' && (tool === 'flatten' || tool === 'plane')) ||
    (mode === 'foliage' && prefs.get('place')) ||
    mode === 'props' ||
    mode === 'decal'
  );
};

view.onStroke = (p, dt, first, pressure, mod) => {
  const before = first ? strokeBefore : null;
  strokeTo(p, dt, first, pressure, mod);
  // 這一筆的名稱（歷史面板）
  if (first && strokeBefore && strokeBefore !== before) strokeBefore.label = strokeLabel();
};

function strokeTo(p: TerrainPoint, dt: number, first: boolean, pressure: number, mod: boolean): void {
  if (!data || !file) return;
  if (first && lakePick) {
    lakePick = false;
    swallowStroke = true;
    pickLake(p);
    return;
  }
  if (swallowStroke) return;
  // 整塊侵蝕還在算：先停下來
  if (first && erosion) erosion.stop = true;
  if (first && statusSticky) {
    statusSticky = false;
    statusOverride = null;
    renderStatus();
  }
  if (prefs.get('mode') === 'path') return strokePath(p, first);
  if (prefs.get('mode') === 'select') return strokeSelect(p, first);
  if (prefs.get('mode') === 'foliage' && prefs.get('place')) return strokePlace(p, first, mod);
  if (prefs.get('mode') === 'props') return strokeProps(p, first, mod);
  if (prefs.get('mode') === 'decal') return strokeDecal(p, first, mod);
  if (prefs.get('mode') === 'measure') return strokeMeasure(p, first);
  const tool = prefs.get('tool');
  const height = prefs.get('mode') === 'height';
  // 吸取高度：⌘/Ctrl＋點一下（整平）
  if (height && mod && tool === 'flatten') {
    if (first) {
      prefs.set('flattenFixed', true);
      prefs.set('flattenHeight', Math.round(p.y * 100) / 100);
      renderBrush();
      setStatus(`整平高度設成 ${p.y.toFixed(2)} m（吸取）；右邊「筆刷」取消「固定」回到按下的地方的高度`, true);
    }
    return;
  }
  // 斜面整平：⌘/Ctrl＋拖曳（或還沒有斜面時的第一筆）設定斜面的兩點
  if (height && tool === 'plane' && (mod || !planeDef || planeStart)) {
    if (first) planeStart = { x: p.x, z: p.z, y: p.y };
    if (planeStart) {
      planeDef = { x0: planeStart.x, z0: planeStart.z, y0: planeStart.y, x1: p.x, z1: p.z, y1: p.y };
      showPlaneGuide();
    }
    return;
  }
  if (first) {
    skipStroke = !!strokeEnding;
    if (skipStroke) return;
    // 上一個動作的紀錄先縮小（這一筆開始改資料之前）
    compressPending(undoStack);
    strokeBefore = snapshot();
    flattenTarget = prefs.get('flattenFixed') ? prefs.get('flattenHeight') : p.y;
    lastStrokePoint = { x: p.x, z: p.z };
    strokeAngle = (prefs.get('angle') * Math.PI) / 180;
    view.beginStroke();
    if (height && tool === 'ramp') rampStart = { x: p.x, z: p.z, y: p.y };
  }
  if (skipStroke) return;
  // 隨機旋轉：每一下換一個角度（不規則的筆觸）
  if (prefs.get('randomAngle') && !first) strokeAngle = Math.random() * Math.PI * 2;
  const b = brushAt(p, pressure);
  const mirrors = mirrorsOf(p.x, p.z);
  if (height) {
    peekHover(p);
    if (tool === 'hole') {
      // 洞：畫在洞的通道圖（擦掉時補回去）
      if (!data.holes) data.holes = new ChannelMap(data.heights.cols, data.heights.rows, file.size[0], file.size[1]);
      file.holes = true;
      let changed = false;
      for (const m of mirrors)
        changed =
          !!paintChannel(
            data.holes,
            0,
            { ...mirrorBrush(b, m), strength: b.strength * 6 * (prefs.get('erase') ? -1 : 1) },
            dt,
            false,
          ) || changed;
      if (changed) view.refreshHoles();
      return;
    }
    if (tool === 'ramp') {
      // 坡道：放開滑鼠時才改（拖曳時畫出輔助線）
      rampEnd = { x: p.x, z: p.z, y: p.y };
      if (rampStart) view.setGuide([rampStart, rampEnd]);
      return;
    }
    // 蓋章：一筆只印一次
    if (tool === 'stamp' && !first) return;
    // 強度 0～1 換成每秒的量：升高、降低、雜訊和半徑成比例（大筆刷改得多），平滑、整平、梯田是每秒接近幾成
    const k = b.strength;
    const strength =
      tool === 'smooth' || tool === 'flatten' || tool === 'terrace' || tool === 'plane' || tool === 'pinch'
        ? k * 3
        : tool === 'erode'
          ? k * 12
          : tool === 'smudge'
            ? k
            : k * Math.max(1, b.radius) * 0.8;
    // 推移：這一下游標移動了多少
    const dx = lastStrokePoint ? p.x - lastStrokePoint.x : 0;
    const dz = lastStrokePoint ? p.z - lastStrokePoint.z : 0;
    lastStrokePoint = { x: p.x, z: p.z };
    // WebGPU 時大部分的筆刷在 GPU 上算（放開滑鼠才讀回）；碰撞體、植被放開滑鼠才更新
    for (const m of mirrors)
      view.paintHeights(tool, { ...mirrorBrush(b, m), strength }, dt, {
        target: flattenTarget,
        noiseScale: Math.max(2, b.radius / 2),
        seed: tool === 'erode' ? Math.floor(Math.random() * 1e9) : 7,
        step: prefs.get('terraceStep'),
        amount: prefs.get('stampHeight') * (pressure < 1 && prefs.get('pressureStrength') ? pressure : 1),
        plane: planeDef ? mirrorPlane(planeDef, m.sx, m.sz) : null,
        dx: dx * m.sx,
        dz: dz * m.sz,
      });
  } else if (prefs.get('mode') === 'paint') {
    let rect: GridRect | null = null;
    for (const m of mirrors) {
      const r = paintLayerWeights(
        data.splat,
        data.splat2 ?? null,
        paintLayer,
        {
          ...mirrorBrush(b, m),
          strength: b.strength * 4,
        },
        dt,
      );
      if (r) rect = rect ? unionRect(rect, r) : r;
    }
    if (rect) {
      view.refresh(null);
      // 跟著貼圖層長的植被：這一塊跟著更新
      if (file.foliage.some((f) => f.rules?.layer !== undefined)) {
        const m = data.splat;
        view.refreshFoliageArea({ x0: m.xOf(rect.c0), z0: m.zOf(rect.r0), x1: m.xOf(rect.c1), z1: m.zOf(rect.r1) });
      }
    }
  } else if (paintFoliage < file.foliage.length) {
    const k = b.strength * 4 * (prefs.get('erase') ? -1 : 1);
    // 第 5～8 種的密度在 foliage2
    const map = ensureFoliageMap(paintFoliage);
    for (const m of mirrors) {
      const rect = paintChannel(map, paintFoliage % 4, { ...mirrorBrush(b, m), strength: k }, dt, false);
      if (rect) view.refreshFoliage(rect);
    }
  }
}

/** 兩個格點範圍合起來 */
function unionRect(a: GridRect, b: GridRect): GridRect {
  return { c0: Math.min(a.c0, b.c0), r0: Math.min(a.r0, b.r0), c1: Math.max(a.c1, b.c1), r1: Math.max(a.r1, b.r1) };
}

view.onStrokeEnd = () => {
  if (swallowStroke) {
    swallowStroke = false;
    return;
  }
  if (skipStroke) {
    skipStroke = false;
    return;
  }
  const before = strokeBefore;
  strokeBefore = null;
  lastStrokePoint = null;
  if (planeStart) {
    planeStart = null;
    if (planeDef) {
      const slope =
        (Math.atan2(planeDef.y1 - planeDef.y0, Math.hypot(planeDef.x1 - planeDef.x0, planeDef.z1 - planeDef.z0)) *
          180) /
        Math.PI;
      setStatus(
        `斜面設好了（${planeDef.y0.toFixed(1)} m → ${planeDef.y1.toFixed(1)} m，坡度 ${Math.abs(slope).toFixed(1)}°）：拖曳把地面整平到這個斜面；⌘/Ctrl＋拖曳重新設定`,
        true,
      );
    }
    return;
  }
  if (prefs.get('mode') === 'measure') return endMeasure();
  if (prefs.get('mode') === 'props') return endProps(before);
  if (prefs.get('mode') === 'decal') return endDecal(before);
  // 坡道：從按下的點到放開的點（對稱時鏡像的位置也拉一條）
  if (rampStart && rampEnd && data && prefs.get('mode') === 'height' && prefs.get('tool') === 'ramp') {
    for (const m of mirrorsOf(rampStart.x, rampStart.z)) {
      const rect = applyRamp(
        data.heights,
        { ...rampStart, x: m.x, z: m.z },
        { ...rampEnd, x: rampEnd.x * m.sx, z: rampEnd.z * m.sz },
        prefs.get('radius') * 2,
        prefs.get('falloff'),
        currentMask(),
      );
      if (rect) view.refresh(rect);
    }
  }
  rampStart = rampEnd = null;
  if (prefs.get('mode') === 'select') {
    selStart = null;
    renderSelect();
    return;
  }
  if (prefs.get('mode') === 'foliage' && prefs.get('place')) {
    endPlace();
    if (before && placeMoved) pushUndo(before);
    placeMoved = false;
    renderFoliage();
    return;
  }
  if (prefs.get('mode') === 'path') {
    // 改了曲線（只有檔案的內容）：記錄復原
    if (before && pathMoved) pushUndo(before);
    pathMoved = false;
    view.refreshPaths();
    renderPaths();
    return;
  }
  view.setGuide(null);
  const done = view.endStroke().finally(() => {
    if (strokeEnding === done) strokeEnding = null;
    if (before) pushUndo(before);
    renderTerrainInfo();
    renderFoliageCounts();
  });
  strokeEnding = done;
};

view.onBuilt = () => renderFoliageCounts();

view.onHover = (p) => {
  if (pasting && clipboard && prefs.get('mode') === 'select')
    showRect(p ? pasteRect(clipboard.clip, clipTransform, p.x, p.z) : null, 0xffd166);
  showHoverInfo(p);
};

/** 工具列右邊：滑鼠下的位置、高度、坡度、貼圖與植被的比例 */
function showHoverInfo(p: TerrainPoint | null): void {
  const el = $('hoverInfo');
  if (!p || !data) {
    el.textContent = '';
    return;
  }
  const slope = data.heights.slope(p.x, p.z);
  const w = [0, 1, 2, 3, 4, 5, 6, 7]
    .slice(0, file?.layers.length ?? 1)
    .map((k) => Math.round(layerWeight(p.x, p.z, k) * 100));
  const f = (file?.foliage ?? []).map((_, k) =>
    Math.round(((k < 4 ? data!.foliage : data!.foliage2)?.sample(p.x, p.z, k % 4) ?? 0) * 100),
  );
  el.textContent = `x ${p.x.toFixed(1)}  z ${p.z.toFixed(1)}  高 ${p.y.toFixed(2)}  坡 ${slope.toFixed(0)}°  層 ${w.join('/')}${f.length ? `  植被 ${f.join('/')}` : ''}`;
}

// ───────── 畫面 ─────────

function renderHeader(): void {
  $('docName').textContent = fileName ? `${displayName(fileName)}${dirty ? ' ●' : ''}` : '';
  $<HTMLButtonElement>('saveBtn').disabled = !data;
  $<HTMLButtonElement>('deleteBtn').disabled = !fileName;
  $<HTMLButtonElement>('copyBtn').disabled = !fileName;
  $<HTMLButtonElement>('undoBtn').disabled = !undoStack.length;
  $<HTMLButtonElement>('redoBtn').disabled = !redoStack.length;
  document.title = `${fileName ? `${displayName(fileName)}${dirty ? ' ●' : ''} - ` : ''}Hero Engine 地形編輯器`;
}

function renderTools(): void {
  const mode = prefs.get('mode');
  for (const b of $('modeSwitch').querySelectorAll<HTMLButtonElement>('button'))
    b.classList.toggle('active', b.dataset.mode === mode);
  $('toolSeg').hidden = mode !== 'height';
  $('selectSeg').hidden = mode !== 'select';
  $('measureSeg').hidden = mode !== 'measure';
  // 選取、量測用不到筆刷：收起半徑、強度、軟邊（這兩個模式的工具比較多，留位置給它們）
  for (const c of document.querySelectorAll<HTMLElement>('.brush-ctl'))
    c.hidden = mode === 'select' || mode === 'measure';
  $<HTMLInputElement>('measurePath').checked = prefs.get('measurePath');
  renderSelect();
  showPathGuide();
  showPlaneGuide();
  showMeasure();
  showProps();
  showDecals();
  $('layerSeg').hidden = mode !== 'paint';
  $('foliageSeg').hidden = mode !== 'foliage';
  $('eraseBtn').hidden =
    !(mode === 'foliage' && !prefs.get('place')) && !(mode === 'height' && prefs.get('tool') === 'hole');
  $('eraseBtn').classList.toggle('active', prefs.get('erase'));
  $('placeBtn').hidden = mode !== 'foliage';
  $('placeBtn').classList.toggle('active', prefs.get('place'));
  const fseg = $('foliageSeg');
  fseg.replaceChildren();
  if (!file?.foliage.length) fseg.append(el('span', { class: 'hint', style: 'margin:0 6px' }, '右邊「植被」先加一種'));
  file?.foliage.forEach((f, i) => {
    const b = el('button', { title: `畫「${f.name}」（${slotKey(i)}）` }, f.name);
    b.classList.toggle('active', i === paintFoliage);
    b.onclick = () => selectFoliage(i);
    fseg.append(b);
  });
  for (const b of $('toolSeg').querySelectorAll<HTMLButtonElement>('button'))
    b.classList.toggle('active', b.dataset.tool === prefs.get('tool'));
  renderBrush();
  const seg = $('layerSeg');
  seg.replaceChildren();
  file?.layers.forEach((l, i) => {
    const b = el(
      'button',
      { title: `畫「${l.name}」（${slotKey(i)}）` },
      el('span', { class: 'sw', style: `background:${l.color}` }),
      l.name,
    );
    b.classList.toggle('active', i === paintLayer);
    b.onclick = () => selectLayer(i);
    seg.append(b);
  });
  for (const key of ['radius', 'strength', 'falloff'] as const) {
    const v = prefs.get(key);
    $<HTMLInputElement>(key).value = String(v);
    $(`${key}Val`).textContent = key === 'radius' ? `${v} m` : v.toFixed(2);
  }
  view.setBrushRadius(prefs.get('radius'));
  renderStatus();
}

/** 第 i 層（種）的快速鍵 */
function slotKey(i: number): string {
  return i < 6 ? `${i + 4}；Tab 換下一個` : 'Tab 換下一個';
}

function selectFoliage(i: number): void {
  if (i !== paintFoliage) placedSel = new Set();
  paintFoliage = i;
  library.refreshTarget();
  prefs.set('mode', 'foliage');
  renderTools();
  renderFoliage();
}

function selectLayer(i: number): void {
  paintLayer = i;
  prefs.set('mode', 'paint');
  renderTools();
  renderLayers();
}

function renderTerrainInfo(): void {
  const has = !!data && !!file;
  for (const id of [
    'sizeX',
    'sizeZ',
    'resolution',
    'importBtn',
    'noiseBtn',
    'flatBtn',
    'noiseHeight',
    'noiseScale',
    'noiseSeed',
  ])
    ($(id) as HTMLInputElement).disabled = !has;
  // 大地圖：每一塊的大小、格點數固定（存檔時照原本的區塊切開）
  for (const id of ['sizeX', 'sizeZ', 'resolution']) if (tiled) ($(id) as HTMLInputElement).disabled = true;
  renderTileGrid();
  if (!data || !file) return;
  $<HTMLInputElement>('sizeX').value = String(file.size[0]);
  $<HTMLInputElement>('sizeZ').value = String(file.size[1]);
  const res = $<HTMLSelectElement>('resolution');
  res.replaceChildren();
  const list = RESOLUTIONS.includes(data.heights.cols)
    ? RESOLUTIONS
    : [...RESOLUTIONS, data.heights.cols].sort((a, b) => a - b);
  for (const r of list)
    res.append(el('option', { value: String(r) }, `${r} × ${r}（每格 ${(file.size[0] / (r - 1)).toFixed(2)} m）`));
  res.value = String(data.heights.cols);
  if (data.heights.cols !== data.heights.rows) {
    res.append(el('option', { value: '' }, `${data.heights.cols} × ${data.heights.rows}`));
    res.value = '';
  }
  const [lo, hi] = data.heights.range();
  $('heightInfo').textContent = `最低 ${lo.toFixed(2)} m，最高 ${hi.toFixed(2)} m`;
}

/** 縮圖（地表貼圖乘上顏色；圖片用圖片；只有顏色時是純色） */
const thumbCache = new Map<string, HTMLCanvasElement>();
function layerThumb(layer: {
  surface?: SurfaceKind;
  surfaceSeed?: number;
  texture?: string;
  color: string;
}): HTMLCanvasElement {
  const key = `${layer.surface ?? ''}:${layer.surfaceSeed ?? 1}:${layer.texture ?? ''}:${layer.color}`;
  const cached = thumbCache.get(key);
  if (cached) return copyCanvas(cached);
  const size = 64;
  const canvas = el('canvas', { width: String(size), height: String(size) }) as HTMLCanvasElement;
  const ctx = canvas.getContext('2d')!;
  const tint = new THREE.Color(layer.color);
  if (layer.surface) {
    const px = surfacePixels(layer.surface, layer.surfaceSeed ?? 1, size);
    const img = ctx.createImageData(size, size);
    // 和地形一樣：貼圖 × 顏色 ÷ 平均（在線性色彩空間）
    const avg = surfaceAverage(layer.surface, layer.surfaceSeed ?? 1).linear;
    const lin = new THREE.Color();
    for (let i = 0; i < px.length; i += 4) {
      lin.setRGB(px[i] / 255, px[i + 1] / 255, px[i + 2] / 255, THREE.SRGBColorSpace);
      lin.setRGB(
        (lin.r * tint.r) / Math.max(avg[0], 1e-3),
        (lin.g * tint.g) / Math.max(avg[1], 1e-3),
        (lin.b * tint.b) / Math.max(avg[2], 1e-3),
      );
      lin.getRGB(lin, THREE.SRGBColorSpace);
      img.data[i] = lin.r * 255;
      img.data[i + 1] = lin.g * 255;
      img.data[i + 2] = lin.b * 255;
      img.data[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  } else if (layer.texture) {
    ctx.fillStyle = layer.color;
    ctx.fillRect(0, 0, size, size);
    const img = new Image();
    img.onload = () => {
      ctx.drawImage(img, 0, 0, size, size);
      ctx.globalCompositeOperation = 'multiply';
      ctx.fillStyle = layer.color;
      ctx.fillRect(0, 0, size, size);
      ctx.globalCompositeOperation = 'source-over';
    };
    img.src = layer.texture;
  } else {
    const px = surfacePixels('plain', layer.surfaceSeed ?? 1, size);
    const img = ctx.createImageData(size, size);
    for (let i = 0; i < px.length; i += 4) {
      img.data[i] = px[i] * tint.r;
      img.data[i + 1] = px[i + 1] * tint.g;
      img.data[i + 2] = px[i + 2] * tint.b;
      img.data[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  }
  if (layer.surface || !layer.texture) thumbCache.set(key, copyCanvas(canvas));
  return canvas;
}

function copyCanvas(src: HTMLCanvasElement): HTMLCanvasElement {
  const c = el('canvas', { width: String(src.width), height: String(src.height) }) as HTMLCanvasElement;
  c.getContext('2d')!.drawImage(src, 0, 0);
  return c;
}

/** 現在打開設定（ⓘ）的那一層（-1：沒有） */
let detailLayer = -1;
/** 新增的選單開著 */
let addMenuOpen = false;

function renderLayers(): void {
  const box = $('layers');
  box.replaceChildren();
  $('layerDetail').replaceChildren();
  if (!file) return;
  const grid = el('div', { class: 'surf-grid' });
  file.layers.forEach((layer, i) => {
    const tile = el('div', {
      class: `surf${i === paintLayer ? ' active' : ''}`,
      title: `${layer.name}：點一下畫這一層`,
    });
    tile.append(layerThumb(layer), el('span', { class: 'nm' }, layer.name));
    tile.onclick = () => selectLayer(i);
    const del = el('button', { class: 'x', title: '刪除這一層（畫的地方換成第一層）' }, '✕') as HTMLButtonElement;
    del.disabled = file!.layers.length <= 1;
    del.onclick = (e) => {
      e.stopPropagation();
      removeLayer(i);
    };
    const info = el('button', { class: 'i', title: '調整這一層' }, 'i') as HTMLButtonElement;
    info.onclick = (e) => {
      e.stopPropagation();
      detailLayer = detailLayer === i ? -1 : i;
      addMenuOpen = false;
      renderLayers();
    };
    tile.append(del, info);
    grid.append(tile);
  });
  if (file.layers.length < MAX_TERRAIN_LAYERS) {
    const add = el('div', { class: 'surf add', title: '新增一層地表' }, '＋');
    add.onclick = () => {
      addMenuOpen = !addMenuOpen;
      detailLayer = -1;
      renderLayers();
    };
    grid.append(add);
  }
  box.append(grid);
  if (addMenuOpen) box.append(addMenu());
  if (detailLayer >= 0 && detailLayer < file.layers.length) $('layerDetail').append(layerDetail(detailLayer));
}

/** 新增的選單：程式產生的地表、只用顏色 */
function addMenu(): HTMLElement {
  const menu = el('div', { class: 'surf-menu' });
  for (const kind of SURFACE_KINDS) {
    const b = el(
      'button',
      { title: `新增「${SURFACES[kind].label}」` },
      layerThumb({ surface: kind, color: surfaceAverage(kind).hex }),
      SURFACES[kind].label,
    );
    b.onclick = () => addLayer(kind);
    menu.append(b);
  }
  const plain = el(
    'button',
    { title: '只用顏色（或之後選專案的圖片）' },
    layerThumb({ color: '#808080' }),
    '純色／圖片',
  );
  plain.onclick = () => addLayer();
  menu.append(plain);
  return menu;
}

/** 一層的設定（ⓘ）：名稱、地表或圖片、種子、顏色、重複、交界 */
function layerDetail(i: number): HTMLElement {
  const layer = file!.layers[i];
  const box = el('div', { class: 'surf-detail' });
  const name = el('input', { class: 'surf-name', value: layer.name, title: '名稱' }) as HTMLInputElement;
  name.onchange = () => {
    pushUndo();
    layer.name = name.value.trim() || `第 ${i + 1} 層`;
    renderTools();
    renderLayers();
    renderRules();
  };
  const source = el('select', { title: '程式產生的地表，或專案 public 裡的圖' }) as HTMLSelectElement;
  for (const kind of SURFACE_KINDS)
    source.append(el('option', { value: `surface:${kind}` }, `地表：${SURFACES[kind].label}`));
  source.append(el('option', { value: '' }, '只用顏色（雜訊）'));
  const options = layer.texture && !textures.includes(layer.texture) ? [...textures, layer.texture] : textures;
  for (const t of options) source.append(el('option', { value: `texture:${t}` }, `圖片：${t}`));
  source.value = layer.surface ? `surface:${layer.surface}` : layer.texture ? `texture:${layer.texture}` : '';
  source.onchange = () => {
    pushUndo();
    const [k, v] = source.value.split(/:(.*)/);
    delete layer.surface;
    delete layer.texture;
    if (k === 'surface') {
      layer.surface = v as SurfaceKind;
      layer.tile = SURFACES[layer.surface].tile;
      layer.color = surfaceAverage(layer.surface).hex;
    } else if (k === 'texture') layer.texture = v;
    view.rebuild();
    renderAll();
  };
  const row = (label: string, ...children: (Node | string)[]) =>
    el('div', { class: 'row' }, el('label', {}, label), el('div', { class: 'pair' }, ...children));
  const seed = el('input', {
    type: 'number',
    min: '0',
    step: '1',
    value: String(layer.surfaceSeed ?? 1),
    title: '換一個數字就是另一張地表貼圖',
  }) as HTMLInputElement;
  const setSeed = (v: number) => {
    pushUndo();
    layer.surfaceSeed = Math.max(0, Math.floor(v));
    view.rebuild();
    renderLayers();
  };
  seed.onchange = () => setSeed(Number(seed.value) || 0);
  const dice = el('button', { title: '隨機換一張' }, '🎲') as HTMLButtonElement;
  dice.onclick = () => setSeed(Math.floor(Math.random() * 10000));
  seed.disabled = dice.disabled = !layer.surface;
  let before: Snapshot | null = null;
  const color = colorWheel({
    value: layer.color,
    title: layer.surface ? '地表的顏色（貼圖的明暗細節保留）' : '顏色（乘上貼圖）',
    onInput: (hex) => {
      before ??= snapshot();
      layer.color = hex;
      view.setLayerColor(i, hex);
    },
    onChange: (hex) => {
      before ??= snapshot();
      layer.color = hex;
      view.setLayerColor(i, hex);
      pushUndo(before);
      before = null;
      // 只換縮圖（重畫整個面板會關掉色盤）
      $('layers').querySelectorAll('.surf')[i]?.querySelector('canvas')?.replaceWith(layerThumb(layer));
      renderTools();
    },
  });
  const reset = el('button', { title: '恢復地表原本的顏色' }, '↺') as HTMLButtonElement;
  reset.disabled = !layer.surface;
  reset.onclick = () => {
    if (!layer.surface) return;
    pushUndo();
    layer.color = surfaceAverage(layer.surface, layer.surfaceSeed ?? 1).hex;
    view.setLayerColor(i, layer.color);
    renderLayers();
    renderTools();
  };
  const tile = el('input', {
    type: 'number',
    min: '0.1',
    step: '1',
    value: String(layer.tile),
    title: '貼圖在整塊地形上重複幾次',
  }) as HTMLInputElement;
  tile.onchange = () => {
    const v = Number(tile.value);
    if (!(v > 0)) return renderLayers();
    pushUndo();
    layer.tile = v;
    view.setLayerTile(i, v);
  };
  const blend = el('input', {
    type: 'range',
    min: '0',
    max: '1',
    step: '0.05',
    value: String(layer.heightBlend ?? DEFAULT_HEIGHT_BLEND),
    title: '交界依表面的高低交錯的程度（0：平平地淡入淡出）',
  }) as HTMLInputElement;
  const blendVal = el('span', { class: 'val' }, (layer.heightBlend ?? DEFAULT_HEIGHT_BLEND).toFixed(2));
  blend.oninput = () => (blendVal.textContent = Number(blend.value).toFixed(2));
  blend.onchange = () => {
    pushUndo();
    layer.heightBlend = Number(blend.value);
    view.rebuild();
  };
  box.append(
    row('名稱', name),
    row('來源', source),
    row('種子', seed, dice),
    row('顏色', color, reset),
    row('重複', tile),
    row('交界', blend, blendVal),
  );
  return box;
}

function addLayer(surface?: SurfaceKind): void {
  if (!file || !data || file.layers.length >= MAX_TERRAIN_LAYERS) return;
  pushUndo();
  const i = file.layers.length;
  layoutChanged('layers', { add: true });
  file.layers.push(
    surface
      ? { name: SURFACES[surface].label, color: surfaceAverage(surface).hex, tile: SURFACES[surface].tile, surface }
      : { name: LAYER_NAMES[i] ?? `第 ${i + 1} 層`, color: LAYER_COLORS[i] ?? '#888888', tile: 20 },
  );
  // 第 5 層起：權重放在第二張貼圖混合（和第一張一樣大，一開始全部是 0）
  if (file.layers.length > 4 && !data.splat2)
    data.splat2 = new ChannelMap(data.splat.width, data.splat.height, file.size[0], file.size[1]);
  addMenuOpen = false;
  view.rebuild();
  renderAll();
  selectLayer(i);
}

function removeLayer(i: number): void {
  if (!file || !data || file.layers.length <= 1) return;
  pushUndo();
  layoutChanged('layers', { remove: i });
  file.layers.splice(i, 1);
  // 貼圖混合：這一層的權重給第一層（刪的是第一層時給新的第一層），後面的層往前移（8 層時跨兩張）
  const d = data.splat.data;
  const d2 = data.splat2?.data ?? null;
  for (let p = 0; p < d.length; p += 4) {
    const w = [d[p], d[p + 1], d[p + 2], d[p + 3], ...(d2 ? [d2[p], d2[p + 1], d2[p + 2], d2[p + 3]] : [0, 0, 0, 0])];
    const removed = w.splice(i, 1)[0];
    w.push(0);
    w[0] += removed;
    for (let k = 0; k < 4; k++) {
      d[p + k] = w[k];
      if (d2) d2[p + k] = w[k + 4];
    }
  }
  if (file.layers.length <= 4) data.splat2 = null;
  // 跟著貼圖層長的植被：刪掉的層改回畫的密度，後面的層號減一
  for (const f of file.foliage) {
    const l = f.rules?.layer;
    if (l === undefined) continue;
    if (l === i) {
      delete f.rules!.layer;
      if (!Object.keys(f.rules!).length) delete f.rules;
    } else if (l > i) f.rules!.layer = l - 1;
  }
  // 路與河的路面層：刪掉的層不畫，後面的層號減一
  for (const path of file.paths ?? []) {
    if (path.layer === undefined) continue;
    if (path.layer === i) delete path.layer;
    else if (path.layer > i) path.layer--;
  }
  // 規則：刪掉指向這一層的，後面的層號減一
  file.autoPaint = file.autoPaint
    .filter((r) => r.layer !== i)
    .map((r) => ({ ...r, layer: r.layer > i ? r.layer - 1 : r.layer }));
  paintLayer = Math.min(paintLayer, file.layers.length - 1);
  view.rebuild();
  renderAll();
}

function renderRules(): void {
  const box = $('rules');
  box.replaceChildren();
  if (!file) return;
  if (!file.autoPaint.length) box.append(el('p', { class: 'hint' }, '還沒有規則：全部是第一層。'));
  file.autoPaint.forEach((rule, i) => {
    const layer = el('select', { title: '畫哪一層' }) as HTMLSelectElement;
    file!.layers.forEach((l, k) => layer.append(el('option', { value: String(k) }, `${k + 1}. ${l.name}`)));
    layer.value = String(rule.layer);
    layer.onchange = () => edit(() => (rule.layer = Number(layer.value)));
    const del = el('button', { class: 'del ghost', title: '刪除這條規則' }, '✕') as HTMLButtonElement;
    del.onclick = () => edit(() => file!.autoPaint.splice(i, 1), true);
    const up = el(
      'button',
      { class: 'del ghost', title: '往前移（先套用，會被後面的蓋過）' },
      '↑',
    ) as HTMLButtonElement;
    up.disabled = i === 0;
    up.onclick = () =>
      edit(() => {
        const list = file!.autoPaint;
        [list[i - 1], list[i]] = [list[i], list[i - 1]];
      }, true);
    const range = (key: 'height' | 'slope', label: string, unit: string, def: [number, number]) => {
      const on = el('input', { type: 'checkbox', title: `限制${label}` }) as HTMLInputElement;
      on.checked = !!rule[key];
      const lo = el('input', { type: 'number', step: '0.5', title: `${label}最小（${unit}）` }) as HTMLInputElement;
      const hi = el('input', { type: 'number', step: '0.5', title: `${label}最大（${unit}）` }) as HTMLInputElement;
      const cur = rule[key] ?? def;
      lo.value = String(cur[0]);
      hi.value = String(cur[1]);
      lo.disabled = hi.disabled = !on.checked;
      const apply = () =>
        edit(() => {
          if (!on.checked) delete rule[key];
          else {
            const a = Number(lo.value);
            const b = Number(hi.value);
            rule[key] = [Math.min(a, b), Math.max(a, b)];
          }
        }, true);
      on.onchange = apply;
      lo.onchange = hi.onchange = apply;
      return el('div', { class: 'rng' }, el('label', {}, on, label), lo, hi);
    };
    const blend = el('input', {
      type: 'number',
      min: '0',
      step: '0.5',
      value: String(rule.blend ?? 2),
      title: '邊緣漸變的寬度（高度用公尺、坡度用度）',
    }) as HTMLInputElement;
    blend.onchange = () => edit(() => (rule.blend = Math.max(0, Number(blend.value) || 0)));
    const amount = el('input', {
      type: 'number',
      min: '0',
      max: '1',
      step: '0.1',
      value: String(rule.amount ?? 1),
      title: '強度（0～1）',
    }) as HTMLInputElement;
    amount.onchange = () => edit(() => (rule.amount = Math.max(0, Math.min(1, Number(amount.value) || 0))));
    box.append(
      el(
        'div',
        { class: 'rule' },
        el('div', { class: 'top' }, el('span', {}, `${i + 1}.`), layer, up, del),
        range('height', '高度', '公尺', [10, 100]),
        range('slope', '坡度', '度', [30, 90]),
        el('div', { class: 'rng' }, el('span', {}, '漸變'), blend, amount),
      ),
    );
  });
}

/** 改設定：記錄復原；structure 為 true 時重畫規則清單 */
function edit(fn: () => unknown, structure = false): void {
  pushUndo();
  fn();
  if (structure) renderRules();
}

function addRule(): void {
  if (!file) return;
  edit(() => file!.autoPaint.push({ layer: Math.min(1, file!.layers.length - 1), slope: [30, 90], blend: 6 }), true);
}

function applyAutoPaint(): void {
  if (!file || !data) return;
  pushUndo();
  autoPaint(data.heights, data.splat, file.autoPaint as TerrainAutoPaintRule[], data.splat2 ?? null);
  view.refresh(null);
}

function renderCode(): void {
  if (tiled) {
    $('codeBox').textContent = [
      '// 很大的地圖：依攝影機的位置載入附近的區塊',
      "import { TerrainStreamer } from '@engine/terrain';",
      `world.spawn(Transform, TerrainStreamer.with({ src: 'terrain/${tiled.base}.tiles.json', loadDistance: ${Math.round(tiled.tileSize[0])} }));`,
    ].join('\n');
    return;
  }
  const src = fileName ? `terrain/${fileName}` : 'terrain/名稱.terrain.json';
  $('codeBox').textContent = [
    '// engine.ts 加上 TerrainPlugin（放在 RenderPlugin 之後）：',
    "// import { TerrainPlugin } from '@engine/terrain';",
    '// export const terrainPlugin = use(new TerrainPlugin());',
    '',
    '// 場景檔：',
    `// <Entity id="ground"><Transform/><Terrain src="${src}"/></Entity>`,
    '',
    "import { Terrain, terrain } from '@engine/terrain';",
    `const ground = world.spawn(Transform, Terrain.with({ src: '${src}' }));`,
    '// 角色放在地面上',
    'const y = terrain.heightAt(world, ground, x, z);',
    ...(prefs.get('lighting').on && prefs.get('lighting').realistic
      ? [
          '',
          '// 真實光影（光線預覽的設定；也可以按「加到遊戲場景…」寫進場景檔）：',
          `// <Settings><environment ${Object.entries(environmentFromLighting())
            .map(([k, v]) => `${k}="${v}"`)
            .join(' ')}/></Settings>`,
          "import { setEnvironment } from '@engine/render';",
          `setEnvironment(world, { ${Object.entries(environmentFromLighting())
            .map(([k, v]) => `${k}: ${v}`)
            .join(', ')} });`,
        ]
      : []),
    ...(() => {
      const ao = aoFromLighting();
      if (!ao) return [];
      return [
        '',
        '// AO（環境光遮蔽）：engine.ts 裝後製外掛',
        "// import { PostProcessingPlugin } from '@engine/postfx';",
        `// export const postfx = use(new PostProcessingPlugin({ ao: { enabled: true, radius: ${ao.radius}, intensity: ${ao.intensity} } }));`,
        `// 或場景檔：<Settings><postfx><ao enabled="true" radius="${ao.radius}" intensity="${ao.intensity}"/></postfx></Settings>`,
      ];
    })(),
  ].join('\n');
}

function renderWater(): void {
  const on = $<HTMLInputElement>('waterOn');
  on.disabled = !file;
  on.checked = !!file?.water;
  $('waterBox').hidden = !file?.water;
  const w = file?.water;
  if (!w || !data) return;
  const [lo, hi] = data.heights.range();
  const lv = $<HTMLInputElement>('waterLevel');
  lv.min = String(Math.floor(Math.min(lo, w.level) - 1));
  lv.max = String(Math.ceil(Math.max(hi, w.level) + 1));
  lv.value = String(w.level);
  $<HTMLInputElement>('waterLevelNum').value = w.level.toFixed(1);
  $<HTMLInputElement>('waterColor').value = w.color;
  $<HTMLInputElement>('waterDeep').value = w.deepColor;
  $<HTMLInputElement>('waterDepth').value = String(w.depth);
  $<HTMLInputElement>('waterOpacity').value = String(w.opacity);
  $<HTMLInputElement>('waterWaves').value = String(w.waves);
  $<HTMLInputElement>('waterSwell').value = String(w.swell ?? 0);
  $<HTMLInputElement>('waterExtend').value = String(w.extend ?? 0);
  $<HTMLInputElement>('waterWind').value = String(w.wind ?? 30);
  $('waterWindVal').textContent = `${w.wind ?? 30}°`;
  $<HTMLInputElement>('waterSeed').value = String(w.seed ?? 1);
  $<HTMLInputElement>('waterReflection').value = String(w.reflection ?? 0.6);
  $<HTMLInputElement>('waterSky').value = w.sky ?? '#9cc7f0';
  $<HTMLInputElement>('waterUnder').checked = w.underwater !== false;
}

/** 改水面：live 為 true 時只即時更新水位、顏色（拖拉中），否則記錄復原並重建 */
let waterBefore: Snapshot | null = null;
function editWater(fn: (w: NonNullable<TerrainFile['water']>) => void, live: boolean): void {
  if (!file?.water) return;
  waterBefore ??= snapshot();
  fn(file.water);
  if (live) view.updateWater(file.water);
  else {
    pushUndo(waterBefore);
    waterBefore = null;
    view.rebuild();
    renderWater();
  }
}

function renderAll(): void {
  mapVersion++;
  renderPaths();
  renderOverlay();
  renderBookmarks();
  renderWater();
  renderHeader();
  renderTools();
  renderTerrainInfo();
  renderLayers();
  renderRules();
  renderFoliage();
  renderCode();
  renderHeightLayers();
  renderPresets();
  renderProps();
  renderDecals();
  renderRim();
  renderLakes();
  renderHistory();
}

// ───────── 高度圖層 ─────────

/** 高度圖層（沒有用圖層時 null） */
let heightLayers: HeightLayers | null = null;
/** 這個地形有沒有存過圖層的檔案（沒有圖層時要刪掉它） */
let hadLayerFile = false;

async function loadHeightLayers(name: string, d: TerrainData): Promise<void> {
  hadLayerFile = false;
  // 大地圖只載入一部分時沒有編輯圖層（圖層是整張地圖的）
  if (tiled && tiled.k < tiled.n) return;
  const bytes = await readLayerBytes(layerFileOf(name)).catch(() => null);
  if (fileName !== name || data !== d || !bytes) return;
  hadLayerFile = true;
  heightLayers = HeightLayers.fromBytes(bytes, layerSource(d));
  if (!heightLayers) console.warn(`${name} 的編輯圖層和地形大小不一樣（改過格點數？），沒有載入`);
  renderHeightLayers();
}

/** 目前的圖層（高度圖改了大小時圖層作廢：高度已經是合成的結果） */
function currentHeightLayers(): HeightLayers | null {
  if (heightLayers && data && !heightLayers.fits(data.heights.data)) heightLayers = null;
  return heightLayers;
}

/** 圖層要管的資料：高度、貼圖混合、植被密度 */
function layerSource(d: TerrainData) {
  return {
    heights: d.heights.data,
    splat: d.splat.data,
    splat2: d.splat2?.data ?? null,
    foliage: d.foliage?.data ?? null,
    foliage2: d.foliage2?.data ?? null,
  };
}

/**
 * 圖層的操作：先把畫過的修改收進目前的圖層，做完重新合成
 * @param fn 操作
 * @param recompose 會改變合成的結果（開關、不透明度、刪除…）：清掉復原紀錄
 */
function layerOp(fn: (l: HeightLayers) => void, recompose = true): void {
  if (!data) return;
  // 圖層的操作也能復原（紀錄裡有那時候的圖層與資料）
  pushUndo(snapshot(true));
  let l = currentHeightLayers();
  if (!l) l = heightLayers = new HeightLayers(data.heights.cols, data.heights.rows, layerSource(data));
  l.sync(layerSource(data));
  fn(l);
  if (recompose) {
    l.apply(layerSource(data));
    view.refresh();
    view.refreshFoliage();
  }
  if (!l.layers.length) heightLayers = null;
  markDirty();
  renderHeightLayers();
}

function renderHeightLayers(): void {
  const box = $('heightLayers');
  box.replaceChildren();
  const l = currentHeightLayers();
  $<HTMLButtonElement>('addHeightLayerBtn').disabled = !data;
  $<HTMLButtonElement>('mergeHeightLayersBtn').disabled = !l?.layers.length;
  if (!l?.layers.length) {
    box.append(el('p', { class: 'hint' }, '沒有圖層：高度、貼圖、植被直接畫在地形上。'));
    return;
  }
  const row = (i: number) => {
    const layer = l.layers[i];
    const radio = el('input', { type: 'radio', name: 'heightLayer', title: '畫在這一層' }) as HTMLInputElement;
    radio.checked = l.active === i;
    radio.onchange = () => layerOp((h) => (h.active = i), false);
    if (!layer) {
      return el('div', { class: `hl${l.active === -1 ? ' on' : ''}` }, radio, el('span', {}), el('span', {}, '底圖'));
    }
    const used = HeightLayers.channelsOf(layer);
    const tag = { heights: '高', splat: '貼', splat2: '貼', foliage: '植', foliage2: '植' } as const;
    const usedText = [...new Set(used.map((c) => tag[c]))].join('');
    const vis = el('input', { type: 'checkbox', title: '顯示' }) as HTMLInputElement;
    vis.checked = layer.visible;
    vis.onchange = () => layerOp((h) => (h.layers[i].visible = vis.checked));
    const name = el('input', {
      class: 'name',
      value: layer.name,
      title: `名稱${usedText ? `（改過：${used.map((c) => ({ heights: '高度', splat: '貼圖', splat2: '貼圖 5～8', foliage: '植被', foliage2: '植被 5～8' })[c]).join('、')}）` : ''}`,
    }) as HTMLInputElement;
    name.onchange = () => layerOp((h) => (h.layers[i].name = name.value.trim() || layer.name), false);
    const opacity = el('input', {
      type: 'range',
      min: '0',
      max: '1',
      step: '0.05',
      value: String(layer.opacity),
      title: '不透明度（0：沒有效果，1：完整）',
    }) as HTMLInputElement;
    opacity.onchange = () => layerOp((h) => (h.layers[i].opacity = Number(opacity.value)));
    const btn = (text: string, title: string, fn: (h: HeightLayers) => void, recompose = true) => {
      const b = el('button', { class: 'ghost', title }, text) as HTMLButtonElement;
      b.onclick = () => layerOp(fn, recompose);
      return b;
    };
    return el(
      'div',
      { class: `hl${l.active === i ? ' on' : ''}` },
      radio,
      vis,
      name,
      opacity,
      btn('↑', '往上移（後畫）', (h) => h.move(i, 1), false),
      btn('↓', '往下移', (h) => h.move(i, -1), false),
      btn('⤓', '合併到底圖', (h) => h.merge(i)),
      btn('✕', '刪除這一層（它的修改都不見）', (h) => h.remove(i)),
    );
  };
  // 上面是最後畫的
  for (let i = l.layers.length - 1; i >= 0; i--) box.append(row(i));
  box.append(row(-1));
}

$('addHeightLayerBtn').onclick = () => layerOp((h) => h.add(`圖層 ${h.layers.length + 1}`), false);
$('mergeHeightLayersBtn').onclick = async () => {
  if (!(await showConfirm('所有顯示中的圖層合併到底圖？（隱藏的圖層會被丟掉；可以復原）', { ok: '合併' }))) return;
  layerOp((h) => {
    h.merge();
  });
};

// ───────── 切成區塊（很大的地圖） ─────────

$('splitBtn').onclick = async () => {
  if (!file || !data || !fileName) return;
  if (tiled) {
    await showAlert(`這已經是切成 ${tiled.n}×${tiled.n} 塊的大地圖：存檔時自動存回每一塊`);
    return;
  }
  const cells = data.heights.cols - 1;
  const options = [2, 3, 4, 6, 8, 16].filter((n) => cells % n === 0 && (data!.heights.rows - 1) % n === 0);
  if (!options.length) {
    await showAlert(`格點數 ${data.heights.cols}×${data.heights.rows} 不能平均切開（每邊的格數要能被 2、4… 整除）`);
    return;
  }
  const base = terrainNameOf(fileName);
  const input = await showPrompt(
    `把「${base}」切成 N×N 塊（可以是 ${options.join('、')}），存成 ${base}_<欄>_<列>.terrain.json 與 ${base}.tiles.json。原本的地形不會改。`,
    String(options.includes(4) ? 4 : options[0]),
    {
      title: '切成區塊',
      validate: (v) => (options.includes(Number(v)) ? null : `請輸入 ${options.join('、')}`),
    },
  );
  if (input === null) return;
  const n = Number(input);
  try {
    const tiles = await writeTiles(base, n, [0, 0]);
    await refreshFileList();
    await showAlert(
      `存好了 ${tiles.tiles.length} 塊與 terrain/${base}.tiles.json（檔案選單裡的「${base}（大地圖）」可以直接整張打開來改）。遊戲裡：\nworld.spawn(Transform, TerrainStreamer.with({ src: 'terrain/${base}.tiles.json', loadDistance: ${Math.round(Math.max(...tiles.tileSize))} }));`,
    );
  } catch (e) {
    await showAlert(`切成區塊失敗：${(e as Error).message}`);
  }
};

/**
 * 現在的地形切成 n × n 塊存起來（<base>_<欄>_<列>.terrain.json 與 <base>.tiles.json）
 * @param center 整張地圖的中心在世界的哪裡
 */
async function writeTiles(base: string, n: number, center: [number, number]): Promise<TerrainTiles> {
  const d = data!;
  const f = file!;
  currentHeightLayers()?.sync(layerSource(d));
  f.height = fitHeightRange(d.heights, f.height);
  d.file = f;
  const pieces = splitTerrainData(d, n);
  const tiles: TerrainTiles = {
    format: 'hero-terrain-tiles',
    version: 1,
    tileSize: [f.size[0] / n, f.size[1] / n],
    tiles: [],
  };
  for (const p of pieces) {
    const name = `${base}_${p.i}_${p.j}.terrain.json`;
    await writeTerrain(name, p.data.file, p.data);
    tiles.tiles.push({ file: name, x: p.x + center[0], z: p.z + center[1] });
  }
  await writeTilesManifest(base, stringifyTerrainTiles(tiles));
  return tiles;
}

// ───────── 切成區塊的大地圖：整張打開來改 ─────────

/** 大地圖在檔案選單裡的值：'tiles:<名稱>' */
const TILED = 'tiles:';
/**
 * 正在改的大地圖（打開的是一般的地形時 null）：n × n 塊，現在載入的是從 (i0, j0) 開始的 k × k 塊（視窗）。
 * 改過的區塊放在 cache（換視窗時先切開放回去），存檔時只寫回和載入時不一樣的區塊
 */
let tiled: {
  base: string;
  n: number;
  k: number;
  i0: number;
  j0: number;
  slots: TileSlot[];
  tileSize: [number, number];
  /** 'i_j' → 區塊的資料（讀過的、改過的） */
  cache: Map<string, TerrainData>;
  /** 'i_j' → 讀進來（或上次存檔）時的指紋 */
  orig: Map<string, string>;
  /** 'i_j' → 現在的指紋（視窗裡的區塊，停下來一下才算；小地圖、區塊格子標出改過的） */
  marks: Map<string, string>;
  /** 打開時的整體設定（貼圖層、植被種類…；改了要套到每一塊） */
  global: string;
  /** 現在的貼圖層、植被種類的排列（每一層、每一種的編號；只載入一部分時增減了，沒載入的區塊照它換） */
  layout: TileLayout;
  /** 檔案裡的區塊的排列（打開時、上次存檔時的） */
  diskLayout: TileLayout;
  /** 'i_j' → 快取裡的區塊現在的排列 */
  layouts: Map<string, TileLayout>;
  /** 下一個新的編號 */
  nextId: number;
} | null = null;

/**
 * 只載入一部分時，河的水面、橋面要用整張地圖的高度算：視窗裡讀視窗的高度，外面讀那一塊區塊的
 * （先讀進河、橋經過的區塊）。座標是視窗的區域座標
 */
async function worldGround(): Promise<Pick<Heightmap, 'sample'>> {
  const t = tiled!;
  const hm = data!.heights;
  const [tw, th] = t.tileSize;
  const inWin = t.slots.filter((s) => s.i >= t.i0 && s.i < t.i0 + t.k && s.j >= t.j0 && s.j < t.j0 + t.k);
  // 視窗的中心（世界座標）：視窗的區域座標 + 中心 = 世界座標
  const wx = inWin.reduce((a, s) => a + s.x, 0) / inWin.length;
  const wz = inWin.reduce((a, s) => a + s.z, 0) / inWin.length;
  const paths = (file?.paths ?? []).filter((p) => p.kind === 'river' || p.bridge);
  const need = new Set<string>();
  for (const p of paths) {
    const pad = p.width + (p.falloff ?? p.width / 2) + 4;
    const xs = p.points.map((q) => q[0] + wx);
    const zs = p.points.map((q) => q[1] + wz);
    for (const s of t.slots)
      if (
        Math.max(...xs) + pad >= s.x - tw / 2 &&
        Math.min(...xs) - pad <= s.x + tw / 2 &&
        Math.max(...zs) + pad >= s.z - th / 2 &&
        Math.min(...zs) - pad <= s.z + th / 2
      )
        need.add(tileKey(s.i, s.j));
  }
  for (const key of need) {
    const [i, j] = key.split('_').map(Number);
    await loadTile(i, j);
  }
  return {
    sample(x: number, z: number): number {
      if (Math.abs(x) <= hm.sizeX / 2 && Math.abs(z) <= hm.sizeZ / 2) return hm.sample(x, z);
      const gx = x + wx;
      const gz = z + wz;
      const s = t.slots.find((q) => Math.abs(gx - q.x) <= tw / 2 && Math.abs(gz - q.z) <= th / 2);
      const d = s && t.cache.get(tileKey(s.i, s.j));
      return d ? d.heights.sample(gx - s.x, gz - s.z) : hm.sample(x, z);
    },
  };
}

/** 增減了貼圖層或植被種類：記下新的排列（大地圖用） */
function layoutChanged(kind: 'layers' | 'foliage', op: { add: true } | { remove: number }): void {
  const t = tiled;
  if (!t) return;
  const ids = [...t.layout[kind]];
  if ('add' in op) ids.push(t.nextId++);
  else ids.splice(op.remove, 1);
  t.layout = { ...t.layout, [kind]: ids };
}

/** 一塊區塊（換成現在的貼圖層、植被種類的排列） */
async function tileAt(i: number, j: number): Promise<TerrainData | null> {
  const t = tiled;
  const d = await loadTile(i, j);
  if (!t || !d || !file) return d;
  const key = tileKey(i, j);
  const had = t.layouts.get(key) ?? t.diskLayout;
  if (!sameLayout(had, t.layout)) {
    remapTile(d, had, t.layout, file.layers, file.foliage);
    t.layouts.set(key, t.layout);
  }
  return d;
}

const tileKey = (i: number, j: number) => `${i}_${j}`;

/** 每一塊共用的設定（貼圖層、自動上色、植被種類、水面） */
function globalSig(f: TerrainFile): string {
  return JSON.stringify({
    layers: f.layers,
    autoPaint: f.autoPaint,
    foliage: f.foliage.map((x) => ({ ...x, placed: undefined })),
    water: f.water,
    holeRim: f.holeRim,
  });
}

/** 讀一塊（讀過就用讀過的） */
async function loadTile(i: number, j: number): Promise<TerrainData | null> {
  const t = tiled;
  if (!t) return null;
  const key = tileKey(i, j);
  const had = t.cache.get(key);
  if (had) return had;
  const slot = t.slots.find((s) => s.i === i && s.j === j);
  if (!slot) return null;
  const d = await readTerrain(slot.file);
  if (tiled !== t) return null;
  if (!t.cache.has(key)) {
    t.cache.set(key, d);
    t.orig.set(key, tileFingerprint(d));
  }
  return t.cache.get(key)!;
}

/** 一次載入幾塊（每邊）：自動時讓合起來每邊最多 1025 格點左右 */
function windowSize(n: number, tileCells: number): number {
  const want = prefs.get('tileWindow');
  if (want > 0) return Math.min(n, want);
  return Math.max(1, Math.min(n, Math.floor(1024 / Math.max(1, tileCells))));
}

/** 打開大地圖：讀攝影機附近的 k × k 塊（地圖不大時全部）、合成一整張 */
async function openTiled(base: string, center?: { i: number; j: number }): Promise<void> {
  const manifest = parseTerrainTiles(await readTilesManifest(base));
  const { n, slots } = tileSlots(manifest);
  tiled = {
    base,
    n,
    k: n,
    i0: 0,
    j0: 0,
    slots,
    tileSize: [manifest.tileSize[0], manifest.tileSize[1]],
    cache: new Map(),
    orig: new Map(),
    marks: new Map(),
    global: '',
    layout: { layers: [], foliage: [] },
    diskLayout: { layers: [], foliage: [] },
    layouts: new Map(),
    nextId: 1000,
  };
  const first = await loadTile(0, 0);
  if (!first || !tiled) return;
  tiled.global = globalSig(first.file);
  tiled.layout = tiled.diskLayout = {
    layers: first.file.layers.map((_, k) => k),
    foliage: first.file.foliage.map((_, k) => k),
  };
  tiled.k = windowSize(n, first.heights.cols - 1);
  const c = center ?? { i: Math.floor(n / 2), j: Math.floor(n / 2) };
  await loadWindow(c.i, c.j);
}

/** 載入以 (ci, cj) 為中心的 k × k 塊、合成一整張來編輯 */
async function loadWindow(ci: number, cj: number): Promise<void> {
  const t = tiled;
  if (!t) return;
  const i0 = Math.max(0, Math.min(t.n - t.k, ci - Math.floor(t.k / 2)));
  const j0 = Math.max(0, Math.min(t.n - t.k, cj - Math.floor(t.k / 2)));
  $('viewMsg').hidden = false;
  $('viewMsg').textContent = `讀取 ${t.k * t.k} 塊…`;
  const pieces: { x: number; z: number; data: TerrainData }[] = [];
  for (let j = j0; j < j0 + t.k; j++)
    for (let i = i0; i < i0 + t.k; i++) {
      const d = await tileAt(i, j);
      const slot = t.slots.find((s) => s.i === i && s.j === j);
      if (!d || !slot) throw new Error(`讀不到第 ${i}、${j} 塊`);
      // 合起來的時候會改到資料：用複本
      pieces.push({ x: slot.x, z: slot.z, data: cloneTile(d) });
    }
  if (tiled !== t) return;
  const merged = mergeTerrainTiles(pieces);
  t.i0 = i0;
  t.j0 = j0;
  // 還有沒存的區塊：維持「沒存」
  const pending = [...t.cache.entries()].some(([key, d]) => tileFingerprint(d) !== t.orig.get(key));
  setTerrain(TILED + t.base, merged.data.file, merged.data, !pending);
  refreshTileMarks();
  renderAll();
  if (t.k < t.n)
    setStatus(
      `大地圖 ${t.n}×${t.n} 塊：現在載入第 ${i0 + 1}～${i0 + t.k} 欄、第 ${j0 + 1}～${j0 + t.k} 列（右邊「地形」的區塊格子點一下換地方；改過的會留著，存檔時一起寫回）`,
      true,
    );
}

/** 區塊資料的複本（合成時不改到快取） */
function cloneTile(d: TerrainData): TerrainData {
  return {
    file: structuredClone(d.file),
    heights: d.heights.clone(),
    splat: d.splat.clone(),
    splat2: d.splat2?.clone() ?? null,
    foliage: d.foliage?.clone() ?? null,
    foliage2: d.foliage2?.clone() ?? null,
    holes: d.holes?.clone() ?? null,
  };
}

/** 現在編輯的這一張切開放回區塊（視窗邊上的區塊與外面相鄰的區塊接起來） */
async function commitWindow(): Promise<void> {
  const t = tiled;
  if (!t || !file || !data) return;
  currentHeightLayers()?.sync(layerSource(data));
  data.file = file;
  const pieces = splitTerrainData(data, t.k, t.k < t.n ? await worldGround() : undefined);
  for (const p of pieces) {
    const key = tileKey(t.i0 + p.i, t.j0 + p.j);
    t.cache.set(key, p.data);
    t.layouts.set(key, t.layout);
  }
  if (t.k === t.n) return;
  // 視窗外面相鄰的區塊：共用的那一排跟著改、edges 重算
  const sides = [
    ['left', -1, 0],
    ['right', 1, 0],
    ['top', 0, -1],
    ['bottom', 0, 1],
  ] as const;
  for (const p of pieces) {
    const i = t.i0 + p.i;
    const j = t.j0 + p.j;
    for (const [side, di, dj] of sides) {
      const ni = i + di;
      const nj = j + dj;
      const inside = ni >= t.i0 && ni < t.i0 + t.k && nj >= t.j0 && nj < t.j0 + t.k;
      if (inside || ni < 0 || nj < 0 || ni >= t.n || nj >= t.n) continue;
      const nd = await tileAt(ni, nj);
      if (nd) stitchTiles(p.data, nd, side);
    }
  }
}

/** 存大地圖：切開放回區塊，只寫回改了的；共用的設定改了時每一塊都要寫 */
async function saveTiles(): Promise<number> {
  const t = tiled!;
  const f = file!;
  await commitWindow();
  // 共用的設定改了：每一塊都換成新的設定（貼圖層、植被種類增減了：照編號換成新的排列）
  const g = globalSig(f);
  if (g !== t.global || !sameLayout(t.diskLayout, t.layout))
    for (const slot of t.slots) {
      const d = await tileAt(slot.i, slot.j);
      if (!d) continue;
      d.file.layers = structuredClone(f.layers);
      d.file.autoPaint = structuredClone(f.autoPaint);
      d.file.foliage = f.foliage.map((def, k) => ({ ...structuredClone(def), placed: d.file.foliage[k]?.placed }));
      for (const def of d.file.foliage) if (!def.placed) delete def.placed;
      if (f.water) d.file.water = structuredClone(f.water);
      else delete d.file.water;
      if (f.holeRim) d.file.holeRim = structuredClone(f.holeRim);
      else delete d.file.holeRim;
    }
  let written = 0;
  for (const [key, d] of t.cache) {
    const fp = tileFingerprint(d);
    if (fp === t.orig.get(key)) continue;
    const [i, j] = key.split('_').map(Number);
    const slot = t.slots.find((s) => s.i === i && s.j === j)!;
    d.file.height = fitHeightRange(d.heights, d.file.height);
    await writeTerrain(slot.file, d.file, d);
    t.orig.set(key, fp);
    written++;
  }
  t.global = g;
  t.diskLayout = t.layout;
  refreshTileMarks();
  return written;
}

/** 視窗裡的區塊改了沒（停下來一下才算；小地圖、區塊格子標出改過的） */
let tileMarkTimer = 0;
function refreshTileMarks(): void {
  clearTimeout(tileMarkTimer);
  tileMarkTimer = window.setTimeout(() => {
    const t = tiled;
    if (!t || !data || !file || view.isStroking) return;
    data.file = file;
    for (const p of splitTerrainData(data, t.k)) {
      const key = tileKey(t.i0 + p.i, t.j0 + p.j);
      // 視窗外面那一邊的 edges：切開時不知道，用區塊原本的（存檔時 stitchTiles 會重算）
      const had = t.cache.get(key)?.file.edges;
      if (had)
        for (const side of ['left', 'right', 'top', 'bottom'] as const)
          if (!p.data.file.edges?.[side] && had[side]) p.data.file.edges = { ...p.data.file.edges, [side]: had[side] };
      t.marks.set(key, tileFingerprint(p.data));
    }
    renderTileGrid();
  }, 800);
}

/** 這一塊和載入時不一樣 */
function tileChanged(i: number, j: number): boolean {
  const t = tiled;
  if (!t) return false;
  const key = tileKey(i, j);
  const inWindow = i >= t.i0 && i < t.i0 + t.k && j >= t.j0 && j < t.j0 + t.k;
  const fp = inWindow ? t.marks.get(key) : t.cache.has(key) ? tileFingerprint(t.cache.get(key)!) : undefined;
  return fp !== undefined && fp !== t.orig.get(key);
}

/** 右邊「地形」的區塊格子：載入的區塊（框起來）、改過的（●）；點一下把視窗移過去 */
function renderTileGrid(): void {
  const box = $('tileBox');
  const t = tiled;
  box.hidden = !t;
  if (!t) return;
  $<HTMLSelectElement>('tileWindowSel').value = String(prefs.get('tileWindow'));
  const grid = $('tileGrid');
  grid.style.gridTemplateColumns = `repeat(${t.n}, minmax(0, 1fr))`;
  grid.replaceChildren();
  for (let j = 0; j < t.n; j++)
    for (let i = 0; i < t.n; i++) {
      const inWindow = i >= t.i0 && i < t.i0 + t.k && j >= t.j0 && j < t.j0 + t.k;
      const changed = tileChanged(i, j);
      const b = el(
        'button',
        {
          class: `tile${inWindow ? ' in' : ''}${changed ? ' changed' : ''}`,
          title: `第 ${i + 1} 欄、第 ${j + 1} 列${changed ? '（改過，還沒存）' : ''}${inWindow ? '（載入中）' : '：點一下把載入的範圍移到這裡'}`,
        },
        changed ? '●' : '',
      );
      b.onclick = () => void moveWindow(i, j);
      grid.append(b);
    }
  const changed = t.slots.filter((s) => tileChanged(s.i, s.j)).length;
  $('tileInfo').textContent = `${t.n}×${t.n} 塊，載入 ${t.k}×${t.k}${changed ? `，改過 ${changed} 塊` : ''}`;
  view.setTileLines(
    Array.from({ length: t.k + 1 }, (_, k) => -file!.size[0] / 2 + (k * file!.size[0]) / t.k),
    Array.from({ length: t.k + 1 }, (_, k) => -file!.size[1] / 2 + (k * file!.size[1]) / t.k),
  );
}

/** 把載入的範圍移到 (i, j) 附近（現在的修改先放回區塊，存檔時一起寫） */
async function moveWindow(i: number, j: number): Promise<void> {
  const t = tiled;
  if (!t || t.k === t.n) return;
  try {
    await commitWindow();
    await loadWindow(i, j);
  } catch (e) {
    await showAlert(`換區塊失敗：${(e as Error).message}`);
  }
}

$<HTMLSelectElement>('tileWindowSel').onchange = async (e) => {
  prefs.set('tileWindow', Number((e.target as HTMLSelectElement).value));
  const t = tiled;
  if (!t) return;
  try {
    await commitWindow();
    const first = await loadTile(0, 0);
    t.k = windowSize(t.n, (first?.heights.cols ?? 2) - 1);
    await loadWindow(t.i0 + Math.floor(t.k / 2), t.j0 + Math.floor(t.k / 2));
  } catch (err) {
    await showAlert(`換範圍失敗：${(err as Error).message}`);
  }
};

/** 顯示用的名稱 */
function displayName(name: string): string {
  return name.startsWith(TILED) ? `${name.slice(TILED.length)}（大地圖）` : terrainNameOf(name);
}

/** 編輯圖層的檔案（大地圖：<名稱>_tiles.layers.bin） */
function layerFileOf(name: string): string {
  return name.startsWith(TILED) ? `${name.slice(TILED.length)}_tiles.terrain.json` : name;
}

// ───────── 植被 ─────────

const SHAPE_NAMES: [TerrainFoliageShape, string][] = FOLIAGE_SHAPE_KINDS.map((k) => [k, FOLIAGE_SHAPES[k].label]);

function renderFoliageCounts(): void {
  if (prefs.get('colliders')) view.updateColliders();
  const counts = view.foliageCounts();
  document.querySelectorAll<HTMLElement>('#foliage .count').forEach((c, i) => {
    c.textContent = `${(counts[i] ?? 0).toLocaleString()} 棵`;
  });
}

/** 改植被的設定：記錄復原、重建植被 */
function editFoliage(fn: () => unknown, rerender = false): void {
  pushUndo();
  fn();
  view.refreshFoliage();
  if (rerender) {
    renderFoliage();
    renderTools();
  } else renderFoliageCounts();
}

function renderFoliage(): void {
  const box = $('foliage');
  box.replaceChildren();
  if (!file) return;
  file.foliage.forEach((def, i) => {
    const radio = el('input', { type: 'radio', name: 'paintFoliage', title: '在植被模式畫這一種' });
    radio.checked = i === paintFoliage && prefs.get('mode') === 'foliage';
    radio.onchange = () => selectFoliage(i);
    const name = el('input', { class: 'name', value: def.name, title: '名稱' });
    name.onchange = () => editFoliage(() => (def.name = name.value.trim() || `植被 ${i + 1}`), true);
    const del = el('button', { class: 'del ghost', title: '刪除這一種（連同畫的密度）' }, '✕');
    del.onclick = () => removeFoliage(i);
    const count = el('span', { class: 'count' });

    // 形狀或模型
    const kind = el('select', { title: '內建的形狀，或專案裡的模型（.glb）' });
    for (const [v, label] of SHAPE_NAMES) kind.append(el('option', { value: `shape:${v}` }, label));
    const list = def.model && !models.includes(def.model) ? [...models, def.model] : models;
    for (const m of list) kind.append(el('option', { value: `model:${m}` }, m));
    kind.value = def.model ? `model:${def.model}` : `shape:${def.shape ?? 'tree'}`;
    kind.onchange = () =>
      editFoliage(() => {
        const [k, v] = kind.value.split(/:(.*)/);
        if (k === 'model') {
          def.model = v;
          delete def.shape;
          delete def.color;
        } else {
          delete def.model;
          def.shape = v as TerrainFoliageShape;
          delete def.color;
          def.params = foliageShapeParams(def.shape);
        }
      }, true);
    const color = el('input', {
      type: 'color',
      value: String(def.params?.color ?? def.color ?? FOLIAGE_SHAPE_COLORS[def.shape ?? 'tree']),
      title: '主要的顏色（內建的形狀；其他參數按「外觀」在物件庫調）',
    });
    color.disabled = !!def.model;
    color.onchange = () =>
      editFoliage(() => {
        delete def.color;
        def.params = { ...def.params, color: color.value };
      });
    const look = el(
      'button',
      { class: 'ghost', title: '在物件庫打開這一種的形狀、參數、種子（調好後按「套用」）' },
      '外觀',
    );
    look.disabled = !!def.model;
    look.onclick = () => {
      selectFoliage(i);
      library.load(itemOf(def));
    };

    const num = (value: number, attrs: Record<string, string>, apply: (v: number) => void) => {
      const input = el('input', { type: 'number', value: String(value), ...attrs });
      input.onchange = () => {
        const v = Number(input.value);
        if (!Number.isFinite(v)) return renderFoliage();
        editFoliage(() => apply(v));
      };
      return input;
    };
    const density = num(
      def.density,
      { min: '0', step: '1', title: '密度畫滿時，每 100 平方公尺幾棵' },
      (v) => (def.density = Math.max(0, v)),
    );
    const seed = num(
      def.seed,
      { min: '0', step: '1', title: '種子：換一個數字，位置就不同' },
      (v) => (def.seed = Math.max(0, Math.floor(v))),
    );
    const smin = num(
      def.scale[0],
      { min: '0.05', step: '0.1', title: '最小的大小（倍率）' },
      (v) => (def.scale = [Math.max(0.05, Math.min(v, def.scale[1])), def.scale[1]]),
    );
    const smax = num(
      def.scale[1],
      { min: '0.05', step: '0.1', title: '最大的大小（倍率）' },
      (v) => (def.scale = [def.scale[0], Math.max(def.scale[0], v)]),
    );
    const align = num(
      def.align,
      { min: '0', max: '1', step: '0.1', title: '貼齊地面：0 一直朝上，1 跟著地面傾斜' },
      (v) => (def.align = Math.max(0, Math.min(1, v))),
    );
    const slope = num(
      def.maxSlope,
      { min: '0', max: '90', step: '1', title: '最大坡度（度）：比這個陡的地方不長' },
      (v) => (def.maxSlope = Math.max(0, Math.min(90, v))),
    );
    const hOn = el('input', { type: 'checkbox', title: '限制高度範圍' });
    hOn.checked = !!def.height;
    const [hl, hh] = def.height ?? [0, 100];
    const hmin = num(
      hl,
      { step: '0.5', title: '最低（公尺）' },
      (v) => (def.height = [Math.min(v, def.height?.[1] ?? v), def.height?.[1] ?? 100]),
    );
    const hmax = num(
      hh,
      { step: '0.5', title: '最高（公尺）' },
      (v) => (def.height = [def.height?.[0] ?? 0, Math.max(v, def.height?.[0] ?? v)]),
    );
    hmin.disabled = hmax.disabled = !hOn.checked;
    hOn.onchange = () =>
      editFoliage(() => {
        if (hOn.checked) def.height = [Number(hmin.value), Math.max(Number(hmin.value), Number(hmax.value))];
        else delete def.height;
      }, true);
    const distance = num(def.distance ?? 0, { min: '0', step: '10', title: '多遠以內才畫（公尺；0 一直畫）' }, (v) => {
      if (v > 0) def.distance = v;
      else delete def.distance;
    });
    const impostor = num(
      def.impostor ?? 0,
      {
        min: '0',
        step: '10',
        title: '多遠以外換成兩片交叉的圖（遠景，公尺；0 不換）。樹、石頭三角形多時用，要比顯示距離小',
      },
      (v) => {
        if (v > 0) def.impostor = v;
        else delete def.impostor;
      },
    );
    const check = (label: string, title: string, value: boolean, apply: (v: boolean) => void) => {
      const c = el('input', { type: 'checkbox' });
      c.checked = value;
      c.onchange = () => editFoliage(() => apply(c.checked));
      return el('label', { title }, c, label);
    };
    const shadow = check('陰影', '投射陰影', def.castShadow ?? def.shape !== 'grass', (v) => (def.castShadow = v));
    const collider = check('碰撞', '有物理時每一棵都有碰撞體（樹幹、石頭）', !!def.collider, (v) => {
      if (v) def.collider = true;
      else delete def.collider;
    });

    // 一次填滿
    const fill = el('select', { title: '一次畫整塊地形的密度' });
    fill.append(
      el('option', { value: '' }, '填滿…'),
      el('option', { value: 'all' }, '整塊地形'),
      el('option', { value: 'none' }, '清除'),
    );
    file!.layers.forEach((l, k) => fill.append(el('option', { value: String(k) }, `跟著貼圖「${l.name}」`)));
    fill.onchange = () => {
      const v = fill.value;
      fill.value = '';
      if (v) fillFoliage(i, v);
    };

    // 規則
    const followSel = el('select', {
      title: '跟著這一層貼圖長（那一層的權重就是機率；不看畫的密度）',
    }) as HTMLSelectElement;
    followSel.append(el('option', { value: '' }, '畫的密度'));
    file!.layers.forEach((l, k) => followSel.append(el('option', { value: String(k) }, `跟著「${l.name}」`)));
    followSel.value = def.rules?.layer === undefined ? '' : String(def.rules.layer);
    const setRule = (fn: (r: NonNullable<TerrainFoliageDef['rules']>) => void) =>
      editFoliage(() => {
        const r = { ...def.rules };
        fn(r);
        if (Object.keys(r).length) def.rules = r;
        else delete def.rules;
      }, true);
    followSel.onchange = () =>
      setRule((r) => {
        if (followSel.value === '') delete r.layer;
        else r.layer = Number(followSel.value);
      });
    const avoid = el('input', {
      type: 'number',
      min: '0',
      step: '0.5',
      placeholder: '不避開',
      value: def.rules?.avoidPaths === undefined ? '' : String(def.rules.avoidPaths),
      title: '離路、河的邊緣幾公尺內不長（空白：不避開）',
    }) as HTMLInputElement;
    avoid.onchange = () =>
      setRule((r) => {
        const v = Number(avoid.value);
        if (avoid.value === '' || !Number.isFinite(v)) delete r.avoidPaths;
        else r.avoidPaths = Math.max(0, v);
      });
    const nearSel = el('select', { title: '只長在另一種植被附近（例如樹下長灌木）' }) as HTMLSelectElement;
    nearSel.append(el('option', { value: '' }, '到處長'));
    file!.foliage.forEach((f, k) => {
      if (k !== i) nearSel.append(el('option', { value: String(k) }, `「${f.name}」附近`));
    });
    nearSel.value = def.rules?.near ? String(def.rules.near.foliage) : '';
    const nearR = el('input', {
      type: 'number',
      min: '0.5',
      step: '0.5',
      value: String(def.rules?.near?.radius ?? 3),
      title: '幾公尺內',
    }) as HTMLInputElement;
    nearR.disabled = !def.rules?.near;
    const setNear = () =>
      setRule((r) => {
        if (nearSel.value === '') delete r.near;
        else r.near = { foliage: Number(nearSel.value), radius: Math.max(0.5, Number(nearR.value) || 3) };
      });
    nearSel.onchange = setNear;
    nearR.onchange = setNear;
    const placedCount = def.placed?.length ?? 0;
    const clearPlaced = el(
      'button',
      { class: 'ghost', title: '刪掉一棵一棵擺放的' },
      `清除擺放的（${placedCount}）`,
    ) as HTMLButtonElement;
    clearPlaced.disabled = !placedCount;
    clearPlaced.onclick = () =>
      editFoliage(() => {
        delete def.placed;
        placedSel = new Set();
      }, true);

    const row = el('div', { class: `layer fol${i === paintFoliage ? ' selected' : ''}` }, radio, name, color, del);
    row.append(
      el(
        'div',
        { class: 'sub', style: 'flex-direction:column;align-items:stretch' },
        el('div', { style: 'display:flex;gap:5px;align-items:center' }, kind, look, count),
        el(
          'div',
          { class: 'grid' },
          el('span', {}, '密度、種子'),
          density,
          seed,
          el('span', {}, '大小'),
          smin,
          smax,
          el('span', {}, '貼齊、坡度'),
          align,
          slope,
          el('label', {}, hOn, '高度'),
          hmin,
          hmax,
          el('span', {}, '顯示、遠景'),
          distance,
          impostor,
          el('span', {}),
          el('div', { class: 'chk' }, shadow, collider),
          el('span', {}, '規則'),
          followSel,
          avoid,
          el('span', {}),
          nearSel,
          nearR,
        ),
        el('div', { class: 'btns' }, fill, clearPlaced),
      ),
    );
    box.append(row);
  });
  $<HTMLButtonElement>('addFoliageBtn').disabled = file.foliage.length >= MAX_TERRAIN_FOLIAGE || !data;
  renderFoliageCounts();
  library.refreshTarget();
  showPlaced();
}

/** 第 i 種植被的密度圖（第 1～4 種在 foliage、第 5～8 種在 foliage2；還沒有時建立） */
function ensureFoliageMap(i = 0): ChannelMap {
  const make = () => new ChannelMap(data!.heights.cols, data!.heights.rows, file!.size[0], file!.size[1]);
  data!.foliage ??= make();
  if (i < 4) return data!.foliage;
  data!.foliage2 ??= make();
  return data!.foliage2;
}

function addFoliage(): void {
  library.add();
}

/** 物件庫的物件加成一種植被 */
function addFoliageItem(item: LibraryItem): void {
  if (!file || !data || file.foliage.length >= MAX_TERRAIN_FOLIAGE) return;
  const i = file.foliage.length;
  const shape = item.kind;
  const small = shape === 'grass' || shape === 'flower' || shape === 'mushroom';
  const def: TerrainFoliageDef = {
    name: FOLIAGE_SHAPES[shape].label,
    shape,
    params: { ...item.params },
    shapeSeed: item.seed,
    density: shape === 'grass' ? 100 : small ? 20 : shape === 'rock' || shape === 'crystal' ? 2 : 4,
    scale: shape === 'rock' ? [0.5, 1.5] : [0.8, 1.3],
    align: small || shape === 'rock' || shape === 'log' ? 1 : 0,
    maxSlope: shape === 'rock' ? 60 : 35,
    seed: i + 1,
  };
  if (small) def.distance = 80;
  if (!FOLIAGE_SHAPES[shape].castShadow) def.castShadow = false;
  editFoliage(() => {
    ensureFoliageMap(i);
    layoutChanged('foliage', { add: true });
    file!.foliage.push(def);
  }, true);
  selectFoliage(i);
}

/** 專案的模型加成一種植被 */
function addFoliageModel(url: string): void {
  if (!file || !data || file.foliage.length >= MAX_TERRAIN_FOLIAGE) return;
  const i = file.foliage.length;
  const def: TerrainFoliageDef = {
    name: url
      .split('/')
      .pop()!
      .replace(/\.(glb|gltf)$/i, ''),
    model: url,
    density: 4,
    scale: [0.8, 1.2],
    align: 0,
    maxSlope: 35,
    seed: i + 1,
  };
  editFoliage(() => {
    ensureFoliageMap(i);
    layoutChanged('foliage', { add: true });
    file!.foliage.push(def);
  }, true);
  selectFoliage(i);
}

/** 物件庫的物件套用到選取的植被（換形狀、參數、種子） */
function applyFoliageItem(item: LibraryItem): void {
  const def = file?.foliage[paintFoliage];
  if (!def) return;
  editFoliage(() => {
    delete def.model;
    delete def.color;
    def.shape = item.kind;
    def.params = { ...item.params };
    def.shapeSeed = item.seed;
  }, true);
}

/** 一種植被的外觀（物件庫用） */
function itemOf(def: TerrainFoliageDef): LibraryItem {
  const kind = def.shape ?? 'tree';
  return {
    kind,
    params: foliageShapeParams(kind, { ...(def.color ? { color: def.color } : {}), ...def.params }),
    seed: def.shapeSeed ?? 1,
  };
}

function removeFoliage(i: number): void {
  if (!file || !data) return;
  editFoliage(() => {
    layoutChanged('foliage', { remove: i });
    file!.foliage.splice(i, 1);
    // 後面的種類往前移（8 種時跨兩張密度圖）
    const d = data!.foliage?.data;
    const d2 = data!.foliage2?.data ?? null;
    if (d)
      for (let p = 0; p < d.length; p += 4) {
        const w = [
          d[p],
          d[p + 1],
          d[p + 2],
          d[p + 3],
          ...(d2 ? [d2[p], d2[p + 1], d2[p + 2], d2[p + 3]] : [0, 0, 0, 0]),
        ];
        w.splice(i, 1);
        w.push(0);
        for (let k = 0; k < 4; k++) {
          d[p + k] = w[k];
          if (d2) d2[p + k] = w[k + 4];
        }
      }
    if (file!.foliage.length <= 4) data!.foliage2 = null;
    if (!file!.foliage.length) data!.foliage = null;
    // 「長在附近」指到刪掉的植被：拿掉；後面的編號減一
    for (const f of file!.foliage) {
      const near = f.rules?.near;
      if (!near) continue;
      if (near.foliage === i) {
        delete f.rules!.near;
        if (!Object.keys(f.rules!).length) delete f.rules;
      } else if (near.foliage > i) near.foliage--;
    }
    paintFoliage = Math.max(0, Math.min(paintFoliage, file!.foliage.length - 1));
  }, true);
}

/** 一次填滿：整塊、清除、或跟著某一層貼圖的權重 */
function fillFoliage(i: number, how: string): void {
  if (!file || !data) return;
  editFoliage(() => {
    const map = ensureFoliageMap(i);
    for (let y = 0; y < map.height; y++)
      for (let x = 0; x < map.width; x++) {
        const o = (y * map.width + x) * 4 + (i % 4);
        if (how === 'all') map.data[o] = 255;
        else if (how === 'none') map.data[o] = 0;
        else map.data[o] = Math.round(layerWeight(map.xOf(x), map.zOf(y), Number(how)) * 255);
      }
  });
}

// ───────── 地形設定 ─────────

function resize(): void {
  if (!file || !data) return;
  const x = Number($<HTMLInputElement>('sizeX').value);
  const z = Number($<HTMLInputElement>('sizeZ').value);
  if (!(x > 0 && z > 0)) return renderTerrainInfo();
  pushUndo();
  file.size = [x, z];
  // 格點不變，只是間距變了
  data.heights = new Heightmap(data.heights.cols, data.heights.rows, x, z, data.heights.data);
  data.splat = new ChannelMap(data.splat.width, data.splat.height, x, z, data.splat.data);
  if (data.splat2) data.splat2 = new ChannelMap(data.splat2.width, data.splat2.height, x, z, data.splat2.data);
  if (data.foliage) data.foliage = new ChannelMap(data.foliage.width, data.foliage.height, x, z, data.foliage.data);
  if (data.foliage2)
    data.foliage2 = new ChannelMap(data.foliage2.width, data.foliage2.height, x, z, data.foliage2.data);
  if (data.holes) data.holes = new ChannelMap(data.holes.width, data.holes.height, x, z, data.holes.data);
  data.file = file;
  view.setData(data, true);
  renderAll();
}

function resample(): void {
  if (!file || !data) return;
  const n = Number($<HTMLSelectElement>('resolution').value);
  if (!n || n === data.heights.cols) return;
  pushUndo();
  data.heights = data.heights.resample(n, n);
  [data.splat, data.splat2] = resampleSplats(data.splat, data.splat2 ?? null, n, n);
  if (data.foliage) data.foliage = resampleChannels(data.foliage, n, n, false);
  if (data.foliage2) data.foliage2 = resampleChannels(data.foliage2, n, n, false);
  if (data.holes) data.holes = resampleChannels(data.holes, n, n, false);
  view.setData(data, false);
  renderAll();
}

/** 貼圖混合換大小：8 層（有 splat2 時）一起正規化，加起來是 255 */
function resampleSplats(a: ChannelMap, b: ChannelMap | null, w: number, hgt: number): [ChannelMap, ChannelMap | null] {
  if (!b) return [resampleChannels(a, w, hgt), null];
  const ra = resampleChannels(a, w, hgt, false);
  const rb = resampleChannels(b, w, hgt, false);
  const weights = new Array<number>(8);
  for (let o = 0; o < ra.data.length; o += 4) {
    let sum = 0;
    for (let k = 0; k < 4; k++) {
      weights[k] = ra.data[o + k];
      weights[k + 4] = rb.data[o + k];
    }
    for (const v of weights) sum += v;
    const scaled = weights.map((v) => (sum > 0 ? (v / sum) * 255 : 0));
    if (sum <= 0) scaled[0] = 255;
    writeWeights(ra.data, rb.data, o, scaled, scaled.indexOf(Math.max(...scaled)));
  }
  return [ra, rb];
}

/** 第 layer 層在 (x, z) 的權重（0～1；第 5～8 層在 splat2） */
function layerWeight(x: number, z: number, layer: number): number {
  if (!data) return 0;
  if (layer < 4) return data.splat.sample(x, z, layer);
  return data.splat2?.sample(x, z, layer - 4) ?? 0;
}

/** 通道圖換大小（雙線性內插；normalize 時讓四個通道加起來是 255，貼圖混合用） */
function resampleChannels(src: ChannelMap, w: number, hgt: number, normalize = true): ChannelMap {
  const out = new ChannelMap(w, hgt, src.sizeX, src.sizeZ);
  for (let y = 0; y < hgt; y++)
    for (let x = 0; x < w; x++) {
      const px = out.xOf(x);
      const pz = out.zOf(y);
      const v = [0, 1, 2, 3].map((k) => src.sample(px, pz, k) * 255);
      const o0 = (y * w + x) * 4;
      if (!normalize) {
        for (let k = 0; k < 4; k++) out.data[o0 + k] = Math.round(v[k]);
        continue;
      }
      const sum = v.reduce((a, b) => a + b, 0) || 1;
      const o = (y * w + x) * 4;
      let total = 0;
      for (let k = 0; k < 4; k++) total += out.data[o + k] = Math.round((v[k] / sum) * 255);
      out.data[o] += 255 - total;
    }
  return out;
}

async function importHeightmap(f: File): Promise<void> {
  if (!file || !data) return;
  let img: Awaited<ReturnType<typeof decodePng>>;
  try {
    const bytes = new Uint8Array(await f.arrayBuffer());
    // 真實的地形：SRTM 的 .hgt
    if (/\.hgt$/i.test(f.name)) return await importElevation(f.name, decodeHgt(bytes));
    // .r16、.raw：沒有檔頭的 16 位元高度圖（正方形）；其他當成 PNG
    img = /\.(r16|raw)$/i.test(f.name) ? decodeR16(bytes) : await decodePng(bytes);
    // 彩色的 PNG：Terrarium 編碼的高程圖磚
    if (
      looksLikeTerrarium(img) &&
      (await showConfirm(`「${f.name}」是彩色的圖：當成 Terrarium 編碼的高程（真實的地形）讀嗎？`, { ok: '當成高程' }))
    )
      return await importElevation(f.name, decodeTerrarium(img));
  } catch (e) {
    await showAlert(`讀取 ${f.name} 失敗：${(e as Error).message}`);
    return;
  }
  if (img.width < 2 || img.height < 2 || img.width > 4097 || img.height > 4097) {
    await showAlert(`高度圖的大小要在 2～4097 之間（現在是 ${img.width}×${img.height}）`);
    return;
  }
  const range = await showPrompt(
    `「${f.name}」是 ${img.width}×${img.height}、${img.depth} 位元。最黑和最白對應的高度（公尺），用空白分開：`,
    `${file.height[0]} ${file.height[1]}`,
    {
      title: '匯入高度圖',
      validate: (v) => {
        const [a, b] = v
          .trim()
          .split(/[\s,，]+/)
          .map(Number);
        return Number.isFinite(a) && Number.isFinite(b) && b > a ? null : '請輸入兩個數字：最低 最高（最高要比較大）';
      },
    },
  );
  if (range === null) return;
  const [lo, hi] = range
    .trim()
    .split(/[\s,，]+/)
    .map(Number);
  pushUndo();
  const heights = heightmapFromPng(img, { ...file, height: [lo, hi] });
  data.heights = heights;
  if (data.splat.width !== heights.cols || data.splat.height !== heights.rows)
    [data.splat, data.splat2] = resampleSplats(data.splat, data.splat2 ?? null, heights.cols, heights.rows);
  if (data.foliage && (data.foliage.width !== heights.cols || data.foliage.height !== heights.rows))
    data.foliage = resampleChannels(data.foliage, heights.cols, heights.rows, false);
  if (data.foliage2 && (data.foliage2.width !== heights.cols || data.foliage2.height !== heights.rows))
    data.foliage2 = resampleChannels(data.foliage2, heights.cols, heights.rows, false);
  if (data.holes && (data.holes.width !== heights.cols || data.holes.height !== heights.rows))
    data.holes = resampleChannels(data.holes, heights.cols, heights.rows, false);
  view.setData(data, true);
  renderAll();
}

/** 匯入真實的高程：高度用公尺（最低點是 0），可以放大或縮小高度 */
async function importElevation(name: string, e: ReturnType<typeof decodeHgt>): Promise<void> {
  if (!file || !data) return;
  const input = await showPrompt(
    `「${name}」是 ${e.cols}×${e.rows}，高度 ${e.min.toFixed(0)}～${e.max.toFixed(0)} 公尺（${(e.max - e.min).toFixed(0)} 公尺高差）。` +
      `會重新取樣成現在的地形（${file.size[0]}×${file.size[1]} 公尺、${data.heights.cols} 格點），最低點是 0。高度的倍數：`,
    '1',
    {
      title: '匯入高程',
      validate: (v) => (Number(v) > 0 ? null : '要是大於 0 的數字（真實的地形通常比遊戲的地圖大很多，可以把高度縮小）'),
    },
  );
  if (input === null) return;
  pushUndo();
  const hm = elevationToHeightmap(e, data.heights.cols, data.heights.rows, file.size[0], file.size[1], {
    verticalScale: Number(input),
  });
  data.heights.data.set(hm.data);
  file.height = fitHeightRange(data.heights, file.height);
  view.refresh();
  renderAll();
}

function regenerate(flat: boolean): void {
  if (!file || !data) return;
  pushUndo();
  if (flat) data.heights.data.fill(0);
  else
    fillNoise(data.heights, {
      height: Math.max(0, Number($<HTMLInputElement>('noiseHeight').value) || 0),
      scale: Math.max(1, Number($<HTMLInputElement>('noiseScale').value) || 40),
      seed: Math.floor(Number($<HTMLInputElement>('noiseSeed').value) || 0),
    });
  view.refresh(undefined);
  renderTerrainInfo();
}

// ───────── 筆刷形狀、遮罩、侵蝕 ─────────

/** 形狀圖的縮圖（白是最強） */
function stampThumb(stamp: BrushStamp | null): HTMLCanvasElement {
  const size = 48;
  const canvas = el('canvas', { width: String(size), height: String(size) }) as HTMLCanvasElement;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const v = (y + 0.5) / size;
      let w: number;
      if (stamp) {
        const fx = Math.min(stamp.size - 1, Math.floor(u * stamp.size));
        const fy = Math.min(stamp.size - 1, Math.floor(v * stamp.size));
        w = stamp.data[fy * stamp.size + fx];
      } else {
        const d = Math.hypot(u * 2 - 1, v * 2 - 1);
        w = d >= 1 ? 0 : d < 0.5 ? 1 : 1 - (d - 0.5) / 0.5;
      }
      const i = (y * size + x) * 4;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = Math.round(w * 255);
      img.data[i + 3] = 255;
    }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

function renderBrush(): void {
  const grid = $('shapes');
  if (!grid.childElementCount) {
    for (const kind of [...BRUSH_SHAPE_KINDS, 'custom' as const]) {
      const label = kind === 'custom' ? '匯入…' : BRUSH_SHAPES[kind];
      const b = el('button', {
        'data-shape': kind,
        title: kind === 'custom' ? '匯入灰階圖當筆刷形狀（白色是最強；也可以拿來蓋章印高度）' : label,
      });
      b.append(kind === 'custom' ? stampThumb(customStamp) : stampThumb(brushShape(kind)), label);
      b.onclick = () => {
        if (kind === 'custom' && !customStamp) return $<HTMLInputElement>('shapeFile').click();
        if (kind === 'custom' && prefs.get('shape') === 'custom') return $<HTMLInputElement>('shapeFile').click();
        prefs.set('shape', kind);
        renderBrush();
      };
      grid.append(b);
    }
  }
  for (const b of grid.querySelectorAll<HTMLButtonElement>('button'))
    b.classList.toggle('active', b.dataset.shape === prefs.get('shape'));
  const angle = prefs.get('angle');
  $<HTMLInputElement>('brushAngle').value = String(angle);
  $('brushAngleVal').textContent = `${angle}°`;
  $<HTMLInputElement>('brushRandom').checked = prefs.get('randomAngle');
  const slope = prefs.get('maskSlope');
  const height = prefs.get('maskHeight');
  $<HTMLInputElement>('maskSlopeOn').checked = prefs.get('maskSlopeOn');
  $<HTMLInputElement>('maskSlopeMin').value = String(slope[0]);
  $<HTMLInputElement>('maskSlopeMax').value = String(slope[1]);
  $<HTMLInputElement>('maskHeightOn').checked = prefs.get('maskHeightOn');
  $<HTMLInputElement>('maskHeightMin').value = String(height[0]);
  $<HTMLInputElement>('maskHeightMax').value = String(height[1]);
  $<HTMLInputElement>('maskLayerOn').checked = prefs.get('maskLayerOn');
  for (const id of ['maskSlopeMin', 'maskSlopeMax']) $<HTMLInputElement>(id).disabled = !prefs.get('maskSlopeOn');
  for (const id of ['maskHeightMin', 'maskHeightMax']) $<HTMLInputElement>(id).disabled = !prefs.get('maskHeightOn');
  const layerSel = $<HTMLSelectElement>('maskLayer');
  layerSel.replaceChildren();
  file?.layers.forEach((l, k) => layerSel.append(el('option', { value: String(k) }, `${k + 1}. ${l.name}`)));
  layerSel.value = String(Math.min(prefs.get('maskLayer'), Math.max(0, (file?.layers.length ?? 1) - 1)));
  layerSel.disabled = !prefs.get('maskLayerOn');
  $<HTMLInputElement>('terraceStep').value = String(prefs.get('terraceStep'));
  $<HTMLInputElement>('stampHeight').value = String(prefs.get('stampHeight'));
  $<HTMLInputElement>('flattenFixed').checked = prefs.get('flattenFixed');
  $<HTMLInputElement>('flattenHeight').value = String(prefs.get('flattenHeight'));
  $<HTMLInputElement>('flattenHeight').disabled = !prefs.get('flattenFixed');
  $<HTMLSelectElement>('symmetry').value = prefs.get('symmetry');
  view.setSymmetry(prefs.get('symmetry'));
  $<HTMLButtonElement>('planeResetBtn').disabled = !planeDef;
  $('planeInfo').textContent = planeDef
    ? `${planeDef.y0.toFixed(1)} → ${planeDef.y1.toFixed(1)} m`
    : '還沒設定（斜面整平工具拖曳一條線）';
  $<HTMLInputElement>('pressureStrength').checked = prefs.get('pressureStrength');
  $<HTMLInputElement>('pressureSize').checked = prefs.get('pressureSize');
  $<HTMLInputElement>('erosionAmount').value = String(prefs.get('erosionAmount'));
  $<HTMLInputElement>('talus').value = String(prefs.get('talus'));
  for (const id of ['hydraulicBtn', 'thermalBtn']) $<HTMLButtonElement>(id).disabled = !data;
  view.setBrushShape(!!currentStamp(), (angle * Math.PI) / 180);
  renderStatus();
}

function loadCustomStamp(): BrushStamp | null {
  const saved = storage.getJson<{ size: number; data: number[] } | null>(CUSTOM_STAMP_KEY, null);
  if (!saved || !Array.isArray(saved.data) || saved.data.length !== saved.size * saved.size) return null;
  return { size: saved.size, data: Float32Array.from(saved.data, (v) => v / 255) };
}

/** 匯入灰階圖當筆刷形狀 */
async function importShape(f: File): Promise<void> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(f);
  } catch (e) {
    await showAlert(`讀取 ${f.name} 失敗：${(e as Error).message}`);
    return;
  }
  const size = 128;
  const canvas = new OffscreenCanvas(size, size);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bitmap, 0, 0, size, size);
  bitmap.close();
  setCustomStamp(stampFromImage(ctx.getImageData(0, 0, size, size).data, size, size, size));
}

/** 換掉「自訂」筆刷形狀（存在這台電腦） */
function setCustomStamp(stamp: BrushStamp): void {
  customStamp = stamp;
  storage.setJson(CUSTOM_STAMP_KEY, {
    size: stamp.size,
    data: Array.from(stamp.data, (v) => Math.round(v * 255)),
  });
  prefs.set('shape', 'custom');
  // 縮圖換成新的圖
  const b = $('shapes').querySelector('[data-shape="custom"] canvas');
  b?.replaceWith(stampThumb(stamp));
  renderBrush();
}

/** 整塊地形的侵蝕（可以復原） */
/** 進行中的整塊侵蝕（一幀算一部分、畫面跟著更新；再按一次按鈕停止） */
let erosion: { kind: 'hydraulic' | 'thermal'; stop: boolean } | null = null;

function erodeAll(kind: 'hydraulic' | 'thermal'): void {
  if (!file || !data) return;
  // 正在算：停止（算好的部分留著，可以復原）
  if (erosion) {
    erosion.stop = true;
    return;
  }
  pushUndo();
  const hm = data.heights;
  const job = { kind, stop: false };
  erosion = job;
  const total = kind === 'hydraulic' ? Math.round(hm.cols * hm.rows * prefs.get('erosionAmount')) : 30;
  const talus = prefs.get('talus');
  let done = 0;
  // 一次算多少：先試一小批，之後照時間調（每幀大約 25 ms）
  let batch = kind === 'hydraulic' ? 2000 : 1;
  const btn = $<HTMLButtonElement>(kind === 'hydraulic' ? 'hydraulicBtn' : 'thermalBtn');
  const label = btn.textContent;
  btn.textContent = '停止';
  const finish = () => {
    erosion = null;
    btn.textContent = label;
    view.refresh(undefined);
    renderTerrainInfo();
    markDirty();
  };
  const step = () => {
    if (data?.heights !== hm || job.stop) {
      finish();
      setStatus(job.stop ? `停止了：算了 ${Math.round((done / total) * 100)}%（⌘/Ctrl+Z 復原）` : null, job.stop);
      return;
    }
    const t0 = performance.now();
    const n = Math.min(batch, total - done);
    if (kind === 'hydraulic') hydraulicErosion(hm, { droplets: n, seed: Math.floor(Math.random() * 1e9) });
    else thermalErosion(hm, { iterations: n, talus });
    done += n;
    const ms = performance.now() - t0;
    if (kind === 'hydraulic') batch = Math.max(200, Math.round(batch * Math.min(2, 25 / Math.max(1, ms))));
    else batch = Math.max(1, Math.min(10, Math.round(batch * Math.min(2, 25 / Math.max(1, ms)))));
    view.refresh(undefined);
    setStatus(
      `${kind === 'hydraulic' ? '水力' : '熱'}侵蝕：${Math.round((done / total) * 100)}%（按「停止」留下現在的樣子）`,
      true,
    );
    if (done >= total) {
      finish();
      setStatus(`${kind === 'hydraulic' ? '水力' : '熱'}侵蝕完成（⌘/Ctrl+Z 復原）`, true);
      return;
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ───────── 疊加顯示、小地圖、相機書籤 ─────────

/** 疊加「能不能走」用的湖的水位貼圖（湖沒改時不重算） */
let waterMap: { key: string; tex: THREE.DataTexture } | null = null;

function lakeWaterMap(): THREE.DataTexture | null {
  const lakes = file?.lakes;
  if (!data || !lakes?.length) return null;
  const hm = data.heights;
  const key = `${hm.cols}x${hm.rows}:${hm.sizeX}x${hm.sizeZ}:${JSON.stringify(lakes)}`;
  if (waterMap?.key === key) return waterMap.tex;
  waterMap?.tex.dispose();
  const tex = createWaterLevelMap(hm, (x, z) => {
    let best: number | null = null;
    for (const l of lakes) if ((best === null || l.level > best) && lakeContains(l, x, z)) best = l.level;
    return best;
  });
  waterMap = { key, tex };
  return tex;
}

function renderOverlay(): void {
  const mode = prefs.get('overlay');
  $<HTMLSelectElement>('overlaySel').value = mode;
  const v = $<HTMLInputElement>('overlayValue');
  v.hidden = mode === 'none';
  if (mode === 'contour') {
    v.value = String(prefs.get('contourStep'));
    v.title = '等高線的間距（公尺；每 5 條一條粗線）';
  } else if (mode === 'diff') {
    v.value = String(prefs.get('diffStep'));
    v.title = '和存檔的版本差這麼多公尺時顏色最深（紅：比存檔高；藍：比存檔低）';
  } else {
    v.value = String(prefs.get('overlaySlope'));
    v.title = mode === 'slope' ? '這個坡度（度）以上顯示成紅色' : '最大坡度（度）：比這個陡、或在水面下的地方不能走';
  }
  $<HTMLInputElement>('colliderOn').checked = prefs.get('colliders');
  $('mapPanel').hidden = !prefs.get('minimap');
  view.setOverlay(
    {
      mode,
      maxSlope: prefs.get('overlaySlope'),
      step: mode === 'diff' ? prefs.get('diffStep') : prefs.get('contourStep'),
      water: file?.water?.level,
      waterMap: mode === 'walkable' ? lakeWaterMap() : null,
      baseMap: mode === 'diff' ? savedHeightMap() : null,
    },
    prefs.get('colliders'),
  );
}

$<HTMLSelectElement>('overlaySel').onchange = (e) => {
  prefs.set('overlay', (e.target as HTMLSelectElement).value as TerrainOverlayMode);
  renderOverlay();
};
$<HTMLInputElement>('overlayValue').onchange = (e) => {
  const v = Number((e.target as HTMLInputElement).value);
  const mode = prefs.get('overlay');
  if (v > 0) prefs.set(mode === 'contour' ? 'contourStep' : mode === 'diff' ? 'diffStep' : 'overlaySlope', v);
  renderOverlay();
};
$<HTMLInputElement>('colliderOn').onchange = (e) => {
  prefs.set('colliders', (e.target as HTMLInputElement).checked);
  renderOverlay();
};

// ───────── 和存檔比較 ─────────

/** 存檔時（或打開時）的高度：比較用 */
let savedHeights: { heights: Float32Array; cols: number; rows: number } | null = null;
let savedMap: THREE.DataTexture | null = null;

/** 記住現在的高度是「存檔的版本」（打開、存檔時） */
function rememberSaved(): void {
  savedMap?.dispose();
  savedMap = null;
  const hm = data?.heights;
  savedHeights = hm ? { heights: hm.data.slice(), cols: hm.cols, rows: hm.rows } : null;
}

/** 存檔的高度（貼圖；格點和現在不一樣大時取樣到現在的格點） */
function savedHeightMap(): THREE.DataTexture | null {
  if (!savedHeights || !data) return null;
  if (savedMap) return savedMap;
  const s = savedHeights;
  const hm = data.heights;
  savedMap = createWaterLevelMap(hm, (x, z) => {
    const fc = Math.max(0, Math.min(s.cols - 1, (x / hm.sizeX + 0.5) * (s.cols - 1)));
    const fr = Math.max(0, Math.min(s.rows - 1, (z / hm.sizeZ + 0.5) * (s.rows - 1)));
    return s.heights[Math.round(fr) * s.cols + Math.round(fc)];
  });
  return savedMap;
}

/** 和存檔比較：變了多少（給存檔前的確認） */
function diffSummary(): { changed: number; up: number; down: number; max: number } | null {
  if (!savedHeights || !data) return null;
  const hm = data.heights;
  if (hm.cols !== savedHeights.cols || hm.rows !== savedHeights.rows) return null;
  let changed = 0;
  let up = 0;
  let down = 0;
  let max = 0;
  for (let i = 0; i < hm.data.length; i++) {
    const d = hm.data[i] - savedHeights.heights[i];
    if (Math.abs(d) < 0.01) continue;
    changed++;
    if (d > 0) up = Math.max(up, d);
    else down = Math.max(down, -d);
    max = Math.max(max, Math.abs(d));
  }
  return { changed, up, down, max };
}

/** 地形改了就加一（小地圖重畫） */
let mapVersion = 0;
let mapDrawn = -1;
let mapDrawnAt = 0;
const mapBase = document.createElement('canvas');
mapBase.width = mapBase.height = 180;

/** 小地圖的底圖：貼圖層的顏色 × 山的陰影（從左上照過來），水面下是水的顏色 */
/** 小地圖的底圖（貼圖的顏色加上陰影、水）；target 是正方形的畫布（預設小地圖的底圖） */
function drawMapBase(target: HTMLCanvasElement = mapBase): void {
  const ctx = target.getContext('2d')!;
  const size = target.width;
  ctx.clearRect(0, 0, size, size);
  if (!data || !file) return;
  const hm = data.heights;
  const scale = Math.min(size / hm.sizeX, size / hm.sizeZ);
  const w = Math.round(hm.sizeX * scale);
  const h = Math.round(hm.sizeZ * scale);
  const img = ctx.createImageData(w, h);
  const colors = file.layers.map((l) => new THREE.Color(l.color));
  const water = new THREE.Color(file.water?.deepColor ?? '#0d3550');
  const shallow = new THREE.Color(file.water?.color ?? '#3fa7b8');
  const n = [0, 0, 0];
  for (let py = 0; py < h; py++)
    for (let px = 0; px < w; px++) {
      const x = -hm.sizeX / 2 + ((px + 0.5) / w) * hm.sizeX;
      const z = -hm.sizeZ / 2 + ((py + 0.5) / h) * hm.sizeZ;
      let r = 0;
      let g = 0;
      let b = 0;
      let total = 0;
      colors.forEach((c, k) => {
        const wt = layerWeight(x, z, k);
        r += c.r * wt;
        g += c.g * wt;
        b += c.b * wt;
        total += wt;
      });
      if (total > 0) {
        r /= total;
        g /= total;
        b /= total;
      }
      hm.normal(x, z, n);
      const shade = Math.max(0.35, Math.min(1.3, 0.75 + (-n[0] * 0.6 - n[2] * 0.6) * 1.2));
      r *= shade;
      g *= shade;
      b *= shade;
      const y = hm.sample(x, z);
      // 水面、湖：水位以下是水的顏色
      const level = waterLevelAt(file, x, z);
      if (level !== null && y < level) {
        const t = Math.min(1, (level - y) / (file.water?.depth ?? 6));
        r = r * 0.25 + (shallow.r * (1 - t) + water.r * t) * 0.75;
        g = g * 0.25 + (shallow.g * (1 - t) + water.g * t) * 0.75;
        b = b * 0.25 + (shallow.b * (1 - t) + water.b * t) * 0.75;
      }
      const i = (py * w + px) * 4;
      img.data[i] = Math.min(255, Math.sqrt(r) * 255);
      img.data[i + 1] = Math.min(255, Math.sqrt(g) * 255);
      img.data[i + 2] = Math.min(255, Math.sqrt(b) * 255);
      img.data[i + 3] = 255;
    }
  ctx.putImageData(img, Math.round((size - w) / 2), Math.round((size - h) / 2));
}

/**
 * 俯視圖（PNG）：小地圖的底圖放大，再畫上路、河、物件
 * @param size 圖片的邊長（像素）
 */
async function topViewPng(size: number): Promise<Uint8Array> {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  drawMapBase(canvas);
  const ctx = canvas.getContext('2d')!;
  if (file && data) {
    const hm = data.heights;
    const scale = Math.min(size / hm.sizeX, size / hm.sizeZ);
    const ox = (size - hm.sizeX * scale) / 2;
    const oy = (size - hm.sizeZ * scale) / 2;
    const at = (x: number, z: number) => [ox + (x + hm.sizeX / 2) * scale, oy + (z + hm.sizeZ / 2) * scale] as const;
    ctx.lineCap = ctx.lineJoin = 'round';
    for (const p of file.paths ?? []) {
      if (p.points.length < 2) continue;
      ctx.strokeStyle = p.kind === 'river' ? 'rgba(80,170,220,0.9)' : 'rgba(200,180,140,0.9)';
      ctx.lineWidth = Math.max(1.5, (p.width ?? 4) * scale);
      ctx.beginPath();
      for (const [k, pt] of p.points.entries()) {
        const [px, py] = at(pt[0], pt[1]);
        if (k) ctx.lineTo(px, py);
        else ctx.moveTo(px, py);
      }
      ctx.stroke();
    }
    ctx.fillStyle = 'rgba(40,40,40,0.85)';
    for (const pr of file.props ?? []) {
      const [px, py] = at(pr.x, pr.z);
      const r = Math.max(2, Math.min(12, (pr.clear ?? 2) * scale * 0.5));
      ctx.fillRect(px - r, py - r, r * 2, r * 2);
    }
  }
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/png'));
  return new Uint8Array(await (blob ?? new Blob()).arrayBuffer());
}

/** 地形座標 ↔ 小地圖的像素 */
function mapTransform() {
  const size = 180;
  const hm = data!.heights;
  const scale = Math.min(size / hm.sizeX, size / hm.sizeZ);
  const ox = (size - hm.sizeX * scale) / 2;
  const oy = (size - hm.sizeZ * scale) / 2;
  return {
    toMap: (x: number, z: number) => [ox + (x + hm.sizeX / 2) * scale, oy + (z + hm.sizeZ / 2) * scale] as const,
    toWorld: (px: number, py: number) => [(px - ox) / scale - hm.sizeX / 2, (py - oy) / scale - hm.sizeZ / 2] as const,
  };
}

function drawMap(): void {
  requestAnimationFrame(drawMap);
  if (!prefs.get('minimap') || $('mapPanel').hidden) return;
  const canvas = $<HTMLCanvasElement>('minimap');
  const ctx = canvas.getContext('2d')!;
  // 底圖最多每 0.5 秒重畫一次（畫筆刷時）
  const now = performance.now();
  if (mapDrawn !== mapVersion && now - mapDrawnAt > 500) {
    mapDrawn = mapVersion;
    mapDrawnAt = now;
    drawMapBase();
  }
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(mapBase, 0, 0);
  if (!data) return;
  const { toMap } = mapTransform();
  // 大地圖：區塊的邊，改過的區塊標成橘色
  const t = tiled;
  if (t && file) {
    const tw = file.size[0] / t.k;
    const th = file.size[1] / t.k;
    for (let j = 0; j < t.k; j++)
      for (let i = 0; i < t.k; i++) {
        const [x0, y0] = toMap(-file.size[0] / 2 + i * tw, -file.size[1] / 2 + j * th);
        const [x1, y1] = toMap(-file.size[0] / 2 + (i + 1) * tw, -file.size[1] / 2 + (j + 1) * th);
        if (tileChanged(t.i0 + i, t.j0 + j)) {
          ctx.fillStyle = 'rgba(255,179,71,0.25)';
          ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
        }
        ctx.strokeStyle = 'rgba(255,255,255,0.45)';
        ctx.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
      }
  }
  // 書籤
  ctx.fillStyle = '#ffd166';
  for (const b of bookmarks()) {
    const [bx, by] = toMap(b.target[0], b.target[2]);
    ctx.beginPath();
    ctx.arc(bx, by, 2.5, 0, Math.PI * 2);
    ctx.fill();
  }
  // 攝影機：位置與看的方向
  const cam = view.cameraOnMap();
  const [cx, cy] = toMap(cam.x, cam.z);
  const [tx, ty] = toMap(cam.tx, cam.tz);
  const a = Math.atan2(ty - cy, tx - cx);
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(a);
  ctx.fillStyle = 'rgba(255,255,255,0.18)';
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.arc(0, 0, 40, -0.45, 0.45);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#000';
  ctx.beginPath();
  ctx.moveTo(7, 0);
  ctx.lineTo(-5, -5);
  ctx.lineTo(-5, 5);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}
requestAnimationFrame(drawMap);

{
  const canvas = $<HTMLCanvasElement>('minimap');
  const go = (e: PointerEvent) => {
    if (!data) return;
    const r = canvas.getBoundingClientRect();
    const [x, z] = mapTransform().toWorld(
      ((e.clientX - r.left) / r.width) * canvas.width,
      ((e.clientY - r.top) / r.height) * canvas.height,
    );
    const hm = data.heights;
    view.jumpTo(Math.max(-hm.sizeX / 2, Math.min(hm.sizeX / 2, x)), Math.max(-hm.sizeZ / 2, Math.min(hm.sizeZ / 2, z)));
  };
  canvas.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    canvas.setPointerCapture(e.pointerId);
    go(e);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (canvas.hasPointerCapture(e.pointerId)) go(e);
  });
}

function bookmarks(): Bookmark[] {
  return prefs.get('bookmarks')[fileName] ?? [];
}

function setBookmarks(list: Bookmark[]): void {
  const all = { ...prefs.get('bookmarks') };
  if (list.length) all[fileName] = list;
  else delete all[fileName];
  prefs.set('bookmarks', all);
  renderBookmarks();
}

function renderBookmarks(): void {
  const box = $('bookmarks');
  box.replaceChildren();
  $<HTMLButtonElement>('addBookmarkBtn').disabled = !fileName;
  bookmarks().forEach((b, i) => {
    const x = el('button', { class: 'x', title: '刪除這個書籤' }, '✕');
    const chip = el(
      'button',
      { class: 'bm', title: `移到「${b.name}」（${i + 1 <= 9 ? `Shift+${i + 1}` : ''}）` },
      b.name,
      x,
    );
    chip.onclick = () => view.setCamera(b);
    x.onclick = (e) => {
      e.stopPropagation();
      setBookmarks(bookmarks().filter((_, k) => k !== i));
    };
    box.append(chip);
  });
}

$('addBookmarkBtn').onclick = async () => {
  if (!fileName) return;
  const list = bookmarks();
  const name = await showPrompt('書籤的名稱', `視角 ${list.length + 1}`, { title: '相機書籤' });
  if (name === null) return;
  setBookmarks([...list, { name: name.trim() || `視角 ${list.length + 1}`, ...view.getCamera() }]);
};

// ───────── 單棵擺放 ─────────

/** 選取的（選取的植被的 placed 裡第幾個；可以好幾棵） */
let placedSel = new Set<number>();
let placeMoved = false;
/** 這一筆：拖曳選取的那幾棵（上一下的位置）、⌘/Ctrl＋拖曳框選（開始的點） */
let placeDrag: { x: number; z: number } | null = null;
let placeBox: { x: number; z: number } | null = null;

/** 擺放的植被：畫出每一棵的位置（選取的黃色） */
function showPlaced(): void {
  if (prefs.get('mode') !== 'foliage' || !prefs.get('place')) {
    if (
      prefs.get('mode') !== 'path' &&
      prefs.get('mode') !== 'props' &&
      prefs.get('mode') !== 'decal' &&
      !(prefs.get('mode') === 'height' && prefs.get('tool') === 'plane')
    )
      view.setMarkers([], -1);
    return;
  }
  const def = file?.foliage[paintFoliage];
  view.setMarkers(
    (def?.placed ?? []).map(([x, z]) => ({ x, z })),
    placedSel,
  );
}

/** 重建這一棵附近的植被 */
function refreshPlacedAt(x: number, z: number): void {
  const r = 4;
  view.refreshFoliageArea({ x0: x - r, z0: z - r, x1: x + r, z1: z + r });
}

/** 離 p 最近的一棵（太遠時 -1） */
function placedNear(list: readonly [number, number, number, number][], p: { x: number; z: number }): number {
  let best = -1;
  let bestD = 1.5;
  list.forEach(([x, z, , k], n) => {
    const d = Math.hypot(x - p.x, z - p.z);
    if (d < Math.max(bestD, k * 0.8) && (best < 0 || d < bestD)) {
      best = n;
      bestD = d;
    }
  });
  return best;
}

/**
 * 點一下：靠近已經擺的就選它（選了好幾棵時一起拖），否則放一棵新的。
 * ⌘/Ctrl＋點一下：加選、取消選取；⌘/Ctrl＋拖曳：框選
 */
function strokePlace(p: TerrainPoint, first: boolean, mod = false): void {
  if (!file || !data) return;
  const def = file.foliage[paintFoliage];
  if (!def) return;
  if (first) {
    compressPending(undoStack);
    strokeBefore = snapshot();
    placeMoved = false;
    placeDrag = placeBox = null;
    const list = def.placed ?? [];
    const hit = placedNear(list, p);
    if (mod) {
      if (hit >= 0) {
        if (placedSel.has(hit)) placedSel.delete(hit);
        else placedSel.add(hit);
      } else placeBox = { x: p.x, z: p.z };
    } else if (hit < 0) {
      ensureFoliageMap(paintFoliage);
      def.placed = [
        ...list,
        [round2(p.x), round2(p.z), Math.round(Math.random() * 360), round2((def.scale[0] + def.scale[1]) / 2)],
      ];
      placedSel = new Set([def.placed.length - 1]);
      placeMoved = true;
      refreshPlacedAt(p.x, p.z);
      placeDrag = { x: p.x, z: p.z };
    } else {
      if (!placedSel.has(hit)) placedSel = new Set([hit]);
      placeDrag = { x: p.x, z: p.z };
    }
  } else if (placeBox) {
    showRect(rectFrom(placeBox, p, file.size[0], file.size[1]), 0xffd166);
  } else if (placeDrag && def.placed) {
    const dx = p.x - placeDrag.x;
    const dz = p.z - placeDrag.z;
    if (Math.hypot(dx, dz) > 0.05) {
      placeDrag = { x: p.x, z: p.z };
      for (const k of placedSel) {
        const cur = def.placed[k];
        if (!cur) continue;
        const [ox, oz] = cur;
        def.placed[k] = [round2(ox + dx), round2(oz + dz), cur[2], cur[3]];
        refreshPlacedAt(ox, oz);
        refreshPlacedAt(ox + dx, oz + dz);
      }
      placeMoved = true;
    }
  }
  if (first || !placeBox) showPlaced();
  if (first && placedSel.size > 1)
    setStatus(`選了 ${placedSel.size} 棵：拖曳一起移動；, . 旋轉、- = 大小、Delete 刪掉`, true);
}

/** 放開滑鼠：框選的範圍裡的都選起來 */
function endPlace(): void {
  const box = placeBox;
  placeBox = placeDrag = null;
  const hover = view.hoverPoint;
  if (!box || !file) return;
  showRect(null, 0);
  const def = file.foliage[paintFoliage];
  if (!def?.placed || !hover) return;
  const r = rectFrom(box, hover, file.size[0], file.size[1]);
  def.placed.forEach(([x, z], k) => {
    if (x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1) placedSel.add(k);
  });
  showPlaced();
  setStatus(`選了 ${placedSel.size} 棵：拖曳一起移動；, . 旋轉、- = 大小、Delete 刪掉；Esc 取消選取`, true);
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/** 選取的那幾棵：, . 旋轉、- = 大小、Delete 刪掉、Esc 取消選取；有處理時回傳 true */
function placeKey(e: KeyboardEvent): boolean {
  const def = file?.foliage[paintFoliage];
  const items = [...placedSel].filter((k) => def?.placed?.[k]);
  if (!def?.placed || !items.length) return false;
  const placed = def.placed;
  if (e.code === 'Escape') {
    placedSel = new Set();
    showPlaced();
    setStatus(null);
    return true;
  }
  const change = (fn: (item: [number, number, number, number]) => void) => {
    pushUndo();
    for (const k of items) {
      fn(placed[k]);
      refreshPlacedAt(placed[k][0], placed[k][1]);
    }
    showPlaced();
    renderFoliage();
    return true;
  };
  if (e.code === 'Comma' || e.code === 'Period')
    return change((item) => (item[2] = (((item[2] + (e.code === 'Comma' ? -15 : 15)) % 360) + 360) % 360));
  if (e.code === 'Minus' || e.code === 'Equal')
    return change((item) => (item[3] = round2(Math.max(0.05, item[3] * (e.code === 'Minus' ? 0.9 : 1.1)))));
  if (e.code === 'Delete' || e.code === 'Backspace') {
    pushUndo();
    const gone = items.map((k) => placed[k]);
    def.placed = placed.filter((_, k) => !placedSel.has(k));
    if (!def.placed.length) delete def.placed;
    placedSel = new Set();
    for (const [x, z] of gone) refreshPlacedAt(x, z);
    showPlaced();
    renderFoliage();
    return true;
  }
  return false;
}

// ───────── 路與河 ─────────

/** 選取的路（河）與控制點 */
let selectedPath = 0;
let selectedPoint = -1;
/** 這一筆拖曳的是第幾點 */
let dragPoint = -1;
let pathMoved = false;

function currentPath(): TerrainPathDef | null {
  return file?.paths?.[selectedPath] ?? null;
}

/** 路／河模式：畫出選取的曲線與控制點 */
function showPathGuide(): void {
  const path = prefs.get('mode') === 'path' ? currentPath() : null;
  if (!path) {
    view.setGuide(null);
    showPlaced();
    return;
  }
  const pts = path.points.map(([x, z]) => ({ x, z }));
  view.setGuide(
    path.points.length >= 2 ? samplePath(path.points, 1) : null,
    path.kind === 'river' ? 0x4fc3ff : 0xffb347,
  );
  view.setMarkers(pts, selectedPoint);
}

/** 按下：靠近控制點就拖它；靠近曲線就插入一點；其他地方加在最後 */
function strokePath(p: TerrainPoint, first: boolean): void {
  if (!file) return;
  if (first) {
    compressPending(undoStack);
    strokeBefore = snapshot();
    pathMoved = false;
    if (!currentPath()) {
      addPath('road', false);
      pathMoved = true;
    }
    const path = currentPath()!;
    const tol = Math.max(1.5, path.width / 2);
    let best = -1;
    let bestD = tol;
    path.points.forEach(([x, z], k) => {
      const d = Math.hypot(x - p.x, z - p.z);
      if (d < bestD) {
        bestD = d;
        best = k;
      }
    });
    if (best < 0) {
      // 在曲線上：插在那一段的兩點之間
      const line = path.points.length >= 2 ? samplePath(path.points, 0.5) : [];
      let near = Number.POSITIVE_INFINITY;
      let s = 0;
      for (const q of line) {
        const d = Math.hypot(q.x - p.x, q.z - p.z);
        if (d < near) {
          near = d;
          s = q.s;
        }
      }
      if (near < tol && line.length) {
        // 第幾段：控制點在曲線上的位置
        let seg = 0;
        for (let k = 1; k < path.points.length; k++) {
          const ctrl = line.find((q) => Math.hypot(q.x - path.points[k][0], q.z - path.points[k][1]) < 1e-6);
          if (ctrl && ctrl.s < s) seg = k;
        }
        path.points.splice(seg + 1, 0, [p.x, p.z]);
        best = seg + 1;
      } else {
        path.points.push([p.x, p.z]);
        best = path.points.length - 1;
      }
      pathMoved = true;
    }
    dragPoint = best;
    selectedPoint = best;
  } else if (dragPoint >= 0) {
    const path = currentPath();
    if (!path) return;
    const [x, z] = path.points[dragPoint];
    if (Math.hypot(x - p.x, z - p.z) > 1e-3) {
      path.points[dragPoint] = [p.x, p.z];
      pathMoved = true;
    }
  }
  showPathGuide();
}

function deletePathPoint(): void {
  const path = currentPath();
  if (!path || selectedPoint < 0 || selectedPoint >= path.points.length) return;
  pushUndo();
  path.points.splice(selectedPoint, 1);
  selectedPoint = Math.min(selectedPoint, path.points.length - 1);
  view.refreshPaths();
  renderPaths();
}

function addPath(kind: 'road' | 'river', undoable = true): void {
  if (!file) return;
  if (undoable) pushUndo();
  file.paths ??= [];
  const n = file.paths.filter((p) => p.kind === kind).length + 1;
  const road = file.layers.findIndex(
    (l) => l.surface === 'dirt' || l.surface === 'gravel' || /路|泥|碎石/.test(l.name),
  );
  const def: TerrainPathDef =
    kind === 'road'
      ? { name: `路 ${n}`, kind, points: [], width: 4, falloff: 3, ...(road >= 0 ? { layer: road } : {}) }
      : { name: `河 ${n}`, kind, points: [], width: 6, falloff: 4, depth: 2, color: '#3a8fa0', flow: 1.2 };
  file.paths.push(def);
  selectedPath = file.paths.length - 1;
  selectedPoint = -1;
  prefs.set('mode', 'path');
  renderTools();
  renderPaths();
}

/** 套用到地形（全部或其中一條） */
function applyPaths(which?: number): void {
  if (!file || !data || !file.paths?.length) return;
  pushUndo();
  let rect: GridRect | null = null;
  file.paths.forEach((path, i) => {
    if (which !== undefined && i !== which) return;
    const r = applyPath(data!, path);
    if (r)
      rect = rect
        ? {
            c0: Math.min(rect.c0, r.c0),
            r0: Math.min(rect.r0, r.r0),
            c1: Math.max(rect.c1, r.c1),
            r1: Math.max(rect.r1, r.r1),
          }
        : r;
  });
  if (rect) view.refresh(rect);
  view.refreshFoliage(undefined);
  view.refreshPaths();
  showPathGuide();
  renderTerrainInfo();
}

function renderPaths(): void {
  const box = $('paths');
  box.replaceChildren();
  for (const id of ['addRoadBtn', 'addRiverBtn']) $<HTMLButtonElement>(id).disabled = !file;
  $<HTMLButtonElement>('applyPathsBtn').disabled = !file?.paths?.length;
  if (!file) return;
  const paths = file.paths ?? [];
  if (selectedPath >= paths.length) selectedPath = Math.max(0, paths.length - 1);
  if (!paths.length) box.append(el('p', { class: 'hint' }, '還沒有路或河。'));
  paths.forEach((path, i) => {
    const radio = el('input', { type: 'radio', name: 'selPath', title: '在路／河模式編輯這一條' });
    radio.checked = i === selectedPath;
    radio.onchange = () => {
      selectedPath = i;
      selectedPoint = -1;
      prefs.set('mode', 'path');
      renderTools();
      renderPaths();
    };
    const edit = (fn: () => void, river = false) => {
      pushUndo();
      fn();
      if (river) view.refreshPaths();
      showPathGuide();
    };
    const name = el('input', { class: 'name', value: path.name, title: '名稱' });
    name.onchange = () => edit(() => (path.name = name.value.trim() || path.name));
    const del = el('button', { class: 'del ghost', title: '刪除這條曲線（已經套用到地形的不會還原）' }, '✕');
    del.onclick = () =>
      edit(() => {
        file!.paths!.splice(i, 1);
        if (!file!.paths!.length) delete file!.paths;
        selectedPoint = -1;
        view.refreshPaths();
        renderPaths();
      });
    const num = (label: string, value: number, attrs: Record<string, string>, apply: (v: number) => void) => {
      const input = el('input', { type: 'number', value: String(value), ...attrs });
      input.onchange = () => {
        const v = Number(input.value);
        if (Number.isFinite(v)) edit(() => apply(v), true);
      };
      return [el('span', {}, label), input];
    };
    const layer = el('select', { title: '路面（河床）畫哪一層貼圖' }) as HTMLSelectElement;
    layer.append(el('option', { value: '' }, '不畫貼圖'));
    file!.layers.forEach((l, k) => layer.append(el('option', { value: String(k) }, `${k + 1}. ${l.name}`)));
    layer.value = path.layer === undefined ? '' : String(path.layer);
    layer.onchange = () =>
      edit(() => {
        if (layer.value === '') delete path.layer;
        else path.layer = Number(layer.value);
      });
    const clear = el('input', { type: 'checkbox', title: '套用時清掉路上、河裡的植被' }) as HTMLInputElement;
    clear.checked = path.clearFoliage !== false;
    clear.onchange = () =>
      edit(() => {
        if (clear.checked) delete path.clearFoliage;
        else path.clearFoliage = false;
      });
    const apply = el('button', { title: '這一條套用到地形（可以復原）' }, '套用') as HTMLButtonElement;
    apply.disabled = path.points.length < 2;
    apply.onclick = () => applyPaths(i);
    const grid = el(
      'div',
      { class: 'grid' },
      ...num(
        '寬、軟邊',
        path.width,
        { min: '0.5', step: '0.5', title: '寬（公尺）' },
        (v) => (path.width = Math.max(0.5, v)),
      ),
      el('input', {}),
    );
    // 寬、軟邊同一列
    const falloff = el('input', {
      type: 'number',
      value: String(path.falloff ?? path.width / 2),
      min: '0',
      step: '0.5',
      title: '兩側漸變回原本地面的寬度（公尺）',
    });
    falloff.onchange = () => {
      const v = Number(falloff.value);
      if (Number.isFinite(v)) edit(() => (path.falloff = Math.max(0, v)));
    };
    grid.lastElementChild!.replaceWith(falloff);
    grid.append(el('span', {}, '貼圖'), layer, el('label', { title: '套用時清掉植被' }, clear, '清植被'));
    if (path.kind === 'river') {
      grid.append(
        ...num(
          '深度、流速',
          path.depth ?? 2,
          { min: '0.1', step: '0.5', title: '深度（公尺）' },
          (v) => (path.depth = Math.max(0.1, v)),
        ),
      );
      const flow = el('input', {
        type: 'number',
        value: String(path.flow ?? 1.2),
        min: '0',
        step: '0.1',
        title: '流速',
      });
      flow.onchange = () => {
        const v = Number(flow.value);
        if (Number.isFinite(v)) edit(() => (path.flow = Math.max(0, v)), true);
      };
      grid.append(flow);
      const color = el('input', {
        type: 'color',
        value: path.color ?? '#3a8fa0',
        title: '水的顏色',
      }) as HTMLInputElement;
      color.onchange = () => edit(() => (path.color = color.value), true);
      const fall = el('input', {
        type: 'checkbox',
        title: '河很陡的地方變成瀑布（白色的水、流得快）',
      }) as HTMLInputElement;
      fall.checked = path.waterfall !== false;
      fall.onchange = () =>
        edit(() => {
          if (fall.checked) delete path.waterfall;
          else path.waterfall = false;
        }, true);
      grid.append(el('span', {}, '顏色'), color, el('label', { title: '陡的地方變成瀑布' }, fall, '瀑布'));
    } else {
      // 路：路面網格、橋、隧道口（改了馬上重建網格；橋不壓平地面）
      const check = (key: 'mesh' | 'bridge', label: string, title: string) => {
        const c = el('input', { type: 'checkbox', title }) as HTMLInputElement;
        c.checked = !!path[key];
        c.onchange = () =>
          edit(() => {
            if (c.checked) path[key] = true;
            else delete path[key];
            renderPaths();
          }, true);
        return el('label', { title }, c, label);
      };
      const tunnel = el('select', {
        title: '隧道口：在起點、終點或兩端放拱門（隧道用「洞」挖地面、接上模型）',
      }) as HTMLSelectElement;
      for (const [v, t] of [
        ['', '沒有隧道口'],
        ['start', '起點'],
        ['end', '終點'],
        ['both', '兩端'],
      ])
        tunnel.append(el('option', { value: v }, t));
      tunnel.value = path.tunnel ?? '';
      tunnel.onchange = () =>
        edit(() => {
          if (tunnel.value) path.tunnel = tunnel.value as 'start' | 'end' | 'both';
          else delete path.tunnel;
        }, true);
      const roadColor = el('input', {
        type: 'color',
        value: path.roadColor ?? (path.bridge ? '#8d8a82' : '#55524d'),
        title: '路面、橋、隧道口的顏色',
      }) as HTMLInputElement;
      roadColor.onchange = () => edit(() => (path.roadColor = roadColor.value), true);
      grid.append(
        el('span', {}, '網格'),
        check('mesh', '路面', '產生路面的網格（貼著地面，兩側有路緣）'),
        check(
          'bridge',
          '橋',
          '橋：不壓平地面，橋面從起點的地面直直拉到終點的地面，有欄杆、橋墩（試玩、遊戲裡走得上去）',
        ),
        el('span', {}, '隧道、顏色'),
        tunnel,
        roadColor,
      );
      if (path.mesh && !path.bridge)
        grid.append(
          ...num(
            '路緣（m）',
            path.curb ?? 0.15,
            { min: '0', max: '5', step: '0.05', title: '路緣的高度（0：沒有路緣）' },
            (v) => (path.curb = Math.max(0, Math.min(5, v))),
          ),
          el('span', {}),
        );
    }
    const row = el(
      'div',
      { class: `layer fol${i === selectedPath ? ' selected' : ''}` },
      radio,
      name,
      el('span', { class: 'count' }, `${path.kind === 'road' ? '路' : '河'}・${path.points.length} 點`),
      del,
    );
    row.append(
      el(
        'div',
        { class: 'sub', style: 'flex-direction:column;align-items:stretch' },
        grid,
        el('div', { class: 'btns' }, apply, sweepButton(path)),
      ),
    );
    box.append(row);
  });
  showPathGuide();
}

/** 曲線筆刷：用現在的高度筆刷沿著這條曲線刷一次 */
function sweepButton(path: TerrainPathDef): HTMLButtonElement {
  const b = el(
    'button',
    {
      title:
        '用現在的高度筆刷（「高度」模式選的升高、降低、平滑、整平、雜訊、梯田或侵蝕，和半徑、強度、軟邊、形狀、遮罩）沿著這條曲線刷一次：山脊線、峽谷（可以復原）',
    },
    '沿著刷',
  ) as HTMLButtonElement;
  b.disabled = path.points.length < 2;
  b.onclick = () => {
    const tool = prefs.get('tool') as HeightTool;
    if (!SWEEP_TOOLS.includes(tool)) {
      setStatus('沿著刷：先在「高度」模式選升高、降低、平滑、整平、雜訊、梯田或侵蝕', true);
      return;
    }
    sweepPath(path, tool);
  };
  return b;
}

/** 沿著曲線刷得了的高度筆刷 */
const SWEEP_TOOLS: HeightTool[] = ['raise', 'lower', 'smooth', 'flatten', 'noise', 'terrace', 'erode'];

/** 沿著曲線每隔半徑的 1/4 刷一下（每一下當成 1/30 秒）；整平：照曲線上那一點原本的高度 */
function sweepPath(path: TerrainPathDef, tool: HeightTool): void {
  if (!data || !file) return;
  pushUndo();
  const hm = data.heights;
  const base = brushAt({ x: 0, z: 0, y: 0 } as TerrainPoint, 1);
  const k = base.strength;
  const strength =
    tool === 'smooth' || tool === 'flatten' || tool === 'terrace'
      ? k * 3
      : tool === 'erode'
        ? k * 12
        : k * Math.max(1, base.radius) * 0.8;
  const line = samplePath(path.points, Math.max(0.25, base.radius / 4));
  let rect: GridRect | null = null;
  for (const p of line) {
    const target = hm.sample(p.x, p.z);
    for (const m of mirrorsOf(p.x, p.z)) {
      const r = applyHeightBrush(hm, tool, { ...mirrorBrush({ ...base, x: p.x, z: p.z }, m), strength }, 1 / 30, {
        target,
        noiseScale: Math.max(2, base.radius / 2),
        seed: tool === 'erode' ? Math.floor(Math.random() * 1e9) : 7,
        step: prefs.get('terraceStep'),
      });
      if (r) rect = rect ? unionRect(rect, r) : r;
    }
  }
  if (rect) view.refresh(rect);
  renderTerrainInfo();
  setStatus(`沿著「${path.name}」刷了一次${TOOL_NAMES[tool]}（⌘/Ctrl+Z 復原）`, true);
}

$('addRoadBtn').onclick = () => addPath('road');
$('addRiverBtn').onclick = () => addPath('river');
$('applyPathsBtn').onclick = () => applyPaths();

// ───────── 事件 ─────────

$('fileSelect').onchange = (e) => {
  const v = (e.target as HTMLSelectElement).value;
  if (v && v !== fileName) void open(v);
};
$('newBtn').onclick = () => void newTerrain();
$('saveBtn').onclick = () => void save();
$('deleteBtn').onclick = () => void remove();
$('undoBtn').onclick = undo;
$('redoBtn').onclick = redo;
$('copyBtn').onclick = () => void navigator.clipboard.writeText($('codeBox').textContent ?? '');
for (const b of $('modeSwitch').querySelectorAll<HTMLButtonElement>('button'))
  b.onclick = () => {
    prefs.set('mode', b.dataset.mode as Mode);
    renderTools();
    renderFoliage();
  };
for (const b of $('toolSeg').querySelectorAll<HTMLButtonElement>('button'))
  b.onclick = () => {
    prefs.set('tool', b.dataset.tool as Tool);
    renderTools();
  };
for (const key of ['radius', 'strength', 'falloff'] as const)
  $<HTMLInputElement>(key).oninput = (e) => {
    prefs.set(key, Number((e.target as HTMLInputElement).value));
    renderTools();
  };
$('sizeX').onchange = resize;
$('sizeZ').onchange = resize;
$('resolution').onchange = resample;
$('importBtn').onclick = () => $<HTMLInputElement>('importFile').click();
$<HTMLInputElement>('importFile').onchange = (e) => {
  const input = e.target as HTMLInputElement;
  const f = input.files?.[0];
  input.value = '';
  if (f) void importHeightmap(f);
};
$('noiseBtn').onclick = () => regenerate(false);
$('flatBtn').onclick = () => regenerate(true);
$('addLayerBtn').onclick = () => addLayer();
$('addFoliageBtn').onclick = addFoliage;
$<HTMLInputElement>('waterOn').onchange = () => {
  if (!file || !data) return;
  pushUndo();
  if ($<HTMLInputElement>('waterOn').checked) {
    const [lo, hi] = data.heights.range();
    file.water = defaultTerrainWater(Math.round((lo + (hi - lo) * 0.3) * 10) / 10);
  } else delete file.water;
  view.rebuild();
  renderWater();
};
for (const [id, live, apply] of [
  ['waterLevel', true, (w, v) => (w.level = Number(v))],
  ['waterLevelNum', false, (w, v) => (w.level = Number(v) || 0)],
  ['waterColor', true, (w, v) => (w.color = v)],
  ['waterDeep', true, (w, v) => (w.deepColor = v)],
  ['waterDepth', false, (w, v) => (w.depth = Math.max(0.1, Number(v) || 1))],
  ['waterOpacity', false, (w, v) => (w.opacity = Number(v))],
  ['waterWaves', false, (w, v) => (w.waves = Number(v))],
  ['waterSwell', false, (w, v) => (w.swell = Math.max(0, Math.min(20, Number(v) || 0)))],
  ['waterWind', false, (w, v) => (w.wind = Math.max(0, Math.min(360, Number(v) || 0)))],
  [
    'waterExtend',
    false,
    (w, v) => {
      const n = Math.max(0, Math.min(5000, Number(v) || 0));
      if (n > 0) w.extend = n;
      else delete w.extend;
    },
  ],
  ['waterSeed', false, (w, v) => (w.seed = Math.max(1, Math.round(Number(v) || 1)))],
  ['waterReflection', false, (w, v) => (w.reflection = Number(v))],
  ['waterSky', true, (w, v) => (w.sky = v)],
] as [string, boolean, (w: NonNullable<TerrainFile['water']>, v: string) => void][]) {
  const input = $<HTMLInputElement>(id);
  if (live) input.oninput = () => editWater((w) => apply(w, input.value), true);
  input.onchange = () => editWater((w) => apply(w, input.value), false);
}
$('placeBtn').onclick = () => {
  prefs.set('place', !prefs.get('place'));
  renderTools();
  renderFoliage();
};
// 拖風向時先顯示角度（放開才重建水面）
$<HTMLInputElement>('waterWind').addEventListener('input', (e) => {
  $('waterWindVal').textContent = `${(e.target as HTMLInputElement).value}°`;
});
$('waterSeedBtn').onclick = () => editWater((w) => (w.seed = 1 + Math.floor(Math.random() * 9999)), false);
$<HTMLInputElement>('waterUnder').onchange = (e) =>
  editWater((w) => {
    if ((e.target as HTMLInputElement).checked) delete w.underwater;
    else w.underwater = false;
  }, false);
$('eraseBtn').onclick = () => {
  prefs.set('erase', !prefs.get('erase'));
  renderTools();
};
$('addRuleBtn').onclick = addRule;
/** 洞的邊緣的岩石：開關、大小、顏色 */
function renderRim(): void {
  const rim = file?.holeRim;
  $<HTMLInputElement>('rimOn').checked = !!rim;
  $<HTMLInputElement>('rimOn').disabled = !file;
  $<HTMLInputElement>('rimSize').value = String(rim?.size ?? 1);
  $<HTMLInputElement>('rimColor').value = rim?.color ?? '#7d776c';
  $<HTMLInputElement>('rimSize').disabled = $<HTMLInputElement>('rimColor').disabled = !rim;
}
function editRim(fn: (r: NonNullable<TerrainFile['holeRim']>) => void): void {
  if (!file) return;
  pushUndo();
  file.holeRim ??= {};
  fn(file.holeRim);
  view.refreshHoles();
  renderRim();
}
$<HTMLInputElement>('rimOn').onchange = (e) => {
  if (!file) return;
  if ((e.target as HTMLInputElement).checked) editRim(() => {});
  else {
    pushUndo();
    delete file.holeRim;
    view.refreshHoles();
    renderRim();
  }
};
$<HTMLInputElement>('rimSize').onchange = (e) =>
  editRim((r) => {
    const v = Number((e.target as HTMLInputElement).value);
    if (v > 0 && v !== 1) r.size = Math.min(10, v);
    else delete r.size;
  });
$<HTMLInputElement>('rimColor').onchange = (e) => editRim((r) => (r.color = (e.target as HTMLInputElement).value));
$('hydraulicBtn').onclick = () => erodeAll('hydraulic');
$('thermalBtn').onclick = () => erodeAll('thermal');
$('shapeFile').onchange = (e) => {
  const input = e.target as HTMLInputElement;
  const f = input.files?.[0];
  input.value = '';
  if (f) void importShape(f);
};
$<HTMLInputElement>('brushAngle').oninput = (e) => {
  prefs.set('angle', Number((e.target as HTMLInputElement).value));
  renderBrush();
};
for (const [id, key] of [
  ['brushRandom', 'randomAngle'],
  ['maskSlopeOn', 'maskSlopeOn'],
  ['maskHeightOn', 'maskHeightOn'],
  ['maskLayerOn', 'maskLayerOn'],
  ['pressureStrength', 'pressureStrength'],
  ['pressureSize', 'pressureSize'],
  ['flattenFixed', 'flattenFixed'],
] as const)
  $<HTMLInputElement>(id).onchange = (e) => {
    prefs.set(key, (e.target as HTMLInputElement).checked);
    renderBrush();
  };
for (const [lo, hi, key] of [
  ['maskSlopeMin', 'maskSlopeMax', 'maskSlope'],
  ['maskHeightMin', 'maskHeightMax', 'maskHeight'],
] as const) {
  const apply = () => {
    const a = Number($<HTMLInputElement>(lo).value);
    const b = Number($<HTMLInputElement>(hi).value);
    if (Number.isFinite(a) && Number.isFinite(b)) prefs.set(key, [Math.min(a, b), Math.max(a, b)]);
    renderBrush();
  };
  $(lo).onchange = apply;
  $(hi).onchange = apply;
}
$<HTMLSelectElement>('maskLayer').onchange = (e) => {
  prefs.set('maskLayer', Number((e.target as HTMLSelectElement).value));
  renderBrush();
};
for (const [id, key, min] of [
  ['terraceStep', 'terraceStep', 0.1],
  ['stampHeight', 'stampHeight', Number.NEGATIVE_INFINITY],
  ['flattenHeight', 'flattenHeight', Number.NEGATIVE_INFINITY],
  ['erosionAmount', 'erosionAmount', 0.1],
  ['talus', 'talus', 5],
] as const)
  $<HTMLInputElement>(id).onchange = (e) => {
    const v = Number((e.target as HTMLInputElement).value);
    if (Number.isFinite(v)) prefs.set(key, Math.max(min, v));
    renderBrush();
  };
$<HTMLSelectElement>('symmetry').onchange = (e) => {
  prefs.set('symmetry', (e.target as HTMLSelectElement).value as Symmetry);
  renderBrush();
};
$('planeResetBtn').onclick = () => {
  planeDef = null;
  view.setGuide(null);
  view.setMarkers([], -1);
  renderBrush();
};
$('autoPaintBtn').onclick = applyAutoPaint;
$<HTMLInputElement>('noiseHeight').value = '12';
$<HTMLInputElement>('noiseScale').value = '40';
$<HTMLInputElement>('noiseSeed').value = '1';

const TOOL_KEYS: Record<string, Tool> = {
  KeyQ: 'raise',
  KeyW: 'lower',
  KeyE: 'smooth',
  KeyR: 'flatten',
  KeyT: 'noise',
  KeyY: 'terrace',
  KeyU: 'ramp',
  KeyI: 'stamp',
  KeyO: 'erode',
  KeyH: 'hole',
  KeyJ: 'plane',
  KeyK: 'smudge',
  KeyL: 'pinch',
};

/** 數字鍵 4～9 選第 1～6 層（種）；Tab／Shift+Tab 輪流換（第 7、8 層也換得到） */
function cycleSlot(delta: number): void {
  if (!file) return;
  if (prefs.get('mode') === 'foliage') {
    const n = file.foliage.length;
    if (n) selectFoliage((paintFoliage + delta + n) % n);
  } else {
    const n = file.layers.length;
    selectLayer((paintLayer + delta + n) % n);
  }
}
addEventListener('keydown', (e) => {
  if (dialogOpen()) return;
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.code === 'KeyS') {
    e.preventDefault();
    void save();
    return;
  }
  if (mod && e.code === 'KeyZ') {
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
    return;
  }
  const target = e.target as HTMLElement;
  if (target.closest('input, select, textarea')) return;
  // 使用說明：? 打開或關掉（全形的？也可以），說明開著時 Esc 關掉
  if (!mod && !view.playing && (e.key === '?' || e.key === '？')) {
    e.preventDefault();
    if ($('guide').hidden) showGuide(0);
    else closeGuide();
    return;
  }
  if (e.code === 'Escape' && !$('guide').hidden) {
    closeGuide();
    return;
  }
  if (e.code === 'Escape' && lakePick) {
    lakePick = false;
    setStatus(null);
    return;
  }
  if (mod && (e.code === 'KeyC' || e.code === 'KeyX' || e.code === 'KeyV') && prefs.get('mode') === 'select') {
    e.preventDefault();
    if (e.code === 'KeyV') startPaste();
    else copySelection(e.code === 'KeyX');
    return;
  }
  if (prefs.get('mode') === 'select' && !mod) {
    if (e.code === 'Escape' && (pasting || selection)) {
      if (pasting) pasting = false;
      else selection = null;
      renderSelect();
      return;
    }
    if (e.code === 'Comma' || e.code === 'Period') {
      clipTransform.turns = (clipTransform.turns + (e.code === 'Period' ? 1 : 3)) % 4;
      renderSelect();
      return;
    }
  }
  // 數字鍵盤：7 正上方、1 前面、3 右邊（⌘/Ctrl：後面、左邊），和 Blender 一樣
  const viewKey = { Numpad7: [0, 1, 0], Numpad1: [0, 0, 1], Numpad3: [1, 0, 0] }[e.code];
  if (viewKey && !e.altKey) {
    e.preventDefault();
    const [x, y, z] = viewKey;
    view.viewFrom(new THREE.Vector3(mod && !y ? -x : x, y, mod && !y ? -z : z));
    return;
  }
  if (mod || e.altKey) return;
  if (e.code === 'Tab' && e.shiftKey && (prefs.get('mode') === 'paint' || prefs.get('mode') === 'foliage')) {
    e.preventDefault();
    cycleSlot(-1);
    return;
  }
  if (e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
    const b = bookmarks()[Number(e.code.slice(5)) - 1];
    if (b) view.setCamera(b);
    return;
  }
  if (e.code === 'Digit1' || e.code === 'Digit2' || e.code === 'Digit3') {
    prefs.set('mode', (['height', 'paint', 'foliage'] as const)[Number(e.code.slice(5)) - 1]);
    renderTools();
    renderFoliage();
  } else if (e.code === 'Tab' && (prefs.get('mode') === 'paint' || prefs.get('mode') === 'foliage')) {
    // Tab／Shift+Tab：換下一層（上一層）
    e.preventDefault();
    cycleSlot(e.shiftKey ? -1 : 1);
  } else if (/^Digit[4-9]$/.test(e.code)) {
    // 4～9：貼圖模式選層、植被模式選植被（第 7、8 個用 Tab）
    const i = Number(e.code.slice(5)) - 4;
    if (prefs.get('mode') === 'foliage') {
      if (file && i < file.foliage.length) selectFoliage(i);
    } else if (file && i < file.layers.length) selectLayer(i);
  } else if (e.code === 'KeyG') {
    prefs.set('place', !prefs.get('place'));
    prefs.set('mode', 'foliage');
    renderTools();
    renderFoliage();
  } else if (prefs.get('mode') === 'foliage' && prefs.get('place') && placeKey(e)) {
    e.preventDefault();
  } else if (prefs.get('mode') === 'props' && propsKey(e)) {
    e.preventDefault();
  } else if (prefs.get('mode') === 'decal' && decalKey(e)) {
    e.preventDefault();
  } else if (e.code === 'KeyV') {
    prefs.set('mode', 'decal');
    renderTools();
  } else if (e.code === 'KeyC') {
    prefs.set('mode', 'props');
    renderTools();
  } else if (e.code === 'KeyN') {
    prefs.set('mode', 'measure');
    renderTools();
  } else if (e.code === 'KeyX') {
    prefs.set('erase', !prefs.get('erase'));
    renderTools();
  } else if (TOOL_KEYS[e.code]) {
    prefs.set('tool', TOOL_KEYS[e.code]);
    prefs.set('mode', 'height');
    renderTools();
  } else if (e.code === 'BracketLeft' || e.code === 'BracketRight') {
    const r = prefs.get('radius');
    prefs.set('radius', Math.max(0.5, Math.min(60, r * (e.code === 'BracketLeft' ? 0.8 : 1.25))));
    renderTools();
  } else if (e.code === 'KeyF') view.frameAll();
  else if (e.code === 'KeyP') {
    prefs.set('mode', 'path');
    renderTools();
  } else if (e.code === 'KeyB') {
    prefs.set('mode', 'select');
    renderTools();
  } else if ((e.code === 'Delete' || e.code === 'Backspace') && prefs.get('mode') === 'path') {
    e.preventDefault();
    deletePathPoint();
  } else if (e.code === 'KeyM') {
    prefs.set('minimap', !prefs.get('minimap'));
    renderOverlay();
  } else if (e.code === 'Enter') startPlay();
});

// ───────── 筆刷預設 ─────────

const PRESET_KEYS = [
  'mode',
  'tool',
  'radius',
  'strength',
  'falloff',
  'shape',
  'angle',
  'randomAngle',
  'maskSlopeOn',
  'maskSlope',
  'maskHeightOn',
  'maskHeight',
  'terraceStep',
  'stampHeight',
] as const;

/** 現在的筆刷設定 */
function currentPreset(name: string): BrushPreset {
  const p = { name } as Record<string, unknown>;
  for (const k of PRESET_KEYS) p[k] = structuredClone(prefs.get(k));
  return p as unknown as BrushPreset;
}

/** 套用預設（沒寫的設定不變） */
function applyPreset(p: Partial<BrushPreset>): void {
  for (const k of PRESET_KEYS) {
    const v = p[k];
    if (v !== undefined) prefs.set(k, structuredClone(v) as never);
  }
  if (prefs.get('mode') === 'foliage') prefs.set('place', false);
  renderTools();
  renderFoliage();
}

function renderPresets(): void {
  const box = $('presets');
  box.replaceChildren();
  for (const p of BUILTIN_PRESETS) {
    const b = el('button', { class: 'chip ghost', title: p.tip }, p.name) as HTMLButtonElement;
    b.onclick = () => applyPreset(p);
    box.append(b);
  }
  prefs.get('presets').forEach((p, i) => {
    const x = el('span', { class: 'x', title: '刪掉這個預設' }, '✕');
    const b = el(
      'button',
      { class: 'chip', title: `${p.name}：半徑 ${p.radius} m、強度 ${p.strength}` },
      p.name,
      x,
    ) as HTMLButtonElement;
    b.onclick = (e) => {
      if ((e.target as HTMLElement) === x) {
        prefs.set(
          'presets',
          prefs.get('presets').filter((_, k) => k !== i),
        );
        renderPresets();
      } else applyPreset(p);
    };
    box.append(b);
  });
  const add = el(
    'button',
    { class: 'chip ghost', title: '把現在的工具、半徑、強度、軟邊、形狀、只畫在… 存成一個預設' },
    '＋ 存成預設',
  ) as HTMLButtonElement;
  add.onclick = async () => {
    const name = await showPrompt('預設的名稱', '我的筆刷', {
      title: '存成筆刷預設',
      validate: (v) => (v.trim() ? null : '請輸入名稱'),
    });
    if (name === null) return;
    const list = prefs.get('presets').filter((p) => p.name !== name.trim());
    prefs.set('presets', [...list, currentPreset(name.trim())]);
    renderPresets();
  };
  box.append(add);
}

// ───────── 提示列、第一次使用的說明 ─────────

const SYMMETRY_NAMES: Record<Symmetry, string> = { none: '不對稱', x: '左右', z: '前後', xz: '四向' };

/** 每個工具的提示 */
const TOOL_HINTS: Record<Tool, string> = {
  raise: '升高：按住左鍵拖曳，地面往上長。[ ] 調整半徑',
  lower: '降低：按住左鍵拖曳往下挖。[ ] 調整半徑',
  smooth: '平滑：拖曳把尖角、鋸齒磨平',
  flatten: '整平：拖過的地方整平到「按下的地方」的高度',
  noise: '雜訊：拖曳加上自然的起伏',
  terrace: '梯田：拖曳變成一階一階的（每階的高度在右邊「筆刷」）',
  ramp: '坡道：從起點按住拖到終點，放開時拉出平順的斜坡（寬度是筆刷的直徑）',
  stamp: '蓋章：點一下印上筆刷形狀（右邊「筆刷」選形狀、設高度；「選取」模式可以把地形存成印章）',
  erode: '侵蝕：拖曳模擬雨水沖刷，出現溝壑',
  hole: '洞：拖曳在地形上挖洞；X 切換成「補回去」',
  plane: '斜面整平：先拖曳一條線（從一點拖到另一點）設定斜面，再拖曳把地面整平到斜面；⌘/Ctrl＋拖曳重新設定',
  smudge: '推移：拖曳把地形往移動的方向推（推動山脊、山丘）',
  pinch: '收縮：拖曳把地形往筆刷中心收（稜線、山脊變尖）',
};

/** 暫時蓋過提示的文字（選取範圍、試玩…）；null：回到工具的提示 */
let statusOverride: string | null = null;

/**
 * @param sticky 換了模式、工具也留著，直到下一次畫（試玩的結果）
 */
function setStatus(text: string | null, sticky = false): void {
  statusOverride = text;
  statusSticky = sticky;
  renderStatus();
}
/** 蓋過提示的文字留著，直到下一次畫（試玩的結果） */
let statusSticky = false;

function renderStatus(): void {
  const bar = $('statusBar');
  if (!data || view.playing) {
    bar.textContent = '';
    return;
  }
  const mode = prefs.get('mode');
  let text = statusOverride ?? '';
  if (!statusOverride || (mode !== 'select' && !statusSticky)) {
    if (mode !== 'select') statusOverride = null;
    if (mode === 'height')
      text =
        TOOL_HINTS[prefs.get('tool')] +
        (prefs.get('erase') && prefs.get('tool') === 'hole' ? '（現在是補回去）' : '') +
        (prefs.get('tool') === 'flatten'
          ? prefs.get('flattenFixed')
            ? `（固定高度 ${prefs.get('flattenHeight')} m；⌘/Ctrl＋點一下吸取別的高度）`
            : '；⌘/Ctrl＋點一下吸取那裡的高度'
          : '');
    else if (mode === 'paint')
      text = `貼圖：拖曳畫上「${file?.layers[paintLayer]?.name ?? ''}」。4～9 或 Tab 換層；右邊「地表」換貼圖、顏色`;
    else if (mode === 'foliage')
      text = prefs.get('place')
        ? '單棵：點一下放一棵，拖曳移動；⌘/Ctrl＋點一下加選、⌘/Ctrl＋拖曳框選；, . 旋轉、- = 大小、Delete 刪掉；G 回到畫密度'
        : file?.foliage.length
          ? `植被：拖曳畫「${file.foliage[paintFoliage]?.name ?? ''}」的密度${prefs.get('erase') ? '（現在是擦掉，X 切換）' : '；X 擦掉'}；G 一棵一棵擺放`
          : '植被：右邊「物件庫」或「植被」先加一種';
    else if (mode === 'path')
      text = '路／河：點一下加一點（點在曲線上是插入），拖曳移動點，Delete 刪掉選取的點；右邊按「套用」';
    else if (mode === 'select' && !text) text = '選取：拖曳框出一塊範圍';
    else if (mode === 'props')
      text = prefs.get('propModel')
        ? `物件：點一下放「${prefs.get('propModel').replace(/^.*\//, '')}」，點在物件上選它、拖曳移動；⌘/Ctrl＋點一下加選、⌘/Ctrl＋拖曳框選；, . 旋轉、- = 大小、Delete 刪掉`
        : '物件：右邊「物件」先選一個模型（專案 public 裡的 .glb），再點地形放上去';
    else if (mode === 'decal')
      text = `貼花：點一下貼「${decalLabel(prefs.get('decalKind'))}」，點在貼花上選它、拖曳移動；⌘/Ctrl＋點一下加選、⌘/Ctrl＋拖曳框選；, . 旋轉、- = 大小、Delete 刪掉`;
    else if (mode === 'measure') text = measureText();
  }
  // 只畫在…（遮罩開著時提醒，免得以為筆刷壞了）
  if (mode === 'height' || mode === 'paint' || mode === 'foliage') {
    const masks: string[] = [];
    if (prefs.get('maskSlopeOn')) masks.push(`坡度 ${prefs.get('maskSlope').join('～')}°`);
    if (prefs.get('maskHeightOn')) masks.push(`高度 ${prefs.get('maskHeight').join('～')} m`);
    if (prefs.get('maskLayerOn')) masks.push(`貼圖「${file?.layers[prefs.get('maskLayer')]?.name ?? ''}」`);
    if (masks.length && !(mode === 'foliage' && prefs.get('place'))) text += `　・　只畫在：${masks.join('、')}`;
  }
  const sym = prefs.get('symmetry');
  if (sym !== 'none' && (mode === 'height' || mode === 'paint' || (mode === 'foliage' && !prefs.get('place'))))
    text += `　・　對稱：${SYMMETRY_NAMES[sym]}`;
  const layers = currentHeightLayers();
  if (layers?.layers.length && mode !== 'path' && mode !== 'select')
    text += `　・　畫在圖層「${layers.layers[layers.active]?.name ?? '底圖'}」`;
  bar.textContent = text;
}

const GUIDE_KEY = 'hero-terrain-editor-guide';
const GUIDE_STEPS: [string, string][] = [
  [
    '歡迎使用地形編輯器',
    '上面一排選模式：高度、貼圖、植被、路／河、選取（1、2、3、P、B）。下面的提示列會告訴你現在的工具怎麼用。之後按 ? 或右上角的「？ 說明」再看一次。',
  ],
  [
    '移動視角',
    'Alt＋左鍵或中鍵拖曳：轉動　右鍵拖曳：平移　滾輪：縮放　F：看整塊地形。左上角的軸點一下從那一邊看（Y 是正上方）、拖曳轉動；數字鍵盤 7、1、3 是上、前、右。右上角的小地圖點一下也可以移過去（M 開關）。',
  ],
  [
    '開始畫',
    '左鍵拖曳就是畫。[ ] 調整半徑，上面調強度與軟邊。右邊「筆刷」可以換形狀、設定「只畫在」某個坡度或高度。數位筆的壓力也有用。',
  ],
  [
    '復原與存檔',
    '⌘/Ctrl+Z 復原、⌘/Ctrl+Shift+Z 重做、⌘/Ctrl+S 存檔。沒存的修改每隔一段時間自動備份在這台電腦，當掉或關掉分頁時下次打開可以恢復。',
  ],
  ['試玩', '按 Enter（或小地圖下面的 ▶ 試玩）：在滑鼠指的地方放一個角色走走看。WASD 走、空白鍵跳、Esc 離開。'],
];
let guideStep = 0;

function showGuide(step = 0): void {
  guideStep = step;
  const [title, text] = GUIDE_STEPS[step];
  $('guideSteps').textContent = `${step + 1} / ${GUIDE_STEPS.length}`;
  $('guideTitle').textContent = title;
  $('guideText').textContent = text;
  $<HTMLButtonElement>('guidePrev').disabled = step === 0;
  $('guideNext').textContent = step === GUIDE_STEPS.length - 1 ? '開始' : '下一步';
  $('guide').hidden = false;
}

function closeGuide(): void {
  $('guide').hidden = true;
  storage.setJson(GUIDE_KEY, true);
}

$('guideNext').onclick = () => (guideStep + 1 < GUIDE_STEPS.length ? showGuide(guideStep + 1) : closeGuide());
$('guidePrev').onclick = () => guideStep > 0 && showGuide(guideStep - 1);
$('guideSkip').onclick = closeGuide;
$('guideBtn').onclick = (e) => {
  (e.currentTarget as HTMLElement).blur();
  showGuide(0);
};

// ───────── 選取範圍 ─────────

/** 選取的範圍（地形座標） */
let selection: WorldRect | null = null;
/** 拖曳開始的點 */
let selStart: { x: number; z: number } | null = null;
/** 複製下來的（在這個分頁裡；換地形檔案也還在） */
let clipboard: { clip: RegionClip; items: ClipItems | null; moveFrom: WorldRect | null } | null = null;
/** 貼上時的轉向 */
const clipTransform: ClipTransform = { turns: 0, flipX: false, flipZ: false };
/** 等著點一下貼上 */
let pasting = false;

function strokeSelect(p: TerrainPoint, first: boolean): void {
  if (!file) return;
  if (pasting && clipboard) {
    if (first) pasteAt(p.x, p.z);
    return;
  }
  if (first) selStart = { x: p.x, z: p.z };
  if (selStart) {
    selection = rectFrom(selStart, p, file.size[0], file.size[1]);
    showRect(selection, 0x5ee0ff);
  }
}

/** 長方形的輔助線 */
function showRect(r: WorldRect | null, color: number): void {
  if (!r) return view.setGuide(null);
  view.setGuide(
    [
      { x: r.x0, z: r.z0 },
      { x: r.x1, z: r.z0 },
      { x: r.x1, z: r.z1 },
      { x: r.x0, z: r.z1 },
      { x: r.x0, z: r.z0 },
    ],
    color,
  );
}

function copySelection(move: boolean): void {
  if (!data || !selection) return;
  currentHeightLayers()?.sync(layerSource(data));
  const clip = copyRegion(data, selection, prefs.get('selParts'));
  if (!clip) return;
  const items = file && prefs.get('selParts').objects !== false ? copyItems(file, selection) : null;
  clipboard = { clip, items, moveFrom: move ? { ...selection } : null };
  clipTransform.turns = 0;
  clipTransform.flipX = clipTransform.flipZ = false;
  startPaste();
}

function startPaste(): void {
  if (!clipboard) return;
  pasting = true;
  prefs.set('mode', 'select');
  renderTools();
  const p = view.hoverPoint;
  if (p) showRect(pasteRect(clipboard.clip, clipTransform, p.x, p.z), 0xffd166);
}

function pasteAt(x: number, z: number): void {
  if (!data || !clipboard) return;
  pushUndo();
  const { clip, moveFrom } = clipboard;
  const parts = prefs.get('selParts');
  // 搬移：先把原本的地方弄平（貼上的地方和原本重疊時，貼上的蓋過去）
  if (moveFrom) clearRegion(data, moveFrom, parts);
  if (moveFrom && clipboard.items && file) removeItems(file, moveFrom);
  const used = {
    ...clip,
    heights: parts.heights ? clip.heights : null,
    splat: parts.splat ? clip.splat : null,
    splat2: parts.splat ? clip.splat2 : null,
    foliage: parts.foliage ? clip.foliage : null,
    foliage2: parts.foliage ? clip.foliage2 : null,
  };
  // 複製時沒有植被密度圖、貼上的地方要有：先建一張
  if (used.foliage && !data.foliage)
    data.foliage = new ChannelMap(data.splat.width, data.splat.height, file!.size[0], file!.size[1]);
  if (used.foliage2 && !data.foliage2)
    data.foliage2 = new ChannelMap(data.splat.width, data.splat.height, file!.size[0], file!.size[1]);
  pasteRegion(data, used, clipTransform, x, z, { relative: prefs.get('selRelative') });
  const items = clipboard.items;
  if (items && file) {
    pasteItems(file, items, clipTransform, x, z);
    if (items.props.length || moveFrom) {
      view.refreshProps();
      renderProps();
    }
    if (items.decals?.length || moveFrom) {
      view.refreshDecals();
      renderDecals();
    }
    if (items.paths.length || moveFrom) {
      view.refreshPaths();
      renderPaths();
    }
  }
  // 搬過一次之後，再貼就是複製
  clipboard.moveFrom = null;
  pasting = false;
  selection = pasteRect(clip, clipTransform, x, z);
  view.refresh();
  view.refreshFoliage();
  renderSelect();
  renderTerrainInfo();
  renderFoliageCounts();
}

/** 選取範圍的高度存成筆刷形狀 */
function selectionToStamp(): void {
  if (!data || !selection) return;
  const clip = copyRegion(data, selection, { heights: true, splat: false, foliage: false });
  const stamp = clip && clipToStamp(clip, clipTransform);
  if (!stamp) return;
  setCustomStamp(stamp);
  void showAlert('存成筆刷形狀「自訂」了：「高度」模式選「蓋章」（I），點一下印上（高度在右邊「筆刷」設定）。');
}

function renderSelect(): void {
  const on = prefs.get('mode') === 'select';
  const parts = prefs.get('selParts');
  $<HTMLInputElement>('selHeights').checked = parts.heights;
  $<HTMLInputElement>('selSplat').checked = parts.splat;
  $<HTMLInputElement>('selFoliage').checked = parts.foliage;
  $<HTMLInputElement>('selObjects').checked = parts.objects !== false;
  $<HTMLInputElement>('selRelative').checked = prefs.get('selRelative');
  $<HTMLButtonElement>('selCopyBtn').disabled = $<HTMLButtonElement>('selMoveBtn').disabled = !selection;
  $<HTMLButtonElement>('selStampBtn').disabled = !selection;
  $<HTMLButtonElement>('selPasteBtn').disabled = !clipboard;
  $('selPasteBtn').classList.toggle('active', pasting);
  for (const id of ['selRotateBtn', 'selFlipXBtn', 'selFlipZBtn']) $<HTMLButtonElement>(id).disabled = !clipboard;
  if (!on) return;
  if (pasting && clipboard) {
    const p = view.hoverPoint;
    showRect(p ? pasteRect(clipboard.clip, clipTransform, p.x, p.z) : null, 0xffd166);
    const [sx, sz] = clipSize(clipboard.clip, clipTransform);
    setStatus(`貼上 ${sx.toFixed(1)}×${sz.toFixed(1)} m：點一下放在那裡（, . 轉 90°，Esc 取消）`);
  } else {
    showRect(selection, 0x5ee0ff);
    setStatus(
      selection
        ? `選了 ${(selection.x1 - selection.x0).toFixed(1)}×${(selection.z1 - selection.z0).toFixed(1)} m：⌘/Ctrl+C 複製、⌘/Ctrl+X 搬移`
        : '拖曳框出一塊範圍',
    );
  }
}

$('selCopyBtn').onclick = () => copySelection(false);
$('selMoveBtn').onclick = () => copySelection(true);
$('selPasteBtn').onclick = () => startPaste();
$('selRotateBtn').onclick = () => {
  clipTransform.turns = (clipTransform.turns + 1) % 4;
  renderSelect();
};
$('selFlipXBtn').onclick = () => {
  clipTransform.flipX = !clipTransform.flipX;
  renderSelect();
};
$('selFlipZBtn').onclick = () => {
  clipTransform.flipZ = !clipTransform.flipZ;
  renderSelect();
};
$('selStampBtn').onclick = () => selectionToStamp();
for (const [id, key] of [
  ['selHeights', 'heights'],
  ['selSplat', 'splat'],
  ['selFoliage', 'foliage'],
  ['selObjects', 'objects'],
] as const)
  $<HTMLInputElement>(id).onchange = (e) => {
    prefs.set('selParts', { ...prefs.get('selParts'), [key]: (e.target as HTMLInputElement).checked });
  };
$<HTMLInputElement>('selRelative').onchange = (e) => prefs.set('selRelative', (e.target as HTMLInputElement).checked);

/** 試玩：角色放在滑鼠指的地方（沒有時放在攝影機看的地方） */
function startPlay(): void {
  if (!data || view.playing) return;
  const p = view.hoverPoint;
  view.startPlay(prefs.get('overlaySlope'), p ? { x: p.x, z: p.z } : undefined);
  renderStatus();
  $('viewHint').textContent =
    'WASD：走　Shift：跑　空白鍵：跳　拖曳：轉視角　滾輪：遠近　V：第一／第三人稱　R：回到起點重新計時　Esc：離開試玩';
  $('playHud').hidden = false;
  $('mapPanel').hidden = true;
}
const viewHintText = $('viewHint').textContent;
/** 秒 → 分:秒.十分之一秒 */
const clock = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
view.onPlayTick = (s) => {
  $('playHud').textContent =
    `⏱ ${clock(s.time)}　${s.distance.toFixed(1)} m　${s.speed.toFixed(1)} m/s${s.swimming ? '　🌊 游泳' : ''}${s.firstPerson ? '　第一人稱' : ''}`;
};
view.onPlayEnd = (s) => {
  $('viewHint').textContent = viewHintText;
  $('playHud').hidden = true;
  setStatus(`上次試玩：${clock(s.time)}、走了 ${s.distance.toFixed(1)} m（黃線是走過的路線，下次試玩時清掉）`, true);
  renderOverlay();
};
/** 試玩的角色清單（膠囊＋專案的模型） */
function renderPlayModels(): void {
  const sel = $<HTMLSelectElement>('playModelSel');
  sel.replaceChildren(el('option', { value: '' }, '角色：膠囊'));
  for (const m of models) sel.append(el('option', { value: m }, `角色：${m.replace(/^.*\//, '')}`));
  sel.value = models.includes(prefs.get('playModel')) ? prefs.get('playModel') : '';
}

async function usePlayModel(url: string): Promise<void> {
  prefs.set('playModel', url);
  if (!url) return view.setPlayModel(null);
  try {
    view.setPlayModel(await loadGltf(url.startsWith('/') ? url : `/${url}`));
  } catch (e) {
    view.setPlayModel(null);
    await showAlert(`讀取試玩角色 ${url} 失敗：${(e as Error).message}`);
  }
}
$('playModelSel').onchange = (e) => void usePlayModel((e.target as HTMLSelectElement).value);

$('playBtn').onclick = (e) => {
  (e.currentTarget as HTMLElement).blur();
  startPlay();
};
addEventListener('beforeunload', (e) => {
  if (dirty) e.preventDefault();
});

// ───────── 物件（建築、道具） ─────────

/** 選取的物件（file.props 裡第幾個；可以好幾個） */
let propSel = new Set<number>();
/** 這一筆：拖曳選取的物件（上一下的位置）、⌘/Ctrl＋拖曳框選（開始的點） */
let propDrag: { x: number; z: number } | null = null;
let propBox: { x: number; z: number } | null = null;
let propMoved = false;

/** 物件模式：畫出每一個物件的位置（選取的黃色） */
function showProps(): void {
  if (prefs.get('mode') !== 'props') return;
  view.setMarkers(
    (file?.props ?? []).map((p) => ({ x: p.x, z: p.z })),
    propSel,
  );
}

/** 離 p 最近的物件（3 公尺以內；沒有時 -1） */
function propNear(list: readonly TerrainPropDef[], p: { x: number; z: number }): number {
  let best = -1;
  let bestD = 3;
  list.forEach((m, k) => {
    const d = Math.hypot(m.x - p.x, m.z - p.z);
    if (d < bestD) {
      best = k;
      bestD = d;
    }
  });
  return best;
}

/**
 * 物件模式：點一下放選的模型（點在物件上是選它，選了好幾個時一起拖）；
 * ⌘/Ctrl＋點一下加選、取消選取；⌘/Ctrl＋拖曳框選
 */
function strokeProps(p: TerrainPoint, first: boolean, mod: boolean): void {
  if (!file || !data) return;
  if (first) {
    compressPending(undoStack);
    strokeBefore = snapshot();
    propMoved = false;
    propDrag = propBox = null;
    const list = file.props ?? [];
    const hit = propNear(list, p);
    if (mod) {
      if (hit >= 0) {
        if (propSel.has(hit)) propSel.delete(hit);
        else propSel.add(hit);
      } else propBox = { x: p.x, z: p.z };
    } else if (hit < 0) {
      const model = prefs.get('propModel');
      if (!model) {
        setStatus('物件：右邊「物件」先選一個模型（專案 public 裡的 .glb）', true);
        return;
      }
      const def: TerrainPropDef = { model, x: snapProp(p.x), z: snapProp(p.z), rot: 0 };
      file.props = [...list, def];
      if (prefs.get('propClear')) void setPropClear(def);
      propSel = new Set([file.props.length - 1]);
      propMoved = true;
      view.refreshProps();
      propDrag = { x: p.x, z: p.z };
    } else {
      if (!propSel.has(hit)) propSel = new Set([hit]);
      propDrag = { x: p.x, z: p.z };
    }
    renderProps();
  } else if (propBox) {
    showRect(rectFrom(propBox, p, file.size[0], file.size[1]), 0xffd166);
  } else if (propDrag && file.props) {
    const dx = p.x - propDrag.x;
    const dz = p.z - propDrag.z;
    if (Math.hypot(dx, dz) > 0.05) {
      propDrag = { x: p.x, z: p.z };
      for (const k of propSel) {
        const m = file.props[k];
        if (!m) continue;
        // 貼齊格點時：記住沒貼齊的位置，拖曳才不會卡住
        const raw = propRaw.get(m) ?? { x: m.x, z: m.z };
        raw.x += dx;
        raw.z += dz;
        propRaw.set(m, raw);
        m.x = snapProp(raw.x);
        m.z = snapProp(raw.z);
      }
      view.updateProps();
      propMoved = true;
    }
  }
  if (first || !propBox) showProps();
}

/** 放開滑鼠：框選的範圍裡的都選起來；有改就記錄復原 */
function endProps(before: Snapshot | null): void {
  const box = propBox;
  propBox = propDrag = null;
  const hover = view.hoverPoint;
  if (box && file && hover) {
    showRect(null, 0);
    const r = rectFrom(box, hover, file.size[0], file.size[1]);
    (file.props ?? []).forEach((m, k) => {
      if (m.x >= r.x0 && m.x <= r.x1 && m.z >= r.z0 && m.z <= r.z1) propSel.add(k);
    });
    setStatus(`選了 ${propSel.size} 個物件：拖曳一起移動；, . 旋轉、- = 大小、Delete 刪掉；Esc 取消選取`, true);
  }
  if (before && propMoved) {
    pushUndo(before);
    propsEdited();
  }
  propMoved = false;
  showProps();
  renderProps();
}

/** 拖曳中的物件沒貼齊格點的位置 */
const propRaw = new WeakMap<TerrainPropDef, { x: number; z: number }>();

/** 位置貼齊格點（prefs.propSnap 公尺一格） */
function snapProp(v: number): number {
  const g = prefs.get('propSnap');
  return g > 0 ? round2(Math.round(v / g) * g) : round2(v);
}

/** 物件改了：有清植被的物件時重算植被 */
let hadClear = false;
function propsEdited(): void {
  const has = !!file?.props?.some((p) => (p.clear ?? 0) > 0);
  if (has || hadClear) view.refreshFoliage();
  hadClear = has;
}

/** 清掉附近的植被的半徑：模型底下的長方形的外接圓再多 1 公尺 */
async function setPropClear(def: TerrainPropDef): Promise<void> {
  try {
    const box = await propModelBox(def.model);
    const fp = propFootprint({ ...def, rot: 0 }, box);
    def.clear = round2(Math.hypot(fp.halfX, fp.halfZ) + 1);
    propsEdited();
    renderProps();
  } catch {
    // 模型讀不到：不清
  }
}

/** 模型本身的外框（同一個模型只讀一次） */
const propBoxes = new Map<string, Promise<THREE.Box3>>();
/** 已經載入的模型外框（尋路要同步取得） */
const propBoxReady = new Map<string, THREE.Box3>();

/** 物件當成尋路的障礙物：底下的長方形用一排圓蓋住（模型還沒載入的先略過、同時開始載入） */
function propObstacles(): { x: number; z: number; r: number }[] {
  const out: { x: number; z: number; r: number }[] = [];
  for (const def of file?.props ?? []) {
    if (def.collider === false) continue;
    const box = propBoxReady.get(def.model);
    if (!box) {
      void propModelBox(def.model).catch(() => {});
      continue;
    }
    const fp = propFootprint(def, box);
    const long = fp.halfX >= fp.halfZ;
    const r = Math.min(fp.halfX, fp.halfZ);
    const half = Math.max(fp.halfX, fp.halfZ) - r;
    const n = Math.max(1, Math.ceil((half * 2) / Math.max(r, 0.25)) + 1);
    // 長邊的方向（轉向後的地形座標）
    const ax = long ? Math.cos(fp.angle) : Math.sin(fp.angle);
    const az = long ? -Math.sin(fp.angle) : Math.cos(fp.angle);
    for (let i = 0; i < n; i++) {
      const t = n === 1 ? 0 : -half + (2 * half * i) / (n - 1);
      out.push({ x: fp.x + ax * t, z: fp.z + az * t, r: r * Math.SQRT2 });
    }
  }
  return out;
}

function propModelBox(url: string): Promise<THREE.Box3> {
  let p = propBoxes.get(url);
  if (!p) {
    p = loadGltf(url.startsWith('/') ? url : `/${url}`).then((g) => {
      const box = new THREE.Box3().setFromObject(g.scene);
      propBoxReady.set(url, box);
      return box;
    });
    propBoxes.set(url, p);
    p.catch(() => propBoxes.delete(url));
  }
  return p;
}

/** 整平地基：選取的物件底下整平成它們底下的平均高度，四周平順地接回原本的地面；物件貼回地面 */
async function flattenUnderProps(): Promise<void> {
  if (!file?.props || !data) return;
  const list = [...propSel].filter((k) => file!.props![k]);
  if (!list.length) return;
  let boxes: THREE.Box3[];
  try {
    boxes = await Promise.all(list.map((k) => propModelBox(file!.props![k].model)));
  } catch (e) {
    await showAlert(`讀取模型失敗：${(e as Error).message}`);
    return;
  }
  if (!file.props || !data) return;
  pushUndo();
  let rect: GridRect | null = null;
  list.forEach((k, n) => {
    const def = file!.props![k];
    const fp = propFootprint(def, boxes[n]);
    const target = footprintHeight(data!.heights, fp);
    const r = flattenFootprint(data!.heights, fp, target, 3);
    if (r) rect = rect ? unionRect(rect, r) : r;
    delete def.y;
  });
  if (rect) view.refresh(rect);
  view.updateProps();
  renderTerrainInfo();
  renderProps();
  setStatus(`整平了 ${list.length} 個物件的地基（可以復原）`, true);
}

/** 選取的物件：, . 旋轉、- = 大小、Delete 刪掉、Esc 取消選取；有處理時回傳 true */
function propsKey(e: KeyboardEvent): boolean {
  if (!file?.props) return false;
  const props = file.props;
  const items = [...propSel].filter((k) => props[k]);
  if (!items.length) return false;
  if (e.code === 'Escape') {
    propSel = new Set();
    showProps();
    renderProps();
    return true;
  }
  const change = (fn: (m: TerrainPropDef) => void) => {
    pushUndo();
    for (const k of items) fn(props[k]);
    view.updateProps();
    showProps();
    renderProps();
    propsEdited();
    return true;
  };
  if (e.code === 'Comma' || e.code === 'Period')
    return change((m) => (m.rot = ((((m.rot ?? 0) + (e.code === 'Comma' ? -15 : 15)) % 360) + 360) % 360));
  if (e.code === 'Minus' || e.code === 'Equal')
    return change((m) => (m.scale = round2(Math.max(0.05, (m.scale ?? 1) * (e.code === 'Minus' ? 0.9 : 1.1)))));
  if (e.code === 'Delete' || e.code === 'Backspace') {
    pushUndo();
    file.props = props.filter((_, k) => !propSel.has(k));
    if (!file.props.length) delete file.props;
    propSel = new Set();
    view.refreshProps();
    showProps();
    renderProps();
    propsEdited();
    return true;
  }
  return false;
}

/** 右邊「物件」：要放的模型、選取的物件的設定 */
function renderProps(): void {
  const sel = $<HTMLSelectElement>('propModelSel');
  sel.replaceChildren(el('option', { value: '' }, models.length ? '選一個模型…' : '（專案 public 裡沒有 .glb）'));
  for (const m of models) sel.append(el('option', { value: m }, m.replace(/^.*\//, '')));
  sel.value = models.includes(prefs.get('propModel')) ? prefs.get('propModel') : '';
  sel.disabled = !file;
  const box = $('propDetail');
  box.replaceChildren();
  const props = file?.props ?? [];
  propSel = new Set([...propSel].filter((k) => props[k]));
  $('propCount').textContent = `${props.length} 個${propSel.size ? `，選了 ${propSel.size} 個` : ''}`;
  $<HTMLButtonElement>('propFlattenBtn').disabled = !propSel.size;
  $<HTMLButtonElement>('propDeleteBtn').disabled = !propSel.size;
  $<HTMLButtonElement>('propLineBtn').disabled = propSel.size < 3;
  $<HTMLButtonElement>('propFaceBtn').disabled = propSel.size < 2;
  $<HTMLInputElement>('propClearOn').checked = prefs.get('propClear');
  $<HTMLInputElement>('propSnap').value = String(prefs.get('propSnap'));
  const along = prefs.get('propAlong');
  const pathSel = $<HTMLSelectElement>('propAlongPath');
  const keep = pathSel.value;
  pathSel.replaceChildren(
    ...(file?.paths ?? []).map((p, i) =>
      el('option', { value: String(i) }, `${p.kind === 'river' ? '河' : '路'}：${p.name}`),
    ),
  );
  if (!pathSel.options.length) pathSel.append(el('option', { value: '' }, '（還沒有路）'));
  if ([...pathSel.options].some((o) => o.value === keep)) pathSel.value = keep;
  $<HTMLInputElement>('propAlongSpacing').value = String(along.spacing);
  $<HTMLInputElement>('propAlongOffset').value = String(along.offset);
  $<HTMLSelectElement>('propAlongSide').value = along.side;
  $<HTMLButtonElement>('propAlongBtn').disabled = !file?.paths?.length || !prefs.get('propModel');
  if (propSel.size !== 1 || !file) return;
  const k = [...propSel][0];
  const m = props[k];
  const num = (label: string, value: number, attrs: Record<string, string>, apply: (v: number) => void) => {
    const input = el('input', { type: 'number', value: String(value), ...attrs }) as HTMLInputElement;
    input.onchange = () => {
      const v = Number(input.value);
      if (!Number.isFinite(v)) return;
      pushUndo();
      apply(v);
      view.updateProps();
      showProps();
      propsEdited();
    };
    return el('div', { class: 'row' }, el('label', {}, label), input);
  };
  const text = (label: string, value: string, title: string, apply: (v: string) => void) => {
    const input = el('input', { type: 'text', value, title }) as HTMLInputElement;
    input.onchange = () => {
      pushUndo();
      apply(input.value.trim());
    };
    return el('div', { class: 'row' }, el('label', {}, label), input);
  };
  const model = el('select', { title: '換模型' }) as HTMLSelectElement;
  for (const u of models) model.append(el('option', { value: u }, u.replace(/^.*\//, '')));
  if (!models.includes(m.model)) model.append(el('option', { value: m.model }, m.model));
  model.value = m.model;
  model.onchange = () => {
    pushUndo();
    m.model = model.value;
    view.refreshProps();
  };
  const collider = el('input', { type: 'checkbox', title: '有物理時加上碰撞體（三角網格）' }) as HTMLInputElement;
  collider.checked = m.collider !== false;
  collider.onchange = () => {
    pushUndo();
    if (collider.checked) delete m.collider;
    else m.collider = false;
  };
  box.append(
    el('div', { class: 'row' }, el('label', {}, '模型'), model),
    num('轉向（度）', m.rot ?? 0, { step: '15' }, (v) => (m.rot = ((v % 360) + 360) % 360)),
    num('大小', m.scale ?? 1, { step: '0.1', min: '0.05' }, (v) => (m.scale = Math.max(0.05, v))),
    num('離地（公尺）', m.y ?? 0, { step: '0.1', title: '負數埋進地裡' }, (v) => {
      if (v) m.y = v;
      else delete m.y;
    }),
    num(
      '跟著地面傾斜',
      m.tilt ?? 0,
      { step: '0.1', min: '0', max: '1', title: '0：一直朝上，1：貼齊地面的坡度（石頭、帳篷）' },
      (v) => {
        const t = Math.max(0, Math.min(1, v));
        if (t) m.tilt = t;
        else delete m.tilt;
      },
    ),
    num(
      '清掉植被（公尺）',
      m.clear ?? 0,
      { step: '0.5', min: '0', title: '這個半徑裡不長密度畫的植被（0：不清）' },
      (v) => {
        if (v > 0) m.clear = round2(v);
        else delete m.clear;
      },
    ),
    el(
      'div',
      { class: 'row' },
      el('label', {}, '碰撞'),
      el('label', { class: 'hint', style: 'margin:0' }, collider, ' 遊戲裡有碰撞體'),
    ),
    text('名稱', m.name ?? '', '遊戲裡用 controller.findProp(地形, 名稱) 找到它（門、寶箱）', (v) => {
      if (v) m.name = v;
      else delete m.name;
    }),
    text('標籤', (m.tags ?? []).join(', '), '用逗號分開；遊戲裡用 controller.findProps(地形, 標籤) 找到一群', (v) => {
      const tags = v
        .split(/[,，]/)
        .map((t) => t.trim())
        .filter(Boolean);
      if (tags.length) m.tags = tags;
      else delete m.tags;
    }),
  );
}

$<HTMLInputElement>('propClearOn').onchange = (e) => prefs.set('propClear', (e.target as HTMLInputElement).checked);
$<HTMLInputElement>('propSnap').onchange = (e) =>
  prefs.set('propSnap', Math.max(0, Number((e.target as HTMLInputElement).value) || 0));
for (const [id, key] of [
  ['propAlongSpacing', 'spacing'],
  ['propAlongOffset', 'offset'],
] as const)
  $<HTMLInputElement>(id).onchange = (e) => {
    const v = Number((e.target as HTMLInputElement).value);
    if (Number.isFinite(v))
      prefs.set('propAlong', { ...prefs.get('propAlong'), [key]: key === 'spacing' ? Math.max(0.5, v) : v });
  };
$<HTMLSelectElement>('propAlongSide').onchange = (e) =>
  prefs.set('propAlong', { ...prefs.get('propAlong'), side: (e.target as HTMLSelectElement).value as 'both' });
$('propLineBtn').onclick = () => {
  const props = file?.props;
  if (!props || propSel.size < 3) return;
  pushUndo();
  distributeProps([...propSel].map((k) => props[k]).filter(Boolean));
  view.updateProps();
  showProps();
  propsEdited();
};
$('propFaceBtn').onclick = () => {
  const props = file?.props;
  if (!props || propSel.size < 2) return;
  pushUndo();
  const list = [...propSel].map((k) => props[k]).filter(Boolean);
  for (const m of list) {
    if (list[0].rot) m.rot = list[0].rot;
    else delete m.rot;
  }
  view.updateProps();
  showProps();
  renderProps();
};
$('propAlongBtn').onclick = () => {
  const path = file?.paths?.[Number($<HTMLSelectElement>('propAlongPath').value)];
  const model = prefs.get('propModel');
  if (!file || !path || !model) return;
  const a = prefs.get('propAlong');
  // 離路中心至少在路邊外面一點
  const list = propsAlongPath(path.points, { model, spacing: a.spacing, offset: a.offset, side: a.side }).filter(
    (p) => Math.abs(p.x) <= file!.size[0] / 2 && Math.abs(p.z) <= file!.size[1] / 2,
  );
  if (!list.length) return;
  pushUndo();
  const start = file.props?.length ?? 0;
  file.props = [...(file.props ?? []), ...list];
  propSel = new Set(list.map((_, i) => start + i));
  if (prefs.get('propClear')) for (const p of list) void setPropClear(p);
  view.refreshProps();
  showProps();
  renderProps();
  setStatus(`沿著「${path.name}」放了 ${list.length} 個（選起來了：Delete 刪掉、, . 一起旋轉）`, true);
};

$<HTMLSelectElement>('propModelSel').onchange = (e) => {
  prefs.set('propModel', (e.target as HTMLSelectElement).value);
  prefs.set('mode', 'props');
  renderTools();
};
$('propFlattenBtn').onclick = () => void flattenUnderProps();
$('propDeleteBtn').onclick = () => propsKey(new KeyboardEvent('keydown', { code: 'Delete' }));

// ───────── 3D 場景編輯器的物件 ─────────

/** 用到這塊地形的場景（打開地形時找一次） */
let sceneList: { name: string; models: SceneModelRef[] }[] = [];

/** 找用到這塊地形的場景，填進選單、顯示選的那一個 */
async function loadSceneRefs(): Promise<void> {
  const name = fileName;
  sceneList = !name || name.startsWith(TILED) ? [] : await scenesUsing(`terrain/${name}`).catch(() => []);
  if (fileName !== name) return;
  renderSceneRefs();
  await showSceneRefs();
}

function renderSceneRefs(): void {
  const sel = $<HTMLSelectElement>('sceneRefSel');
  sel.replaceChildren(
    el('option', { value: '' }, sceneList.length ? '不顯示' : '（沒有場景用到這塊地形）'),
    ...sceneList.map((s) => el('option', { value: s.name }, `${s.name}（${s.models.length} 個模型）`)),
  );
  sel.value = sceneList.some((s) => s.name === prefs.get('sceneRef')) ? prefs.get('sceneRef') : '';
  sel.disabled = !sceneList.length;
}

async function showSceneRefs(): Promise<void> {
  const scene = sceneList.find((s) => s.name === prefs.get('sceneRef'));
  if (!scene) return view.setSceneRefs(null);
  const loaded = await Promise.all(
    scene.models.map(async (m) => {
      try {
        const g = await loadGltf(`/${m.url}`);
        return { object: g.scene as THREE.Object3D, matrix: m.matrix };
      } catch {
        return null;
      }
    }),
  );
  if (prefs.get('sceneRef') !== scene.name) return;
  view.setSceneRefs(loaded.filter((x): x is NonNullable<typeof x> => !!x));
}

$<HTMLSelectElement>('sceneRefSel').onchange = (e) => {
  prefs.set('sceneRef', (e.target as HTMLSelectElement).value);
  void showSceneRefs();
};

// ───────── 貼花 ─────────

let decalSel = new Set<number>();
let decalDrag: { x: number; z: number } | null = null;
let decalBox: { x: number; z: number } | null = null;
let decalMoved = false;

/** 'image:網址' 或內建的種類 → 名稱 */
function decalLabel(v: string): string {
  return v.startsWith('image:') ? v.slice(6).replace(/^.*\//, '') : (DECALS[v as DecalKind]?.label ?? v);
}

/** 貼花的位置（選取的黃色） */
function showDecals(): void {
  if (prefs.get('mode') !== 'decal') return;
  view.setMarkers(
    (file?.decals ?? []).map((d) => ({ x: d.x, z: d.z })),
    decalSel,
  );
}

/** 離 p 最近的貼花（在它的範圍裡；沒有時 -1） */
function decalNear(list: readonly TerrainDecalDef[], p: { x: number; z: number }): number {
  let best = -1;
  let bestD = Number.POSITIVE_INFINITY;
  list.forEach((d, k) => {
    const [w, l] = decalSize(d);
    const r = Math.max(1.5, Math.min(w, l) / 2);
    const dist = Math.hypot(d.x - p.x, d.z - p.z);
    if (dist < r && dist < bestD) {
      best = k;
      bestD = dist;
    }
  });
  return best;
}

/** 貼花模式：點一下貼上（點在貼花上是選它，選了好幾個時一起拖）；⌘/Ctrl＋點一下加選、⌘/Ctrl＋拖曳框選 */
function strokeDecal(p: TerrainPoint, first: boolean, mod: boolean): void {
  if (!file || !data) return;
  if (first) {
    compressPending(undoStack);
    strokeBefore = snapshot();
    decalMoved = false;
    decalDrag = decalBox = null;
    const list = file.decals ?? [];
    const hit = decalNear(list, p);
    if (mod) {
      if (hit >= 0) {
        if (decalSel.has(hit)) decalSel.delete(hit);
        else decalSel.add(hit);
      } else decalBox = { x: p.x, z: p.z };
    } else if (hit < 0) {
      const kind = prefs.get('decalKind');
      const def: TerrainDecalDef = kind.startsWith('image:')
        ? { image: kind.slice(6), x: round2(p.x), z: round2(p.z), size: [4, 4] }
        : { kind, x: round2(p.x), z: round2(p.z) };
      def.rot = Math.round(Math.random() * 24) * 15;
      file.decals = [...list, def];
      decalSel = new Set([file.decals.length - 1]);
      decalMoved = true;
      view.refreshDecals();
      decalDrag = { x: p.x, z: p.z };
    } else {
      if (!decalSel.has(hit)) decalSel = new Set([hit]);
      decalDrag = { x: p.x, z: p.z };
    }
    renderDecals();
  } else if (decalBox) {
    showRect(rectFrom(decalBox, p, file.size[0], file.size[1]), 0xffd166);
  } else if (decalDrag && file.decals) {
    const dx = p.x - decalDrag.x;
    const dz = p.z - decalDrag.z;
    if (Math.hypot(dx, dz) > 0.05) {
      decalDrag = { x: p.x, z: p.z };
      for (const k of decalSel) {
        const d = file.decals[k];
        if (!d) continue;
        d.x = round2(d.x + dx);
        d.z = round2(d.z + dz);
      }
      view.updateDecals();
      decalMoved = true;
    }
  }
  if (first || !decalBox) showDecals();
}

/** 放開滑鼠：框選的範圍裡的都選起來；有改就記錄復原 */
function endDecal(before: Snapshot | null): void {
  const box = decalBox;
  decalBox = decalDrag = null;
  const hover = view.hoverPoint;
  if (box && file && hover) {
    showRect(null, 0);
    const r = rectFrom(box, hover, file.size[0], file.size[1]);
    (file.decals ?? []).forEach((d, k) => {
      if (d.x >= r.x0 && d.x <= r.x1 && d.z >= r.z0 && d.z <= r.z1) decalSel.add(k);
    });
    setStatus(`選了 ${decalSel.size} 個貼花：拖曳一起移動；, . 旋轉、- = 大小、Delete 刪掉；Esc 取消選取`, true);
  }
  if (before && decalMoved) pushUndo(before);
  decalMoved = false;
  showDecals();
  renderDecals();
}

/** 選取的貼花：, . 旋轉、- = 大小、Delete 刪掉、Esc 取消選取；有處理時回傳 true */
function decalKey(e: KeyboardEvent): boolean {
  if (!file?.decals) return false;
  const decals = file.decals;
  const items = [...decalSel].filter((k) => decals[k]);
  if (!items.length) return false;
  if (e.code === 'Escape') {
    decalSel = new Set();
    showDecals();
    renderDecals();
    return true;
  }
  const change = (fn: (d: TerrainDecalDef) => void) => {
    pushUndo();
    for (const k of items) fn(decals[k]);
    view.updateDecals();
    showDecals();
    renderDecals();
    return true;
  };
  if (e.code === 'Comma' || e.code === 'Period')
    return change((d) => (d.rot = ((((d.rot ?? 0) + (e.code === 'Comma' ? -15 : 15)) % 360) + 360) % 360));
  if (e.code === 'Minus' || e.code === 'Equal')
    return change((d) => {
      const k = e.code === 'Minus' ? 0.9 : 1.1;
      const [w, l] = decalSize(d);
      d.size = [round2(Math.max(0.2, w * k)), round2(Math.max(0.2, l * k))];
    });
  if (e.code === 'Delete' || e.code === 'Backspace') {
    pushUndo();
    file.decals = decals.filter((_, k) => !decalSel.has(k));
    if (!file.decals.length) delete file.decals;
    decalSel = new Set();
    view.refreshDecals();
    showDecals();
    renderDecals();
    return true;
  }
  return false;
}

/** 右邊「貼花」：要貼的、選取的貼花的設定 */
function renderDecals(): void {
  const sel = $<HTMLSelectElement>('decalKindSel');
  sel.replaceChildren(
    ...DECAL_KINDS.map((k) => el('option', { value: k }, DECALS[k].label)),
    ...textures.map((t) => el('option', { value: `image:${t}` }, `圖片：${t.replace(/^.*\//, '')}`)),
  );
  const cur = prefs.get('decalKind');
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : 'crack';
  sel.disabled = !file;
  const box = $('decalDetail');
  box.replaceChildren();
  const decals = file?.decals ?? [];
  decalSel = new Set([...decalSel].filter((k) => decals[k]));
  $('decalCount').textContent = `${decals.length} 個${decalSel.size ? `，選了 ${decalSel.size} 個` : ''}`;
  $<HTMLButtonElement>('decalDeleteBtn').disabled = !decalSel.size;
  if (decalSel.size !== 1 || !file) return;
  const d = decals[[...decalSel][0]];
  const edit = (fn: () => void, rebuild = false) => {
    pushUndo();
    fn();
    if (rebuild) view.refreshDecals();
    else view.updateDecals();
    showDecals();
  };
  const kind = el('select', { title: '換種類或圖片' }) as HTMLSelectElement;
  for (const o of sel.options) kind.append(el('option', { value: o.value }, o.textContent ?? ''));
  kind.value = d.image ? `image:${d.image}` : (d.kind ?? 'crack');
  kind.onchange = () =>
    edit(() => {
      if (kind.value.startsWith('image:')) {
        d.image = kind.value.slice(6);
        delete d.kind;
      } else {
        d.kind = kind.value;
        delete d.image;
      }
    }, true);
  const [w, l] = decalSize(d);
  const num = (value: number, attrs: Record<string, string>, apply: (v: number) => void) => {
    const input = el('input', { type: 'number', value: String(value), ...attrs }) as HTMLInputElement;
    input.onchange = () => {
      const v = Number(input.value);
      if (Number.isFinite(v)) edit(() => apply(v));
    };
    return input;
  };
  const color = el('input', {
    type: 'color',
    value: d.color ?? '#ffffff',
    title: '顏色（乘上去）',
  }) as HTMLInputElement;
  color.onchange = () => edit(() => (d.color = color.value));
  box.append(
    el('div', { class: 'row' }, el('label', {}, '種類'), kind),
    el(
      'div',
      { class: 'row' },
      el('label', {}, '寬、長（公尺）'),
      el(
        'div',
        { class: 'pair' },
        num(w, { step: '0.5', min: '0.2' }, (v) => (d.size = [Math.max(0.2, v), decalSize(d)[1]])),
        num(l, { step: '0.5', min: '0.2' }, (v) => (d.size = [decalSize(d)[0], Math.max(0.2, v)])),
      ),
    ),
    el(
      'div',
      { class: 'row' },
      el('label', {}, '轉向（度）'),
      num(d.rot ?? 0, { step: '15' }, (v) => (d.rot = ((v % 360) + 360) % 360)),
    ),
    el(
      'div',
      { class: 'row' },
      el('label', {}, '顏色、不透明'),
      el(
        'div',
        { class: 'pair' },
        color,
        num(d.opacity ?? 1, { step: '0.1', min: '0', max: '1' }, (v) => {
          const o = Math.max(0, Math.min(1, v));
          if (o < 1) d.opacity = o;
          else delete d.opacity;
        }),
      ),
    ),
  );
}

$<HTMLSelectElement>('decalKindSel').onchange = (e) => {
  prefs.set('decalKind', (e.target as HTMLSelectElement).value);
  prefs.set('mode', 'decal');
  renderTools();
};
$('decalDeleteBtn').onclick = () => decalKey(new KeyboardEvent('keydown', { code: 'Delete' }));

// ───────── 量測、尋路 ─────────

let measureA: TerrainPoint | null = null;
let measureB: TerrainPoint | null = null;
let measureRoute: PathfindResult | null = null;

function strokeMeasure(p: TerrainPoint, first: boolean): void {
  if (first) {
    measureA = p;
    measureRoute = null;
  }
  measureB = p;
  showMeasure();
  renderStatus();
}

function endMeasure(): void {
  if (prefs.get('measurePath')) runPathfind();
  showMeasure();
  renderStatus();
}

/** 尋路：和試玩、「能不能走」一樣的坡度；水深、洞、植被的碰撞體走不過去 */
function runPathfind(): void {
  if (!data || !file || !measureA || !measureB) return;
  const d = data;
  const f = file;
  const hm = d.heights;
  measureRoute = findPath(
    {
      sizeX: hm.sizeX,
      sizeZ: hm.sizeZ,
      height: (x, z) => ((d.holes?.sample(x, z, 0) ?? 0) >= 0.5 ? Number.NaN : hm.sample(x, z)),
      water: (x, z) => waterLevelAt(f, x, z),
    },
    measureA,
    measureB,
    {
      maxSlope: prefs.get('overlaySlope'),
      obstacles: [
        ...view.foliageColliders().map((c) => ({ x: c.position.x, z: c.position.z, r: c.radius })),
        ...propObstacles(),
      ],
    },
  );
}

/**
 * 烘焙 NPC 的導航網格（地形的區域座標）：和尋路一樣的規則（坡度、水深、洞、植被的碰撞體、物件），
 * 坡越陡成本越高（AI 會繞緩坡）
 */
function bakeNavGrid(): NavGrid | null {
  if (!data || !file) return null;
  const d = data;
  const f = file;
  const hm = d.heights;
  const maxSlope = prefs.get('overlaySlope');
  const grid = new NavGrid({
    min: { x: -hm.sizeX / 2, z: -hm.sizeZ / 2 },
    max: { x: hm.sizeX / 2, z: hm.sizeZ / 2 },
    cellSize: Math.max(0.25, prefs.get('navCell')),
  });
  const height = (x: number, z: number) => ((d.holes?.sample(x, z, 0) ?? 0) >= 0.5 ? Number.NaN : hm.sample(x, z));
  grid.bakeFromHeights(height, { maxSlope });
  const n = [0, 0, 0];
  const p = new THREE.Vector3();
  for (let r = 0; r < grid.rows; r++)
    for (let c = 0; c < grid.cols; c++) {
      const i = r * grid.cols + c;
      if (!grid.walkable[i]) continue;
      grid.cellCenter(c, r, p);
      const w = waterLevelAt(f, p.x, p.z);
      if (w !== null && w - hm.sample(p.x, p.z) > 0.8) {
        grid.walkable[i] = 0;
        continue;
      }
      hm.normal(p.x, p.z, n);
      const slope = (Math.acos(Math.min(1, Math.max(0, n[1]))) * 180) / Math.PI;
      grid.cost[i] = 1 + 2 * Math.min(1, slope / Math.max(1, maxSlope)) ** 2;
    }
  const pad = 0.4;
  for (const ob of [
    ...view.foliageColliders().map((c) => ({ x: c.position.x, z: c.position.z, r: c.radius })),
    ...propObstacles(),
  ]) {
    const rr = ob.r + pad;
    for (let z = ob.z - rr; z <= ob.z + rr + 1e-6; z += grid.cellSize / 2)
      for (let x = ob.x - rr; x <= ob.x + rr + 1e-6; x += grid.cellSize / 2) {
        if (Math.hypot(x - ob.x, z - ob.z) > rr) continue;
        const cell = grid.cellOf({ x, z });
        if (cell) grid.walkable[cell.row * grid.cols + cell.col] = 0;
      }
  }
  grid.changed();
  return grid;
}

$<HTMLInputElement>('navCell').value = String(prefs.get('navCell'));
$<HTMLInputElement>('navCell').onchange = (e) => {
  const v = Number((e.target as HTMLInputElement).value);
  if (v >= 0.25) prefs.set('navCell', v);
};
$('navBakeBtn').onclick = async () => {
  if (!file || !fileName) return;
  if (tiled) return void (await showAlert('大地圖請在遊戲裡用每一塊的地形烘焙（或打開單一塊）；這裡只烘焙單一塊地形'));
  const grid = bakeNavGrid();
  if (!grid) return;
  if (grid.cols * grid.rows > 4_000_000)
    return void (await showAlert(`格子太多（${grid.cols}×${grid.rows}）：把格子大小加大`));
  const base = terrainNameOf(fileName);
  try {
    await writeNavGrid(fileName, stringifyNavGridFile(grid));
  } catch (e) {
    return void (await showAlert(`存導航網格失敗：${(e as Error).message}`));
  }
  const blocked = grid.walkable.reduce((s, v) => s + (v ? 0 : 1), 0);
  const msg = `存好了 public/terrain/${base}.nav.json（${grid.cols}×${grid.rows} 格，每格 ${grid.cellSize} m，${((blocked / grid.walkable.length) * 100).toFixed(0)}% 走不過去）。遊戲裡：\nconst grid = await loadNavGrid('terrain/${base}.nav.json', { ground: (x, z) => terrain.heightAt(world, island, x, z) });\nworld.setResource(NavGridKey, grid);`;
  await showAlert(msg);
};

/** 量測模式：畫出量的線（或尋路的路線）與兩端 */
function showMeasure(): void {
  if (prefs.get('mode') !== 'measure') return;
  if (!measureA || !measureB) {
    view.setGuide(null);
    view.setMarkers([], -1);
    return;
  }
  const route = measureRoute?.points;
  view.setGuide(route ?? [measureA, measureB], route ? 0x7dff8a : measureRoute ? 0xff5a5a : 0xffffff);
  view.setMarkers([measureA, measureB], -1);
}

/** 提示列：距離、高度差、坡度（與尋路的結果） */
function measureText(): string {
  if (!measureA || !measureB || !data)
    return `量測：按住從一點拖到另一點，量距離、高度差、坡度${prefs.get('measurePath') ? '；放開時找走得過去的路線（坡度上限和「能不能走」一樣）' : '；上面勾「尋路」找走得過去的路線'}`;
  const hm = data.heights;
  const a = measureA;
  const b = measureB;
  const flat = Math.hypot(b.x - a.x, b.z - a.z);
  const ya = hm.sample(a.x, a.z);
  const yb = hm.sample(b.x, b.z);
  // 沿著地面的長度、最陡的坡（每隔一格取一點）
  const n = Math.max(1, Math.ceil(flat / Math.max(0.25, Math.min(hm.cellX, hm.cellZ))));
  let surface = 0;
  let steep = 0;
  let prev = ya;
  for (let k = 1; k <= n; k++) {
    const y = hm.sample(a.x + ((b.x - a.x) * k) / n, a.z + ((b.z - a.z) * k) / n);
    const run = flat / n;
    surface += Math.hypot(run, y - prev);
    if (run > 0) steep = Math.max(steep, (Math.atan(Math.abs(y - prev) / run) * 180) / Math.PI);
    prev = y;
  }
  const avg = flat > 0 ? (Math.atan((yb - ya) / flat) * 180) / Math.PI : 0;
  let text = `量測：水平 ${flat.toFixed(2)} m　沿地面 ${surface.toFixed(2)} m　高度差 ${(yb - ya).toFixed(2)} m　平均坡度 ${avg.toFixed(1)}°　最陡 ${steep.toFixed(1)}°`;
  if (measureRoute)
    text += measureRoute.points
      ? `　・　尋路：${measureRoute.length.toFixed(1)} m（綠線）`
      : '　・　尋路：走不過去（坡太陡、水太深、洞或被植被、物件擋住；紅線）';
  return text;
}

$<HTMLInputElement>('measurePath').onchange = (e) => {
  prefs.set('measurePath', (e.target as HTMLInputElement).checked);
  measureRoute = null;
  if (prefs.get('measurePath')) runPathfind();
  showMeasure();
  renderStatus();
};

// ───────── 湖、池塘 ─────────

/** 改湖的設定：拖拉時（live）只即時更新，放開時記錄復原 */
let lakeBefore: Snapshot | null = null;
function editLake(fn: () => void, live = false): void {
  if (!file) return;
  lakeBefore ??= snapshot();
  fn();
  if (live) {
    (file.lakes ?? []).forEach((l, i) => view.updateLake(i, l));
    return;
  }
  pushUndo(lakeBefore);
  lakeBefore = null;
  view.refreshLakes();
  mapVersion++;
  renderLakes();
  renderOverlay();
}

/** 新增一個湖：選取範圍（「選取」模式框的）或攝影機看的地方附近 40 公尺 */
function addLake(): void {
  if (!file || !data) return;
  const hm = data.heights;
  let r: [number, number, number, number];
  if (selection) r = [selection.x0, selection.z0, selection.x1, selection.z1];
  else {
    const c = view.cameraOnMap();
    r = [c.tx - 20, c.tz - 20, c.tx + 20, c.tz + 20];
  }
  // 水位：範圍裡最低的地方往上 2 公尺
  let low = Number.POSITIVE_INFINITY;
  for (let k = 0; k <= 8; k++)
    for (let j = 0; j <= 8; j++)
      low = Math.min(low, hm.sample(r[0] + ((r[2] - r[0]) * k) / 8, r[1] + ((r[3] - r[1]) * j) / 8));
  const n = (file.lakes?.length ?? 0) + 1;
  editLake(() => {
    file!.lakes = [
      ...(file!.lakes ?? []),
      { name: `湖 ${n}`, rect: r.map((v) => round2(v)) as [number, number, number, number], level: round2(low + 2) },
    ];
  });
  if (!selection)
    setStatus('新增了一個湖（攝影機看的地方附近 40 公尺）；用「選取」模式框一塊，再按湖的「用選取範圍」換範圍', true);
}

function renderLakes(): void {
  const box = $('lakes');
  box.replaceChildren();
  $<HTMLButtonElement>('addLakeBtn').disabled = !file;
  if (!file || !data) return;
  const [lo, hi] = data.heights.range();
  (file.lakes ?? []).forEach((l, i) => {
    const name = el('input', { class: 'name', value: l.name, title: '名稱' }) as HTMLInputElement;
    name.onchange = () => editLake(() => (l.name = name.value.trim() || l.name));
    const del = el('button', { class: 'del ghost', title: '刪除這個湖' }, '✕');
    del.onclick = () =>
      editLake(() => {
        file!.lakes!.splice(i, 1);
        if (!file!.lakes!.length) delete file!.lakes;
      });
    const range = el('input', {
      type: 'range',
      min: String(Math.floor(Math.min(lo, l.level) - 1)),
      max: String(Math.ceil(Math.max(hi, l.level) + 1)),
      step: '0.1',
      value: String(l.level),
      title: '水位（公尺）',
    }) as HTMLInputElement;
    const level = el('input', {
      type: 'number',
      step: '0.1',
      value: l.level.toFixed(1),
      style: 'max-width:70px',
    }) as HTMLInputElement;
    range.oninput = () => editLake(() => (l.level = Number(range.value)), true);
    const setLevel = (v: number) =>
      editLake(() => {
        l.level = v;
        reshapeLake(l);
      });
    range.onchange = () => setLevel(Number(range.value));
    level.onchange = () => {
      const v = Number(level.value);
      if (Number.isFinite(v)) setLevel(v);
    };
    const color = el('input', {
      type: 'color',
      value: l.color ?? file!.water?.color ?? '#3fa7b8',
      title: '淺水的顏色',
    }) as HTMLInputElement;
    const deep = el('input', {
      type: 'color',
      value: l.deepColor ?? file!.water?.deepColor ?? '#0d3550',
      title: '深水的顏色',
    }) as HTMLInputElement;
    color.onchange = () => editLake(() => (l.color = color.value));
    deep.onchange = () => editLake(() => (l.deepColor = deep.value));
    const useSel = el('button', { title: '範圍換成「選取」模式框的範圍' }, '用選取範圍') as HTMLButtonElement;
    useSel.disabled = !selection;
    useSel.onclick = () => {
      const s = selection;
      if (s)
        editLake(() => {
          l.rect = [round2(s.x0), round2(s.z0), round2(s.x1), round2(s.z1)];
          delete l.mask;
        });
    };
    const fill = el(
      'button',
      { title: '照地形重新填滿：從湖裡最低的地方開始，和它相連、比水位低的地方都是湖（不是整個長方形）' },
      '照地形填滿',
    ) as HTMLButtonElement;
    fill.onclick = () =>
      editLake(() => {
        if (!l.mask) {
          // 長方形的湖：從範圍裡最低的地方開始填
          const f = data && floodFromLowest(l);
          if (f) {
            l.rect = f.rect;
            l.mask = f.mask;
          }
        } else reshapeLake(l);
      });
    const show = el('button', { class: 'ghost', title: '畫出範圍、攝影機移過去' }, '看') as HTMLButtonElement;
    show.onclick = () => {
      view.jumpTo((l.rect[0] + l.rect[2]) / 2, (l.rect[1] + l.rect[3]) / 2);
      showRect({ x0: l.rect[0], z0: l.rect[1], x1: l.rect[2], z1: l.rect[3] }, 0x4fc3ff);
    };
    const row = el(
      'div',
      { class: 'layer fol' },
      name,
      el(
        'span',
        { class: 'count', title: l.mask ? '照地形填滿的湖（改水位時重新填滿）' : '長方形的範圍' },
        `${l.mask ? '≈ ' : ''}${Math.round(l.rect[2] - l.rect[0])}×${Math.round(l.rect[3] - l.rect[1])} m`,
      ),
      del,
    );
    row.append(
      el(
        'div',
        { class: 'sub', style: 'flex-direction:column;align-items:stretch' },
        el('div', { class: 'row' }, el('label', {}, '水位'), el('div', { class: 'pair' }, range, level)),
        el('div', { class: 'row' }, el('label', {}, '顏色'), el('div', { class: 'pair' }, color, deep)),
        el('div', { class: 'btns' }, useSel, fill, show),
      ),
    );
    box.append(row);
  });
}
$('addLakeBtn').onclick = addLake;
$('fillLakeBtn').onclick = () => {
  if (!data) return;
  lakePick = !lakePick;
  setStatus(
    lakePick ? '填滿成湖：在地形上點一下湖底（水位是那一點往上 2 公尺，之後可以調；Esc 取消）' : null,
    lakePick,
  );
};

/** 洞的格點不能有水 */
function holeBlocked(): ((c: number, r: number) => boolean) | undefined {
  const holes = data?.holes;
  const hm = data?.heights;
  if (!holes || !hm) return undefined;
  return (c, r) => holes.sample(hm.xOf(c), hm.zOf(r), 0) >= 0.5;
}

/** 點一下湖底：沿著地形填滿成一個新的湖 */
function pickLake(p: TerrainPoint): void {
  if (!file || !data) return;
  const level = round2(p.y + 2);
  const f = floodLake(data.heights, p.x, p.z, level, holeBlocked());
  if (!f) {
    setStatus('那裡填不出湖（洞裡？）', true);
    return;
  }
  const n = (file.lakes?.length ?? 0) + 1;
  editLake(() => {
    file!.lakes = [...(file!.lakes ?? []), { name: `湖 ${n}`, rect: f.rect, level, mask: f.mask }];
  });
  const area = f.cells * data.heights.cellX * data.heights.cellZ;
  setStatus(`新增了「湖 ${n}」：水位 ${level} m、約 ${Math.round(area)} m²（右邊「水面」調水位會重新填滿）`, true);
}

/** 長方形的湖改成照地形填滿：從範圍裡最低的地方開始 */
function floodFromLowest(l: { rect: [number, number, number, number]; level: number }) {
  if (!data) return null;
  const hm = data.heights;
  let best = Number.POSITIVE_INFINITY;
  let bx = 0;
  let bz = 0;
  for (let k = 0; k <= 16; k++)
    for (let j = 0; j <= 16; j++) {
      const x = l.rect[0] + ((l.rect[2] - l.rect[0]) * k) / 16;
      const z = l.rect[1] + ((l.rect[3] - l.rect[1]) * j) / 16;
      const h = hm.sample(x, z);
      if (h < best) {
        best = h;
        bx = x;
        bz = z;
      }
    }
  return floodLake(hm, bx, bz, l.level, holeBlocked());
}

/** 照地形填滿的湖改了水位：重新填滿（填不出來時保留原本的形狀） */
function reshapeLake(l: TerrainLakeDef): void {
  if (!l.mask || !data) return;
  const f = refloodLake(data.heights, l, holeBlocked());
  if (f?.mask) {
    l.rect = f.rect;
    l.mask = f.mask;
  }
}

// ───────── 光線預覽 ─────────

function renderLighting(): void {
  const l = prefs.get('lighting');
  $<HTMLInputElement>('lightOn').checked = l.on;
  $('lightBox').hidden = !l.on;
  $<HTMLInputElement>('lightHour').value = String(l.hour);
  const h = Math.floor(l.hour);
  $('lightHourVal').textContent = `${h}:${String(Math.round((l.hour - h) * 60)).padStart(2, '0')}`;
  $<HTMLInputElement>('lightAzimuth').value = String(l.azimuth);
  $('lightAzimuthVal').textContent = `${l.azimuth}°`;
  $<HTMLInputElement>('lightIntensity').value = String(l.intensity);
  $<HTMLInputElement>('lightFog').value = String(l.fog);
  $<HTMLInputElement>('lightFogColor').value = l.fogColor;
  // 舊的偏好設定沒有真實光影的欄位
  const real = l.realistic ?? false;
  $<HTMLInputElement>('lightReal').checked = real;
  $('lightRealBox').hidden = !real;
  $<HTMLInputElement>('lightClouds').value = String(l.clouds ?? 0.35);
  $<HTMLInputElement>('lightHaze').value = String(l.haze ?? 3);
  $<HTMLInputElement>('lightExposure').value = String(l.exposure ?? 0.5);
  // 真實光影時霧的顏色是天空的顏色
  $<HTMLInputElement>('lightFogColor').disabled = real;
  const look = real ? (l.look ?? '') : '';
  $('lightSliders').hidden = !!look;
  renderLookSelect(look);
  if (l.on && real && look) {
    view.setLighting(null);
    void lookEnvironment(look).then((env) => {
      // 選單已經換掉時不套用
      if ((prefs.get('lighting').look ?? '') !== look || !prefs.get('lighting').on) return;
      view.setEnvironment(env ?? environmentFromLighting());
      if (!env) setStatus(`${look} 沒有帶光線：用滑桿的設定（在 3D 場景編輯器的光線模式把光線存進預設檔）`, false);
    });
  } else if (l.on && real) {
    view.setLighting(null);
    view.setEnvironment(environmentFromLighting());
  } else {
    view.setEnvironment(null);
    view.setLighting(l.on ? l : null);
  }
  const ao = aoFromLighting();
  $<HTMLInputElement>('aoOn').checked = !!ao;
  $('aoBox').hidden = !ao;
  $<HTMLInputElement>('aoIntensity').value = String(l.aoIntensity ?? 1);
  $('aoIntensityVal').textContent = (l.aoIntensity ?? 1).toFixed(2);
  $<HTMLInputElement>('aoRadius').value = String(l.aoRadius ?? 2);
  $('aoRadiusVal').textContent = `${(l.aoRadius ?? 2).toFixed(1)} m`;
  view.setAO(ao);
  $('toSceneRow').hidden = !(l.on && real) && !ao;
  renderCode();
}

/** 外觀預設檔的清單（打開光線預覽時讀一次） */
let lookFiles: string[] | null = null;
function renderLookSelect(look: string): void {
  const sel = $<HTMLSelectElement>('lightLook');
  if (lookFiles === null) {
    lookFiles = [];
    fetch('/__postfx/files', { cache: 'no-store' })
      .then((r) => (r.ok ? (r.json() as Promise<{ name: string }[]>) : []))
      .then((list) => {
        lookFiles = list.map((f) => `postfx/${f.name}`);
        renderLookSelect(prefs.get('lighting').look ?? '');
      })
      .catch(() => {});
  }
  const options = ['', ...lookFiles];
  if (look && !options.includes(look)) options.push(look);
  sel.replaceChildren(
    ...options.map((v) =>
      el('option', { value: v }, v ? v.replace(/^postfx\//, '').replace(/\.postfx\.json$/, '') : '（用滑桿）'),
    ),
  );
  sel.value = look;
}

/** 外觀預設檔的光線（沒帶光線時 null） */
async function lookEnvironment(url: string): Promise<EnvironmentSettings | null> {
  try {
    const file = await loadPostFxPreset(url);
    return presetEnvironment(file, null, 'defaults') ?? null;
  } catch (e) {
    setStatus(`讀不到 ${url}：${(e as Error).message}`, false);
    return null;
  }
}

/** AO 的設定（沒開時 null；遊戲的場景設定 postfx.ao 用同一組） */
function aoFromLighting(): { radius: number; intensity: number } | null {
  const l = prefs.get('lighting');
  return l.ao ? { radius: l.aoRadius ?? 2, intensity: l.aoIntensity ?? 1 } : null;
}

/** 光線預覽 → 真實光影的設定（遊戲的場景設定 environment 用同一組） */
function environmentFromLighting(): Partial<EnvironmentSettings> {
  const l = prefs.get('lighting');
  const r2 = (v: number) => Math.round(v * 1000) / 1000;
  const size = file ? Math.max(file.size[0], file.size[1]) : 160;
  const env: Partial<EnvironmentSettings> = {
    hour: l.hour,
    azimuth: l.azimuth,
    clouds: l.clouds ?? 0.35,
    haze: l.haze ?? 3,
    sun: r2(5 * l.intensity),
    ambient: r2(l.intensity),
    exposure: l.exposure ?? 0.5,
    // 陰影範圍蓋住整塊地形（遊戲裡跟著攝影機，範圍可以小一點）
    shadowArea: Math.round(Math.min(400, Math.max(80, size * 1.2))),
  };
  if (l.fog > 0) env.fog = r2(l.fog * 0.02);
  return env;
}

/** 寫進用到這塊地形的場景（設定 environment） */
async function environmentToScene(): Promise<void> {
  if (!sceneList.length)
    return void (await showAlert('專案裡還沒有場景用到這塊地形。先在 3D 場景編輯器把地形拖進場景並存檔。'));
  const pick = sceneList.find((s) => s.name === prefs.get('sceneRef')) ?? sceneList[0];
  const l = prefs.get('lighting');
  const look = l.on && l.realistic ? (l.look ?? '') : '';
  const env = l.on && l.realistic && !look ? environmentFromLighting() : null;
  const ao = aoFromLighting();
  if (!env && !ao && !look) return;
  const what = [
    env ? '真實光影（environment）' : '',
    look ? `外觀預設檔（postfx src="${look}"）` : '',
    ao ? 'AO（postfx 的 ao）' : '',
  ]
    .filter(Boolean)
    .join('、');
  const ok = await showConfirm(
    `把${what}寫進場景「${pick.name}」的設定？之後遊戲與 3D 場景編輯器都是現在的樣子。${ao ? '遊戲的 engine.ts 要裝 PostProcessingPlugin，AO 才有效果（3D 場景編輯器會自動裝）。' : ''}${sceneList.length > 1 ? '（要寫進別的場景：先在「物件」面板的「場景的物件」選它）' : ''}`,
    { ok: '寫進場景' },
  );
  if (!ok) return;
  try {
    const url = `/__scenes/files/${encodeURIComponent(pick.name)}`;
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`讀取失敗（${res.status}）`);
    const text = await res.text();
    const xml = /\.xml$/i.test(pick.name);
    let body: string;
    const aoAttrs = ao ? { enabled: true, radius: ao.radius, intensity: ao.intensity } : null;
    if (xml) {
      body = text;
      if (env) body = setXmlSceneSetting(body, 'environment', env as Record<string, number>);
      if (look) body = setXmlSceneAttribute(body, 'postfx', 'src', look);
      if (aoAttrs) body = setXmlSceneSetting(body, ['postfx', 'ao'], aoAttrs);
    } else {
      const data = parseSceneFile(text);
      const settings = { ...(data.settings ?? {}) };
      if (env) settings.environment = env;
      if (look) settings.postfx = { ...((settings.postfx as Record<string, unknown>) ?? {}), src: look };
      if (aoAttrs) settings.postfx = { ...((settings.postfx as Record<string, unknown>) ?? {}), ao: aoAttrs };
      data.settings = settings;
      body = stringifySceneFile(data);
    }
    // 寫之前確認讀得回來（格式正確）
    parseSceneFile(body);
    const put = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': xml ? 'application/xml' : 'application/json' },
      body,
    });
    if (!put.ok) throw new Error((await put.text()) || `儲存失敗（${put.status}）`);
    setStatus(`${what}寫進 scenes/${pick.name} 了：開著的遊戲、3D 場景編輯器會換成這個樣子`, true);
  } catch (e) {
    await showAlert(`寫進場景失敗：${(e as Error).message}`);
  }
}
$('envToSceneBtn').onclick = () => void environmentToScene();
for (const [id, key] of [
  ['lightHour', 'hour'],
  ['lightAzimuth', 'azimuth'],
  ['lightIntensity', 'intensity'],
  ['lightFog', 'fog'],
  ['lightClouds', 'clouds'],
  ['lightHaze', 'haze'],
  ['lightExposure', 'exposure'],
  ['aoIntensity', 'aoIntensity'],
  ['aoRadius', 'aoRadius'],
] as const)
  $<HTMLInputElement>(id).oninput = (e) => {
    prefs.set('lighting', { ...prefs.get('lighting'), [key]: Number((e.target as HTMLInputElement).value) });
    renderLighting();
  };
$<HTMLInputElement>('lightFogColor').oninput = (e) => {
  prefs.set('lighting', { ...prefs.get('lighting'), fogColor: (e.target as HTMLInputElement).value });
  renderLighting();
};
$<HTMLInputElement>('aoOn').onchange = (e) => {
  prefs.set('lighting', { ...prefs.get('lighting'), ao: (e.target as HTMLInputElement).checked });
  renderLighting();
};
$<HTMLSelectElement>('lightLook').onchange = (e) => {
  prefs.set('lighting', { ...prefs.get('lighting'), look: (e.target as HTMLSelectElement).value });
  renderLighting();
};
$<HTMLInputElement>('lightReal').onchange = (e) => {
  prefs.set('lighting', { ...prefs.get('lighting'), realistic: (e.target as HTMLInputElement).checked });
  renderLighting();
};
$<HTMLInputElement>('lightOn').onchange = (e) => {
  prefs.set('lighting', { ...prefs.get('lighting'), on: (e.target as HTMLInputElement).checked });
  renderLighting();
};

// ───────── 歷史 ─────────

/** 歷史面板：每一步的名稱，點一下回到那一步之後 */
function renderHistory(): void {
  const box = $('history');
  box.replaceChildren();
  const go = (target: number) => {
    while (undoStack.length > target && undoStack.length) undo();
    while (undoStack.length < target && redoStack.length) redo();
  };
  const row = (label: string, target: number, kind: 'done' | 'current' | 'future') => {
    const b = el(
      'button',
      { class: `hist ${kind}`, title: kind === 'current' ? '現在在這一步' : '回到這一步之後' },
      label,
    );
    b.onclick = () => go(target);
    box.append(b);
  };
  row(undoStack.length >= UNDO_STEPS ? '（更早的紀錄已經清掉）' : '打開時', 0, undoStack.length ? 'done' : 'current');
  undoStack.forEach((s, i) => row(s.label ?? '修改', i + 1, i === undoStack.length - 1 ? 'current' : 'done'));
  for (let k = redoStack.length - 1; k >= 0; k--)
    row(redoStack[k].label ?? '修改', undoStack.length + (redoStack.length - k), 'future');
  box.scrollTop = box.scrollHeight;
}

/** 復原紀錄的名稱：按鈕的字、設定的名稱，或按的鍵 */
function eventLabel(): string | null {
  const ev = (globalThis as { event?: Event }).event;
  if (!ev) return null;
  if (ev instanceof KeyboardEvent) return `${MODE_NAMES[prefs.get('mode')]}（${ev.key}）`;
  const t = ev.target as HTMLElement | null;
  if (!t?.closest) return null;
  const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, 24);
  const button = t.closest('button');
  if (button) {
    const owner = button.closest('.layer')?.querySelector<HTMLInputElement>('input.name')?.value;
    return clean(owner ? `${owner}：${button.textContent}` : button.textContent || button.title);
  }
  const rowLabel = t.closest('.row')?.querySelector('label')?.textContent;
  const owner = t.closest('.layer')?.querySelector<HTMLInputElement>('input.name')?.value;
  const name = clean(rowLabel || (t as HTMLInputElement).title || t.closest('label')?.textContent);
  return name ? clean(owner && owner !== name ? `${owner}：${name}` : name) : null;
}

/** 這一筆畫的名稱（歷史面板） */
function strokeLabel(): string {
  const mode = prefs.get('mode');
  if (mode === 'height') return TOOL_NAMES[prefs.get('tool')];
  if (mode === 'paint') return `貼圖「${file?.layers[paintLayer]?.name ?? ''}」`;
  if (mode === 'foliage')
    return prefs.get('place')
      ? '單棵擺放'
      : `植被「${file?.foliage[paintFoliage]?.name ?? ''}」${prefs.get('erase') ? '擦掉' : ''}`;
  if (mode === 'path') return `路／河「${currentPath()?.name ?? ''}」`;
  return MODE_NAMES[mode];
}

const MODE_NAMES: Record<Mode, string> = {
  height: '高度',
  paint: '貼圖',
  foliage: '植被',
  path: '路／河',
  select: '選取',
  props: '物件',
  decal: '貼花',
  measure: '量測',
};

const TOOL_NAMES: Record<Tool, string> = {
  raise: '升高',
  lower: '降低',
  smooth: '平滑',
  flatten: '整平',
  noise: '雜訊',
  terrace: '梯田',
  ramp: '坡道',
  stamp: '蓋章',
  erode: '侵蝕',
  hole: '洞',
  plane: '斜面整平',
  smudge: '推移',
  pinch: '收縮',
};

// ───────── 匯出 ─────────

/** 下載檔案 */
function download(name: string, bytes: Uint8Array | string, type = 'application/octet-stream'): void {
  const blob = new Blob([bytes as BlobPart], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

/** 匯出：高度圖（16 位元 PNG、r16）、貼圖混合、植被密度、洞、網格（glb） */
async function exportAs(kind: string): Promise<void> {
  if (!file || !data) return;
  const base = displayName(fileName).replace(/（大地圖）$/, '') || 'terrain';
  const hm = data.heights;
  try {
    if (kind === 'height-png' || kind === 'height-r16') {
      const range = fitHeightRange(hm, file.height);
      if (kind === 'height-png') download(`${base}.height.png`, await heightmapToPng(hm, range), 'image/png');
      else {
        const out = new Uint8Array(hm.cols * hm.rows * 2);
        const span = range[1] - range[0] || 1;
        for (let i = 0; i < hm.data.length; i++) {
          const v = Math.round(Math.max(0, Math.min(1, (hm.data[i] - range[0]) / span)) * 65535);
          out[i * 2] = v & 255;
          out[i * 2 + 1] = v >> 8;
        }
        download(`${base}_${hm.cols}x${hm.rows}.r16`, out);
      }
      await showAlert(
        `匯出了 ${hm.cols}×${hm.rows} 的高度圖：最黑是 ${range[0].toFixed(2)} m、最白是 ${range[1].toFixed(2)} m，地形 ${file.size[0]}×${file.size[1]} m。用別的軟體改完後用「匯入高度圖」匯回來（輸入同樣的高度範圍）。`,
      );
    } else if (kind === 'map') {
      download(`${base}.map.png`, await topViewPng(2048), 'image/png');
      await showAlert(
        `匯出了 2048×2048 的俯視圖（地表的顏色、陰影、水、路與河、物件）：中心是地形的中心，${file.size[0]}×${file.size[1]} m 置中縮放到圖片裡。可以當遊戲的地圖、關卡設計的草圖。`,
      );
    } else if (kind === 'splat') {
      download(`${base}.splat.png`, await channelMapToPng(data.splat), 'image/png');
      if (data.splat2 && file.layers.length > 4)
        download(`${base}.splat2.png`, await channelMapToPng(data.splat2), 'image/png');
      await showAlert(
        `貼圖混合：RGBA 四個通道是第 1～4 層（${file.layers
          .slice(0, 4)
          .map((l) => l.name)
          .join('、')}）的權重${
          file.layers.length > 4
            ? `；splat2 是第 5～8 層（${file.layers
                .slice(4)
                .map((l) => l.name)
                .join('、')}）`
            : ''
        }。`,
      );
    } else if (kind === 'foliage') {
      if (!data.foliage && !data.foliage2) return void (await showAlert('還沒有植被'));
      if (data.foliage) download(`${base}.foliage.png`, await channelMapToPng(data.foliage), 'image/png');
      if (data.foliage2) download(`${base}.foliage2.png`, await channelMapToPng(data.foliage2), 'image/png');
      await showAlert(
        `植被密度：RGBA 四個通道是第 1～4 種（${file.foliage
          .slice(0, 4)
          .map((f) => f.name)
          .join('、')}）${file.foliage.length > 4 ? '；foliage2 是第 5～8 種' : ''}。`,
      );
    } else if (kind === 'holes') {
      if (!data.holes) return void (await showAlert('沒有洞'));
      download(`${base}.holes.png`, await channelMapToPng(data.holes), 'image/png');
    } else if (kind === 'glb') await exportGlb(base);
  } catch (e) {
    await showAlert(`匯出失敗：${(e as Error).message}`);
  }
}

/** 網格（glb）：三個 LOD（每 1、2、4 格一個頂點），貼圖是貼圖層的顏色依權重混合；洞的地方沒有三角形 */
async function exportGlb(base: string): Promise<void> {
  const d = data!;
  const f = file!;
  const hm = d.heights;
  const { GLTFExporter } = await import('three/examples/jsm/exporters/GLTFExporter.js');
  // 顏色貼圖：每一層的顏色依權重混合
  const size = Math.min(1024, Math.max(64, (hm.cols - 1) * 2));
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const colors = f.layers.map((l) => new THREE.Color(l.color));
  for (let py = 0; py < size; py++)
    for (let px = 0; px < size; px++) {
      const x = -hm.sizeX / 2 + ((px + 0.5) / size) * hm.sizeX;
      const z = -hm.sizeZ / 2 + ((py + 0.5) / size) * hm.sizeZ;
      let r = 0;
      let g = 0;
      let b = 0;
      let total = 0;
      colors.forEach((c, k) => {
        const w = layerWeight(x, z, k);
        r += c.r * w;
        g += c.g * w;
        b += c.b * w;
        total += w;
      });
      const i = (py * size + px) * 4;
      const s = total > 0 ? 1 / total : 0;
      img.data[i] = Math.min(255, Math.sqrt(r * s) * 255);
      img.data[i + 1] = Math.min(255, Math.sqrt(g * s) * 255);
      img.data[i + 2] = Math.min(255, Math.sqrt(b * s) * 255);
      img.data[i + 3] = 255;
    }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.flipY = false;
  tex.colorSpace = THREE.SRGBColorSpace;
  const material = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.95, metalness: 0 });
  const scene = new THREE.Scene();
  const hole = (x: number, z: number) => (d.holes?.sample(x, z, 0) ?? 0) >= 0.5;
  for (const [lod, step] of [1, 2, 4].entries()) {
    const cols = Math.floor((hm.cols - 1) / step) + 1;
    const rows = Math.floor((hm.rows - 1) / step) + 1;
    if (cols < 2 || rows < 2) break;
    const pos = new Float32Array(cols * rows * 3);
    const uv = new Float32Array(cols * rows * 2);
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        const k = r * cols + c;
        const x = hm.xOf(Math.min(hm.cols - 1, c * step));
        const z = hm.zOf(Math.min(hm.rows - 1, r * step));
        pos.set([x, hm.sample(x, z), z], k * 3);
        uv.set([(x + hm.sizeX / 2) / hm.sizeX, (z + hm.sizeZ / 2) / hm.sizeZ], k * 2);
      }
    const index: number[] = [];
    for (let r = 0; r < rows - 1; r++)
      for (let c = 0; c < cols - 1; c++) {
        const a = r * cols + c;
        if (d.holes && hole(pos[a * 3] + (hm.cellX * step) / 2, pos[a * 3 + 2] + (hm.cellZ * step) / 2)) continue;
        // 朝上：從上面看是逆時針
        index.push(a, a + cols, a + 1, a + 1, a + cols, a + cols + 1);
      }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setIndex(index);
    g.computeVertexNormals();
    const mesh = new THREE.Mesh(g, material);
    mesh.name = `${base}_LOD${lod}`;
    mesh.visible = lod === 0;
    scene.add(mesh);
  }
  const out = await new GLTFExporter().parseAsync(scene, { binary: true, onlyVisible: false });
  download(`${base}.glb`, new Uint8Array(out as ArrayBuffer), 'model/gltf-binary');
  for (const m of scene.children as THREE.Mesh[]) m.geometry.dispose();
  material.dispose();
  tex.dispose();
  await showAlert(
    `匯出了 ${base}.glb：${scene.children.length} 個 LOD（${scene.children.map((m) => m.name).join('、')}；LOD0 最細），貼圖是貼圖層的顏色依權重混合（${size}×${size}）。`,
  );
}

$<HTMLSelectElement>('exportSel').onchange = (e) => {
  const sel = e.target as HTMLSelectElement;
  const kind = sel.value;
  sel.value = '';
  void exportAs(kind);
};

// ───────── 面板收合 ─────────

/** 右邊的面板：點標題收起來、展開（記住）；Alt＋點一下只展開這一個 */
function setupCollapsible(): void {
  const secs = [...document.querySelectorAll<HTMLElement>('.side > .sec')];
  const titleOf = (sec: HTMLElement) => sec.querySelector('.panel-title')?.textContent?.trim() ?? '';
  const apply = () => {
    const closed = new Set(prefs.get('collapsed'));
    for (const sec of secs) {
      const h = sec.querySelector<HTMLElement>('.panel-title');
      const c = closed.has(titleOf(sec));
      sec.classList.toggle('collapsed', c);
      h?.setAttribute('aria-expanded', String(!c));
    }
  };
  for (const sec of secs) {
    const h = sec.querySelector<HTMLElement>('.panel-title');
    if (!h) continue;
    h.tabIndex = 0;
    h.setAttribute('role', 'button');
    h.title = '點一下收起來／展開（Alt＋點一下：只展開這一個）';
    const toggle = (only: boolean) => {
      const name = titleOf(sec);
      const closed = new Set(prefs.get('collapsed'));
      if (only) {
        for (const other of secs) closed.add(titleOf(other));
        closed.delete(name);
      } else if (closed.has(name)) closed.delete(name);
      else closed.add(name);
      prefs.set('collapsed', [...closed]);
      apply();
    };
    h.addEventListener('click', (e) => toggle(e.altKey));
    h.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      e.stopPropagation();
      toggle(e.altKey);
    });
  }
  apply();
}

setupCollapsible();

// ───────── 開始 ─────────

void (async () => {
  [textures, models] = await Promise.all([listTextures().catch(() => []), listModels().catch(() => [])]);
  library.setModels(models);
  renderPlayModels();
  renderProps();
  renderLighting();
  if (prefs.get('playModel') && models.includes(prefs.get('playModel'))) void usePlayModel(prefs.get('playModel'));
  const names = await refreshFileList();
  const want = new URLSearchParams(location.search).get('file');
  const wanted = want ? fileNameOf(want) : null;
  const pick =
    wanted && names.includes(wanted) ? wanted : names.includes(prefs.get('file')) ? prefs.get('file') : names[0];
  renderAll();
  if (!storage.getJson(GUIDE_KEY, false)) showGuide(0);
  if (pick) await open(pick);
  else $('viewMsg').textContent = '還沒有地形：按「新增」建立一個';
})();
