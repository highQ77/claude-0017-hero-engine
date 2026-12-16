/**
 * 示波器（後製編輯器預覽下方）：用縮小的畫面算
 * - 直方圖：紅綠藍各自的亮度分布（左邊暗、右邊亮），標出過曝（= 255）與死黑（= 0）的比例
 * - 波形：橫軸是畫面的左到右，縱軸是亮度（看畫面哪裡太亮、太暗）
 */

export type ScopeKind = 'histogram' | 'waveform';

/** 統計：過曝、死黑的像素比例 */
export interface ScopeStats {
  clipHigh: number;
  clipLow: number;
}

/**
 * 畫示波器
 * @param target 畫在這張畫布上（大小照它的 width、height）
 * @param image 縮小的畫面
 * @param kind 直方圖或波形
 * @param colors 背景、格線的顏色
 */
export function drawScope(
  target: HTMLCanvasElement,
  image: ImageData,
  kind: ScopeKind,
  colors: { bg: string; grid: string },
): ScopeStats {
  const ctx = target.getContext('2d')!;
  const W = target.width;
  const H = target.height;
  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = colors.grid;
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    const p = Math.round((i / 4) * (kind === 'histogram' ? W : H)) + 0.5;
    ctx.beginPath();
    if (kind === 'histogram') {
      ctx.moveTo(p, 0);
      ctx.lineTo(p, H);
    } else {
      ctx.moveTo(0, p);
      ctx.lineTo(W, p);
    }
    ctx.stroke();
  }
  const d = image.data;
  const n = image.width * image.height;
  let high = 0;
  let low = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i] >= 254 && d[i + 1] >= 254 && d[i + 2] >= 254) high++;
    if (d[i] <= 1 && d[i + 1] <= 1 && d[i + 2] <= 1) low++;
  }
  ctx.globalCompositeOperation = 'lighter';
  if (kind === 'histogram') {
    const bins = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
    for (let i = 0; i < d.length; i += 4) {
      bins[0][d[i]]++;
      bins[1][d[i + 1]]++;
      bins[2][d[i + 2]]++;
    }
    // 兩端（0、255）通常很高，壓平時不算它們
    let max = 1;
    for (const b of bins) for (let v = 1; v < 255; v++) max = Math.max(max, b[v]);
    const fills = ['rgba(255,70,70,0.55)', 'rgba(70,230,90,0.55)', 'rgba(80,120,255,0.6)'];
    bins.forEach((b, c) => {
      ctx.fillStyle = fills[c];
      ctx.beginPath();
      ctx.moveTo(0, H);
      for (let v = 0; v < 256; v++) ctx.lineTo((v / 255) * W, H - Math.min(1, b[v] / max) * (H - 2));
      ctx.lineTo(W, H);
      ctx.closePath();
      ctx.fill();
    });
  } else {
    // 波形：每一欄的像素依亮度點在那一欄
    const out = ctx.getImageData(0, 0, W, H);
    const o = out.data;
    const add = (x: number, y: number, r: number, g: number, b: number) => {
      const p = (y * W + x) * 4;
      o[p] = Math.min(255, o[p] + r);
      o[p + 1] = Math.min(255, o[p + 1] + g);
      o[p + 2] = Math.min(255, o[p + 2] + b);
    };
    const gain = Math.max(8, Math.round((40 * W * H) / n));
    for (let y = 0; y < image.height; y++)
      for (let x = 0; x < image.width; x++) {
        const p = (y * image.width + x) * 4;
        const sx = Math.min(W - 1, Math.floor((x / image.width) * W));
        const l = 0.2126 * d[p] + 0.7152 * d[p + 1] + 0.0722 * d[p + 2];
        add(sx, Math.round((1 - l / 255) * (H - 1)), gain * 0.6, gain, gain * 0.7);
      }
    ctx.globalCompositeOperation = 'source-over';
    ctx.putImageData(out, 0, 0);
  }
  ctx.globalCompositeOperation = 'source-over';
  return { clipHigh: high / n, clipLow: low / n };
}
