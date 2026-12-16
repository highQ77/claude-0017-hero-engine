/**
 * 後製編輯器的控制項：滑桿列、開關、選單、顏色、三個色輪（陰影／中間調／亮部）。
 * 每個控制項拖曳中呼叫 onInput(值, false)，放開（確定）時 onInput(值, true)（給復原用）。
 */
import { colorWheel } from '../shared/colorWheel';
import { h } from '../shared/dom';
import type { RGBTriple } from '../../postfx/settings';

/** 一列的選項 */
export interface SliderOptions {
  min: number;
  max: number;
  step?: number;
  /** 對數刻度（範圍很大的數值：對焦距離、光圈） */
  log?: boolean;
  /** 預設值（和它不同時名稱加粗；右鍵重設） */
  def?: number;
  /** 滑鼠停在名稱上的說明 */
  title?: string;
  /** 小數位數（數字框） */
  digits?: number;
}

const fmt = (v: number, digits: number) => {
  const s = v.toFixed(digits);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
};

function setFill(r: HTMLInputElement): void {
  const min = Number(r.min);
  const max = Number(r.max);
  r.style.setProperty('--fill', `${((Number(r.value) - min) / (max - min || 1)) * 100}%`);
}

/**
 * 滑桿列：名稱、滑桿、數字框
 * @param label 名稱
 * @param value 目前的值
 * @param opts 範圍、預設值
 * @param onInput 改變時（done：放開滑鼠、數字框確定）
 */
export function sliderRow(
  label: string,
  value: number,
  opts: SliderOptions,
  onInput: (v: number, done: boolean) => void,
): HTMLElement {
  const row = h('div', 'row');
  const lab = h('label', '', label);
  if (opts.title) lab.title = opts.title;
  const range = h('input');
  range.type = 'range';
  const num = h('input');
  num.type = 'number';
  num.step = String(opts.step ?? (opts.max - opts.min) / 100);
  const digits = opts.digits ?? Math.max(0, Math.ceil(-Math.log10(opts.step ?? (opts.max - opts.min) / 100)));
  const toPos = (v: number) =>
    opts.log ? (Math.log(Math.max(v, opts.min)) - Math.log(opts.min)) / (Math.log(opts.max) - Math.log(opts.min)) : v;
  const fromPos = (p: number) =>
    opts.log ? Math.exp(Math.log(opts.min) + p * (Math.log(opts.max) - Math.log(opts.min))) : p;
  if (opts.log) {
    range.min = '0';
    range.max = '1';
    range.step = '0.001';
  } else {
    range.min = String(opts.min);
    range.max = String(opts.max);
    range.step = String(opts.step ?? (opts.max - opts.min) / 200);
  }
  const show = (v: number) => {
    range.value = String(toPos(v));
    num.value = opts.log ? String(Number(v.toPrecision(3))) : fmt(v, digits);
    setFill(range);
    lab.classList.toggle('changed', opts.def !== undefined && Math.abs(v - opts.def) > 1e-9);
  };
  show(value);
  range.addEventListener('input', () => {
    let v = fromPos(Number(range.value));
    if (opts.log) v = Number(v.toPrecision(3));
    show(v);
    onInput(v, false);
  });
  range.addEventListener('change', () =>
    onInput(opts.log ? Number(fromPos(Number(range.value)).toPrecision(3)) : Number(range.value), true),
  );
  num.addEventListener('change', () => {
    const v = Number(num.value);
    if (!Number.isFinite(v)) return show(value);
    show(v);
    onInput(v, true);
  });
  // 右鍵或雙擊名稱：回到預設值
  if (opts.def !== undefined) {
    const reset = (e: Event) => {
      e.preventDefault();
      show(opts.def!);
      onInput(opts.def!, true);
    };
    lab.addEventListener('contextmenu', reset);
    lab.addEventListener('dblclick', reset);
    lab.title = `${opts.title ? `${opts.title}\n` : ''}雙擊或右鍵：回到預設值 ${opts.def}`;
  }
  row.append(lab, range, num);
  return row;
}

/** 開關（勾選框） */
export function checkRow(label: string, value: boolean, onInput: (v: boolean) => void, title = ''): HTMLElement {
  const row = h('div', 'row wide');
  const lab = h('label', '', label);
  const sw = h('label', 'switch');
  const box = h('input');
  box.type = 'checkbox';
  box.checked = value;
  box.addEventListener('change', () => onInput(box.checked));
  sw.append(box, h('span', '', value ? '開' : '關'));
  box.addEventListener('change', () => {
    sw.lastElementChild!.textContent = box.checked ? '開' : '關';
  });
  if (title) row.title = title;
  row.append(lab, sw);
  return row;
}

/** 下拉選單 */
export function selectRow<T extends string>(
  label: string,
  value: T,
  options: readonly (readonly [T, string])[],
  onInput: (v: T) => void,
  title = '',
): HTMLElement {
  const row = h('div', 'row wide');
  const sel = h('select');
  for (const [v, text] of options) {
    const o = h('option', '', text);
    o.value = v;
    sel.append(o);
  }
  sel.value = value;
  sel.addEventListener('change', () => onInput(sel.value as T));
  if (title) row.title = title;
  row.append(h('label', '', label), sel);
  return row;
}

/** 顏色（圓形色盤） */
export function colorRow(
  label: string,
  value: string,
  onInput: (hex: string, done: boolean) => void,
  opts: { def?: string; title?: string } = {},
): HTMLElement {
  const row = h('div', 'row wide');
  const lab = h('label', '', label);
  if (opts.title) lab.title = opts.title;
  const mark = (hex: string) =>
    lab.classList.toggle('changed', opts.def !== undefined && hex.toLowerCase() !== opts.def.toLowerCase());
  const wrap = h('div');
  wrap.style.cssText = 'display:flex;align-items:center;gap:8px';
  const code = h('span', 'mono muted', value);
  code.style.fontSize = '11px';
  const wheel = colorWheel({
    value,
    title: opts.title,
    onInput: (hex) => {
      code.textContent = hex;
      mark(hex);
      onInput(hex, false);
    },
    onChange: (hex) => {
      code.textContent = hex;
      mark(hex);
      onInput(hex, true);
    },
  });
  wrap.append(wheel, code);
  if (opts.def) {
    const reset = h('button', 'small-btn', '重設');
    reset.title = `回到 ${opts.def}`;
    reset.style.cssText = 'font-size:11px;padding:1px 7px;height:auto';
    reset.addEventListener('click', () => {
      wheel.value = opts.def!;
      code.textContent = opts.def!;
      mark(opts.def!);
      onInput(opts.def!, true);
    });
    wrap.append(reset);
  }
  mark(value);
  row.append(lab, wrap);
  return row;
}

// ───────── 色輪（陰影／中間調／亮部） ─────────

const SQRT3 = Math.sqrt(3);

/** 三個數字 → 主值（平均）與色偏（色度平面上的 x、y） */
export function tripleToWheel(t: RGBTriple): { master: number; x: number; y: number } {
  const master = (t[0] + t[1] + t[2]) / 3;
  return { master, x: (2 * t[0] - t[1] - t[2]) / 2, y: ((t[1] - t[2]) * SQRT3) / 2 };
}

/** 主值與色偏 → 三個數字 */
export function wheelToTriple(master: number, x: number, y: number): RGBTriple {
  return [master + (2 / 3) * x, master - x / 3 + y / SQRT3, master - x / 3 - y / SQRT3];
}

/** 一個色輪的設定 */
export interface WheelOptions {
  label: string;
  /** 主值的範圍與預設值 */
  min: number;
  max: number;
  def: number;
  /** 色輪最外圈代表的色偏大小 */
  reach: number;
  title?: string;
}

/**
 * 色輪：拖曳圓盤裡的點決定色偏（方向是色相、離中心越遠越強），下面的滑桿是整體的值。
 * 雙擊圓盤：回到預設值
 * @param opts 名稱、範圍
 * @param value 目前的三個數字
 * @param onInput 改變時
 */
export function triWheel(
  opts: WheelOptions,
  value: RGBTriple,
  onInput: (t: RGBTriple, done: boolean) => void,
): HTMLElement {
  const box = h('div', 'wheel');
  if (opts.title) box.title = opts.title;
  const canvas = h('canvas');
  const size = 92;
  canvas.width = canvas.height = size * 2;
  const range = h('input');
  range.type = 'range';
  range.min = String(opts.min);
  range.max = String(opts.max);
  range.step = String((opts.max - opts.min) / 200);
  const val = h('span', 'val');
  let { master, x, y } = tripleToWheel(value);
  const draw = () => {
    const ctx = canvas.getContext('2d')!;
    const c = size;
    const r = size - 6;
    ctx.clearRect(0, 0, c * 2, c * 2);
    // 色相（數學的角度：紅色在右邊、逆時針是綠、藍；畫布的 y 往下，所以角度反過來）
    const grad = ctx.createConicGradient(0, c, c);
    for (let i = 0; i <= 12; i++) {
      const t = i / 12;
      grad.addColorStop(t, `hsl(${(1 - t) * 360}, 75%, 55%)`);
    }
    ctx.beginPath();
    ctx.arc(c, c, r, 0, Math.PI * 2);
    ctx.fillStyle = grad;
    ctx.fill();
    const fade = ctx.createRadialGradient(c, c, 0, c, c, r);
    fade.addColorStop(0, 'rgba(128,128,128,1)');
    fade.addColorStop(1, 'rgba(128,128,128,0)');
    ctx.fillStyle = fade;
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.35)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(c - 8, c);
    ctx.lineTo(c + 8, c);
    ctx.moveTo(c, c - 8);
    ctx.lineTo(c, c + 8);
    ctx.stroke();
    const px = c + (x / opts.reach) * r;
    const py = c - (y / opts.reach) * r;
    ctx.beginPath();
    ctx.arc(px, py, 9, 0, Math.PI * 2);
    ctx.fillStyle = '#fff';
    ctx.fill();
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 2;
    ctx.stroke();
    range.value = String(master);
    setFill(range);
    const t = wheelToTriple(master, x, y);
    val.textContent = t.map((v) => v.toFixed(2)).join(' ');
    const changed = Math.abs(master - opts.def) > 1e-6 || Math.hypot(x, y) > 1e-6;
    lab.classList.toggle('changed', changed);
  };
  const lab = h('span', '', opts.label);
  const emit = (done: boolean) => onInput(wheelToTriple(master, x, y), done);
  let dragging = false;
  const move = (e: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    let dx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    let dy = -(((e.clientY - rect.top) / rect.height) * 2 - 1);
    const d = Math.hypot(dx, dy) / ((size - 6) / size);
    if (d > 1) {
      dx /= d;
      dy /= d;
    }
    // 中心附近吸住（容易回到沒有色偏）
    const k = (size - 6) / size;
    x = (dx / k) * opts.reach;
    y = (dy / k) * opts.reach;
    if (Math.hypot(x, y) < opts.reach * 0.04) x = y = 0;
    draw();
    emit(false);
  };
  canvas.addEventListener('pointerdown', (e) => {
    dragging = true;
    canvas.setPointerCapture(e.pointerId);
    move(e);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (dragging) move(e);
  });
  canvas.addEventListener('pointerup', () => {
    if (!dragging) return;
    dragging = false;
    emit(true);
  });
  canvas.addEventListener('dblclick', () => {
    master = opts.def;
    x = y = 0;
    draw();
    emit(true);
  });
  range.addEventListener('input', () => {
    master = Number(range.value);
    draw();
    emit(false);
  });
  range.addEventListener('change', () => emit(true));
  range.addEventListener('dblclick', () => {
    master = opts.def;
    draw();
    emit(true);
  });
  box.append(lab, canvas, range, val);
  draw();
  return box;
}
