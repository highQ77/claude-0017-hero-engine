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
import { ChannelMap, Heightmap, fillNoise, paintChannel, type HeightTool } from '../../terrain';
import {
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
import { autoPaint, createTerrainData, decodeR16, fitHeightRange, heightmapFromPng } from '../../terrain/terrainData';
import { FOLIAGE_SHAPE_COLORS } from '../../terrain/foliage';
import {
  MAX_TERRAIN_FOLIAGE,
  MAX_TERRAIN_LAYERS,
  TERRAIN_FILE_FORMAT,
  TERRAIN_FILE_VERSION,
  type TerrainAutoPaintRule,
  type TerrainFile,
  type TerrainFoliageDef,
  type TerrainFoliageShape,
  type TerrainPathDef,
  defaultTerrainWater,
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
  writeLayerBytes,
  writeTerrain,
  writeTilesManifest,
} from './files';
import { HeightLayers } from './heightLayers';
import { deleteBackup, loadBackup, makeBackup, readBackup, writeBackup } from './autosave';
import {
  type ClipParts,
  type ClipTransform,
  type RegionClip,
  type WorldRect,
  clearRegion,
  clipSize,
  clipToStamp,
  copyRegion,
  pasteRect,
  pasteRegion,
  rectFrom,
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
import { type LibraryItem, ObjectLibrary, loadGltf } from './library';
import {
  SURFACES,
  SURFACE_KINDS,
  type SurfaceKind,
  surfaceAverage,
  surfaceFromName,
  surfacePixels,
} from '../../terrain/surfaces';
import { colorWheel } from '../shared/colorWheel';
import { DEFAULT_HEIGHT_BLEND, type TerrainOverlayMode } from '../../terrain/mesh';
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

type Mode = 'height' | 'paint' | 'foliage' | 'path' | 'select';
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
  selParts: { heights: true, splat: true, foliage: true } as ClipParts,
  selRelative: true,
  /** 試玩的角色模型（public 裡的路徑；'' 是膠囊） */
  playModel: '',
  /** 自己存的筆刷預設 */
  presets: [] as BrushPreset[],
});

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
function pushUndo(s: Snapshot = snapshot()): void {
  undoStack.push(s);
  redoStack.length = 0;
  scheduleCompress();
  trimUndo();
  markDirty();
}

function restore(s: Snapshot): void {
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
  restore(s);
  compress(cur, currentState()!);
  undoStack.push(cur);
  trimUndo();
  markDirty();
}

function markDirty(): void {
  dirty = true;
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
  for (const n of all) sel.append(el('option', { value: n }, displayName(n) + (names.includes(n) ? '' : '（未儲存）')));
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
  fileName = name;
  file = f;
  data = d;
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
    // 大地圖：重新切開存回每一塊（大小、位置和原本一樣）
    if (tiled) await writeTiles(tiled.base, tiled.n, tiled.center);
    else await writeTerrain(fileName, file, data);
    if (layers || hadLayerFile) await writeLayerBytes(layerFileOf(fileName), layers?.toBytes() ?? null);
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

/** 上一筆還在讀回 GPU 上畫的高度：這一筆不畫（復原要用正確的高度） */
let strokeEnding: Promise<unknown> | null = null;
let skipStroke = false;

view.onStroke = (p, dt, first, pressure) => {
  if (!data || !file) return;
  if (first && statusSticky) {
    statusSticky = false;
    statusOverride = null;
    renderStatus();
  }
  if (prefs.get('mode') === 'path') return strokePath(p, first);
  if (prefs.get('mode') === 'select') return strokeSelect(p, first);
  if (prefs.get('mode') === 'foliage' && prefs.get('place')) return strokePlace(p, first);
  const tool = prefs.get('tool');
  const height = prefs.get('mode') === 'height';
  if (first) {
    skipStroke = !!strokeEnding;
    if (skipStroke) return;
    // 上一個動作的紀錄先縮小（這一筆開始改資料之前）
    compressPending(undoStack);
    strokeBefore = snapshot();
    flattenTarget = p.y;
    strokeAngle = (prefs.get('angle') * Math.PI) / 180;
    view.beginStroke();
    if (height && tool === 'ramp') rampStart = { x: p.x, z: p.z, y: p.y };
  }
  if (skipStroke) return;
  // 隨機旋轉：每一下換一個角度（不規則的筆觸）
  if (prefs.get('randomAngle') && !first) strokeAngle = Math.random() * Math.PI * 2;
  const b = brushAt(p, pressure);
  if (height) {
    if (tool === 'hole') {
      // 洞：畫在洞的通道圖（擦掉時補回去）
      if (!data.holes) data.holes = new ChannelMap(data.heights.cols, data.heights.rows, file.size[0], file.size[1]);
      file.holes = true;
      const rect = paintChannel(
        data.holes,
        0,
        { ...b, strength: b.strength * 6 * (prefs.get('erase') ? -1 : 1) },
        dt,
        false,
      );
      if (rect) view.refreshHoles();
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
      tool === 'smooth' || tool === 'flatten' || tool === 'terrace'
        ? k * 3
        : tool === 'erode'
          ? k * 12
          : k * Math.max(1, b.radius) * 0.8;
    // WebGPU 時圓形筆刷在 GPU 上算（放開滑鼠才讀回）；碰撞體、植被放開滑鼠才更新
    view.paintHeights(tool, { ...b, strength }, dt, {
      target: flattenTarget,
      noiseScale: Math.max(2, b.radius / 2),
      seed: tool === 'erode' ? Math.floor(Math.random() * 1e9) : 7,
      step: prefs.get('terraceStep'),
      amount: prefs.get('stampHeight') * (pressure < 1 && prefs.get('pressureStrength') ? pressure : 1),
    });
  } else if (prefs.get('mode') === 'paint') {
    const rect = paintLayerWeights(
      data.splat,
      data.splat2 ?? null,
      paintLayer,
      {
        ...b,
        strength: b.strength * 4,
      },
      dt,
    );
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
    const rect = paintChannel(map, paintFoliage % 4, { ...b, strength: k }, dt, false);
    if (rect) view.refreshFoliage(rect);
  }
};

view.onStrokeEnd = () => {
  if (skipStroke) {
    skipStroke = false;
    return;
  }
  const before = strokeBefore;
  strokeBefore = null;
  // 坡道：從按下的點到放開的點
  if (rampStart && rampEnd && data && prefs.get('mode') === 'height' && prefs.get('tool') === 'ramp') {
    const rect = applyRamp(
      data.heights,
      rampStart,
      rampEnd,
      prefs.get('radius') * 2,
      prefs.get('falloff'),
      currentMask(),
    );
    if (rect) view.refresh(rect);
  }
  rampStart = rampEnd = null;
  if (prefs.get('mode') === 'select') {
    selStart = null;
    renderSelect();
    return;
  }
  if (prefs.get('mode') === 'foliage' && prefs.get('place')) {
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
};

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
  renderSelect();
  showPathGuide();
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
    const b = el('button', { title: `畫「${f.name}」（${i + 4}）` }, f.name);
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
      { title: `畫「${l.name}」（${i + 4}）` },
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

function selectFoliage(i: number): void {
  if (i !== paintFoliage) selectedPlaced = -1;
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
      `world.spawn(Transform, TerrainStreamer.with({ src: 'terrain/${tiled.base}.tiles.json', loadDistance: ${Math.round(file!.size[0] / tiled.n)} }));`,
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
}

// ───────── 高度圖層 ─────────

/** 高度圖層（沒有用圖層時 null） */
let heightLayers: HeightLayers | null = null;
/** 這個地形有沒有存過圖層的檔案（沒有圖層時要刪掉它） */
let hadLayerFile = false;

async function loadHeightLayers(name: string, d: TerrainData): Promise<void> {
  hadLayerFile = false;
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
/** 正在改的大地圖（打開的是一般的地形時 null） */
let tiled: { base: string; n: number; center: [number, number] } | null = null;

/** 顯示用的名稱 */
function displayName(name: string): string {
  return name.startsWith(TILED) ? `${name.slice(TILED.length)}（大地圖）` : terrainNameOf(name);
}

/** 編輯圖層的檔案（大地圖：<名稱>_tiles.layers.bin） */
function layerFileOf(name: string): string {
  return name.startsWith(TILED) ? `${name.slice(TILED.length)}_tiles.terrain.json` : name;
}

/** 打開大地圖：讀所有區塊、合成一整張 */
async function openTiled(base: string): Promise<void> {
  const manifest = parseTerrainTiles(await readTilesManifest(base));
  $('viewMsg').hidden = false;
  $('viewMsg').textContent = `讀取 ${manifest.tiles.length} 塊…`;
  const pieces = await Promise.all(
    manifest.tiles.map(async (t) => ({ x: t.x, z: t.z, data: await readTerrain(t.file.replace(/^.*\//, '')) })),
  );
  const merged = mergeTerrainTiles(pieces);
  setTerrain(TILED + base, merged.data.file, merged.data, true);
  tiled = { base, n: merged.n, center: merged.center };
  renderAll();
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
        selectedPlaced = -1;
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
function erodeAll(kind: 'hydraulic' | 'thermal'): void {
  if (!file || !data) return;
  pushUndo();
  const hm = data.heights;
  if (kind === 'hydraulic')
    hydraulicErosion(hm, {
      droplets: Math.round(hm.cols * hm.rows * prefs.get('erosionAmount')),
      seed: Math.floor(Math.random() * 1e9),
    });
  else thermalErosion(hm, { iterations: 30, talus: prefs.get('talus') });
  view.refresh(undefined);
  renderTerrainInfo();
}

// ───────── 疊加顯示、小地圖、相機書籤 ─────────

function renderOverlay(): void {
  const mode = prefs.get('overlay');
  $<HTMLSelectElement>('overlaySel').value = mode;
  const v = $<HTMLInputElement>('overlayValue');
  v.hidden = mode === 'none';
  if (mode === 'contour') {
    v.value = String(prefs.get('contourStep'));
    v.title = '等高線的間距（公尺；每 5 條一條粗線）';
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
      step: prefs.get('contourStep'),
      water: file?.water?.level,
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
  if (v > 0) prefs.set(prefs.get('overlay') === 'contour' ? 'contourStep' : 'overlaySlope', v);
  renderOverlay();
};
$<HTMLInputElement>('colliderOn').onchange = (e) => {
  prefs.set('colliders', (e.target as HTMLInputElement).checked);
  renderOverlay();
};

/** 地形改了就加一（小地圖重畫） */
let mapVersion = 0;
let mapDrawn = -1;
let mapDrawnAt = 0;
const mapBase = document.createElement('canvas');
mapBase.width = mapBase.height = 180;

/** 小地圖的底圖：貼圖層的顏色 × 山的陰影（從左上照過來），水面下是水的顏色 */
function drawMapBase(): void {
  const ctx = mapBase.getContext('2d')!;
  const size = mapBase.width;
  ctx.clearRect(0, 0, size, size);
  if (!data || !file) return;
  const hm = data.heights;
  const scale = Math.min(size / hm.sizeX, size / hm.sizeZ);
  const w = Math.round(hm.sizeX * scale);
  const h = Math.round(hm.sizeZ * scale);
  const img = ctx.createImageData(w, h);
  const colors = file.layers.map((l) => new THREE.Color(l.color));
  const water = file.water ? new THREE.Color(file.water.deepColor) : null;
  const shallow = file.water ? new THREE.Color(file.water.color) : null;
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
      if (water && shallow && file.water && y < file.water.level) {
        const t = Math.min(1, (file.water.level - y) / file.water.depth);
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

/** 選取的那一棵（選取的植被的 placed 裡第幾個） */
let selectedPlaced = -1;
let placeMoved = false;

/** 擺放的植被：畫出每一棵的位置（選取的黃色） */
function showPlaced(): void {
  if (prefs.get('mode') !== 'foliage' || !prefs.get('place')) {
    if (prefs.get('mode') !== 'path') view.setMarkers([], -1);
    return;
  }
  const def = file?.foliage[paintFoliage];
  view.setMarkers(
    (def?.placed ?? []).map(([x, z]) => ({ x, z })),
    selectedPlaced,
  );
}

/** 重建這一棵附近的植被 */
function refreshPlacedAt(x: number, z: number): void {
  const r = 4;
  view.refreshFoliageArea({ x0: x - r, z0: z - r, x1: x + r, z1: z + r });
}

/** 點一下：靠近已經擺的就拖它，否則放一棵新的 */
function strokePlace(p: TerrainPoint, first: boolean): void {
  if (!file || !data) return;
  const def = file.foliage[paintFoliage];
  if (!def) return;
  if (first) {
    compressPending(undoStack);
    strokeBefore = snapshot();
    placeMoved = false;
    const list = def.placed ?? [];
    let best = -1;
    let bestD = 1.5;
    list.forEach(([x, z, , k], n) => {
      const d = Math.hypot(x - p.x, z - p.z);
      if (d < Math.max(bestD, k * 0.8) && (best < 0 || d < bestD)) {
        best = n;
        bestD = d;
      }
    });
    if (best < 0) {
      ensureFoliageMap(paintFoliage);
      def.placed = [
        ...list,
        [round2(p.x), round2(p.z), Math.round(Math.random() * 360), round2((def.scale[0] + def.scale[1]) / 2)],
      ];
      best = def.placed.length - 1;
      placeMoved = true;
      refreshPlacedAt(p.x, p.z);
    }
    selectedPlaced = best;
  } else if (selectedPlaced >= 0 && def.placed?.[selectedPlaced]) {
    const cur = def.placed[selectedPlaced];
    if (Math.hypot(cur[0] - p.x, cur[1] - p.z) > 0.05) {
      const [ox, oz] = cur;
      def.placed[selectedPlaced] = [round2(p.x), round2(p.z), cur[2], cur[3]];
      placeMoved = true;
      refreshPlacedAt(ox, oz);
      refreshPlacedAt(p.x, p.z);
    }
  }
  showPlaced();
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/** 選取的那一棵：, . 旋轉、- = 大小、Delete 刪掉；有處理時回傳 true */
function placeKey(e: KeyboardEvent): boolean {
  const def = file?.foliage[paintFoliage];
  const item = def?.placed?.[selectedPlaced];
  if (!def || !item) return false;
  const change = (fn: () => void) => {
    pushUndo();
    fn();
    refreshPlacedAt(item[0], item[1]);
    showPlaced();
    renderFoliage();
    return true;
  };
  if (e.code === 'Comma' || e.code === 'Period')
    return change(() => (item[2] = (((item[2] + (e.code === 'Comma' ? -15 : 15)) % 360) + 360) % 360));
  if (e.code === 'Minus' || e.code === 'Equal')
    return change(() => (item[3] = round2(Math.max(0.05, item[3] * (e.code === 'Minus' ? 0.9 : 1.1)))));
  if (e.code === 'Delete' || e.code === 'Backspace')
    return change(() => {
      def.placed!.splice(selectedPlaced, 1);
      if (!def.placed!.length) delete def.placed;
      selectedPlaced = -1;
    });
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
        if (Number.isFinite(v)) edit(() => apply(v), path.kind === 'river');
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
      grid.append(el('span', {}, '顏色'), color, el('span', {}));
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
        el('div', { class: 'btns' }, apply),
      ),
    );
    box.append(row);
  });
  showPathGuide();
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
  ['erosionAmount', 'erosionAmount', 0.1],
  ['talus', 'talus', 5],
] as const)
  $<HTMLInputElement>(id).onchange = (e) => {
    const v = Number((e.target as HTMLInputElement).value);
    if (Number.isFinite(v)) prefs.set(key, Math.max(min, v));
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
};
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
  if (mod || e.altKey) return;
  if (e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
    const b = bookmarks()[Number(e.code.slice(5)) - 1];
    if (b) view.setCamera(b);
    return;
  }
  if (e.code === 'Digit1' || e.code === 'Digit2' || e.code === 'Digit3') {
    prefs.set('mode', (['height', 'paint', 'foliage'] as const)[Number(e.code.slice(5)) - 1]);
    renderTools();
    renderFoliage();
  } else if (/^Digit[4-7]$/.test(e.code)) {
    // 4～7：貼圖模式選層、植被模式選植被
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
        TOOL_HINTS[prefs.get('tool')] + (prefs.get('erase') && prefs.get('tool') === 'hole' ? '（現在是補回去）' : '');
    else if (mode === 'paint')
      text = `貼圖：拖曳畫上「${file?.layers[paintLayer]?.name ?? ''}」。4～7 換層；右邊「地表」換貼圖、顏色`;
    else if (mode === 'foliage')
      text = prefs.get('place')
        ? '單棵：點一下放一棵，拖曳移動；, . 旋轉、- = 大小、Delete 刪掉；G 回到畫密度'
        : file?.foliage.length
          ? `植被：拖曳畫「${file.foliage[paintFoliage]?.name ?? ''}」的密度${prefs.get('erase') ? '（現在是擦掉，X 切換）' : '；X 擦掉'}；G 一棵一棵擺放`
          : '植被：右邊「物件庫」或「植被」先加一種';
    else if (mode === 'path')
      text = '路／河：點一下加一點（點在曲線上是插入），拖曳移動點，Delete 刪掉選取的點；右邊按「套用」';
    else if (mode === 'select' && !text) text = '選取：拖曳框出一塊範圍';
  }
  // 只畫在…（遮罩開著時提醒，免得以為筆刷壞了）
  if (mode === 'height' || mode === 'paint' || mode === 'foliage') {
    const masks: string[] = [];
    if (prefs.get('maskSlopeOn')) masks.push(`坡度 ${prefs.get('maskSlope').join('～')}°`);
    if (prefs.get('maskHeightOn')) masks.push(`高度 ${prefs.get('maskHeight').join('～')} m`);
    if (prefs.get('maskLayerOn')) masks.push(`貼圖「${file?.layers[prefs.get('maskLayer')]?.name ?? ''}」`);
    if (masks.length && !(mode === 'foliage' && prefs.get('place'))) text += `　・　只畫在：${masks.join('、')}`;
  }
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
    'Alt＋左鍵拖曳：轉動　右鍵拖曳：平移　滾輪：縮放　F：看整塊地形。右上角的小地圖點一下也可以移過去（M 開關）。',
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
let clipboard: { clip: RegionClip; moveFrom: WorldRect | null } | null = null;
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
  clipboard = { clip, moveFrom: move ? { ...selection } : null };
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

// ───────── 開始 ─────────

void (async () => {
  [textures, models] = await Promise.all([listTextures().catch(() => []), listModels().catch(() => [])]);
  library.setModels(models);
  renderPlayModels();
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
