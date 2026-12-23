/** 壓縮視窗：選格式 → 壓縮（Worker）→ 比較大小與畫面 → 換掉原檔（原檔進回收區，可以復原） */
import { cssColor } from '../shared/appearance';
import { dialogOpen } from '../shared/dialog';
import { h } from '../shared/dom';
import { request } from '../shared/http';
import {
  type CompressReply,
  type CompressSettings,
  type CompressStats,
  DEFAULTS,
  type TextureFormat,
  isKtx2Format,
  targetPath,
} from './compressSettings';
import { type AssetFile, type CompressPlan, type TrashEntry, baseName, formatSize } from './model';
import { type Preview, preview, urlOf } from './preview';

interface Row {
  file: AssetFile;
  to: string;
  state: 'wait' | 'busy' | 'done' | 'error';
  message: string;
  result?: { bytes: Uint8Array; stats: CompressStats; url: string };
  on: boolean;
  blocked: string | null;
}

const FORMATS: [TextureFormat, string, string][] = [
  ['webp', 'WebP', '下載量最小，遊戲不用改；顯示記憶體不變'],
  ['etc1s', 'KTX2 小檔案', '顯示記憶體約剩四分之一；細節會少一點。法線貼圖自動用高品質'],
  ['uastc', 'KTX2 高品質', '顯示記憶體約剩四分之一，畫質好；檔案通常比 JPG、WebP 大'],
  ['keep', '不換格式', '圖片只縮小尺寸；模型只壓縮幾何與動畫'],
];

/** 開著的壓縮視窗；同時只有一個 */
let isOpen = false;
export const compressOpen = () => isOpen;

/**
 * 打開壓縮視窗
 * @param files 要壓縮的檔案（canCompress 的）
 * @param onClose 視窗關閉時（取消、換掉之後都會）
 * @param onApplied 換掉原檔之後
 */
export function openCompress(files: AssetFile[], onClose: () => void, onApplied: (entry: TrashEntry) => void): void {
  if (isOpen) return;
  isOpen = true;
  const settings: CompressSettings = { ...DEFAULTS };
  let rows: Row[] = [];
  let workers: Worker[] = [];
  /** 換了設定就加一：舊的結果不理 */
  let round = 0;
  let current = 0;
  let setup: string | null = null;
  let planError = '';
  let panes: Preview[] = [];
  let applying = false;
  const hasModel = files.some((f) => f.kind === 'model');
  const hasImage = files.some((f) => f.kind !== 'model');

  // ── 畫面 ──
  const back = h('div', 'cz-back');
  const box = h('div', 'cz');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', '壓縮');
  const head = h('div', 'panel-head');
  const x = h('button', 'icon-btn ghost', '✕');
  x.title = '關閉（Esc）';
  head.append(
    h('span', 'title', files.length === 1 ? `壓縮 ${baseName(files[0].path)}` : `壓縮 ${files.length} 個檔案`),
    h('span', 'spacer'),
    x,
  );
  const form = h('div', 'cz-form');
  const note = h('p', 'note');
  const table = h('table', 'cz-table');
  const compare = h('div', 'cz-compare');
  const foot = h('div', 'cz-foot');
  const total = h('span', 'cz-total');
  const cancel = h('button', '', '取消');
  const apply = h('button', 'primary', '換掉原檔');
  apply.id = 'czApply';
  foot.append(total, h('span', 'spacer'), cancel, apply);
  const body = h('div', 'cz-body');
  body.append(form, note, table, compare);
  box.append(head, body, foot);
  back.append(box);

  const field = <T extends string>(label: string, options: [T, string][], value: T, set: (v: T) => void) => {
    const s = h('select');
    for (const [v, text] of options) {
      const o = h('option', '', text);
      o.value = v;
      s.append(o);
    }
    s.value = value;
    s.onchange = () => {
      set(s.value as T);
      void start();
    };
    const l = h('label', '', label);
    l.append(s);
    form.append(l);
    return { s, l };
  };
  field(
    hasImage ? '圖片格式' : '模型裡的貼圖',
    FORMATS.map(([v, n]) => [v, n]),
    settings.format,
    (v) => {
      settings.format = v;
    },
  ).s.id = 'czFormat';
  field(
    '最大邊長',
    [['0', '不縮小'], ...[4096, 2048, 1024, 512, 256].map((n): [string, string] => [String(n), String(n)])],
    '0',
    (v) => {
      settings.maxSize = Number(v);
    },
  ).s.id = 'czSize';
  const quality = field(
    '品質',
    [
      ['95', '很高'],
      ['85', '高'],
      ['70', '中'],
      ['50', '低'],
    ],
    '85',
    (v) => {
      settings.quality = Number(v);
    },
  );
  const role = field(
    '用途',
    [
      ['auto', '依檔名判斷'],
      ['color', '顏色'],
      ['normal', '法線'],
      ['data', '資料（粗糙度、遮蔽…）'],
    ],
    'auto',
    (v) => {
      settings.role = v;
    },
  );

  // ── 壓縮 ──
  const stop = () => {
    for (const w of workers) w.terminate();
    workers = [];
    for (const r of rows) if (r.result) URL.revokeObjectURL(r.result.url);
  };

  async function start(): Promise<void> {
    const mine = ++round;
    stop();
    quality.l.hidden = settings.format === 'uastc';
    role.l.hidden = !hasImage || !isKtx2Format(settings.format);
    rows = files.map((file) => ({
      file,
      to: targetPath(file.path, settings.format),
      state: 'wait',
      message: '',
      on: false,
      blocked: null,
    }));
    setup = null;
    planError = '';
    render();
    showCompare();
    try {
      const plan = await request<CompressPlan>('/__assets/plan', {
        method: 'POST',
        body: JSON.stringify({
          items: rows.map(({ file, to }) => ({ path: file.path, to })),
          ktx2: isKtx2Format(settings.format),
        }),
      });
      if (mine !== round) return;
      setup = plan.setup;
      for (const [i, item] of plan.items.entries()) rows[i].blocked = item.blocked;
    } catch (error) {
      if (mine !== round) return;
      planError = (error as Error).message;
    }
    render();
    const queue = rows.map((_, i) => i).filter((i) => !rows[i].blocked);
    const count = Math.min(queue.length, 4, Math.max(1, Math.floor((navigator.hardwareConcurrency || 4) / 2)));
    for (let n = 0; n < count; n++) {
      const worker = new Worker(new URL('./compress.worker.ts', import.meta.url), { type: 'module' });
      workers.push(worker);
      const next = async (): Promise<void> => {
        const i = queue.shift();
        if (i === undefined) return worker.terminate();
        const row = rows[i];
        row.state = 'busy';
        render();
        try {
          const res = await fetch(urlOf(row.file), { cache: 'no-store' });
          if (!res.ok) throw new Error(`讀不到檔案（${res.status}）`);
          const bytes = new Uint8Array(await res.arrayBuffer());
          if (mine !== round) return;
          worker.postMessage({ id: i, name: row.file.path, bytes, settings: { ...settings } }, [bytes.buffer]);
        } catch (error) {
          if (mine !== round) return;
          Object.assign(row, { state: 'error', message: (error as Error).message });
          render();
          void next();
        }
      };
      worker.onmessage = ({ data }: MessageEvent<CompressReply>) => {
        if (mine !== round) return;
        const row = rows[data.id];
        if ('error' in data) Object.assign(row, { state: 'error', message: data.error });
        else {
          const { bytes, stats } = data;
          row.state = 'done';
          row.result = { bytes, stats, url: URL.createObjectURL(new Blob([bytes as BlobPart])) };
          // 沒有變小、也沒省到顯示記憶體的不換
          row.on = bytes.length < row.file.size || stats.gpuAfter < stats.gpuBefore;
          if (!row.on) row.message = '沒有比較小';
        }
        render();
        if (data.id === current) showCompare();
        void next();
      };
      worker.onerror = (e) => {
        if (mine !== round) return;
        for (const r of rows)
          if (r.state !== 'done')
            Object.assign(r, { state: 'error', message: `壓縮程式沒辦法啟動：${e.message || '未知的錯誤'}` });
        queue.length = 0;
        render();
      };
      void next();
    }
  }

  // ── 顯示 ──
  const change = (before: number, after: number) =>
    before ? `${after <= before ? '−' : '+'}${Math.abs(Math.round((1 - after / before) * 100))}%` : '';

  function render(): void {
    const info = FORMATS.find(([f]) => f === settings.format)![2];
    note.replaceChildren(
      `${info}。`,
      ...(hasModel ? ['模型的幾何與動畫一律用 meshopt 壓縮，引擎內建就能讀。'] : []),
      ...(setup ? [h('b', '', `會在 ${setup} 幫遊戲開啟 KTX2（多約 600 KB 的轉碼程式）。`)] : []),
      ...(planError ? [h('span', 'pv-error', planError)] : []),
    );
    const header = h('tr');
    for (const t of ['', '檔案', '原本', '壓縮後', '', '貼圖的顯示記憶體']) header.append(h('th', '', t));
    table.replaceChildren(
      header,
      ...rows.map((r, i) => {
        const tr = h('tr', i === current ? 'active' : '');
        tr.onclick = () => {
          if (current === i) return;
          current = i;
          render();
          showCompare();
        };
        const check = h('input');
        check.type = 'checkbox';
        check.checked = r.on;
        check.disabled = r.state !== 'done' || !!r.blocked || applying;
        check.title = '換掉這個檔案';
        check.onclick = (e) => e.stopPropagation();
        check.onchange = () => {
          r.on = check.checked;
          render();
        };
        const first = h('td');
        first.append(check);
        const name = h('td', 'cz-name', r.to === r.file.path ? r.file.path : `${r.file.path} → ${baseName(r.to)}`);
        const size = r.result?.bytes.length;
        const after = r.blocked
          ? h('td', 'pv-error', r.blocked)
          : r.state === 'error'
            ? h('td', 'pv-error', r.message)
            : h('td', '', size === undefined ? (r.state === 'busy' ? '壓縮中…' : '等待中') : formatSize(size));
        tr.append(first, name, h('td', '', formatSize(r.file.size)), after);
        if (r.blocked || r.state === 'error') after.colSpan = 3;
        else
          tr.append(
            h(
              'td',
              size !== undefined && size < r.file.size ? 'good' : '',
              size === undefined ? '' : change(r.file.size, size),
            ),
            h(
              'td',
              '',
              r.result?.stats.gpuBefore
                ? r.result.stats.gpuAfter === r.result.stats.gpuBefore
                  ? formatSize(r.result.stats.gpuBefore)
                  : `${formatSize(r.result.stats.gpuBefore)} → 約 ${formatSize(r.result.stats.gpuAfter)}`
                : '',
            ),
          );
        return tr;
      }),
    );
    const picked = rows.filter((r) => r.on && r.result);
    const busy = rows.some((r) => !r.blocked && (r.state === 'wait' || r.state === 'busy'));
    const before = picked.reduce((n, r) => n + r.file.size, 0);
    const after = picked.reduce((n, r) => n + r.result!.bytes.length, 0);
    const finished = rows.filter((r) => r.blocked || r.state === 'done' || r.state === 'error').length;
    total.textContent = busy
      ? `壓縮中 ${finished}／${rows.length}…`
      : picked.length
        ? `${picked.length} 個檔案：${formatSize(before)} → ${formatSize(after)}（${change(before, after)}）`
        : '沒有要換的檔案';
    apply.disabled = busy || !picked.length || applying || !!planError;
    apply.textContent = applying ? '寫入中…' : '換掉原檔';
  }

  function showCompare(): void {
    for (const p of panes) p.dispose();
    panes = [];
    const r = rows[current];
    const side = (title: string, p: Preview | null, text = '') => {
      const el = h('div', 'cz-side');
      el.append(h('h3', '', title), p ? p.el : h('div', 'empty', text));
      if (p) panes.push(p);
      return el;
    };
    const color = cssColor('--accent');
    compare.replaceChildren(
      side(`原本　${formatSize(r.file.size)}`, preview(r.file, color)),
      r.result
        ? side(`壓縮後　${formatSize(r.result.bytes.length)}`, preview({ ...r.file, path: r.to }, color, r.result.url))
        : side('壓縮後', null, r.blocked ?? (r.state === 'error' ? r.message : '壓縮中…')),
    );
  }

  const close = () => {
    if (applying) return;
    round++;
    stop();
    for (const p of panes) p.dispose();
    back.remove();
    removeEventListener('keydown', onKey, true);
    isOpen = false;
    onClose();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || dialogOpen()) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  addEventListener('keydown', onKey, true);
  x.onclick = cancel.onclick = close;

  apply.onclick = async () => {
    applying = true;
    render();
    try {
      const items = [];
      const chosen = rows.filter((r) => r.on && r.result && !r.blocked);
      for (const r of chosen) {
        const { token } = await request<{ token: string }>('/__assets/stage', {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: r.result!.bytes as BodyInit,
        });
        items.push({ path: r.file.path, to: r.to, token, mtime: r.file.mtime });
      }
      const entry = await request<TrashEntry>('/__assets/compress', {
        method: 'POST',
        body: JSON.stringify({ items, ktx2: isKtx2Format(settings.format) }),
      });
      applying = false;
      close();
      onApplied(entry);
    } catch (error) {
      applying = false;
      planError = '';
      render();
      note.append(h('span', 'pv-error', ` 沒有換掉任何檔案：${(error as Error).message}`));
    }
  };

  document.body.append(back);
  cancel.focus();
  void start();
}
