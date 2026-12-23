/**
 * 效能分析器：連到執行中的遊戲，看每幀各系統的時間、GPU 時間、繪製統計、記憶體，
 * 找出最耗資源的物件與貼圖，給最佳化建議。
 * 連線和執行期檢查器共用（runtime-inspector/link.ts），遊戲那端的量測是 src/scene/profiler.ts、profilerScene.ts；
 * 計算在 analysis.ts、圖在 charts.ts。網址參數：?open=1 直接在中間打開遊戲。
 */
import { PHASES, type Phase } from '../../core/Loop';
import { type ProfileFrame, phaseTimes } from '../../scene/profiler';
import type { ProfileScene } from '../../scene/profilerScene';
import { RuntimeLink } from '../runtime-inspector/link';
import { download, h } from '../shared/dom';
import {
  type Advice,
  type MemorySample,
  type SystemInfo,
  advise,
  fmtBytes,
  fmtCount,
  fmtMs,
  isDropped,
  labelOf,
  summarize,
  systemStats,
} from './analysis';
import { PLOT_LEFT, WINDOW, drawFrames, drawLine, frameAt, readColors } from './charts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const POLL_MS = 200;
const PHASE_NAME: Record<Phase, string> = {
  input: '輸入',
  fixedUpdate: '固定步長',
  update: '更新',
  lateUpdate: '後更新',
  render: '繪製',
};
const PHASE_VAR: Record<Phase, string> = {
  input: '--p-input',
  fixedUpdate: '--p-fixed',
  update: '--p-update',
  lateUpdate: '--p-late',
  render: '--p-render',
};

const link = new RuntimeLink();
let gameId: string | null = null;
let systems: SystemInfo[] = [];
let frames: ProfileFrame[] = [];
const gpu = new Map<number, number>();
let gpuTiming = true;
let since = 0;
/** 每秒一筆的記憶體（最多三分鐘） */
let history: MemorySample[] = [];
let sampled = 0;
let scene: ProfileScene | null = null;
let frozen = false;
/** 圖上滑過、選到的幀（frames 的索引；-1 沒有） */
let hover = -1;
let selectedFrame = -1;
/** 在遊戲畫面上框出來的實體 */
let outlined: number | null = null;
let tab: 'advice' | 'systems' | 'objects' | 'textures' | 'lights' = 'advice';

let toastTimer = 0;
function toast(message: string): void {
  $('toast').textContent = message;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => $('toast').classList.remove('show'), 4000);
}

const budget = () => 1000 / Number($<HTMLSelectElement>('target').value);

// ───────── 連線 ─────────

function connect(id: string | null): void {
  if (id === gameId) return;
  gameId = id;
  systems = [];
  scene = null;
  outlined = null;
  history = [];
  clearFrames();
  setFrozen(false);
  for (const b of ['freezeBtn', 'scanBtn', 'exportBtn']) $<HTMLButtonElement>(b).disabled = !id;
  setState(id ? '連線中…' : '沒有連線', false);
  renderGames();
  renderPage();
}

function clearFrames(): void {
  frames = [];
  gpu.clear();
  since = 0;
  hover = selectedFrame = -1;
}

function setState(text: string, on: boolean): void {
  $('state').textContent = text;
  $('state').classList.toggle('on', on);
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
  if (!gameId) {
    const games = [...link.games.values()];
    const embedded = games.find((g) => g.embedded);
    connect((document.querySelector('#gameFrame') ? embedded : (embedded ?? games[0]))?.id ?? null);
  }
  renderGames();
};
$<HTMLSelectElement>('gameSelect').onchange = (e) => connect((e.target as HTMLSelectElement).value || null);

function openGame(): void {
  let frame = document.querySelector<HTMLIFrameElement>('#gameFrame');
  if (frame) {
    frame.contentWindow?.location.reload();
    return;
  }
  frame = h('iframe');
  frame.id = 'gameFrame';
  frame.title = '遊戲';
  frame.src = '/';
  $('gamePage').replaceChildren(frame);
  $('openBtn').textContent = '重新載入遊戲';
  connect(null);
}
$('openBtn').onclick = openGame;

let polling = false;
let lastFrames = 0;
setInterval(async () => {
  const id = gameId;
  if (!id || polling || frozen) return;
  polling = true;
  try {
    const r = await link.ask(id, 'profile', { since });
    if (id !== gameId || frozen) return;
    systems = r.systems;
    gpuTiming = r.gpuTiming;
    for (const [n, ms] of r.gpu) gpu.set(n, ms);
    if (r.frames.length) {
      frames = [...frames, ...r.frames].slice(-WINDOW);
      since = frames[frames.length - 1].n;
      for (const n of gpu.keys()) if (n < frames[0].n) gpu.delete(n);
      lastFrames = performance.now();
      if (lastFrames - sampled >= 1000) {
        sampled = lastFrames;
        history = [...history, frames[frames.length - 1]].slice(-180);
      }
      hover = -1;
      updateHover();
      setState('量測中', true);
      drawCharts();
    } else if (performance.now() - lastFrames > 1000) setState('遊戲暫停中', false);
    // 開始跑一陣子後（載入完）自動分析一次
    if (!scene && frames.length >= 60) await scan();
  } catch {
    if (id === gameId) setState('遊戲沒有回應', false);
  } finally {
    polling = false;
  }
}, POLL_MS);

let scanning = false;
async function scan(): Promise<void> {
  const id = gameId;
  if (!id || scanning) return;
  scanning = true;
  try {
    const r = await link.ask(id, 'profileScene', {});
    if (id !== gameId) return;
    scene = r;
    renderPage();
  } finally {
    scanning = false;
  }
}
$('scanBtn').onclick = () => void scan().catch((e: Error) => toast(e.message));

// 框出物件：遊戲那端半秒沒收到就會自己拿掉
setInterval(() => {
  if (!gameId || outlined === null) return;
  link.ask(gameId, 'entity', { e: outlined, highlight: true }).catch(() => {
    outlined = null; // 已經銷毀
  });
}, 150);

function outline(e: number | null): void {
  outlined = outlined === e ? null : e;
  renderPage();
}

// ───────── 停住、選一幀 ─────────

function setFrozen(on: boolean): void {
  if (frozen === on) return;
  frozen = on;
  $('freezeBtn').textContent = on ? '繼續量測' : '停住圖表';
  if (on) setState('圖表停住', false);
  else clearFrames(); // 中間的幀沒有記下來，重新開始才不會接錯
  drawCharts();
}
$('freezeBtn').onclick = () => {
  setFrozen(!frozen);
  renderPage();
};

function selectFrame(i: number): void {
  if (i < 0 || i >= frames.length) return;
  setFrozen(true);
  selectedFrame = i;
  if (tab === 'systems') renderPage();
  else setTab('systems');
  drawCharts();
}

const chart = $<HTMLCanvasElement>('frameChart');
const localX = (event: MouseEvent, el: Element) => event.clientX - el.getBoundingClientRect().left;
let pointer: { x: number; y: number; at: number; width: number; left: number } | null = null;

/** 滑鼠停著時圖還在往左跑：依位置重新找是哪一幀 */
function updateHover(): void {
  hover = pointer ? frameAt(pointer.at, pointer.width, frames.length, pointer.left) : -1;
  const f = frames[hover];
  const tip = $('tip');
  tip.hidden = !f || !pointer;
  if (!f || !pointer) return;
  const line = (label: string, value: string, color = '') => {
    const row = h('div');
    if (color) {
      const s = h('span', 'swatch');
      s.style.background = `var(${color})`;
      row.append(s);
    }
    row.append(`${label}　${value}`);
    return row;
  };
  const times = phaseTimes(systems, f);
  const ms = gpu.get(f.n);
  tip.replaceChildren(
    line('間隔', `${fmtMs(f.interval)} ms${isDropped(f.interval, budget()) ? '（掉幀）' : ''}`),
    line('CPU', `${fmtMs(f.cpu)} ms`),
    ...PHASES.map((p, i) => line(PHASE_NAME[p], `${fmtMs(times[i])} ms`, PHASE_VAR[p])),
    ...(ms === undefined ? [] : [line('GPU 各趟相加', `${fmtMs(ms)} ms`)]),
    line('繪製呼叫', fmtCount(f.calls)),
    line('三角形', fmtCount(f.triangles)),
    line('GPU 記憶體', fmtBytes(f.gpuBytes)),
    ...(f.heap === null ? [] : [line('JS 記憶體', fmtBytes(f.heap))]),
  );
  const r = tip.getBoundingClientRect();
  tip.style.left = `${pointer.x + 16 + r.width > innerWidth ? pointer.x - r.width - 12 : pointer.x + 16}px`;
  tip.style.top = `${Math.max(8, Math.min(innerHeight - r.height - 8, pointer.y - r.height - 10))}px`;
}

function hoverable(el: HTMLCanvasElement, left: number): void {
  el.addEventListener('pointermove', (event) => {
    pointer = { x: event.clientX, y: event.clientY, at: localX(event, el), width: el.clientWidth, left };
    updateHover();
    drawCharts();
  });
  el.addEventListener('pointerleave', () => {
    pointer = null;
    updateHover();
    drawCharts();
  });
  el.addEventListener('click', (event) => selectFrame(frameAt(localX(event, el), el.clientWidth, frames.length, left)));
}
hoverable(chart, PLOT_LEFT);
chart.onkeydown = (event) => {
  if (event.key === 'Escape') {
    setFrozen(false);
    renderPage();
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    const from = selectedFrame < 0 ? frames.length : selectedFrame;
    selectFrame(Math.max(0, Math.min(frames.length - 1, from + (event.key === 'ArrowLeft' ? -1 : 1))));
    event.preventDefault();
  }
};

// ───────── 圖 ─────────

interface Card {
  label: string;
  title: string;
  of: (f: ProfileFrame) => number | null;
  show: (v: number) => string;
  extra?: (f: ProfileFrame) => string;
}
const CARDS: Card[] = [
  {
    label: '繪製呼叫',
    title: '每幀叫 GPU 畫幾次（含陰影、後製、介面）',
    of: (f) => f.calls,
    show: fmtCount,
  },
  { label: '三角形', title: '每幀畫幾個三角形（含陰影）', of: (f) => f.triangles, show: fmtCount },
  {
    label: 'GPU 記憶體',
    title: '貼圖、幾何與緩衝區（three.js 的估計）',
    of: (f) => f.gpuBytes,
    show: fmtBytes,
    extra: (f) => `${f.textures} 貼圖、${f.geometries} 幾何`,
  },
  {
    label: 'JS 記憶體',
    title: '這個網頁程序的 JavaScript 記憶體；在這裡打開遊戲時包含分析器自己。只有 Chrome、Edge 提供',
    of: (f) => f.heap,
    show: fmtBytes,
  },
];
const cards = CARDS.map((card) => {
  const el = h('div', 'card');
  el.title = card.title;
  const value = h('div', 'value', '—');
  const canvas = h('canvas');
  el.append(h('div', 'label', card.label), value, canvas);
  $('cards').append(el);
  hoverable(canvas, 0);
  return { card, value, canvas };
});

let colors = readAll();
function readAll() {
  return readColors({
    input: '--p-input',
    fixedUpdate: '--p-fixed',
    update: '--p-update',
    lateUpdate: '--p-late',
    render: '--p-render',
    text: '--text',
    muted: '--muted',
    grid: '--line',
    bad: '--red',
    surface: '--chart',
  });
}
const recolor = () => {
  colors = readAll();
  drawCharts();
};
new MutationObserver(recolor).observe(document.documentElement, { attributes: true });
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', recolor);
new ResizeObserver(() => drawCharts()).observe(chart);

let drawing = 0;
/** 每個畫面更新最多畫一次（遊戲在同一個頁面裡，少佔它的時間） */
function drawCharts(): void {
  if (!drawing)
    drawing = requestAnimationFrame(() => {
      drawing = 0;
      paint();
    });
}

function paint(): void {
  drawFrames(
    chart,
    frames,
    (f) => phaseTimes(systems, f),
    gpu,
    budget(),
    { hover, selected: selectedFrame },
    {
      phases: PHASES.map((p) => colors[p]),
      text: colors.text,
      muted: colors.muted,
      grid: colors.grid,
      bad: colors.bad,
      surface: colors.surface,
    },
  );
  const at = selectedFrame >= 0 ? selectedFrame : hover;
  const f = frames[at >= 0 ? at : frames.length - 1];
  for (const { card, value, canvas } of cards) {
    drawLine(canvas, frames.map(card.of), at, {
      line: colors.input,
      grid: colors.grid,
      surface: colors.surface,
    });
    const v = f ? card.of(f) : null;
    value.textContent = v === null ? '—' : card.show(v);
    if (f && card.extra) value.append(h('small', '', card.extra(f)));
  }
}

/** 圖例（帶平均值） */
function renderLegend(): void {
  const s = summarize(frames, gpu, budget());
  const key = (mark: string, color: string, text: string) => {
    const el = h('span', 'key');
    const i = h('i', mark);
    if (color) i.style.background = `var(${color})`;
    el.append(i, text);
    return el;
  };
  const totals = PHASES.map(() => 0);
  for (const f of frames) phaseTimes(systems, f).forEach((ms, i) => void (totals[i] += ms / frames.length));
  $('legend').replaceChildren(
    h('b', '', frames.length ? `${s.fps.toFixed(0)} FPS` : '每幀時間（ms）'),
    h('span', '', frames.length ? `CPU ${fmtMs(s.cpu)} ms（95% 在 ${fmtMs(s.cpu95)} 以下）` : ''),
    ...PHASES.map((p, i) => key('', PHASE_VAR[p], `${PHASE_NAME[p]} ${fmtMs(totals[i])}`)),
    key('line', '', s.gpu === null ? 'GPU —' : `GPU 各趟相加 ${fmtMs(s.gpu)}`),
    key('drop', '', `掉幀 ${(s.dropped * 100).toFixed(0)}%`),
  );
  $('note').textContent =
    frames.length && !gpuTiming ? '這個瀏覽器或顯示卡量不到 GPU 時間' : frames.length ? `最近 ${frames.length} 幀` : '';
}

// ───────── 右邊 ─────────

type Cell = string | HTMLElement;
interface Column<T> {
  name: string;
  /** 排序用的值（數字大的在前面） */
  sort?: (row: T) => number;
  cell: (row: T) => Cell;
}
/** 每張表依哪一欄排 */
const sorted: Record<string, string> = { objects: '三角形', textures: '記憶體', lights: '陰影' };

function table<T>(id: string, columns: Column<T>[], rows: T[], entity: (row: T) => number | null = () => null) {
  const by = columns.find((c) => c.name === sorted[id])?.sort;
  const list = by ? [...rows].sort((a, b) => by(b) - by(a)) : rows;
  const el = h('table');
  const head = h('tr');
  for (const c of columns) {
    const th = h('th', `${c.sort ? 'num' : ''}${c.name === sorted[id] ? ' sorted' : ''}`);
    if (c.sort) {
      const b = h('button', '', c.name === sorted[id] ? `${c.name} ↓` : c.name);
      b.onclick = () => {
        sorted[id] = c.name;
        renderPage();
      };
      th.append(b);
    } else th.append(c.name);
    head.append(th);
  }
  el.append(head);
  for (const row of list) {
    const tr = h('tr');
    for (const c of columns) {
      const td = h('td', c.sort ? 'num' : '');
      td.append(c.cell(row));
      tr.append(td);
    }
    const e = entity(row);
    if (e !== null) {
      tr.className = `pick${e === outlined ? ' selected' : ''}`;
      tr.tabIndex = 0;
      tr.title = '在遊戲畫面上框出來';
      tr.onclick = () => outline(e);
      tr.onkeydown = (event) => {
        if (event.key === 'Enter') outline(e);
      };
    }
    el.append(tr);
  }
  return el;
}

const named = (name: string, sub: string) => {
  const el = h('div', '', name);
  if (sub) el.append(h('div', 'sub', sub));
  return el;
};

const LEVELS: Record<Advice['level'], string> = { serious: '嚴重', warning: '注意', info: '參考' };

function currentAdvice(): Advice[] {
  return advise({
    summary: summarize(frames, gpu, budget()),
    systems: systemStats(systems, frames),
    history,
    scene,
    budget: budget(),
  });
}

function advicePage(): Cell[] {
  if (frames.length < 30) return [h('div', 'empty', gameId ? '收集資料中…' : '連到遊戲後，這裡會列出建議')];
  const list = currentAdvice();
  if (!list.length) return [h('div', 'empty', '沒有發現問題。')];
  return list.map((a) => {
    const el = h('div', `advice ${a.level}`);
    const title = h('h3');
    title.append(h('span', 'lv', LEVELS[a.level]), a.title);
    el.append(title, h('p', '', a.detail));
    if (a.entities?.length) {
      const e = a.entities.includes(outlined ?? -1) ? outlined : null;
      const b = h('button', '', e === null ? '在畫面上框出來' : a.entities.length > 1 ? '框下一個' : '取消外框');
      b.onclick = () => {
        const next = a.entities![(a.entities!.indexOf(outlined ?? -1) + 1) % a.entities!.length];
        outline(next);
      };
      el.append(b);
    }
    return el;
  });
}

function systemsPage(): Cell[] {
  const one = frames[selectedFrame];
  const list = systemStats(systems, one ? [one] : frames);
  if (!frames.length) return [h('div', 'empty', '還沒有資料')];
  const top = Math.max(list[0]?.avg ?? 0, 1e-6);
  const hint = one
    ? `這一幀：間隔 ${fmtMs(one.interval)} ms、CPU ${fmtMs(one.cpu)} ms、固定步長 ${one.fixedSteps} 次。在圖上按左右鍵換一幀，Esc 回到即時。`
    : '最近每幀的平均。點圖上的一幀，看那一幀花在哪裡。';
  return [
    h('div', 'hint', hint),
    table(
      'systems',
      [
        {
          name: '系統',
          cell: (s) => {
            const el = named(s.name, PHASE_NAME[s.phase]);
            const dot = h('span', 'swatch');
            dot.style.background = `var(${PHASE_VAR[s.phase]})`;
            el.prepend(dot);
            return el;
          },
        },
        { name: one ? '毫秒' : '平均 ms', sort: (s) => s.avg, cell: (s) => fmtMs(s.avg) },
        ...(one
          ? []
          : [{ name: '最長 ms', sort: (s: { max: number }) => s.max, cell: (s: { max: number }) => fmtMs(s.max) }]),
        {
          name: '比較',
          cell: (s) => {
            const el = h('div', 'share');
            const i = h('i');
            i.style.width = `${(s.avg / top) * 100}%`;
            i.style.background = `var(${PHASE_VAR[s.phase]})`;
            el.title = `佔 ${(s.share * 100).toFixed(1)}%`;
            el.append(i);
            return el;
          },
        },
      ],
      list,
    ),
  ];
}

const noScene = () => [
  h('div', 'empty', !gameId ? '還沒有連到遊戲' : frames.length < 60 ? '收集資料中…' : '這個遊戲沒有 3D 畫面'),
];

function objectsPage(): Cell[] {
  if (!scene) return noScene();
  const more = scene.objectCount > scene.objects.length ? `，列出最耗的 ${scene.objects.length} 個` : '';
  return [
    h(
      'div',
      'hint',
      `${scene.objectCount} 個物件${more}。數字是畫一趟的量，有陰影的會再多畫。點一列在遊戲畫面上框出來。`,
    ),
    table(
      'objects',
      [
        {
          name: '物件',
          cell: (o) =>
            named(
              labelOf(o),
              [
                o.inView ? '' : '現在看不到',
                o.instances > o.meshes ? `${o.instances} 個實例` : o.meshes > 1 ? `${o.meshes} 個網格` : '',
                o.skinned ? '骨架' : '',
                o.transmission ? '透光' : o.transparent ? '透明' : '',
                o.castShadow ? '陰影' : '',
              ]
                .filter(Boolean)
                .join('、'),
            ),
        },
        { name: '三角形', sort: (o) => o.triangles, cell: (o) => fmtCount(o.triangles) },
        { name: '繪製', sort: (o) => o.calls, cell: (o) => fmtCount(o.calls) },
        { name: '幾何', sort: (o) => o.geometryBytes, cell: (o) => fmtBytes(o.geometryBytes) },
        {
          name: '貼圖',
          sort: (o) => o.textures.reduce((sum, i) => sum + scene!.textures[i].bytes, 0),
          cell: (o) => {
            const bytes = o.textures.reduce((sum, i) => sum + scene!.textures[i].bytes, 0);
            return bytes ? fmtBytes(bytes) : '—';
          },
        },
      ],
      scene.objects,
      (o) => o.e,
    ),
  ];
}

function texturesPage(): Cell[] {
  if (!scene) return noScene();
  if (!scene.textures.length) return [h('div', 'empty', '場景裡的材質沒有用到貼圖')];
  const total = scene.textures.reduce((sum, t) => sum + t.bytes, 0);
  return [
    h('div', 'hint', `材質用到 ${scene.textures.length} 張，共 ${fmtBytes(total)}（不含介面、環境光、陰影與後製）。`),
    table(
      'textures',
      [
        { name: '貼圖', cell: (t) => named(t.name, `${t.slot}・${t.users.join('、')}`) },
        { name: '大小', sort: (t) => t.width * t.height, cell: (t) => `${t.width}×${t.height}` },
        {
          name: '記憶體',
          sort: (t) => t.bytes,
          cell: (t) => named(fmtBytes(t.bytes), t.compressed ? '已壓縮' : ''),
        },
      ],
      scene.textures,
    ),
  ];
}

function lightsPage(): Cell[] {
  if (!scene) return noScene();
  if (!scene.lights.length) return [h('div', 'empty', '場景裡沒有燈光')];
  return [
    h('div', 'hint', '「陰影」是每幀為了這盞燈，把投射陰影的物件多畫幾趟。'),
    table(
      'lights',
      [
        {
          name: '燈光',
          cell: (l) => named(l.name || (l.e === null ? l.type : `#${l.e}`), l.type.replace(/Light$/, '')),
        },
        { name: '陰影', sort: (l) => l.shadowPasses, cell: (l) => (l.shadowPasses ? `${l.shadowPasses} 趟` : '—') },
        {
          name: '陰影貼圖',
          sort: (l) => l.shadowMapSize,
          cell: (l) => (l.shadowMapSize ? String(l.shadowMapSize) : '—'),
        },
      ],
      scene.lights,
      (l) => l.e,
    ),
  ];
}

const PAGES = {
  advice: ['建議', advicePage],
  systems: ['系統', systemsPage],
  objects: ['物件', objectsPage],
  textures: ['貼圖', texturesPage],
  lights: ['燈光', lightsPage],
} as const;

function setTab(next: typeof tab): void {
  tab = next;
  $('page').scrollTop = 0;
  renderPage();
}

for (const id of Object.keys(PAGES) as (typeof tab)[]) {
  const b = h('button', 'tab', PAGES[id][0]);
  b.dataset.tab = id;
  b.onclick = () => setTab(id);
  $('tabs').append(b);
}

function renderPage(): void {
  for (const b of $('tabs').querySelectorAll<HTMLElement>('.tab')) b.classList.toggle('active', b.dataset.tab === tab);
  $('page').replaceChildren(...PAGES[tab][1]());
  renderLegend();
}

// 會跟著時間變的分頁；正在按或用鍵盤操作時不要換掉
setInterval(() => {
  if (frozen || !frames.length) return;
  const busy = $('page').matches(':active') || $('page').contains(document.activeElement);
  if ((tab === 'advice' || tab === 'systems') && !busy) renderPage();
  else renderLegend();
}, 1000);

$<HTMLSelectElement>('target').onchange = () => {
  renderPage();
  drawCharts();
};

$('exportBtn').onclick = () => {
  const report = {
    format: 'hero-profile',
    version: 1,
    date: new Date().toISOString(),
    game: gameId ? link.games.get(gameId)?.url : '',
    targetFps: Number($<HTMLSelectElement>('target').value),
    summary: summarize(frames, gpu, budget()),
    systems: systemStats(systems, frames),
    advice: currentAdvice(),
    scene,
  };
  download('hero-profile.json', JSON.stringify(report, null, 2), 'application/json');
};

renderGames();
renderPage();
if (new URLSearchParams(location.search).has('open')) openGame();

/** UI 檢查（tools/check-profiler.mjs）用 */
Object.assign(window, {
  profiler: {
    link,
    get gameId() {
      return gameId;
    },
    get frames() {
      return frames;
    },
    get systems() {
      return systems;
    },
    get gpu() {
      return gpu;
    },
    get gpuTiming() {
      return gpuTiming;
    },
    get scene() {
      return scene;
    },
    get frozen() {
      return frozen;
    },
    get selectedFrame() {
      return selectedFrame;
    },
    get outlined() {
      return outlined;
    },
    advice: currentAdvice,
  },
});
