/** LUT 在 CPU 上取樣（烘焙調色、測試用）；和 lut.ts 分開，見 lutTexture.ts 的說明 */
import type { LutData } from './lut';

/**
 * 在 CPU 上取樣（三線性內插，和 GPU 一樣）
 * @param lut LUT
 * @param r 紅 0~1
 * @param g 綠 0~1
 * @param b 藍 0~1
 * @param out 結果放這裡
 */
export function sampleLut(lut: LutData, r: number, g: number, b: number, out: number[] = [0, 0, 0]): number[] {
  const n = lut.size;
  const d = lut.data;
  const f = (v: number) => Math.min(n - 1, Math.max(0, v * (n - 1)));
  const x = f(r);
  const y = f(g);
  const z = f(b);
  const x0 = Math.min(n - 2, Math.floor(x));
  const y0 = Math.min(n - 2, Math.floor(y));
  const z0 = Math.min(n - 2, Math.floor(z));
  const tx = x - x0;
  const ty = y - y0;
  const tz = z - z0;
  for (let c = 0; c < 3; c++) {
    const at = (xi: number, yi: number, zi: number) => d[((zi * n + yi) * n + xi) * 3 + c];
    const c00 = at(x0, y0, z0) * (1 - tx) + at(x0 + 1, y0, z0) * tx;
    const c10 = at(x0, y0 + 1, z0) * (1 - tx) + at(x0 + 1, y0 + 1, z0) * tx;
    const c01 = at(x0, y0, z0 + 1) * (1 - tx) + at(x0 + 1, y0, z0 + 1) * tx;
    const c11 = at(x0, y0 + 1, z0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1, z0 + 1) * tx;
    out[c] = (c00 * (1 - ty) + c10 * ty) * (1 - tz) + (c01 * (1 - ty) + c11 * ty) * tz;
  }
  return out;
}
