/**
 * 載入後的地形：檔案（設定）＋高度圖＋貼圖混合＋植被密度。
 * 遊戲用 Terrain 元件的 src 自動載入；編輯器用同樣的函式讀寫。
 */
import { ChannelMap, writeWeights } from './brushes';
import { Heightmap } from './heightmap';
import { setPrebuiltMesh } from './meshArrays';
import { decodeTerrainInWorker, terrainWorkerAvailable } from './terrainWorker';
import { decodePng, encodePng, type PngImage } from './png';
import {
  normalizeTerrainUrl,
  parseTerrainFile,
  type TerrainAutoPaintRule,
  type TerrainFile,
  terrainImageUrl,
} from './terrainFile';

/** 載入後的地形資料 */
export interface TerrainData {
  /** 設定（地形檔案的內容） */
  file: TerrainFile;
  /** 高度（公尺） */
  heights: Heightmap;
  /** 貼圖混合（每個通道一層的權重；第 0～3 層） */
  splat: ChannelMap;
  /** 第 4～7 層的貼圖混合（超過 4 層時；大小和 splat 一樣） */
  splat2?: ChannelMap | null;
  /** 植被密度（沒有植被時 null；第 1～4 種） */
  foliage: ChannelMap | null;
  /** 第 5～8 種植被的密度（超過 4 種時） */
  foliage2?: ChannelMap | null;
  /** 洞（第一個通道 255 是洞；沒有洞時 null） */
  holes?: ChannelMap | null;
}

/**
 * (x, z) 是不是在洞裡（地形座標）
 * @param holes 洞的通道圖
 * @param x 地形座標的 x
 * @param z 地形座標的 z
 */
export function isHole(holes: ChannelMap | null | undefined, x: number, z: number): boolean {
  return !!holes && holes.sample(x, z, 0) >= 0.5;
}

/**
 * 每個三角形是不是洞（給物理）：每一格兩個三角形（第 row 列第 col 格的是 [2 × (row × (cols − 1) + col)] 與下一個），
 * 第一個是 (c, r)、(c, r+1)、(c+1, r+1)，第二個是 (c, r)、(c+1, r+1)、(c+1, r)。用三角形的中心判斷，洞的邊緣是斜的，不是一格一格的鋸齒。
 * 沒有洞時 null
 * @param holes 洞的通道圖
 * @param hm 高度圖
 */
export function holeCells(holes: ChannelMap | null | undefined, hm: Heightmap): Uint8Array | null {
  if (!holes) return null;
  const out = new Uint8Array((hm.cols - 1) * (hm.rows - 1) * 2);
  let any = false;
  for (let r = 0; r < hm.rows - 1; r++)
    for (let c = 0; c < hm.cols - 1; c++) {
      const i = (r * (hm.cols - 1) + c) * 2;
      // 兩個三角形的中心（格點座標）
      if (isHole(holes, hm.xOf(c + 1 / 3), hm.zOf(r + 2 / 3))) {
        out[i] = 1;
        any = true;
      }
      if (isHole(holes, hm.xOf(c + 2 / 3), hm.zOf(r + 1 / 3))) {
        out[i + 1] = 1;
        any = true;
      }
    }
  return any ? out : null;
}

/**
 * PNG 換成高度圖：0～最大值對應 file.height 的最低到最高
 * @param img 解碼後的 PNG（灰階；彩色時用第一個通道）
 * @param file 地形設定（大小、高度範圍）
 */
export function heightmapFromPng(img: PngImage, file: TerrainFile): Heightmap {
  const [lo, hi] = file.height;
  const max = img.depth === 16 ? 65535 : 255;
  const hm = new Heightmap(img.width, img.height, file.size[0], file.size[1]);
  for (let i = 0; i < img.width * img.height; i++) hm.data[i] = lo + (img.data[i * img.channels] / max) * (hi - lo);
  return hm;
}

/**
 * 讀 r16（.r16、.raw）高度圖：沒有檔頭的 16 位元灰階、little-endian（World Machine、Gaea、Unity 匯出的格式）。
 * 回傳和 decodePng 一樣的影像，可以直接給 heightmapFromPng。沒有寬高資訊，所以只支援正方形
 * @param bytes 檔案內容
 * @param width 寬（像素）；不給時當成正方形，從檔案大小算
 */
export function decodeR16(bytes: Uint8Array, width?: number): PngImage {
  const count = Math.floor(bytes.length / 2);
  const w = width ?? Math.round(Math.sqrt(count));
  const h = w > 0 ? Math.floor(count / w) : 0;
  if (bytes.length % 2 !== 0 || w < 2 || w * h !== count)
    throw new Error(
      width === undefined
        ? `r16 檔案的大小（${bytes.length} 位元組）不是正方形的 16 位元高度圖`
        : `r16 檔案的大小（${bytes.length} 位元組）和寬 ${width} 對不上`,
    );
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
  const data = new Uint16Array(count);
  for (let i = 0; i < count; i++) data[i] = view.getUint16(i * 2, true);
  return { width: w, height: h, channels: 1, depth: 16, data };
}

/**
 * 高度圖換成 16 位元灰階 PNG 的內容（超出 file.height 的高度會被切掉：存檔前請先把範圍調大，見 fitHeightRange）
 * @param hm 高度圖
 * @param range 高度範圍 [最低, 最高]
 */
export function heightmapToPng(hm: Heightmap, range: [number, number]): Promise<Uint8Array> {
  const [lo, hi] = range;
  const data = new Uint16Array(hm.cols * hm.rows);
  for (let i = 0; i < data.length; i++)
    data[i] = Math.round(Math.max(0, Math.min(1, (hm.data[i] - lo) / (hi - lo))) * 65535);
  return encodePng({ width: hm.cols, height: hm.rows, channels: 1, depth: 16, data });
}

/**
 * 存檔前的高度範圍：包含所有高度（上下各留一點），而且不小於原本的範圍
 * @param hm 高度圖
 * @param range 原本的範圍
 */
export function fitHeightRange(hm: Heightmap, range: [number, number]): [number, number] {
  const [lo, hi] = hm.range();
  const nlo = Math.min(range[0], Math.floor(lo - 1));
  const nhi = Math.max(range[1], Math.ceil(hi + 1));
  return [nlo, nhi > nlo ? nhi : nlo + 1];
}

/**
 * PNG 換成通道圖（RGB 的 PNG 第四個通道當 0；灰階的 PNG 當第一個通道）
 * @param img 解碼後的 PNG（8 位元；16 位元時取高位元組）
 * @param file 地形設定（大小）
 */
export function channelMapFromPng(img: PngImage, file: TerrainFile): ChannelMap {
  const map = new ChannelMap(img.width, img.height, file.size[0], file.size[1]);
  const shift = img.depth === 16 ? 8 : 0;
  for (let i = 0; i < img.width * img.height; i++)
    for (let k = 0; k < Math.min(4, img.channels); k++) map.data[i * 4 + k] = img.data[i * img.channels + k] >> shift;
  return map;
}

/**
 * 通道圖換成 RGBA PNG 的內容
 * @param map 通道圖
 */
export function channelMapToPng(map: ChannelMap): Promise<Uint8Array> {
  return encodePng({ width: map.width, height: map.height, channels: 4, depth: 8, data: map.data });
}

/**
 * 依自動上色的規則重新畫整張貼圖混合（地形編輯器的「自動上色」）。
 * 從第一層開始，每條規則依高度、坡度的符合程度把那一層蓋上去，後面的規則蓋過前面的。
 * @param heights 高度圖
 * @param splat 貼圖混合（直接改）
 * @param rules 規則
 * @param splat2 第 4～7 層的貼圖混合（超過 4 層時）
 * @example
 * autoPaint(data.heights, data.splat, [{ layer: 1, slope: [30, 90], blend: 8 }, { layer: 2, height: [25, 100] }]);
 */
export function autoPaint(
  heights: Heightmap,
  splat: ChannelMap,
  rules: readonly TerrainAutoPaintRule[],
  splat2: ChannelMap | null = null,
): void {
  const w = [0, 0, 0, 0, 0, 0, 0, 0];
  for (let y = 0; y < splat.height; y++) {
    const z = splat.zOf(y);
    for (let x = 0; x < splat.width; x++) {
      const px = splat.xOf(x);
      w.fill(0);
      w[0] = 1;
      let slope = -1;
      const h = heights.sample(px, z);
      for (const rule of rules) {
        const blend = rule.blend ?? 2;
        let k = rule.amount ?? 1;
        if (rule.height) k *= rangeWeight(h, rule.height, blend);
        if (rule.slope && k > 0) {
          if (slope < 0) slope = heights.slope(px, z);
          k *= rangeWeight(slope, rule.slope, blend);
        }
        if (k <= 0) continue;
        for (let i = 0; i < 8; i++) w[i] *= 1 - k;
        w[rule.layer] += k;
      }
      const o = (y * splat.width + x) * 4;
      // 四捨五入的誤差補到最大的那一層
      let m = 0;
      for (let i = 1; i < 8; i++) if (w[i] > w[m]) m = i;
      if (splat2)
        writeWeights(
          splat.data,
          splat2.data,
          o,
          w.map((v) => v * 255),
          m,
        );
      else {
        let sum = 0;
        for (let i = 0; i < 4; i++) {
          splat.data[o + i] = Math.round(w[i] * 255);
          sum += splat.data[o + i];
        }
        if (sum !== 255) splat.data[o + Math.min(m, 3)] += 255 - sum;
      }
    }
  }
}

/** v 在 [lo, hi] 裡是 1，兩邊 blend 的寬度內平滑地降到 0 */
function rangeWeight(v: number, [lo, hi]: [number, number], blend: number): number {
  const b = Math.max(1e-6, blend);
  const t = Math.min((v - lo) / b + 0.5, (hi - v) / b + 0.5);
  if (t >= 1) return 1;
  if (t <= 0) return 0;
  return t * t * (3 - 2 * t);
}

/**
 * 建立新的地形資料（地形編輯器的「新增」）：平地，貼圖全部是第一層
 * @param file 設定
 * @param resolution 高度圖每邊的格點數（例如 129、257、513）
 */
export function createTerrainData(file: TerrainFile, resolution: number): TerrainData {
  const heights = new Heightmap(resolution, resolution, file.size[0], file.size[1]);
  heights.data.fill(Math.max(file.height[0], Math.min(file.height[1], 0)));
  const splat = new ChannelMap(resolution, resolution, file.size[0], file.size[1]);
  splat.fill(255, 0, 0, 0);
  return { file, heights, splat, foliage: null };
}

/** 抓檔案的函式（測試可以換掉；預設用 fetch） */
export type TerrainFetch = (url: string) => Promise<Response>;

/** loadTerrain 的設定 */
export interface LoadTerrainOptions {
  /**
   * 解碼圖片、換成高度圖、算網格頂點放在 Web Worker 裡做，預設 true（大地形載入時畫面不會卡）。
   * 瀏覽器不支援、Worker 出錯時自動在主執行緒上做
   */
  worker?: boolean;
}

/**
 * 載入地形檔案與旁邊的圖：高度圖一定要有；貼圖超過一層時要有貼圖混合，有植被種類時要有植被密度
 * @param url 地形檔案的網址（例如 'terrain/island.terrain.json'）
 * @param fetchFn 抓檔案的函式（預設 fetch）
 * @param options 要不要在 Worker 裡解碼
 * @example
 * const data = await loadTerrain('terrain/island.terrain.json');
 */
export async function loadTerrain(
  url: string,
  fetchFn: TerrainFetch = (u) => fetch(u, { cache: 'no-store' }),
  options: LoadTerrainOptions = {},
): Promise<TerrainData> {
  const key = normalizeTerrainUrl(url);
  // 相對網址：發佈到網站的任何路徑都找得到
  const get = async (u: string): Promise<Response> => {
    const res = await fetchFn(u);
    if (res.ok) return res;
    throw new Error(`載入 ${u} 失敗（${res.status}）`);
  };
  const text = await (await get(key)).text();
  // 開發伺服器找不到檔案時回傳網站的首頁（200）
  if (/^\s*</.test(text)) throw new Error(`找不到地形檔案 ${key}`);
  let file: TerrainFile;
  try {
    file = parseTerrainFile(text);
  } catch (e) {
    throw new Error(`${key}：${(e as Error).message}`);
  }
  const bytesOf = async (kind: 'height' | 'splat' | 'splat2' | 'foliage' | 'foliage2' | 'holes', needed: boolean) => {
    if (!needed) return null;
    const u = terrainImageUrl(key, kind);
    const bytes = new Uint8Array(await (await get(u)).arrayBuffer());
    if (bytes[0] !== 137) throw new Error(`找不到 ${u}`);
    return { u, bytes };
  };
  // 只有一層貼圖時不需要貼圖混合；沒有植被種類時不需要植被密度
  const [hb, sb, fb, s2b, f2b, holeBytes] = await Promise.all([
    bytesOf('height', true),
    bytesOf('splat', file.layers.length > 1),
    bytesOf('foliage', file.foliage.length > 0),
    bytesOf('splat2', file.layers.length > 4),
    bytesOf('foliage2', file.foliage.length > 4),
    bytesOf('holes', !!file.holes),
  ]);
  // 洞的圖很小（而且很少用）：在主執行緒上解碼
  const holesOf = async () => (holeBytes ? channelMapFromPng(await decodePng(holeBytes.bytes), file) : null);
  // Worker：解碼、換算、算網格頂點都在那裡做（送複本過去，出錯時這裡還能自己做）
  if (options.worker !== false) {
    if (terrainWorkerAvailable()) {
      try {
        const copy = (b: { bytes: Uint8Array } | null) => (b ? (b.bytes.slice().buffer as ArrayBuffer) : undefined);
        const r = await decodeTerrainInWorker(file, {
          height: copy(hb)!,
          splat: copy(sb),
          foliage: copy(fb),
          splat2: copy(s2b),
          foliage2: copy(f2b),
        });
        setPrebuiltMesh(r.heights, r.mesh);
        let splat = r.splat;
        if (!splat) {
          splat = new ChannelMap(r.heights.cols, r.heights.rows, file.size[0], file.size[1]);
          splat.fill(255, 0, 0, 0);
        }
        return {
          file,
          heights: r.heights,
          splat,
          foliage: r.foliage,
          splat2: r.splat2,
          foliage2: r.foliage2,
          holes: await holesOf(),
        };
      } catch (e) {
        console.warn(`[terrain] ${key} 在 Worker 裡解碼失敗，改在主執行緒上：${(e as Error).message}`);
      }
    }
  }
  const png = async (b: { u: string; bytes: Uint8Array } | null) => {
    if (!b) return null;
    try {
      return await decodePng(b.bytes);
    } catch (e) {
      throw new Error(`${b.u}：${(e as Error).message}`);
    }
  };
  const [h, s, f, s2, f2] = await Promise.all([png(hb), png(sb), png(fb), png(s2b), png(f2b)]);
  const heights = heightmapFromPng(h!, file);
  let splat: ChannelMap;
  if (s) splat = channelMapFromPng(s, file);
  else {
    splat = new ChannelMap(heights.cols, heights.rows, file.size[0], file.size[1]);
    splat.fill(255, 0, 0, 0);
  }
  return {
    file,
    heights,
    splat,
    foliage: f ? channelMapFromPng(f, file) : null,
    splat2: s2 ? channelMapFromPng(s2, file) : null,
    foliage2: f2 ? channelMapFromPng(f2, file) : null,
    holes: await holesOf(),
  };
}
