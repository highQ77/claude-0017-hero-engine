/**
 * LUT 的匯入、匯出（後製編輯器）：
 * - 匯入：.cube，或 PNG／JPG 條（1024×32、256×16、直排也可以）；存成 public/postfx/luts/<名稱>.lut.png
 *   （PNG 條比 .cube 文字小很多；8 位元，和 GPU 上用的一樣）
 * - 匯出：.cube（給 Photoshop、DaVinci Resolve）或 PNG 條
 */
import { type LutData, lutFromStrip, lutToStrip, parseCube } from '../../postfx/lut';
import { encodePng } from '../../terrain/png';

/**
 * 讀取使用者選的 LUT 檔
 * @param file 檔案
 * @param flipY 圖片的綠色往上增加（有些 Unity 的 LUT）
 */
export async function readLutFile(file: File, flipY = false): Promise<LutData> {
  if (/\.cube$/i.test(file.name)) return parseCube(await file.text());
  const bitmap = await createImageBitmap(file, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bitmap, 0, 0);
  const pixels = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
  try {
    return lutFromStrip(pixels, bitmap.width, bitmap.height, { flipY });
  } finally {
    bitmap.close();
  }
}

/** LUT → PNG 條的檔案內容 */
export async function lutToPng(lut: LutData): Promise<Uint8Array> {
  const strip = lutToStrip(lut);
  return encodePng({ width: strip.width, height: strip.height, channels: 4, depth: 8, data: strip.data });
}

/** 使用者輸入的名稱 → LUT 檔名（moon → moon.lut.png）；不合法時回傳 null */
export function lutFileNameOf(input: string): string | null {
  const base = input
    .trim()
    .replace(/\.(lut\.png|png|jpe?g|webp|cube)$/i, '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base ? `${base}.lut.png` : null;
}
