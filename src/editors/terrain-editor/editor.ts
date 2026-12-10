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
import { paintLayer as paintLayerWeights, writeWeights } from '../../terrain/brushes';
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
  readTerrain,
  terrainNameOf,
  writeTerrain,
} from './files';
import { TerrainView3D, type TerrainPoint } from './view';
import { type LibraryItem, ObjectLibrary } from './library';
import {
  SURFACES,
  SURFACE_KINDS,
  type SurfaceKind,
  surfaceAverage,
  surfaceFromName,
  surfacePixels,
} from '../../terrain/surfaces';
import { colorWheel } from '../shared/colorWheel';
import { DEFAULT_HEIGHT_BLEND } from '../../terrain/mesh';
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

type Mode = 'height' | 'paint' | 'foliage';

interface Snapshot {
  file: string;
  heights: Float32Array;
  cols: number;
  rows: number;
  splat: Uint8Array;
  splatW: number;
  splatH: number;
  /** 第 5～8 層（超過 4 層時） */
  splat2: Uint8Array | null;
  foliage: Uint8Array | null;
  /** 第 5～8 種植被的密度 */
  foliage2: Uint8Array | null;
  folW: number;
  folH: number;
}

const prefs = preferences('hero-terrain-editor', {
  mode: 'height' as Mode,
  tool: 'raise' as HeightTool,
  radius: 6,
  strength: 0.4,
  falloff: 0.5,
  erase: false,
  file: '',
});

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
  applyTarget: () => {
    const def = file?.foliage[paintFoliage];
    return def && !def.model ? def.name : null;
  },
});

// ───────── 復原 ─────────

function snapshot(): Snapshot {
  return {
    file: JSON.stringify(file),
    heights: data!.heights.data.slice(),
    cols: data!.heights.cols,
    rows: data!.heights.rows,
    splat: data!.splat.data.slice(),
    splatW: data!.splat.width,
    splatH: data!.splat.height,
    splat2: data!.splat2?.data.slice() ?? null,
    foliage: data!.foliage?.data.slice() ?? null,
    foliage2: data!.foliage2?.data.slice() ?? null,
    folW: data!.foliage?.width ?? 0,
    folH: data!.foliage?.height ?? 0,
  };
}

/** 復原最多保留的步數（依地形大小，大約 200MB 以內） */
function undoLimit(): number {
  if (!data) return 50;
  const bytes =
    data.heights.data.length * 4 +
    data.splat.data.length * (data.splat2 ? 2 : 1) +
    (data.foliage?.data.length ?? 0) * (data.foliage2 ? 2 : 1);
  return Math.max(5, Math.min(60, Math.floor(200e6 / bytes)));
}

/** 改之前呼叫（記錄改之前的樣子） */
function pushUndo(s: Snapshot = snapshot()): void {
  undoStack.push(s);
  while (undoStack.length > undoLimit()) undoStack.shift();
  redoStack.length = 0;
  markDirty();
}

function restore(s: Snapshot): void {
  file = JSON.parse(s.file) as TerrainFile;
  const sameSize = data && data.heights.cols === s.cols && data.heights.rows === s.rows;
  const heights = new Heightmap(s.cols, s.rows, file.size[0], file.size[1], s.heights.slice());
  const splat = new ChannelMap(s.splatW, s.splatH, file.size[0], file.size[1], s.splat.slice());
  const foliage = s.foliage ? new ChannelMap(s.folW, s.folH, file.size[0], file.size[1], s.foliage.slice()) : null;
  const splat2 = s.splat2 ? new ChannelMap(s.splatW, s.splatH, file.size[0], file.size[1], s.splat2.slice()) : null;
  const foliage2 = s.foliage2 ? new ChannelMap(s.folW, s.folH, file.size[0], file.size[1], s.foliage2.slice()) : null;
  data = { file, heights, splat, foliage, splat2, foliage2 };
  view.setData(data, !sameSize);
  paintLayer = Math.min(paintLayer, file.layers.length - 1);
  paintFoliage = Math.max(0, Math.min(paintFoliage, file.foliage.length - 1));
  renderAll();
}

function undo(): void {
  const s = undoStack.pop();
  if (!s || !data) return;
  redoStack.push(snapshot());
  restore(s);
  markDirty();
}

function redo(): void {
  const s = redoStack.pop();
  if (!s || !data) return;
  undoStack.push(snapshot());
  restore(s);
  markDirty();
}

function markDirty(): void {
  dirty = true;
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
  const sel = $<HTMLSelectElement>('fileSelect');
  sel.replaceChildren();
  const all = fileName && !names.includes(fileName) ? [...names, fileName] : names;
  if (!all.length) sel.append(el('option', { value: '' }, '（public/terrain 還沒有地形）'));
  for (const n of all)
    sel.append(el('option', { value: n }, terrainNameOf(n) + (names.includes(n) ? '' : '（未儲存）')));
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
  dirty = !saved;
  undoStack.length = redoStack.length = 0;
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
    const d = await readTerrain(name);
    setTerrain(name, d.file, d, true);
  } catch (e) {
    await showAlert(`開啟 ${name} 失敗：${(e as Error).message}`);
  }
}

async function confirmDiscard(): Promise<boolean> {
  if (!dirty) return true;
  return showConfirm(`「${terrainNameOf(fileName)}」還沒儲存，要放棄修改嗎？`, { ok: '放棄修改', danger: true });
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
  setTerrain(name, f, d, false);
  await refreshFileList();
}

async function save(): Promise<void> {
  if (!file || !data || !fileName) return;
  // 高度範圍包含所有的高度（存成 16 位元時不會被切掉）
  file.height = fitHeightRange(data.heights, file.height);
  data.file = file;
  try {
    await writeTerrain(fileName, file, data);
    dirty = false;
    renderHeader();
    await refreshFileList();
  } catch (e) {
    await showAlert(`儲存失敗：${(e as Error).message}`);
  }
}

async function remove(): Promise<void> {
  if (!fileName) return;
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

function brushAt(p: TerrainPoint) {
  return {
    x: p.x,
    z: p.z,
    radius: prefs.get('radius'),
    strength: prefs.get('strength'),
    falloff: prefs.get('falloff'),
  };
}

/** 上一筆還在讀回 GPU 上畫的高度：這一筆不畫（復原要用正確的高度） */
let strokeEnding: Promise<unknown> | null = null;
let skipStroke = false;

view.onStroke = (p, dt, first) => {
  if (!data || !file) return;
  if (first) {
    skipStroke = !!strokeEnding;
    if (skipStroke) return;
    strokeBefore = snapshot();
    flattenTarget = p.y;
    view.beginStroke();
  }
  if (skipStroke) return;
  const b = brushAt(p);
  if (prefs.get('mode') === 'height') {
    const tool = prefs.get('tool');
    // 強度 0～1 換成每秒的量：升高、降低、雜訊和半徑成比例（大筆刷改得多），平滑、整平是每秒接近幾成
    const k = prefs.get('strength');
    const strength = tool === 'smooth' || tool === 'flatten' ? k * 3 : k * Math.max(1, b.radius) * 0.8;
    // WebGPU 時在 GPU 上算（放開滑鼠才讀回）；碰撞體、植被放開滑鼠才更新
    view.paintHeights(tool, { ...b, strength }, dt, {
      target: flattenTarget,
      noiseScale: Math.max(2, b.radius / 2),
      seed: 7,
    });
  } else if (prefs.get('mode') === 'paint') {
    const rect = paintLayerWeights(
      data.splat,
      data.splat2 ?? null,
      paintLayer,
      {
        ...b,
        strength: prefs.get('strength') * 4,
      },
      dt,
    );
    if (rect) view.refresh(null);
  } else if (paintFoliage < file.foliage.length) {
    const k = prefs.get('strength') * 4 * (prefs.get('erase') ? -1 : 1);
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
  $('docName').textContent = fileName ? `${terrainNameOf(fileName)}${dirty ? ' ●' : ''}` : '';
  $<HTMLButtonElement>('saveBtn').disabled = !data;
  $<HTMLButtonElement>('deleteBtn').disabled = !fileName;
  $<HTMLButtonElement>('copyBtn').disabled = !fileName;
  $<HTMLButtonElement>('undoBtn').disabled = !undoStack.length;
  $<HTMLButtonElement>('redoBtn').disabled = !redoStack.length;
  document.title = `${fileName ? `${terrainNameOf(fileName)}${dirty ? ' ●' : ''} - ` : ''}Hero Engine 地形編輯器`;
}

function renderTools(): void {
  const mode = prefs.get('mode');
  for (const b of $('modeSwitch').querySelectorAll<HTMLButtonElement>('button'))
    b.classList.toggle('active', b.dataset.mode === mode);
  $('toolSeg').hidden = mode !== 'height';
  $('layerSeg').hidden = mode !== 'paint';
  $('foliageSeg').hidden = mode !== 'foliage';
  $('eraseBtn').hidden = mode !== 'foliage';
  $('eraseBtn').classList.toggle('active', prefs.get('erase'));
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
}

function selectFoliage(i: number): void {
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
  renderWater();
  renderHeader();
  renderTools();
  renderTerrainInfo();
  renderLayers();
  renderRules();
  renderFoliage();
  renderCode();
}

// ───────── 植被 ─────────

const SHAPE_NAMES: [TerrainFoliageShape, string][] = FOLIAGE_SHAPE_KINDS.map((k) => [k, FOLIAGE_SHAPES[k].label]);

function renderFoliageCounts(): void {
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
          el('span', {}, '顯示距離'),
          distance,
          el('span', {}),
          el('span', {}),
          el('div', { class: 'chk' }, shadow, collider),
        ),
        el('div', { class: 'btns' }, fill),
      ),
    );
    box.append(row);
  });
  $<HTMLButtonElement>('addFoliageBtn').disabled = file.foliage.length >= MAX_TERRAIN_FOLIAGE || !data;
  renderFoliageCounts();
  library.refreshTarget();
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
    // .r16、.raw：沒有檔頭的 16 位元高度圖（正方形）；其他當成 PNG
    img = /\.(r16|raw)$/i.test(f.name) ? decodeR16(bytes) : await decodePng(bytes);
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
  view.setData(data, true);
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
    prefs.set('tool', b.dataset.tool as HeightTool);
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
] as [string, boolean, (w: NonNullable<TerrainFile['water']>, v: string) => void][]) {
  const input = $<HTMLInputElement>(id);
  if (live) input.oninput = () => editWater((w) => apply(w, input.value), true);
  input.onchange = () => editWater((w) => apply(w, input.value), false);
}
$('eraseBtn').onclick = () => {
  prefs.set('erase', !prefs.get('erase'));
  renderTools();
};
$('addRuleBtn').onclick = addRule;
$('autoPaintBtn').onclick = applyAutoPaint;
$<HTMLInputElement>('noiseHeight').value = '12';
$<HTMLInputElement>('noiseScale').value = '40';
$<HTMLInputElement>('noiseSeed').value = '1';

const TOOL_KEYS: Record<string, HeightTool> = {
  KeyQ: 'raise',
  KeyW: 'lower',
  KeyE: 'smooth',
  KeyR: 'flatten',
  KeyT: 'noise',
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
  if (mod || e.altKey) return;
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
});
addEventListener('beforeunload', (e) => {
  if (dirty) e.preventDefault();
});

// ───────── 開始 ─────────

void (async () => {
  [textures, models] = await Promise.all([listTextures().catch(() => []), listModels().catch(() => [])]);
  const names = await refreshFileList();
  const want = new URLSearchParams(location.search).get('file');
  const wanted = want ? fileNameOf(want) : null;
  const pick =
    wanted && names.includes(wanted) ? wanted : names.includes(prefs.get('file')) ? prefs.get('file') : names[0];
  renderAll();
  if (pick) await open(pick);
  else $('viewMsg').textContent = '還沒有地形：按「新增」建立一個';
})();
