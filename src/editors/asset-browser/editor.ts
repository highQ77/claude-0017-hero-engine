/**
 * 資源瀏覽器：看專案 public/ 的所有檔案（縮圖、預覽、大小），被哪裡用到，找出沒用到與重複的檔案並清理。
 * 刪除是移到專案的回收區（.asset-trash/），可以復原。
 * 壓縮在 compress.ts（視窗）、compress.worker.ts、glb.ts；資料在 model.ts、縮圖與預覽在 preview.ts；伺服器端是 tools/asset-files-plugin.ts、asset-trash.ts、asset-rename.ts、asset-usage.ts。
 * 網址參數：?path=models/tree.glb 打開後選這個檔案；?status=unused 直接看沒用到的。
 */
import { dialogOpen, showConfirm } from '../shared/dialog';
import { h } from '../shared/dom';
import { request } from '../shared/http';
import { cssColor, onThemeChange } from '../shared/appearance';
import { storage } from '../shared/storage';
import {
  type AssetFile,
  type Filter,
  KINDS,
  STATUS_NAME,
  type SortBy,
  type StatusFilter,
  type TrashEntry,
  type UsageReport,
  baseName,
  editorUrl,
  filterFiles,
  foldersOf,
  formatSize,
  gpuSize,
  kindInfo,
  sortFiles,
  sumSize,
} from './model';
import { compressOpen, openCompress } from './compress';
import { canCompress } from './compressSettings';
import { type Preview, isImage, makesThumb, preview, thumbnail, urlOf } from './preview';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const SORT_KEY = 'asset-browser/sort';
const params = new URLSearchParams(location.search);

let files: AssetFile[] = [];
let report: UsageReport | null = null;
let shown: AssetFile[] = [];
const filter: Filter = { text: '', kind: null, folder: '', status: 'all' };
const selected = new Set<string>();
/** 右邊顯示的、方向鍵與 Shift 的起點 */
let current: string | null = null;
let open: Preview | null = null;

let toastTimer = 0;
function toast(message: string, error = false): void {
  $('toast').textContent = message;
  $('toast').classList.toggle('error', error);
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => $('toast').classList.remove('show'), 4000);
}
const attempt = (p: Promise<unknown>) => p.catch((e: Error) => toast(e.message, true));

const post = <T>(path: string, body: unknown) =>
  request<T>(`/__assets/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

// ───────── 讀取 ─────────

let loadedAt = 0;
let serial = 0;
async function load(): Promise<void> {
  const mine = ++serial;
  loadedAt = performance.now();
  const list = await request<{ project: string; files: AssetFile[] }>('/__assets/files');
  if (mine !== serial) return;
  document.title = `${list.project} — 資源瀏覽器`;
  files = list.files;
  const alive = new Set(files.map((f) => f.path));
  for (const p of selected) if (!alive.has(p)) selected.delete(p);
  if (current && !alive.has(current)) current = null;
  render();
  const usage = await request<UsageReport>('/__assets/usage');
  if (mine !== serial) return;
  report = usage;
  render();
}
$('refreshBtn').onclick = () => void attempt(load().then(() => toast('已重新讀取')));
// 在別的視窗改了檔案、程式，回來時更新
addEventListener('focus', () => {
  if (performance.now() - loadedAt > 5000) void attempt(load());
});

// ───────── 左邊、篩選 ─────────

function sideButton(icon: string, name: string, info: string, active: boolean, click: () => void, depth = 0) {
  const b = h('button', `side${active ? ' active' : ''}`);
  b.style.paddingLeft = `${8 + depth * 13}px`;
  b.append(h('span', 'i', icon), h('span', 'n', name), h('small', '', info));
  b.title = name;
  b.onclick = click;
  return b;
}

function renderSide(): void {
  const info = (list: AssetFile[]) => `${list.length}・${formatSize(sumSize(list))}`;
  const kinds = KINDS.map((k) => ({ k, list: files.filter((f) => f.kind === k.id) })).filter((x) => x.list.length);
  $('side').replaceChildren(
    h('div', 'side-head', '種類'),
    sideButton('▣', '全部', info(files), !filter.kind, () => {
      filter.kind = null;
      render();
    }),
    ...kinds.map(({ k, list }) =>
      sideButton(k.icon, k.name, info(list), filter.kind === k.id, () => {
        filter.kind = filter.kind === k.id ? null : k.id;
        render();
      }),
    ),
    h('div', 'side-head', '資料夾'),
    ...foldersOf(files).map((d) =>
      sideButton(
        '▸',
        d.name,
        formatSize(d.size),
        filter.folder === d.path,
        () => {
          filter.folder = filter.folder === d.path ? '' : d.path;
          render();
        },
        d.depth,
      ),
    ),
  );
}

const CHIPS: [StatusFilter, string][] = [
  ['all', '全部'],
  ['unused', STATUS_NAME.unused],
  ['maybe', STATUS_NAME.maybe],
  ['used', STATUS_NAME.used],
  ['source', STATUS_NAME.source],
  ['duplicate', '內容重複'],
];

function renderChips(): void {
  $('chips').replaceChildren(
    ...CHIPS.map(([id, name]) => {
      const list = filterFiles(files, { ...filter, status: id }, report);
      const ready = id === 'all' || report;
      const b = h('button', `chip${filter.status === id ? ' active' : ''}`, ready ? `${name} ${list.length}` : name);
      b.dataset.status = id;
      b.disabled = !ready;
      if (ready) b.title = formatSize(sumSize(list));
      b.onclick = () => {
        filter.status = id;
        render();
      };
      return b;
    }),
    ...(report ? [] : [h('span', 'muted', '正在找每個檔案被哪裡用到…')]),
  );
}

$<HTMLInputElement>('search').oninput = (e) => {
  filter.text = (e.target as HTMLInputElement).value;
  render();
};
$<HTMLSelectElement>('sort').value = storage.get(SORT_KEY) ?? 'name';
$<HTMLSelectElement>('sort').onchange = (e) => {
  storage.set(SORT_KEY, (e.target as HTMLSelectElement).value);
  render();
};

// ───────── 檔案 ─────────

const byPath = new Map<string, AssetFile>();
const visible = new Set<Element>();
/** 捲到看得到才做縮圖 */
const watcher = new IntersectionObserver(
  (entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) {
        visible.delete(target);
        continue;
      }
      visible.add(target);
      const card = target as HTMLElement;
      const f = byPath.get(card.dataset.path!);
      if (!f || card.dataset.thumb) continue;
      card.dataset.thumb = '1';
      thumbnail(f, cssColor('--accent'), () => visible.has(card) && card.isConnected).then(
        (url) => {
          if (url) picture(card, url);
          else delete card.dataset.thumb; // 還沒輪到就捲走了：下次看到再做
        },
        () => {}, // 做不出來：維持圖示
      );
    }
  },
  { root: $('grid'), rootMargin: '150px' },
);

function picture(card: HTMLElement, url: string, checker = false): void {
  const img = h('img', checker ? 'checker' : '');
  img.loading = 'lazy';
  img.decoding = 'async';
  img.alt = '';
  img.draggable = false;
  img.onerror = () => img.remove();
  img.src = url;
  card.querySelector('.pic')!.append(img);
}

/** 材質編輯器存的縮圖 */
const materialThumb = (path: string) => {
  const m = /^materials\/(.+)\.material\.json$/.exec(path);
  return m ? `/__material/thumbs/${m[1].split('/').map(encodeURIComponent).join('/')}.png` : null;
};

/** 卡片依檔案重複使用（篩選時不會整個重做、縮圖不閃） */
const cards = new Map<string, HTMLElement>();
function cardOf(f: AssetFile): HTMLElement {
  const key = `${f.path}|${f.mtime}|${f.size}`;
  let el = cards.get(key);
  if (!el) {
    el = h('div', 'card');
    el.dataset.path = f.path;
    el.setAttribute('role', 'option');
    const cap = h('div', 'cap');
    const meta = h('div', 'meta');
    meta.append(h('span', '', formatSize(f.size)), h('span', 'mark'));
    cap.append(h('div', 'name', baseName(f.path)), meta);
    const pic = h('div', 'pic');
    pic.append(h('span', '', kindInfo(f.kind).icon));
    el.append(pic, cap);
    const direct = isImage(f.path) ? urlOf(f) : materialThumb(f.path);
    if (direct) picture(el, direct, isImage(f.path));
    else if (makesThumb(f)) watcher.observe(el);
    cards.set(key, el);
  }
  const u = report?.usage[f.path];
  el.title = `${f.path}${f.width ? `\n${f.width}×${f.height}` : ''}${u ? `\n${STATUS_NAME[u.status]}：${u.note}` : ''}`;
  const mark = el.querySelector('.mark')!;
  // 有用到的是多數：不標，才看得出要注意的
  mark.className = `mark${u && u.status !== 'used' ? ` tag ${u.status}` : ''}`;
  mark.textContent = u && u.status !== 'used' ? STATUS_NAME[u.status] : '';
  return el;
}

function render(): void {
  byPath.clear();
  for (const f of files) byPath.set(f.path, f);
  shown = sortFiles(filterFiles(files, filter, report), $<HTMLSelectElement>('sort').value as SortBy);
  const live = new Set(files.map((f) => `${f.path}|${f.mtime}|${f.size}`));
  for (const [key, el] of cards)
    if (!live.has(key)) {
      watcher.unobserve(el);
      visible.delete(el);
      cards.delete(key);
    }
  $('grid').replaceChildren(
    ...(shown.length ? shown.map(cardOf) : [h('div', 'empty', files.length ? '沒有符合的檔案' : 'public/ 裡沒有檔案')]),
  );
  $('total').textContent =
    shown.length === files.length
      ? `${files.length} 個檔案，${formatSize(sumSize(files))}`
      : `${shown.length}／${files.length} 個檔案，${formatSize(sumSize(shown))}`;
  renderSide();
  renderChips();
  renderSelection();
}

// ───────── 選取 ─────────

function renderSelection(): void {
  for (const el of $('grid').querySelectorAll<HTMLElement>('.card')) {
    const on = selected.has(el.dataset.path!);
    el.classList.toggle('selected', on);
    el.setAttribute('aria-selected', String(on));
  }
  const list = files.filter((f) => selected.has(f.path));
  $('bar').hidden = list.length < 2;
  $('compressBtn').hidden = !list.some(canCompress);
  $('picked').textContent = `選了 ${list.length} 個，${formatSize(sumSize(list))}`;
  renderDetail();
}

function select(path: string, how: 'one' | 'toggle' | 'range' = 'one'): void {
  if (how === 'toggle') {
    if (!selected.delete(path)) selected.add(path);
  } else {
    selected.clear();
    const from = shown.findIndex((f) => f.path === current);
    const to = shown.findIndex((f) => f.path === path);
    if (how === 'range' && from >= 0)
      for (let i = Math.min(from, to); i <= Math.max(from, to); i++) selected.add(shown[i].path);
    else selected.add(path);
  }
  if (how !== 'range' || !current) current = selected.has(path) ? path : ([...selected].at(-1) ?? null);
  renderSelection();
}

function reveal(path: string): void {
  if (!byPath.has(path)) return toast(`找不到 public/${path}`, true);
  if (!shown.some((f) => f.path === path)) {
    Object.assign(filter, { text: '', kind: null, folder: '', status: 'all' } satisfies Filter);
    $<HTMLInputElement>('search').value = '';
    render();
  }
  select(path);
  $('grid')
    .querySelector(`[data-path="${CSS.escape(path)}"]`)
    ?.scrollIntoView({ block: 'center' });
}

const clear = () => {
  selected.clear();
  current = null;
  renderSelection();
};
$('clearBtn').onclick = clear;

$('grid').onclick = (event) => {
  const card = (event.target as HTMLElement).closest<HTMLElement>('.card');
  if (!card) return clear();
  select(card.dataset.path!, event.shiftKey ? 'range' : event.metaKey || event.ctrlKey ? 'toggle' : 'one');
};
$('grid').ondblclick = (event) => {
  const path = (event.target as HTMLElement).closest<HTMLElement>('.card')?.dataset.path;
  if (path) openInEditor(path);
};
$('grid').onkeydown = (event) => {
  if (dialogOpen() || compressOpen()) return;
  const at = shown.findIndex((f) => f.path === current);
  const columns = getComputedStyle($('grid')).gridTemplateColumns.split(' ').length;
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[event.key];
  if (step !== undefined) {
    const next = shown[at < 0 ? 0 : Math.max(0, Math.min(shown.length - 1, at + step))];
    if (next) {
      select(next.path);
      $('grid')
        .querySelector(`[data-path="${CSS.escape(next.path)}"]`)
        ?.scrollIntoView({ block: 'nearest' });
    }
  } else if (event.key === 'a' && (event.metaKey || event.ctrlKey)) {
    for (const f of shown) selected.add(f.path);
    renderSelection();
  } else if (event.key === 'Escape') clear();
  else if (event.key === 'Enter' && current) openInEditor(current);
  else if ((event.key === 'Delete' || event.key === 'Backspace') && selected.size) void attempt(remove());
  else return;
  event.preventDefault();
};

function openInEditor(path: string): void {
  const url = editorUrl(path);
  if (url) window.open(url, `hero-${url.slice(1, url.indexOf('.'))}`);
}

// ───────── 右邊 ─────────

/** 現在畫的是什麼：沒變就不重做（預覽不會重新載入） */
let drawn = '';
function renderDetail(): void {
  const f = current ? byPath.get(current) : undefined;
  const u = f && report?.usage[f.path];
  const key = f ? JSON.stringify([f, u, report?.duplicates.find((g) => g.includes(f.path))]) : `none${files.length}`;
  if (key === drawn) return;
  drawn = key;
  const el = $('detail');
  const samePreview = open && el.dataset.file === (f && urlOf(f));
  if (!samePreview) {
    open?.dispose();
    open = null;
  }
  if (!f) {
    delete el.dataset.file;
    el.replaceChildren(h('div', 'empty', '選一個檔案，看預覽與它被哪裡用到'));
    return;
  }
  el.dataset.file = urlOf(f);
  open ??= preview(f, cssColor('--accent'));
  const facts = h('dl');
  const fact = (name: string, value: string) => facts.append(h('dt', '', name), h('dd', '', value));
  fact('種類', kindInfo(f.kind).name);
  fact('檔案大小', formatSize(f.size));
  if (f.width && f.height) {
    fact('尺寸', `${f.width}×${f.height}`);
    fact('當貼圖時', `約 ${formatSize(gpuSize(f.width, f.height))} 顯示記憶體`);
  }
  fact('修改時間', new Date(f.mtime).toLocaleString('zh-TW', { hour12: false }));
  void open.info.then((list) => {
    if (facts.isConnected) for (const [k, v] of list) fact(k, v);
  });

  const acts = h('div', 'acts');
  const act = (text: string, click: () => void, cls = '') => {
    const b = h('button', cls, text);
    b.onclick = click;
    acts.append(b);
  };
  if (editorUrl(f.path)) act('在編輯器打開 ↗', () => openInEditor(f.path), 'primary');
  act('複製路徑', () => void attempt(navigator.clipboard.writeText(f.path).then(() => toast(`已複製 ${f.path}`))));
  if (canCompress(f)) act('壓縮…', () => compress([f.path]));
  act('刪除', () => void attempt(remove([f.path])), 'danger');

  const usage: HTMLElement[] = [h('h3', '', '用在哪裡')];
  if (!u) usage.push(h('p', 'note', '正在找…'));
  else {
    const line = h('p', 'note');
    line.append(h('span', `tag ${u.status}`, STATUS_NAME[u.status]), `　${u.note}`);
    const refs = h('ul', 'refs');
    for (const r of u.refs) {
      const li = h('li');
      const inPublic = r.file.startsWith('public/') ? r.file.slice(7) : null;
      if (inPublic && byPath.has(inPublic)) {
        const a = h('a', '', `${r.file}:${r.line}`);
        a.href = '#';
        a.onclick = (event) => {
          event.preventDefault();
          reveal(inPublic);
        };
        li.append(a);
      } else li.textContent = `${r.file}:${r.line}`;
      refs.append(li);
    }
    usage.push(line, refs);
    const twins = report!.duplicates.find((g) => g.includes(f.path))?.filter((p) => p !== f.path);
    if (twins) {
      const list = h('ul', 'refs');
      for (const p of twins) {
        const li = h('li');
        const a = h('a', '', p);
        a.href = '#';
        a.onclick = (event) => {
          event.preventDefault();
          reveal(p);
        };
        li.append(a);
        list.append(li);
      }
      usage.push(h('h3', '', '內容一樣的檔案'), list);
    }
  }
  el.replaceChildren(open.el, h('h2', '', baseName(f.path)), h('div', 'path', f.path), facts, acts, ...usage);
}

// ───────── 刪除與復原 ─────────

async function remove(paths: string[] = [...selected]): Promise<void> {
  const list = files.filter((f) => paths.includes(f.path));
  if (!list.length) return;
  const risky = list.filter((f) => ['used', 'maybe'].includes(report?.usage[f.path]?.status ?? 'maybe'));
  const names = list
    .slice(0, 8)
    .map((f) => f.path)
    .join('\n');
  const more = list.length > 8 ? `\n…還有 ${list.length - 8} 個` : '';
  const used = risky.filter((f) => report?.usage[f.path]?.status === 'used').length;
  const warn = !report
    ? '\n\n⚠ 還沒找完它們被哪裡用到。'
    : risky.length
      ? `\n\n⚠ 其中 ${used ? `${used} 個遊戲有用到` : ''}${used && risky.length > used ? '、' : ''}${risky.length > used ? `${risky.length - used} 個可能用到` : ''}，刪除後遊戲可能會出錯。`
      : '';
  const ok = await showConfirm(`${names}${more}\n\n會移到回收區，之後可以復原。${warn}`, {
    title: `刪除 ${list.length} 個檔案（${formatSize(sumSize(list))}）？`,
    ok: '刪除',
    danger: true,
  });
  if (!ok) return;
  await post('remove', { paths: list.map((f) => f.path) });
  clear();
  await load();
  toast(`已移到回收區：${list.length} 個檔案`);
}
function compress(paths: string[] = [...selected]): void {
  // 蓋住的預覽先停下來（和壓縮視窗的預覽共用繪製器）
  open?.dispose();
  open = null;
  drawn = '';
  openCompress(
    files.filter((f) => paths.includes(f.path) && canCompress(f)),
    renderDetail,
    (entry) => {
      const [first] = entry.compressed!;
      void attempt(
        load().then(() => {
          reveal(first.to);
          const after = sumSize(entry.compressed!);
          toast(
            `已壓縮 ${entry.files.length} 個檔案：${formatSize(sumSize(entry.files))} → ${formatSize(after)}，原檔在回收區`,
          );
        }),
      );
    },
  );
}
$('compressBtn').onclick = () => compress();
$('removeBtn').onclick = () => void attempt(remove());

async function showTrash(): Promise<void> {
  const list = await request<TrashEntry[]>('/__assets/trash');
  $('trashList').replaceChildren(
    ...(list.length ? [] : [h('div', 'empty', '回收區是空的')]),
    ...list.map((t) => {
      const el = h('div', 'batch');
      const row = h('div', 'row');
      const restore = h('button', '', '復原');
      restore.onclick = () =>
        void attempt(
          post('restore', { id: t.id })
            .then(() => Promise.all([load(), showTrash()]))
            .then(() => toast(`已放回 ${t.files.length} 個檔案`)),
        );
      const purge = h('button', 'danger', '永久刪除');
      purge.onclick = () =>
        void attempt(
          showConfirm(`${t.files.length} 個檔案（${formatSize(sumSize(t.files))}），之後無法復原。`, {
            title: '永久刪除？',
            ok: '永久刪除',
            danger: true,
          }).then(async (ok) => {
            if (!ok) return;
            await post('purge', { id: t.id });
            await showTrash();
          }),
        );
      const date = new Date(t.date).toLocaleString('zh-TW', { hour12: false });
      const what = t.compressed ? '壓縮前的原檔' : '刪除';
      row.append(
        h('span', '', `${date}　${what}　${t.files.length} 個檔案，${formatSize(sumSize(t.files))}`),
        restore,
        purge,
      );
      const names = t.files.slice(0, 6).map((f) => f.path);
      if (t.files.length > 6) names.push(`…還有 ${t.files.length - 6} 個`);
      el.append(row, h('div', 'files', names.join('、')));
      return el;
    }),
  );
  $('trash').hidden = false;
}
const closeTrash = () => void ($('trash').hidden = true);
$('trashBtn').onclick = () => void attempt(showTrash());
$('trashClose').onclick = closeTrash;
$('trash').onclick = (event) => {
  if (event.target === $('trash')) closeTrash();
};
addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !$('trash').hidden && !dialogOpen()) closeTrash();
});

onThemeChange(() => {
  // 波形的顏色跟著外觀
  cards.clear();
  drawn = '';
  render();
});

const status = CHIPS.find(([id]) => id === params.get('status'))?.[0];
if (status) filter.status = status;
await attempt(load());
const asked = params.get('path');
if (asked) reveal(asked);

/** UI 檢查（tools/check-asset-browser.mjs）用 */
Object.assign(window, {
  assetBrowser: {
    get files() {
      return files;
    },
    get shown() {
      return shown;
    },
    get report() {
      return report;
    },
    get selected() {
      return [...selected];
    },
    reveal,
    load,
  },
});
