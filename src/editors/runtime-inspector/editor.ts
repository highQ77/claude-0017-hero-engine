/**
 * 執行期檢查器：連到執行中的遊戲，看實體、元件的即時數值並直接改，暫停、逐幀、時間縮放，開關系統，看外掛與資源。
 * 改的是記憶體裡的值；「寫回場景檔」把從場景檔載入的物件的修改存進檔案（changes.ts）。
 * 連線在 link.ts，遊戲那端是 src/scene/runtimeDebug.ts。
 * 網址參數：?open=1 直接在中間打開遊戲。
 */
import { parseSceneFile, prefabPaths } from '../../scene';
import {
  type DebugInfo,
  type DebugInput,
  type DebugSource,
  type DebugTree,
  type DebugValue,
  READ_ONLY,
} from '../../scene/runtimeDebug';
import { type DocKind, prefabName, readFile, saveFileText } from '../s3d-editor/files';
import { showConfirm } from '../shared/dialog';
import { h } from '../shared/dom';
import { requestText } from '../shared/http';
import { type LiveEditor, liveUrl } from '../shared/liveEditor';
import { storage } from '../shared/storage';
import { type Change, applyChanges, changeKey, mergePatch, sceneText, syncPatches, whyNot } from './changes';
import { RuntimeLink } from './link';
import { type TreeRow, labelOf, treeRows } from './tree';
import { type ValueHost, type ValueView, inputOf, shapeOf, valueRow } from './values';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const ROW = 24;
const TREE_MS = 500;
const ENTITY_MS = 150;

const link = new RuntimeLink();
let gameId: string | null = null;
let tree: DebugTree | null = null;
let rows: TreeRow[] = [];
let info: DebugInfo | null = null;
let selected: number | null = null;
const collapsed = new Set<number>();
let tab: 'game' | 'changes' | 'systems' | 'resources' = 'game';
/** 選到的實體在場景檔的哪裡（場景重新載入後用它找回來） */
let source: DebugSource | null = null;
/** 這次的修改（依發生的順序） */
const changes = new Map<string, Change>();

let toastTimer = 0;
function toast(message: string, ok = false): void {
  $('toast').classList.toggle('ok', ok);
  $('toast').textContent = message;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => $('toast').classList.remove('show'), 4000);
}

/** 使用者按下的操作：失敗時顯示原因 */
const attempt = (p: Promise<unknown>) =>
  p.catch((error: Error) => {
    toast(error.message);
  });

// ───────── 連線 ─────────

function connect(id: string | null): void {
  if (id === gameId) return;
  gameId = id;
  tree = info = null;
  rows = [];
  changes.clear();
  setPicking(false);
  collapsed.clear();
  select(null);
  renderGames();
  renderTree();
  renderInfo();
  if (id) {
    void pollTree().then(() => findAgain(id));
    void pollInfo();
  }
}

function renderGames(): void {
  const el = $<HTMLSelectElement>('gameSelect');
  const none = h('option', '', link.games.size ? '選一個遊戲' : '沒有開著的遊戲');
  none.value = '';
  el.replaceChildren(
    none,
    ...[...link.games.values()].map((g) => {
      const o = h('option', '', `${g.title || g.url}${g.embedded ? '（這裡）' : ''}`);
      o.value = g.id;
      o.title = g.url;
      return o;
    }),
  );
  el.value = gameId ?? '';
}

link.onChange = () => {
  if (gameId && !link.games.has(gameId)) connect(null);
  // 還沒選時自動連：在這裡打開的優先
  if (!gameId) {
    const games = [...link.games.values()];
    // 已經在這裡打開（可能正在重新載入）：等它，不要跳去連別的分頁
    const embedded = games.find((g) => g.embedded);
    connect((document.querySelector('#gameFrame') ? embedded : (embedded ?? games[0]))?.id ?? null);
  }
  renderGames();
};
$<HTMLSelectElement>('gameSelect').onchange = (e) => connect((e.target as HTMLSelectElement).value || null);

function openGame(): void {
  let frame = document.querySelector<HTMLIFrameElement>('#gameFrame');
  if (frame) frame.contentWindow?.location.reload();
  else {
    frame = h('iframe');
    frame.id = 'gameFrame';
    frame.title = '遊戲';
    frame.src = '/';
    $('gamePage').replaceChildren(frame);
    $('openBtn').textContent = '重新載入遊戲';
    connect(null);
  }
  setTab('game');
}
$('openBtn').onclick = openGame;

/** 定時問；上一次還沒回答時不重複問 */
function poller(ms: number, fn: () => Promise<void>): () => Promise<void> {
  let busy = false;
  const run = async () => {
    if (busy || !gameId) return;
    busy = true;
    try {
      await fn();
    } catch {
      /* 遊戲關閉或沒有回應：下一次再問 */
    } finally {
      busy = false;
    }
  };
  setInterval(run, ms);
  return run;
}

// ───────── 實體 ─────────

const pollTree = poller(TREE_MS, async () => {
  const id = gameId!;
  const next = await link.ask(id, 'tree', { hash: tree?.hash });
  if (!next || id !== gameId) return;
  tree = next;
  renderTree();
});

function renderTree(): void {
  rows = tree ? treeRows(tree, $<HTMLInputElement>('search').value, collapsed) : [];
  $('treeRows').style.height = `${rows.length * ROW + 8}px`;
  $('treeFoot').textContent = tree ? `${tree.entities.length} 個實體、${tree.types.length} 種元件` : '';
  paintTree();
}

/** 只畫看得到的列：上萬個實體也不會卡 */
function paintTree(): void {
  const box = $('tree');
  const from = Math.max(0, Math.floor(box.scrollTop / ROW) - 5);
  const to = Math.min(rows.length, Math.ceil((box.scrollTop + box.clientHeight) / ROW) + 5);
  $('treeRows').replaceChildren(
    ...rows.slice(from, to).map((r, i) => {
      const el = h(
        'div',
        `t-row${r.e === selected ? ' selected' : ''}${r.dim ? ' dim' : ''}${r.unnamed ? ' unnamed' : ''}`,
      );
      el.style.top = `${(from + i) * ROW + 4}px`;
      el.style.paddingLeft = `${r.depth * 14}px`;
      el.dataset.e = String(r.e);
      el.title = `${r.types.join('、')}${r.scene ? `\n場景：${r.scene}` : ''}`;
      const arrow = h('span', 'arrow', r.children ? (r.collapsed ? '▶' : '▼') : '');
      if (r.children) arrow.dataset.toggle = '1';
      el.append(arrow, h('span', 'n', r.label), h('small', '', `#${r.e}`));
      return el;
    }),
  );
}
$('tree').onscroll = paintTree;
new ResizeObserver(paintTree).observe($('tree'));
$('search').oninput = renderTree;
$('tree').onclick = (event) => {
  const target = event.target as HTMLElement;
  const row = target.closest<HTMLElement>('.t-row');
  if (!row) return;
  const e = Number(row.dataset.e);
  if (target.dataset.toggle) {
    if (!collapsed.delete(e)) collapsed.add(e);
    renderTree();
  } else select(e);
};
$('tree').onkeydown = (event) => {
  const at = rows.findIndex((r) => r.e === selected);
  const row = rows[at];
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const next = rows[Math.max(0, Math.min(rows.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))];
    if (next) select(next.e);
  } else if (row?.children && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    if (event.key === 'ArrowLeft') collapsed.add(row.e);
    else collapsed.delete(row.e);
    renderTree();
  } else return;
  event.preventDefault();
};

function select(e: number | null, reveal = true): void {
  selected = e;
  source = null;
  $('entityBar').hidden = true;
  views = null;
  $('components').replaceChildren(h('div', 'empty', e === null ? '選一個實體，看它的元件' : '讀取中…'));
  if (reveal && e !== null && tree) {
    // 收起來的上層打開，捲到看得到
    const parents = new Map(tree.entities.map((x) => [x.e, x.parent]));
    for (let p = parents.get(e); p != null; p = parents.get(p)) collapsed.delete(p);
    renderTree();
    const top = rows.findIndex((r) => r.e === e) * ROW;
    const box = $('tree');
    if (top >= 0 && (top < box.scrollTop || top + ROW * 2 > box.scrollTop + box.clientHeight))
      box.scrollTop = top - box.clientHeight / 2;
  }
  paintTree();
  const x = tree?.entities.find((y) => y.e === e);
  $('entityTitle').textContent = x
    ? `${labelOf(
        x.name,
        x.c.map((i) => tree!.types[i]),
      )}　#${e}`
    : '元件';
  if (e !== null) void pollEntity();
}

// ───────── 元件 ─────────

let views: { shape: string; items: ValueView[] } | null = null;

const labelFor = (e: number): string => {
  const x = tree?.entities.find((y) => y.e === e);
  return x
    ? labelOf(
        x.name,
        x.c.map((i) => tree!.types[i]),
      )
    : `#${e}`;
};

/** 修改有增減、換了內容 */
function changesUpdated(): void {
  const savable = [...changes.values()].filter((c) => !whyNot(c)).length;
  $<HTMLButtonElement>('revertBtn').disabled = changes.size === 0;
  $<HTMLButtonElement>('saveBtn').disabled = savable === 0;
  $('saveBtn').textContent = savable ? `寫回場景檔（${savable}）` : '寫回場景檔';
  const b = $('tabs').querySelector('[data-tab="changes"]');
  if (b) b.textContent = changes.size ? `修改（${changes.size}）` : '修改';
  renderList();
}

const hostOf = (e: number, component: string): ValueHost => ({
  readOnly: READ_ONLY.has(component),
  original: (path) => changes.get(changeKey({ kind: 'set', e, component, path }))?.original,
  change(path, value, old) {
    const key = changeKey({ kind: 'set', e, component, path });
    const known = changes.get(key);
    const c: Change = known ?? {
      kind: 'set',
      e,
      label: labelFor(e),
      source,
      component,
      path,
      original: Array.isArray(old) ? [...old] : old,
      file: null,
    };
    c.value = value;
    changes.set(key, c);
    void attempt(
      link
        .ask(gameId!, 'set', { e, component, path, value })
        .then((r) => {
          c.file = mergePatch(c.file, r.file);
          syncPatches(changes.values(), e, component, r.file);
          changesUpdated();
        })
        .catch((error: Error) => {
          if (!known) changes.delete(key);
          changesUpdated();
          throw error;
        }),
    );
  },
  revert: (path) => void attempt(revert(changeKey({ kind: 'set', e, component, path }))),
  select,
});

/** 還原一項修改；銷毀的還原不了（重新載入遊戲才會回來） */
async function revert(key: string): Promise<void> {
  const c = changes.get(key);
  if (!c || !gameId) return;
  const { e, component } = c;
  if (c.kind === 'destroy') throw new Error('銷毀的物件要重新載入遊戲才會回來');
  if (c.kind === 'set') {
    const { file } = await link.ask(gameId, 'set', { e, component, path: c.path, value: c.original! });
    syncPatches(changes.values(), e, component, file);
  } else if (c.kind === 'add') {
    await link.ask(gameId, 'remove', { e, component });
    forget((x) => x.e === e && x.component === component && x.kind === 'set');
  } else await link.ask(gameId, 'restore', { e, component });
  changes.delete(key);
  for (const old of c.dropped ?? []) changes.set(changeKey(old), old);
  changesUpdated();
}

/** 丟掉符合的修改（不還原遊戲裡的值） */
function forget(match: (c: Change) => boolean): void {
  for (const [key, c] of [...changes]) if (match(c)) changes.delete(key);
}

$('revertBtn').onclick = async () => {
  let lost = 0;
  const failed = new Set<string>();
  // 還原「移除元件」會把那個元件原本的欄位修改放回清單，所以每次重新拿最後一項
  for (;;) {
    const key = [...changes.keys()].reverse().find((k) => !failed.has(k));
    if (key === undefined) break;
    try {
      await revert(key);
    } catch {
      failed.add(key);
      lost++;
    }
  }
  if (lost) toast(`${lost} 項沒有還原（物件已經銷毀）：重新載入遊戲就會恢復`);
};

// ───────── 加、移除元件，銷毀實體 ─────────

async function removeComponent(e: number, component: string): Promise<void> {
  await link.ask(gameId!, 'remove', { e, component });
  const added = changes.has(changeKey({ kind: 'add', e, component, path: [] }));
  const dropped = [...changes.values()].filter((c) => c.e === e && c.component === component && c.kind === 'set');
  forget((c) => c.e === e && c.component === component && c.kind !== 'remove');
  // 剛才加上的又拿掉：等於沒有改
  if (!added) {
    const c: Change = { kind: 'remove', e, label: labelFor(e), source, component, path: [], file: null, dropped };
    changes.set(changeKey(c), c);
  }
  changesUpdated();
  void pollEntity();
}

async function addComponent(e: number, component: string): Promise<void> {
  const { file } = await link.ask(gameId!, 'add', { e, component });
  const c: Change = { kind: 'add', e, label: labelFor(e), source, component, path: [], file };
  changes.set(changeKey(c), c);
  changesUpdated();
  void pollEntity();
}

async function destroyEntity(e: number): Promise<void> {
  const family = new Set([e]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const x of tree?.entities ?? [])
      if (x.parent !== null && family.has(x.parent) && !family.has(x.e)) {
        family.add(x.e);
        grew = true;
      }
  }
  const label = labelFor(e);
  const more = family.size > 1 ? `和底下的 ${family.size - 1} 個物件` : '';
  if (
    !(await showConfirm(`${label}${more}會從執行中的遊戲消失，不能還原（重新載入遊戲會恢復）。`, {
      title: '銷毀這個物件',
      ok: '銷毀',
      danger: true,
    }))
  )
    return;
  const c: Change = { kind: 'destroy', e, label, source, component: '', path: [], file: null };
  await link.ask(gameId!, 'destroy', { e });
  forget((x) => family.has(x.e));
  changes.set(changeKey(c), c);
  changesUpdated();
  select(null);
  void pollTree();
}

/** 元件上面的一排：在哪個檔案、打開場景編輯器、加元件、銷毀 */
function renderEntityBar(e: number): void {
  const bar = $('entityBar');
  bar.hidden = false;
  const where = h('div', 'src', source ? `${source.file} → ${source.id}` : '程式產生的物件（不在場景檔裡）');
  const add = h('select');
  add.id = 'addComponent';
  add.title = '加上元件（用預設值）';
  const first = h('option', '', '＋ 加元件…');
  first.value = '';
  add.append(first);
  // 打開選單時才問有哪些
  const fill = async () => {
    if (add.options.length > 1) return;
    const list = await link.ask(gameId!, 'types', { e });
    if (add.options.length > 1) return;
    for (const t of list) {
      const o = h('option', '', t.savable ? t.name : `${t.name}（只在這次執行）`);
      o.value = t.name;
      add.append(o);
    }
  };
  add.onpointerenter = add.onfocus = () => void attempt(fill());
  add.onchange = () => {
    if (add.value) void attempt(addComponent(e, add.value));
  };
  const destroy = h('button', 'danger', '銷毀');
  destroy.id = 'destroyBtn';
  destroy.onclick = () => void attempt(destroyEntity(e));
  bar.replaceChildren(where);
  if (source) {
    const from = source;
    const open = h('button', '', '在場景編輯器打開 ↗');
    open.id = 'openSceneBtn';
    open.onclick = () =>
      window.open(
        `/s3d-editor.html?file=${encodeURIComponent(from.file)}&select=${encodeURIComponent(from.id)}`,
        'hero-s3d-editor',
      );
    bar.append(open);
  }
  bar.append(add, h('span', 'spacer'), destroy);
}

// ───────── 在遊戲畫面上點選 ─────────

let picking = false;
function setPicking(on: boolean): void {
  picking = on;
  $('pickBtn').classList.toggle('on', on);
  $('pickBtn').textContent = on ? '點一個物件…' : '在畫面上點選';
}
$('pickBtn').onclick = () => {
  if (!gameId) return;
  const on = !picking;
  setPicking(on);
  if (on) setTab('game');
  void attempt(
    link.ask(gameId, 'pick', { on }).catch((error: Error) => {
      setPicking(false);
      throw error;
    }),
  );
};
link.onPicked = async (game, e) => {
  if (game !== gameId) return;
  setPicking(false);
  if (e === null) return;
  await pollTree(); // 可能是剛產生的
  select(e);
};
addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && picking) $('pickBtn').click();
});

// ───────── 寫回場景檔 ─────────

const kindOf = (file: string): [DocKind, string] => {
  const prefab = prefabName(file);
  if (prefab) return ['prefab', prefab];
  if (!file.startsWith('scenes/')) throw new Error(`${file} 不在 public/scenes 或 public/prefabs 裡，不能寫回`);
  return ['scene', file.slice('scenes/'.length)];
};
const API: Record<DocKind, string> = { scene: '/__scenes/files/', prefab: '/__prefabs/files/' };

/** 讀檔、套用這個檔案的修改，得到新的內容（還沒寫） */
async function prepare(file: string, list: Change[]) {
  const [kind, name] = kindOf(file);
  const old = await requestText(API[kind] + encodeURIComponent(name));
  const data = parseSceneFile(old);
  data.prefabs = {};
  for (let todo = prefabPaths(data); todo.length; todo = prefabPaths(data).filter((p) => !data.prefabs![p]))
    await Promise.all(
      todo.map(async (p) => {
        const prefab = prefabName(p);
        if (!prefab) throw new Error(`${file} 用到的 ${p} 不在 public/prefabs 裡`);
        data.prefabs![p] = await readFile('prefab', prefab);
      }),
    );
  const result = applyChanges(data, list);
  return { file, kind, name, ...result, ...sceneText(old, result.data) };
}

async function saveChanges(): Promise<void> {
  const byFile = new Map<string, Change[]>();
  for (const c of changes.values()) {
    if (!c.source || whyNot(c)) continue;
    byFile.set(c.source.file, [...(byFile.get(c.source.file) ?? []), c]);
  }
  const plans = await Promise.all([...byFile].map(([file, list]) => prepare(file, list)));
  const failed = plans.flatMap((p) => p.failed);
  const todo = plans.filter((p) => p.done.length);
  const lines = [
    ...todo.map((p) => `${p.file}：${p.done.length} 項${p.rewritten ? '（要整個重寫，檔案裡的註解會不見）' : ''}`),
    ...failed.map(([c, why]) => `略過 ${describeChange(c)}：${why}`),
  ];
  if (!todo.length) return toast(lines.join('\n') || '沒有可以寫回的修改');
  if (!(await showConfirm(lines.join('\n'), { title: '寫回場景檔', ok: '寫回' }))) return;
  for (const p of todo) {
    // 畫面上已經是新的值：這次存檔不要重新載入場景，遊戲接著玩
    await link.ask(gameId!, 'keep', { file: p.file });
    await saveFileText(p.kind, p.name, p.text);
    for (const c of p.done) changes.delete(changeKey(c));
    changesUpdated();
  }
  toast(`已寫回 ${todo.map((p) => p.file).join('、')}`, true);
}
$('saveBtn').onclick = () => void attempt(saveChanges());

const KINDS: Record<Change['kind'], string> = { set: '改', add: '加上', remove: '移除', destroy: '銷毀' };
const describeChange = (c: Change) =>
  `${c.label}${c.component ? ` 的 ${[c.component, ...c.path].join('.')}` : ''}（${KINDS[c.kind]}）`;
const showInput = (v: DebugInput | undefined) =>
  v === undefined ? '' : Array.isArray(v) ? v.map((n) => +n.toFixed(3)).join(', ') : String(v);

const pollEntity = poller(ENTITY_MS, async () => {
  const e = selected;
  if (e === null) return;
  const id = gameId!;
  const data = await link.ask(id, 'entity', { e, highlight: $<HTMLInputElement>('outlineCheck').checked });
  if (e !== selected || id !== gameId) return;
  if (!data) {
    // 場景重新載入過：用場景檔裡的 id 找到新的實體
    const from = source;
    const again = from ? await link.ask(id, 'find', from) : null;
    if (e !== selected || id !== gameId) return;
    if (again !== null) {
      await pollTree();
      return select(again);
    }
    source = from;
    $('entityBar').hidden = true;
    views = null;
    $('components').replaceChildren(h('div', 'empty', '這個實體已經銷毀'));
    return;
  }
  source = data.source;
  const list = data.components;
  const shape = list.map((c) => c.name + shapeOf(c.value)).join('|');
  if (views?.shape === shape) {
    for (const [i, c] of list.entries()) views.items[i].update(c.value);
    return;
  }
  // 正在輸入時先不重建（陣列長度變了之類的），離開欄位再說
  if (views && $('components').contains(document.activeElement) && document.activeElement?.matches('input')) return;
  const closed = new Set(
    [...$('components').querySelectorAll<HTMLDetailsElement>('.comp:not([open])')].map((d) => d.dataset.name),
  );
  const items = list.map((c) => componentView(e, c.name, c.value, !closed.has(c.name)));
  views = { shape, items };
  renderEntityBar(e);
  followDebug(
    e,
    list.map((c) => c.name),
  );
  const scroll = $('components').scrollTop;
  $('components').replaceChildren(...items.map((x) => x.el));
  $('components').scrollTop = scroll;
});

function componentView(e: number, name: string, value: DebugValue, open: boolean): ValueView {
  const el = h('details', 'comp');
  el.dataset.name = name;
  el.open = open;
  const summary = h('summary', '', name);
  if (!READ_ONLY.has(name)) {
    const drop = h('button', 'icon-btn ghost drop', '✕');
    drop.title = '移除這個元件';
    drop.onclick = (event) => {
      event.preventDefault(); // 不要收合
      void attempt(removeComponent(e, name));
    };
    summary.append(drop);
  }
  if (name in DEBUG_PAGES) {
    const debug = h('button', 'debug', '即時除錯');
    debug.dataset.debug = name;
    debug.title = `在遊戲下面打開${DEBUG_PAGES[name].title}，看這個角色目前執行到哪裡`;
    debug.onclick = (event) => {
      event.preventDefault();
      void openDebug(name, e);
    };
    summary.append(debug);
  }
  el.append(summary);
  if (value.t !== 'object') {
    const view = valueRow('值', value, [], { ...hostOf(e, name), readOnly: true });
    el.append(view.el);
    return { el, update: view.update };
  }
  if (!value.fields.length) el.classList.add('tag');
  const host = hostOf(e, name);
  const list = value.fields.map(([k, v]) => valueRow(k, v, [k], host));
  el.append(...list.map((v) => v.el));
  return {
    el,
    update(next) {
      if (next.t === 'object') next.fields.forEach(([, v], i) => list[i].update(v));
    },
  };
}

// ───────── 行為樹、動畫狀態機的除錯面板 ─────────

/** 有即時除錯的元件 → 編輯器（shared/liveEditor.ts） */
const DEBUG_PAGES: Record<string, { page: string; title: string }> = {
  Brain: { page: 'bt-editor', title: '行為樹' },
  AnimationStateMachine: { page: 'anim-editor', title: '動畫狀態機' },
};
/** 面板正在看的角色；遊戲重新載入後用 source 或 name 找回來 */
let debugging: { component: string; e: number; source: DebugSource | null; name: string } | null = null;
const debugEditor = () =>
  (document.querySelector<HTMLIFrameElement>('#debugBody iframe')?.contentWindow as { liveEditor?: LiveEditor } | null)
    ?.liveEditor;

/** 面板裡有沒存的修改時先問 */
const mayDrop = async () =>
  !debugEditor()?.isDirty() ||
  (await showConfirm('除錯面板裡的修改還沒儲存，要放棄嗎？', { danger: true, ok: '放棄修改' }));

async function openDebug(component: string, e: number): Promise<void> {
  if (!gameId) return;
  const { page, title } = DEBUG_PAGES[component];
  const target = { game: gameId, entity: e };
  if (debugging?.component !== component) {
    if (!(await mayDrop())) return;
    // 換一個 iframe（直接改網址的話，瀏覽器會再問一次要不要離開）
    const frame = h('iframe');
    frame.title = title;
    frame.src = liveUrl(page, target, true);
    $('debugBody').replaceChildren(frame);
  } else {
    const editor = debugEditor();
    if (editor) editor.connect(target.game, target.entity);
    else document.querySelector<HTMLIFrameElement>('#debugBody iframe')!.src = liveUrl(page, target, true); // 還在載入
  }
  debugging = { component, e, source, name: tree?.entities.find((x) => x.e === e)?.name ?? '' };
  $('debugTitle').textContent = `${title}：${labelFor(e)} #${e}`;
  $('debugPanel').hidden = false;
}

/** 選了另一個也有這種元件的角色：面板跟著換 */
function followDebug(e: number, components: string[]): void {
  if (debugging && debugging.e !== e && components.includes(debugging.component))
    void openDebug(debugging.component, e);
}

async function closeDebug(): Promise<boolean> {
  if (!(await mayDrop())) return false;
  debugging = null;
  $('debugPanel').hidden = true;
  $('debugBody').replaceChildren();
  return true;
}
$('debugCloseBtn').onclick = () => void closeDebug();
$('debugWindowBtn').onclick = async () => {
  if (!debugging || !gameId) return;
  const { component, e } = debugging;
  const url = liveUrl(DEBUG_PAGES[component].page, { game: gameId, entity: e }, false);
  // 開成視窗而不是分頁：分頁會蓋住遊戲，遊戲就自動暫停了
  if (await closeDebug()) window.open(url, `hero-live-${component}`, 'popup,width=1280,height=800');
};

/** 遊戲重新載入後：除錯面板開著時，把原本的角色找回來 */
async function findAgain(id: string): Promise<void> {
  const want = debugging;
  if (!want) return;
  want.e = -1; // 新的遊戲裡編號可能剛好一樣，也要重新連
  for (let i = 0; i < 20; i++) {
    if (id !== gameId || selected !== null || debugging !== want) return;
    let e: number | null = null;
    if (want.source) e = await link.ask(id, 'find', want.source).catch(() => null);
    else if (!want.name)
      return; // 沒有名字的分不出是哪一個
    else if (tree) {
      const type = tree.types.indexOf(want.component);
      e = tree.entities.find((x) => x.name === want.name && x.c.includes(type))?.e ?? null;
    }
    if (e !== null) {
      await pollTree();
      if (selected === null) select(e);
      return;
    }
    await new Promise((r) => setTimeout(r, 500)); // 場景可能還在載入
  }
}

const DEBUG_H = 'hero-runtime-inspector/debug-height';
$('debugPanel').style.setProperty('--debug-h', storage.get(DEBUG_H) ?? '');
$('debugSplit').onpointerdown = (down) => {
  const split = $('debugSplit');
  split.setPointerCapture(down.pointerId);
  split.onpointermove = (event) =>
    $('debugPanel').style.setProperty('--debug-h', `${$('center').getBoundingClientRect().bottom - event.clientY}px`);
  split.onpointerup = () => {
    split.onpointermove = split.onpointerup = null;
    storage.set(DEBUG_H, $('debugPanel').style.getPropertyValue('--debug-h'));
  };
};

// ───────── 狀態、系統、外掛與資源 ─────────

const pollInfo = poller(TREE_MS, async () => {
  const id = gameId!;
  const next = await link.ask(id, 'info', {});
  if (id !== gameId) return;
  info = next;
  renderInfo();
});

const PHASES: Record<string, string> = {
  input: '輸入',
  fixedUpdate: '固定步長',
  update: '更新',
  lateUpdate: '更新之後',
  render: '繪製',
};

function renderInfo(): void {
  const state = $('state');
  const text: Record<string, string> = { idle: '還沒開始', running: '執行中', paused: '暫停', destroyed: '已銷毀' };
  state.className = info?.state ?? '';
  state.textContent = !info
    ? '沒有連線'
    : info.hidden && info.state === 'paused'
      ? '暫停（遊戲視窗被蓋住）'
      : text[info.state];
  $('pauseBtn').textContent = info?.state === 'paused' ? '繼續' : '暫停';
  $<HTMLButtonElement>('pauseBtn').disabled = !info || (info.state !== 'running' && info.state !== 'paused');
  $<HTMLButtonElement>('stepBtn').disabled = info?.state !== 'paused';
  const range = $<HTMLInputElement>('scaleRange');
  range.disabled = !info;
  if (info && document.activeElement !== range) range.value = String(info.timeScale);
  range.style.setProperty('--fill', `${Number(range.value) * 50}%`);
  $('scaleBtn').textContent = `${info ? +info.timeScale.toFixed(2) : 1}×`;
  $('stats').textContent = info
    ? `${info.scene ? `場景 ${info.scene}　` : ''}${info.fps.toFixed(0)} fps　第 ${info.frame} 幀　${info.elapsed.toFixed(1)} 秒`
    : '';
  changesUpdated();
}

const control = (params: Parameters<typeof link.ask<'control'>>[2]) =>
  gameId && attempt(link.ask(gameId, 'control', params).then(pollInfo));
$('pauseBtn').onclick = () => control({ action: info?.state === 'paused' ? 'resume' : 'pause' });
$('stepBtn').onclick = () => control({ action: 'step' });
$('scaleRange').oninput = () =>
  control({ action: 'timeScale', value: Number($<HTMLInputElement>('scaleRange').value) });
$('scaleBtn').onclick = () => {
  $<HTMLInputElement>('scaleRange').value = '1';
  control({ action: 'timeScale', value: 1 });
};

const TABS = [
  ['game', '遊戲'],
  ['changes', '修改'],
  ['systems', '系統'],
  ['resources', '外掛與資源'],
] as const;
function setTab(next: typeof tab): void {
  tab = next;
  for (const b of $('tabs').children) b.classList.toggle('active', (b as HTMLElement).dataset.tab === tab);
  $('listPage').hidden = tab === 'game';
  listShape = '';
  renderList();
}
$('tabs').append(
  ...TABS.map(([id, name]) => {
    const b = h('button', 'tab', name);
    b.dataset.tab = id;
    b.onclick = () => setTab(id);
    return b;
  }),
);

function table(head: string[], body: (string | HTMLElement)[][]): HTMLTableElement {
  const el = h('table');
  const line = (cells: (string | HTMLElement)[], tag: 'th' | 'td') => {
    const tr = h('tr');
    for (const c of cells) {
      const cell = h(tag);
      cell.append(c);
      tr.append(cell);
    }
    return tr;
  };
  el.append(line(head, 'th'), ...body.map((b) => line(b, 'td')));
  return el;
}

/** 清單的內容沒變時不重畫（不然按鈕按到一半會被換掉） */
let listShape = '';
function renderList(): void {
  if (tab === 'game') return;
  const shape = JSON.stringify([
    tab,
    tab === 'changes' ? [...changes.values()] : tab === 'systems' ? info?.systems : [info?.plugins, info?.resources],
  ]);
  if (shape === listShape) return;
  listShape = shape;
  const page = $('listPage');
  if (tab === 'changes') {
    const hint = h('p', 'hint', '「寫回場景檔」把可以存的寫進場景檔；其他的只在這次執行有效。');
    if (!changes.size) return page.replaceChildren(h('div', 'empty', '還沒有修改'), hint);
    return page.replaceChildren(
      table(
        ['物件', '修改', '原本 → 現在', '寫到', ''],
        [...changes].map(([key, c]) => {
          const name = h('a', '', c.label);
          name.href = '#';
          name.onclick = (event) => {
            event.preventDefault();
            select(c.e);
          };
          const undo = h('button', 'small-btn', '還原');
          undo.disabled = c.kind === 'destroy';
          undo.onclick = () => void attempt(revert(key));
          const why = whyNot(c);
          return [
            name,
            `${KINDS[c.kind]} ${[c.component, ...c.path].filter((x) => x !== '').join('.')}`,
            c.kind === 'set' ? `${showInput(c.original)} → ${showInput(c.value)}` : '',
            why ? h('span', 'why', why) : c.source!.file,
            undo,
          ];
        }),
      ),
      hint,
    );
  }
  if (!info) return page.replaceChildren(h('div', 'empty', '還沒連到遊戲'));
  if (tab === 'systems') {
    const order = Object.keys(PHASES);
    const systems = [...info.systems].sort(
      (a, b) => order.indexOf(a.phase) - order.indexOf(b.phase) || a.priority - b.priority,
    );
    const el = table(
      ['啟用', '系統', '階段', '順序'],
      systems.map((s) => {
        const box = h('input');
        box.type = 'checkbox';
        box.checked = s.enabled;
        box.dataset.system = s.name;
        box.onchange = () =>
          gameId && attempt(link.ask(gameId, 'system', { name: s.name, enabled: box.checked }).then(pollInfo));
        return [box, s.name, PHASES[s.phase], String(s.priority)];
      }),
    );
    systems.forEach((s, i) => {
      el.rows[i + 1].classList.toggle('off', !s.enabled);
    });
    page.replaceChildren(h('p', 'hint', '依執行的順序。關掉系統可以找出是誰在改某個值；重新整理遊戲就恢復。'), el);
    return;
  }
  page.replaceChildren(
    h('h3', '', `外掛（${info.plugins.length}）`),
    table(
      ['外掛', '需要'],
      info.plugins.map((p) => [p.name, p.dependencies.join('、')]),
    ),
    h('h3', '', `資源（${info.resources.length}）`),
    table(
      ['資源', '內容'],
      info.resources.map((r) => {
        const el = h('details');
        el.append(h('summary', '', r.kind));
        // 打開時才讀：是那一刻的內容
        el.ontoggle = () => {
          if (!el.open || !gameId) return;
          void attempt(
            link.ask(gameId, 'resource', { name: r.name }).then((v) => {
              const host: ValueHost = { readOnly: true, original: () => undefined, change() {}, revert() {}, select };
              const items: [string, DebugValue][] = v.t === 'object' ? v.fields : [['值', v]];
              el.replaceChildren(
                el.firstElementChild!,
                ...(items.length
                  ? items.map(([k, x]) => valueRow(k, x, [k], host, 2).el)
                  : [h('div', 'hint', '沒有可以看的內容')]),
              );
            }),
          );
        };
        return [r.name, el];
      }),
    ),
  );
}

setTab('game');
renderGames();
renderInfo();
select(null);
renderTree();
if (new URLSearchParams(location.search).get('open') === '1') openGame();

/** 檢查工具（tools/check-runtime-inspector.mjs）與主控台用 */
Object.assign(window, {
  runtimeInspector: {
    link,
    select,
    inputOf,
    get gameId() {
      return gameId;
    },
    get tree() {
      return tree;
    },
    get info() {
      return info;
    },
    get selected() {
      return selected;
    },
    get edits() {
      return changes;
    },
    get source() {
      return source;
    },
    get debugging() {
      return debugging;
    },
  },
});
