/**
 * 圓形取色色盤：一顆圓形的色塊，點一下打開色輪（角度是色相、離中心越遠越鮮豔）、亮度滑桿、色碼。
 * 拖曳時 onInput 即時更新，放開（或改色碼、亮度）時 onChange 確定（給復原用）。
 * 點外面或按 Esc 關閉。
 */

export interface ColorWheelOptions {
  /** 一開始的顏色（#rrggbb） */
  value: string;
  /** 拖曳中（即時預覽） */
  onInput?: (hex: string) => void;
  /** 確定（放開滑鼠、改色碼、改亮度） */
  onChange?: (hex: string) => void;
  /** 滑鼠停在色塊上的說明 */
  title?: string;
}

/** 色盤的元素：value 讀寫目前的顏色 */
export interface ColorWheelElement extends HTMLButtonElement {
  value: string;
}

const WHEEL = 168;

function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const f = (n: number) => {
    const k = (n + h * 6) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return [f(5), f(3), f(1)];
}

function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
    if (h < 0) h += 1;
  }
  return [h, max === 0 ? 0 : d / max, max];
}

function toHex([r, g, b]: [number, number, number]): string {
  const c = (v: number) =>
    Math.round(Math.max(0, Math.min(1, v)) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

function parseHex(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(hex.trim());
  if (!m) return null;
  const s = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1];
  return [0, 2, 4].map((i) => Number.parseInt(s.slice(i, i + 2), 16) / 255) as [number, number, number];
}

let styled = false;
function injectStyle(): void {
  if (styled) return;
  styled = true;
  const st = document.createElement('style');
  st.textContent = `
.cw-swatch { flex: 0 0 auto; width: 28px; height: 28px; padding: 0; border-radius: 50%; border: 2px solid var(--line-hi, #ccc);
  box-shadow: inset 0 0 0 2px var(--panel, #fff); cursor: pointer; }
.cw-swatch:hover { border-color: var(--accent, #e8833a); }
.cw-pop { position: fixed; z-index: 1000; width: ${WHEEL + 24}px; padding: 12px; border-radius: 14px;
  background: var(--panel, #fff); border: 1px solid var(--line, #ddd); box-shadow: 0 10px 30px rgba(0,0,0,.25);
  display: flex; flex-direction: column; gap: 10px; }
.cw-wheel { position: relative; width: ${WHEEL}px; height: ${WHEEL}px; touch-action: none; cursor: crosshair; }
.cw-wheel canvas { width: 100%; height: 100%; border-radius: 50%; display: block; }
.cw-dot { position: absolute; width: 14px; height: 14px; margin: -7px 0 0 -7px; border-radius: 50%;
  border: 2px solid #fff; box-shadow: 0 0 0 1px rgba(0,0,0,.5); pointer-events: none; }
.cw-row { display: flex; align-items: center; gap: 8px; }
.cw-row input[type=range] { flex: 1; min-width: 0; }
.cw-row input[type=text] { flex: 1; min-width: 0; font: 12px var(--mono, monospace); }
.cw-prev { flex: 0 0 auto; width: 24px; height: 24px; border-radius: 50%; border: 1px solid var(--line, #ddd); }
`;
  document.head.append(st);
}

/**
 * 圓形取色色盤
 * @param opts 顏色、事件
 */
export function colorWheel(opts: ColorWheelOptions): ColorWheelElement {
  injectStyle();
  const btn = document.createElement('button') as ColorWheelElement;
  btn.type = 'button';
  btn.className = 'cw-swatch';
  btn.title = opts.title ?? '選顏色';
  let hex = parseHex(opts.value) ? toHex(parseHex(opts.value)!) : '#808080';
  let hsv = rgbToHsv(...parseHex(hex)!);
  btn.style.background = hex;
  Object.defineProperty(btn, 'value', {
    get: () => hex,
    set: (v: string) => {
      const rgb = parseHex(v);
      if (!rgb) return;
      hex = toHex(rgb);
      hsv = rgbToHsv(...rgb);
      btn.style.background = hex;
    },
  });

  let pop: HTMLDivElement | null = null;
  const close = () => {
    pop?.remove();
    pop = null;
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', esc, true);
  };
  const outside = (e: PointerEvent) => {
    if (pop && !pop.contains(e.target as Node) && e.target !== btn) close();
  };
  const esc = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  };

  btn.onclick = () => {
    if (pop) return close();
    pop = document.createElement('div');
    pop.className = 'cw-pop';
    const wheel = document.createElement('div');
    wheel.className = 'cw-wheel';
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = WHEEL * 2;
    const dot = document.createElement('div');
    dot.className = 'cw-dot';
    wheel.append(canvas, dot);
    const valueRow = document.createElement('div');
    valueRow.className = 'cw-row';
    const value = document.createElement('input');
    value.type = 'range';
    value.min = '0';
    value.max = '1';
    value.step = '0.01';
    value.title = '亮度';
    const prev = document.createElement('span');
    prev.className = 'cw-prev';
    valueRow.append(value, prev);
    const hexRow = document.createElement('div');
    hexRow.className = 'cw-row';
    const text = document.createElement('input');
    text.type = 'text';
    text.spellcheck = false;
    text.title = '色碼（#rrggbb）';
    hexRow.append(text);
    pop.append(wheel, valueRow, hexRow);
    document.body.append(pop);

    // 放在色塊下面（超出畫面就放上面、往左移）
    const r = btn.getBoundingClientRect();
    const pr = pop.getBoundingClientRect();
    const left = Math.max(8, Math.min(r.left, innerWidth - pr.width - 8));
    const top = r.bottom + 6 + pr.height > innerHeight ? Math.max(8, r.top - 6 - pr.height) : r.bottom + 6;
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;

    const ctx = canvas.getContext('2d')!;
    const img = ctx.createImageData(canvas.width, canvas.height);
    let drawnV = -1;
    const drawWheel = () => {
      if (drawnV === hsv[2]) return;
      drawnV = hsv[2];
      const n = canvas.width;
      const c = n / 2;
      for (let y = 0; y < n; y++)
        for (let x = 0; x < n; x++) {
          const dx = x + 0.5 - c;
          const dy = y + 0.5 - c;
          const d = Math.hypot(dx, dy) / c;
          const o = (y * n + x) * 4;
          if (d > 1) {
            img.data[o + 3] = 0;
            continue;
          }
          const h = (Math.atan2(dy, dx) / (Math.PI * 2) + 1) % 1;
          const [rr, gg, bb] = hsvToRgb(h, d, hsv[2]);
          img.data[o] = rr * 255;
          img.data[o + 1] = gg * 255;
          img.data[o + 2] = bb * 255;
          // 邊緣反鋸齒
          img.data[o + 3] = Math.min(1, (1 - d) * c) * 255;
        }
      ctx.putImageData(img, 0, 0);
    };
    const sync = () => {
      drawWheel();
      const a = hsv[0] * Math.PI * 2;
      dot.style.left = `${WHEEL / 2 + Math.cos(a) * hsv[1] * (WHEEL / 2)}px`;
      dot.style.top = `${WHEEL / 2 + Math.sin(a) * hsv[1] * (WHEEL / 2)}px`;
      dot.style.background = hex;
      value.value = String(hsv[2]);
      value.style.background = `linear-gradient(90deg, #000, ${toHex(hsvToRgb(hsv[0], hsv[1], 1))})`;
      prev.style.background = hex;
      if (document.activeElement !== text) text.value = hex;
      btn.style.background = hex;
    };
    const set = (h: number, s: number, v: number) => {
      hsv = [h, s, v];
      hex = toHex(hsvToRgb(h, s, v));
      sync();
      opts.onInput?.(hex);
    };
    const pick = (e: PointerEvent) => {
      const b = wheel.getBoundingClientRect();
      const dx = e.clientX - (b.left + b.width / 2);
      const dy = e.clientY - (b.top + b.height / 2);
      const s = Math.min(1, Math.hypot(dx, dy) / (b.width / 2));
      // 太暗時看不出色相：拖曳色輪時亮度至少 0.15
      set((Math.atan2(dy, dx) / (Math.PI * 2) + 1) % 1, s, Math.max(hsv[2], 0.15));
    };
    wheel.onpointerdown = (e) => {
      wheel.setPointerCapture(e.pointerId);
      pick(e);
      wheel.onpointermove = pick;
    };
    wheel.onpointerup = () => {
      wheel.onpointermove = null;
      opts.onChange?.(hex);
    };
    value.oninput = () => set(hsv[0], hsv[1], Number(value.value));
    value.onchange = () => opts.onChange?.(hex);
    text.onchange = () => {
      const rgb = parseHex(text.value);
      if (!rgb) {
        text.value = hex;
        return;
      }
      set(...rgbToHsv(...rgb));
      opts.onChange?.(hex);
    };
    sync();
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', esc, true);
  };
  return btn;
}
