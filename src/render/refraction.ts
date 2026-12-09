/**
 * Liquid Glass 的折射（純計算，不用 three.js）：繪製外掛的著色器（RenderPlugin 的 refractedUV）
 * 與 2D 介面的獨立畫布顯示層（UIPainter 的 paintBackdrop）用同一套數字，兩邊看起來一樣。
 */

/**
 * Liquid Glass 的折射帶寬度與算法線用的圓角（純計算，方便測試）：
 * 折射帶是邊緣往內 refraction 的 2.5 倍（不超過半寬、半高）；法線用「圓角至少和折射帶一樣大」的圓角矩形算，
 * 折射帶裡每個地方的法線都是連續的（直角的角落不會在對角線上出現一條接縫）
 * @param refraction 邊緣的偏移（CSS 像素）
 * @param halfW 半寬
 * @param halfH 半高
 * @param radius 圓角
 */
export function refractionBand(
  refraction: number,
  halfW: number,
  halfH: number,
  radius: number,
): { band: number; normalRadius: number } {
  const limit = Math.max(0, Math.min(halfW, halfH));
  const band = Math.min(Math.max(0, refraction) * 2.5, limit);
  return { band, normalRadius: Math.min(Math.max(radius, band), limit) };
}

/**
 * Liquid Glass 的偏移量（純計算，和著色器的算法一樣，方便測試）：
 * 從折射帶的內緣（0）到邊緣（1）沿著圓形的剖面變大：1 - √(1 - t²)，越靠近邊緣彎得越厲害，邊緣是 refraction
 * @param inside 離邊緣多遠（往內為正，CSS 像素）
 * @param refraction 邊緣的偏移
 * @param band 折射帶的寬度
 */
export function refractionOffset(inside: number, refraction: number, band: number): number {
  if (band <= 0 || refraction <= 0) return 0;
  const t = Math.min(1, Math.max(0, 1 - inside / band));
  return refraction * (1 - Math.sqrt(1 - t * t));
}
