/**
 * 圖集編輯器：編輯 public/atlases/*.atlas.json（哪些圖打包在一起、九宮格、中心點、格子圖、影格動畫），
 * 預覽打包的結果。開發時圖片照樣一張一張讀；node hero build 才打包（tools/atlas-build-plugin.ts）。
 *
 * 讀寫檔案、圖片清單、用在哪裡、試打包透過開發伺服器的 /__atlas（tools/atlas-files-plugin.ts）。
 * 預覽的排列和打包工具同一套（src/core/atlasPack.ts），見 packPreview.ts。
 */
import {
  ATLAS_ANIMATION_NAME,
  type AtlasAnimationDef,
  type AtlasFile,
  type AtlasSheet,
  DEFAULT_ATLAS_PACK,
  atlasAnimationFrameAt,
  atlasImages,
  checkAtlasFile,
  parseAtlasFile,
  parseFrameRef,
  resolveAtlasAnimation,
  sheetFrameRects,
  stringifyAtlasFile,
} from '../../core/atlasFile';
import { atlasPageUsage } from '../../core/atlasPack';
import { showAlert, showConfirm, showPrompt } from '../shared/dialog';
import { download, h } from '../shared/dom';
import { request, requestText } from '../shared/http';
import { openSliceEditor } from '../shared/sliceEditor';
import { storage } from '../shared/storage';
import {
  type ImageEntry,
  type LoadedImage,
  type PackPreview,
  buildPreview,
  detectGrid,
  drawPage,
  estimatePng,
  loadImage,
} from './packPreview';

const KEY = 'hero-atlas-editor';
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ───────── 狀態 ─────────

interface FileInfo {
  name: string;
  title: string;
  images: string[];
  error?: string;
}
interface Usage {
  file: string;
  line: number;
  kind: 'ui' | 'particles' | 'code' | 'other';
}

let files: FileInfo[] = [];
let images: ImageEntry[] = [];
/** 圖片 → 用到的地方（整個專案掃一次；按 ↻ 重新掃） */
let usage: Record<string, Usage[]> = {};
/** 目前的圖集 */
let docName: string | null = null;
let doc: AtlasFile | null = null;
/** 存檔時的內容（比較有沒有改） */
let savedText = '';
const undoStack: string[] = [];
const redoStack: string[] = [];
let preview: PackPreview | null = null;
let pageIndex = 0;
/** 選取的圖（左邊清單，可以多選）；selected 是主要的那張（右邊顯示） */
const picked = new Set<string>();
let selected: string | null = null;
let animName: string | null = null;
let frameSel = -1;

const newFile = (): AtlasFile => ({ format: 'hero-atlas', version: 1, images: [] });
const dirty = () => !!doc && stringifyAtlasFile(doc) !== savedText;

// ───────── 小工具 ─────────

let toastTimer = 0;
function toast(message: string, error = false): void {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', error);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), error ? 5000 : 2200);
}
const kb = (n: number) => (n < 1024 ? `${n} B` : `${Math.round(n / 102.4) / 10} KB`);
const imageOf = (path: string) => images.find((i) => i.path === path);

/** 修改設定（記錄復原） */
function commit(change: (f: AtlasFile) => void): void {
  if (!doc) return;
  undoStack.push(stringifyAtlasFile(doc));
  if (undoStack.length > 200) undoStack.shift();
  redoStack.length = 0;
  change(doc);
  refresh();
}

function undo(): void {
  if (!doc || !undoStack.length) return;
  redoStack.push(stringifyAtlasFile(doc));
  doc = parseAtlasFile(undoStack.pop()!);
  refresh();
}
function redo(): void {
  if (!doc || !redoStack.length) return;
  undoStack.push(stringifyAtlasFile(doc));
  doc = parseAtlasFile(redoStack.pop()!);
  refresh();
}

/** 設定改了：更新所有面板，重新排列預覽 */
function refresh(): void {
  renderHeader();
  renderSettings();
  renderImages();
  renderSelection();
  renderAnims();
  void repack();
}

// ───────── 檔案 ─────────

async function loadFiles(): Promise<void> {
  files = await request<FileInfo[]>('/__atlas/files');
  const sel = $<HTMLSelectElement>('fileSelect');
  sel.textContent = '';
  if (!files.length) sel.append(h('option', '', '（還沒有圖集）'));
  for (const f of files) {
    const o = h('option', '', `${f.name}${f.error ? '（有錯誤）' : ''}`);
    o.value = f.name;
    sel.append(o);
  }
  if (docName) sel.value = docName;
}

async function loadImages(): Promise<void> {
  images = await request<ImageEntry[]>('/__atlas/images');
  const pngs = images.filter((i) => /\.png$/i.test(i.path)).map((i) => i.path);
  try {
    const r = await request<{ usage: Record<string, Usage[]> }>('/__atlas/usage', {
      method: 'POST',
      body: JSON.stringify({ images: pngs }),
    });
    usage = r.usage;
  } catch {
    usage = {};
  }
}

async function openFile(name: string): Promise<void> {
  if (dirty() && !(await showConfirm(`「${docName}」還沒存檔，要放棄修改嗎？`, { danger: true, ok: '放棄修改' }))) {
    $<HTMLSelectElement>('fileSelect').value = docName ?? '';
    return;
  }
  const text = await requestText(`/__atlas/files/${encodeURIComponent(name)}`);
  let file: AtlasFile;
  try {
    file = parseAtlasFile(text);
  } catch (error) {
    // 格式錯誤：照樣打開（JSON 讀得到的部分），錯誤顯示在設定面板
    toast((error as Error).message, true);
    try {
      file = { ...newFile(), ...(JSON.parse(text) as Partial<AtlasFile>) } as AtlasFile;
      if (!Array.isArray(file.images)) file.images = [];
    } catch {
      file = newFile();
    }
  }
  setDoc(name, file);
}

function setDoc(name: string | null, file: AtlasFile): void {
  docName = name;
  doc = file;
  savedText = name ? stringifyAtlasFile(file) : '';
  undoStack.length = 0;
  redoStack.length = 0;
  pageIndex = 0;
  selected = null;
  picked.clear();
  animName = Object.keys(file.animations ?? {})[0] ?? null;
  frameSel = -1;
  if (name) storage.set(`${KEY}/last-file`, name);
  const sel = $<HTMLSelectElement>('fileSelect');
  if (name) sel.value = name;
  refresh();
}

async function save(): Promise<boolean> {
  if (!doc) return false;
  const issues = checkAtlasFile(doc);
  if (issues.length) {
    toast(`還不能存檔：${issues.map((i) => `${i.path}：${i.message}`).join('；')}`, true);
    return false;
  }
  if (!docName) {
    const name = await askName('新圖集的名稱（檔名）', 'ui');
    if (!name) return false;
    docName = name;
  }
  await requestText(`/__atlas/files/${encodeURIComponent(docName)}`, { method: 'PUT', body: stringifyAtlasFile(doc) });
  savedText = stringifyAtlasFile(doc);
  await loadFiles();
  await loadImages();
  toast(`已儲存 public/atlases/${docName}.atlas.json`);
  refresh();
  return true;
}

function askName(message: string, initial: string): Promise<string | null> {
  return showPrompt(message, initial, {
    placeholder: '英數字、-、_',
    validate: (v) =>
      !/^[A-Za-z0-9_-]+$/.test(v) ? '只能用英數字、-、_' : files.some((f) => f.name === v) ? `已經有圖集 ${v}` : null,
  });
}

// ───────── 頁首 ─────────

function renderHeader(): void {
  $('docName').textContent = doc ? `${docName ?? '（新的圖集，還沒存檔）'}${dirty() ? ' ●' : ''}` : '';
  $<HTMLButtonElement>('undoBtn').disabled = !undoStack.length;
  $<HTMLButtonElement>('redoBtn').disabled = !redoStack.length;
  for (const id of ['dupBtn', 'renameBtn', 'deleteBtn', 'buildBtn', 'exportBtn', 'simulateBtn'])
    $<HTMLButtonElement>(id).disabled = !docName;
  document.title = `${docName ?? '圖集'}${dirty() ? ' ●' : ''} — Hero Engine 圖集編輯器`;
}

// ───────── 右：圖集的設定 ─────────

const lines = (text: string) =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

function renderSettings(): void {
  if (!doc) return;
  const active = document.activeElement;
  const setVal = (id: string, v: string) => {
    const el = $<HTMLInputElement>(id);
    if (el !== active) el.value = v;
  };
  setVal('titleInput', doc.name ?? '');
  setVal('imagesInput', doc.images.join('\n'));
  setVal('excludeInput', (doc.exclude ?? []).join('\n'));
  const pack = { ...DEFAULT_ATLAS_PACK, ...doc.pack };
  setVal('maxSize', String(pack.maxSize));
  setVal('padding', String(pack.padding));
  setVal('extrude', String(pack.extrude));
  setVal('scale', String(pack.scale));
  $<HTMLInputElement>('trim').checked = pack.trim;
  $<HTMLInputElement>('pot').checked = pack.powerOfTwo;
  $<HTMLInputElement>('keepOriginals').checked = !!doc.keepOriginals;
  const issues = checkAtlasFile(doc);
  $('fileErrors').textContent = issues.map((i) => `${i.path}：${i.message}`).join('\n');
}

function bindSettings(): void {
  const text = (id: string, apply: (f: AtlasFile, v: string) => void) =>
    $<HTMLInputElement>(id).addEventListener('change', (e) =>
      commit((f) => apply(f, (e.target as HTMLInputElement).value)),
    );
  text('titleInput', (f, v) => {
    if (v.trim()) f.name = v.trim();
    else delete f.name;
  });
  text('imagesInput', (f, v) => (f.images = lines(v)));
  text('excludeInput', (f, v) => {
    const l = lines(v);
    if (l.length) f.exclude = l;
    else delete f.exclude;
  });
  const pack = (key: keyof typeof DEFAULT_ATLAS_PACK, read: (el: HTMLInputElement) => number | boolean) =>
    $<HTMLInputElement>(key === 'powerOfTwo' ? 'pot' : key).addEventListener('change', (e) =>
      commit((f) => {
        const v = read(e.target as HTMLInputElement);
        f.pack = { ...f.pack, [key]: v };
        if (v === DEFAULT_ATLAS_PACK[key]) delete (f.pack as Record<string, unknown>)[key];
        if (!Object.keys(f.pack).length) delete f.pack;
      }),
    );
  const int = (min: number, max: number) => (el: HTMLInputElement) =>
    Math.max(min, Math.min(max, Math.round(Number(el.value) || 0)));
  pack('maxSize', int(64, 8192));
  pack('padding', int(0, 64));
  pack('extrude', int(0, 16));
  pack('scale', (el) => Number(el.value) || 1);
  pack('trim', (el) => el.checked);
  pack('powerOfTwo', (el) => el.checked);
  $<HTMLInputElement>('keepOriginals').addEventListener('change', (e) =>
    commit((f) => {
      if ((e.target as HTMLInputElement).checked) f.keepOriginals = true;
      else delete f.keepOriginals;
    }),
  );
}

// ───────── 左：圖片清單 ─────────

/** 這張圖在目前的圖集裡嗎（展開萬用字元；格子圖也算） */
function inDoc(path: string): boolean {
  if (!doc) return false;
  return atlasImages(doc, [path]).length > 0 || !!doc.sheets?.[path];
}

function renderImages(): void {
  const list = $('imageList');
  const filter = $<HTMLSelectElement>('filterSelect').value;
  const q = $<HTMLInputElement>('searchInput').value.trim().toLowerCase();
  list.textContent = '';
  const shown = images.filter((img) => {
    if (q && !img.path.toLowerCase().includes(q)) return false;
    if (filter === 'here') return inDoc(img.path);
    if (filter === 'free') return !img.atlas && !inDoc(img.path);
    if (filter === 'ui') return (usage[img.path] ?? []).some((u) => u.kind === 'ui');
    if (filter === 'particles') return (usage[img.path] ?? []).some((u) => u.kind === 'particles');
    return true;
  });
  if (!shown.length) list.append(h('div', 'empty', images.length ? '沒有符合的圖片' : 'public 裡沒有圖片'));
  for (const img of shown) {
    const row = h('div', 'img-row');
    row.dataset.path = img.path;
    row.draggable = true;
    row.classList.toggle('selected', picked.has(img.path));
    const here = inDoc(img.path);
    row.classList.toggle('off', !/\.png$/i.test(img.path));
    const thumb = h('img', 'thumb');
    thumb.loading = 'lazy';
    thumb.src = `/${img.path}?v=${img.mtime}`;
    const p = h('div', 'p', img.path.slice(img.path.lastIndexOf('/') + 1));
    p.title = img.path;
    p.append(
      h(
        'small',
        '',
        `${img.width}×${img.height}・${kb(img.size)}・${img.path.slice(0, img.path.lastIndexOf('/') + 1) || '/'}`,
      ),
    );
    const owner = img.atlas && img.atlas !== docName ? img.atlas : null;
    const tag = h(
      'span',
      `tag${here ? ' here' : owner ? ' other' : ''}`,
      here
        ? doc?.sheets?.[img.path]
          ? '格子圖'
          : '在圖集'
        : owner
          ? owner
          : /\.png$/i.test(img.path)
            ? ''
            : img.path.split('.').pop()!.toUpperCase(),
    );
    if (owner) tag.title = `在圖集 ${owner} 裡`;
    row.append(thumb, p, tag);
    row.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey) {
        if (picked.has(img.path)) picked.delete(img.path);
        else picked.add(img.path);
      } else {
        picked.clear();
        picked.add(img.path);
      }
      select(img.path);
      renderImages();
    });
    row.addEventListener('dblclick', () => (inDoc(img.path) ? null : addImages([img.path])));
    row.addEventListener('dragstart', (e) => {
      if (!picked.has(img.path)) {
        picked.clear();
        picked.add(img.path);
      }
      e.dataTransfer?.setData('text/x-hero-images', JSON.stringify([...picked]));
    });
    list.append(row);
  }
  const sel = [...picked];
  $<HTMLButtonElement>('addSelBtn').disabled = !doc || !sel.some((p) => !inDoc(p));
  $<HTMLButtonElement>('removeSelBtn').disabled = !doc || !sel.some((p) => inDoc(p));
}

/** 把圖片加入圖集（寫路徑；已經被萬用字元包含的不重複寫） */
function addImages(paths: string[]): void {
  const add = paths.filter((p) => !inDoc(p));
  if (!add.length || !doc) return;
  const svg = add.filter((p) => !/\.png$/i.test(p));
  commit((f) => {
    f.images = [...f.images, ...add];
  });
  toast(`加入 ${add.length} 張${svg.length ? `（${svg.length} 張不是 PNG，打包時會略過）` : ''}`);
}

/** 從圖集移除：直接寫的路徑拿掉；被萬用字元包含的加到 exclude */
function removeImages(paths: string[]): void {
  const rm = paths.filter((p) => inDoc(p));
  if (!rm.length) return;
  commit((f) => {
    for (const p of rm) {
      if (f.images.includes(p)) f.images = f.images.filter((x) => x !== p);
      if (f.sheets?.[p]) delete f.sheets[p];
      if (atlasImages(f, [p]).length) f.exclude = [...(f.exclude ?? []), p];
    }
    if (f.sheets && !Object.keys(f.sheets).length) delete f.sheets;
  });
}

// ───────── 中：頁面 ─────────

let repackSerial = 0;
async function repack(): Promise<void> {
  const serial = ++repackSerial;
  if (!doc) return;
  const p = await buildPreview(docName ?? '', doc, images);
  if (serial !== repackSerial) return;
  preview = p;
  pageIndex = Math.min(pageIndex, Math.max(0, p.pages.length - 1));
  renderPages();
}

const pageCanvases = new Map<number, HTMLCanvasElement>();
let pageSizes: number[] = [];

async function renderPages(): Promise<void> {
  const p = preview;
  if (!p) return;
  pageCanvases.clear();
  const tabs = $('pageTabs');
  tabs.textContent = '';
  p.pages.forEach((page, i) => {
    const b = h('button', `tab-btn${i === pageIndex ? ' on' : ''}`, `第 ${i + 1} 頁`);
    b.title = `${page.width}×${page.height}`;
    b.addEventListener('click', () => {
      pageIndex = i;
      renderPages();
    });
    tabs.append(b);
  });
  const info = h('span', '', '');
  info.id = 'pageInfo';
  tabs.append(info);
  const empty = $('emptyStage');
  const stage = $('stage');
  if (!p.pages.length) {
    empty.hidden = false;
    stage.hidden = true;
    empty.textContent = doc?.images.length
      ? '沒有可以打包的 PNG（看下面略過的原因）'
      : '把左邊的圖片拖到這裡（或選取後按「加入圖集」），也可以在右邊寫萬用字元，例如 ui/icons/*.png';
    $('stats').textContent = '';
  } else {
    empty.hidden = true;
    stage.hidden = false;
    const page = p.pages[pageIndex];
    const canvas = drawPage(p, page);
    pageCanvases.set(pageIndex, canvas);
    const view = $<HTMLCanvasElement>('pageCanvas');
    view.width = canvas.width;
    view.height = canvas.height;
    view.getContext('2d')!.drawImage(canvas, 0, 0);
    applyZoom();
    const usage = Math.round(atlasPageUsage(page) * 100);
    info.textContent = `${page.width}×${page.height}・${page.rects.length} 塊・使用率 ${usage}%`;
    // 估計大小（所有頁）
    const sizes = await Promise.all(p.pages.map((pg) => estimatePng(drawPage(p, pg))));
    pageSizes = sizes;
    const originals = p.images.filter((x) => /\.png$/i.test(x)).reduce((s, x) => s + (imageOf(x)?.size ?? 0), 0);
    $('stats').textContent =
      `${p.items.size} 張 → ${p.pages.length} 頁・約 ${kb(sizes.reduce((a, b) => a + b, 0))}（原本 ${p.images.filter((x) => /\.png$/i.test(x)).length} 個檔案 ${kb(originals)}）`;
    drawOverlay();
  }
  $('skipped').textContent = p.skipped.length
    ? `略過：${p.skipped.map((s) => `${s.path}（${s.reason}）`).join('、')}`
    : '';
}

let zoom = 1;
function applyZoom(): void {
  const view = $<HTMLCanvasElement>('pageCanvas');
  const z = $<HTMLSelectElement>('zoomSelect').value;
  const wrap = $('stageWrap');
  if (z === 'fit') {
    const fit = Math.min((wrap.clientWidth - 40) / view.width, (wrap.clientHeight - 40) / view.height);
    zoom = Math.max(0.05, Math.min(fit, 8));
  } else zoom = Number(z);
  const w = Math.round(view.width * zoom);
  const hgt = Math.round(view.height * zoom);
  view.style.width = `${w}px`;
  view.style.height = `${hgt}px`;
  const ov = $<HTMLCanvasElement>('overlay');
  const dpr = window.devicePixelRatio || 1;
  ov.width = Math.round(w * dpr);
  ov.height = Math.round(hgt * dpr);
  ov.style.width = `${w}px`;
  ov.style.height = `${hgt}px`;
  $('stage').classList.toggle('pixel', zoom >= 2);
  drawOverlay();
}

let hoverId: string | null = null;
function drawOverlay(): void {
  const p = preview;
  const ov = $<HTMLCanvasElement>('overlay');
  const g = ov.getContext('2d')!;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, ov.width, ov.height);
  if (!p?.pages[pageIndex]) return;
  const k = ov.width / p.pages[pageIndex].width;
  g.setTransform(k, 0, 0, k, 0, 0);
  const outline = $<HTMLInputElement>('outlineBox').checked;
  const trim = $<HTMLInputElement>('trimBox').checked;
  const accent = getComputedStyle(document.body).getPropertyValue('--accent').trim() || '#9acd32';
  for (const r of p.pages[pageIndex].rects) {
    const it = p.items.get(r.id)!;
    const base = parseFrameRef(r.id).image;
    const isSel = selected === base;
    const isHover = hoverId === r.id;
    if (trim && (it.trimX || it.trimY || it.src.w !== it.width || it.src.h !== it.height)) {
      const s = r.w / it.src.w;
      g.setLineDash([3 / k, 3 / k]);
      g.strokeStyle = 'rgba(255,170,0,0.8)';
      g.lineWidth = 1 / k;
      g.strokeRect(
        r.x - it.trimX * s + 0.5 / k,
        r.y - it.trimY * s + 0.5 / k,
        it.width * s - 1 / k,
        it.height * s - 1 / k,
      );
      g.setLineDash([]);
    }
    if (outline || isSel || isHover) {
      g.strokeStyle = isSel ? accent : isHover ? '#fff' : 'rgba(127,127,127,0.55)';
      g.lineWidth = (isSel || isHover ? 2 : 1) / k;
      g.strokeRect(r.x + 0.5 / k, r.y + 0.5 / k, r.w - 1 / k, r.h - 1 / k);
    }
    if (isSel) {
      g.fillStyle = 'rgba(154,205,50,0.12)';
      g.fillRect(r.x, r.y, r.w, r.h);
    }
  }
}

function rectAt(e: MouseEvent): { id: string } | null {
  const p = preview;
  if (!p?.pages[pageIndex]) return null;
  const box = $('pageCanvas').getBoundingClientRect();
  const x = (e.clientX - box.left) / zoom;
  const y = (e.clientY - box.top) / zoom;
  return p.pages[pageIndex].rects.find((r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) ?? null;
}

function bindStage(): void {
  const view = $('stage');
  const tip = $('tip');
  view.addEventListener('mousemove', (e) => {
    const r = rectAt(e);
    const id = r?.id ?? null;
    if (id !== hoverId) {
      hoverId = id;
      drawOverlay();
    }
    if (r && preview) {
      const it = preview.items.get(r.id)!;
      tip.hidden = false;
      tip.textContent = `${r.id}　${it.width}×${it.height}${it.src.w !== it.width || it.src.h !== it.height ? `（去透明邊後 ${it.src.w}×${it.src.h}）` : ''}`;
      tip.style.left = `${e.clientX + 14}px`;
      tip.style.top = `${e.clientY + 14}px`;
    } else tip.hidden = true;
  });
  view.addEventListener('mouseleave', () => {
    hoverId = null;
    tip.hidden = true;
    drawOverlay();
  });
  view.addEventListener('click', (e) => {
    const r = rectAt(e);
    if (!r) return;
    const base = parseFrameRef(r.id).image;
    picked.clear();
    picked.add(base);
    select(base);
    renderImages();
    document.querySelector(`.img-row[data-path="${CSS.escape(base)}"]`)?.scrollIntoView({ block: 'nearest' });
  });
  const wrap = $('stageWrap');
  wrap.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes('text/x-hero-images')) return;
    e.preventDefault();
    wrap.classList.add('drop');
  });
  wrap.addEventListener('dragleave', () => wrap.classList.remove('drop'));
  wrap.addEventListener('drop', (e) => {
    wrap.classList.remove('drop');
    const data = e.dataTransfer?.getData('text/x-hero-images');
    if (!data) return;
    e.preventDefault();
    addImages(JSON.parse(data) as string[]);
  });
  new ResizeObserver(() => applyZoom()).observe(wrap);
}

// ───────── 右：選取的圖 ─────────

function select(path: string | null): void {
  selected = path;
  renderSelection();
  drawOverlay();
  void loadUsage();
}

async function loadUsage(): Promise<void> {
  const path = selected;
  const box = $('usageList');
  if (!path) return;
  box.textContent = '讀取中…';
  let list = usage[path];
  if (!list) {
    try {
      const r = await request<{ usage: Record<string, Usage[]> }>('/__atlas/usage', {
        method: 'POST',
        body: JSON.stringify({ images: [path] }),
      });
      list = r.usage[path] ?? [];
    } catch {
      list = [];
    }
  }
  if (path !== selected) return;
  box.textContent = '';
  if (!list.length) {
    box.append(h('div', 'hint', '找不到用到它的地方（程式組出來的路徑掃描不到；打包時會保留原圖）'));
    return;
  }
  const kinds = { ui: '介面', particles: '特效', code: '程式', other: '其他' } as const;
  for (const u of list) {
    const row = h('div');
    row.append(h('span', `k${u.kind === 'ui' || u.kind === 'particles' ? ' ok' : ''}`, kinds[u.kind]));
    const link = h('a', '', `${u.file}:${u.line}`);
    const ui = /^public\/ui\/(.+\.xml)$/.exec(u.file);
    const fx = /^public\/particles\/(.+)\.particle\.json$/.exec(u.file);
    if (ui) link.href = `/ui-editor.html?file=${encodeURIComponent(ui[1])}`;
    else if (fx) link.href = `/p-editor.html?file=${encodeURIComponent(fx[1])}`;
    if (link.href) link.target = '_blank';
    row.append(link);
    box.append(row);
  }
  const safe = list.every((u) => u.kind === 'ui' || u.kind === 'particles');
  box.append(
    h(
      'div',
      'hint',
      safe
        ? '只有介面檔、特效檔用到：打包後 dist 不放原圖'
        : '程式或其他地方也用到：打包後 dist 保留原圖（那些地方不會查圖集）',
    ),
  );
}

function renderSelection(): void {
  const path = selected;
  $('selEmpty').hidden = !!path;
  $('selBody').hidden = !path;
  if (!path || !doc) return;
  const img = imageOf(path);
  const here = inDoc(path);
  const sprite = doc.sprites?.[path] ?? {};
  const sheet = doc.sheets?.[path];
  const item = preview?.items.get(path) ?? preview?.items.get(`${path}#0`);
  const info = $('selInfo');
  info.textContent = '';
  info.append(h('b', '', path.slice(path.lastIndexOf('/') + 1)), h('br'));
  info.append(`${img ? `${img.width}×${img.height}・${kb(img.size)}` : ''}`, h('br'));
  if (item && !sheet && (item.src.w !== item.width || item.src.h !== item.height))
    info.append(`去透明邊後 ${item.src.w}×${item.src.h}`, h('br'));
  info.append(
    `九宮格：${sprite.slice ? `${sprite.slice}${sprite.sliceWidth ? `（寬 ${sprite.sliceWidth}）` : ''}` : '沒有'}`,
    h('br'),
  );
  info.append(`中心點：${sprite.pivot ? sprite.pivot.join(', ') : '沒有'}`);
  if (!/\.png$/i.test(path)) info.append(h('br'), h('span', 'hint', '不是 PNG：打包時會略過（照樣可以設九宮格）'));
  const toggle = $<HTMLButtonElement>('toggleInBtn');
  toggle.textContent = here ? '從圖集移除' : '加入圖集';
  $<HTMLButtonElement>('pivotClearBtn').disabled = !sprite.pivot;
  $<HTMLInputElement>('sheetBox').checked = !!sheet;
  $('sheetRows').hidden = !sheet;
  if (sheet) {
    const set = (id: string, v: number | undefined) => {
      const el = $<HTMLInputElement>(id);
      if (document.activeElement !== el) el.value = v === undefined ? '' : String(v);
    };
    set('sheetCols', sheet.cols);
    set('sheetRows2', sheet.rows);
    set('sheetCount', sheet.count);
    set('sheetMargin', sheet.margin ?? 0);
    set('sheetSpacing', sheet.spacing ?? 0);
  }
  void drawSelection(path);
}

async function drawSelection(path: string): Promise<void> {
  const canvas = $<HTMLCanvasElement>('selCanvas');
  const g = canvas.getContext('2d')!;
  g.clearRect(0, 0, canvas.width, canvas.height);
  if (!/\.(png|jpe?g|webp|gif|svg)$/i.test(path)) return;
  let img: LoadedImage;
  try {
    img = await loadImage(path, imageOf(path)?.mtime ?? 0);
  } catch {
    return;
  }
  if (selected !== path || !doc) return;
  const s = Math.min(canvas.width / img.width, canvas.height / img.height);
  const w = img.width * s;
  const hh = img.height * s;
  const x = (canvas.width - w) / 2;
  const y = (canvas.height - hh) / 2;
  g.imageSmoothingEnabled = s < 2;
  g.drawImage(img.img, x, y, w, hh);
  const sheet = doc.sheets?.[path];
  if (sheet) {
    g.strokeStyle = 'rgba(255,170,0,0.9)';
    g.fillStyle = '#fff';
    g.font = '600 18px ui-monospace, monospace';
    g.lineWidth = 2;
    sheetFrameRects(sheet, img.width, img.height).forEach((r, i) => {
      g.strokeRect(x + r.x * s, y + r.y * s, r.w * s, r.h * s);
      if (r.w * s > 26) {
        g.strokeStyle = 'rgba(0,0,0,0.7)';
        g.strokeText(String(i), x + r.x * s + 4, y + r.y * s + 18);
        g.fillText(String(i), x + r.x * s + 4, y + r.y * s + 18);
        g.strokeStyle = 'rgba(255,170,0,0.9)';
      }
    });
  }
  const pivot = doc.sprites?.[path]?.pivot;
  if (pivot) {
    const px = x + pivot[0] * w;
    const py = y + pivot[1] * hh;
    g.strokeStyle = '#ff3b6b';
    g.lineWidth = 3;
    g.beginPath();
    g.moveTo(px - 10, py);
    g.lineTo(px + 10, py);
    g.moveTo(px, py - 10);
    g.lineTo(px, py + 10);
    g.stroke();
  }
  canvas.dataset.box = JSON.stringify([x, y, w, hh]);
}

/** 改一張圖的 sprites 設定（空的就刪掉） */
function setSprite(path: string, change: (s: NonNullable<AtlasFile['sprites']>[string]) => void): void {
  commit((f) => {
    const sprites = { ...f.sprites };
    const s = { ...sprites[path] };
    change(s);
    for (const k of Object.keys(s) as (keyof typeof s)[]) if (s[k] === undefined) delete s[k];
    if (Object.keys(s).length) sprites[path] = s;
    else delete sprites[path];
    if (Object.keys(sprites).length) f.sprites = sprites;
    else delete f.sprites;
  });
}

function setSheet(path: string, sheet: AtlasSheet | null): void {
  commit((f) => {
    const sheets = { ...f.sheets };
    if (sheet) sheets[path] = sheet;
    else delete sheets[path];
    if (Object.keys(sheets).length) f.sheets = sheets;
    else delete f.sheets;
  });
}

function bindSelection(): void {
  $('toggleInBtn').addEventListener('click', () => {
    if (!selected) return;
    if (inDoc(selected)) removeImages([selected]);
    else addImages([selected]);
  });
  $('sliceBtn').addEventListener('click', () => {
    const path = selected;
    if (!path || !doc) return;
    const sprite = doc.sprites?.[path];
    openSliceEditor({
      imageUrl: `/${path}`,
      imageName: path,
      slice: sprite?.slice,
      sliceWidth: sprite?.sliceWidth,
      title: '九宮格（圖集設定）',
      applyLabel: '套用到這張圖',
      clearTitle: '移除這張圖的九宮格設定',
      onApply: (slice, width) =>
        setSprite(path, (s) => {
          s.slice = slice ?? undefined;
          s.sliceWidth = width ?? undefined;
        }),
    });
  });
  $('pivotClearBtn').addEventListener('click', () => selected && setSprite(selected, (s) => (s.pivot = undefined)));
  $('selCanvas').addEventListener('click', (e) => {
    const path = selected;
    const canvas = e.currentTarget as HTMLCanvasElement;
    if (!path || !canvas.dataset.box) return;
    const [x, y, w, hh] = JSON.parse(canvas.dataset.box) as number[];
    const r = canvas.getBoundingClientRect();
    const cx = ((e.clientX - r.left) / r.width) * canvas.width;
    const cy = ((e.clientY - r.top) / r.height) * canvas.height;
    const round = (n: number) => Math.round(Math.max(0, Math.min(1, n)) * 100) / 100;
    setSprite(path, (s) => (s.pivot = [round((cx - x) / w), round((cy - y) / hh)]));
  });
  $<HTMLInputElement>('sheetBox').addEventListener('change', async (e) => {
    const path = selected;
    if (!path) return;
    if (!(e.target as HTMLInputElement).checked) return setSheet(path, null);
    try {
      const img = await loadImage(path, imageOf(path)?.mtime ?? 0);
      const g = detectGrid(img.rgba);
      setSheet(path, { cols: g.cols, rows: g.rows, ...(g.count < g.cols * g.rows ? { count: g.count } : {}) });
      toast(`偵測到 ${g.cols} × ${g.rows}（${g.count} 格）；不對的話改欄、列數`);
    } catch (error) {
      toast((error as Error).message, true);
    }
  });
  const sheetField = (id: string, key: keyof AtlasSheet) =>
    $<HTMLInputElement>(id).addEventListener('change', (e) => {
      const path = selected;
      const sheet = path ? doc?.sheets?.[path] : undefined;
      if (!path || !sheet) return;
      const raw = (e.target as HTMLInputElement).value;
      const v = Math.max(key === 'margin' || key === 'spacing' ? 0 : 1, Math.round(Number(raw) || 0));
      const next = { ...sheet, [key]: v } as AtlasSheet;
      if (key === 'count' && (!raw || v >= next.cols * next.rows)) delete next.count;
      if ((key === 'margin' || key === 'spacing') && !v) delete next[key];
      if (next.count && next.count > next.cols * next.rows) delete next.count;
      setSheet(path, next);
    });
  sheetField('sheetCols', 'cols');
  sheetField('sheetRows2', 'rows');
  sheetField('sheetCount', 'count');
  sheetField('sheetMargin', 'margin');
  sheetField('sheetSpacing', 'spacing');
  $('detectBtn').addEventListener('click', async () => {
    const path = selected;
    if (!path) return;
    const img = await loadImage(path, imageOf(path)?.mtime ?? 0);
    const g = detectGrid(img.rgba);
    setSheet(path, { cols: g.cols, rows: g.rows, ...(g.count < g.cols * g.rows ? { count: g.count } : {}) });
    toast(`偵測到 ${g.cols} × ${g.rows}（${g.count} 格）`);
  });
  $('sheetAnimBtn').addEventListener('click', async () => {
    const path = selected;
    if (!path || !doc?.sheets?.[path]) return;
    const base = path.slice(path.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '');
    const name = await askAnimName(base);
    if (!name) return;
    commit((f) => {
      f.animations = { ...f.animations, [name]: { frames: [path], fps: 24, loop: false } };
    });
    selectAnim(name);
  });
}

// ───────── 下：動畫 ─────────

function askAnimName(initial: string): Promise<string | null> {
  return showPrompt('動畫名稱（UI 寫 anim="名稱"）', initial.replace(/[^A-Za-z0-9_.-]/g, '-'), {
    placeholder: '英數字、-、_、.',
    validate: (v) =>
      !ATLAS_ANIMATION_NAME.test(v) ? '只能用英數字、-、_、.' : doc?.animations?.[v] ? `已經有動畫 ${v}` : null,
  });
}

/** 所有圖集的格子圖（動畫的影格可以用別的圖集的格子圖） */
function allSheets(): Record<string, AtlasSheet> {
  return { ...doc?.sheets };
}

function resolvedAnim(name: string) {
  const def = doc?.animations?.[name];
  if (!def) return null;
  return resolveAtlasAnimation(
    def,
    images.map((i) => i.path),
    allSheets(),
  );
}

function selectAnim(name: string | null): void {
  animName = name;
  frameSel = -1;
  playTime = 0;
  renderAnims();
}

function renderAnims(): void {
  const items = $('animItems');
  items.textContent = '';
  const anims = doc?.animations ?? {};
  const names = Object.keys(anims).sort();
  if (animName && !anims[animName]) animName = names[0] ?? null;
  for (const n of names) {
    const r = resolvedAnim(n);
    const row = h('div', `anim-item${n === animName ? ' selected' : ''}`);
    row.append(h('span', '', n), h('small', '', `${r?.frames.length ?? 0} 格`));
    row.addEventListener('click', () => selectAnim(n));
    items.append(row);
  }
  if (!names.length) items.append(h('div', 'empty', '還沒有動畫'));
  $<HTMLButtonElement>('animRenameBtn').disabled = !animName;
  $<HTMLButtonElement>('animDeleteBtn').disabled = !animName;
  const def = animName ? anims[animName] : null;
  $('animEmpty').hidden = !!def;
  $('animBody').hidden = !def;
  if (!def || !animName) return;
  const fps = $<HTMLInputElement>('animFps');
  if (document.activeElement !== fps) fps.value = String(def.fps ?? 12);
  $<HTMLInputElement>('animLoop').checked = def.loop ?? true;
  $<HTMLSelectElement>('animMode').value = def.mode ?? 'forward';
  const resolved = resolvedAnim(animName)!;
  $('animCount').textContent =
    `共 ${resolved.frames.length} 格・${Math.round(resolved.durations.reduce((a, b) => a + b, 0) * 100) / 100} 秒`;
  $<HTMLButtonElement>('frameDurBtn').disabled = frameSel < 0;
  $<HTMLButtonElement>('frameDelBtn').disabled = frameSel < 0;
  // 影格條：設定裡的每一項（一項可能展開成很多格：萬用字元、格子圖）
  const strip = $('frameStrip');
  strip.textContent = '';
  let dragFrom = -1;
  def.frames.forEach((f, i) => {
    const image = typeof f === 'string' ? f : f.image;
    const expanded = resolveAtlasAnimation(
      { frames: [f], fps: def.fps },
      images.map((x) => x.path),
      allSheets(),
    );
    const chip = h('div', `chip${i === frameSel ? ' selected' : ''}`);
    chip.draggable = true;
    const c = h('canvas');
    c.width = 128;
    c.height = 128;
    void drawFrame(c, expanded.frames[0], false);
    const name = image.slice(image.lastIndexOf('/') + 1);
    chip.append(c, h('div', 'cn', name));
    chip.title = image;
    const extra = expanded.frames.length > 1 ? `${expanded.frames.length} 格` : '';
    const dur = typeof f !== 'string' && f.duration ? `${f.duration} 秒` : '';
    chip.append(h('div', 'cd', [extra, dur].filter(Boolean).join('・') || ' '));
    chip.addEventListener('click', () => {
      frameSel = i;
      renderAnims();
    });
    chip.addEventListener('dragstart', () => (dragFrom = i));
    chip.addEventListener('dragover', (e) => {
      if (dragFrom < 0) return;
      e.preventDefault();
      chip.classList.add('drag-over');
    });
    chip.addEventListener('dragleave', () => chip.classList.remove('drag-over'));
    chip.addEventListener('drop', (e) => {
      e.preventDefault();
      const from = dragFrom;
      dragFrom = -1;
      if (from < 0 || from === i) return;
      commit((file) => {
        const frames = [...file.animations![animName!].frames];
        const [moved] = frames.splice(from, 1);
        frames.splice(from < i ? i - 1 : i, 0, moved);
        file.animations![animName!] = { ...file.animations![animName!], frames };
      });
      frameSel = from < i ? i - 1 : i;
    });
    strip.append(chip);
  });
  // 從左邊拖圖片進來
  strip.ondragover = (e) => {
    if (e.dataTransfer?.types.includes('text/x-hero-images')) e.preventDefault();
  };
  strip.ondrop = (e) => {
    const data = e.dataTransfer?.getData('text/x-hero-images');
    if (!data) return;
    e.preventDefault();
    addFrames(JSON.parse(data) as string[]);
  };
}

/** 畫一格（格子圖的影格從那張圖切） */
async function drawFrame(
  canvas: HTMLCanvasElement,
  frame: string | undefined,
  onion: boolean,
  alpha = 1,
): Promise<void> {
  const g = canvas.getContext('2d')!;
  if (!onion) g.clearRect(0, 0, canvas.width, canvas.height);
  if (!frame) return;
  const ref = parseFrameRef(frame);
  let img: LoadedImage;
  try {
    img = await loadImage(ref.image, imageOf(ref.image)?.mtime ?? 0);
  } catch {
    return;
  }
  let sx = 0;
  let sy = 0;
  let sw = img.width;
  let sh = img.height;
  if (ref.index !== null) {
    const sheet = allSheets()[ref.image];
    const rect = sheet ? sheetFrameRects(sheet, img.width, img.height)[ref.index] : null;
    if (!rect) return;
    ({ x: sx, y: sy, w: sw, h: sh } = rect);
  }
  const s = Math.min(canvas.width / sw, canvas.height / sh);
  g.save();
  g.globalAlpha = alpha;
  g.imageSmoothingEnabled = s < 2;
  g.drawImage(img.img, sx, sy, sw, sh, (canvas.width - sw * s) / 2, (canvas.height - sh * s) / 2, sw * s, sh * s);
  g.restore();
}

function addFrames(paths: string[]): void {
  if (!animName || !paths.length) return;
  commit((f) => {
    const a = f.animations![animName!];
    f.animations![animName!] = { ...a, frames: [...a.frames, ...paths] };
  });
}

function setAnim(change: (a: AtlasAnimationDef) => void): void {
  if (!animName) return;
  commit((f) => {
    const a = { ...f.animations![animName!] };
    change(a);
    f.animations = { ...f.animations, [animName!]: a };
  });
}

function bindAnims(): void {
  $('animNewBtn').addEventListener('click', async () => {
    const name = await askAnimName('anim');
    if (!name) return;
    commit((f) => {
      f.animations = {
        ...f.animations,
        [name]: { frames: [...picked].filter((p) => /\.(png|jpe?g|webp)$/i.test(p)), fps: 12 },
      };
    });
    selectAnim(name);
  });
  $('animFolderBtn').addEventListener('click', async () => {
    const dir = selected ? selected.slice(0, selected.lastIndexOf('/') + 1) : '';
    const glob = await showPrompt('用哪些圖片（萬用字元，依檔名的數字排序）', `${dir}*.png`, {
      validate: (v) => (v.trim() ? null : '寫一個路徑，例如 ui/coin/*.png'),
    });
    if (!glob) return;
    const r = resolveAtlasAnimation(
      { frames: [glob.trim()] },
      images.map((i) => i.path),
    );
    if (!r.frames.length) return void toast(`找不到符合 ${glob} 的圖片`, true);
    const folder = glob.replace(/\/[^/]*$/, '');
    const name = await askAnimName(folder.slice(folder.lastIndexOf('/') + 1) || 'anim');
    if (!name) return;
    commit((f) => {
      f.animations = { ...f.animations, [name]: { frames: [glob.trim()], fps: 12 } };
      // 影格順便加入圖集
      const add = r.frames.filter((p) => !atlasImages(f, [p]).length);
      if (add.length && !atlasImages(f, r.frames).length) f.images = [...f.images, glob.trim()];
    });
    selectAnim(name);
    toast(`動畫 ${name}：${r.frames.length} 格`);
  });
  $('animRenameBtn').addEventListener('click', async () => {
    if (!animName) return;
    const old = animName;
    const name = await askAnimName(old);
    if (!name || name === old) return;
    commit((f) => {
      const entries = Object.entries(f.animations ?? {}).map(([k, v]) => [k === old ? name : k, v] as const);
      f.animations = Object.fromEntries(entries);
    });
    selectAnim(name);
    toast('改名了：UI 的 anim、特效檔的 frames.anim 要自己改');
  });
  $('animDeleteBtn').addEventListener('click', async () => {
    if (!animName) return;
    if (!(await showConfirm(`刪除動畫 ${animName}？`, { danger: true, ok: '刪除' }))) return;
    const n = animName;
    commit((f) => {
      const a = { ...f.animations };
      delete a[n];
      if (Object.keys(a).length) f.animations = a;
      else delete f.animations;
    });
    selectAnim(null);
  });
  $<HTMLInputElement>('animFps').addEventListener('change', (e) =>
    setAnim((a) => {
      const v = Math.max(1, Math.min(240, Number((e.target as HTMLInputElement).value) || 12));
      if (v === 12) delete a.fps;
      else a.fps = v;
    }),
  );
  $<HTMLInputElement>('animLoop').addEventListener('change', (e) =>
    setAnim((a) => {
      if ((e.target as HTMLInputElement).checked) delete a.loop;
      else a.loop = false;
    }),
  );
  $<HTMLSelectElement>('animMode').addEventListener('change', (e) =>
    setAnim((a) => {
      const v = (e.target as HTMLSelectElement).value as AtlasAnimationDef['mode'];
      if (v === 'forward') delete a.mode;
      else a.mode = v;
    }),
  );
  $('addFramesBtn').addEventListener('click', () => {
    const list = [...picked];
    if (!list.length) return void toast('先在左邊選圖片（⌘／Ctrl＋點一下可以多選）', true);
    addFrames(list);
  });
  $('frameDelBtn').addEventListener('click', deleteFrame);
  $('frameDurBtn').addEventListener('click', async () => {
    if (!animName || frameSel < 0) return;
    const def = doc!.animations![animName];
    const f = def.frames[frameSel];
    const cur = typeof f === 'string' ? '' : String(f.duration ?? '');
    const v = await showPrompt('這一格停幾秒（空白是 1 ÷ fps）', cur, {
      validate: (x) => (!x.trim() || Number(x) > 0 ? null : '要是大於 0 的秒數'),
    });
    if (v === null) return;
    const i = frameSel;
    setAnim((a) => {
      const frames = [...a.frames];
      const image = typeof frames[i] === 'string' ? (frames[i] as string) : (frames[i] as { image: string }).image;
      frames[i] = v.trim() ? { image, duration: Number(v) } : image;
      a.frames = frames;
    });
  });
  // 預覽
  $('playBtn').addEventListener('click', () => {
    playing = !playing;
    $('playBtn').textContent = playing ? '⏸' : '▶︎';
  });
  $('prevBtn').addEventListener('click', () => step(-1));
  $('nextBtn').addEventListener('click', () => step(1));
}

function deleteFrame(): void {
  if (!animName || frameSel < 0) return;
  const i = frameSel;
  setAnim((a) => {
    a.frames = a.frames.filter((_, k) => k !== i);
  });
  frameSel = Math.min(i, (doc!.animations![animName].frames.length || 1) - 1);
  renderAnims();
}

let playing = true;
let playTime = 0;
let lastShown = '';
function step(dir: number): void {
  if (!animName) return;
  const r = resolvedAnim(animName);
  if (!r?.frames.length) return;
  playing = false;
  $('playBtn').textContent = '▶︎';
  const cur = atlasAnimationFrameAt(r, playTime).index;
  const next = (cur + dir + r.frames.length) % r.frames.length;
  playTime = r.durations.slice(0, next).reduce((a, b) => a + b, 0) + 1e-4;
}

function tickPreview(dt: number): void {
  const canvas = $<HTMLCanvasElement>('animCanvas');
  const r = animName ? resolvedAnim(animName) : null;
  if (!r?.frames.length) {
    if (lastShown) canvas.getContext('2d')!.clearRect(0, 0, canvas.width, canvas.height);
    lastShown = '';
    $('animInfo').textContent = '';
    return;
  }
  if (playing) playTime += dt;
  const { index, done } = atlasAnimationFrameAt(r, playTime);
  if (done && playing) {
    // 不重複的動畫：播完停一下再從頭
    if (playTime > r.durations.reduce((a, b) => a + b, 0) + 0.8) playTime = 0;
  }
  const onion = $<HTMLInputElement>('onionBox').checked;
  const key = `${animName}|${index}|${onion}|${r.frames[index]}`;
  if (key !== lastShown) {
    lastShown = key;
    const g = canvas.getContext('2d')!;
    g.clearRect(0, 0, canvas.width, canvas.height);
    const draw = async () => {
      if (onion) {
        const n = r.frames.length;
        await drawFrame(canvas, r.frames[(index - 1 + n) % n], true, 0.25);
        await drawFrame(canvas, r.frames[(index + 1) % n], true, 0.25);
      }
      await drawFrame(canvas, r.frames[index], onion);
    };
    void draw();
    $('animInfo').textContent =
      `第 ${index + 1}／${r.frames.length} 格・${r.frames[index].slice(r.frames[index].lastIndexOf('/') + 1)}`;
  }
}

// ───────── 試打包、匯出、模擬 ─────────

interface BuildResponse {
  reports: {
    name: string;
    images: number;
    pages: { fileName: string; width: number; height: number; usage: number; bytes: number }[];
    originalFiles: number;
    originalBytes: number;
    skipped: { path: string; reason: string }[];
    error?: string;
  }[];
  pages: { url: string; width: number; height: number }[];
  data: { images: Record<string, number[]> };
}

async function tryBuild(): Promise<BuildResponse | null> {
  if (!docName) return null;
  if (dirty() && !(await save())) return null;
  toast('打包中…');
  try {
    return await request<BuildResponse>('/__atlas/build', {
      method: 'POST',
      body: JSON.stringify({ only: [docName] }),
    });
  } catch (error) {
    toast((error as Error).message, true);
    return null;
  }
}

function showModal(title: string, body: HTMLElement): void {
  const scrim = h('div');
  Object.assign(scrim.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '150',
    display: 'grid',
    placeItems: 'center',
    background: 'var(--scrim)',
    backdropFilter: 'blur(3px)',
  });
  const win = h('div');
  Object.assign(win.style, {
    width: 'min(760px, calc(100vw - 32px))',
    maxHeight: 'calc(100vh - 32px)',
    overflow: 'auto',
    background: 'var(--panel)',
    border: '1px solid var(--glass-border)',
    borderRadius: 'var(--radius-lg)',
    boxShadow: 'var(--shadow-lg)',
    padding: '14px 18px',
  });
  const head = h('div');
  Object.assign(head.style, { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' });
  const close = h('button', '', '關閉');
  head.append(h('b', '', title), h('span', 'spacer'), close);
  win.append(head, body);
  scrim.append(win);
  const done = () => {
    scrim.remove();
    removeEventListener('keydown', esc, true);
  };
  const esc = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      done();
    }
  };
  addEventListener('keydown', esc, true);
  close.addEventListener('click', done);
  scrim.addEventListener('pointerdown', (e) => e.target === scrim && done());
  document.body.append(scrim);
}

async function showBuild(): Promise<void> {
  const r = await tryBuild();
  if (!r) return;
  const rep = r.reports.find((x) => x.name === docName);
  const body = h('div');
  if (!rep) return void toast('沒有打包結果', true);
  const total = rep.pages.reduce((s, p) => s + p.bytes, 0);
  const text = rep.error
    ? `設定檔有錯誤：${rep.error}`
    : [
        `${rep.images} 張 → ${rep.pages.length} 頁，共 ${kb(total)}（原本 ${rep.originalFiles} 個檔案 ${kb(rep.originalBytes)}）`,
        ...rep.pages.map(
          (p, i) => `第 ${i + 1} 頁 ${p.width}×${p.height}・使用率 ${Math.round(p.usage * 100)}%・${kb(p.bytes)}`,
        ),
        ...(rep.skipped.length ? ['', '略過：', ...rep.skipped.map((s) => `  ${s.path}（${s.reason}）`)] : []),
        '',
        '這是 node hero build 會產生的頁面（快取在 node_modules/.cache/hero-atlas）；原圖要不要從 dist 刪掉看「用在哪裡」。',
      ].join('\n');
  body.append(h('div', 'report', text));
  const pages = h('div', 'build-pages');
  r.pages
    .filter((p) => p.url.includes(`atlas-${docName}-`))
    .forEach((p) => {
      const fig = h('figure');
      const img = h('img');
      img.src = p.url;
      const a = h('a', '', `${p.url.slice(p.url.lastIndexOf('/') + 1)}（${p.width}×${p.height}）`);
      a.href = p.url;
      a.target = '_blank';
      fig.append(img, a);
      pages.append(fig);
    });
  body.append(pages);
  showModal(`試打包：${docName}`, body);
}

/** TexturePacker 的 JSON（hash 格式；Phaser、PixiJS 都讀得懂）＋頁面的 PNG */
async function exportTexturePacker(): Promise<void> {
  const r = await tryBuild();
  if (!r || !docName) return;
  const pages = r.pages.map((p, i) => ({ ...p, index: i })).filter((p) => p.url.includes(`atlas-${docName}-`));
  for (const [n, page] of pages.entries()) {
    const fileName = `${docName}${pages.length > 1 ? `-${n}` : ''}`;
    const frames: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(r.data.images)) {
      if (v[0] !== page.index) continue;
      const [, x, y, w, hh, width, height, trimX, trimY] = v;
      frames[key] = {
        frame: { x, y, w, h: hh },
        rotated: false,
        trimmed: w !== width || hh !== height,
        spriteSourceSize: { x: trimX, y: trimY, w, h: hh },
        sourceSize: { w: width, h: height },
        ...(doc?.sprites?.[key]?.pivot
          ? { pivot: { x: doc.sprites[key].pivot![0], y: doc.sprites[key].pivot![1] } }
          : {}),
      };
    }
    const json = {
      frames,
      ...(n === 0 && doc?.animations
        ? {
            animations: Object.fromEntries(Object.keys(doc.animations).map((a) => [a, resolvedAnim(a)?.frames ?? []])),
          }
        : {}),
      meta: {
        app: 'Hero Engine 圖集編輯器',
        version: '1.0',
        image: `${fileName}.png`,
        format: 'RGBA8888',
        size: { w: page.width, h: page.height },
        scale: '1',
      },
    };
    download(`${fileName}.json`, `${JSON.stringify(json, null, 2)}\n`, 'application/json');
    download(`${fileName}.png`, await (await fetch(page.url)).blob());
  }
  toast(`已下載 ${pages.length} 組 JSON＋PNG（TexturePacker 的 hash 格式）`);
}

async function simulate(): Promise<void> {
  if (dirty() && !(await save())) return;
  window.open('/?atlas=1', 'hero-atlas-simulate');
  toast('遊戲加上 ?atlas=1：開發伺服器先打包，圖片從圖集的頁面切（和打包後一樣）');
}

// ───────── 綁定 ─────────

function bindToolbar(): void {
  $<HTMLSelectElement>('fileSelect').addEventListener(
    'change',
    (e) => void openFile((e.target as HTMLSelectElement).value),
  );
  $('newBtn').addEventListener('click', async () => {
    const name = await askName('新圖集的名稱（檔名）', files.length ? '' : 'ui');
    if (!name) return;
    if (dirty() && !(await showConfirm(`「${docName}」還沒存檔，要放棄修改嗎？`, { danger: true, ok: '放棄修改' })))
      return;
    const file = newFile();
    file.images = [...picked].filter((p) => !imageOf(p)?.atlas);
    setDoc(null, file);
    docName = name;
    await save();
  });
  $('dupBtn').addEventListener('click', async () => {
    if (!doc) return;
    const name = await askName('複製成新的圖集', `${docName}-copy`);
    if (!name) return;
    // 同一張圖只能在一個圖集：複製的圖片清單是空的（設定、動畫留著）
    const copy = parseAtlasFile(stringifyAtlasFile(doc));
    copy.images = [];
    delete copy.sheets;
    setDoc(null, copy);
    docName = name;
    await save();
    toast('複製了設定與動畫；同一張圖只能在一個圖集，圖片清單是空的');
  });
  $('renameBtn').addEventListener('click', async () => {
    if (!docName) return;
    const name = await askName('新的名稱', docName);
    if (!name) return;
    if (dirty()) await save();
    await request('/__atlas/rename', { method: 'POST', body: JSON.stringify({ from: docName, to: name }) });
    docName = name;
    await loadFiles();
    await loadImages();
    refresh();
    toast(`改名為 ${name}`);
  });
  $('deleteBtn').addEventListener('click', async () => {
    if (!docName) return;
    if (
      !(await showConfirm(`刪除圖集設定 ${docName}.atlas.json？（圖片不會刪；打包時這些圖不再打包）`, {
        danger: true,
        ok: '刪除',
      }))
    )
      return;
    await request(`/__atlas/files/${encodeURIComponent(docName)}`, { method: 'DELETE' });
    savedText = '';
    doc = null;
    docName = null;
    await loadFiles();
    await loadImages();
    if (files.length) await openFile(files[0].name);
    else setDoc(null, newFile());
  });
  $('saveBtn').addEventListener('click', () => void save());
  $('undoBtn').addEventListener('click', undo);
  $('redoBtn').addEventListener('click', redo);
  $('buildBtn').addEventListener('click', () => void showBuild());
  $('exportBtn').addEventListener('click', () => void exportTexturePacker());
  $('simulateBtn').addEventListener('click', () => void simulate());
  $('zoomSelect').addEventListener('change', applyZoom);
  $('checkerBox').addEventListener('change', (e) =>
    $('stage').classList.toggle('checker', (e.target as HTMLInputElement).checked),
  );
  $('trimBox').addEventListener('change', drawOverlay);
  $('outlineBox').addEventListener('change', drawOverlay);
  $('refreshBtn').addEventListener('click', async () => {
    await loadImages();
    refresh();
  });
  $('filterSelect').addEventListener('change', renderImages);
  $('searchInput').addEventListener('input', renderImages);
  $('addSelBtn').addEventListener('click', () => addImages([...picked]));
  $('removeSelBtn').addEventListener('click', () => removeImages([...picked]));
  $('addUiBtn').addEventListener('click', () => {
    const list = images
      .filter((i) => /\.png$/i.test(i.path) && !i.atlas && !inDoc(i.path))
      .filter((i) => (usage[i.path] ?? []).some((u) => u.kind === 'ui'))
      .map((i) => i.path);
    if (!list.length) return void toast('沒有還沒加入圖集、介面檔用到的 PNG');
    addImages(list);
  });
  addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName);
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void save();
    } else if (mod && e.key.toLowerCase() === 'z' && !typing) {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    } else if (!typing && e.key === ' ') {
      e.preventDefault();
      $('playBtn').click();
    } else if (!typing && e.key === ',') step(-1);
    else if (!typing && e.key === '.') step(1);
    else if (!typing && (e.key === 'Delete' || e.key === 'Backspace') && frameSel >= 0) {
      e.preventDefault();
      deleteFrame();
    }
  });
  addEventListener('beforeunload', (e) => {
    if (dirty()) e.preventDefault();
  });
}

// ───────── 啟動 ─────────

bindToolbar();
bindSettings();
bindStage();
bindSelection();
bindAnims();

let last = performance.now();
const loop = (now: number) => {
  tickPreview(Math.min(0.1, (now - last) / 1000));
  last = now;
  requestAnimationFrame(loop);
};
requestAnimationFrame(loop);

// 存檔或手動改了圖集設定：沒有修改時重新讀
if (import.meta.hot)
  import.meta.hot.on('hero:file-changed', async (data: { path: string }) => {
    if (!data.path.endsWith('.atlas.json')) return;
    await loadFiles();
    const name = data.path.replace(/^atlases\//, '').replace(/\.atlas\.json$/, '');
    if (name === docName && !dirty()) {
      const text = await requestText(`/__atlas/files/${encodeURIComponent(name)}`).catch(() => '');
      if (text && text !== savedText) {
        doc = parseAtlasFile(text);
        savedText = stringifyAtlasFile(doc);
        refresh();
      }
    }
  });

try {
  await Promise.all([loadFiles(), loadImages()]);
} catch (error) {
  await showAlert(`讀不到圖集與圖片：${(error as Error).message}`);
}
const want = new URLSearchParams(location.search).get('file') ?? storage.get(`${KEY}/last-file`);
const first = files.find((f) => f.name === want) ?? files[0];
if (first) await openFile(first.name);
else setDoc(null, newFile());

// 自動測試、除錯用
(window as unknown as { atlasEditor: unknown }).atlasEditor = {
  get doc() {
    return doc;
  },
  get name() {
    return docName;
  },
  get preview() {
    return preview;
  },
  get pageSizes() {
    return pageSizes;
  },
  select,
  selectAnim,
};
