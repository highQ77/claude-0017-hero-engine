/** 效能分析器的圖：每幀時間（各階段疊起來）與小折線圖，畫在 canvas 上 */
import type { ProfileFrame } from '../../scene/profiler';
import { isDropped, percentile } from './analysis';

/** 把 CSS 變數（light-dark()）換成 canvas 能用的顏色；換外觀時重新拿 */
export function readColors<K extends string>(vars: Record<K, string>): Record<K, string> {
  const probe = document.createElement('span');
  document.body.append(probe);
  const out = {} as Record<K, string>;
  for (const key of Object.keys(vars) as K[]) {
    probe.style.color = `var(${vars[key]})`;
    out[key] = getComputedStyle(probe).color;
  }
  probe.remove();
  return out;
}

/** 依元素大小與像素比設定 canvas，回傳以 CSS 像素為單位的畫筆 */
function prepare(canvas: HTMLCanvasElement) {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const dpr = devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const c = canvas.getContext('2d')!;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  return { c, w, h };
}

/** 圖上最多幾幀（新的在右邊） */
export const WINDOW = 300;
export const PLOT_LEFT = 40;

/** 滑鼠的位置是第幾幀（frames 的索引）；沒有時 -1 */
export function frameAt(x: number, width: number, count: number, left = 0): number {
  const step = (width - left) / WINDOW;
  const i = Math.floor((x - left) / step) - (WINDOW - count);
  return x >= left && i >= 0 && i < count ? i : -1;
}

export interface FrameChartColors {
  phases: string[];
  text: string;
  muted: string;
  grid: string;
  bad: string;
  surface: string;
}

/** 每幀 CPU 時間（各階段疊起來）、GPU 時間（線）、預算（虛線）、掉幀的標記 */
export function drawFrames(
  canvas: HTMLCanvasElement,
  frames: ProfileFrame[],
  phases: (f: ProfileFrame) => number[],
  gpu: ReadonlyMap<number, number>,
  budget: number,
  marks: { hover: number; selected: number },
  colors: FrameChartColors,
): void {
  const { c, w, h } = prepare(canvas);
  const top = 14;
  const bottom = h - 4;
  const step = (w - PLOT_LEFT) / WINDOW;
  const x0 = PLOT_LEFT + (WINDOW - frames.length) * step;
  const highest = percentile(
    frames.flatMap((f) => [f.cpu, gpu.get(f.n) ?? 0]),
    0.99,
  );
  const max = Math.max(budget * 1.25, highest * 1.15);
  const y = (ms: number) => bottom - (Math.min(ms, max) / max) * (bottom - top);
  c.font = '10.5px ui-monospace, Menlo, monospace';
  c.textBaseline = 'middle';

  const unit = [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500].find((u) => max / u <= 5) ?? 1000;
  for (let ms = 0; ms <= max; ms += unit) {
    c.fillStyle = colors.grid;
    c.fillRect(PLOT_LEFT, Math.round(y(ms)), w - PLOT_LEFT, 1);
    c.fillStyle = colors.muted;
    c.textAlign = 'right';
    c.fillText(String(ms), PLOT_LEFT - 6, y(ms));
  }

  for (const [i, color] of [
    [marks.selected, colors.text],
    [marks.hover, colors.muted],
  ] as const) {
    if (i < 0) continue;
    c.globalAlpha = 0.18;
    c.fillStyle = color;
    c.fillRect(x0 + i * step - 1, top, step + 2, bottom - top);
    c.globalAlpha = 1;
  }

  frames.forEach((f, i) => {
    const x = x0 + i * step;
    let sum = 0;
    phases(f).forEach((ms, p) => {
      if (ms <= 0) return;
      const from = y(sum);
      sum += ms;
      c.fillStyle = colors.phases[p];
      c.fillRect(x, y(sum), step + 0.3, from - y(sum));
    });
    if (isDropped(f.interval, budget)) {
      c.fillStyle = colors.bad;
      c.beginPath();
      c.moveTo(x + step / 2 - 4, 1);
      c.lineTo(x + step / 2 + 4, 1);
      c.lineTo(x + step / 2, 9);
      c.fill();
    }
  });

  // 預算
  c.strokeStyle = colors.muted;
  c.lineWidth = 1.5;
  c.setLineDash([6, 4]);
  c.beginPath();
  c.moveTo(PLOT_LEFT, y(budget));
  c.lineTo(w, y(budget));
  c.stroke();
  c.setLineDash([]);

  // GPU
  c.strokeStyle = colors.text;
  c.lineWidth = 2;
  c.lineJoin = c.lineCap = 'round';
  c.beginPath();
  let pen = false;
  frames.forEach((f, i) => {
    const ms = gpu.get(f.n);
    if (ms === undefined) return; // 有些幀量不到：直接連到下一個
    const px = x0 + (i + 0.5) * step;
    if (pen) c.lineTo(px, y(ms));
    else c.moveTo(px, y(ms));
    pen = true;
  });
  c.stroke();

  // 預算的說明：墊底色，才不會和線疊在一起看不清楚
  const label = `${Math.round(1000 / budget)} FPS（${budget.toFixed(1)} ms）`;
  c.fillStyle = colors.surface;
  c.globalAlpha = 0.85;
  c.fillRect(PLOT_LEFT + 3, y(budget) - 16, c.measureText(label).width + 6, 14);
  c.globalAlpha = 1;
  c.fillStyle = colors.text;
  c.textAlign = 'left';
  c.fillText(label, PLOT_LEFT + 6, y(budget) - 8);
}

/** 小折線圖（一種資料）：從 0 開始 */
export function drawLine(
  canvas: HTMLCanvasElement,
  values: (number | null)[],
  mark: number,
  colors: { line: string; grid: string; surface: string },
): void {
  const { c, w, h } = prepare(canvas);
  const known = values.filter((v): v is number => v !== null);
  const max = Math.max(...known, 1) * 1.15;
  const step = w / WINDOW;
  const x = (i: number) => (WINDOW - values.length + i + 0.5) * step;
  const y = (v: number) => h - 2 - (v / max) * (h - 8);
  c.fillStyle = colors.grid;
  c.fillRect(0, h - 1, w, 1);
  if (!known.length) return;
  c.beginPath();
  let first = -1;
  let last = -1;
  values.forEach((v, i) => {
    if (v === null) return;
    if (first < 0) c.moveTo(x(i), y(v));
    else c.lineTo(x(i), y(v));
    if (first < 0) first = i;
    last = i;
  });
  c.strokeStyle = colors.line;
  c.lineWidth = 2;
  c.lineJoin = 'round';
  c.stroke();
  c.lineTo(x(last), h - 1);
  c.lineTo(x(first), h - 1);
  c.globalAlpha = 0.1;
  c.fillStyle = colors.line;
  c.fill();
  c.globalAlpha = 1;
  const at = values[mark];
  if (at === null || at === undefined) return;
  c.beginPath();
  c.arc(x(mark), y(at), 4, 0, Math.PI * 2);
  c.fillStyle = colors.line;
  c.fill();
  c.strokeStyle = colors.surface;
  c.stroke();
}
