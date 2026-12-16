/**
 * 後製／調色預設編輯器：調畫面的風格，存成 public/postfx/<名稱>.postfx.json，
 * 遊戲用 postfx.apply('postfx/名稱.postfx.json', { duration }) 切換、場景檔用 <postfx src="…"> 引用（src/postfx/postfxFile.ts）。
 *
 * - 左：專案裡的預設檔（縮圖、被哪些場景用到）、漸變預覽
 * - 中：用引擎本身畫的預覽（內建測試場景／專案場景／截圖），左右比較、按住空白鍵看原始畫面、示波器
 * - 右：所有設定（色調映射、光暈、環境光遮蔽、景深、底片、暗角、調色、LUT、自訂效果、反鋸齒）
 * 網址參數：?file=night.postfx.json 打開這個檔案，&scene=scenes/main.xml 用這個場景預覽（3D 場景編輯器的「編輯」按鈕用）。
 */
import { EffectPresets } from '../../shaders/presets';
import { normalizeShaderGraph } from '../../shaders/graph/file';
import { shaderGraphParams } from '../../shaders/graph/compile';
import { type LutData, cachedLut, loadLut, setCachedLut, stringifyCube } from '../../postfx/lut';
import { bakeGradeToLut } from '../../postfx/grade';
import {
  POSTFX_FORMAT,
  POSTFX_VERSION,
  type PostFxPresetBase,
  type PostFxPresetEnvironment,
  type PostFxPresetFile,
  checkPostFxFile,
  hexText,
  parsePostFxFile,
  presetSettings,
  setCachedPostFxPreset,
  settingsDiff,
  stringifyPostFxFile,
} from '../../postfx/postfxFile';
import {
  ANTIALIAS_MODES,
  type PostFxEffect,
  type PostFxSettings,
  type RGBTriple,
  TONE_MAPPINGS,
  type ToneMappingName,
  cloneSettings,
  defaultPostFxSettings,
  mergeSettings,
} from '../../postfx/settings';
import { parseSceneFile } from '../../scene/SceneFile';
import { showAlert, showConfirm, showPrompt } from '../shared/dialog';
import { download, h } from '../shared/dom';
import { storage } from '../shared/storage';
import { cssColor } from '../shared/appearance';
import { checkRow, colorRow, selectRow, sliderRow, triWheel } from './controls';
import {
  type FileInfo,
  deletePresetFile,
  fileNameOf,
  listEffectGraphs,
  listLuts,
  listPresetFiles,
  listScenes,
  presetUrlOf,
  presetUsage,
  readPresetFile,
  renamePresetFile,
  shortNameOf,
  writeLut,
  writePresetFile,
} from './files';
import { GameLink } from './gameLink';
import { lutFileNameOf, lutToPng, readLutFile } from './lutIO';
import { type Lighting, PostFxPreview } from './preview';
import { type ScopeKind, drawScope } from './scopes';
import { STARTERS } from './starters';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const KEY = 'hero-postfx-editor';
const DEF = defaultPostFxSettings();

// ───────── 狀態 ─────────

/** 正在編輯的內容 */
interface Doc {
  name: string;
  base: PostFxPresetBase;
  settings: PostFxSettings;
  /** 外觀預設檔的光線（真實光影；在 3D 場景編輯器的光線模式編輯）；省略時不改光線 */
  environment?: PostFxPresetEnvironment;
}

let doc: Doc = { name: '', base: 'defaults', settings: defaultPostFxSettings() };
let fileName: string | null = null;
let savedText = '';
let files: FileInfo[] = [];
let usage: Record<string, string[]> = {};
let luts: FileInfo[] = [];
let effectGraphs: { path: string; name: string }[] = [];
let scenes: { path: string }[] = [];
/** 預設檔的編輯器資料（預覽的畫面、攝影機） */
let editorMeta: Record<string, unknown> = {};
const collapsed = new Set<string>(storage.getJson<string[]>(`${KEY}/collapsed`, ['ao', 'film', 'advanced-aa']));

const preview = new PostFxPreview($('view'));
const game = new GameLink();

const undoStack: string[] = [];
const redoStack: string[] = [];
let pending: string | null = null;
const snapshot = () =>
  JSON.stringify({
    name: doc.name,
    base: doc.base,
    settings: settingsDiff(doc.settings),
    environment: doc.environment,
  });

function restore(text: string): void {
  const s = JSON.parse(text) as {
    name: string;
    base: PostFxPresetBase;
    settings: PostFxPresetFile['settings'];
    environment?: PostFxPresetEnvironment;
  };
  doc = { name: s.name, base: s.base, settings: fullSettings(s.settings), environment: s.environment };
}

/** 預設檔的設定 → 完整的設定（沒寫的用預設值） */
const fullSettings = (partial: PostFxPresetFile['settings']) =>
  presetSettings({ settings: partial, base: 'defaults' }, defaultPostFxSettings());

/** 目前的內容寫成預設檔 */
function toFile(): PostFxPresetFile {
  const file: PostFxPresetFile = {
    format: POSTFX_FORMAT,
    version: POSTFX_VERSION,
    settings: settingsDiff(doc.settings),
  };
  if (doc.name) file.name = doc.name;
  if (doc.base !== 'defaults') file.base = doc.base;
  if (doc.environment !== undefined) file.environment = structuredClone(doc.environment);
  if (Object.keys(editorMeta).length) file.editor = editorMeta;
  return file;
}
/** 存檔的文字（不含編輯器資料：比較有沒有改過用） */
const contentText = () => stringifyPostFxFile({ ...toFile(), editor: undefined });
const isDirty = () => fileName === null || contentText() !== savedText;
/** 有會弄丟的修改（還沒存檔的新預設只在改過之後才算：剛從起點建立的可以直接換掉） */
const hasChanges = () => (fileName === null ? undoStack.length > 0 : contentText() !== savedText);

/**
 * 修改。done 為 false 代表還在拖曳（只更新預覽，放開時才記錄復原）。
 * rebuild：要重畫設定面板（例如開關一組效果、加入效果）
 */
function change(fn: () => void, done = true, rebuild = false): void {
  if (pending === null) pending = snapshot();
  fn();
  pushPreview();
  if (done) {
    const before = pending;
    pending = null;
    if (before !== snapshot()) {
      undoStack.push(before);
      if (undoStack.length > 200) undoStack.shift();
      redoStack.length = 0;
    }
    backup();
    refreshHeader();
  }
  if (rebuild) renderParams();
}

/** 把設定交給預覽（與即時套用的遊戲） */
function pushPreview(): void {
  preview.setSettings(doc.settings);
  preview.setPresetEnvironment(doc.environment ?? null);
  game.update(settingsDiff(doc.settings), doc.environment);
  updateEnvNote();
}

function undo(): void {
  const prev = undoStack.pop();
  if (!prev) return;
  redoStack.push(snapshot());
  restore(prev);
  afterHistory();
}
function redo(): void {
  const next = redoStack.pop();
  if (!next) return;
  undoStack.push(snapshot());
  restore(next);
  afterHistory();
}
function afterHistory(): void {
  pushPreview();
  renderParams();
  refreshHeader();
  backup();
}

/** 自動備份（瀏覽器關掉、當掉時還找得回來） */
let backupTimer = 0;
function backup(): void {
  clearTimeout(backupTimer);
  backupTimer = window.setTimeout(() => {
    if (isDirty())
      storage.setJson(`${KEY}/backup`, { fileName, text: stringifyPostFxFile(toFile()), time: Date.now() });
    else storage.remove(`${KEY}/backup`);
  }, 800);
}

// ───────── 訊息 ─────────

let toastTimer = 0;
function toast(message: string, error = false): void {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', error);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), error ? 5000 : 2400);
}

// ───────── 檔案 ─────────

async function refreshFiles(): Promise<void> {
  try {
    [files, usage] = await Promise.all([listPresetFiles(), presetUsage()]);
  } catch (error) {
    toast(`讀取檔案清單失敗：${(error as Error).message}`, true);
  }
  renderFileSelect();
  renderPresetList();
  renderBlendFrom();
  renderCompareWith();
}

function renderFileSelect(): void {
  const sel = $<HTMLSelectElement>('fileSelect');
  sel.textContent = '';
  if (fileName === null) {
    const o = h('option', '', '（還沒存檔的新預設）');
    o.value = '';
    sel.append(o);
  }
  for (const f of files) {
    const o = h('option', '', shortNameOf(f.name));
    o.value = f.name;
    sel.append(o);
  }
  sel.value = fileName ?? '';
}

/** 縮圖：存在瀏覽器裡（檔名 → data URL） */
const thumbs: Record<string, string> = storage.getJson(`${KEY}/thumbs`, {});
function saveThumb(name: string, url: string): void {
  thumbs[name] = url;
  storage.setJson(`${KEY}/thumbs`, thumbs);
}

async function captureThumb(name: string): Promise<void> {
  // 等兩幀：設定剛換過，第一幀可能還在建立管線
  await preview.capture(4);
  const c = await preview.capture(176, 100);
  saveThumb(name, c.toDataURL('image/jpeg', 0.8));
  renderPresetList();
}

let altPreview: string | null = null;
function renderPresetList(): void {
  const list = $('presets');
  list.textContent = '';
  if (!files.length) list.append(h('div', 'hint', '還沒有預設檔。按「新增」從內建的起點開始，存檔後會出現在這裡。'));
  for (const f of files) {
    const row = h('div', `preset${f.name === fileName ? ' selected' : ''}`);
    const img = h('img', 'thumb');
    if (thumbs[f.name]) img.src = thumbs[f.name];
    else img.alt = '';
    const name = h('div', 'p-name', shortNameOf(f.name));
    const used = usage[presetUrlOf(f.name)] ?? [];
    const small = h('small');
    small.textContent = used.length ? '' : '沒有場景引用';
    if (used.length) {
      const u = h('span', 'uses', `${used.length} 個場景`);
      u.title = used.join('\n');
      small.append(u);
    }
    name.append(small);
    row.append(img, name);
    row.title = `${presetUrlOf(f.name)}\n點一下打開；按住 Alt（⌥）移過去暫時預覽`;
    row.addEventListener('click', () => void openFile(f.name));
    row.addEventListener('mousemove', (e) => {
      if (!e.altKey || f.name === fileName || altPreview === f.name) return;
      altPreview = f.name;
      void readPresetFile(f.name).then((file) => {
        if (altPreview === f.name) preview.setSettings(presetSettings(file, defaultPostFxSettings()));
      });
    });
    row.addEventListener('mouseleave', () => {
      if (altPreview === null) return;
      altPreview = null;
      pushPreview();
    });
    list.append(row);
  }
}

/** 打開預設檔（有沒存的修改時先問） */
async function openFile(name: string): Promise<void> {
  if (name === fileName) return;
  if (hasChanges() && !(await showConfirm('目前的修改還沒存檔，要放棄嗎？', { ok: '放棄修改', danger: true }))) {
    renderFileSelect();
    return;
  }
  try {
    const file = await readPresetFile(name);
    load(file, name);
    // 有自動備份（上次沒存就關掉）時問要不要恢復
    const b = storage.getJson<{ fileName: string | null; text: string } | null>(`${KEY}/backup`, null);
    if (b && b.fileName === name && b.text !== stringifyPostFxFile(file)) {
      if (await showConfirm(`${name} 有上次沒存檔的修改（自動備份），要恢復嗎？`, { ok: '恢復' })) {
        const restored = parsePostFxFile(b.text);
        undoStack.push(snapshot());
        doc = {
          name: restored.name ?? '',
          base: restored.base ?? 'defaults',
          settings: fullSettings(restored.settings),
          environment: restored.environment,
        };
        afterHistory();
      } else storage.remove(`${KEY}/backup`);
    }
    storage.set(`${KEY}/last-file`, name);
    if (!thumbs[name]) void captureThumb(name);
  } catch (error) {
    toast(`打開 ${name} 失敗：${(error as Error).message}`, true);
  }
}

/** 換成這個預設檔的內容 */
function load(file: PostFxPresetFile, name: string | null): void {
  fileName = name;
  doc = {
    name: file.name ?? '',
    base: file.base ?? 'defaults',
    settings: fullSettings(file.settings),
    environment: file.environment,
  };
  editorMeta = { ...(file.editor ?? {}) };
  savedText = name === null ? '' : stringifyPostFxFile({ ...file, editor: undefined });
  // 重新整理成存檔的寫法（舊檔案的欄位順序不同也不算修改）
  if (name !== null) savedText = contentText();
  undoStack.length = redoStack.length = 0;
  pending = null;
  pushPreview();
  renderParams();
  refreshHeader();
  renderFileSelect();
  renderPresetList();
  renderBlendFrom();
  renderCompareWith();
  if (comparing) setCompare(true);
  void restorePreviewFromMeta();
}

/** 用預設檔記下的預覽畫面與角度 */
async function restorePreviewFromMeta(): Promise<void> {
  const want = typeof editorMeta.preview === 'string' ? editorMeta.preview : null;
  if (urlScene || !want) return;
  const cur = preview.current;
  const curKey = cur.kind === 'scene' ? cur.path : cur.kind === 'chart' ? 'builtin:chart' : null;
  if (want !== curKey) await setSource(want === 'builtin:chart' ? 'chart' : want, false);
  const cam = editorMeta.camera as { position?: number[]; target?: number[] } | undefined;
  if (cam?.position?.length === 3 && cam.target?.length === 3) {
    const { Vector3 } = await import('three');
    preview.aim(
      new Vector3(...(cam.position as [number, number, number])),
      new Vector3(...(cam.target as [number, number, number])),
    );
  }
}

async function save(): Promise<void> {
  let name = fileName;
  if (name === null) {
    const input = await showPrompt('預設檔的名稱（英數字、-、_）', suggestName(), {
      ok: '儲存',
      validate: (v) =>
        fileNameOf(v)
          ? files.some((f) => f.name === fileNameOf(v))
            ? '已經有這個名稱了'
            : null
          : '只能用英數字、-、_',
    });
    if (input === null) return;
    name = fileNameOf(input)!;
  }
  const errors = checkPostFxFile(toFile());
  if (errors.length) return void showAlert(`不能存檔：\n${errors.join('\n')}`);
  // 記下預覽的畫面與角度
  const cur = preview.current;
  editorMeta = {
    ...editorMeta,
    preview: cur.kind === 'scene' ? cur.path : 'builtin:chart',
    camera: preview.view,
  };
  try {
    const file = toFile();
    await writePresetFile(name, file);
    setCachedPostFxPreset(presetUrlOf(name), file);
    fileName = name;
    savedText = contentText();
    storage.remove(`${KEY}/backup`);
    storage.set(`${KEY}/last-file`, name);
    toast(`已存檔：public/postfx/${name}`);
    await refreshFiles();
    refreshHeader();
    void captureThumb(name);
  } catch (error) {
    toast(`存檔失敗：${(error as Error).message}`, true);
  }
}

function suggestName(): string {
  const base = (doc.name || 'look')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  let n = base && /^[a-z0-9_-]+$/.test(base) ? base : 'look';
  let i = 2;
  while (files.some((f) => f.name === `${n}.postfx.json`)) n = `${base || 'look'}-${i++}`;
  return n;
}

async function newFile(): Promise<void> {
  if (hasChanges() && !(await showConfirm('目前的修改還沒存檔，要放棄嗎？', { ok: '放棄修改', danger: true }))) return;
  const choice = await pickStarter();
  if (!choice) return;
  load({ format: POSTFX_FORMAT, version: POSTFX_VERSION, name: choice.name, settings: choice.settings }, null);
  toast(`從「${choice.name}」開始；按「儲存」取名字存檔`);
}

/** 新預設的起點：名稱與設定（只寫要改的） */
interface StartPoint {
  name: string;
  settings: PostFxPresetFile['settings'];
}

/** 選起點的對話框：內建的起點，或從專案的場景匯入（場景設定 postfx 的值） */
function pickStarter(): Promise<StartPoint | null> {
  return new Promise((resolve) => {
    const back = h('div', 'dlg-backdrop');
    const box = h('div', 'dlg');
    box.style.width = 'min(560px, 92vw)';
    box.append(h('div', 'dlg-title', '新增預設檔：從哪裡開始？'));
    const grid = h('div');
    grid.style.cssText = 'display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:10px 0';
    const done = (v: StartPoint | null) => {
      back.remove();
      resolve(v);
    };
    for (const s of STARTERS) {
      const b = h('button');
      b.style.cssText =
        'height:auto;padding:8px;text-align:left;display:flex;flex-direction:column;gap:3px;white-space:normal';
      b.append(h('b', '', s.name), h('span', 'hint', s.desc));
      b.addEventListener('click', () => done(s));
      grid.append(b);
    }
    box.append(grid);
    // 從場景匯入：把場景檔現在寫在 <postfx> 的值（含引用的預設檔）當起點
    if (scenes.length) {
      const row = h('div');
      row.style.cssText = 'display:flex;gap:8px;align-items:center;margin:0 0 10px';
      const sel = h('select');
      sel.style.flex = '1';
      for (const sc of scenes) {
        const o = h('option', '', sc.path.replace(/^scenes\//, ''));
        o.value = sc.path;
        sel.append(o);
      }
      const go = h('button', '', '從場景匯入');
      go.title = '用這個場景的後製設定（場景設定的 postfx）當起點；存檔後在 3D 場景編輯器的「預設檔」選它';
      go.addEventListener('click', async () => {
        try {
          done(await sceneStartPoint(sel.value));
        } catch (error) {
          toast(`讀取場景失敗：${(error as Error).message}`, true);
        }
      });
      row.append(h('span', 'hint', '或'), sel, go);
      box.append(row);
    }
    const actions = h('div', 'dlg-actions');
    const cancel = h('button', '', '取消');
    cancel.addEventListener('click', () => done(null));
    actions.append(cancel);
    box.append(actions);
    back.append(box);
    back.addEventListener('click', (e) => {
      if (e.target === back) done(null);
    });
    document.body.append(back);
  });
}

/** 場景檔的後製設定 → 起點（有 src 時是預設檔加上覆寫的欄位） */
async function sceneStartPoint(path: string): Promise<StartPoint> {
  const res = await fetch(path, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${path}（${res.status}）`);
  const data = parseSceneFile(await res.text());
  const raw = data.settings?.postfx as (PostFxPresetFile['settings'] & { src?: string }) | undefined;
  const name = path.replace(/^scenes\//, '').replace(/\.(xml|json)$/, '');
  if (!raw) {
    toast(`${path} 沒有後製設定，從預設值開始`);
    return { name, settings: {} };
  }
  const { src, ...overrides } = raw;
  let full = defaultPostFxSettings();
  if (src) full = presetSettings(await readPresetFile(src.replace(/^\/?postfx\//, '')), full);
  return { name, settings: settingsDiff(mergeSettings(full, overrides)) };
}

async function duplicate(): Promise<void> {
  const input = await showPrompt('複製成新的預設檔：名稱', `${suggestName()}-copy`, {
    ok: '複製',
    validate: (v) =>
      fileNameOf(v) ? (files.some((f) => f.name === fileNameOf(v)) ? '已經有這個名稱了' : null) : '只能用英數字、-、_',
  });
  if (input === null) return;
  if (doc.name) doc.name = `${doc.name}（複製）`;
  await saveAs(fileNameOf(input)!);
}

async function saveAs(name: string): Promise<void> {
  try {
    const file = toFile();
    await writePresetFile(name, file);
    fileName = name;
    savedText = contentText();
    toast(`已存檔：public/postfx/${name}`);
    await refreshFiles();
    refreshHeader();
    void captureThumb(name);
  } catch (error) {
    toast(`存檔失敗：${(error as Error).message}`, true);
  }
}

async function rename(): Promise<void> {
  if (fileName === null) return void toast('還沒存檔，先按「儲存」', true);
  const from = fileName;
  const input = await showPrompt('新的名稱（英數字、-、_）', shortNameOf(from), {
    ok: '改名',
    validate: (v) =>
      fileNameOf(v)
        ? fileNameOf(v) !== from && files.some((f) => f.name === fileNameOf(v))
          ? '已經有這個名稱了'
          : null
        : '只能用英數字、-、_',
  });
  if (input === null || fileNameOf(input) === from) return;
  const to = fileNameOf(input)!;
  try {
    const affected = await renamePresetFile(from, to, true);
    if (
      affected.length &&
      !(await showConfirm(
        `這些場景引用了 ${presetUrlOf(from)}，會一起改成 ${presetUrlOf(to)}：\n${affected.join('\n')}`,
        { ok: '改名' },
      ))
    )
      return;
    // 只改檔名：還沒存的修改留在編輯器裡（之後按儲存寫到新的檔名）
    await renamePresetFile(from, to);
    fileName = to;
    if (thumbs[from]) saveThumb(to, thumbs[from]);
    toast(`已改名為 ${to}${affected.length ? `（更新了 ${affected.length} 個場景）` : ''}`);
    await refreshFiles();
    refreshHeader();
  } catch (error) {
    toast(`改名失敗：${(error as Error).message}`, true);
  }
}

async function remove(): Promise<void> {
  if (fileName === null) return;
  const used = usage[presetUrlOf(fileName)] ?? [];
  const msg = used.length
    ? `刪除 ${fileName}？\n這些場景還引用它（刪掉後會載入失敗）：\n${used.join('\n')}`
    : `刪除 ${fileName}？`;
  if (!(await showConfirm(msg, { ok: '刪除', danger: true }))) return;
  try {
    await deletePresetFile(fileName);
    toast(`已刪除 ${fileName}`);
    fileName = null;
    savedText = '';
    await refreshFiles();
    if (files.length) await openFile(files[0].name);
    else load({ format: POSTFX_FORMAT, version: POSTFX_VERSION, settings: {} }, null);
  } catch (error) {
    toast(`刪除失敗：${(error as Error).message}`, true);
  }
}

function refreshHeader(): void {
  const name = $('docName');
  name.textContent = fileName ? `public/postfx/${fileName}` : '新的預設（還沒存檔）';
  name.classList.toggle('dirty', isDirty());
  $<HTMLButtonElement>('undoBtn').disabled = !undoStack.length;
  $<HTMLButtonElement>('redoBtn').disabled = !redoStack.length;
  $<HTMLButtonElement>('renameBtn').disabled = fileName === null;
  $<HTMLButtonElement>('deleteBtn').disabled = fileName === null;
  document.title = `${isDirty() ? '● ' : ''}${fileName ? shortNameOf(fileName) : '新的預設'} — 後製編輯器`;
  if (!$('usageBox').hidden) showUsage();
}

// ───────── 設定面板 ─────────

const s = () => doc.settings;

/** 一組設定的區塊：標題（可收合）、開關、重設 */
function section(
  id: string,
  title: string,
  opts: { toggle?: () => boolean; onToggle?: (on: boolean) => void; reset?: () => void; note?: string } = {},
): [HTMLElement, HTMLElement] {
  const sec = h('div', 'sec');
  if (collapsed.has(id)) sec.classList.add('collapsed');
  const head = h('div', 'sec-head');
  const chev = h('span', 'chev', '▼');
  const t = h('span', 't', title);
  if (opts.note) t.append(h('small', '', opts.note));
  head.append(chev, t);
  if (opts.toggle) {
    const on = opts.toggle();
    sec.classList.toggle('off', !on);
    const btn = h('button', on ? 'on' : '', on ? '開' : '關');
    btn.title = on ? '關掉這組效果' : '開啟這組效果';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      opts.onToggle!(!on);
    });
    head.append(btn);
  }
  if (opts.reset) {
    const r = h('button', 'ghost', '重設');
    r.title = '這一組回到預設值';
    r.addEventListener('click', (e) => {
      e.stopPropagation();
      opts.reset!();
    });
    head.append(r);
  }
  head.addEventListener('click', () => {
    sec.classList.toggle('collapsed');
    if (sec.classList.contains('collapsed')) collapsed.add(id);
    else collapsed.delete(id);
    storage.setJson(`${KEY}/collapsed`, [...collapsed]);
  });
  const body = h('div', 'sec-body');
  sec.append(head, body);
  return [sec, body];
}

/** 數值滑桿（直接改 doc.settings 的某個欄位） */
function num<G extends keyof PostFxSettings>(
  group: G | null,
  key: string,
  label: string,
  opts: Parameters<typeof sliderRow>[2],
): HTMLElement {
  const target = () =>
    group ? (s()[group] as unknown as Record<string, number>) : (s() as unknown as Record<string, number>);
  const def = group
    ? (DEF[group] as unknown as Record<string, number>)[key]
    : (DEF as unknown as Record<string, number>)[key];
  return sliderRow(label, target()[key], { def, ...opts }, (v, done) => change(() => (target()[key] = v), done));
}

function renderParams(): void {
  const root = $('params');
  const scroll = root.scrollTop;
  root.textContent = '';
  const st = s();
  const errors = checkPostFxFile(toFile());
  if (errors.length) root.append(h('div', 'errors', errors.join('\n')));

  // 預設檔
  {
    const [sec, body] = section('file', '預設檔');
    const nameRow = h('div', 'row wide');
    const input = h('input');
    input.type = 'text';
    input.value = doc.name;
    input.placeholder = '顯示用的名稱（例如 夜晚）';
    input.addEventListener('change', () => change(() => (doc.name = input.value.trim())));
    nameRow.append(h('label', '', '名稱'), input);
    body.append(
      nameRow,
      selectRow<PostFxPresetBase>(
        '沒寫的欄位',
        doc.base,
        [
          ['defaults', '回到預設值'],
          ['current', '沿用目前的值（疊加）'],
        ],
        (v) => change(() => (doc.base = v), true, true),
        '套用這個預設時，檔案裡沒寫的欄位怎麼處理：回到預設值（一般的預設），或沿用遊戲目前的值（疊加用的小預設，例如受傷時畫面變紅）',
      ),
    );
    if (doc.base === 'current')
      body.append(h('div', 'note', '只會寫入和預設值不同的欄位；套用時只改這些欄位，其他保持遊戲目前的值'));
    root.append(sec);
  }

  // 光線（外觀預設檔的 environment）
  {
    const [sec, body] = section('environment', '光線（外觀）');
    const env = doc.environment;
    const has = env !== undefined;
    body.append(
      checkRow(
        '帶光線',
        has,
        (v) => change(() => (doc.environment = v ? {} : undefined), true, true),
        '打勾：套用這個預設檔時，真實光影（天空、太陽、霧、曝光）也一起換——「外觀預設檔」。光線在 3D 場景編輯器的光線模式調整，用「把光線存進預設檔」寫回這裡',
      ),
    );
    if (env === false) body.append(h('div', 'note', '套用時關掉真實光影'));
    else if (env) {
      const keys = Object.entries(env);
      body.append(
        h(
          'div',
          'note',
          keys.length
            ? keys.map(([k, v]) => `${k} ${typeof v === 'string' ? v || '自動' : v}`).join('、')
            : '（全部用預設值：下午 3 點的物理天空）',
        ),
      );
      const open = h('button', 'small', '在場景編輯器調整 ↗');
      open.title = '打開 3D 場景編輯器（用這個預設檔的場景），按「☀ 光線」調整後「把目前的光線存進預設檔」';
      open.addEventListener('click', () => {
        const scene = Object.entries(usage).find(([url]) => url === `postfx/${fileName}`)?.[1]?.[0];
        window.open(
          `s3d-editor.html?lighting=1${scene ? `&file=${encodeURIComponent(scene.replace(/^scenes\//, ''))}` : ''}`,
          'hero-s3d-editor',
        );
      });
      const clear = h('button', 'small', '移除光線');
      clear.addEventListener('click', () => change(() => (doc.environment = undefined), true, true));
      const r = h('div', 'row wide');
      r.append(open, clear);
      body.append(r);
    }
    root.append(sec);
  }

  // 色調映射與曝光
  {
    const [sec, body] = section('tone', '色調映射與曝光');
    body.append(
      selectRow<ToneMappingName>(
        '色調映射',
        st.toneMapping,
        TONE_MAPPINGS.map((t) => [t, TONE_LABEL[t]] as const),
        (v) => change(() => (st.toneMapping = v), true, true),
        '把很亮的顏色壓回螢幕能顯示的範圍',
      ),
      num(null, 'exposure', '曝光', { min: 0.05, max: 4, step: 0.01 }),
    );
    if (preview.environmentOn)
      body.append(h('div', 'note warn', '預覽開著真實光影：色調映射用它的設定，曝光是兩邊相乘（遊戲裡也一樣）'));
    root.append(sec);
  }

  // 光暈
  groupSection('bloom', '光暈', '亮的地方向外發光', [
    () => num('bloom', 'strength', '強度', { min: 0, max: 3, step: 0.01 }),
    () => num('bloom', 'radius', '擴散範圍', { min: 0, max: 1, step: 0.01 }),
    () =>
      num('bloom', 'threshold', '亮度門檻', {
        min: 0,
        max: 4,
        step: 0.01,
        title: '比這個亮的地方才發光（色調映射前的亮度，可以大於 1）',
      }),
  ]);

  // 環境光遮蔽
  groupSection('ao', '環境光遮蔽', '角落、縫隙變暗（較耗效能）', [
    () => num('ao', 'radius', '取樣半徑', { min: 0.05, max: 5, step: 0.01, title: '多遠以內的物體會互相遮蔽（公尺）' }),
    () => num('ao', 'intensity', '強度', { min: 0, max: 3, step: 0.01 }),
  ]);

  // 景深
  groupSection('dof', '景深', '對焦距離以外變模糊', [
    () =>
      num('dof', 'focus', '對焦距離', {
        min: 0.1,
        max: 300,
        log: true,
        title: '公尺；遊戲可以用 dof.focusOn 自動對焦到一個實體',
      }),
    () =>
      num('dof', 'aperture', '光圈', {
        min: 0.0001,
        max: 0.03,
        log: true,
        title: '越大，離對焦距離越近就開始模糊',
      }),
    () => num('dof', 'maxBlur', '最大模糊', { min: 0, max: 0.05, step: 0.0005, digits: 4 }),
    () => h('div', 'note', `離對焦距離約 ${(0.02 / Math.max(st.dof.aperture, 1e-5)).toFixed(1)} 公尺時完全模糊`),
    () => {
      const b = h('div', 'btns');
      const pick = h('button', picking ? 'on' : '', picking ? '點畫面上的物體…' : '◎ 點畫面對焦');
      pick.title = '在預覽上點一個物體，對焦距離設成它到攝影機的距離';
      pick.addEventListener('click', () => setPicking(!picking));
      b.append(pick);
      return b;
    },
  ]);

  // 底片
  groupSection('film', '底片顆粒', '', [
    () => num('film', 'intensity', '顆粒強度', { min: 0, max: 1, step: 0.01 }),
    () => checkRow('黑白', st.film.grayscale, (v) => change(() => (st.film.grayscale = v))),
  ]);

  // 暗角
  groupSection('vignette', '暗角', '畫面四周變暗', [
    () => num('vignette', 'offset', '範圍', { min: 0, max: 2, step: 0.01 }),
    () => num('vignette', 'darkness', '變暗程度', { min: 0, max: 3, step: 0.01 }),
  ]);

  // 調色
  groupSection('color', '調色', '色調映射之後', [
    () => num('color', 'brightness', '亮度', { min: -0.5, max: 0.5, step: 0.005 }),
    () => num('color', 'contrast', '對比', { min: 0, max: 2, step: 0.01 }),
    () => num('color', 'saturation', '飽和度', { min: 0, max: 2, step: 0.01 }),
    () => colorField('color', 'tint', '色調', '乘在畫面上的顏色；白色不變'),
    () => h('div', 'sub', '白平衡'),
    () => num('color', 'temperature', '色溫', { min: -1, max: 1, step: 0.01, title: '-1 偏冷（藍）～ 1 偏暖（黃）' }),
    () => num('color', 'magenta', '色偏', { min: -1, max: 1, step: 0.01, title: '-1 偏綠 ～ 1 偏洋紅' }),
    () => h('div', 'sub', '陰影／中間調／亮部（拖曳色輪的點；雙擊回到原樣）'),
    () => {
      const w = h('div', 'wheels');
      const wheel = (
        key: 'lift' | 'gamma' | 'gain',
        label: string,
        min: number,
        max: number,
        def: number,
        reach: number,
        title: string,
      ) =>
        triWheel({ label, min, max, def, reach, title }, st.color[key], (t: RGBTriple, done) =>
          change(() => (st.color[key] = t), done),
        );
      w.append(
        wheel('lift', '陰影', -0.5, 0.5, 0, 0.25, '加在暗部（lift）'),
        wheel('gamma', '中間調', 0.2, 3, 1, 0.6, '中間調的曲線（gamma）：越大越亮'),
        wheel('gain', '亮部', 0, 3, 1, 0.6, '乘在畫面上（gain）'),
      );
      return w;
    },
    () => h('div', 'sub', '分離色調（暗部、亮部各染一種顏色）'),
    () => colorField('color', 'splitShadows', '暗部', '只看色相與濃度；白色不變'),
    () => colorField('color', 'splitHighlights', '亮部', '只看色相與濃度；白色不變'),
    () =>
      num('color', 'splitBalance', '平衡', {
        min: -1,
        max: 1,
        step: 0.01,
        title: '-1 暗部的顏色範圍大 ～ 1 亮部的顏色範圍大',
      }),
    () => h('div', 'sub', '色相'),
    () => num('color', 'hueShift', '色相旋轉', { min: -180, max: 180, step: 1, title: '度' }),
    () =>
      num('color', 'vibrance', '自然飽和度', {
        min: -1,
        max: 1,
        step: 0.01,
        title: '只加強（或減弱）原本不鮮豔的顏色',
      }),
  ]);

  // LUT
  groupSection('lut', 'LUT', '色彩查找表，在調色之後', [
    () => {
      const opts: [string, string][] = [['', '（沒有選）']];
      for (const l of luts) opts.push([`postfx/luts/${l.name}`, l.name]);
      if (st.lut.src && !opts.some(([v]) => v === st.lut.src)) opts.push([st.lut.src, `${st.lut.src}（找不到）`]);
      return selectRow('檔案', st.lut.src, opts, (v) => change(() => (st.lut.src = v)));
    },
    () => num('lut', 'intensity', '強度', { min: 0, max: 1, step: 0.01 }),
    () => {
      const b = h('div', 'btns');
      const imp = h('button', '', '匯入…');
      imp.title =
        '匯入 .cube（Photoshop、DaVinci Resolve 匯出的）或 PNG 條（1024×32、256×16），存到 public/postfx/luts/';
      imp.addEventListener('click', () => $<HTMLInputElement>('lutInput').click());
      const bake = h('button', '', '從目前的調色烘焙…');
      bake.title = '把現在的調色（加上目前的 LUT）存成一張新的 LUT；暗角、光暈這些和位置有關的效果不在裡面';
      bake.addEventListener('click', () => void bakeLut());
      const cube = h('button', '', '匯出 .cube');
      cube.title = '把現在的調色（加上 LUT）匯出成 .cube，交給 Photoshop、DaVinci Resolve 繼續修，修完再匯入';
      cube.addEventListener('click', () => void exportLut('cube'));
      const png = h('button', '', '匯出 PNG');
      png.title = '匯出成 PNG 條（32×32×32，1024×32）';
      png.addEventListener('click', () => void exportLut('png'));
      b.append(imp, bake, cube, png);
      return b;
    },
    () => {
      const row = h('label', 'switch');
      const box = h('input');
      box.type = 'checkbox';
      box.id = 'lutFlip';
      row.append(box, h('span', 'hint', '匯入的圖片綠色往上增加（有些 Unity 的 LUT）'));
      return row;
    },
  ]);

  // 自訂效果
  root.append(effectsSection());

  // 反鋸齒
  {
    const [sec, body] = section('aa', '反鋸齒');
    body.append(
      selectRow(
        '方式',
        st.antialias,
        ANTIALIAS_MODES.map((m) => [m, AA_LABEL[m]] as const),
        (v) => change(() => (st.antialias = v), true, true),
      ),
    );
    if (st.antialias === 'msaa' || st.antialias === 'auto')
      body.append(
        selectRow(
          'MSAA 取樣',
          String(st.msaaSamples),
          [
            ['2', '2 倍'],
            ['4', '4 倍'],
          ],
          (v) => change(() => (st.msaaSamples = Number(v))),
        ),
      );
    body.append(
      h(
        'div',
        'note',
        `預覽實際用的是 ${preview.postfx.resolvedAntialias}（auto：像素比 1.25 以下用 msaa，高解析度螢幕用 fxaa；開了環境光遮蔽時 msaa 改用 fxaa）`,
      ),
    );
    root.append(sec);
  }
  root.scrollTop = scroll;

  /** 一組有開關的效果 */
  function groupSection(
    id: 'bloom' | 'ao' | 'dof' | 'film' | 'vignette' | 'color' | 'lut',
    title: string,
    note: string,
    rows: (() => HTMLElement)[],
  ): void {
    const g = st[id] as { enabled: boolean };
    const [sec, body] = section(id, title, {
      note,
      toggle: () => g.enabled,
      onToggle: (on) => change(() => (g.enabled = on), true, true),
      reset: () =>
        change(
          () => {
            const enabled = g.enabled;
            Object.assign(st[id], structuredClone(DEF[id]), { enabled });
            if (id === 'dof') st.dof.focusOn = null;
          },
          true,
          true,
        ),
    });
    for (const r of rows) body.append(r());
    root.append(sec);
  }
}

function colorField(
  group: 'color',
  key: 'tint' | 'splitShadows' | 'splitHighlights',
  label: string,
  title: string,
): HTMLElement {
  const target = s()[group];
  return colorRow(label, hexText(target[key]), (hex, done) => change(() => (target[key] = hex), done), {
    def: hexText(DEF[group][key]),
    title,
  });
}

const TONE_LABEL: Record<ToneMappingName, string> = {
  none: 'none（不壓縮）',
  linear: 'linear（線性）',
  reinhard: 'reinhard（柔和）',
  cineon: 'cineon（底片）',
  aces: 'aces（電影感，預設）',
  agx: 'agx（自然、亮部不偏色）',
  neutral: 'neutral（顏色最準）',
};
const AA_LABEL: Record<(typeof ANTIALIAS_MODES)[number], string> = {
  auto: 'auto（依螢幕自動選）',
  none: 'none（不處理）',
  msaa: 'msaa（品質好，高解析度螢幕很貴）',
  fxaa: 'fxaa（最便宜，邊緣略糊）',
  smaa: 'smaa（比 fxaa 銳利）',
};

// ───────── 自訂效果 ─────────

/** 效果的 uniform：名稱 → 種類與預設值 */
type UniformSpec = Record<string, { kind: 'number' | 'boolean' | 'color' | 'vector'; value: unknown }>;
const uniformCache = new Map<string, UniformSpec>();

/** 內建效果（EffectPresets）的 uniform */
function presetUniforms(name: string): UniformSpec | null {
  const make = (EffectPresets as Record<string, (() => { uniforms?: Record<string, unknown> }) | undefined>)[name];
  if (!make) return null;
  const out: UniformSpec = {};
  for (const [k, v] of Object.entries(make().uniforms ?? {})) {
    const kind = uniformKind(v);
    if (kind)
      out[k] = {
        kind,
        value:
          kind === 'color'
            ? `#${(v as { getHexString(): string }).getHexString()}`
            : kind === 'vector'
              ? (v as { toArray(): number[] }).toArray()
              : v,
      };
  }
  return out;
}
function uniformKind(v: unknown): UniformSpec[string]['kind'] | null {
  if (typeof v === 'number') return 'number';
  if (typeof v === 'boolean') return 'boolean';
  if (v && typeof v === 'object' && (v as { isColor?: boolean }).isColor) return 'color';
  if (v && typeof v === 'object' && typeof (v as { toArray?: unknown }).toArray === 'function' && 'x' in v)
    return 'vector';
  return null;
}

/** 節點圖效果的參數（Parameter、Color Parameter 節點） */
async function graphUniforms(path: string): Promise<UniformSpec> {
  const hit = uniformCache.get(path);
  if (hit) return hit;
  const res = await fetch(path, { cache: 'no-store' });
  const data = (await res.json()) as { graph?: unknown };
  const out: UniformSpec = {};
  for (const p of shaderGraphParams(normalizeShaderGraph(data.graph)))
    out[p.name] = { kind: p.kind === 'color' ? 'color' : 'number', value: p.value };
  out.uMouse = { kind: 'vector', value: [0.5, 0.5] };
  uniformCache.set(path, out);
  return out;
}

function effectsSection(): HTMLElement {
  const st = s();
  const [sec, body] = section('effects', '自訂效果', { note: '全螢幕效果，依順序套用' });
  st.effects.forEach((e, i) => body.append(effectItem(e, i)));
  if (!st.effects.length)
    body.append(
      h('div', 'hint', '沒有自訂效果。內建的有色差、像素化、雨落窗…；也可以用著色器編輯器做（Effect Output）。'),
    );
  const add = h('select');
  const first = h('option', '', '＋ 加入效果…');
  first.value = '';
  add.append(first);
  const builtin = h('optgroup');
  builtin.label = '內建（EffectPresets）';
  for (const name of Object.keys(EffectPresets)) {
    const o = h('option', '', name);
    o.value = `name:${name}`;
    builtin.append(o);
  }
  add.append(builtin);
  if (effectGraphs.length) {
    const graphs = h('optgroup');
    graphs.label = '專案的節點圖（public/shaders）';
    for (const g of effectGraphs) {
      const o = h('option', '', g.name);
      o.value = `graph:${g.path}`;
      graphs.append(o);
    }
    add.append(graphs);
  }
  add.addEventListener('change', () => {
    const v = add.value;
    if (!v) return;
    const effect: PostFxEffect = v.startsWith('name:') ? v.slice(5) : { graph: v.slice(6) };
    change(() => st.effects.push(effect), true, true);
  });
  const row = h('div', 'row wide');
  row.append(h('label', '', '加入'), add);
  body.append(row);
  return sec;
}

function effectItem(e: PostFxEffect, i: number): HTMLElement {
  const st = s();
  const obj = typeof e === 'string' ? { name: e } : e;
  const box = h('div', 'fx-item');
  const head = h('div', 'fx-head');
  const on = h('input');
  on.type = 'checkbox';
  on.checked = obj.enabled !== false;
  on.title = '暫時不套用';
  on.addEventListener('change', () =>
    change(() => (st.effects[i] = { ...asObj(i), enabled: on.checked ? undefined : false }), true, true),
  );
  const label = obj.graph ? `${obj.graph.split('/').pop()}` : (obj.name ?? '');
  const n = h('span', 'n', label);
  n.title = obj.graph ? `節點圖：${obj.graph}` : `內建效果：${obj.name}`;
  const stage = h('select');
  for (const [v, t] of [
    ['display', '色調映射後'],
    ['scene', '色調映射前'],
  ]) {
    const o = h('option', '', t);
    o.value = v;
    stage.append(o);
  }
  stage.value = obj.stage ?? 'display';
  stage.title = 'display：畫面上的顏色（預設）；scene：色調映射前（線性、高動態範圍）';
  stage.addEventListener('change', () =>
    change(() => (st.effects[i] = { ...asObj(i), stage: stage.value === 'scene' ? 'scene' : undefined }), true, true),
  );
  const up = h('button', '', '↑');
  up.disabled = i === 0;
  up.addEventListener('click', () => change(() => st.effects.splice(i - 1, 0, ...st.effects.splice(i, 1)), true, true));
  const down = h('button', '', '↓');
  down.disabled = i === st.effects.length - 1;
  down.addEventListener('click', () =>
    change(() => st.effects.splice(i + 1, 0, ...st.effects.splice(i, 1)), true, true),
  );
  const del = h('button', 'danger', '✕');
  del.title = '移除';
  del.addEventListener('click', () => change(() => st.effects.splice(i, 1), true, true));
  head.append(on, n, stage, up, down, del);
  if (obj.graph) {
    const open = h('button', '', '編輯');
    open.title = '在著色器編輯器打開這個節點圖';
    open.addEventListener('click', () =>
      window.open(
        `/shader-editor.html?file=${encodeURIComponent(obj.graph!.replace(/^shaders\//, ''))}`,
        'hero-shader-editor',
      ),
    );
    head.insertBefore(open, del);
  }
  box.append(head);
  const params = h('div');
  box.append(params);
  const fill = (spec: UniformSpec | null) => {
    if (!spec) return;
    for (const [key, u] of Object.entries(spec)) {
      const cur = obj.uniforms?.[key] ?? u.value;
      const set = (v: unknown, done: boolean) =>
        change(() => {
          const o = asObj(i);
          st.effects[i] = { ...o, uniforms: { ...(o.uniforms ?? {}), [key]: v } };
        }, done);
      if (u.kind === 'number') {
        const d = u.value as number;
        const max = d === 0 ? 1 : Math.abs(d) * 4;
        params.append(sliderRow(key, cur as number, { min: d < 0 ? -max : 0, max, step: max / 500, def: d }, set));
      } else if (u.kind === 'boolean') params.append(checkRow(key, Boolean(cur), (v) => set(v, true)));
      else if (u.kind === 'color') params.append(colorRow(key, hexText(cur), set, { def: hexText(u.value) }));
      else if (u.kind === 'vector') {
        const arr = (Array.isArray(cur) ? cur : (u.value as number[])) as number[];
        const row = h('div', 'row wide');
        const inputs = h('div');
        inputs.style.cssText = 'display:flex;gap:4px';
        arr.forEach((v, j) => {
          const x = h('input');
          x.type = 'number';
          x.step = '0.01';
          x.value = String(v);
          x.addEventListener('change', () => {
            const next = [...arr];
            next[j] = Number(x.value);
            set(next, true);
          });
          inputs.append(x);
        });
        row.append(h('label', '', key), inputs);
        params.append(row);
      }
    }
  };
  if (obj.graph)
    void graphUniforms(obj.graph).then(fill, () => params.append(h('div', 'note warn', '讀不到這個節點圖')));
  else fill(presetUniforms(obj.name ?? ''));
  return box;
}
function asObj(i: number): Exclude<PostFxEffect, string> {
  const e = s().effects[i];
  return typeof e === 'string' ? { name: e } : { ...e };
}

// ───────── LUT ─────────

async function refreshLuts(): Promise<void> {
  try {
    luts = await listLuts();
  } catch {
    luts = [];
  }
}

$<HTMLInputElement>('lutInput').addEventListener('change', async (ev) => {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  try {
    const flip = (document.getElementById('lutFlip') as HTMLInputElement | null)?.checked ?? false;
    const lut = await readLutFile(file, flip);
    const name = await showPrompt(
      `匯入 ${file.name}（${lut.size}×${lut.size}×${lut.size}）：存成`,
      lutFileNameOf(file.name) ?? 'lut.lut.png',
      {
        ok: '匯入',
        validate: (v) => (lutFileNameOf(v) ? null : '只能用英數字、-、_'),
      },
    );
    if (name === null) return;
    await storeLut(lutFileNameOf(name)!, lut);
  } catch (error) {
    toast(`匯入 LUT 失敗：${(error as Error).message}`, true);
  }
});

/** 存成 public/postfx/luts/<名稱>，並換成用它 */
async function storeLut(name: string, lut: LutData): Promise<void> {
  if (
    luts.some((l) => l.name === name) &&
    !(await showConfirm(`已經有 ${name}，要覆蓋嗎？`, { ok: '覆蓋', danger: true }))
  )
    return;
  await writeLut(name, await lutToPng(lut));
  const src = `postfx/luts/${name}`;
  preview.postfx.setLut(src, lut);
  setCachedLut(src, lut);
  await refreshLuts();
  change(
    () => {
      st0().lut = { enabled: true, src, intensity: 1 };
    },
    true,
    true,
  );
  toast(`已存成 public/${src}`);
}
const st0 = () => doc.settings;

/** 目前用的 LUT 的內容（有開、載入得到時） */
async function currentLut(): Promise<{ data: LutData; intensity: number } | null> {
  const l = doc.settings.lut;
  if (!l.enabled || !l.src) return null;
  const data = cachedLut(l.src) ?? (await loadLut(l.src));
  return { data, intensity: l.intensity };
}

async function bakeLut(): Promise<void> {
  try {
    const lut = bakeGradeToLut(doc.settings.color, 32, await currentLut());
    const name = await showPrompt('把目前的調色存成 LUT：名稱', `${suggestName()}-grade`, {
      ok: '烘焙',
      validate: (v) => (lutFileNameOf(v) ? null : '只能用英數字、-、_'),
    });
    if (name === null) return;
    const resetGrade = await showConfirm('要把調色歸零嗎？（顏色改由 LUT 決定，不然會套兩次）', {
      ok: '歸零',
      cancel: '保留調色',
    });
    await storeLut(lutFileNameOf(name)!, lut);
    if (resetGrade)
      change(
        () => {
          const enabled = doc.settings.color.enabled;
          doc.settings.color = { ...structuredClone(DEF.color), enabled };
        },
        true,
        true,
      );
  } catch (error) {
    toast(`烘焙失敗：${(error as Error).message}`, true);
  }
}

async function exportLut(kind: 'cube' | 'png'): Promise<void> {
  try {
    const lut = bakeGradeToLut(doc.settings.color, 32, await currentLut());
    const base = suggestName();
    if (kind === 'cube') download(`${base}.cube`, stringifyCube(lut, doc.name || base));
    else download(`${base}.lut.png`, new Blob([(await lutToPng(lut)) as BlobPart], { type: 'image/png' }));
  } catch (error) {
    toast(`匯出失敗：${(error as Error).message}`, true);
  }
}

// ───────── 預覽畫面 ─────────

/** 網址指定的場景（從 3D 場景編輯器打開） */
const params = new URLSearchParams(location.search);
const urlScene = params.get('scene');

function renderSourceSelect(): void {
  const sel = $<HTMLSelectElement>('sourceSelect');
  const cur = preview.current;
  sel.textContent = '';
  const add = (value: string, text: string, parent: HTMLElement = sel) => {
    const o = h('option', '', text);
    o.value = value;
    parent.append(o);
  };
  add('chart', '預覽：內建測試場景');
  if (scenes.length) {
    const g = h('optgroup');
    g.label = '專案的場景';
    for (const sc of scenes) add(sc.path, sc.path.replace(/^scenes\//, ''), g);
    sel.append(g);
  }
  if (cur.kind === 'image') add('image-current', `圖片：${cur.name}`);
  add('image', '圖片（截圖）…');
  sel.value = cur.kind === 'chart' ? 'chart' : cur.kind === 'scene' ? cur.path : 'image-current';
  $('lightSelect').hidden = cur.kind !== 'chart';
}

async function setSource(value: string, remember = true): Promise<void> {
  try {
    if (value === 'chart') preview.showChart();
    else if (value === 'image') return void $<HTMLInputElement>('imageInput').click();
    else if (value !== 'image-current') {
      const warnings = await preview.showScene(value);
      // 模型是非同步載入的：等一下再看有沒有東西
      setTimeout(() => {
        const cur = preview.current;
        if (cur.kind === 'scene' && cur.path === value && preview.meshCount() === 0)
          toast(
            `${value} 裡沒有模型（可能是遊戲用程式產生的），畫面會是空的。\n可以用上面的「連到遊戲」→「即時套用」直接在遊戲裡看效果`,
          );
      }, 2000);
      if (warnings.length)
        toast(`場景 ${value}：\n${warnings.slice(0, 4).join('\n')}${warnings.length > 4 ? '\n…' : ''}`);
    }
    if (remember) storage.set(`${KEY}/source`, value);
  } catch (error) {
    toast(`載入預覽畫面失敗：${(error as Error).message}`, true);
  }
  renderSourceSelect();
  updateEnvNote();
  renderParams();
}

$<HTMLInputElement>('imageInput').addEventListener('change', async (ev) => {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return renderSourceSelect();
  try {
    await preview.showImage(file, file.name);
    toast('圖片模式：截圖已經是畫面上的顏色，色調映射當作 none、曝光 1；沒有深度，環境光遮蔽與景深不顯示');
  } catch (error) {
    toast(`讀取圖片失敗：${(error as Error).message}`, true);
  }
  renderSourceSelect();
  updateEnvNote();
});

function updateEnvNote(): void {
  $('envNote').hidden = !preview.environmentOn;
  // 預設檔帶光線時「燈光」選單沒有作用（測試場景用預設檔的光線）
  const select = $<HTMLSelectElement>('lightSelect');
  select.disabled = preview.usesPresetEnvironment;
  select.title = preview.usesPresetEnvironment
    ? '這個預設檔帶光線（外觀預設檔）：預覽用它的光線'
    : '測試場景的光線：自己的燈光，或真實光影（天空、太陽）的時段';
}

// ───────── 比較、對焦、示波器 ─────────

let comparing = storage.get(`${KEY}/compare`) === '1';
/** 比較時左邊的預設檔（空字串：原始畫面，用後製外掛的 compare） */
let compareWith = '';
function setCompare(on: boolean): void {
  comparing = on;
  storage.set(`${KEY}/compare`, on ? '1' : '0');
  // 和預設檔比較（A／B）：右邊照常畫，左邊蓋一張那個預設檔的截圖
  preview.setCompare(on && !compareWith ? 'split' : 'off');
  $('compareBtn').classList.toggle('on', on);
  $('splitHandle').hidden = !on;
  $('beforeBadge').hidden = !on;
  $('afterBadge').hidden = !on;
  $('beforeBadge').textContent = compareWith ? shortNameOf(compareWith) : '原始';
  $('afterBadge').textContent = fileName ? shortNameOf(fileName) : '編輯中';
  $('abImage').hidden = !(on && compareWith);
  abKey = '';
  placeHandle();
  if (on && compareWith) void captureAB();
}
function placeHandle(): void {
  const pos = preview.postfx.compare.position;
  $('splitHandle').style.left = `${pos * 100}%`;
  $('abImage').style.clipPath = `inset(0 ${(1 - pos) * 100}% 0 0)`;
}
{
  const handle = $('splitHandle');
  let drag = false;
  handle.addEventListener('pointerdown', (e) => {
    drag = true;
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const rect = $('viewWrap').getBoundingClientRect();
    const pos = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    if (compareWith) preview.postfx.compare.position = pos;
    else preview.setCompare('split', pos);
    placeHandle();
  });
  handle.addEventListener('pointerup', () => {
    drag = false;
  });
}

function renderCompareWith(): void {
  const sel = $<HTMLSelectElement>('compareWith');
  sel.textContent = '';
  const o = h('option', '', '左邊：原始畫面');
  o.value = '';
  sel.append(o);
  for (const f of files) {
    if (f.name === fileName) continue;
    const x = h('option', '', `左邊：${shortNameOf(f.name)}`);
    x.value = f.name;
    sel.append(x);
  }
  if (compareWith && !files.some((f) => f.name === compareWith && f.name !== fileName)) compareWith = '';
  sel.value = compareWith;
}
$('compareWith').addEventListener('change', () => {
  compareWith = $<HTMLSelectElement>('compareWith').value;
  setCompare(true);
});

/** A／B 截圖的攝影機與畫面大小（變了就重拍） */
let abKey = '';
let abSeen = '';
let abBusy = false;
const abViewKey = () => {
  const r = $('view').getBoundingClientRect();
  return `${JSON.stringify(preview.view)}|${Math.round(r.width)}x${Math.round(r.height)}|${preview.current.kind}`;
};
/** 拍一張左邊預設檔的畫面（暫時換成那個預設，畫幾幀後換回來） */
async function captureAB(): Promise<void> {
  if (abBusy || !comparing || !compareWith) return;
  abBusy = true;
  try {
    const key = abViewKey();
    const file = await readPresetFile(compareWith);
    const rect = $('view').getBoundingClientRect();
    preview.setSettings(presetSettings(file, defaultPostFxSettings()));
    // 效果組合換了要建管線、編譯：多等幾幀
    for (let i = 0; i < 3; i++) await preview.capture(4);
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const shot = await preview.capture(Math.round(rect.width * ratio), Math.round(rect.height * ratio));
    pushPreview();
    const c = $<HTMLCanvasElement>('abImage');
    c.width = shot.width;
    c.height = shot.height;
    c.getContext('2d')!.drawImage(shot, 0, 0);
    abKey = key;
  } catch (error) {
    toast(`比較的預設檔讀不到：${(error as Error).message}`, true);
  } finally {
    abBusy = false;
  }
}
// 攝影機停下來（兩次檢查之間沒動）而且和拍照時不同：重拍
setInterval(() => {
  if (!comparing || !compareWith || abBusy) return;
  const key = abViewKey();
  if (key !== abKey && key === abSeen) void captureAB();
  abSeen = key;
}, 350);

let picking = false;
function setPicking(on: boolean): void {
  picking = on;
  $('view').classList.toggle('picking', on);
  renderParams();
}
$('view').addEventListener('click', (e) => {
  if (!picking) return;
  const rect = $('view').getBoundingClientRect();
  const d = preview.distanceAt(e.clientX - rect.left, e.clientY - rect.top);
  setPicking(false);
  if (d === null) return void toast('沒點到東西');
  change(
    () => {
      doc.settings.dof.focus = Number(d.toPrecision(3));
      doc.settings.dof.enabled = true;
    },
    true,
    true,
  );
  toast(`對焦距離 ${d.toFixed(2)} 公尺`);
});

let scope: ScopeKind | 'off' = (storage.get(`${KEY}/scope`) as ScopeKind | 'off' | null) ?? 'off';
let scopeBusy = false;
async function scopeTick(): Promise<void> {
  if (scope === 'off' || scopeBusy || document.hidden) return;
  scopeBusy = true;
  try {
    const c = await preview.capture(256, 144);
    const img = c.getContext('2d')!.getImageData(0, 0, c.width, c.height);
    const stats = drawScope($<HTMLCanvasElement>('scope'), img, scope, {
      bg: cssColor('--panel2'),
      grid: cssColor('--line'),
    });
    const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
    const info = $('scopeInfo');
    info.textContent = '';
    const hi = h('div', stats.clipHigh > 0.02 ? 'warn' : '', `過曝（白）：${pct(stats.clipHigh)}`);
    const lo = h('div', stats.clipLow > 0.02 ? 'warn' : '', `死黑（黑）：${pct(stats.clipLow)}`);
    info.append(
      hi,
      lo,
      h('div', 'hint', scope === 'histogram' ? '左暗右亮；紅綠藍各一條' : '橫軸是畫面左右，縱軸是亮度'),
    );
  } finally {
    scopeBusy = false;
  }
}
function setScope(kind: ScopeKind | 'off'): void {
  scope = kind;
  storage.set(`${KEY}/scope`, kind);
  $<HTMLSelectElement>('scopeSelect').value = kind;
  $('scopeBar').hidden = kind === 'off';
}
setInterval(() => void scopeTick(), 250);

// 狀態列：FPS、這一幀的繪製時間、效果清單
setInterval(() => {
  const names = preview.postfx.passNames.filter((n) => n !== 'render' && n !== 'output' && n !== 'compare');
  $('stats').textContent = `${preview.fps.toFixed(0)} FPS · 繪製 ${preview.drawMs.toFixed(1)} ms（CPU）`;
  const costly: string[] = [];
  if (names.includes('ao')) costly.push('環境光遮蔽');
  if (names.includes('dof')) costly.push('景深');
  if (preview.postfx.resolvedAntialias === 'msaa' && preview.render.pixelRatio > 1.25) costly.push('高解析度的 MSAA');
  $('overlay').textContent =
    `效果：${names.length ? names.join(' → ') : '（沒有，直接繪製）'}${costly.length ? `\n較耗效能：${costly.join('、')}` : ''}`;
}, 500);

// ───────── 漸變預覽 ─────────

function renderBlendFrom(): void {
  const sel = $<HTMLSelectElement>('blendFrom');
  const keep = sel.value;
  sel.textContent = '';
  const o = h('option', '', '從：預設值（沒有效果）');
  o.value = '';
  sel.append(o);
  for (const f of files) {
    if (f.name === fileName) continue;
    const x = h('option', '', `從：${shortNameOf(f.name)}`);
    x.value = f.name;
    sel.append(x);
  }
  sel.value = [...sel.options].some((x) => x.value === keep) ? keep : '';
}

let blending = false;
$('blendBtn').addEventListener('click', async () => {
  if (blending) return;
  blending = true;
  try {
    const from = $<HTMLSelectElement>('blendFrom').value;
    const start = from ? presetSettings(await readPresetFile(from), defaultPostFxSettings()) : defaultPostFxSettings();
    const duration = Math.max(0.1, Number($<HTMLInputElement>('blendSec').value) || 1.5);
    preview.setSettings(start);
    await new Promise((r) => setTimeout(r, 400));
    // 和遊戲一樣用 postfx.apply 漸變（會先預先編譯會用到的效果組合）
    await preview.postfx.apply(
      { format: POSTFX_FORMAT, version: POSTFX_VERSION, settings: settingsDiff(doc.settings) },
      { duration, base: 'defaults' },
    );
    await new Promise((r) => setTimeout(r, 600));
  } catch (error) {
    toast(`漸變預覽失敗：${(error as Error).message}`, true);
  } finally {
    blending = false;
    pushPreview();
  }
});

// ───────── 在遊戲裡使用 ─────────

function showUsage(): void {
  const box = $('usageBox');
  box.textContent = '';
  const close = h('button', 'ghost close', '✕');
  close.addEventListener('click', () => (box.hidden = true));
  const url = fileName ? presetUrlOf(fileName) : 'postfx/<名稱>.postfx.json（先存檔）';
  const code = (text: string) => {
    const c = h('code', '', text);
    c.title = '點一下複製';
    c.style.cursor = 'copy';
    c.addEventListener('click', () => {
      void navigator.clipboard.writeText(text);
      toast('已複製');
    });
    return c;
  };
  box.append(
    close,
    h('b', '', '在遊戲程式裡切換（慢慢漸變過去）'),
    code(`await postfx.apply('${url}', { duration: 1.5 });`),
    h('b', '', '場景檔：載入場景時套用（同一個節點上再寫的欄位會覆寫檔案的值）'),
    code(`<Settings>\n  <postfx src="${url}"/>\n</Settings>`),
    h('b', '', '先預先編譯（第一次切換不頓）'),
    code(`await postfx.prewarmPresets(['${url}']);`),
    h('b', '', '一塊範圍（攝影機進去時套用；例如水下）'),
    code(`<PostFxVolume preset="${url}" shape="box" size="20 6 20" blend="2"/>`),
  );
  if (doc.base === 'current') box.append(h('div', 'hint', '這個預設是「疊加」：只改寫在檔案裡的欄位'));
  box.hidden = false;
}

// ───────── 連到遊戲 ─────────

function renderGames(): void {
  const sel = $<HTMLSelectElement>('gameSelect');
  const keep = sel.value;
  sel.textContent = '';
  const none = h('option', '', game.games.size ? '連到遊戲：選一個分頁' : '連到遊戲：沒有開著的遊戲');
  none.value = '';
  sel.append(none);
  for (const g of game.games.values()) {
    const o = h('option', '', `${g.title || g.url}${g.preset ? `（${g.preset.split('/').pop()}）` : ''}`);
    o.value = g.id;
    sel.append(o);
  }
  sel.value = game.games.has(keep) ? keep : '';
  const has = sel.value !== '';
  $<HTMLButtonElement>('gameGetBtn').disabled = !has;
  $<HTMLButtonElement>('gameLiveBtn').disabled = !has;
  $('gameLiveBtn').classList.toggle('on', game.liveId !== null && game.liveId === sel.value);
}
game.onChange = renderGames;
$('gameSelect').addEventListener('change', () => {
  if (game.liveId && game.liveId !== $<HTMLSelectElement>('gameSelect').value) game.stopLive();
  renderGames();
});
$('gameSelect').addEventListener('focus', () => game.refresh());
$('gameGetBtn').addEventListener('click', async () => {
  const id = $<HTMLSelectElement>('gameSelect').value;
  if (!id) return;
  try {
    const r = await game.get(id);
    change(
      () => {
        doc.settings = fullSettings(r.settings);
        // 遊戲開著真實光影時連光線一起讀進來（外觀預設檔）；沒開時保留預設檔原本的光線
        if (r.environment) doc.environment = r.environment;
      },
      true,
      true,
    );
    toast(`已讀進遊戲目前的設定${r.preset ? `（遊戲正在用 ${r.preset}）` : ''}`);
  } catch (error) {
    toast((error as Error).message, true);
  }
});
$('gameLiveBtn').addEventListener('click', () => {
  const id = $<HTMLSelectElement>('gameSelect').value;
  if (!id) return;
  if (game.liveId === id) {
    game.stopLive();
    toast('停止即時套用：遊戲恢復原本的設定');
  } else {
    game.startLive(id, settingsDiff(doc.settings), doc.environment);
    toast('即時套用中：編輯器的每個修改都會馬上出現在遊戲裡');
  }
  renderGames();
});

// ───────── 工具列、鍵盤 ─────────

$('fileSelect').addEventListener('change', () => {
  const v = $<HTMLSelectElement>('fileSelect').value;
  if (v) void openFile(v);
});
$('newBtn').addEventListener('click', () => void newFile());
$('dupBtn').addEventListener('click', () => void duplicate());
$('renameBtn').addEventListener('click', () => void rename());
$('deleteBtn').addEventListener('click', () => void remove());
$('saveBtn').addEventListener('click', () => void save());
$('undoBtn').addEventListener('click', undo);
$('redoBtn').addEventListener('click', redo);
$('usageBtn').addEventListener('click', () => ($('usageBox').hidden ? showUsage() : ($('usageBox').hidden = true)));
$('sourceSelect').addEventListener('change', () => void setSource($<HTMLSelectElement>('sourceSelect').value));
$('lightSelect').addEventListener('change', () => {
  const v = $<HTMLSelectElement>('lightSelect').value as Lighting;
  preview.setLighting(v);
  storage.set(`${KEY}/lighting`, v);
  updateEnvNote();
  renderParams();
});
$('compareBtn').addEventListener('click', () => setCompare(!comparing));
$('scopeSelect').addEventListener('change', () =>
  setScope($<HTMLSelectElement>('scopeSelect').value as ScopeKind | 'off'),
);
$('ratioSelect').addEventListener('change', () => {
  const v = Number($<HTMLSelectElement>('ratioSelect').value);
  preview.setPixelRatio(v);
  storage.set(`${KEY}/ratio`, String(v));
  setTimeout(renderParams, 100);
});
$('thumbsBtn').addEventListener('click', async () => {
  for (const f of files) {
    try {
      preview.setSettings(presetSettings(await readPresetFile(f.name), defaultPostFxSettings()));
      await preview.capture(4);
      await preview.capture(4);
      const c = await preview.capture(176, 100);
      saveThumb(f.name, c.toDataURL('image/jpeg', 0.8));
    } catch {
      // 讀不到的略過
    }
  }
  pushPreview();
  renderPresetList();
});

const typing = (t: EventTarget | null) =>
  t instanceof HTMLElement &&
  (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) &&
  !(t instanceof HTMLInputElement && (t.type === 'range' || t.type === 'checkbox'));
addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === 's') {
    e.preventDefault();
    void save();
    return;
  }
  if (typing(e.target) || document.querySelector('.dlg-backdrop')) return;
  if (mod && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
  } else if (mod && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    redo();
  } else if (e.key === ' ' && !e.repeat) {
    e.preventDefault();
    preview.setBypass(true);
    $('bypassBadge').hidden = false;
  } else if (e.key.toLowerCase() === 'c' && !mod) setCompare(!comparing);
  else if (e.key === 'Escape' && picking) setPicking(false);
});
addEventListener('keyup', (e) => {
  if (e.key === ' ') {
    preview.setBypass(false);
    $('bypassBadge').hidden = true;
  }
});
addEventListener('blur', () => {
  preview.setBypass(false);
  $('bypassBadge').hidden = true;
});
addEventListener('beforeunload', (e) => {
  if (hasChanges()) e.preventDefault();
});
if (import.meta.hot) {
  // 別的地方改了預設檔（例如手動修改、3D 場景編輯器）：清單更新；正在編輯的檔案沒有修改時重新讀
  import.meta.hot.on('hero:file-changed', (data: { path: string }) => {
    if (data.path.startsWith('postfx/luts/')) return void refreshLuts().then(renderParams);
    if (!data.path.endsWith('.postfx.json')) return;
    void refreshFiles();
    const name = data.path.replace(/^postfx\//, '');
    if (name === fileName && !isDirty()) void readPresetFile(name).then((f) => load(f, name));
  });
}

// ───────── 開始 ─────────

async function start(): Promise<void> {
  setCompare(comparing);
  setScope(scope);
  const ratio = storage.get(`${KEY}/ratio`);
  if (ratio && ratio !== '0') {
    $<HTMLSelectElement>('ratioSelect').value = ratio;
    preview.setPixelRatio(Number(ratio));
  }
  const lighting = (storage.get(`${KEY}/lighting`) as Lighting | null) ?? 'studio';
  $<HTMLSelectElement>('lightSelect').value = lighting;
  preview.setLighting(lighting);
  await Promise.all([
    refreshFiles(),
    refreshLuts(),
    listEffectGraphs().then(
      (g) => (effectGraphs = g),
      () => {},
    ),
    listScenes().then(
      (sc) => (scenes = sc),
      () => {},
    ),
  ]);
  renderGames();
  const want = params.get('file') ?? storage.get(`${KEY}/last-file`);
  const source = urlScene ?? storage.get(`${KEY}/source`) ?? 'chart';
  if (source !== 'chart' && source !== 'image' && scenes.some((sc) => sc.path === source))
    await setSource(source, !urlScene);
  else renderSourceSelect();
  if (want && files.some((f) => f.name === want)) await openFile(want);
  else if (files.length) await openFile(files[0].name);
  else load({ format: POSTFX_FORMAT, version: POSTFX_VERSION, name: '中性', settings: {} }, null);
  if (params.get('file') && !files.some((f) => f.name === params.get('file')))
    toast(`找不到 ${params.get('file')}`, true);
  refreshHeader();
}
void start();

// 開發時看得到的全域變數（除錯用）
Object.assign(window, {
  postfxEditor: {
    preview,
    game,
    get doc() {
      return doc;
    },
    cloneSettings,
  },
});
