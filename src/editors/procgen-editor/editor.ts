/**
 * 程序生成工具：編輯 public/procgen/*.procgen.json（生成器、種子、參數、外觀、固定的東西、輸出位置），
 * 2D／3D 預覽，挑一個喜歡的種子，烘焙成預製物件＋網格檔（寫進 public）。
 *
 * 生成與建造都在瀏覽器裡做（src/procgen，和遊戲執行時一樣）；讀寫檔案透過開發伺服器的 /__procgen
 * （tools/procgen-files-plugin.ts）。
 *
 * 地形：生成器有 terrain 參數（賽道）時，載入那個地形給生成器地面的高度（ground.ts），2D 預覽畫在底下；
 * 烘焙時另外寫一份讓路後的地形（整平、清掉路上的植被），原本的地形檔案不改。
 */
import {
  type BakedFile,
  type GeneratedLayout,
  type GeneratorDef,
  type ParamSpec,
  type ParamValues,
  type ProcgenBakeResult,
  type ProcgenFile,
  type ProcgenIssue,
  type ProcgenReport,
  bakeProcgen,
  changedParams,
  checkProcgenFile,
  generateLayout,
  generatorOf,
  generators,
  paramVisible,
  parseProcgenFile,
  procgenOutput,
  procgenStarterScene,
  resolveParams,
  stringifyProcgenFile,
  terrainParam,
} from '../../procgen';
import { parseSceneFile, stringifySceneFile, stringifySceneXml } from '../../scene';
import { looksLikeXml, sceneXmlToData } from '../../scene/SceneXml';
import { dialogOpen, showAlert, showConfirm, showPrompt } from '../shared/dialog';
import { h } from '../shared/dom';
import { request, requestText } from '../shared/http';
import { storage } from '../shared/storage';
import type { LoadedGround } from './ground';
import type { Preview3D } from './preview3d';

const KEY = 'hero-procgen-editor';
const VALID_NAME = /^[A-Za-z0-9_-]+$/;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ───────── 狀態 ─────────

interface FileInfo {
  name: string;
  title: string;
  generator: string;
  error?: string;
}

let files: FileInfo[] = [];
let prefabs: string[] = [];
/** 專案的材質檔（materials/x.material.json） */
let materials: string[] = [];
/** public 裡的地形檔案（terrain 參數的選單） */
let terrains: string[] = [];
/** 載入好的地形（目前的生成設定用的） */
let loadedGround: LoadedGround | null = null;
/** 正在載入的地形 */
let groundLoading: string | null = null;
/** 載入失敗的地形（換了檔案才再試） */
let groundFailed: string | null = null;
/** 2D 預覽底下的地形圖（載入的地形換了才重畫） */
let groundImage: { src: string; canvas: HTMLCanvasElement } | null = null;
let docName: string | null = null;
let doc: ProcgenFile | null = null;
let savedText = '';
const undoStack: string[] = [];
const redoStack: string[] = [];
/** 拖曳滑桿、拖曳控制點時：開始前的內容（放開時才記錄一次復原） */
let dragSnapshot: string | null = null;
let generated: GeneratedLayout | null = null;
let genError: string | null = null;
let view: '2d' | '3d' = (storage.get(`${KEY}/view`) as '2d' | '3d') ?? '2d';
let preview3d: Preview3D | null = null;
/** 上次烘焙的報告（比較用） */
let lastBake: ProcgenBakeResult | null = null;

const gen = (): GeneratorDef<unknown> | undefined => (doc ? generatorOf(doc.generator) : undefined);
const text = () => (doc ? stringifyProcgenFile(doc) : '');
const dirty = () => !!doc && text() !== savedText;
const locks = (): Set<string> => new Set(storage.getJson<string[]>(`${KEY}/locks/${doc?.generator}`, []));

// ───────── 小工具 ─────────

let toastTimer = 0;
function toast(message: string, error = false): void {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', error);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), error ? 6000 : 2400);
}
const kb = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`;

/** 修改（記錄復原） */
function commit(change: (f: ProcgenFile) => void, opts: { panels?: boolean } = {}): void {
  if (!doc) return;
  undoStack.push(dragSnapshot ?? text());
  dragSnapshot = null;
  if (undoStack.length > 300) undoStack.shift();
  redoStack.length = 0;
  change(doc);
  tidy(doc);
  update(opts.panels ?? true);
}

/** 拖曳中的修改（不記錄復原；放開時呼叫 commit） */
function live(change: (f: ProcgenFile) => void): void {
  if (!doc) return;
  dragSnapshot ??= text();
  change(doc);
  tidy(doc);
  update(false);
}

/** 拖曳結束：記錄一次復原 */
function endLive(): void {
  if (!doc || dragSnapshot === null) return;
  if (dragSnapshot !== text()) {
    undoStack.push(dragSnapshot);
    redoStack.length = 0;
  }
  dragSnapshot = null;
  update(true);
}

/** 只留下和預設值不同的參數；空的欄位刪掉 */
function tidy(f: ProcgenFile): void {
  const g = generatorOf(f.generator);
  if (g) {
    f.params = changedParams(g.params, f.params ?? {});
    f.style = changedParams(g.style, f.style ?? {});
  }
  for (const key of ['params', 'style', 'pins', 'output', 'editor'] as const) {
    const v = f[key] as Record<string, unknown> | undefined;
    if (v && !Object.keys(v).length) delete f[key];
  }
}

function undo(): void {
  if (!doc || !undoStack.length) return;
  redoStack.push(text());
  doc = parseProcgenFile(undoStack.pop()!);
  update(true);
}
function redo(): void {
  if (!doc || !redoStack.length) return;
  undoStack.push(text());
  doc = parseProcgenFile(redoStack.pop()!);
  update(true);
}

/** 內容改了：重新生成、更新畫面（panels：參數面板也重畫；拖曳滑桿時不重畫，不然拖不動） */
function update(panels: boolean): void {
  regenerate();
  renderHeader();
  if (panels) {
    renderParams();
    renderStyle();
    renderOutput();
  }
  renderSide();
  draw2d();
  schedule3d();
  scheduleVariants();
}

function regenerate(): void {
  generated = null;
  genError = null;
  if (!doc) return;
  if (!gen()) {
    genError = `沒有生成器「${doc.generator}」`;
    return;
  }
  try {
    generated = generateLayout({
      generator: doc.generator,
      seed: doc.seed,
      params: doc.params,
      pins: doc.pins,
      ground: currentGround(),
    });
  } catch (error) {
    genError = (error as Error).message;
    console.error(error);
  }
}

// ───────── 地形 ─────────

/** 去掉開頭的 ./ 和 / */
const cleanPath = (p: string) => p.replace(/^\.?\/+/, '');

/** 目前的生成設定用的地形檔案（沒有時 null） */
function terrainSrc(): string | null {
  const g = gen();
  if (!doc || !g) return null;
  const src = terrainParam(g.params, resolveParams(g.params, doc.params));
  return src ? cleanPath(src) : null;
}

/** 目前的生成設定用的地形高度：還沒載入時開始載入（載入好了重新生成），先當成平地 */
function currentGround(): LoadedGround['ground'] | undefined {
  const src = terrainSrc();
  if (!src) return undefined;
  if (loadedGround?.src === src) return loadedGround.ground;
  if (groundLoading !== src && groundFailed !== src) void ensureGround(src).catch(() => {});
  return undefined;
}

/**
 * 載入地形（載入好了重新生成、更新畫面）
 * @param src 地形檔案
 */
async function ensureGround(src: string): Promise<LoadedGround> {
  if (loadedGround?.src === src) return loadedGround;
  groundLoading = src;
  $('busy').textContent = `載入地形 ${src}…`;
  try {
    const { loadGround } = await import('./ground');
    const loaded = await loadGround(src);
    if (groundLoading === src) groundLoading = null;
    groundFailed = null;
    loadedGround = loaded;
    $('busy').textContent = '';
    if (terrainSrc() === src) update(false);
    return loaded;
  } catch (error) {
    if (groundLoading === src) groundLoading = null;
    groundFailed = src;
    $('busy').textContent = '';
    toast(`載入地形 ${src} 失敗：${(error as Error).message}`, true);
    throw error;
  }
}

async function loadTerrains(): Promise<void> {
  terrains = await request<string[]>('/__procgen/terrains').catch(() => []);
}

/** 2D 預覽底下的地形圖：高度上色＋光影（從左上方照過來） */
function terrainCanvas(loaded: LoadedGround): HTMLCanvasElement {
  if (groundImage?.src === loaded.src) return groundImage.canvas;
  const hm = loaded.data.heights;
  const canvas = h('canvas');
  canvas.width = hm.cols;
  canvas.height = hm.rows;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(hm.cols, hm.rows);
  const [lo, hi] = hm.range();
  const span = Math.max(1e-6, hi - lo);
  for (let r = 0; r < hm.rows; r++)
    for (let c = 0; c < hm.cols; c++) {
      const v = (hm.at(c, r) - lo) / span;
      const shade = Math.max(-1, Math.min(1, ((hm.at(c - 1, r - 1) - hm.at(c + 1, r + 1)) / (hm.cellX * 2)) * 2));
      const k = (r * hm.cols + c) * 4;
      const base = 60 + v * 120 + shade * 40;
      img.data[k] = base * 0.85;
      img.data[k + 1] = base;
      img.data[k + 2] = base * 0.75;
      img.data[k + 3] = 255;
    }
  ctx.putImageData(img, 0, 0);
  groundImage = { src: loaded.src, canvas };
  return canvas;
}

// ───────── 檔案 ─────────

async function loadFiles(): Promise<void> {
  files = await request<FileInfo[]>('/__procgen/files');
  const sel = $<HTMLSelectElement>('fileSelect');
  sel.textContent = '';
  if (!files.length) sel.append(h('option', '', '（還沒有生成設定）'));
  for (const f of files) {
    const label = generatorOf(f.generator)?.label ?? f.generator;
    const o = h('option', '', `${f.name}（${label}）${f.error ? '（有錯誤）' : ''}`);
    o.value = f.name;
    sel.append(o);
  }
  if (docName) sel.value = docName;
}

async function loadPrefabs(): Promise<void> {
  prefabs = await request<string[]>('/__procgen/prefabs').catch(() => []);
  materials = (await request<{ name: string }[]>('/__material/files').catch(() => [])).map(
    (f) => `materials/${f.name}`,
  );
}

function setDoc(name: string | null, file: ProcgenFile, saved = true): void {
  docName = name;
  doc = file;
  tidy(doc);
  savedText = saved ? text() : '';
  undoStack.length = 0;
  redoStack.length = 0;
  lastBake = null;
  // 檔案選單跟著換（用網址 ?file= 或程式打開時，選單原本還停在別的檔案）
  $<HTMLSelectElement>('fileSelect').value = name ?? '';
  if (name) {
    storage.set(`${KEY}/last-file`, name);
    const url = new URL(location.href);
    url.searchParams.set('file', name);
    history.replaceState(null, '', url);
  }
  const g = gen();
  if (g && file.generatorVersion !== undefined && file.generatorVersion !== g.version)
    toast(
      `這個設定檔是用生成器版本 ${file.generatorVersion} 存的，現在是 ${g.version}：同一個種子的結果可能不一樣`,
      true,
    );
  update(true);
  fit();
}

/**
 * 打開生成設定檔
 * @param name 檔名（不含 .procgen.json）
 * @param options discard：有沒存的修改時直接丟掉，不詢問（UI 檢查用）
 */
async function openFile(name: string, options: { discard?: boolean } = {}): Promise<void> {
  if (
    dirty() &&
    !options.discard &&
    !(await showConfirm(`「${docName}」還沒存檔，要放棄修改嗎？`, { danger: true, ok: '放棄修改' }))
  ) {
    $<HTMLSelectElement>('fileSelect').value = docName ?? '';
    return;
  }
  try {
    const raw = await requestText(`/__procgen/files/${encodeURIComponent(name)}`);
    const issues = checkProcgenFile(raw);
    if (issues.some((i) => i.path !== 'params' && i.path !== 'style'))
      throw new Error(issues.map((i) => `${i.path}：${i.message}`).join('\n'));
    if (issues.length) toast(issues.map((i) => i.message).join('\n'), true);
    setDoc(name, parseProcgenFile(raw));
  } catch (error) {
    await showAlert(`讀不到 ${name}.procgen.json：\n${(error as Error).message}`);
  }
}

async function save(): Promise<boolean> {
  if (!doc) return false;
  let name = docName;
  if (!name) {
    name = await askName('存成新的生成設定，名稱（英數字、-、_）：', 'level');
    if (!name) return false;
  }
  try {
    const body = text();
    await request(`/__procgen/files/${encodeURIComponent(name)}`, { method: 'PUT', body });
    docName = name;
    savedText = body;
    await loadFiles();
    renderHeader();
    toast(`已儲存 procgen/${name}.procgen.json`);
    return true;
  } catch (error) {
    toast(`儲存失敗：${(error as Error).message}`, true);
    return false;
  }
}

async function askName(message: string, initial: string): Promise<string | null> {
  return showPrompt(message, initial, {
    validate: (v) =>
      !VALID_NAME.test(v) ? '只能用英數字、-、_' : files.some((f) => f.name === v) ? `已經有 ${v}` : null,
  });
}

async function createFile(generator: string): Promise<void> {
  const g = generatorOf(generator);
  if (!g) return;
  if (dirty() && !(await showConfirm(`「${docName}」還沒存檔，要放棄修改嗎？`, { danger: true, ok: '放棄修改' })))
    return;
  const name = await askName(
    `新的${g.label}，名稱（英數字、-、_；也是預製物件的檔名）：`,
    generator === 'track' ? 'circuit' : generator === 'dungeon' ? 'crypt' : 'downtown',
  );
  if (!name) return;
  const file: ProcgenFile = {
    format: 'hero-procgen',
    version: 1,
    name,
    generator,
    generatorVersion: g.version,
    seed: Math.floor(Math.random() * 100000),
    output: { scene: `scenes/${name}.xml` },
  };
  setDoc(name, file, false);
  await save();
}

async function duplicate(): Promise<void> {
  if (!doc) return;
  const name = await askName('複製成新的生成設定，名稱：', `${docName ?? 'level'}-copy`);
  if (!name) return;
  const copy = parseProcgenFile(text());
  delete copy.output;
  copy.name = name;
  setDoc(name, copy, false);
  await save();
}

async function rename(): Promise<void> {
  if (!doc || !docName) return;
  if (dirty() && !(await save())) return;
  const to = await askName('新的名稱（用預設輸出位置的：烘焙的檔案與引用跟著改名）：', docName);
  if (!to || to === docName) return;
  try {
    const r = await request<{ changed: string[] }>('/__procgen/rename', {
      method: 'POST',
      body: JSON.stringify({ from: docName, to }),
    });
    await loadFiles();
    docName = null;
    savedText = '';
    doc = null;
    await openFile(to);
    toast(r.changed.length ? `已改名；更新了 ${r.changed.length} 個檔案的引用：${r.changed.join('、')}` : '已改名');
  } catch (error) {
    toast(`改名失敗：${(error as Error).message}`, true);
  }
}

async function remove(): Promise<void> {
  if (!docName) return;
  if (!(await showConfirm(`刪除 procgen/${docName}.procgen.json？`, { danger: true, ok: '刪除' }))) return;
  const outputs = await showConfirm('烘焙出來的預製物件與網格檔也一起刪除嗎？（場景檔不會刪）', {
    ok: '一起刪除',
    cancel: '保留',
    danger: true,
  });
  try {
    await request(`/__procgen/files/${encodeURIComponent(docName)}${outputs ? '?outputs=1' : ''}`, {
      method: 'DELETE',
    });
    savedText = text();
    docName = null;
    await loadFiles();
    if (files[0]) await openFile(files[0].name);
    else {
      doc = null;
      update(true);
    }
  } catch (error) {
    toast(`刪除失敗：${(error as Error).message}`, true);
  }
}

// ───────── 種子 ─────────

function nextSeed(seed: number | string, step: number): number | string {
  if (typeof seed === 'number') return seed + step;
  const m = /^(.*?)-(\d+)$/.exec(seed);
  if (m) return `${m[1]}-${Math.max(0, Number(m[2]) + step)}`;
  return step > 0 ? `${seed}-${step}` : seed;
}

function setSeed(seed: number | string): void {
  commit(
    (f) => {
      f.seed = seed;
    },
    { panels: false },
  );
  $<HTMLInputElement>('seedInput').value = String(seed);
}

function parseSeed(v: string): number | string {
  const t = v.trim();
  return /^-?\d{1,15}$/.test(t) ? Number(t) : t;
}

// ───────── 參數面板 ─────────

function control(
  spec: ParamSpec,
  value: unknown,
  onLive: (v: unknown) => void,
  onCommit: (v: unknown) => void,
): HTMLElement {
  const box = h('div', 'ctl');
  switch (spec.kind) {
    case 'number':
    case 'int': {
      const range = h('input');
      range.type = 'range';
      range.min = String(spec.min ?? 0);
      range.max = String(spec.max ?? 100);
      range.step = String(spec.kind === 'int' ? 1 : (spec.step ?? 0.01));
      range.value = String(value);
      const num = h('input');
      num.type = 'number';
      num.min = range.min;
      num.max = range.max;
      num.step = range.step;
      num.value = String(value);
      range.addEventListener('input', () => {
        num.value = range.value;
        onLive(Number(range.value));
      });
      range.addEventListener('change', () => onCommit(Number(range.value)));
      num.addEventListener('change', () => {
        if (num.value !== '' && Number.isFinite(Number(num.value))) onCommit(Number(num.value));
      });
      box.append(range, num);
      break;
    }
    case 'range': {
      const [a, b] = value as [number, number];
      const n1 = h('input');
      const n2 = h('input');
      for (const [n, v] of [
        [n1, a],
        [n2, b],
      ] as const) {
        n.type = 'number';
        n.step = String(spec.step ?? 1);
        n.value = String(v);
        n.addEventListener('change', () => onCommit([Number(n1.value), Number(n2.value)]));
      }
      box.append(n1, h('span', 'hint', '～'), n2);
      break;
    }
    case 'bool': {
      const c = h('input');
      c.type = 'checkbox';
      c.checked = value === true;
      c.addEventListener('change', () => onCommit(c.checked));
      box.append(c);
      break;
    }
    case 'choice': {
      const s = h('select');
      for (const [v, label] of spec.options ?? []) {
        const o = h('option', '', label);
        o.value = v;
        s.append(o);
      }
      s.value = String(value);
      s.addEventListener('change', () => onCommit(s.value));
      box.append(s);
      break;
    }
    case 'color': {
      const c = h('input');
      c.type = 'color';
      c.value = String(value);
      const t = h('span', 'hint', String(value));
      c.addEventListener('input', () => {
        t.textContent = c.value;
        onLive(c.value);
      });
      c.addEventListener('change', () => onCommit(c.value));
      box.append(c, t);
      break;
    }
    case 'text': {
      const t = h('input');
      t.type = 'text';
      t.value = String(value ?? '');
      t.spellcheck = false;
      t.placeholder = '（不用）';
      t.addEventListener('change', () => onCommit(t.value.trim()));
      box.append(t);
      break;
    }
    case 'terrain': {
      const s = h('select');
      const none = h('option', '', '（不用：平地）');
      none.value = '';
      s.append(none);
      const list = [...terrains];
      if (value && !list.includes(String(value))) list.unshift(String(value));
      for (const p of list) {
        const o = h('option', '', p);
        o.value = p;
        s.append(o);
      }
      s.value = String(value ?? '');
      s.title = terrains.length ? '' : '專案裡還沒有地形：先用地形編輯器做一個';
      s.addEventListener('change', () => onCommit(s.value));
      box.append(s);
      break;
    }
    case 'material': {
      const s = h('select');
      const none = h('option', '', '（用上面的顏色）');
      none.value = '';
      s.append(none);
      const list = [...materials];
      if (value && !list.includes(String(value))) list.unshift(String(value));
      const short = (p: string) => p.replace(/^materials\//, '').replace(/\.material\.json$/, '');
      for (const p of list) {
        const o = h('option', '', short(p));
        o.value = p;
        s.append(o);
      }
      s.value = String(value ?? '');
      s.title = materials.length ? '' : '專案裡還沒有材質檔：先用材質編輯器做一個';
      s.style.minWidth = '0';
      s.addEventListener('change', () => onCommit(s.value));
      const edit = h('button', '', '↗');
      edit.title = '在材質編輯器打開；存檔後預覽與烘焙好的場景都跟著變，不用重新烘焙';
      edit.addEventListener('click', () => {
        const file = s.value ? `?file=${encodeURIComponent(short(s.value))}` : '';
        window.open(`/material-editor.html${file}`, 'hero-material-editor');
      });
      box.append(s, edit);
      break;
    }
    case 'prefab': {
      const s = h('select');
      const none = h('option', '', '（內建）');
      none.value = '';
      s.append(none);
      const list = [...prefabs];
      if (value && !list.includes(String(value))) list.unshift(String(value));
      for (const p of list) {
        const o = h('option', '', p);
        o.value = p;
        s.append(o);
      }
      s.value = String(value ?? '');
      s.addEventListener('change', () => onCommit(s.value));
      box.append(s);
      break;
    }
    case 'points': {
      const pts = (value as [number, number][]) ?? [];
      box.append(
        h(
          'span',
          'hint',
          pts.length ? `${pts.length} 個（在 2D 預覽上拖曳、雙擊加點、Delete 刪除）` : '（在 2D 預覽上拖曳控制點）',
        ),
      );
      break;
    }
  }
  return box;
}

function renderPanel(
  container: HTMLElement,
  specs: readonly ParamSpec[],
  key: 'params' | 'style',
  withLocks: boolean,
): void {
  container.textContent = '';
  if (!doc) return;
  const values = resolveParams(specs, doc[key]);
  const raw = doc[key] ?? {};
  const locked = locks();
  const groups = new Map<string, ParamSpec[]>();
  for (const s of specs) {
    if (!paramVisible(s, key === 'params' ? values : resolveParams(gen()!.params, doc.params))) continue;
    const g = s.group ?? '';
    groups.set(g, [...(groups.get(g) ?? []), s]);
  }
  for (const [title, list] of groups) {
    const group = h('div', 'pg-group');
    if (title) group.append(h('div', 'pg-title', title));
    for (const spec of list) {
      const row = h('div', `prow${withLocks ? '' : ' no-lock'}${spec.key in raw ? ' changed' : ''}`);
      row.dataset.key = spec.key;
      const lock = h(
        'span',
        `lock${locked.has(spec.key) ? ' on' : ''}`,
        withLocks ? (locked.has(spec.key) ? '🔒' : '🔓') : '',
      );
      if (withLocks) {
        lock.title = '鎖住：「隨機參數」時不改';
        lock.addEventListener('click', () => {
          const set = locks();
          if (set.has(spec.key)) set.delete(spec.key);
          else set.add(spec.key);
          storage.setJson(`${KEY}/locks/${doc!.generator}`, [...set]);
          renderParams();
        });
      }
      const label = h('label', '', spec.label);
      label.title = `${spec.key}${spec.hint ? `：${spec.hint}` : ''}${spec.key in raw ? '（和預設值不同；雙擊回到預設值）' : ''}`;
      label.addEventListener('dblclick', () =>
        commit((f) => {
          delete f[key]?.[spec.key];
        }),
      );
      const set = (f: ProcgenFile, v: unknown) => {
        f[key] = { ...(f[key] ?? {}), [spec.key]: v };
      };
      row.append(
        lock,
        label,
        control(
          spec,
          values[spec.key],
          (v) => live((f) => set(f, v)),
          (v) => {
            if (dragSnapshot !== null) {
              live((f) => set(f, v));
              endLive();
            } else commit((f) => set(f, v));
          },
        ),
      );
      group.append(row);
    }
    container.append(group);
  }
}

function renderParams(): void {
  const g = gen();
  $('genLabel').textContent = g ? `${g.label}（版本 ${g.version}）` : '';
  if (!g) {
    $('params').textContent = '';
    return;
  }
  renderPanel($('params'), g.params, 'params', true);
  // 賽道：亂數產生的形狀改成手動（保留形狀，之後可以拖曳）
  if (g.id === 'track' && generated && resolveParams(g.params, doc?.params).mode === 'random') {
    const b = h('button', '', '改成手動控制點（保留這個形狀）');
    b.style.margin = '6px 0';
    b.addEventListener('click', () => toManual());
    $('params').append(b);
  }
}

function renderStyle(): void {
  const g = gen();
  const box = $('style');
  if (!g) {
    box.textContent = '';
    return;
  }
  renderPanel(box, g.style, 'style', false);
}

function renderOutput(): void {
  if (!doc) return;
  const def = procgenOutput({ ...doc, output: {} }, docName ?? 'level');
  const fields: [string, 'prefab' | 'meshes' | 'scene', string][] = [
    ['outPrefab', 'prefab', def.prefab],
    ['outMeshes', 'meshes', def.meshes],
    ['outScene', 'scene', ''],
  ];
  for (const [id, key, placeholder] of fields) {
    const input = $<HTMLInputElement>(id);
    input.value = doc.output?.[key] ?? '';
    if (placeholder) input.placeholder = placeholder;
  }
  $<HTMLInputElement>('outLayer').value = doc.layer ?? '';
}

/** 隨機改沒有上鎖的參數（形狀的參數；不改寬度之類的「規格」） */
function randomParams(): void {
  const g = gen();
  if (!g || !doc) return;
  const locked = locks();
  const values = resolveParams(g.params, doc.params);
  commit((f) => {
    const next: ParamValues = { ...values };
    for (const s of g.params) {
      if (locked.has(s.key) || s.noRandom || !paramVisible(s, values)) continue;
      const lo = s.min ?? 0;
      const hi = s.max ?? 1;
      // 不要跑到極端：取中間 60% 的範圍
      const pick = () => lo + (hi - lo) * (0.2 + Math.random() * 0.6);
      if (s.kind === 'number') next[s.key] = Math.round(pick() / (s.step ?? 0.01)) * (s.step ?? 0.01);
      else if (s.kind === 'int') next[s.key] = Math.round(pick());
      else if (s.kind === 'bool') next[s.key] = Math.random() < 0.5;
    }
    f.params = next;
  });
}

// ───────── 右邊：檢查、統計、固定、報告 ─────────

function renderSide(): void {
  const issues = $('issues');
  issues.textContent = '';
  if (genError) issues.append(h('div', 'issue error', `生成失敗：${genError}`));
  else if (generated) {
    if (!generated.issues.length) issues.append(h('div', 'issue ok', '✓ 沒有問題'));
    for (const i of generated.issues) {
      const el = h('div', `issue ${i.level}`, `${i.level === 'error' ? '✕' : '⚠'} ${i.message}`);
      if (i.at) {
        el.title = '點一下在預覽上標出位置';
        el.addEventListener('click', () => focusIssue(i));
      }
      issues.append(el);
    }
  }
  const table = $('statsTable');
  table.textContent = '';
  const add = (k: string, v: string | number) => {
    const tr = h('tr');
    tr.append(h('td', '', k), h('td', '', v));
    table.append(tr);
  };
  if (generated) {
    for (const [k, v] of Object.entries(generated.generator.stats?.(generated.layout) ?? {})) add(k, v);
    add('生成時間', `${generated.ms.toFixed(1)} 毫秒`);
  }
  const pins = $('pins');
  pins.textContent = '';
  const entries = Object.entries(doc?.pins ?? {});
  if (!entries.length) pins.append(h('span', 'hint', '（沒有）'));
  for (const [k, v] of entries) {
    const row = h('div');
    const x = h('button', 'ghost', '✕');
    x.title = '取消固定';
    x.style.padding = '0 6px';
    x.addEventListener('click', () =>
      commit((f) => {
        delete f.pins?.[k];
      }),
    );
    row.append(h('span', '', `${k} → ${v}`), x);
    pins.append(row);
  }
  $('pinsGroup').hidden = !gen()?.pick || doc?.generator === 'track';
}

function renderHeader(): void {
  $('docName').textContent = docName ? `${docName}${dirty() ? ' ●' : ''}` : doc ? '（未存檔）' : '';
  $<HTMLButtonElement>('undoBtn').disabled = !undoStack.length;
  $<HTMLButtonElement>('redoBtn').disabled = !redoStack.length;
  const seed = $<HTMLInputElement>('seedInput');
  if (document.activeElement !== seed) seed.value = doc ? String(doc.seed) : '';
  const favs = doc?.editor?.favorites ?? [];
  const isFav = !!doc && favs.some((s) => String(s) === String(doc!.seed));
  $('favBtn').textContent = isFav ? '★' : '☆';
  $('favBtn').title = isFav ? '取消收藏這個種子' : '收藏這個種子';
  const sel = $<HTMLSelectElement>('favSelect');
  sel.textContent = '';
  const head = h('option', '', favs.length ? `收藏（${favs.length}）` : '（沒有收藏）');
  head.value = '';
  sel.append(head);
  for (const s of favs) {
    const o = h('option', '', String(s));
    o.value = JSON.stringify(s);
    sel.append(o);
  }
  const g = generated;
  $('stats').textContent = g
    ? `${g.generator.label}・${g.ms.toFixed(1)} 毫秒${g.issues.some((i) => i.level === 'error') ? '・有錯誤' : ''}`
    : (genError ?? '');
  for (const id of ['dupBtn', 'renameBtn', 'deleteBtn', 'bakeBtn', 'playBtn', 'saveBtn'])
    $<HTMLButtonElement>(id).disabled = !doc;
  $('viewHint').textContent =
    view === '3d'
      ? '拖曳旋轉、右鍵平移、滾輪縮放'
      : doc?.generator === 'track'
        ? '拖曳平移、滾輪縮放；拖曳控制點改形狀（自動改成手動）、雙擊賽道加點、Delete 刪除選取的點'
        : '拖曳平移、滾輪縮放；右鍵點房間或地塊可以固定它的用途';
}

// ───────── 2D 預覽 ─────────

const cam = { x: 0, z: 0, scale: 1 };
let hover: { id: string; text: string; pins?: readonly string[] } | null = null;
let selectedPoint: number | null = null;
let flash: { at: [number, number]; until: number } | null = null;

function canvasSize(): { w: number; h: number; dpr: number } {
  const c = $<HTMLCanvasElement>('view2d');
  const dpr = window.devicePixelRatio || 1;
  const w = c.clientWidth;
  const hh = c.clientHeight;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(hh * dpr)) {
    c.width = Math.round(w * dpr);
    c.height = Math.round(hh * dpr);
  }
  return { w, h: hh, dpr };
}

/** 2D 預覽藏起來時（3D 模式）要求的「全部」：切回 2D 時再算 */
let fitPending = false;
function fit(): void {
  if (!generated) return;
  const [x0, z0, x1, z1] = generated.generator.bounds(generated.layout);
  const { w, h: hh } = canvasSize();
  cam.x = (x0 + x1) / 2;
  cam.z = (z0 + z1) / 2;
  fitPending = w <= 40 || hh <= 40;
  if (!fitPending) cam.scale = Math.min((w - 40) / Math.max(1, x1 - x0), (hh - 40) / Math.max(1, z1 - z0));
  draw2d();
  if (view === '3d' && preview3d) preview3d.fit([x0, z0, x1, z1]);
}

const toWorld = (sx: number, sy: number): [number, number] => {
  const { w, h: hh } = canvasSize();
  return [(sx - w / 2) / cam.scale + cam.x, (sy - hh / 2) / cam.scale + cam.z];
};

function draw2d(): void {
  if (view !== '2d') return;
  const canvas = $<HTMLCanvasElement>('view2d');
  const { w, h: hh, dpr } = canvasSize();
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#1b1e24';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (!generated) {
    ctx.fillStyle = '#c66';
    ctx.font = `${13 * dpr}px sans-serif`;
    ctx.fillText(genError ?? (doc ? '' : '新增或開啟一份生成設定'), 20 * dpr, 30 * dpr);
    return;
  }
  const s = cam.scale * dpr;
  ctx.setTransform(s, 0, 0, s, dpr * (w / 2 - cam.x * cam.scale), dpr * (hh / 2 - cam.z * cam.scale));
  const pixel = 1 / cam.scale;
  // 地形（有 terrain 參數、載入好了）：畫在最底下
  const t = (generated.layout as { terrain?: { offset: [number, number, number]; size: [number, number] } | null })
    .terrain;
  if (t && loadedGround?.src === terrainSrc()) {
    const [sx, sz] = t.size;
    ctx.globalAlpha = 0.85;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(terrainCanvas(loadedGround), t.offset[0] - sx / 2, t.offset[2] - sz / 2, sx, sz);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.lineWidth = pixel;
    ctx.strokeRect(t.offset[0] - sx / 2, t.offset[2] - sz / 2, sx, sz);
  }
  try {
    generated.generator.draw2d?.(ctx, generated.layout, {
      pixel,
      hover: hover?.id ?? null,
      selected: selectedPoint !== null ? `point:${selectedPoint}` : null,
      issues: generated.issues,
    });
  } catch (error) {
    console.error(error);
  }
  // 問題的位置
  for (const i of generated.issues) {
    if (!i.at) continue;
    ctx.strokeStyle = i.level === 'error' ? '#ff5a4a' : '#ffb84a';
    ctx.lineWidth = pixel * 2;
    ctx.beginPath();
    ctx.arc(i.at[0], i.at[1], pixel * 14, 0, Math.PI * 2);
    ctx.stroke();
  }
  if (flash && performance.now() < flash.until) {
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = pixel * 3;
    ctx.beginPath();
    ctx.arc(flash.at[0], flash.at[1], pixel * (24 + ((flash.until - performance.now()) / 1200) * 30), 0, Math.PI * 2);
    ctx.stroke();
    requestAnimationFrame(draw2d);
  }
  // 比例尺
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const meters = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].find((m) => m * cam.scale > 60) ?? 1000;
  ctx.fillStyle = 'rgba(255,255,255,0.75)';
  ctx.fillRect(14, hh - 18, meters * cam.scale, 3);
  ctx.font = '11px sans-serif';
  ctx.fillText(`${meters} 公尺`, 14, hh - 24);
}

function focusIssue(i: ProcgenIssue): void {
  if (!i.at) return;
  if (view !== '2d') setView('2d');
  cam.x = i.at[0];
  cam.z = i.at[1];
  flash = { at: i.at, until: performance.now() + 1200 };
  draw2d();
}

/** 賽道：目前的控制點（亂數產生的也可以） */
function controlPoints(): [number, number][] {
  const l = generated?.layout as { control?: [number, number][] } | undefined;
  return l?.control?.map(([x, z]) => [x, z]) ?? [];
}

/** 亂數的賽道改成手動控制點（形狀不變：起跑線從第一個控制點開始，所以位置可能稍微不同） */
function toManual(): void {
  const pts = controlPoints();
  if (pts.length < 3) return;
  commit((f) => {
    f.params = { ...(f.params ?? {}), mode: 'manual', points: pts };
  });
  toast('已改成手動控制點：拖曳控制點改形狀');
}

function bindView2d(): void {
  const canvas = $<HTMLCanvasElement>('view2d');
  const tip = $('tip');
  let drag: { kind: 'pan' | 'point'; sx: number; sy: number; cx: number; cz: number; index?: number } | null = null;
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    $('pinMenu').hidden = true;
    canvas.setPointerCapture(e.pointerId);
    const m = hover && /^point:(\d+)$/.exec(hover.id);
    if (m && doc?.generator === 'track') {
      const index = Number(m[1]);
      selectedPoint = index;
      if (resolveParams(gen()!.params, doc.params).mode !== 'manual') toManual();
      drag = { kind: 'point', sx: e.offsetX, sy: e.offsetY, cx: cam.x, cz: cam.z, index };
    } else {
      selectedPoint = null;
      drag = { kind: 'pan', sx: e.offsetX, sy: e.offsetY, cx: cam.x, cz: cam.z };
      canvas.classList.add('dragging');
    }
    draw2d();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (drag?.kind === 'pan') {
      cam.x = drag.cx - (e.offsetX - drag.sx) / cam.scale;
      cam.z = drag.cz - (e.offsetY - drag.sy) / cam.scale;
      draw2d();
      return;
    }
    const [x, z] = toWorld(e.offsetX, e.offsetY);
    if (drag?.kind === 'point' && drag.index !== undefined) {
      const index = drag.index;
      live((f) => {
        const pts = [...((f.params?.points as [number, number][]) ?? controlPoints())];
        pts[index] = [Math.round(x * 10) / 10, Math.round(z * 10) / 10];
        f.params = { ...(f.params ?? {}), mode: 'manual', points: pts };
      });
      return;
    }
    const picked = generated?.generator.pick?.(generated.layout, x, z) ?? null;
    if (picked?.id !== hover?.id) {
      hover = picked;
      draw2d();
    }
    tip.hidden = !picked;
    if (picked) {
      tip.textContent = picked.text;
      tip.style.left = `${e.clientX + 14}px`;
      tip.style.top = `${e.clientY + 14}px`;
    }
  });
  const end = () => {
    if (drag?.kind === 'point') endLive();
    drag = null;
    canvas.classList.remove('dragging');
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('pointerleave', () => {
    tip.hidden = true;
  });
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const [wx, wz] = toWorld(e.offsetX, e.offsetY);
      const k = Math.exp(-e.deltaY * 0.0015);
      cam.scale = Math.min(200, Math.max(0.02, cam.scale * k));
      const [nx, nz] = toWorld(e.offsetX, e.offsetY);
      cam.x += wx - nx;
      cam.z += wz - nz;
      draw2d();
    },
    { passive: false },
  );
  // 賽道：雙擊加一個控制點（插在最近的兩點之間）
  canvas.addEventListener('dblclick', (e) => {
    if (doc?.generator !== 'track') return;
    const [x, z] = toWorld(e.offsetX, e.offsetY);
    const pts = controlPoints();
    if (pts.length < 3) return;
    let best = 0;
    let bestD = Infinity;
    // 單程的賽道：最後一點和第一點之間沒有路，不插在那裡
    const open = doc.params?.closed === false;
    for (let i = 0; i < pts.length - (open ? 1 : 0); i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const d = Math.hypot(a[0] - x, a[1] - z) + Math.hypot(b[0] - x, b[1] - z) - Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    pts.splice(best + 1, 0, [Math.round(x * 10) / 10, Math.round(z * 10) / 10]);
    commit((f) => {
      f.params = { ...(f.params ?? {}), mode: 'manual', points: pts };
    });
    selectedPoint = best + 1;
  });
  // 右鍵：固定房間、地塊的用途
  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const menu = $('pinMenu');
    if (!hover?.pins?.length || !doc) {
      menu.hidden = true;
      return;
    }
    const id = hover.id;
    menu.textContent = '';
    menu.append(h('div', 't', `${id} 固定成：`));
    const names: Record<string, string> = {
      normal: '一般房',
      treasure: '寶物房',
      shop: '商店',
      building: '建築',
      park: '公園',
      plaza: '廣場',
    };
    for (const v of hover.pins) {
      const b = h('button', 'ghost', `${doc.pins?.[id] === v ? '✓ ' : ''}${names[v] ?? v}`);
      b.addEventListener('click', () => {
        menu.hidden = true;
        commit((f) => {
          f.pins = { ...(f.pins ?? {}), [id]: v };
        });
      });
      menu.append(b);
    }
    if (doc.pins?.[id]) {
      const b = h('button', 'ghost', '取消固定');
      b.addEventListener('click', () => {
        menu.hidden = true;
        commit((f) => {
          delete f.pins?.[id];
        });
      });
      menu.append(b);
    }
    menu.style.left = `${e.clientX}px`;
    menu.style.top = `${e.clientY}px`;
    menu.hidden = false;
  });
  new ResizeObserver(() => draw2d()).observe(canvas);
}

function deleteSelectedPoint(): void {
  if (selectedPoint === null || doc?.generator !== 'track') return;
  const pts = controlPoints();
  if (pts.length <= 3) {
    toast('賽道至少要 3 個控制點', true);
    return;
  }
  const index = selectedPoint;
  pts.splice(index, 1);
  selectedPoint = null;
  commit((f) => {
    f.params = { ...(f.params ?? {}), mode: 'manual', points: pts };
  });
}

// ───────── 3D 預覽 ─────────

let timer3d = 0;
let build3dToken = 0;
function schedule3d(): void {
  if (view !== '3d' || !doc || !generated) return;
  clearTimeout(timer3d);
  // 拖曳中延遲久一點（建造比配置慢）
  timer3d = window.setTimeout(() => void build3d(), dragSnapshot !== null ? 260 : 60);
}

async function build3d(): Promise<void> {
  if (!doc || !generated) return;
  const token = ++build3dToken;
  $('busy').textContent = '建造中…';
  try {
    if (!preview3d) {
      const { Preview3D } = await import('./preview3d');
      preview3d = new Preview3D($('view3d'));
    }
    if (token !== build3dToken) return;
    const bounds = generated.generator.bounds(generated.layout);
    const src = terrainSrc();
    const r = await preview3d.show(doc, bounds, src && loadedGround?.src === src ? loadedGround : null);
    if (token !== build3dToken) return;
    $('busy').textContent = `建造 ${r.ms.toFixed(0)} 毫秒`;
    if (r.warnings.length) toast(r.warnings.slice(0, 4).join('\n'), true);
  } catch (error) {
    $('busy').textContent = '';
    toast(`3D 預覽失敗：${(error as Error).message}`, true);
    console.error(error);
  }
}

function setView(v: '2d' | '3d'): void {
  view = v;
  storage.set(`${KEY}/view`, v);
  $('v2dBtn').classList.toggle('on', v === '2d');
  $('v3dBtn').classList.toggle('on', v === '3d');
  $('view2d').hidden = v !== '2d';
  $('view3d').hidden = v !== '3d';
  $('tip').hidden = true;
  preview3d?.setRunning(v === '3d');
  $('busy').textContent = '';
  renderHeader();
  if (v === '2d') {
    if (fitPending) fit();
    else draw2d();
  } else void build3d();
}

// ───────── 變化（不同種子的縮圖） ─────────

let variantPage = 0;
let variantTimer = 0;
let variantToken = 0;
function scheduleVariants(): void {
  clearTimeout(variantTimer);
  if (!$<HTMLInputElement>('variantsBox').checked) return;
  variantTimer = window.setTimeout(() => void renderVariants(), dragSnapshot !== null ? 500 : 200);
}

async function renderVariants(): Promise<void> {
  const strip = $('variantStrip');
  if (!doc || !gen()) {
    strip.textContent = '';
    return;
  }
  const token = ++variantToken;
  const base = doc.seed;
  const seeds: (number | string)[] = [];
  for (let k = 1; k <= 9; k++) seeds.push(nextSeed(base, k + variantPage * 9));
  if (strip.children.length !== seeds.length) {
    strip.textContent = '';
    for (let k = 0; k < seeds.length; k++) {
      const item = h('div', 'variant');
      const c = h('canvas');
      c.width = 240;
      c.height = 168;
      item.append(c, h('span', '', ''));
      strip.append(item);
    }
  }
  const snapshot = { generator: doc.generator, params: doc.params, pins: doc.pins, ground: currentGround() };
  for (let k = 0; k < seeds.length; k++) {
    // 一幀做一個，不卡住畫面
    await new Promise((r) => requestAnimationFrame(r));
    if (token !== variantToken) return;
    const item = strip.children[k] as HTMLElement;
    const seed = seeds[k];
    const label = item.querySelector('span')!;
    item.onclick = () => setSeed(seed);
    item.title = `種子 ${seed}`;
    try {
      const g = generateLayout({ ...snapshot, seed });
      const c = item.querySelector('canvas')!;
      const ctx = c.getContext('2d')!;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = '#14161b';
      ctx.fillRect(0, 0, c.width, c.height);
      const [x0, z0, x1, z1] = g.generator.bounds(g.layout);
      const s = Math.min((c.width - 8) / (x1 - x0), (c.height - 8) / (z1 - z0));
      ctx.setTransform(s, 0, 0, s, c.width / 2 - ((x0 + x1) / 2) * s, c.height / 2 - ((z0 + z1) / 2) * s);
      g.generator.draw2d?.(ctx, g.layout, { pixel: 1 / s });
      const errors = g.issues.filter((i) => i.level === 'error').length;
      label.textContent = `${seed}${errors ? `（${errors} 個錯誤）` : ''}`;
      label.className = errors ? 'bad' : '';
    } catch (error) {
      label.textContent = `${seed}：${(error as Error).message}`;
      label.className = 'bad';
    }
  }
}

// ───────── 烘焙 ─────────

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** 烘焙並寫進專案 */
async function bake(): Promise<ProcgenBakeResult | null> {
  if (!doc) return null;
  if (!docName || dirty()) if (!(await save())) return null;
  const name = docName!;
  let result: ProcgenBakeResult;
  // 地形：先載入好（烘焙要用真的地面高度）
  const src = terrainSrc();
  let loaded: LoadedGround | null = null;
  if (src) {
    groundFailed = null;
    try {
      loaded = await ensureGround(src);
    } catch {
      return null;
    }
  }
  let groundExtra: BakedFile[] = [];
  try {
    result = bakeProcgen(doc, name, { ground: loaded?.ground });
    if (result.ground && result.groundOut && loaded) {
      const { groundFiles } = await import('./ground');
      groundExtra = await groundFiles(loaded.data, result.ground, result.groundOut);
    }
  } catch (error) {
    toast(`烘焙失敗：${(error as Error).message}`, true);
    return null;
  }
  const errors = result.issues.filter((i) => i.level === 'error');
  if (
    errors.length &&
    !(await showConfirm(`有 ${errors.length} 個錯誤：\n${errors.map((e) => e.message).join('\n')}\n\n還是要烘焙嗎？`, {
      ok: '還是烘焙',
    }))
  )
    return null;
  const out = procgenOutput(doc, name);
  const body: {
    meshes: string;
    files: { path: string; text?: string; base64?: string }[];
    scene?: { path: string; text: string; create?: boolean };
  } = {
    meshes: out.meshes,
    files: [...result.files, ...groundExtra].map((f: BakedFile) =>
      typeof f.data === 'string' ? { path: f.path, text: f.data } : { path: f.path, base64: toBase64(f.data) },
    ),
  };
  if (groundExtra.length) {
    result.report.bytes += groundExtra.reduce(
      (sum, f) => sum + (typeof f.data === 'string' ? new TextEncoder().encode(f.data).length : f.data.length),
      0,
    );
  }
  // 場景：沒有時建立（引用預製物件）；已經有時只更新場景設定（例如 navGrid）
  let sceneNote = '';
  if (out.scene) {
    const exists = (await request<{ exists: boolean }>(`/__procgen/exists?path=${encodeURIComponent(out.scene)}`))
      .exists;
    if (!exists) {
      const scene = procgenStarterScene(out.prefab, generated!.generator.bounds(generated!.layout), result.settings);
      body.scene = {
        path: out.scene,
        text: out.scene.endsWith('.json') ? stringifySceneFile(scene) : stringifySceneXml(scene),
        create: true,
      };
      sceneNote = `建立場景 ${out.scene}`;
    } else if (Object.keys(result.settings).length) {
      const raw = await requestText(`/${out.scene}`);
      if (!raw.includes(out.prefab)) sceneNote = `場景 ${out.scene} 沒有引用 ${out.prefab}，場景設定沒有更新`;
      else {
        const data = parseSceneFile(looksLikeXml(raw) ? sceneXmlToData(raw) : JSON.parse(raw));
        data.settings = { ...(data.settings ?? {}), ...result.settings };
        body.scene = { path: out.scene, text: looksLikeXml(raw) ? stringifySceneXml(data) : stringifySceneFile(data) };
        sceneNote = `更新場景 ${out.scene} 的設定（${Object.keys(result.settings).join('、')}）`;
      }
    }
  }
  try {
    const r = await request<{ written: string[]; removed: string[] }>('/__procgen/bake', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const prev = storage.getJson<ProcgenReport | null>(`${KEY}/report/${name}`, null);
    storage.setJson(`${KEY}/report/${name}`, result.report);
    lastBake = result;
    const terrainNote = result.groundOut ? `地形讓路：${result.groundOut}（原本的 ${src} 沒有改）` : '';
    renderReport(result.report, prev, r, [sceneNote, terrainNote].filter(Boolean).join('\n'));
    toast(
      `已烘焙：${out.prefab}（${r.written.length} 個檔案${r.removed.length ? `，刪掉舊的 ${r.removed.length} 個` : ''}）`,
    );
    return result;
  } catch (error) {
    toast(`寫檔失敗：${(error as Error).message}`, true);
    return null;
  }
}

function renderReport(
  rep: ProcgenReport,
  prev: ProcgenReport | null,
  r: { written: string[]; removed: string[] },
  note: string,
): void {
  const diff = (k: keyof ProcgenReport, fmt = (n: number) => String(n)) => {
    if (!prev || prev[k] === rep[k]) return '';
    const d = rep[k] - prev[k];
    return `（${d > 0 ? '+' : '−'}${fmt(Math.abs(d))}）`;
  };
  const box = $('report');
  box.textContent = '';
  const line = (label: string, value: string) => {
    const row = h('div');
    row.append(h('b', '', `${label}：`), document.createTextNode(value));
    box.append(row);
  };
  line('實體', `${rep.entities}${diff('entities')}`);
  line('網格', `${rep.meshes}（繪製次數大約這麼多）${diff('meshes')}`);
  line('三角形', `${rep.triangles.toLocaleString()}${diff('triangles', (n) => n.toLocaleString())}`);
  line('碰撞體', `${rep.colliders}`);
  if (rep.lights) line('燈', `${rep.lights}`);
  if (rep.prefabs) line('預製物件引用', `${rep.prefabs}`);
  line('檔案', `${r.written.length} 個，共 ${kb(rep.bytes)}${diff('bytes', kb)}`);
  if (r.removed.length) line('刪掉舊檔', `${r.removed.length} 個`);
  line('時間', `${rep.ms.toFixed(0)} 毫秒`);
  for (const n of note.split('\n')) if (n) box.append(h('div', 'hint', n));
}

async function play(): Promise<void> {
  if (!doc) return;
  // 點擊的當下就開視窗：烘焙完（await 之後）才開會被瀏覽器當成彈出視窗擋掉。先顯示「烘焙中…」，烘焙好再換成遊戲
  const win = window.open('', 'hero-game');
  if (win) {
    try {
      win.document.title = '烘焙中…';
      win.document.body.style.cssText =
        'margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0f16;color:#c9d4e0;font:16px system-ui,sans-serif';
      win.document.body.textContent = `烘焙「${docName}」中…`;
    } catch {
      // 已經開著遊戲（別的網址）時改不了內容，沒關係：烘焙好會換網址
    }
  }
  if (!(await bake())) {
    win?.close();
    return;
  }
  const url = `/?procgen=${encodeURIComponent(docName!)}&seed=${encodeURIComponent(String(doc.seed))}`;
  if (win && !win.closed) {
    win.location.href = url;
    win.focus();
  } else if (!window.open(url, 'hero-game'))
    toast('瀏覽器擋住了遊戲視窗：請允許這個網站開彈出視窗，再按一次「在遊戲裡試玩」', true);
}

// ───────── 工具列 ─────────

function bindToolbar(): void {
  const newSel = $<HTMLSelectElement>('newSelect');
  for (const g of generators()) {
    const o = h('option', '', g.label);
    o.value = g.id;
    o.title = g.description ?? '';
    newSel.append(o);
  }
  newSel.addEventListener('change', () => {
    const v = newSel.value;
    newSel.value = '';
    if (v) void createFile(v);
  });
  $<HTMLSelectElement>('fileSelect').addEventListener(
    'change',
    (e) => void openFile((e.target as HTMLSelectElement).value),
  );
  $('dupBtn').addEventListener('click', () => void duplicate());
  $('renameBtn').addEventListener('click', () => void rename());
  $('deleteBtn').addEventListener('click', () => void remove());
  $('saveBtn').addEventListener('click', () => void save());
  $('bakeBtn').addEventListener('click', () => void bake());
  $('playBtn').addEventListener('click', () => void play());
  $('undoBtn').addEventListener('click', undo);
  $('redoBtn').addEventListener('click', redo);
  $('prevSeedBtn').addEventListener('click', () => doc && setSeed(nextSeed(doc.seed, -1)));
  $('nextSeedBtn').addEventListener('click', () => doc && setSeed(nextSeed(doc.seed, 1)));
  $('diceBtn').addEventListener('click', () => setSeed(Math.floor(Math.random() * 1_000_000)));
  const seed = $<HTMLInputElement>('seedInput');
  seed.addEventListener('change', () => {
    if (seed.value.trim()) setSeed(parseSeed(seed.value));
  });
  $('favBtn').addEventListener('click', () => {
    if (!doc) return;
    const s = doc.seed;
    commit(
      (f) => {
        const favs = [...(f.editor?.favorites ?? [])];
        const i = favs.findIndex((x) => String(x) === String(s));
        if (i >= 0) favs.splice(i, 1);
        else favs.push(s);
        f.editor = { ...(f.editor ?? {}), favorites: favs };
        if (!favs.length) delete f.editor.favorites;
      },
      { panels: false },
    );
  });
  $<HTMLSelectElement>('favSelect').addEventListener('change', (e) => {
    const v = (e.target as HTMLSelectElement).value;
    if (v) setSeed(JSON.parse(v) as number | string);
  });
  $('v2dBtn').addEventListener('click', () => setView('2d'));
  $('v3dBtn').addEventListener('click', () => setView('3d'));
  $('fitBtn').addEventListener('click', fit);
  const variants = $<HTMLInputElement>('variantsBox');
  variants.checked = storage.get(`${KEY}/variants`) !== '0';
  const applyVariants = () => {
    document.querySelector('main')!.classList.toggle('no-variants', !variants.checked);
    storage.set(`${KEY}/variants`, variants.checked ? '1' : '0');
    if (variants.checked) scheduleVariants();
    requestAnimationFrame(draw2d);
  };
  variants.addEventListener('change', applyVariants);
  applyVariants();
  $('moreVariantsBtn').addEventListener('click', () => {
    variantPage++;
    scheduleVariants();
  });
  $('randomParamsBtn').addEventListener('click', randomParams);
  $('resetParamsBtn').addEventListener('click', () =>
    commit((f) => {
      delete f.params;
    }),
  );
  for (const [id, key] of [
    ['outPrefab', 'prefab'],
    ['outMeshes', 'meshes'],
    ['outScene', 'scene'],
  ] as const)
    $<HTMLInputElement>(id).addEventListener('change', (e) => {
      const v = (e.target as HTMLInputElement).value.trim();
      commit((f) => {
        const out = { ...(f.output ?? {}) };
        if (v) out[key] = v;
        else delete out[key];
        f.output = out;
      });
    });
  $<HTMLInputElement>('outLayer').addEventListener('change', (e) => {
    const v = (e.target as HTMLInputElement).value.trim();
    commit((f) => {
      if (v) f.layer = v;
      else delete f.layer;
    });
  });

  window.addEventListener('keydown', (e) => {
    if (dialogOpen()) return;
    const mod = e.metaKey || e.ctrlKey;
    const typing = (e.target as HTMLElement).closest('input, textarea, select');
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void save();
    } else if (mod && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      void bake();
    } else if (mod && e.key.toLowerCase() === 'z' && !typing) {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    } else if (!typing && !mod) {
      if (e.key === 'r' || e.key === 'R') setSeed(Math.floor(Math.random() * 1_000_000));
      else if (e.key === ']' && doc) setSeed(nextSeed(doc.seed, 1));
      else if (e.key === '[' && doc) setSeed(nextSeed(doc.seed, -1));
      else if (e.key === 'f' || e.key === 'F') fit();
      else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedPoint !== null) {
        e.preventDefault();
        deleteSelectedPoint();
      } else if (e.key === 'Escape') {
        $('pinMenu').hidden = true;
        selectedPoint = null;
        draw2d();
      }
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (dirty()) e.preventDefault();
  });
  document.addEventListener('pointerdown', (e) => {
    if (!(e.target as HTMLElement).closest('#pinMenu')) $('pinMenu').hidden = true;
  });
}

// ───────── 啟動 ─────────

bindToolbar();
bindView2d();
setView(view);

if (import.meta.hot)
  import.meta.hot.on('hero:file-changed', async (data: { path: string }) => {
    // 地形改了（地形編輯器存檔）：重新載入、重新生成
    if (/\.terrain\.json$|\.(height|splat|splat2|foliage|foliage2|holes)\.png$/.test(data.path)) {
      if (data.path.startsWith('procgen/')) return;
      const { forgetGround } = await import('./ground');
      const src = terrainSrc();
      if (
        forgetGround(data.path) &&
        loadedGround &&
        cleanPath(data.path).startsWith(loadedGround.src.replace(/\.terrain\.json$/, ''))
      ) {
        loadedGround = null;
        groundImage = null;
        if (src) await ensureGround(src).catch(() => {});
      }
      if (data.path.endsWith('.terrain.json')) await loadTerrains();
      return;
    }
    if (!data.path.endsWith('.procgen.json')) return;
    await loadFiles();
    const name = data.path.replace(/^procgen\//, '').replace(/\.procgen\.json$/, '');
    if (name === docName && !dirty()) {
      const raw = await requestText(`/__procgen/files/${encodeURIComponent(name)}`).catch(() => '');
      if (raw && raw !== savedText) {
        try {
          const next = parseProcgenFile(raw);
          doc = next;
          savedText = text();
          update(true);
        } catch {
          /* 外面改壞了：等它改好 */
        }
      }
    }
  });

try {
  await Promise.all([loadFiles(), loadPrefabs(), loadTerrains()]);
} catch (error) {
  await showAlert(`讀不到生成設定：${(error as Error).message}`);
}
const want = new URLSearchParams(location.search).get('file') ?? storage.get(`${KEY}/last-file`);
const first = files.find((f) => f.name === want) ?? files[0];
if (first) await openFile(first.name);
else update(true);

// 自動測試、除錯用
(window as unknown as { procgenEditor: unknown }).procgenEditor = {
  get doc() {
    return doc;
  },
  get name() {
    return docName;
  },
  get generated() {
    return generated;
  },
  get view() {
    return view;
  },
  get preview3d() {
    return preview3d;
  },
  get lastBake() {
    return lastBake;
  },
  get dirty() {
    return dirty();
  },
  setSeed,
  setView,
  setParam: (key: string, value: unknown) =>
    commit((f) => {
      f.params = { ...(f.params ?? {}), [key]: value };
    }),
  bake,
  save,
  openFile,
  createFile,
  fit,
};
