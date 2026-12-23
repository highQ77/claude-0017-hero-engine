/** 壓縮（在 Worker 裡做，頁面不會卡）：圖片 → WebP／KTX2，模型 → meshopt＋貼圖換格式 */
import { encodeToKTX2 } from 'ktx2-encoder';
import { MeshoptEncoder } from 'meshoptimizer';
import wasmUrl from '../../../node_modules/ktx2-encoder/dist/basis/basis_encoder.wasm?url';
import {
  type CompressJob,
  type CompressReply,
  type CompressSettings,
  type CompressStats,
  guessRole,
  isKtx2Format,
  targetSize,
  textureMemory,
} from './compressSettings';
import { type ImageRole, compressGlb } from './glb';

const MAX_PIXELS = 12 * 1024 * 1024;
let gl: WebGL2RenderingContext | null = null;

/** 圖片的像素（RGBA，不預乘透明度：2D canvas 會把透明處的顏色弄掉） */
function pixelsOf(bitmap: ImageBitmap): Uint8Array {
  gl ??= new OffscreenCanvas(1, 1).getContext('webgl2');
  if (!gl) throw new Error('這個瀏覽器沒有 WebGL 2，不能讀圖片的像素');
  const { width, height } = bitmap;
  if (Math.max(width, height) > (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number)) throw new Error('圖片太大，請先縮小');
  const texture = gl.createTexture();
  const frame = gl.createFramebuffer();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
  gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  const data = new Uint8Array(width * height * 4);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data);
  gl.deleteFramebuffer(frame);
  gl.deleteTexture(texture);
  return data;
}

interface Result {
  bytes: Uint8Array;
  mime: string;
}

/**
 * 換一張圖片的格式
 * @param flip 上下翻轉：單張的 KTX2 要翻（引擎載入一般圖片時會翻，壓縮過的不能在載入時翻）；模型裡的不用
 */
async function convertImage(
  bytes: Uint8Array,
  mime: string,
  role: ImageRole,
  s: CompressSettings,
  flip: boolean,
  stats: CompressStats,
): Promise<Result> {
  const options: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
  const blob = new Blob([bytes as BlobPart], { type: mime });
  let bitmap = await createImageBitmap(blob, options);
  const { width, height } = bitmap;
  const [w, hh] = targetSize(width, height, s);
  stats.gpuBefore += textureMemory(width, height, false);
  stats.gpuAfter += textureMemory(w, hh, isKtx2Format(s.format));
  if (w !== width || hh !== height) {
    bitmap.close();
    bitmap = await createImageBitmap(blob, { ...options, resizeWidth: w, resizeHeight: hh, resizeQuality: 'high' });
  } else if (s.format === 'keep') {
    bitmap.close();
    return { bytes, mime };
  }
  try {
    if (isKtx2Format(s.format)) {
      if (w * hh > MAX_PIXELS) throw new Error(`${w}×${hh} 太大，KTX2 最多約 4096×3072，請設定最大邊長`);
      const data = pixelsOf(bitmap);
      // 法線用小檔案的格式會有明顯的色塊：一律用高品質的
      const uastc = s.format === 'uastc' || role === 'normal';
      const color = role === 'color';
      const out = await encodeToKTX2(new Uint8Array(0), {
        wasmUrl,
        imageDecoder: async () => ({ width: w, height: hh, data }),
        isUASTC: uastc,
        isKTX2File: true,
        generateMipmap: true,
        isYFlip: flip,
        isPerceptual: color,
        isSetKTX2SRGBTransferFunc: color,
        isNormalMap: role === 'normal',
        ...(uastc
          ? { needSupercompression: true, enableRDO: true, rdoQualityLevel: 1, uastcLDRQualityLevel: 2 }
          : { qualityLevel: Math.max(1, Math.round(s.quality * 2.55)), compressionLevel: 2 }),
      });
      return { bytes: out, mime: 'image/ktx2' };
    }
    const type = s.format === 'webp' ? 'image/webp' : mime;
    const canvas = new OffscreenCanvas(w, hh);
    canvas.getContext('2d', { colorSpace: 'srgb' })!.drawImage(bitmap, 0, 0);
    const out = await canvas.convertToBlob({ type, quality: s.quality / 100 });
    if (out.type !== type) throw new Error('這個瀏覽器不能產生 WebP，請用 Chrome 或 Edge');
    return { bytes: new Uint8Array(await out.arrayBuffer()), mime: type };
  } finally {
    bitmap.close();
  }
}

const mimeOf = (name: string) =>
  /\.png$/i.test(name) ? 'image/png' : /\.webp$/i.test(name) ? 'image/webp' : 'image/jpeg';

async function run({ name, bytes, settings }: CompressJob): Promise<{ bytes: Uint8Array; stats: CompressStats }> {
  const stats: CompressStats = { gpuBefore: 0, gpuAfter: 0 };
  if (!/\.glb$/i.test(name)) {
    const role = settings.role === 'auto' ? guessRole(name) : settings.role;
    return { bytes: (await convertImage(bytes, mimeOf(name), role, settings, true, stats)).bytes, stats };
  }
  const out = await compressGlb(bytes, MeshoptEncoder, async (image) => {
    // 有透明的 WebP 會弄掉透明處的顏色，邊緣出現黑邊：維持原樣
    const s =
      image.alpha && settings.format === 'webp' ? { ...settings, format: 'keep' as const, maxSize: 0 } : settings;
    const next = await convertImage(image.bytes, image.mime, image.role, s, false, stats);
    // 沒有比較小，也沒有省到顯示記憶體：用原本的
    return next.bytes.length >= image.bytes.length && s.format === 'webp' && !s.maxSize ? null : next;
  });
  return { bytes: out, stats };
}

const scope = self as unknown as {
  onmessage: (e: MessageEvent<CompressJob>) => void;
  postMessage(m: CompressReply, transfer?: Transferable[]): void;
};
scope.onmessage = async ({ data }) => {
  try {
    const { bytes, stats } = await run(data);
    scope.postMessage({ id: data.id, bytes, stats });
  } catch (error) {
    scope.postMessage({ id: data.id, error: (error as Error).message || '壓縮失敗' });
  }
};
