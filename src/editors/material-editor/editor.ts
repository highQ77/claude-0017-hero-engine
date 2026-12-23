/**
 * 材質編輯器：不用節點圖的 PBR 材質，存成 public/materials/<名稱>.material.json（src/render/materialFile.ts），
 * 場景與程式用材質描述 { material: 'materials/名稱.material.json' } 引用，很多物件共用同一個材質檔。
 *
 * - 左：專案裡的材質檔（縮圖、被幾個場景用到）
 * - 中：用引擎本身畫的預覽（球、方塊…或專案的模型；攝影棚、真實光影、全景圖、外觀預設檔；棋盤格背景看透明）
 * - 右：參數（依 MATERIAL_PARAMS 分組；只列出這個類型有的）。類型是節點圖時：選節點圖檔，列出它的開放參數
 *   （Parameter、Color Parameter 節點），只存改過的
 * 網址參數：?file=brick（或 brick.material.json）打開這個檔案（3D 場景編輯器的「編輯 ↗」用）。
 * ?embed=1：嵌在 3D 場景編輯器的浮動面板（iframe）裡，只顯示參數；也可以直接編輯物件自己的材質（shared/materialLive.ts）。
 * 嵌入時也可以只改某個物件的幾個參數（材質描述 { material, params }）：沒改的跟著材質檔。
 * 每次修改都用 BroadcastChannel 送出編輯中的內容：開著的 3D 場景編輯器還沒存檔就看得到。
 */
import { parsePostFxFile } from '../../postfx/postfxFile';
import type { EnvironmentSettings } from '../../render/environmentSettings';
import {
  MATERIAL_FORMAT,
  MATERIAL_PARAM_GROUPS,
  MATERIAL_PARAMS,
  MATERIAL_VERSION,
  type MaterialFile,
  type MaterialFileType,
  type MaterialParamGroup,
  type MaterialParamInfo,
  checkMaterialFile,
  cleanMaterialParams,
  materialFileFromDesc,
  materialFileToDesc,
  materialParamApplies,
  normalizeMaterialUrl,
  withMaterialOverrides,
  stringifyMaterialFile,
} from '../../render/materialFile';
import {
  type EmbedEnvelope,
  type EmbedReply,
  type EmbedRequest,
  MATERIAL_LIVE_CHANNEL,
  type MaterialLiveMessage,
} from '../shared/materialLive';
import { parseShaderGraphFile, shaderGraphKind, shaderGraphParams, type ShaderGraphParam } from '../../shaders/graph';
import { checkRow, colorRow, selectRow, sliderRow } from '../postfx-editor/controls';
import { showAlert, showConfirm, showPrompt } from '../shared/dialog';
import { h } from '../shared/dom';
import { request } from '../shared/http';
import { storage } from '../shared/storage';
import {
  type FileInfo,
  type TextureInfo,
  deleteMaterialFile,
  fileNameOf,
  importTexture,
  listLooks,
  listMaterialFiles,
  listModels,
  listPanoramas,
  listTextures,
  materialUrlOf,
  materialUsage,
  readMaterialFile,
  renameMaterialFile,
  shortNameOf,
  thumbUrl,
  writeMaterialFile,
  writeThumb,
} from './files';
import {
  BUILTIN_ENVIRONMENTS,
  MaterialPreview,
  PREVIEW_SHAPES,
  type PreviewBackground,
  type PreviewShape,
} from './preview';
import { STARTERS, type Starter } from './starters';
import { collectMaterials, exportMaterial, safeName, TextureExport } from './fromModel';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const KEY = 'hero-material-editor';
const params = new URLSearchParams(location.search);

// ───────── 狀態 ─────────

/** 正在編輯的內容（params 只有設定過的；沒寫的是預設值） */
interface Doc {
  type: MaterialFileType;
  /** 節點圖檔（type 是 shaderGraph 時） */
  shader?: string;
  params: Record<string, unknown>;
}
const docOf = (file: Pick<MaterialFile, 'type' | 'shader' | 'params'>): Doc => ({
  type: file.type,
  ...(file.shader ? { shader: file.shader } : {}),
  params: { ...file.params },
});

let doc: Doc = { type: 'standard', params: {} };
/** 只改某個物件的幾個參數（嵌入時）：doc.params 只有覆蓋的，其他的看材質檔 */
let override: { url: string; file: MaterialFile } | null = null;
/** 專案裡的節點圖材質：網址 → 開放參數（讀不懂時是錯誤） */
const graphs = new Map<string, { params: readonly ShaderGraphParam[]; error: string | null }>();
let fileName: string | null = null;
let savedText = '';
/** 存檔時的內容（按住比較用） */
let savedFile: MaterialFile | null = null;
let files: FileInfo[] = [];
let usage: Record<string, string[]> = {};
let textures: TextureInfo[] = [];
let models: { path: string }[] = [];
/** 外觀預設檔（有光線的後製預設檔）：路徑 → 光線 */
const looks = new Map<string, Partial<EnvironmentSettings>>();
let panoramas: { path: string }[] = [];
/** 材質檔的編輯器資料（預覽形狀、環境…） */
let editorMeta: Record<string, unknown> = {};
let thumbVersion = Date.now();
const collapsed = new Set<string>(
  storage.getJson<string[]>(`${KEY}/collapsed`, ['uv', 'other', 'specular', 'iridescence', 'anisotropy']),
);

const preview = new MaterialPreview($('view'));

const undoStack: string[] = [];
const redoStack: string[] = [];
let pending: string | null = null;
const snapshot = () => JSON.stringify(doc);
const restore = (text: string) => {
  doc = JSON.parse(text) as Doc;
};

/** 目前的內容寫成材質檔 */
function toFile(withEditor = true): MaterialFile {
  const full = override ? withMaterialOverrides(override.file, doc.params) : doc;
  const file: MaterialFile = {
    format: MATERIAL_FORMAT,
    version: MATERIAL_VERSION,
    ...docOf(full),
    params: cleanMaterialParams(full.type, full.params),
  };
  if (withEditor && Object.keys(editorMeta).length) file.editor = editorMeta;
  return file;
}
/** 存檔的文字（不含編輯器資料：比較有沒有改過用） */
const contentText = () => stringifyMaterialFile(toFile(false));
const isDirty = () => inline === null && (fileName === null || contentText() !== savedText);
/** 有會弄丟的修改（還沒存檔的新材質只在改過之後才算；物件自己的材質直接寫回場景，不算） */
const hasChanges = () => inline === null && (fileName === null ? undoStack.length > 0 : contentText() !== savedText);

/**
 * 修改。done 為 false 代表還在拖曳（只更新預覽，放開時才記錄復原）。
 * rebuild：要重畫參數面板（換類型、清除貼圖…）
 */
function change(fn: () => void, done = true, rebuild = false): void {
  if (pending === null) pending = snapshot();
  fn();
  pushPreview();
  if (inline) postInline(done);
  if (done) {
    const before = pending;
    pending = null;
    // 物件自己的材質：復原交給場景，這裡不記
    if (before !== snapshot() && !inline) {
      undoStack.push(before);
      if (undoStack.length > 200) undoStack.shift();
      redoStack.length = 0;
    }
    backup();
    refreshHeader();
    updateNotes();
  }
  if (rebuild) renderParams();
}

/** [n, n] 和 n 一樣（重複、法線強度） */
const plain = (v: unknown) => JSON.stringify(Array.isArray(v) && v.length === 2 && v[0] === v[1] ? v[0] : v);

/** 沒有另外設定時的值：覆蓋物件的參數時是材質檔的值，節點圖是圖裡的值，其他是預設值 */
function baseOf(key: string): unknown {
  if (override && key in override.file.params) return override.file.params[key];
  if (doc.type === 'shaderGraph') return graphs.get(doc.shader ?? '')?.params.find((p) => p.name === key)?.value;
  return MATERIAL_PARAMS.find((p) => p.key === key)?.default;
}

/** 設定一個參數（和沒設定時一樣就拿掉；undefined：拿掉、null：沒有貼圖） */
function setParam(key: string, value: unknown, done = true, rebuild = false): void {
  change(
    () => {
      if (value === undefined || plain(baseOf(key) ?? null) === plain(value)) delete doc.params[key];
      else doc.params[key] = value;
    },
    done,
    rebuild,
  );
}

/** 參數現在的值（沒寫時是預設值） */
const valueOf = (info: MaterialParamInfo): unknown =>
  info.key in doc.params ? doc.params[info.key] : baseOf(info.key);

function pushPreview(): void {
  if (comparing && savedFile) preview.setMaterial(savedFile);
  else preview.setMaterial(toFile(false));
  sendLive();
}

// ───────── 即時預覽、嵌入 ─────────

/** 嵌在 3D 場景編輯器的浮動面板裡 */
const embedded = params.get('embed') === '1' && window.parent !== window;
const live = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(MATERIAL_LIVE_CHANNEL);
/** 送過編輯中內容（和磁碟上的不同）的材質檔網址：換檔案、放棄修改、關掉時要送 revert */
let liveUrl: string | null = null;
let liveFrame = 0;
/** 直接編輯物件自己的材質（嵌入時）；null 代表編輯材質檔 */
let inline: { key: string; label: string } | null = null;
/** 從哪個物件打開這個材質檔（嵌入時；「複製一份給這個物件」用） */
let embedTarget: string | null = null;
/** 用到這個材質檔的物件（嵌入時） */
let embedUsers: string[] = [];
let inlineFrame = 0;

const postLive = (msg: MaterialLiveMessage) => live?.postMessage(msg);
function postParent(msg: EmbedReply): void {
  if (embedded) window.parent.postMessage({ heroMaterial: msg } satisfies EmbedEnvelope<EmbedReply>, location.origin);
}

/** 材質檔編輯中的內容送給其他分頁（每幀最多一次；和磁碟上一樣、也沒送過時不送） */
function sendLive(): void {
  if (!live || inline || fileName === null || liveFrame) return;
  liveFrame = requestAnimationFrame(() => {
    liveFrame = 0;
    if (inline || fileName === null) return;
    const url = materialUrlOf(fileName);
    const same = !comparing && contentText() === savedText;
    if (same && liveUrl !== url) return;
    postLive({ type: 'preview', url, file: comparing && savedFile ? savedFile : toFile(false) });
    liveUrl = same ? null : url;
  });
}

/** 編輯中的內容作廢（換檔案、放棄修改、關掉）：其他分頁回到磁碟上的版本 */
function revertLive(): void {
  cancelAnimationFrame(liveFrame);
  liveFrame = 0;
  if (liveUrl) postLive({ type: 'revert', url: liveUrl });
  liveUrl = null;
}

/** 物件自己的材質：目前的內容 → 材質描述（只有顏色時寫成 '#rrggbb'，和 3D 場景編輯器一樣） */
function inlineDesc(): unknown {
  if (override)
    return { material: override.url, ...(Object.keys(doc.params).length ? { params: { ...doc.params } } : {}) };
  const p = cleanMaterialParams(doc.type, doc.params);
  const keys = Object.keys(p);
  if (doc.type === 'standard' && keys.length === 0) return '#ffffff';
  if (doc.type === 'standard' && keys.length === 1 && typeof p.color === 'string') return p.color;
  return materialFileToDesc(toFile(false));
}

/** 物件的材質描述 → 編輯的內容；{ material, params } 是覆蓋材質檔的參數。不能編輯時丟出錯誤 */
async function readInline(
  desc: unknown,
): Promise<{ file: MaterialFile; over: { url: string; params: Record<string, unknown> } | null }> {
  const d = desc as { material?: unknown; params?: Record<string, unknown> } | null;
  if (d && typeof d === 'object' && typeof d.material === 'string') {
    const url = normalizeMaterialUrl(d.material);
    const file = override?.url === url ? override.file : await readMaterialFile(url.replace(/^materials\//, ''));
    return { file, over: { url: d.material, params: { ...d.params } } };
  }
  const file = materialFileFromDesc(desc);
  if (!file) throw new Error('這個材質的寫法不能在材質編輯器裡編輯');
  return { file, over: null };
}
let inlineToken = 0;

/** 物件自己的材質改了：送回場景（拖曳中每幀最多一次；放開時馬上送，記一步復原） */
function postInline(done: boolean): void {
  if (!inline) return;
  const key = inline.key;
  cancelAnimationFrame(inlineFrame);
  inlineFrame = 0;
  if (done) postParent({ type: 'inline-change', key, desc: inlineDesc(), done: true });
  else
    inlineFrame = requestAnimationFrame(() => {
      inlineFrame = 0;
      if (inline?.key === key) postParent({ type: 'inline-change', key, desc: inlineDesc(), done: false });
    });
}

/** 嵌入時的工具列 */
function refreshEmbedBar(): void {
  if (!embedded) return;
  const dirty = isDirty();
  $('embedName').textContent = inline
    ? override
      ? `${inline.label}（只改這個物件，其他跟著 ${shortNameOf(override.url.replace(/^\.?\/?materials\//, ''))}）`
      : `${inline.label}（這個物件自己的材質）`
    : `${fileName ? materialUrlOf(fileName) : '（沒有材質檔）'}${dirty ? ' ●' : ''}`;
  $('embedName').title = inline
    ? '修改直接寫回這個物件（場景的復原可以還原）；按「存成材質檔…」變成可以共用的材質檔'
    : '材質檔：所有用到它的物件一起改；存檔後才會寫進檔案';
  const users = $('embedUsers');
  users.hidden = inline !== null || embedUsers.length === 0;
  users.textContent = `${embedUsers.length} 個物件用到`;
  users.title = `這個場景裡用到它的物件（改了都會跟著變）：\n${embedUsers.join('\n')}`;
  $('embedSaveAsBtn').hidden = inline === null;
  $('embedCopyBtn').hidden = inline !== null || embedTarget === null || fileName === null;
  $('embedDiscardBtn').hidden = inline !== null;
  $<HTMLButtonElement>('embedDiscardBtn').disabled = !dirty || fileName === null;
  $('embedSaveBtn').hidden = inline !== null;
  $<HTMLButtonElement>('embedSaveBtn').disabled = !dirty;
  $('embedOpenBtn').hidden = inline !== null || fileName === null;
  $<HTMLButtonElement>('embedUndoBtn').disabled = inline === null && undoStack.length === 0;
  $<HTMLButtonElement>('embedRedoBtn').disabled = inline === null && redoStack.length === 0;
  postParent({ type: 'state', title: $('embedName').textContent ?? '', dirty });
}

/** 放棄材質檔沒存的修改：回到磁碟上的版本 */
function discardChanges(): void {
  if (fileName && savedFile) load(savedFile, fileName);
  storage.remove(`${KEY}/backup`);
}

/** 物件自己的材質存成材質檔，物件改用它 */
async function inlineSaveAs(): Promise<void> {
  if (!inline) return;
  const key = inline.key;
  const input = await showPrompt('存成材質檔：名稱（英數字、-、_；可以有一層資料夾）', suggestName(), {
    ok: '儲存',
    validate: validateName(),
  });
  if (input === null) return;
  const name = fileNameOf(input)!;
  const before = inline;
  inline = null;
  if (!(await saveAs(name))) {
    inline = before;
    return;
  }
  embedTarget = key;
  postParent({ type: 'assign', key, url: materialUrlOf(name) });
  refreshEmbedBar();
}

/** 材質檔複製一份給打開它的物件（不影響其他用到原本材質檔的物件） */
async function copyForTarget(): Promise<void> {
  const key = embedTarget;
  if (!key || fileName === null) return;
  const input = await showPrompt(
    '複製一份給這個物件（其他用到原本材質檔的物件不受影響）：新材質檔的名稱',
    `${shortNameOf(fileName)}-copy`,
    { ok: '複製', validate: validateName() },
  );
  if (input === null) return;
  const name = fileNameOf(input)!;
  if (!(await saveAs(name))) return;
  embedUsers = [];
  postParent({ type: 'assign', key, url: materialUrlOf(name) });
  refreshEmbedBar();
}

/** 3D 場景編輯器的要求 */
async function onEmbedRequest(req: EmbedRequest): Promise<void> {
  if (req.type === 'open-file' || req.type === 'close') inlineToken++;
  if (req.type === 'users') {
    embedUsers = req.users;
    refreshEmbedBar();
  } else if (req.type === 'open-file') {
    embedTarget = req.target;
    embedUsers = req.users;
    const wasInline = inline !== null;
    inline = null;
    if (wasInline || req.name !== fileName) {
      if (wasInline) {
        fileName = null; // openFile 遇到同名時不會重新讀
        undoStack.length = redoStack.length = 0;
      }
      await openFile(req.name);
    }
    refreshEmbedBar();
  } else if (req.type === 'open-inline') {
    if (inline?.key === req.key) return;
    if (
      hasChanges() &&
      !(await showConfirm('目前的材質檔有還沒存檔的修改，要放棄嗎？', { ok: '放棄修改', danger: true }))
    )
      return;
    const token = ++inlineToken;
    let read: Awaited<ReturnType<typeof readInline>>;
    try {
      read = await readInline(req.desc);
    } catch (error) {
      return void toast((error as Error).message, true);
    }
    if (token !== inlineToken) return; // 又開了別的
    if (hasChanges()) discardChanges();
    inline = { key: req.key, label: req.label };
    embedTarget = req.key;
    load(read.file, null, read.over);
  } else if (req.type === 'inline-update') {
    if (inline?.key !== req.key || JSON.stringify(req.desc) === JSON.stringify(inlineDesc())) return;
    const token = ++inlineToken;
    const read = await readInline(req.desc).catch(() => null);
    if (!read || token !== inlineToken || inline?.key !== req.key) return;
    override = read.over && { url: read.over.url, file: read.file };
    doc = { ...docOf(read.file), params: { ...(read.over ?? read.file).params } };
    preview.setMaterial(toFile(false));
    renderParams();
    refreshHeader();
  } else if (req.type === 'close') {
    if (hasChanges()) {
      const ok = await showConfirm(
        `${fileName ? materialUrlOf(fileName) : '這個材質'} 有還沒存檔的修改，關掉會放棄。`,
        {
          ok: '放棄修改',
          cancel: '繼續編輯',
          danger: true,
        },
      );
      if (!ok) return;
      discardChanges();
    }
    revertLive();
    inline = null;
    embedTarget = null;
    postParent({ type: 'closed' });
  }
}

if (embedded) {
  document.body.classList.add('embed');
  addEventListener('message', (e: MessageEvent) => {
    if (e.origin !== location.origin || e.source !== window.parent) return;
    const req = (e.data as Partial<EmbedEnvelope<EmbedRequest>> | null)?.heroMaterial;
    if (req && typeof req === 'object' && typeof req.type === 'string') void onEmbedRequest(req);
  });
}
// 分頁關掉：其他分頁回到磁碟上的版本
addEventListener('pagehide', () => revertLive());

function undo(): void {
  if (inline) return void postParent({ type: 'undo' });
  const prev = undoStack.pop();
  if (!prev) return;
  redoStack.push(snapshot());
  restore(prev);
  afterHistory();
}
function redo(): void {
  if (inline) return void postParent({ type: 'redo' });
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
  if (inline) return;
  clearTimeout(backupTimer);
  backupTimer = window.setTimeout(() => {
    if (isDirty()) storage.setJson(`${KEY}/backup`, { fileName, text: contentText(), time: Date.now() });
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

function refreshHeader(): void {
  const dirty = isDirty();
  $('docName').textContent = `${fileName ? materialUrlOf(fileName) : '（還沒存檔的新材質）'}${dirty ? ' ●' : ''}`;
  $('docName').title = dirty ? '有還沒存檔的修改' : '';
  $<HTMLButtonElement>('undoBtn').disabled = undoStack.length === 0;
  $<HTMLButtonElement>('redoBtn').disabled = redoStack.length === 0;
  $<HTMLButtonElement>('renameBtn').disabled = fileName === null;
  $<HTMLButtonElement>('deleteBtn').disabled = fileName === null;
  $<HTMLButtonElement>('compareBtn').disabled = savedFile === null;
  document.title = `${fileName ? shortNameOf(fileName) : '新材質'}${dirty ? ' ●' : ''} - 材質編輯器`;
  refreshEmbedBar();
}

// ───────── 檔案 ─────────

async function refreshFiles(): Promise<void> {
  try {
    [files, usage] = await Promise.all([listMaterialFiles(), materialUsage()]);
  } catch (error) {
    toast(`讀取檔案清單失敗：${(error as Error).message}`, true);
  }
  renderFileSelect();
  renderList();
}

function renderFileSelect(): void {
  const sel = $<HTMLSelectElement>('fileSelect');
  sel.textContent = '';
  if (fileName === null) {
    const o = h('option', '', '（還沒存檔的新材質）');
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

function renderList(): void {
  const list = $('mats');
  list.textContent = '';
  if (!files.length)
    list.append(
      h('div', 'hint empty', '還沒有材質檔。按「新增」從內建的起點（金屬、玻璃、布…）開始，存檔後會出現在這裡。'),
    );
  for (const f of files) {
    const card = h('div', `mat${f.name === fileName ? ' selected' : ''}`);
    const img = h('img', 'thumb');
    img.src = thumbUrl(f.name, thumbVersion);
    img.alt = '';
    img.addEventListener('error', () => img.removeAttribute('src'), { once: true });
    const name = h('div', 'm-name', shortNameOf(f.name));
    const used = usage[materialUrlOf(f.name)] ?? [];
    const small = h('small');
    if (used.length) {
      const u = h('span', 'uses', `${used.length} 個場景`);
      u.title = used.join('\n');
      small.append(u);
    } else small.textContent = '沒有場景引用';
    name.append(small);
    card.append(img, name);
    card.title = `${materialUrlOf(f.name)}\n點一下打開`;
    card.addEventListener('click', () => void openFile(f.name));
    list.append(card);
  }
}

/**
 * 換成這個材質檔的內容
 * @param over 只改某個物件的參數（file 是它引用的材質檔）
 */
function load(
  file: MaterialFile,
  name: string | null,
  over: { url: string; params: Record<string, unknown> } | null = null,
): void {
  revertLive();
  fileName = name;
  override = over && { url: over.url, file };
  doc = { ...docOf(file), params: { ...(over ?? file).params } };
  editorMeta = { ...(file.editor ?? {}) };
  savedFile = name === null ? null : { ...file, params: cleanMaterialParams(file.type, file.params) };
  savedText = name === null ? '' : contentText();
  undoStack.length = redoStack.length = 0;
  pending = null;
  preview.releaseTextures();
  pushPreview();
  renderParams();
  refreshHeader();
  renderFileSelect();
  renderList();
  applyPreviewMeta();
}

/** 打開材質檔（有沒存的修改時先問） */
async function openFile(name: string): Promise<void> {
  if (name === fileName) return;
  if (hasChanges() && !(await showConfirm('目前的修改還沒存檔，要放棄嗎？', { ok: '放棄修改', danger: true }))) {
    renderFileSelect();
    return;
  }
  try {
    const file = await readMaterialFile(name);
    load(file, name);
    // 有自動備份（上次沒存就關掉）時問要不要恢復
    const b = storage.getJson<{ fileName: string | null; text: string } | null>(`${KEY}/backup`, null);
    if (b && b.fileName === name && b.text !== savedText) {
      if (await showConfirm(`${name} 有上次沒存檔的修改（自動備份），要恢復嗎？`, { ok: '恢復' })) {
        const restored = JSON.parse(b.text) as MaterialFile;
        undoStack.push(snapshot());
        doc = docOf(restored);
        afterHistory();
      } else storage.remove(`${KEY}/backup`);
    }
    storage.set(`${KEY}/last-file`, name);
  } catch (error) {
    toast(`打開 ${name} 失敗：${(error as Error).message}`, true);
  }
}

function suggestName(): string {
  let i = 1;
  let n = 'material';
  while (files.some((f) => f.name === `${n}.material.json`)) n = `material-${++i}`;
  return n;
}

const validateName =
  (allow: string | null = null) =>
  (v: string) =>
    fileNameOf(v)
      ? fileNameOf(v) !== allow && files.some((f) => f.name === fileNameOf(v))
        ? '已經有這個名稱了'
        : null
      : '只能用英數字、-、_（可以放在一層資料夾裡：metal/gold）';

async function save(): Promise<void> {
  let name = fileName;
  if (name === null) {
    const input = await showPrompt('材質檔的名稱（英數字、-、_；可以有一層資料夾，例如 metal/gold）', suggestName(), {
      ok: '儲存',
      validate: validateName(),
    });
    if (input === null) return;
    name = fileNameOf(input)!;
  }
  await saveAs(name);
}

async function saveAs(name: string): Promise<boolean> {
  const errors = checkMaterialFile(toFile());
  if (errors.length) {
    await showAlert(`不能存檔：\n${errors.join('\n')}`);
    return false;
  }
  editorMeta = { ...editorMeta, ...previewMeta() };
  try {
    const file = toFile();
    await writeMaterialFile(name, file);
    // 存到別的名稱（複製、另存）：原本的檔案沒存的預覽作廢；存回同一個：磁碟上已經是這個內容
    if (liveUrl !== materialUrlOf(name)) revertLive();
    liveUrl = null;
    // 覆蓋的參數存成新的材質檔：之後編輯的是那個檔案
    override = null;
    doc = docOf(file);
    fileName = name;
    savedText = contentText();
    savedFile = toFile(false);
    storage.remove(`${KEY}/backup`);
    storage.set(`${KEY}/last-file`, name);
    toast(`已存檔：public/materials/${name}`);
    await refreshFiles();
    refreshHeader();
    void captureThumb(name);
    return true;
  } catch (error) {
    toast(`存檔失敗：${(error as Error).message}`, true);
    return false;
  }
}

async function newFile(): Promise<void> {
  if (hasChanges() && !(await showConfirm('目前的修改還沒存檔，要放棄嗎？', { ok: '放棄修改', danger: true }))) return;
  const s = await pickStarter();
  if (!s) return;
  load({ format: MATERIAL_FORMAT, version: MATERIAL_VERSION, ...docOf(s) }, null);
  toast(`從「${s.name}」開始；按「儲存」取名字存檔`);
}

/**
 * 從模型匯出材質：選模型 → 勾選裡面的材質 → 存成 materials/<模型>/<材質>.material.json，
 * 模型裡的貼圖存到 public/textures/<模型>/（同名的覆蓋，重新匯出會更新）
 */
async function importFromModel(): Promise<void> {
  if (hasChanges() && !(await showConfirm('目前的修改還沒存檔，要放棄嗎？', { ok: '放棄修改', danger: true }))) return;
  if (!models.length) return void toast('專案的 public/ 裡沒有 .glb／.gltf 模型', true);
  const picked = await pickModelMaterials();
  if (!picked) return;
  const { url, folder, names } = picked;
  const loaded = await preview.loadModel(url);
  const textures = new TextureExport(async (file, png) => importTexture(`${folder}/${file}`, png, true));
  const saved: string[] = [];
  const failed: string[] = [];
  try {
    const infos = collectMaterials(loaded.scene).filter((i) => names.includes(i.name));
    for (const info of infos) {
      try {
        const file = await exportMaterial(info.material, textures);
        file.editor = { shape: 'model', model: url, target: info.name || '*' };
        let base = `${folder}/${safeName(info.name)}`;
        for (let i = 2; saved.includes(`${base}.material.json`); i++) base = `${folder}/${safeName(info.name)}-${i}`;
        const name = `${base}.material.json`;
        await writeMaterialFile(name, file);
        saved.push(name);
      } catch (error) {
        failed.push(`${info.name || '（沒有名稱）'}：${(error as Error).message}`);
      }
    }
  } finally {
    loaded.release();
  }
  await refreshFiles();
  if (saved.length) await thumbsFor(saved);
  if (saved.length) {
    fileName = null; // 讓 openFile 一定重新讀
    await openFile(saved[0]);
  }
  const lines = [
    saved.length ? `匯出了 ${saved.length} 個材質到 materials/${folder}/` : '沒有匯出任何材質',
    ...(textures.skipped.length
      ? [`這些貼圖讀不到圖片（例如 KTX2 壓縮貼圖），沒有存：${textures.skipped.join('、')}`]
      : []),
    ...failed,
  ];
  if (failed.length || textures.skipped.length) await showAlert(lines.join('\n'));
  else toast(`${lines[0]}；在 3D 場景編輯器把材質檔拖到模型上，或在模型元件的「換材質」選，就能換掉模型裡的材質`);
}

/** 從模型匯出：選模型、勾材質、資料夾名稱 */
function pickModelMaterials(): Promise<{ url: string; folder: string; names: string[] } | null> {
  return new Promise((resolve) => {
    const back = h('div', 'dlg-backdrop');
    const box = h('div', 'dlg');
    box.style.width = 'min(520px, 94vw)';
    box.append(h('div', 'dlg-title', '從模型匯出材質'));
    const modelSel = h('select') as HTMLSelectElement;
    for (const m of models) {
      const o = h('option', '', m.path) as HTMLOptionElement;
      o.value = m.path;
      modelSel.append(o);
    }
    modelSel.value = view.shape === 'model' && view.model ? view.model : models[0].path;
    const folderInput = h('input') as HTMLInputElement;
    const list = h('div', 'export-list');
    const note = h('div', 'hint', '');
    const row = (label: string, el: HTMLElement) => {
      const r = h('label', 'dlg-row');
      r.append(h('span', '', label), el);
      return r;
    };
    box.append(
      row('模型', modelSel),
      row('存到', folderInput),
      h('div', 'hint', '材質檔存到 materials/<資料夾>/，模型裡的貼圖存到 textures/<資料夾>/（同名的檔案會覆蓋）'),
      list,
      note,
    );
    const actions = h('div', 'dlg-actions');
    const cancel = h('button', '', '取消');
    const ok = h('button', 'primary', '匯出') as HTMLButtonElement;
    actions.append(cancel, ok);
    box.append(actions);
    back.append(box);
    document.body.append(back);
    let checks: { name: string; box: HTMLInputElement }[] = [];
    let token = 0;
    const load = async () => {
      const my = ++token;
      const url = modelSel.value;
      folderInput.value = safeName(url.replace(/^.*\//, '').replace(/\.(glb|gltf)$/i, ''), 'model');
      list.replaceChildren(h('div', 'hint', '讀取模型中…'));
      ok.disabled = true;
      try {
        const loaded = await preview.loadModel(url);
        const infos = collectMaterials(loaded.scene);
        loaded.release();
        if (my !== token) return;
        checks = [];
        list.replaceChildren(
          ...infos.map((i) => {
            const r = h('label', 'export-row');
            const c = h('input') as HTMLInputElement;
            c.type = 'checkbox';
            c.checked = i.supported;
            c.disabled = !i.supported;
            checks.push({ name: i.name, box: c });
            r.append(
              c,
              h('b', '', i.name || '（沒有名稱）'),
              h('span', 'hint', i.supported ? `${i.meshes} 個網格` : `${i.material.type}：不能匯出`),
            );
            return r;
          }),
        );
        if (!infos.length) list.replaceChildren(h('div', 'hint', '這個模型裡沒有材質'));
        ok.disabled = !infos.some((i) => i.supported);
      } catch (error) {
        if (my === token) list.replaceChildren(h('div', 'hint error', `讀不到模型：${(error as Error).message}`));
      }
    };
    const done = (v: { url: string; folder: string; names: string[] } | null) => {
      token++;
      back.remove();
      resolve(v);
    };
    modelSel.addEventListener('change', () => void load());
    cancel.addEventListener('click', () => done(null));
    ok.addEventListener('click', () => {
      const folder = folderInput.value.trim();
      if (!/^[A-Za-z0-9_-]+$/.test(folder)) {
        note.textContent = '資料夾名稱只能用英數字、-、_';
        return;
      }
      const names = checks.filter((c) => c.box.checked).map((c) => c.name);
      if (!names.length) {
        note.textContent = '至少勾一個材質';
        return;
      }
      done({ url: modelSel.value, folder, names });
    });
    back.addEventListener('click', (e) => {
      if (e.target === back) done(null);
    });
    void load();
  });
}

/** 選起點的對話框 */
function pickStarter(): Promise<Starter | null> {
  return new Promise((resolve) => {
    const back = h('div', 'dlg-backdrop');
    const box = h('div', 'dlg');
    box.style.width = 'min(640px, 94vw)';
    box.append(h('div', 'dlg-title', '新增材質：從哪裡開始？'));
    const grid = h('div', 'starters');
    const done = (v: Starter | null) => {
      back.remove();
      resolve(v);
    };
    const graphStarters = [...graphs].map(
      ([url, g]): Starter => ({
        id: graphName(url),
        name: `節點圖：${graphName(url)}`,
        desc: g.params.length ? `可以調：${g.params.map((p) => p.name).join('、')}` : '沒有開放的參數',
        type: 'shaderGraph',
        shader: url,
        params: {},
      }),
    );
    for (const s of [...STARTERS, ...graphStarters]) {
      const b = h('button');
      const sw = h('span', 'sw');
      const color = String(s.params.color ?? (s.params.transmission ? '#d8ecf5' : '#ffffff'));
      const glow = s.params.emissive ? String(s.params.emissive) : null;
      sw.style.background = glow ? glow : color;
      b.append(sw, h('b', '', s.name), h('span', 'hint', s.desc));
      b.title = `${s.type}：${JSON.stringify(s.params)}`;
      b.addEventListener('click', () => done(s));
      grid.append(b);
    }
    box.append(grid);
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

async function duplicate(): Promise<void> {
  const base = fileName ? shortNameOf(fileName) : suggestName();
  const input = await showPrompt('複製成新的材質檔：名稱', `${base}-copy`, { ok: '複製', validate: validateName() });
  if (input === null) return;
  await saveAs(fileNameOf(input)!);
}

async function rename(): Promise<void> {
  if (fileName === null) return void toast('還沒存檔，先按「儲存」', true);
  const from = fileName;
  const input = await showPrompt('新的名稱（英數字、-、_；可以有一層資料夾）', shortNameOf(from), {
    ok: '改名',
    validate: validateName(from),
  });
  if (input === null || fileNameOf(input) === from) return;
  const to = fileNameOf(input)!;
  try {
    const affected = await renameMaterialFile(from, to, true);
    if (
      affected.length &&
      !(await showConfirm(`這些場景、預製物件引用了它，會一起改成新的路徑：\n${affected.join('\n')}`, { ok: '改名' }))
    )
      return;
    await renameMaterialFile(from, to);
    fileName = to;
    storage.set(`${KEY}/last-file`, to);
    toast(`已改名為 ${to}${affected.length ? `（改了 ${affected.length} 個檔案的引用）` : ''}`);
    await refreshFiles();
    refreshHeader();
  } catch (error) {
    toast(`改名失敗：${(error as Error).message}`, true);
  }
}

async function remove(): Promise<void> {
  if (fileName === null) return;
  const used = usage[materialUrlOf(fileName)] ?? [];
  const msg = used.length
    ? `${fileName} 被這些場景用到，刪除後那些物件會顯示成洋紅色：\n${used.join('\n')}\n\n確定要刪除嗎？`
    : `確定要刪除 ${fileName} 嗎？`;
  if (!(await showConfirm(msg, { ok: '刪除', danger: true }))) return;
  try {
    await deleteMaterialFile(fileName);
    toast(`已刪除 ${fileName}`);
    fileName = null;
    savedFile = null;
    await refreshFiles();
    if (files.length) await openFile(files[0].name);
    else load({ format: MATERIAL_FORMAT, version: MATERIAL_VERSION, type: 'standard', params: {} }, null);
  } catch (error) {
    toast(`刪除失敗：${(error as Error).message}`, true);
  }
}

// ───────── 縮圖 ─────────

async function captureThumb(name: string): Promise<void> {
  // 嵌入時預覽關著（暫停）：畫縮圖時暫時恢復
  const paused = preview.paused;
  if (paused) preview.setPaused(false);
  try {
    await drawThumb(name);
  } finally {
    if (paused && embedded && !embedPreview) preview.setPaused(true);
  }
}

async function drawThumb(name: string): Promise<void> {
  // 等兩幀：參數剛換過，第一幀可能還在建立管線、載入貼圖
  await preview.texturesLoaded();
  await preview.capture(4);
  await new Promise((r) => setTimeout(r, 150));
  await preview.capture(4);
  const c = await preview.capture(128);
  try {
    await writeThumb(name, c.toDataURL('image/png'));
    thumbVersion = Date.now();
    renderList();
  } catch {
    // 縮圖存不了不影響存檔
  }
}

async function refreshAllThumbs(): Promise<void> {
  await thumbsFor(files.map((f) => f.name));
}

/** 依序重畫這些材質檔的縮圖（用目前的形狀與環境） */
async function thumbsFor(names: readonly string[]): Promise<void> {
  const btn = $<HTMLButtonElement>('thumbsBtn');
  btn.disabled = true;
  try {
    for (const name of names) {
      try {
        const file = await readMaterialFile(name);
        preview.setMaterial(file);
        await preview.texturesLoaded();
        await new Promise((r) => setTimeout(r, 300));
        await preview.capture(4);
        const c = await preview.capture(128);
        await writeThumb(name, c.toDataURL('image/png'));
      } catch {
        // 讀不到的略過
      }
    }
  } finally {
    btn.disabled = false;
    thumbVersion = Date.now();
    pushPreview();
    renderList();
  }
}

// ───────── 預覽的設定（形狀、環境、背景） ─────────

interface PreviewMeta {
  shape: PreviewShape;
  model: string;
  target: string;
  environment: string;
  background: PreviewBackground;
  floor: boolean;
  light: number;
}

const prefs = (): PreviewMeta => ({
  shape: 'sphere',
  model: '',
  target: '*',
  environment: 'studio',
  background: 'sky',
  floor: true,
  light: 0,
  ...storage.getJson<Partial<PreviewMeta>>(`${KEY}/preview`, {}),
});
let view: PreviewMeta = prefs();

/** 存進材質檔 editor 欄位的預覽設定 */
const previewMeta = (): Record<string, unknown> => ({
  shape: view.shape,
  ...(view.shape === 'model' ? { model: view.model, target: view.target } : {}),
  environment: view.environment,
  ...(view.background !== 'sky' ? { background: view.background } : {}),
});

/** 打開材質檔時用它記下的預覽設定 */
function applyPreviewMeta(): void {
  const m = editorMeta as Partial<PreviewMeta>;
  const next = { ...view };
  if (typeof m.shape === 'string' && PREVIEW_SHAPES.some(([s]) => s === m.shape)) next.shape = m.shape;
  if (typeof m.model === 'string') next.model = m.model;
  if (typeof m.target === 'string') next.target = m.target;
  if (typeof m.environment === 'string' && envOptions().some(([v]) => v === m.environment))
    next.environment = m.environment;
  if (m.background === 'sky' || m.background === 'dark' || m.background === 'checker') next.background = m.background;
  setView(next);
}

function envOptions(): [string, string][] {
  return [
    ...Object.entries(BUILTIN_ENVIRONMENTS).map(([k, e]): [string, string] => [k, `環境：${e.label}`]),
    ...panoramas.map((p): [string, string] => [`hdr:${p.path}`, `全景圖：${p.path.split('/').pop()}`]),
    ...[...looks.keys()].map((p): [string, string] => [
      `look:${p}`,
      `外觀：${p
        .split('/')
        .pop()
        ?.replace(/\.postfx\.json$/, '')}`,
    ]),
  ];
}

function envOf(key: string): Partial<EnvironmentSettings> {
  if (key.startsWith('hdr:')) return { skyMode: 'hdr', hdr: key.slice(4), sun: 2, exposure: 0.6 };
  if (key.startsWith('look:')) return looks.get(key.slice(5)) ?? BUILTIN_ENVIRONMENTS.studio.env;
  return (BUILTIN_ENVIRONMENTS[key] ?? BUILTIN_ENVIRONMENTS.studio).env;
}

function setView(next: PreviewMeta): void {
  const prev = view;
  view = next;
  storage.setJson(`${KEY}/preview`, view);
  if (prev.shape !== next.shape || prev.model !== next.model || prev.target !== next.target || !shapeApplied) {
    if (next.shape === 'model' && !next.model && models.length) next.model = models[0].path;
    preview.setShape(next.shape, next.model, next.target);
    shapeApplied = true;
  }
  if (prev.environment !== next.environment || !envApplied) {
    preview.setEnvironment(envOf(next.environment));
    envApplied = true;
  }
  preview.setBackground(next.background);
  preview.setFloor(next.floor);
  preview.setLightAngle(next.light);
  renderViewControls();
}
let shapeApplied = false;
let envApplied = false;

function fillSelect(sel: HTMLSelectElement, options: readonly (readonly [string, string])[], value: string): void {
  sel.textContent = '';
  for (const [v, text] of options) {
    const o = h('option', '', text);
    o.value = v;
    sel.append(o);
  }
  sel.value = value;
}

function renderViewControls(): void {
  fillSelect($<HTMLSelectElement>('shapeSelect'), PREVIEW_SHAPES, view.shape);
  const modelSel = $<HTMLSelectElement>('modelSelect');
  modelSel.hidden = view.shape !== 'model';
  fillSelect(
    modelSel,
    models.length ? models.map((m) => [m.path, m.path] as const) : [['', '（專案裡沒有 .glb／.gltf）'] as const],
    view.model,
  );
  const targetSel = $<HTMLSelectElement>('targetSelect');
  const names = preview.modelMaterialNames;
  targetSel.hidden = view.shape !== 'model' || names.length < 2;
  fillSelect(targetSel, [['*', '套到全部的材質'], ...names.map((n) => [n, `只套到「${n}」`] as const)], view.target);
  fillSelect($<HTMLSelectElement>('envSelect'), envOptions(), view.environment);
  $<HTMLSelectElement>('bgSelect').value = view.background;
  $<HTMLInputElement>('floorCheck').checked = view.floor;
  const light = $<HTMLInputElement>('lightAngle');
  light.value = String(view.light);
  light.style.setProperty('--fill', `${(view.light / 360) * 100}%`);
}

preview.onModelReady = (_names, error) => {
  if (error) toast(`模型載入失敗：${error}`, true);
  renderViewControls();
};

// ───────── 參數面板 ─────────

/** 依目前的參數顯示的提醒（不用整個重畫） */
const notes: (() => void)[] = [];
function updateNotes(): void {
  for (const n of notes) n();
}

function renderParams(): void {
  const root = $('params');
  const scroll = root.scrollTop;
  root.textContent = '';
  notes.length = 0;

  if (override) root.append(overrideNote());
  else root.append(typeSection());

  if (doc.type === 'shaderGraph') root.append(graphSection());
  else
    for (const [group, title] of MATERIAL_PARAM_GROUPS) {
      const list = MATERIAL_PARAMS.filter((p) => p.group === group && materialParamApplies(doc.type, p));
      if (list.length) root.append(section(group, title, list));
    }
  if (doc.type === 'standard') {
    const note = h('div', 'hint', 'physical 才有：清漆、透射（玻璃、水）、光澤（布）、薄膜干涉、高光、各向異性。');
    note.style.margin = '10px 0';
    root.append(note);
  }
  const errors = checkMaterialFile(toFile());
  if (errors.length) root.append(h('div', 'errors', errors.join('\n')));
  root.scrollTop = scroll;
  updateNotes();
}

/** 類型：standard、physical、basic、toon、節點圖 */
function typeSection(): HTMLElement {
  const sec = h('div', 'sec');
  sec.append(h('div', 'sec-head', '類型'));
  const row = h('div', 'type-row');
  const button = (type: MaterialFileType, title: string, desc: string) => {
    const b = h('button', doc.type === type ? 'on' : '');
    b.dataset.type = type;
    b.append(h('b', '', title), h('span', '', desc));
    b.addEventListener('click', () => setType(type));
    row.append(b);
  };
  button('standard', 'standard', '一般的 PBR：大部分的東西用它就好');
  button('physical', 'physical', '多了清漆、透射（玻璃）、光澤（布）、薄膜干涉；比較貴');
  button('basic', 'basic', '不受光照：顏色就是看到的顏色');
  button('toon', 'toon', '卡通：明暗一階一階的');
  button('shaderGraph', '節點圖', '著色器編輯器的節點圖，只改開放的參數');
  sec.append(row);
  return sec;
}

/** 換類型：新的類型沒有的參數拿掉（可以復原） */
function setType(type: MaterialFileType): void {
  if (doc.type === type) return;
  const first = [...graphs].find(([, g]) => !g.error)?.[0];
  if (type === 'shaderGraph' && !first)
    return void toast('專案裡沒有節點圖材質：先在著色器編輯器做一個，存檔後再回來選', true);
  const graph = type === 'shaderGraph' || doc.type === 'shaderGraph';
  const dropped = Object.keys(doc.params).filter((k) => {
    const info = MATERIAL_PARAMS.find((p) => p.key === k);
    return graph || !info || !materialParamApplies(type, info);
  });
  change(
    () => {
      const params = { ...doc.params };
      for (const k of dropped) delete params[k];
      doc = { type, ...(type === 'shaderGraph' ? { shader: first } : {}), params };
    },
    true,
    true,
  );
  if (dropped.length) toast(`${type} 沒有這些參數，已經拿掉：${dropped.join('、')}（可以復原）`);
}

/** 只改這個物件時，最上面的說明 */
function overrideNote(): HTMLElement {
  const box = h('div', 'override-note');
  const n = Object.keys(doc.params).length;
  box.append(
    h('b', '', '只改這個物件'),
    h('div', 'hint', `改過的參數（${n} 項）只影響這個物件，其他的跟著 ${override!.url}。`),
  );
  const clear = h('button', '', '全部跟著材質檔');
  clear.id = 'clearOverrides';
  clear.title = '拿掉這個物件改過的參數（可以復原）';
  clear.disabled = n === 0;
  clear.addEventListener('click', () => change(() => (doc.params = {}), true, true));
  box.append(clear);
  return box;
}

const graphName = (url: string) => url.replace(/^shaders\//, '').replace(/\.shader\.json$/, '');

/** 節點圖的實例：選節點圖、開放的參數 */
function graphSection(): HTMLElement {
  const sec = h('div', 'sec');
  const url = doc.shader ?? '';
  const graph = graphs.get(url);
  sec.append(h('div', 'sec-head', '節點圖'));
  const body = h('div', 'sec-body');
  sec.append(body);
  if (!override) {
    const options = [...graphs.keys()].map((u) => [u, graphName(u)] as const);
    if (!graph) options.unshift([url, `${graphName(url)}（找不到）`]);
    body.append(
      selectRow('節點圖檔', url, options, (u) =>
        change(
          () => {
            doc.shader = u;
          },
          true,
          true,
        ),
      ),
    );
  }
  const open = h('button', '', '在著色器編輯器打開 ↗');
  open.addEventListener('click', () =>
    window.open(`/shader-editor.html?file=${encodeURIComponent(graphName(url))}`, 'hero-shader-editor'),
  );
  body.append(open);
  if (graph?.error) body.append(h('div', 'errors', graph.error));
  for (const p of graph?.params ?? []) {
    const def = baseOf(p.name);
    const v = doc.params[p.name] ?? def;
    if (p.kind === 'color') {
      body.append(
        colorRow(p.name, String(v), (hex, done) => setParam(p.name, hex, done), {
          def: String(def),
          title: '節點圖的 Color Parameter',
        }),
      );
      continue;
    }
    // 節點圖沒有寫範圍：依預設值與現在的值決定（數字框可以輸入超過的）
    const reach = Math.max(1, Math.abs(Number(def)) * 2, Math.abs(Number(v)));
    body.append(
      sliderRow(
        p.name,
        Number(v),
        {
          min: Number(def) < 0 || Number(v) < 0 ? -reach : 0,
          max: reach,
          step: reach > 20 ? 0.1 : 0.01,
          def: Number(def),
          title: '節點圖的 Parameter',
        },
        (n, done) => setParam(p.name, n, done),
      ),
    );
  }
  if (graph && !graph.error && !graph.params.length)
    body.append(
      h(
        'div',
        'hint',
        '這個節點圖沒有開放的參數：在著色器編輯器加 Parameter 或 Color Parameter 節點，存檔後會出現在這裡。',
      ),
    );
  const unknown =
    graph && !graph.error ? Object.keys(doc.params).filter((k) => !graph.params.some((p) => p.name === k)) : [];
  if (unknown.length) {
    const clear = h('button', '', '清掉');
    clear.addEventListener('click', () =>
      change(
        () => {
          for (const k of unknown) delete doc.params[k];
        },
        true,
        true,
      ),
    );
    body.append(h('div', 'note warn', `節點圖裡已經沒有這些參數：${unknown.join('、')}`), clear);
  }
  return sec;
}

function section(group: MaterialParamGroup, title: string, list: readonly MaterialParamInfo[]): HTMLElement {
  const sec = h('div', `sec${collapsed.has(group) ? ' collapsed' : ''}`);
  const head = h('div', 'sec-head');
  const changed = list.filter((p) => p.key in doc.params).length;
  const t = h('span', 't', title);
  if (changed) t.append(h('small', '', `${changed} 項`));
  const reset = h('button', '', '重設');
  reset.title = '這一組的參數全部回到預設值';
  reset.disabled = changed === 0;
  reset.addEventListener('click', (e) => {
    e.stopPropagation();
    change(
      () => {
        for (const p of list) delete doc.params[p.key];
      },
      true,
      true,
    );
  });
  head.append(h('span', 'chev', '▼'), t, reset);
  head.addEventListener('click', () => {
    sec.classList.toggle('collapsed');
    if (sec.classList.contains('collapsed')) collapsed.add(group);
    else collapsed.delete(group);
    storage.setJson(`${KEY}/collapsed`, [...collapsed]);
  });
  const body = h('div', 'sec-body');
  for (const info of list) {
    const el = control(info);
    // 只改這個物件時，標出改過的參數
    if (override && info.key in doc.params) el.querySelector('label')?.classList.add('changed');
    body.append(el);
    const note = noteFor(info);
    if (note) body.append(note);
  }
  sec.append(head, body);
  return sec;
}

const fmt = (v: number) => String(Number(v.toFixed(4)));

function control(info: MaterialParamInfo): HTMLElement {
  const v = valueOf(info);
  const title = info.hint ?? '';
  const base = baseOf(info.key);
  switch (info.kind) {
    case 'number': {
      if (info.angle) {
        const deg = (x: number) => (x * 180) / Math.PI;
        return sliderRow(
          info.label,
          deg(Number(v)),
          {
            min: deg(info.min ?? -Math.PI),
            max: deg(info.max ?? Math.PI),
            step: 1,
            def: deg(Number(base)),
            title,
          },
          (d, done) => setParam(info.key, (d * Math.PI) / 180, done),
        );
      }
      const max = info.softMax ?? info.max ?? 1;
      return sliderRow(
        info.label,
        Number(v),
        { min: info.min ?? 0, max, step: info.step, def: Number(base), title },
        (n, done) => setParam(info.key, clamp(info, n), done),
      );
    }
    case 'color':
      return colorRow(info.label, String(v), (hex, done) => setParam(info.key, hex, done), {
        def: String(base),
        title,
      });
    case 'bool':
      return checkRow(info.label, Boolean(v), (b) => setParam(info.key, b, true, info.key === 'transparent'), title);
    case 'choice':
      return selectRow(info.label, String(v), info.options ?? [], (s) => setParam(info.key, s), title);
    case 'texture':
      return textureRow(info, typeof v === 'string' ? v : null);
    case 'vec2':
      return vec2Row(info, v);
    case 'scale2':
      return scaleRow(info, v);
  }
}

const clamp = (info: MaterialParamInfo, n: number) =>
  Math.min(info.max ?? Number.POSITIVE_INFINITY, Math.max(info.min ?? Number.NEGATIVE_INFINITY, n));

/** [x, y]：兩個數字框（重複可以寫一個數字） */
function vec2Row(info: MaterialParamInfo, v: unknown): HTMLElement {
  const row = h('div', 'row wide');
  const lab = h('label', '', info.label);
  lab.title = info.hint ?? '';
  lab.classList.toggle('changed', info.key in doc.params);
  const pair = h('div', 'pair');
  const cur = (): [number, number] => {
    const x = valueOf(info);
    return typeof x === 'number' ? [x, x] : Array.isArray(x) ? [Number(x[0]), Number(x[1])] : [0, 0];
  };
  const [a, b] = typeof v === 'number' ? [v, v] : (v as [number, number]);
  const inputs = [a, b].map((n, i) => {
    const input = h('input');
    input.type = 'number';
    input.step = String(info.step ?? 0.1);
    if (info.min !== undefined) input.min = String(info.min);
    if (info.max !== undefined) input.max = String(info.max);
    input.value = fmt(n);
    input.addEventListener('change', () => {
      const num = Number(input.value);
      if (!Number.isFinite(num)) return;
      const next = cur();
      next[i] = clamp(info, num);
      setParam(info.key, next, true, true);
    });
    return input;
  });
  pair.append(
    h('span', '', info.key === 'iridescenceThicknessRange' ? '最薄' : '橫'),
    inputs[0],
    h('span', '', info.key === 'iridescenceThicknessRange' ? '最厚' : '縱'),
    inputs[1],
  );
  if (info.key in doc.params) {
    const reset = h('button', '', '重設');
    reset.style.cssText = 'font-size:11px;padding:1px 7px;height:auto';
    reset.addEventListener('click', () => setParam(info.key, undefined, true, true));
    pair.append(reset);
  }
  row.append(lab, pair);
  return row;
}

/** 法線強度：滑桿＋「反轉綠色通道」（DirectX 格式的法線貼圖） */
function scaleRow(info: MaterialParamInfo, v: unknown): HTMLElement {
  const wrap = h('div');
  const [x, y] = typeof v === 'number' ? [v, v] : Array.isArray(v) ? [Number(v[0]), Number(v[1])] : [1, 1];
  const flipped = Math.sign(y) !== Math.sign(x) && y !== 0;
  const write = (strength: number, flip: boolean) => (flip ? [strength, -strength] : strength);
  let strength = x;
  let flip = flipped;
  wrap.append(
    sliderRow(
      info.label,
      x,
      {
        min: Math.max(0, info.min ?? 0),
        max: info.softMax ?? 2,
        step: info.step,
        def: Number([baseOf(info.key)].flat()[0]),
        title: info.hint,
      },
      (n, done) => {
        strength = n;
        setParam(info.key, write(n, flip), done);
      },
    ),
    checkRow(
      '反轉綠色',
      flipped,
      (b) => {
        flip = b;
        setParam(info.key, write(strength, b));
      },
      'DirectX 格式的法線貼圖（凹凸看起來相反時打開）；three.js 與 glTF 用 OpenGL 格式',
    ),
  );
  return wrap;
}

/** 貼圖槽：縮圖、選單（專案裡的圖片）、匯入、清除；可以把圖片檔拖進來 */
function textureRow(info: MaterialParamInfo, value: string | null): HTMLElement {
  const row = h('div', 'row wide tex-row');
  const lab = h('label', '', info.label);
  lab.title = info.hint ?? '';
  lab.classList.toggle('changed', info.key in doc.params);
  const box = h('div', 'tex');
  const thumb = h('div', 'tthumb');
  if (value) thumb.style.backgroundImage = `url("${value}")`;
  thumb.title = value ?? '沒有貼圖';
  const sel = h('select');
  const opts: [string, string][] = [['', '（沒有）'], ...textures.map((t): [string, string] => [t.path, t.path])];
  if (value && !textures.some((t) => t.path === value)) opts.push([value, `${value}（找不到）`]);
  fillSelect(sel, opts, value ?? '');
  for (const o of sel.options) {
    const t = textures.find((x) => x.path === o.value);
    if (t?.width) o.title = `${t.width}×${t.height}`;
  }
  sel.addEventListener('change', () => setParam(info.key, sel.value || null, true, true));
  const imp = h('button', '', '匯入…');
  imp.title = '從電腦選一張圖片，複製到 public/textures/ 並放進這個欄位（也可以直接把圖片檔拖到這一列）';
  imp.addEventListener('click', () => pickImage((path) => setParam(info.key, path, true, true)));
  box.append(thumb, sel, imp);
  if (value) {
    const clear = h('button', '', '✕');
    clear.title = '拿掉這張貼圖';
    clear.addEventListener('click', () => setParam(info.key, null, true, true));
    box.append(clear);
  }
  row.append(lab, box);
  row.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    row.classList.add('dragover');
  });
  row.addEventListener('dragleave', () => row.classList.remove('dragover'));
  row.addEventListener('drop', (e) => {
    row.classList.remove('dragover');
    const file = e.dataTransfer?.files[0];
    if (!file) return;
    e.preventDefault();
    e.stopPropagation();
    void importImage(file).then((path) => path && setParam(info.key, path, true, true));
  });
  return row;
}

/** 參數下面的提醒（例如不透明度要配合半透明） */
function noteFor(info: MaterialParamInfo): HTMLElement | null {
  const make = (check: () => string | null, warn = true) => {
    const el = h('div', `note${warn ? ' warn' : ''}`);
    const update = () => {
      const text = check();
      el.hidden = !text;
      el.textContent = text ?? '';
    };
    notes.push(update);
    return el;
  };
  const p = (k: string) => valueOf(MATERIAL_PARAMS.find((x) => x.key === k)!);
  switch (info.key) {
    case 'opacity':
      return make(() => (Number(p('opacity')) < 1 && !p('transparent') ? '要打開「半透明」不透明度才有作用' : null));
    case 'alphaMap':
      return make(() =>
        p('alphaMap') && !p('transparent') && !Number(p('alphaTest')) ? '透明貼圖要配合「半透明」或「鏤空門檻」' : null,
      );
    case 'emissiveIntensity':
      return make(() =>
        p('emissive') === '#000000' && Number(p('emissiveIntensity')) !== 1 ? '發光顏色是黑色時強度沒有作用' : null,
      );
    case 'transmission':
      return make(() =>
        Number(p('transmission')) > 0 && p('transparent') ? '玻璃用透射就好，通常不用再打開「半透明」' : null,
      );
    case 'sheen':
      return make(() =>
        Number(p('sheen')) > 0 && p('sheenColor') === '#000000' ? '光澤顏色是黑色，看不到光澤' : null,
      );
    case 'repeat':
      return make(
        () =>
          MATERIAL_PARAMS.some((x) => x.kind === 'texture' && valueOf(x))
            ? null
            : '重複、位移、旋轉套用在這個材質的所有貼圖上（現在沒有貼圖）',
        false,
      );
    default:
      return null;
  }
}

// ───────── 匯入圖片 ─────────

let pickCallback: ((path: string) => void) | null = null;
function pickImage(then: (path: string) => void): void {
  pickCallback = then;
  const input = $<HTMLInputElement>('imageInput');
  input.value = '';
  input.click();
}
$('imageInput').addEventListener('change', () => {
  const file = $<HTMLInputElement>('imageInput').files?.[0];
  const then = pickCallback;
  pickCallback = null;
  if (file && then) void importImage(file).then((path) => path && then(path));
});

/** 匯入圖片到 public/textures/；同名時問要不要覆蓋；回傳遊戲裡的路徑（取消時 null） */
async function importImage(file: File): Promise<string | null> {
  if (!/\.(png|jpe?g|webp|avif|gif)$/i.test(file.name)) {
    toast(`「${file.name}」不是可以當貼圖的圖片（.png、.jpg、.webp、.avif、.gif）`, true);
    return null;
  }
  const name = file.name
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^-+/, '');
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    let path: string;
    try {
      path = await importTexture(name, bytes);
    } catch (error) {
      if (!/已經有/.test((error as Error).message)) throw error;
      if (!(await showConfirm(`public/textures/${name} 已經有了，要覆蓋嗎？`, { ok: '覆蓋', danger: true }))) {
        return textures.some((t) => t.path === `textures/${name}`) ? `textures/${name}` : null;
      }
      path = await importTexture(name, bytes, true);
    }
    textures = await listTextures().catch(() => textures);
    toast(`已匯入 ${path}`);
    return path;
  } catch (error) {
    toast(`匯入失敗：${(error as Error).message}`, true);
    return null;
  }
}

// 圖片拖到預覽畫面：當作顏色貼圖
const viewEl = $('view');
viewEl.addEventListener('dragover', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  viewEl.classList.add('dragover');
});
viewEl.addEventListener('dragleave', () => viewEl.classList.remove('dragover'));
viewEl.addEventListener('drop', (e) => {
  viewEl.classList.remove('dragover');
  const file = e.dataTransfer?.files[0];
  if (!file) return;
  e.preventDefault();
  void importImage(file).then((path) => path && setParam('map', path, true, true));
});

// ───────── 在遊戲裡使用 ─────────

/** 「只改幾個參數」的範例 */
function exampleOverride(): string {
  const p = graphs.get(doc.shader ?? '')?.params[0];
  if (doc.type !== 'shaderGraph') return "color: '#cc3322'";
  return p ? `${p.name}: ${p.kind === 'color' ? "'#cc3322'" : 0.5}` : '…';
}

function showUsage(): void {
  const box = $('usageBox');
  box.textContent = '';
  const close = h('button', 'close ghost', '✕');
  close.addEventListener('click', () => (box.hidden = true));
  const url = fileName ? materialUrlOf(fileName) : 'materials/名稱.material.json';
  const used = fileName ? (usage[url] ?? []) : [];
  box.append(
    close,
    h('b', '', '在遊戲裡使用'),
    h('div', '', '場景檔（3D 場景編輯器：網格的材質選「材質檔」）'),
    h('code', '', `<MeshRenderer>\n  <geometry box="1"/>\n  <material material="${url}"/>\n</MeshRenderer>`),
    h('div', '', '程式'),
    h(
      'code',
      '',
      `spawn.mesh(world, { geometry: { sphere: 1 }, material: { material: '${url}' } });\n\n// 先下載（場景檔用到的會自動先下載）\nawait loadMaterialFile('${url}');`,
    ),
    h('div', '', '想在程式裡拿來改：'),
    h(
      'code',
      '',
      `const desc = materialFileToDesc(await loadMaterialFile('${url}'));\n// → { ${doc.type}: ${doc.type === 'shaderGraph' ? `'${doc.shader}', params: { … }` : '{ … }'} }`,
    ),
    h('div', '', '某個物件只改幾個參數，其他的跟著材質檔：'),
    h('code', '', `{ material: '${url}', params: { ${exampleOverride()} } }`),
    h(
      'div',
      'hint',
      used.length ? `用到它的場景：${used.join('、')}` : fileName ? '還沒有場景用到它。' : '先存檔才能在遊戲裡引用。',
    ),
  );
  box.hidden = false;
}

// ───────── 按住比較 ─────────

let comparing = false;
function setComparing(on: boolean): void {
  if (on && !savedFile) return;
  comparing = on;
  $('compareBadge').hidden = !on;
  pushPreview();
}

// ───────── 工具列、鍵盤 ─────────

$('fileSelect').addEventListener('change', () => {
  const v = $<HTMLSelectElement>('fileSelect').value;
  if (v) void openFile(v);
});
$('newBtn').addEventListener('click', () => void newFile());
$('fromModelBtn').addEventListener('click', () => void importFromModel());
// 嵌入時的工具列
let embedPreview = storage.get(`${KEY}/embed-preview`) === '1';
function setEmbedPreview(on: boolean): void {
  embedPreview = on;
  storage.set(`${KEY}/embed-preview`, on ? '1' : '0');
  $<HTMLInputElement>('embedPreviewCheck').checked = on;
  document.body.classList.toggle('embed-preview', on);
  preview.setPaused(!on);
}
if (embedded) setEmbedPreview(embedPreview);
$('embedPreviewCheck').addEventListener('change', () =>
  setEmbedPreview($<HTMLInputElement>('embedPreviewCheck').checked),
);
$('embedUndoBtn').addEventListener('click', undo);
$('embedRedoBtn').addEventListener('click', redo);
$('embedSaveBtn').addEventListener('click', () => void save());
$('embedSaveAsBtn').addEventListener('click', () => void inlineSaveAs());
$('embedCopyBtn').addEventListener('click', () => void copyForTarget());
$('embedDiscardBtn').addEventListener('click', async () => {
  if (await showConfirm('放棄還沒存檔的修改，回到磁碟上的版本？', { ok: '放棄修改', danger: true })) discardChanges();
});
$('embedOpenBtn').addEventListener('click', () => {
  if (fileName)
    window.open(`/material-editor.html?file=${encodeURIComponent(shortNameOf(fileName))}`, 'hero-material-editor');
});
$('dupBtn').addEventListener('click', () => void duplicate());
$('renameBtn').addEventListener('click', () => void rename());
$('deleteBtn').addEventListener('click', () => void remove());
$('saveBtn').addEventListener('click', () => void save());
$('undoBtn').addEventListener('click', undo);
$('redoBtn').addEventListener('click', redo);
$('usageBtn').addEventListener('click', () => ($('usageBox').hidden ? showUsage() : ($('usageBox').hidden = true)));
$('thumbsBtn').addEventListener('click', () => void refreshAllThumbs());
$('shapeSelect').addEventListener('change', () =>
  setView({ ...view, shape: $<HTMLSelectElement>('shapeSelect').value as PreviewShape }),
);
$('modelSelect').addEventListener('change', () =>
  setView({ ...view, model: $<HTMLSelectElement>('modelSelect').value, target: '*' }),
);
$('targetSelect').addEventListener('change', () =>
  setView({ ...view, target: $<HTMLSelectElement>('targetSelect').value }),
);
$('envSelect').addEventListener('change', () =>
  setView({ ...view, environment: $<HTMLSelectElement>('envSelect').value }),
);
$('bgSelect').addEventListener('change', () =>
  setView({ ...view, background: $<HTMLSelectElement>('bgSelect').value as PreviewBackground }),
);
$('floorCheck').addEventListener('change', () =>
  setView({ ...view, floor: $<HTMLInputElement>('floorCheck').checked }),
);
$('lightAngle').addEventListener('input', () =>
  setView({ ...view, light: Number($<HTMLInputElement>('lightAngle').value) }),
);
$('rotateCheck').addEventListener('change', () => preview.setAutoRotate($<HTMLInputElement>('rotateCheck').checked));
$('viewBtn').addEventListener('click', () => preview.resetView());
const compareBtn = $('compareBtn');
compareBtn.addEventListener('pointerdown', () => setComparing(true));
compareBtn.addEventListener('pointerup', () => setComparing(false));
compareBtn.addEventListener('pointerleave', () => comparing && setComparing(false));

const typing = (t: EventTarget | null) =>
  t instanceof HTMLElement &&
  (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) &&
  !(t instanceof HTMLInputElement && (t.type === 'range' || t.type === 'checkbox'));
addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === 's') {
    e.preventDefault();
    void (inline ? inlineSaveAs() : save());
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
  } else if (e.key.toLowerCase() === 'b' && !mod && !e.repeat) setComparing(true);
});
addEventListener('keyup', (e) => {
  if (e.key.toLowerCase() === 'b' && comparing) setComparing(false);
});
addEventListener('blur', () => comparing && setComparing(false));
addEventListener('beforeunload', (e) => {
  if (hasChanges()) e.preventDefault();
});
if (import.meta.hot) {
  // 別的地方改了材質檔（手動修改、改名）：清單更新；正在編輯的檔案沒有修改時重新讀
  import.meta.hot.on('hero:file-changed', (data: { path: string }) => {
    if (data.path.endsWith('.shader.json')) return void loadGraphs().then(renderParams);
    if (!data.path.endsWith('.material.json')) return;
    // 只改某個物件時，材質檔換了內容：沒改的參數跟著變
    if (override && normalizeMaterialUrl(override.url) === data.path)
      void readMaterialFile(data.path.replace(/^materials\//, '')).then((file) => {
        if (!override || normalizeMaterialUrl(override.url) !== data.path) return;
        override.file = file;
        doc = { ...docOf(file), params: doc.params };
        preview.setMaterial(toFile(false));
        renderParams();
      });
    void refreshFiles();
    const name = data.path.replace(/^materials\//, '');
    if (name === fileName && !isDirty()) void readMaterialFile(name).then((f) => load(f, name));
  });
}

// 狀態列：每秒幀數
setInterval(() => {
  $('stats').textContent = `${Math.round(preview.fps)} fps`;
}, 1000);

// ───────── 開始 ─────────

async function loadLooks(): Promise<void> {
  const list = await listLooks().catch(() => [] as FileInfo[]);
  await Promise.all(
    list.map(async (f) => {
      try {
        const res = await fetch(`postfx/${f.name}`, { cache: 'no-store' });
        const file = parsePostFxFile(await res.text());
        if (file.environment) looks.set(`postfx/${f.name}`, file.environment);
      } catch {
        // 讀不懂的略過
      }
    }),
  );
}

/** 專案裡的節點圖材質與開放參數（全螢幕效果的節點圖不列） */
async function loadGraphs(): Promise<void> {
  const list = await request<{ name: string }[]>('/__shaders/files').catch(() => []);
  const next = await Promise.all(
    list.map(async ({ name }) => {
      const url = `shaders/${name}`;
      try {
        const res = await fetch(url, { cache: 'no-store' });
        const { graph } = parseShaderGraphFile(await res.text());
        if (shaderGraphKind(graph) === 'effect') return null;
        return [url, { params: shaderGraphParams(graph), error: null }] as const;
      } catch (error) {
        return [url, { params: [], error: `節點圖讀不懂：${(error as Error).message}` }] as const;
      }
    }),
  );
  graphs.clear();
  for (const g of next) if (g) graphs.set(g[0], g[1]);
}

async function start(): Promise<void> {
  await Promise.all([
    refreshFiles(),
    listTextures().then(
      (t) => (textures = t),
      () => {},
    ),
    listModels().then(
      (m) => (models = m),
      () => {},
    ),
    listPanoramas().then(
      (p) => (panoramas = p),
      () => {},
    ),
    loadLooks(),
    loadGraphs(),
  ]);
  if (!envOptions().some(([v]) => v === view.environment)) view.environment = 'studio';
  if (view.shape === 'model' && !models.some((m) => m.path === view.model)) view = { ...view, shape: 'sphere' };
  setView(view);
  if (embedded) {
    // 嵌入時等 3D 場景編輯器說要開哪個
    load({ format: MATERIAL_FORMAT, version: MATERIAL_VERSION, type: 'standard', params: {} }, null);
    postParent({ type: 'ready' });
    return;
  }
  const asked = params.get('file');
  const want = asked ? fileNameOf(asked) : storage.get(`${KEY}/last-file`);
  if (want && files.some((f) => f.name === want)) await openFile(want);
  else if (files.length) await openFile(files[0].name);
  else load({ format: MATERIAL_FORMAT, version: MATERIAL_VERSION, type: 'standard', params: {} }, null);
  if (asked && !files.some((f) => f.name === fileNameOf(asked))) toast(`找不到 materials/${asked}`, true);
  refreshHeader();
}
void start();

// 開發時看得到的全域變數（除錯、UI 檢查用）
Object.assign(window, {
  materialEditor: {
    preview,
    get doc() {
      return doc;
    },
    get fileName() {
      return fileName;
    },
    get view() {
      return view;
    },
    setParam,
    setType,
    get override() {
      return override;
    },
  },
});
