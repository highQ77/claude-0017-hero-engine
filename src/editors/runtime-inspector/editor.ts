/**
 * 執行期檢查器：連到執行中的遊戲，看實體、元件的即時數值並直接改，暫停、逐幀、時間縮放，開關系統，看外掛與資源。
 * 改的是記憶體裡的值，遊戲重新整理就恢復。連線在 link.ts，遊戲那端是 src/scene/runtimeDebug.ts。
 * 網址參數：?open=1 直接在中間打開遊戲。
 */
import { type DebugInfo, type DebugInput, type DebugTree, type DebugValue, READ_ONLY } from '../../scene/runtimeDebug';
import { h } from '../shared/dom';
import { RuntimeLink } from './link';
import { type TreeRow, labelOf, treeRows } from './tree';
import { type Path, type ValueHost, type ValueView, inputOf, shapeOf, valueRow } from './values';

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
let tab: 'game' | 'systems' | 'resources' = 'game';
/** 改過的欄位：`實體|元件|路徑` → 原本的值 */
const edits = new Map<string, { e: number; component: string; path: Path; original: DebugInput }>();
const editKey = (e: number, component: string, path: Path) => JSON.stringify([e, component, path]);

let toastTimer = 0;
function toast(message: string): void {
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
  edits.clear();
  collapsed.clear();
  select(null);
  renderGames();
  renderTree();
  renderInfo();
  if (id) {
    void pollTree();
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

const hostOf = (e: number, component: string): ValueHost => ({
  readOnly: READ_ONLY.has(component),
  original: (path) => edits.get(editKey(e, component, path))?.original,
  change(path, value, old) {
    const key = editKey(e, component, path);
    if (!edits.has(key)) edits.set(key, { e, component, path, original: Array.isArray(old) ? [...old] : old });
    $<HTMLButtonElement>('revertBtn').disabled = false;
    void attempt(
      link.ask(gameId!, 'set', { e, component, path, value }).catch((error: Error) => {
        edits.delete(key);
        throw error;
      }),
    );
  },
  revert: (path) => void attempt(revert(editKey(e, component, path))),
  select,
});

async function revert(key: string): Promise<void> {
  const x = edits.get(key);
  if (!x || !gameId) return;
  edits.delete(key);
  $<HTMLButtonElement>('revertBtn').disabled = edits.size === 0;
  await link.ask(gameId, 'set', { e: x.e, component: x.component, path: x.path, value: x.original });
}
$('revertBtn').onclick = async () => {
  // 已經銷毀的實體還原不了：略過，其他的照樣還原
  const results = await Promise.allSettled([...edits.keys()].reverse().map(revert));
  const lost = results.filter((r) => r.status === 'rejected').length;
  if (lost) toast(`${lost} 個值沒有還原（實體已經銷毀，或欄位不見了）`);
};

const pollEntity = poller(ENTITY_MS, async () => {
  const e = selected;
  if (e === null) return;
  const id = gameId!;
  const data = await link.ask(id, 'entity', { e });
  if (e !== selected || id !== gameId) return;
  if (!data) {
    views = null;
    $('components').replaceChildren(h('div', 'empty', '這個實體已經銷毀'));
    return;
  }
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
  const scroll = $('components').scrollTop;
  $('components').replaceChildren(...items.map((x) => x.el));
  $('components').scrollTop = scroll;
});

function componentView(e: number, name: string, value: DebugValue, open: boolean): ValueView {
  const el = h('details', 'comp');
  el.dataset.name = name;
  el.open = open;
  el.append(h('summary', '', name));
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
  $<HTMLButtonElement>('revertBtn').disabled = edits.size === 0;
  renderList();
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
  const shape = JSON.stringify([tab, tab === 'systems' ? info?.systems : [info?.plugins, info?.resources]]);
  if (shape === listShape) return;
  listShape = shape;
  const page = $('listPage');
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
      return edits;
    },
  },
});
