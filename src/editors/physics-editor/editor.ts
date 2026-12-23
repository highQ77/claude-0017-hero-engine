/**
 * 物理編輯器：一個專案一份物理設定（public/physics/project.physics.json），加上布娃娃（public/physics/ragdolls/）。
 *
 * - 碰撞層：清單、誰會碰誰的矩陣（碰撞／只偵測／不碰撞）、範本；改名、刪除在存檔時把場景檔裡用到的地方一起改
 * - 物理材質：摩擦、彈性、合併規則；在測試場和沒有材質的物體比較
 * - 重力與預設：重力、碰撞體沒有指定時用的層與材質
 * - 布娃娃：從模型自動產生，調整每一段的形狀、質量、關節範圍，直接試摔
 * ?embed=1：嵌在 3D 場景編輯器的浮動面板（iframe）裡，只編輯一份物理材質（shared/physicsEmbed.ts）。
 * 網址參數：?tab=layers|materials|world|ragdoll、?layer=、?material=、?ragdoll=soldier、?model=models/a.glb。
 */
import {
  type CombineRule,
  LAYER_RELATIONS,
  type LayerRelation,
  MAX_LAYERS,
  type PhysicsMaterial,
  createPhysicsSettings,
  parsePhysicsSettings,
  relationOf,
  stringifyPhysicsSettings,
} from '../../physics/physicsSettings';
import { autoRagdoll } from '../../ragdoll/autoRagdoll';
import { type RagdollBone, type RagdollFile, parseRagdollFile, stringifyRagdollFile } from '../../ragdoll/ragdollFile';
import { checkRow, selectRow, sliderRow } from '../postfx-editor/controls';
import { dialogOpen, showAlert, showConfirm, showPrompt } from '../shared/dialog';
import { h } from '../shared/dom';
import type { PhysicsEmbedReply, PhysicsEmbedRequest, PhysicsEnvelope } from '../shared/physicsEmbed';
import { layerColor } from '../shared/physicsLayers';
import { storage } from '../shared/storage';
import {
  type Usage,
  deleteRagdoll,
  listModels,
  listRagdolls,
  ragdollNameOf,
  ragdollUrlOf,
  readRagdoll,
  readSettings,
  readUsage,
  writeRagdoll,
  writeSettings,
} from './files';
import {
  LAYER_TEMPLATES,
  MATERIAL_PRESETS,
  type SettingsDoc,
  addLayer,
  changedMaterials,
  copyToMirror,
  freeName,
  mergeMaterials,
  mirrorBone,
  moveLayer,
  nameError,
  nextRelation,
  removeLayer,
  removeMaterial,
  renameLayer,
  renameMaterial,
  setAllRelations,
  setRelation,
  settingsWarnings,
} from './model';
import { PhysicsStage } from './stage';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const KEY = 'hero-physics-editor';
const params = new URLSearchParams(location.search);
/** 嵌在 3D 場景編輯器的物理材質面板裡 */
const embedded = params.get('embed') === '1' && window.parent !== window;

const TABS = [
  ['layers', '碰撞層'],
  ['materials', '物理材質'],
  ['world', '重力與預設'],
  ['ragdoll', '布娃娃'],
] as const;
type Tab = (typeof TABS)[number][0];

const RELATION: Record<LayerRelation, { mark: string; name: string; desc: string }> = {
  collide: { mark: '●', name: '碰撞', desc: '會互相擋住，有碰撞事件' },
  overlap: { mark: '○', name: '只偵測', desc: '穿過去，但有碰撞事件（撿東西、檢查點）' },
  ignore: { mark: '✕', name: '不碰撞', desc: '完全沒有關係，也沒有事件（最省效能）' },
};
const COMBINE: readonly (readonly [CombineRule, string])[] = [
  ['average', '平均'],
  ['min', '取小的'],
  ['multiply', '相乘'],
  ['max', '取大的'],
];

// ───────── 編輯中的文件（復原、有沒有改過） ─────────

/** 一份正在編輯的內容；復原與存檔狀態各自分開（物理設定、布娃娃） */
class Doc<T> {
  readonly undoStack: string[] = [];
  readonly redoStack: string[] = [];
  private pending: string | null = null;
  private saved: string;

  constructor(
    public value: T,
    readonly key: string,
  ) {
    this.saved = JSON.stringify(value);
  }

  get dirty(): boolean {
    return JSON.stringify(this.value) !== this.saved;
  }

  /** 上次存檔（讀到）的內容 */
  get savedValue(): T {
    return JSON.parse(this.saved) as T;
  }

  /** 改內容；done 是 false 代表還在拖曳（放開時才記一步） */
  edit(fn: (v: T) => void, done = true): void {
    this.pending ??= JSON.stringify(this.value);
    fn(this.value);
    if (!done) return;
    const before = this.pending;
    this.pending = null;
    if (before === JSON.stringify(this.value)) return;
    this.undoStack.push(before);
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack.length = 0;
    this.backup();
  }

  step(from: string[], to: string[]): boolean {
    const text = from.pop();
    if (text === undefined) return false;
    to.push(JSON.stringify(this.value));
    this.value = JSON.parse(text) as T;
    this.backup();
    return true;
  }

  /** 換成新的內容（saved：和磁碟上一樣） */
  reset(value: T, saved = true): void {
    this.value = value;
    this.undoStack.length = this.redoStack.length = 0;
    this.pending = null;
    this.saved = saved ? JSON.stringify(value) : '';
  }

  markSaved(): void {
    this.saved = JSON.stringify(this.value);
    if (!embedded) storage.remove(this.key);
  }

  /** 自動備份（瀏覽器關掉、當掉時還找得回來） */
  private backup(): void {
    // 嵌入時不備份：備份只有一份，會蓋掉完整編輯器的
    if (embedded) return;
    if (this.dirty) storage.set(this.key, JSON.stringify(this.value));
    else storage.remove(this.key);
  }
}

interface RagdollDoc {
  /** 檔名；null 是還沒存過的 */
  name: string | null;
  file: RagdollFile;
}

const settings = new Doc<SettingsDoc>({ file: createPhysicsSettings(), renames: [] }, `${KEY}/backup-settings`);
const ragdoll = new Doc<RagdollDoc | null>(null, `${KEY}/backup-ragdoll`);

let tab: Tab = 'layers';
/** 專案裡有沒有設定檔 */
let exists = false;
let usage: Usage = { layers: {}, materials: {}, code: {} };
let ragdolls: { name: string }[] = [];
let models: { path: string }[] = [];
let selectedLayer = 'default';
/** 選取的一組關係（矩陣的格子） */
let selectedPair: [string, string] | null = null;
let selectedMaterial = '';
let selectedBone = '';
/** 布娃娃頁顯示的模型 */
let modelUrl = '';
let mirror = storage.get(`${KEY}/mirror`) !== '0';
const bench = storage.getJson(`${KEY}/bench`, { ground: '', slope: 20 });
const fallOptions = storage.getJson(`${KEY}/fall`, { push: 120, height: 0.3, speed: 1 });
let stage: PhysicsStage | null = null;

const currentDoc = () => (tab === 'ragdoll' ? ragdoll : settings);

// ───────── 訊息、頁首 ─────────

let toastTimer = 0;
function toast(message: string, error = false): void {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', error);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), error ? 5000 : 2600);
}

function button(text: string, onClick: () => void, className = '', title = ''): HTMLButtonElement {
  const b = h('button', className, text);
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

function renderHeader(): void {
  refreshEmbedBar();
  $('modeTabs').replaceChildren(
    ...TABS.map(([id, label]) => {
      const b = button(label, () => setTab(id), id === tab ? 'on' : '');
      b.dataset.tab = id;
      if ((id === 'ragdoll' ? ragdoll : settings).dirty && (id === tab || (id === 'ragdoll') !== (tab === 'ragdoll')))
        b.append(h('span', 'dot', '●'));
      return b;
    }),
  );
  const doc = currentDoc();
  const name =
    tab !== 'ragdoll'
      ? 'physics/project.physics.json'
      : ragdoll.value
        ? ragdoll.value.name
          ? ragdollUrlOf(ragdoll.value.name)
          : '（還沒存檔的布娃娃）'
        : '';
  $('docName').textContent = `${name}${tab !== 'ragdoll' && !exists ? '（還沒建立）' : ''}${doc.dirty ? ' ●' : ''}`;
  $<HTMLButtonElement>('undoBtn').disabled = !doc.undoStack.length;
  $<HTMLButtonElement>('redoBtn').disabled = !doc.redoStack.length;
  $<HTMLButtonElement>('saveBtn').disabled = tab === 'ragdoll' ? !ragdoll.value || !doc.dirty : exists && !doc.dirty;
  document.title = `物理編輯器${settings.dirty || ragdoll.dirty ? ' ●' : ''}`;
}

/** 改物理設定；rebuild：重畫清單與參數（拖滑桿時不用） */
function edit(fn: (d: SettingsDoc) => void, done = true, rebuild = true): void {
  settings.edit(fn, done);
  stage?.setSettings(settings.value.file);
  postSettings();
  if (rebuild) render();
  else if (done) {
    renderHeader();
    renderFoot();
  }
}

/** 改布娃娃 */
function editRagdoll(fn: (f: RagdollFile) => void, done = true, rebuild = true): void {
  if (!ragdoll.value) return;
  ragdoll.edit((v) => fn(v!.file), done);
  stage?.setRagdoll(ragdoll.value.file, selectedBone);
  if (rebuild) render();
  else if (done) {
    renderHeader();
    renderFoot();
  }
}

function history(redo: boolean): void {
  const doc = currentDoc();
  const ok = redo ? doc.step(doc.redoStack, doc.undoStack) : doc.step(doc.undoStack, doc.redoStack);
  if (!ok) return;
  fixSelection();
  stage?.setSettings(settings.value.file);
  postSettings();
  if (tab === 'ragdoll') syncRagdollStage();
  render();
}

/** 選取的東西不見了（刪除、復原）：換成還在的 */
function fixSelection(): void {
  const { file } = settings.value;
  if (!file.layers.includes(selectedLayer)) selectedLayer = 'default';
  if (selectedPair?.some((n) => !file.layers.includes(n))) selectedPair = null;
  const names = Object.keys(file.materials ?? {});
  if (!names.includes(selectedMaterial)) selectedMaterial = embedded ? '' : (names[0] ?? '');
  const bones = ragdoll.value?.file.bones ?? [];
  if (!bones.some((b) => b.bone === selectedBone)) selectedBone = bones[0]?.bone ?? '';
}

function setTab(next: Tab): void {
  tab = next;
  if (!embedded) storage.set(`${KEY}/tab`, tab);
  const stageOn = tab === 'materials' || tab === 'ragdoll';
  $('page').hidden = stageOn;
  if (stage) {
    stage.setPaused(!stageOn || (embedded && !embedPreview));
    if (stageOn) stage.setMode(tab === 'ragdoll' ? 'ragdoll' : 'material');
    stage.setSpeed(tab === 'ragdoll' ? fallOptions.speed : 1);
  }
  if (tab === 'ragdoll') syncRagdollStage();
  if (tab === 'materials') stage?.setBench({ material: selectedMaterial, ...bench });
  render();
}

function render(): void {
  renderHeader();
  $('list').replaceChildren();
  $('listActions').replaceChildren();
  $('stageBar').replaceChildren();
  $('params').replaceChildren();
  $('readout').hidden = tab !== 'materials';
  if (tab === 'layers') renderLayers();
  else if (tab === 'materials') renderMaterials();
  else if (tab === 'world') renderWorld();
  else renderRagdoll();
  renderFoot();
}

function renderFoot(): void {
  const foot = $('foot');
  foot.replaceChildren();
  if (tab === 'ragdoll') {
    for (const p of ragdollProblems()) foot.append(h('div', 'problem', `⚠ ${p}`));
    foot.append(h('div', 'hint', '在畫面上點形狀可以選那一段。紫色圓錐、綠色扇形是關節可以動的範圍。'));
    return;
  }
  const problems = settingsWarnings(settings.value.file, usage, settings.value.renames);
  for (const p of problems) foot.append(h('div', 'problem', `⚠ ${p}`));
  if (!problems.length) foot.append(h('div', 'hint', '沒有發現問題。'));
  if (settings.value.renames.length)
    foot.append(h('div', 'hint', '改名、刪除會在存檔時一起更新場景檔、預製物件與布娃娃；程式裡寫的名稱要自己改。'));
}

/** 名稱用在哪裡（場景檔、程式） */
function usageBlock(kind: 'layers' | 'materials', name: string): HTMLElement[] {
  // 還沒存檔的改名：磁碟上還是舊的名稱
  const single = kind === 'layers' ? 'layer' : 'material';
  let old = name;
  for (const r of [...settings.value.renames].reverse()) if (r.kind === single && r.to === old) old = r.from;
  const files = usage[kind][old] ?? [];
  const code = usage.code[old] ?? [];
  const out: HTMLElement[] = [h('h3', '', '用到的地方')];
  if (!files.length && !code.length) out.push(h('div', 'hint', '沒有檔案指定它。'));
  if (files.length) out.push(h('div', 'files', files.join('\n')));
  if (code.length) out.push(h('div', 'hint', `程式（改名時不會自動改）：${code.join('、')}`));
  for (const el of out) el.style.whiteSpace = 'pre-wrap';
  return out;
}

const item = (name: string, selected: boolean, onClick: () => void, note = '', color = ''): HTMLElement => {
  const el = h('div', `item${selected ? ' selected' : ''}`);
  el.dataset.name = name;
  if (color) {
    const sw = h('span', 'sw');
    sw.style.background = color;
    el.append(sw);
  }
  el.append(h('span', 'n', name));
  if (note) el.append(h('small', '', note));
  el.addEventListener('click', onClick);
  return el;
};

// ───────── 碰撞層 ─────────

function selectLayer(name: string): void {
  selectedLayer = name;
  selectedPair = null;
  render();
}

function renderLayers(): void {
  const { file } = settings.value;
  $('listTitle').textContent = `碰撞層（${file.layers.length}／${MAX_LAYERS}）`;
  $('paramsTitle').textContent = selectedPair ? '兩層的關係' : '碰撞層';
  const add = button('新增', () => void newLayer(), '', '新增碰撞層');
  add.id = 'addLayerBtn';
  add.disabled = file.layers.length >= MAX_LAYERS;
  const tpl = button('範本…', () => void pickTemplate(), '', '換成一組常用的碰撞層與矩陣');
  tpl.id = 'templateBtn';
  $('listActions').append(tpl, add);
  for (const [i, name] of file.layers.entries())
    $('list').append(
      item(
        name,
        !selectedPair && name === selectedLayer,
        () => selectLayer(name),
        (file.defaults?.layer ?? 'default') === name ? '預設' : '',
        layerColor(i),
      ),
    );
  renderMatrix();
  if (selectedPair) renderPairParams(...selectedPair);
  else renderLayerParams();
}

function renderMatrix(): void {
  const { file } = settings.value;
  const legend = h('div', 'legend');
  for (const r of LAYER_RELATIONS) {
    const s = h('span', '', `${RELATION[r].mark} `);
    s.append(h('b', '', RELATION[r].name), ` ${RELATION[r].desc}`);
    legend.append(s);
  }
  const table = h('table', 'matrix');
  const cols = [...file.layers].reverse();
  const head = h('tr');
  head.append(h('th'));
  const header = (name: string, className: string) => {
    const th = h(
      'th',
      `${className}${selectedPair?.includes(name) || (!selectedPair && name === selectedLayer) ? ' on' : ''}`,
    );
    th.append(h('span', '', name));
    th.addEventListener('click', () => selectLayer(name));
    return th;
  };
  for (const c of cols) head.append(header(c, 'col'));
  table.append(head);
  for (const [i, a] of file.layers.entries()) {
    const tr = h('tr');
    tr.append(header(a, 'row'));
    for (const b of cols.slice(0, cols.length - i)) {
      const td = h('td');
      const r = relationOf(file, a, b);
      const on =
        selectedPair &&
        ((selectedPair[0] === a && selectedPair[1] === b) || (selectedPair[0] === b && selectedPair[1] === a));
      const cell = h('button', `${r}${on ? ' on' : ''}`, RELATION[r].mark);
      cell.dataset.pair = `${a}|${b}`;
      cell.title = `${a} 和 ${b}：${RELATION[r].name}（點一下切換，按住拖過去塗成一樣的）`;
      td.append(cell);
      tr.append(td);
    }
    table.append(tr);
  }
  const page = $('page');
  const { scrollLeft, scrollTop } = page;
  page.replaceChildren(
    legend,
    table,
    h('div', 'hint', '點一下格子切換；按住拖過去，經過的格子都塗成一樣的；點層的名稱看那一層。'),
  );
  page.scrollTo(scrollLeft, scrollTop);
}

/** 矩陣的拖曳塗色：按下的格子決定要塗成什麼 */
let painting: LayerRelation | null = null;
const cellAt = (e: PointerEvent) =>
  (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>('[data-pair]');
function paint(cell: HTMLElement, r: LayerRelation): void {
  const [a, b] = cell.dataset.pair!.split('|');
  settings.edit((d) => setRelation(d.file, a, b, r), false);
  cell.className = r;
  cell.textContent = RELATION[r].mark;
  selectedPair = [a, b];
}
$('page').addEventListener('pointerdown', (e) => {
  const cell = cellAt(e);
  if (tab !== 'layers' || !cell || e.button !== 0) return;
  e.preventDefault();
  const [a, b] = cell.dataset.pair!.split('|');
  painting = nextRelation(relationOf(settings.value.file, a, b));
  paint(cell, painting);
});
addEventListener('pointermove', (e) => {
  if (!painting) return;
  const cell = cellAt(e);
  if (cell && !cell.classList.contains(painting)) paint(cell, painting);
});
const endPaint = () => {
  if (!painting) return;
  painting = null;
  edit(() => {});
};
addEventListener('pointerup', endPaint);
addEventListener('pointercancel', endPaint);

function renderPairParams(a: string, b: string): void {
  const p = $('params');
  const r = relationOf(settings.value.file, a, b);
  p.append(
    h('h3', '', a === b ? `「${a}」之間` : `${a} 和 ${b}`),
    selectRow(
      '關係',
      r,
      LAYER_RELATIONS.map((x) => [x, RELATION[x].name] as const),
      (v) => edit((d) => setRelation(d.file, a, b, v)),
    ),
    h('div', 'hint', RELATION[r].desc),
    h('div', 'hint', '要收到碰撞事件，兩個碰撞體至少要有一個打開「events」。'),
  );
}

function renderLayerParams(): void {
  const p = $('params');
  const name = selectedLayer;
  const { file } = settings.value;
  const fixed = name === 'default';
  p.append(h('h3', '', name));
  if (fixed) p.append(h('div', 'hint', '第 0 層固定叫 default，不能改名、刪除。'));
  else {
    const i = file.layers.indexOf(name);
    const up = button('↑ 上移', () => edit((d) => moveLayer(d.file, name, -1)));
    const down = button('↓ 下移', () => edit((d) => moveLayer(d.file, name, 1)));
    up.disabled = i <= 1;
    down.disabled = i >= file.layers.length - 1;
    const ren = button('改名…', () => void askRenameLayer(name));
    ren.id = 'renameLayerBtn';
    const del = button('刪除', () => void askRemoveLayer(name), 'danger');
    del.id = 'removeLayerBtn';
    const row = h('div', 'buttons');
    row.append(ren, up, down, del);
    p.append(row);
  }
  p.append(h('h3', '', '和所有的層'));
  const all = h('div', 'buttons');
  for (const r of LAYER_RELATIONS)
    all.append(
      button(`全部${RELATION[r].name}`, () => edit((d) => setAllRelations(d.file, name, r)), '', RELATION[r].desc),
    );
  p.append(all, ...usageBlock('layers', name));
}

async function newLayer(): Promise<void> {
  const used = settings.value.file.layers;
  const name = await showPrompt('新碰撞層的名稱（英數字、-、_）', freeName('layer', used), {
    ok: '新增',
    validate: (v) => nameError(v, used),
  });
  if (name === null) return;
  selectedLayer = name;
  selectedPair = null;
  edit((d) => addLayer(d.file, name));
}

async function askRenameLayer(name: string): Promise<void> {
  const to = await showPrompt(`「${name}」的新名稱（存檔時，場景檔裡用到它的地方一起改）`, name, {
    ok: '改名',
    validate: (v) => nameError(v, settings.value.file.layers, name),
  });
  if (to === null || to === name) return;
  selectedLayer = to;
  edit((d) => renameLayer(d, name, to));
}

async function askRemoveLayer(name: string): Promise<void> {
  const files = usage.layers[name] ?? [];
  const more = files.length ? `\n這些檔案用到它，存檔時會改回預設的層：\n${files.join('\n')}` : '';
  if (!(await showConfirm(`要刪除碰撞層「${name}」嗎？${more}`, { ok: '刪除', danger: true }))) return;
  edit((d) => {
    removeLayer(d, name);
    selectedLayer = 'default';
    selectedPair = null;
  });
}

/** 選一個範本：換掉碰撞層與矩陣（材質、重力不變） */
function pickTemplate(): Promise<void> {
  return new Promise((resolve) => {
    const back = h('div', 'dlg-backdrop');
    const box = h('div', 'dlg');
    box.setAttribute('role', 'dialog');
    const done = () => {
      back.remove();
      removeEventListener('keydown', key, true);
      resolve();
    };
    const key = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === 'Escape') done();
    };
    const list = h('div', 'templates');
    for (const t of LAYER_TEMPLATES) {
      const b = button('', () => {
        const next = t.file();
        // 範本裡沒有的層：場景裡用到的會改成預設，先問
        const lost = settings.value.file.layers.filter((n) => !next.layers.includes(n) && usage.layers[n]?.length);
        done();
        const apply = () => {
          selectedLayer = 'default';
          selectedPair = null;
          edit((d) => {
            for (const n of lost) removeLayer(d, n);
            d.file.layers = next.layers;
            d.file.pairs = next.pairs;
            if (!next.layers.includes(d.file.defaults?.layer ?? 'default')) d.file.defaults!.layer = 'default';
          });
        };
        if (!lost.length) return apply();
        void showConfirm(`場景檔用到「${lost.join('、')}」，這個範本沒有，存檔時會改回預設的層。要換嗎？`, {
          ok: '換成範本',
          danger: true,
        }).then((ok) => ok && apply());
      });
      b.dataset.template = t.label;
      b.append(h('b', '', t.label), h('span', '', t.desc), h('span', '', t.file().layers.join('、')));
      list.append(b);
    }
    const actions = h('div', 'dlg-actions');
    actions.append(button('取消', done));
    box.append(
      h('div', 'dlg-title', '碰撞層範本'),
      h('div', 'hint', '換掉目前的碰撞層與矩陣（物理材質、重力不變；可以復原）。'),
      list,
      actions,
    );
    back.append(box);
    back.addEventListener('click', (e) => e.target === back && done());
    addEventListener('keydown', key, true);
    document.body.append(back);
  });
}

// ───────── 物理材質 ─────────

function selectMaterial(name: string): void {
  selectedMaterial = name;
  stage?.setBench({ material: name });
  render();
}

function renderMaterials(): void {
  const materials = settings.value.file.materials ?? {};
  const names = Object.keys(materials);
  $('listTitle').textContent = '物理材質';
  $('paramsTitle').textContent = '參數';
  const add = button('新增', () => void newMaterial(), '', '新增物理材質');
  add.id = 'addMaterialBtn';
  $('listActions').append(add);
  for (const n of names) {
    const m = materials[n];
    $('list').append(
      item(n, n === selectedMaterial, () => selectMaterial(n), `${m.friction ?? 0.5} ／ ${m.restitution ?? 0}`),
    );
  }
  if (!names.length) $('list').append(h('div', 'empty', '還沒有物理材質。'));
  $('list').append(h('h3', 'hint', '加入內建的'));
  const chips = h('div', 'chips');
  for (const preset of MATERIAL_PRESETS) {
    const b = button(preset.label, () => addMaterial(freeName(preset.id, names), preset.value), 'small');
    b.dataset.preset = preset.id;
    chips.append(b);
  }
  $('list').append(chips);

  renderBenchBar();
  const p = $('params');
  const m = materials[selectedMaterial];
  if (!m && embedded) return renderPicker(p, materials);
  if (!m) {
    p.append(
      h('div', 'hint', '在左邊新增或選一個物理材質。碰撞體用名稱指定（Collider 的 material），很多物件共用同一份。'),
    );
    return;
  }
  const name = selectedMaterial;
  const set = (fn: (m: PhysicsMaterial) => void, done: boolean) =>
    edit((d) => fn(d.file.materials![name]), done, false);
  if (!embedded) p.append(h('h3', '', name));
  p.append(
    sliderRow('摩擦力', m.friction ?? 0.5, { min: 0, max: 2, step: 0.01, title: '0 像冰，1 以上很澀' }, (v, done) =>
      set((x) => (x.friction = Math.max(0, v)), done),
    ),
    selectRow('摩擦合併', m.frictionCombine ?? 'average', COMBINE, (v) => set((x) => (x.frictionCombine = v), true)),
    sliderRow('彈性', m.restitution ?? 0, { min: 0, max: 1, step: 0.01, title: '0 不彈，1 完全彈回' }, (v, done) =>
      set((x) => (x.restitution = Math.min(1, Math.max(0, v))), done),
    ),
    selectRow('彈性合併', m.restitutionCombine ?? 'average', COMBINE, (v) =>
      set((x) => (x.restitutionCombine = v), true),
    ),
    h(
      'div',
      'hint',
      '碰到另一個東西時，兩邊的值怎麼合成一個。兩邊的規則不同時，用比較後面的：平均 → 取小 → 相乘 → 取大。',
    ),
    checkRow('指定密度', m.density !== undefined, (on) =>
      edit((d) => {
        const x = d.file.materials![name];
        if (on) x.density = 1;
        else delete x.density;
      }),
    ),
  );
  if (m.density !== undefined)
    p.append(
      sliderRow(
        '密度',
        m.density,
        { min: 0.05, max: 20, log: true, title: '和碰撞體的 density 同一個單位（水是 1）' },
        (v, done) => set((x) => (x.density = Math.max(0.0001, v)), done),
      ),
    );
  // 改名、刪除會改到磁碟上的場景檔：嵌在場景編輯器裡時不提供（按 ↗ 用完整的編輯器）
  if (embedded) return void p.append(...usageBlock('materials', name));
  const row = h('div', 'buttons');
  const ren = button('改名…', () => void askRenameMaterial(name));
  ren.id = 'renameMaterialBtn';
  const del = button('刪除', () => void askRemoveMaterial(name), 'danger');
  del.id = 'removeMaterialBtn';
  row.append(
    ren,
    button('複製', () => addMaterial(freeName(name, names), m)),
    del,
  );
  p.append(row, ...usageBlock('materials', name));
}

function renderBenchBar(): void {
  const names = Object.keys(settings.value.file.materials ?? {});
  const save = () => {
    storage.setJson(`${KEY}/bench`, bench);
    stage?.setBench(bench);
  };
  const again = button('↻ 重來', () => stage?.resetBench(), 'primary');
  again.id = 'benchBtn';
  const ground = h('select');
  for (const [v, text] of [['', '沒有材質（摩擦 0.6）'], ...names.map((n) => [n, n])] as const) {
    const o = h('option', '', text);
    o.value = v;
    ground.append(o);
  }
  if (!names.includes(bench.ground)) bench.ground = '';
  ground.value = bench.ground;
  ground.addEventListener('change', () => {
    bench.ground = ground.value;
    save();
  });
  const slope = h('input');
  slope.type = 'range';
  slope.min = '0';
  slope.max = '50';
  slope.value = String(bench.slope);
  const text = h('span', '', `${bench.slope}°`);
  slope.addEventListener('input', () => {
    bench.slope = Number(slope.value);
    text.textContent = `${bench.slope}°`;
    save();
  });
  const g = h('label', '', '地板與斜坡');
  g.append(ground);
  const s = h('label', '', '斜坡');
  s.append(slope, text);
  $('stageBar').append(
    again,
    g,
    s,
    button('重設視角', () => stage?.resetView()),
  );
}

function renderReadout(): void {
  const r = tab === 'materials' ? stage?.benchResults() : null;
  if (!r) return;
  const line = (color: string, label: string, x: { slide: number; bounce: number }) => {
    const el = h('div');
    const i = h('i');
    i.style.background = color;
    el.append(i, `${label}：滑了 ${x.slide.toFixed(2)} 公尺，彈起 ${x.bounce.toFixed(2)} 公尺`);
    return el;
  };
  $('readout').replaceChildren(
    line('#ff9230', selectedMaterial || '（沒有選材質）', r[0]),
    line('#8f939c', '沒有材質', r[1]),
  );
}

function addMaterial(name: string, value: PhysicsMaterial): void {
  selectedMaterial = name;
  edit((d) => {
    d.file.materials = { ...d.file.materials, [name]: { ...value } };
  });
  stage?.setBench({ material: name });
}

async function newMaterial(): Promise<void> {
  const used = Object.keys(settings.value.file.materials ?? {});
  const name = await showPrompt('新物理材質的名稱（英數字、-、_）', freeName('material', used), {
    ok: '新增',
    validate: (v) => nameError(v, used),
  });
  if (name !== null) addMaterial(name, { friction: 0.5, restitution: 0 });
}

async function askRenameMaterial(name: string): Promise<void> {
  const to = await showPrompt(`「${name}」的新名稱（存檔時，場景檔裡用到它的地方一起改）`, name, {
    ok: '改名',
    validate: (v) => nameError(v, Object.keys(settings.value.file.materials ?? {}), name),
  });
  if (to === null || to === name) return;
  selectedMaterial = to;
  edit((d) => renameMaterial(d, name, to));
  stage?.setBench({ material: to });
}

async function askRemoveMaterial(name: string): Promise<void> {
  const files = usage.materials[name] ?? [];
  const more = files.length ? `\n這些檔案用到它，存檔時會改成沒有指定：\n${files.join('\n')}` : '';
  if (!(await showConfirm(`要刪除物理材質「${name}」嗎？${more}`, { ok: '刪除', danger: true }))) return;
  edit((d) => {
    removeMaterial(d, name);
    fixSelection();
  });
  stage?.setBench({ material: selectedMaterial });
}

// ───────── 重力與預設 ─────────

const GRAVITIES: readonly (readonly [string, number])[] = [
  ['地球', -9.81],
  ['偏重（平台動作）', -20],
  ['火星', -3.71],
  ['月球', -1.62],
  ['沒有重力', 0],
];

function vecRow(
  label: string,
  value: readonly number[],
  onChange: (v: [number, number, number]) => void,
  step = 0.01,
): HTMLElement {
  const row = h('div', 'row wide');
  const box = h('div', 'vec');
  const inputs = value.map((v, i) => {
    const input = h('input');
    input.type = 'number';
    input.step = String(step);
    input.value = String(Math.round(v * 1e4) / 1e4);
    input.title = 'XYZ'[i];
    input.addEventListener('change', () => {
      const next = inputs.map((x) => Number(x.value)) as [number, number, number];
      if (next.every(Number.isFinite)) onChange(next);
    });
    return input;
  });
  box.append(...inputs);
  row.append(h('label', '', label), box);
  return row;
}

function renderWorld(): void {
  const { file } = settings.value;
  $('listTitle').textContent = '說明';
  $('paramsTitle').textContent = '目前的設定';
  $('list').append(
    h('div', 'hint', '整個專案共用一份設定，所有場景都一樣。'),
    h('div', 'hint', '遊戲執行中存檔會馬上生效，不用重新整理。'),
    h('div', 'hint', '程式裡 PhysicsPlugin.create({ gravity }) 有指定時，用程式的重力。'),
  );
  const g = file.gravity ?? [0, -9.81, 0];
  const setG = (v: [number, number, number]) => edit((d) => (d.file.gravity = v));
  const gravity = h('div', 'card');
  const chips = h('div', 'chips');
  for (const [label, y] of GRAVITIES)
    chips.append(button(`${label} ${y}`, () => setG([0, y, 0]), g[0] === 0 && g[1] === y && g[2] === 0 ? 'on' : ''));
  const strength = Math.hypot(...g);
  gravity.append(
    h('h2', '', '重力（公尺／秒²）'),
    vecRow('X、Y、Z', g, setG, 0.1),
    chips,
    h(
      'div',
      'hint',
      strength > 0 ? `從 2 公尺高掉下來要 ${Math.sqrt(4 / strength).toFixed(2)} 秒。` : '東西會飄著，推了就一直前進。',
    ),
  );
  const defaults = h('div', 'card');
  defaults.append(
    h('h2', '', '碰撞體沒有指定時'),
    selectRow(
      '碰撞層',
      file.defaults?.layer ?? 'default',
      file.layers.map((n) => [n, n] as const),
      (v) => edit((d) => (d.file.defaults = { ...d.file.defaults, layer: v })),
    ),
    selectRow(
      '物理材質',
      file.defaults?.material ?? '',
      [
        ['', '沒有（用碰撞體自己的摩擦、彈性）'] as const,
        ...Object.keys(file.materials ?? {}).map((n) => [n, n] as const),
      ],
      (v) => edit((d) => (d.file.defaults = { ...d.file.defaults, material: v || null })),
    ),
    h('div', 'hint', '預設的物理材質會蓋過所有沒有指定材質的碰撞體自己的摩擦、彈性。'),
  );
  $('page').replaceChildren(gravity, defaults);
  $('params').append(
    h('div', 'hint', `碰撞層 ${file.layers.length} 個、物理材質 ${Object.keys(file.materials ?? {}).length} 個。`),
    ...(exists
      ? []
      : [h('div', 'hint', '這個專案還沒有物理設定檔；按「儲存」建立。沒有設定檔時，所有東西都會互相碰撞。')]),
  );
}

// ───────── 布娃娃 ─────────

function syncRagdollStage(): void {
  const want = ragdoll.value?.file.model ?? modelUrl;
  if (want && models.some((m) => m.path === want)) modelUrl = want;
  stage?.setModel(modelUrl);
  stage?.setRagdoll(ragdoll.value?.file ?? null, selectedBone);
}

function ragdollProblems(): string[] {
  const doc = ragdoll.value;
  if (!doc || !stage?.modelScene) return [];
  const names = new Set(stage.boneNames);
  const out: string[] = [];
  const lost = doc.file.bones.filter((b) => !names.has(b.bone)).map((b) => b.bone);
  if (lost.length) out.push(`這個模型沒有骨頭：${lost.join('、')}`);
  const { file } = settings.value;
  if (doc.file.layer && !file.layers.includes(doc.file.layer)) out.push(`沒有碰撞層「${doc.file.layer}」`);
  if (doc.file.material && !file.materials?.[doc.file.material]) out.push(`沒有物理材質「${doc.file.material}」`);
  for (const b of doc.file.bones) {
    const parent = doc.file.bones.find((x) => x.bone === b.parent);
    if (parent && b.mass > parent.mass * 8) out.push(`「${b.bone}」比它接著的「${parent.bone}」重很多，關節可能會抖`);
  }
  return out;
}

function selectBone(name: string): void {
  selectedBone = name;
  stage?.setRagdoll(ragdoll.value?.file ?? null, name);
  render();
}

function renderRagdoll(): void {
  $('listTitle').textContent = '布娃娃';
  const add = button(
    '自動產生',
    () => void generate(),
    '',
    '從目前的模型依骨頭名稱自動產生（Mixamo、VRM、Unreal、Rigify）',
  );
  add.id = 'autoRagdollBtn';
  add.disabled = !stage?.modelScene;
  $('listActions').append(add);
  const list = $('list');
  const doc = ragdoll.value;
  for (const f of ragdolls)
    list.append(item(f.name.replace('.ragdoll.json', ''), doc?.name === f.name, () => void openRagdoll(f.name)));
  if (!ragdolls.length) list.append(h('div', 'empty', '還沒有布娃娃設定。選一個模型，按「自動產生」。'));
  if (doc) {
    list.append(h('h3', 'hint', `骨頭（${doc.file.bones.length} 段）`));
    const show = (b: RagdollBone, d: number) => {
      const el = item(
        b.bone,
        b.bone === selectedBone,
        () => selectBone(b.bone),
        b.joint ? (b.joint.type === 'hinge' ? '鉸鏈' : '球窩') : '根',
      );
      el.dataset.bone = b.bone;
      el.style.paddingLeft = `${9 + d * 11}px`;
      list.append(el);
      for (const c of doc.file.bones) if (c.parent === b.bone) show(c, d + 1);
    };
    show(doc.file.bones[0], 0);
  }
  renderFallBar();
  renderRagdollParams();
}

function renderFallBar(): void {
  const bar = $('stageBar');
  const model = h('select');
  model.id = 'modelSelect';
  for (const [v, text] of [['', '選擇模型…'], ...models.map((m) => [m.path, m.path])] as const) {
    const o = h('option', '', text);
    o.value = v;
    model.append(o);
  }
  model.value = modelUrl;
  model.addEventListener('change', () => {
    modelUrl = model.value;
    storage.set(`${KEY}/model`, modelUrl);
    if (ragdoll.value) editRagdoll((f) => (f.model = modelUrl || undefined), true, false);
    stage?.setModel(modelUrl);
    render();
  });
  bar.append(model);
  if (!ragdoll.value || !stage?.modelScene) return;
  const range = (
    label: string,
    key: keyof typeof fallOptions,
    min: number,
    max: number,
    step: number,
    unit: string,
  ) => {
    const el = h('label', '', label);
    const input = h('input');
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(fallOptions[key]);
    const text = h('span', '', `${fallOptions[key]}${unit}`);
    input.addEventListener('input', () => {
      fallOptions[key] = Number(input.value);
      text.textContent = `${fallOptions[key]}${unit}`;
      storage.setJson(`${KEY}/fall`, fallOptions);
      if (key === 'speed') stage?.setSpeed(fallOptions.speed);
    });
    el.append(input, text);
    return el;
  };
  const fall = button(
    '▶ 試摔',
    () => {
      stage?.fall(fallOptions.push, fallOptions.height);
      render();
    },
    'primary',
  );
  fall.id = 'fallBtn';
  const stand = button('站回去', () => {
    stage?.stopFall();
    render();
  });
  stand.id = 'standBtn';
  stand.disabled = !stage.isFalling;
  const push = button('推一下', () => {
    const a = Math.random() * Math.PI * 2;
    stage?.push(Math.cos(a) * 150, 180, Math.sin(a) * 150);
  });
  push.disabled = !stage.isFalling;
  const show = h('label', '', '形狀');
  const box = h('input');
  box.type = 'checkbox';
  box.checked = shapesOn;
  box.addEventListener('change', () => {
    shapesOn = box.checked;
    stage?.setShapesVisible(shapesOn);
  });
  show.append(box);
  bar.append(
    fall,
    stand,
    push,
    range('力道', 'push', 0, 600, 10, ''),
    range('高度', 'height', 0, 4, 0.1, ' 公尺'),
    range('速度', 'speed', 0.1, 1, 0.1, '×'),
    show,
    button('重設視角', () => stage?.resetView()),
  );
}
let shapesOn = true;

function renderRagdollParams(): void {
  const p = $('params');
  const doc = ragdoll.value;
  $('paramsTitle').textContent = '參數';
  if (!doc) {
    p.append(h('div', 'hint', '選一個有骨架的模型，按「自動產生」；或打開左邊已經有的設定。'));
    return;
  }
  const { file } = doc;
  const { layers, materials } = settings.value.file;
  const unknown = (v: string | undefined, known: readonly string[]) =>
    v && !known.includes(v) ? [[v, `${v}（沒有）`] as const] : [];
  const materialNames = Object.keys(materials ?? {});
  p.append(
    h('h3', '', '整個布娃娃'),
    sliderRow('總質量', file.totalMass, { min: 1, max: 300, step: 1, title: '公斤' }, (v, done) =>
      editRagdoll((f) => (f.totalMass = Math.max(0.1, v)), done, false),
    ),
    selectRow(
      '碰撞層',
      file.layer ?? '',
      [['', '沒有（和所有東西碰撞）'] as const, ...layers.map((n) => [n, n] as const), ...unknown(file.layer, layers)],
      (v) => editRagdoll((f) => (f.layer = v || undefined)),
    ),
    selectRow(
      '物理材質',
      file.material ?? '',
      [['', '沒有'] as const, ...materialNames.map((n) => [n, n] as const), ...unknown(file.material, materialNames)],
      (v) => editRagdoll((f) => (f.material = v || undefined)),
    ),
  );
  if (file.layer) p.append(h('div', 'hint', '各段之間會不會互相碰撞，由碰撞層的矩陣決定（這一層和自己）。'));
  else
    p.append(
      checkRow(
        '互相碰撞',
        file.selfCollision ?? false,
        (v) => editRagdoll((f) => (f.selfCollision = v || undefined)),
        '各段之間、不同的布娃娃之間要不要碰撞（關掉比較穩）',
      ),
    );
  const actions = h('div', 'buttons');
  if (doc.name) {
    const del = button('刪除檔案', () => void removeRagdoll(), 'danger');
    actions.append(
      button('另存新檔…', () => void saveRagdollAs()),
      del,
    );
  }
  p.append(actions);

  const bone = file.bones.find((b) => b.bone === selectedBone);
  if (bone) renderBoneParams(file, bone);
}

/** 改選取的那一段；左右對稱時另一邊一起改 */
function editBone(fn: (b: RagdollBone) => void, done = true, rebuild = false): void {
  editRagdoll(
    (f) => {
      const b = f.bones.find((x) => x.bone === selectedBone);
      if (!b) return;
      fn(b);
      const other = mirror ? mirrorBone(f, b.bone) : undefined;
      if (other) copyToMirror(b, other);
    },
    done,
    rebuild,
  );
}

function renderBoneParams(file: RagdollFile, b: RagdollBone): void {
  const p = $('params');
  p.append(h('h3', '', b.bone));
  if (mirrorBone(file, b.bone))
    p.append(
      checkRow(
        '左右一起',
        mirror,
        (v) => {
          mirror = v;
          storage.set(`${KEY}/mirror`, v ? '1' : '0');
        },
        '大小、質量、關節範圍改了，另一邊一起改（位置和軸不會）',
      ),
    );
  p.append(
    selectRow(
      '形狀',
      b.shape,
      [
        ['capsule', '膠囊'],
        ['box', '方塊'],
        ['sphere', '球'],
      ],
      (v) =>
        editBone(
          (x) => {
            // 換形狀時保留大概的大小
            const r = x.radius ?? Math.min(...(x.size ?? [0.1, 0.1, 0.1])) / 2;
            const len = x.shape === 'capsule' ? (x.length ?? 0) + r * 2 : (x.size?.[1] ?? r * 2);
            x.shape = v;
            if (v === 'box') {
              x.size = [r * 2, len, r * 2];
              delete x.radius;
              delete x.length;
            } else {
              x.radius = r;
              if (v === 'capsule') x.length = Math.max(0, len - r * 2);
              else delete x.length;
              delete x.size;
            }
          },
          true,
          true,
        ),
    ),
  );
  if (b.shape === 'box')
    for (const [i, label] of ['寬', '長', '厚'].entries())
      p.append(
        sliderRow(label, b.size![i], { min: 0.01, max: 1, step: 0.005 }, (v, done) =>
          editBone((x) => (x.size![i] = Math.max(0.005, v)), done),
        ),
      );
  else {
    p.append(
      sliderRow('半徑', b.radius!, { min: 0.01, max: 0.4, step: 0.005 }, (v, done) =>
        editBone((x) => (x.radius = Math.max(0.005, v)), done),
      ),
    );
    if (b.shape === 'capsule')
      p.append(
        sliderRow(
          '長度',
          b.length!,
          { min: 0, max: 1, step: 0.005, title: '中間直線段的長度（不含兩端的半球）' },
          (v, done) => editBone((x) => (x.length = Math.max(0, v)), done),
        ),
      );
  }
  p.append(
    vecRow('位置', b.offset ?? [0, 0, 0], (v) => editBone((x) => (x.offset = v), true, true)),
    sliderRow(
      '質量比例',
      b.mass,
      { min: 0.005, max: 0.5, step: 0.005, title: '佔總質量的比例（全部加起來不用剛好是 1）' },
      (v, done) => editBone((x) => (x.mass = Math.max(0.001, v)), done),
    ),
  );
  const j = b.joint;
  if (j) {
    p.append(
      h('h3', '', `和「${b.parent}」的關節`),
      selectRow(
        '種類',
        j.type,
        [
          ['ball', '球窩（肩膀、髖部、脖子）'],
          ['hinge', '鉸鏈（膝蓋、手肘）'],
        ],
        (v) =>
          editBone(
            (x) => {
              const old = x.joint!;
              if (old.type === v) return;
              const dir = x.direction ?? [0, 1, 0];
              // 鉸鏈的軸要和骨頭垂直；球窩的軸是骨頭的方向
              const side: [number, number, number] = Math.abs(dir[0]) < 0.7 ? [1, 0, 0] : [0, 1, 0];
              x.joint =
                v === 'hinge'
                  ? { type: 'hinge', axis: side, limits: [-5, 120] }
                  : { type: 'ball', axis: [...dir], swing: 45, twist: [-30, 30] };
            },
            true,
            true,
          ),
      ),
    );
    const range = (key: 'limits' | 'twist', labels: [string, string]) => {
      for (const i of [0, 1] as const)
        p.append(
          sliderRow(labels[i], (j[key] ?? [-45, 45])[i], { min: -180, max: 180, step: 1 }, (v, done) =>
            editBone((x) => {
              const r = [...(x.joint![key] ?? [-45, 45])] as [number, number];
              r[i] = Math.max(-180, Math.min(180, v));
              // 最小不能超過最大
              if (r[0] > r[1]) r[1 - i] = r[i];
              x.joint![key] = r;
            }, done),
          ),
        );
    };
    if (j.type === 'hinge') range('limits', ['最小角度', '最大角度']);
    else {
      p.append(
        sliderRow('擺動', j.swing ?? 45, { min: 0, max: 170, step: 1, title: '可以往旁邊擺幾度' }, (v, done) =>
          editBone((x) => (x.joint!.swing = Math.max(0, Math.min(179, v))), done),
        ),
      );
      range('twist', ['扭轉最小', '扭轉最大']);
    }
    p.append(
      vecRow('軸', j.axis, (v) => {
        if (Math.hypot(...v) < 1e-6) return toast('軸不能是 0', true);
        editBone((x) => (x.joint!.axis = v), true, true);
      }),
      h('div', 'hint', '0 度是模型原本的姿勢（T 字或 A 字）。'),
    );
    const del = button('刪除這一段', () => removeBone(b.bone), 'danger');
    del.title = '這根骨頭改成跟著它接著的那一段；接在它上面的改接到上一段';
    p.append(del);
  }
}

function removeBone(name: string): void {
  editRagdoll((f) => {
    const b = f.bones.find((x) => x.bone === name);
    if (!b?.parent) return;
    for (const c of f.bones) if (c.parent === name) c.parent = b.parent;
    f.bones = f.bones.filter((x) => x !== b);
    selectedBone = b.parent;
  });
}

async function leaveRagdoll(): Promise<boolean> {
  return !ragdoll.dirty || showConfirm('目前的布娃娃還沒存檔，要放棄修改嗎？', { ok: '放棄修改', danger: true });
}

async function generate(): Promise<void> {
  const scene = stage?.modelScene;
  if (!scene) return;
  stage!.stopFall();
  const { file, missing } = autoRagdoll(scene, { model: modelUrl });
  if (!file) {
    const names = stage!.boneNames;
    return showAlert(
      names.length
        ? `看不懂這個模型的骨頭名稱，找不到：${missing.join('、')}。\n支援 Mixamo、VRM、Unreal、Rigify 的命名。\n\n這個模型的骨頭：${names.slice(0, 30).join('、')}${names.length > 30 ? '…' : ''}`
        : '這個模型沒有骨架，不能做布娃娃。',
    );
  }
  const doc = ragdoll.value;
  if (doc) {
    if (!(await showConfirm('要用自動產生的結果換掉目前每一段的設定嗎？（可以復原）', { ok: '換掉' }))) return;
    selectedBone = file.bones[0].bone;
    editRagdoll((f) => {
      f.model = file.model;
      f.bones = file.bones;
    });
  } else {
    ragdoll.reset({ name: null, file }, false);
    selectedBone = file.bones[0].bone;
    syncRagdollStage();
    render();
  }
  toast(
    missing.length
      ? `產生了 ${file.bones.length} 段；找不到：${missing.join('、')}`
      : `產生了 ${file.bones.length} 段，按「試摔」看看`,
  );
}

async function openRagdoll(name: string): Promise<void> {
  if (name === ragdoll.value?.name || !(await leaveRagdoll())) return;
  try {
    ragdoll.reset({ name, file: await readRagdoll(name) });
  } catch (error) {
    return toast(`打開 ${name} 失敗：${(error as Error).message}`, true);
  }
  selectedBone = ragdoll.value!.file.bones[0].bone;
  storage.remove(ragdoll.key);
  storage.set(`${KEY}/last-ragdoll`, name);
  stage?.stopFall();
  if (tab === 'ragdoll') syncRagdollStage();
  render();
}

async function saveRagdollAs(): Promise<boolean> {
  const doc = ragdoll.value;
  if (!doc) return false;
  const base = (doc.file.model ?? 'character')
    .split('/')
    .pop()!
    .replace(/\.\w+$/, '')
    .replace(/[^\w-]+/g, '-')
    .toLowerCase();
  const input = await showPrompt(
    '布娃娃設定檔的名稱（英數字、-、_）',
    freeName(
      base || 'character',
      ragdolls.map((r) => r.name.replace('.ragdoll.json', '')),
    ),
    {
      ok: '儲存',
      validate: (v) => {
        const n = ragdollNameOf(v);
        if (!n) return '只能用英數字、-、_';
        return ragdolls.some((r) => r.name === n) ? '已經有這個名稱了' : null;
      },
    },
  );
  if (input === null) return false;
  return writeCurrentRagdoll(ragdollNameOf(input)!);
}

async function writeCurrentRagdoll(name: string): Promise<boolean> {
  const doc = ragdoll.value!;
  try {
    const text = stringifyRagdollFile(doc.file);
    ragdolls = (await writeRagdoll(name, doc.file)).files;
    // 存檔會把數字取到小數四位：編輯中的內容跟著一樣
    doc.file = parseRagdollFile(text);
    doc.name = name;
    ragdoll.markSaved();
    storage.set(`${KEY}/last-ragdoll`, name);
    toast(`已儲存 ${ragdollUrlOf(name)}`);
    return true;
  } catch (error) {
    toast(`儲存失敗：${(error as Error).message}`, true);
    return false;
  } finally {
    render();
  }
}

async function removeRagdoll(): Promise<void> {
  const name = ragdoll.value?.name;
  if (
    !name ||
    !(await showConfirm(`要刪除 ${ragdollUrlOf(name)} 嗎？用到它的角色會倒不下去。`, { ok: '刪除', danger: true }))
  )
    return;
  try {
    ragdolls = (await deleteRagdoll(name)).files;
  } catch (error) {
    return toast(`刪除失敗：${(error as Error).message}`, true);
  }
  stage?.stopFall();
  ragdoll.reset(null);
  storage.remove(ragdoll.key);
  syncRagdollStage();
  render();
}

// ───────── 存檔 ─────────

let saving = false;
/** 回傳有沒有存好 */
async function save(): Promise<boolean> {
  if (saving) return false;
  saving = true;
  try {
    if (tab === 'ragdoll') {
      if (!ragdoll.value) return false;
      return await (ragdoll.value.name ? writeCurrentRagdoll(ragdoll.value.name) : saveRagdollAs());
    }
    const doc = settings.value;
    const { updated } = await writeSettings(doc.file, doc.renames);
    doc.file = parsePhysicsSettings(stringifyPhysicsSettings(doc.file));
    // 已經套用到場景檔的改名：復原時不能再套用一次，復原記錄重新開始
    if (doc.renames.length) {
      doc.renames = [];
      settings.undoStack.length = settings.redoStack.length = 0;
    }
    settings.markSaved();
    exists = true;
    postSettings();
    await refreshUsage();
    toast(updated.length ? `已儲存，也更新了 ${updated.join('、')}` : '已儲存物理設定');
    render();
    return true;
  } catch (error) {
    toast(`儲存失敗：${(error as Error).message}`, true);
    return false;
  } finally {
    saving = false;
  }
}

async function refreshUsage(): Promise<void> {
  usage = await readUsage().catch(() => usage);
}

/** 在遊戲裡使用的寫法 */
function showUsage(): void {
  const name = selectedLayer === 'default' ? (settings.value.file.layers[1] ?? 'default') : selectedLayer;
  const text = {
    layers: `場景檔：<Collider layer="${name}" />\n\n程式：\nCollider.with({ layer: '${name}' })\nphysics.raycast(from, dir, 100, { layers: ['${name}'] })`,
    materials: `場景檔：<Collider material="${selectedMaterial || 'ice'}" />\n\n程式：\nCollider.with({ material: '${selectedMaterial || 'ice'}' })`,
    world:
      'PhysicsPlugin.create() 會自動讀 public/physics/project.physics.json。\n\n執行中改重力：\nphysics.gravity = { x: 0, y: -1.62, z: 0 }',
    ragdoll: `engine.use(new RagdollPlugin())\n\n場景檔（和 Model 同一個物件）：\n<Ragdoll src="${ragdollUrlOf(ragdoll.value?.name ?? 'soldier.ragdoll.json')}" />\n\n倒下：world.require(e, Ragdoll).active = true\n站起來：active = false（花 blend 秒混回動畫）\n推一下：ragdolls.applyImpulse(e, { x: 0, y: 50, z: 200 })`,
  }[tab];
  void showAlert(text, { title: '在遊戲裡使用' });
}

// ───────── 事件 ─────────

$('saveBtn').addEventListener('click', () => void save());
$('undoBtn').addEventListener('click', () => history(false));
$('redoBtn').addEventListener('click', () => history(true));
$('usageBtn').addEventListener('click', showUsage);

const typing = (t: EventTarget | null) =>
  t instanceof HTMLTextAreaElement ||
  (t instanceof HTMLInputElement && !['range', 'checkbox', 'button'].includes(t.type));
addEventListener('keydown', (e) => {
  if (dialogOpen() || document.querySelector('.dlg-backdrop')) return;
  const mod = e.metaKey || e.ctrlKey;
  const key = e.key.toLowerCase();
  if (mod && key === 's') {
    e.preventDefault();
    // 正在打字的欄位先確定
    (document.activeElement as HTMLElement | null)?.blur();
    void save();
  } else if (typing(e.target)) return;
  else if (mod && (key === 'z' || key === 'y')) {
    e.preventDefault();
    history(key === 'y' || e.shiftKey);
  }
});
addEventListener('beforeunload', (e) => {
  if (settings.dirty || ragdoll.dirty) e.preventDefault();
});

if (import.meta.hot)
  import.meta.hot.on('hero:file-changed', async (data: { path: string }) => {
    if (saving) return;
    if (data.path === 'physics/project.physics.json') {
      if (!settings.dirty) await loadSettings();
      else if (embedded) await mergeFromDisk();
      else return toast('物理設定檔在別的地方改過了：在這裡存檔會蓋掉那些修改', true);
    } else if (data.path.endsWith('.ragdoll.json')) {
      ragdolls = await listRagdolls().catch(() => ragdolls);
      const doc = ragdoll.value;
      if (doc?.name && ragdollUrlOf(doc.name) === data.path && !ragdoll.dirty) {
        const file = await readRagdoll(doc.name).catch(() => null);
        if (file && JSON.stringify(file) !== JSON.stringify(doc.file)) {
          ragdoll.reset({ name: doc.name, file });
          fixSelection();
          if (tab === 'ragdoll') syncRagdollStage();
        }
      }
    } else return;
    render();
  });

// ───────── 開始 ─────────

async function loadSettings(): Promise<void> {
  const r = await readSettings();
  if (r.error) await showAlert(`物理設定檔不正確，先用新的內容開始（按儲存會蓋掉原本的檔案）：\n${r.error}`);
  exists = r.file !== null || r.error !== undefined;
  const same = r.file && JSON.stringify(r.file) === JSON.stringify(settings.value.file);
  if (!same) settings.reset({ file: r.file ?? createPhysicsSettings(), renames: [] });
  fixSelection();
  stage?.setSettings(settings.value.file);
  postSettings();
}

async function start(): Promise<void> {
  if (embedded) return startEmbedded();
  try {
    [ragdolls, models] = await Promise.all([listRagdolls(), listModels(), loadSettings(), refreshUsage()]);
  } catch (error) {
    toast(`讀取專案失敗：${(error as Error).message}`, true);
  }
  const backup = storage.getJson<SettingsDoc | null>(settings.key, null);
  if (backup?.file && JSON.stringify(backup.file) !== JSON.stringify(settings.value.file)) {
    if (await showConfirm('物理設定有上次沒存檔的修改（自動備份），要恢復嗎？', { ok: '恢復' }))
      settings.edit((d) => Object.assign(d, backup));
    else storage.remove(settings.key);
  }
  const askedMaterial = params.get('material');
  if (askedMaterial) selectedMaterial = askedMaterial;
  selectedLayer = params.get('layer') ?? 'default';
  fixSelection();

  modelUrl = params.get('model') ?? storage.get(`${KEY}/model`) ?? '';
  if (!models.some((m) => m.path === modelUrl)) modelUrl = models[0]?.path ?? '';
  const asked = params.get('ragdoll');
  const rag = asked ? ragdollNameOf(asked.split('/').pop()!) : storage.get(`${KEY}/last-ragdoll`);
  const lostRagdoll = storage.getJson<RagdollDoc | null>(ragdoll.key, null);
  if (
    lostRagdoll?.file &&
    !asked &&
    (await showConfirm('布娃娃有上次沒存檔的修改（自動備份），要恢復嗎？', { ok: '恢復' }))
  ) {
    ragdoll.reset(lostRagdoll, false);
    selectedBone = lostRagdoll.file.bones[0]?.bone ?? '';
  } else if (rag && ragdolls.some((r) => r.name === rag)) await openRagdoll(rag);
  else if (asked) toast(`找不到布娃娃設定 ${asked}`, true);
  else if (!params.get('model') && ragdolls.length) await openRagdoll(ragdolls[0].name);

  const wanted =
    params.get('tab') ?? (askedMaterial ? 'materials' : asked ? 'ragdoll' : (storage.get(`${KEY}/tab`) ?? 'layers'));
  tab = TABS.find(([id]) => id === wanted)?.[0] ?? 'layers';
  setTab(tab);
  await openStage();
}

async function openStage(): Promise<void> {
  try {
    stage = await PhysicsStage.create($('stage'));
  } catch (error) {
    return toast(`3D 畫面打不開：${(error as Error).message}`, true);
  }
  stage.onModel = (error) => {
    if (error) toast(`模型載入失敗：${error}`, true);
    if (tab === 'ragdoll') render();
  };
  stage.onPick = (bone) => bone && selectBone(bone);
  stage.setSettings(settings.value.file);
  setTab(tab);
  setInterval(renderReadout, 200);
}

// ───────── 嵌在 3D 場景編輯器的浮動面板裡 ─────────

/** 從哪個物件打開的（挑選、新增、複製一份給它用） */
let embedTarget: string | null = null;
let embedUsers: string[] = [];
/** 物件指定的名稱（專案裡可能還沒有這份） */
let embedWanted = '';
let embedPreview = embedded && storage.get(`${KEY}/embed-preview`) === '1';
let stageOpening: Promise<void> | null = null;
let settingsFrame = 0;

function postParent(msg: PhysicsEmbedReply): void {
  if (embedded)
    window.parent.postMessage({ heroPhysics: msg } satisfies PhysicsEnvelope<PhysicsEmbedReply>, location.origin);
}

/** 編輯中的設定送給場景編輯器（每幀最多一次） */
function postSettings(): void {
  if (!embedded || settingsFrame) return;
  settingsFrame = requestAnimationFrame(sendSettings);
}
function sendSettings(): void {
  cancelAnimationFrame(settingsFrame);
  settingsFrame = 0;
  const { dirty, value } = settings;
  postParent({ type: 'settings', file: dirty || exists ? value.file : null, dirty });
}

function refreshEmbedBar(): void {
  if (!embedded) return;
  const { dirty } = settings;
  const known = selectedMaterial !== '';
  const names = dirty ? changedMaterials(settings.savedValue.file, settings.value.file) : [];
  const users = $('embedUsers');
  users.hidden = !known || !embedUsers.length;
  users.textContent = `${embedUsers.length} 個物件用到`;
  users.title = `這個場景裡用到它的物件（改了都會跟著變）：\n${embedUsers.join('\n')}`;
  $('embedCopyBtn').hidden = !known || embedTarget === null;
  $<HTMLButtonElement>('embedUndoBtn').disabled = !settings.undoStack.length;
  $<HTMLButtonElement>('embedRedoBtn').disabled = !settings.redoStack.length;
  $<HTMLButtonElement>('embedDiscardBtn').disabled = !dirty;
  $<HTMLButtonElement>('embedSaveBtn').disabled = !dirty;
  $('embedSaveBtn').title = `儲存物理設定（⌘/Ctrl+S）${names.length ? `\n改過的材質：${names.join('、')}` : ''}`;
  const full = $<HTMLButtonElement>('embedOpenBtn');
  full.disabled = dirty;
  full.title = dirty
    ? '先儲存或放棄修改，才能用完整的物理編輯器打開'
    : '在新分頁用完整的物理編輯器打開（改名、刪除在那裡）';
}

/** 物件還沒有物理材質：挑現有的，或新增一份 */
function renderPicker(p: HTMLElement, materials: Record<string, PhysicsMaterial>): void {
  const names = Object.keys(materials);
  if (embedTarget === null)
    return void p.append(h('div', 'hint', '在場景裡選一個有碰撞體的物件，按「編輯物理材質…」。'));
  const key = embedTarget;
  if (embedWanted) p.append(h('div', 'problem', `⚠ 專案裡沒有物理材質「${embedWanted}」`));
  const chips = (title: string, items: HTMLElement[]) => {
    const box = h('div', 'chips');
    box.append(...items);
    p.append(h('h3', '', title), box);
  };
  if (names.length)
    chips(
      '這個物件用現有的',
      names.map((n) => {
        const b = button(n, () => postParent({ type: 'assign', target: key, material: n }), 'small');
        b.dataset.use = n;
        return b;
      }),
    );
  chips('新增一份給這個物件', [
    ...MATERIAL_PRESETS.filter((x) => !names.includes(x.id)).map((x) => {
      const b = button(x.label, () => void createForTarget(x.id, x.value), 'small');
      b.dataset.preset = x.id;
      return b;
    }),
    button('自訂…', () => void askNewForTarget('新物理材質的名稱', embedWanted || 'material'), 'small'),
  ]);
  p.append(h('div', 'hint', '新增後會直接存進專案的物理設定，其他物件、其他場景也能用。'));
}

async function askNewForTarget(title: string, base: string, value?: PhysicsMaterial): Promise<void> {
  const used = Object.keys(settings.value.file.materials ?? {});
  const name = await showPrompt(`${title}（英數字、-、_）`, freeName(base, used), {
    ok: '新增',
    validate: (v) => nameError(v, used),
  });
  if (name !== null) await createForTarget(name, value ?? { friction: 0.5, restitution: 0 });
}

/**
 * 新增物理材質、存檔，物件改用它。複製時原本那份還沒存的修改留在新的這份，原本的回到存檔的樣子
 */
async function createForTarget(name: string, value: PhysicsMaterial): Promise<void> {
  const key = embedTarget;
  if (key === null || saving) return;
  const from = selectedMaterial;
  const original = settings.savedValue.file.materials?.[from];
  edit((d) => {
    d.file.materials = { ...d.file.materials, [name]: structuredClone(value) };
    if (original) d.file.materials[from] = original;
  });
  if (!(await save())) return history(false);
  // 物件已經用它了：不能再復原到沒有這份材質的時候
  settings.undoStack.length = settings.redoStack.length = 0;
  renderHeader();
  postParent({ type: 'assign', target: key, material: name });
}

/** 磁碟上的設定被別的地方改了，這裡還有沒存的修改：合在一起 */
async function mergeFromDisk(): Promise<void> {
  const { file } = await readSettings().catch(() => ({ file: null }));
  const saved = settings.savedValue.file;
  if (!file || JSON.stringify(file) === JSON.stringify(saved)) return;
  const merged = mergeMaterials(saved, settings.value.file, file);
  settings.reset({ file, renames: [] });
  settings.edit((d) => {
    d.file = merged;
  });
  fixSelection();
  stage?.setSettings(merged);
  postSettings();
}

function discardSettings(): void {
  settings.reset(settings.savedValue);
  fixSelection();
  stage?.setSettings(settings.value.file);
  // 馬上送：關閉後面板會藏起來，不會再有下一幀
  sendSettings();
  render();
}

async function setEmbedPreview(on: boolean): Promise<void> {
  embedPreview = on;
  storage.set(`${KEY}/embed-preview`, on ? '1' : '0');
  $<HTMLInputElement>('embedPreviewCheck').checked = on;
  document.body.classList.toggle('embed-preview', on);
  if (on && !stage) await (stageOpening ??= openStage().finally(() => (stageOpening = null)));
  stage?.setPaused(!embedPreview);
}

async function onEmbedRequest(req: PhysicsEmbedRequest): Promise<void> {
  if (req.type === 'users') {
    embedUsers = req.users;
    refreshEmbedBar();
  } else if (req.type === 'open') {
    embedTarget = req.target;
    embedUsers = req.users;
    embedWanted = req.material;
    selectedMaterial = settings.value.file.materials?.[req.material] ? req.material : '';
    stage?.setPaused(!embedPreview);
    stage?.setBench({ material: selectedMaterial });
    render();
    await refreshUsage();
    // 拖滑桿時不重畫參數（會換掉正在拖的滑桿）
    if (!settings.dirty) render();
  } else if (req.type === 'close') {
    if (dialogOpen()) return;
    if (settings.dirty) {
      const names = changedMaterials(settings.savedValue.file, settings.value.file).join('、');
      const ok = await showConfirm(`物理材質${names ? `「${names}」` : ''}有還沒存檔的修改，關掉會放棄。`, {
        ok: '放棄修改',
        cancel: '繼續編輯',
        danger: true,
      });
      if (!ok) return;
      discardSettings();
    }
    stage?.setPaused(true);
    postParent({ type: 'closed' });
  }
}

async function startEmbedded(): Promise<void> {
  document.body.classList.add('embed');
  $('embedUndoBtn').addEventListener('click', () => history(false));
  $('embedRedoBtn').addEventListener('click', () => history(true));
  $('embedSaveBtn').addEventListener('click', () => void save());
  $('embedDiscardBtn').addEventListener('click', discardSettings);
  $('embedCopyBtn').addEventListener('click', () => {
    const m = settings.value.file.materials?.[selectedMaterial];
    if (m) void askNewForTarget('複製一份給這個物件：新物理材質的名稱', `${selectedMaterial}-copy`, structuredClone(m));
  });
  $('embedOpenBtn').addEventListener('click', () => {
    const q = new URLSearchParams({ tab: 'materials', material: selectedMaterial });
    window.open(`/physics-editor.html?${q}`, 'hero-physics-editor');
  });
  $('embedPreviewCheck').addEventListener('change', () =>
    setEmbedPreview($<HTMLInputElement>('embedPreviewCheck').checked),
  );
  addEventListener('message', (e: MessageEvent) => {
    if (e.origin !== location.origin || e.source !== window.parent) return;
    const req = (e.data as Partial<PhysicsEnvelope<PhysicsEmbedRequest>> | null)?.heroPhysics;
    if (req && typeof req === 'object' && typeof req.type === 'string') void onEmbedRequest(req);
  });
  tab = 'materials';
  try {
    await Promise.all([loadSettings(), refreshUsage()]);
  } catch (error) {
    toast(`讀取專案失敗：${(error as Error).message}`, true);
  }
  render();
  postParent({ type: 'ready' });
  await setEmbedPreview(embedPreview);
}

const started = start();

// 開發時看得到的全域變數（除錯、UI 檢查用）
Object.assign(window, {
  physicsEditor: {
    started,
    settings,
    ragdoll,
    get stage() {
      return stage;
    },
    get tab() {
      return tab;
    },
    setTab,
    selectBone,
  },
});
