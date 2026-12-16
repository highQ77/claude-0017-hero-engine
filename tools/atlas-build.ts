/**
 * 打包圖集：讀 public/atlases/*.atlas.json，把列出的 PNG 排成圖集的頁面。
 * node hero build（atlas-build-plugin.ts）、開發伺服器的「試打包」與 ?atlas=1 模擬（atlas-files-plugin.ts）、測試共用。
 *
 * 步驟：展開圖片（萬用字元、格子圖切成影格）→ 解碼（png.ts）→ 縮放、去掉透明邊 → 排列（src/core/atlasPack.ts）
 *      → 合成頁面（邊緣往外複製）→ 編碼成 PNG → 對照表（src/core/atlas.ts 的 AtlasData）＋報告。
 * 只打包 PNG；JPG、WebP、SVG、GIF 照原檔（報告列出原因）。
 * 同樣的圖、同樣的設定，結果每次一樣（檔名的 hash 也一樣，使用者不用重新下載）。
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { AtlasData } from '../src/core/atlas';
import {
  type AtlasFile,
  atlasImages,
  atlasPackOptions,
  parseAtlasFile,
  parseFrameRef,
  resolveAtlasAnimation,
  sheetFrameRects,
} from '../src/core/atlasFile';
import { atlasPageUsage, blitExtruded, cropRgba, packAtlasRects, scaleRgba, trimBounds } from '../src/core/atlasPack';
import { decodePng, encodePng, type PngImage } from './png';

/** 圖片的副檔名（列出圖片、萬用字元展開用） */
export const IMAGE_FILE = /\.(png|jpe?g|webp|gif|svg)$/i;
/** 圖集設定檔的檔名 */
export const ATLAS_FILE = /^[A-Za-z0-9_-]+\.atlas\.json$/;

/** 一份圖集設定檔 */
export interface AtlasEntry {
  /** 檔名去掉 .atlas.json（例如 'ui'） */
  name: string;
  file: AtlasFile | null;
  /** 讀不到、格式錯誤時的訊息 */
  error?: string;
}

/** 打包好的一頁 */
export interface BuiltAtlasPage {
  /** 檔名（例如 'atlas-ui-0-1a2b3c4d.png'） */
  fileName: string;
  width: number;
  height: number;
  png: Buffer;
}

/** 一份圖集的報告 */
export interface AtlasReport {
  name: string;
  title: string;
  /** 打包進去的圖片（格子圖的每一格各算一張） */
  images: number;
  pages: { fileName: string; width: number; height: number; usage: number; bytes: number }[];
  /** 打包進去的原圖：幾個檔案、多大 */
  originalFiles: number;
  originalBytes: number;
  /** 沒打包的圖與原因 */
  skipped: { path: string; reason: string }[];
  /** 設定檔的錯誤（整份沒打包） */
  error?: string;
}

/** 打包的結果 */
export interface AtlasBuildResult {
  /** 給執行時的對照表（頁面網址是 pagePrefix + 檔名） */
  data: AtlasData;
  pages: BuiltAtlasPage[];
  reports: AtlasReport[];
  /** 打包進圖集的原圖（相對 public）→ 圖集名稱；格子圖不在這裡（原圖可能整張用到） */
  packed: Map<string, string>;
  /** 設定了 keepOriginals 的圖集 */
  keepOriginals: Set<string>;
}

/** buildAtlases 的選項 */
export interface AtlasBuildOptions {
  /** 頁面網址的開頭（打包時 'assets/'；開發伺服器 '__atlas/pages/'） */
  pagePrefix?: string;
  /** 快取資料夾（圖與設定沒改時直接用上次的結果）；省略時不快取 */
  cacheDir?: string;
  /** 只打包這幾份（圖集名稱）；省略時全部 */
  only?: string[];
}

/**
 * public 裡所有的圖片（相對 public，/ 分隔，略過 . 開頭的檔案與 atlases/）
 * @param publicDir public 資料夾
 */
export async function listPublicImages(publicDir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string) => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && IMAGE_FILE.test(e.name)) out.push(relative(publicDir, p).split(sep).join('/'));
    }
  };
  await walk(publicDir);
  return out.sort();
}

/**
 * 讀所有圖集設定檔（public/atlases/*.atlas.json，依檔名排序）
 * @param publicDir public 資料夾
 */
export async function readAtlasEntries(publicDir: string): Promise<AtlasEntry[]> {
  const dir = join(publicDir, 'atlases');
  let names: string[];
  try {
    names = (await fs.readdir(dir)).filter((n) => ATLAS_FILE.test(n)).sort();
  } catch {
    return [];
  }
  const out: AtlasEntry[] = [];
  for (const n of names) {
    const name = n.replace(/\.atlas\.json$/, '');
    try {
      out.push({ name, file: parseAtlasFile(await fs.readFile(join(dir, n), 'utf8')) });
    } catch (error) {
      out.push({ name, file: null, error: (error as Error).message });
    }
  }
  return out;
}

/**
 * 只有設定（動畫、九宮格、中心點、格子圖），沒有頁面：開發時給引擎用
 * @param entries 圖集設定檔
 * @param available 所有圖片路徑
 */
export function atlasSettingsData(entries: readonly AtlasEntry[], available: readonly string[]): AtlasData {
  const data: Required<Pick<AtlasData, 'sprites' | 'sheets' | 'animations'>> = {
    sprites: {},
    sheets: {},
    animations: {},
  };
  for (const { file } of entries) {
    if (!file) continue;
    Object.assign(data.sprites, file.sprites ?? {});
    Object.assign(data.sheets, file.sheets ?? {});
  }
  for (const { file } of entries) {
    if (!file) continue;
    for (const [name, def] of Object.entries(file.animations ?? {}))
      data.animations[name] = resolveAtlasAnimation(def, available, data.sheets);
  }
  return data;
}

const sha = (...parts: (string | Uint8Array)[]) => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest('hex');
};

/** 一份圖集的打包結果（快取的單位） */
interface PackedAtlas {
  pages: { fileName: string; width: number; height: number; png: Buffer }[];
  /** 圖片 → [頁（這份圖集裡的第幾頁）, x, y, w, h, 原寬, 原高, trimX, trimY, 縮放] */
  images: Record<string, number[]>;
  report: AtlasReport;
  packed: string[];
}

/**
 * 打包所有（或指定的）圖集
 * @param publicDir public 資料夾
 * @param options 選項
 */
export async function buildAtlases(publicDir: string, options: AtlasBuildOptions = {}): Promise<AtlasBuildResult> {
  const prefix = options.pagePrefix ?? 'assets/';
  const available = await listPublicImages(publicDir);
  const entries = await readAtlasEntries(publicDir);
  const settings = atlasSettingsData(entries, available);
  const result: AtlasBuildResult = {
    data: { pages: [], images: {}, ...settings },
    pages: [],
    reports: [],
    packed: new Map(),
    keepOriginals: new Set(),
  };
  /** 已經在別的圖集裡的圖 */
  const owner = new Map<string, string>();
  for (const entry of entries) {
    if (options.only && !options.only.includes(entry.name)) continue;
    if (!entry.file) {
      result.reports.push({
        name: entry.name,
        title: entry.name,
        images: 0,
        pages: [],
        originalFiles: 0,
        originalBytes: 0,
        skipped: [],
        error: entry.error,
      });
      continue;
    }
    if (entry.file.keepOriginals) result.keepOriginals.add(entry.name);
    const packed = await packOne(publicDir, entry.name, entry.file, available, owner, options.cacheDir);
    const base = result.pages.length;
    for (const p of packed.pages) {
      result.pages.push(p);
      result.data.pages!.push({ url: prefix + p.fileName, width: p.width, height: p.height });
    }
    for (const [k, v] of Object.entries(packed.images)) result.data.images![k] = [base + v[0], ...v.slice(1)];
    for (const p of packed.packed) result.packed.set(p, entry.name);
    result.reports.push(packed.report);
  }
  return result;
}

async function packOne(
  publicDir: string,
  name: string,
  file: AtlasFile,
  available: readonly string[],
  owner: Map<string, string>,
  cacheDir: string | undefined,
): Promise<PackedAtlas> {
  const opts = atlasPackOptions(file);
  const skipped: AtlasReport['skipped'] = [];
  const sheets = file.sheets ?? {};
  // 圖集的圖：images 展開＋格子圖（格子圖不在 images 裡也打包它的影格）
  const listed = atlasImages(file, available);
  for (const s of Object.keys(sheets)) if (available.includes(s) && !listed.includes(s)) listed.push(s);
  const images: string[] = [];
  for (const p of listed) {
    if (!/\.png$/i.test(p)) {
      skipped.push({ path: p, reason: /\.svg$/i.test(p) ? 'SVG 是向量圖，不打包' : '只打包 PNG' });
      continue;
    }
    const other = owner.get(p);
    if (other) {
      skipped.push({ path: p, reason: `已經在圖集 ${other} 裡` });
      continue;
    }
    owner.set(p, name);
    images.push(p);
  }
  const bytes = new Map<string, Buffer>();
  for (const p of images) bytes.set(p, await fs.readFile(join(publicDir, p)));
  // 快取鍵：設定（不含 editor）＋每張圖的路徑與內容
  const key = sha(
    'v2', // 打包或報告的內容改了就換（舊的快取作廢）
    JSON.stringify({ name, pack: opts, sheets }),
    ...images.flatMap((p) => [p, sha(bytes.get(p)!)]),
  ).slice(0, 32);
  const cacheFile = cacheDir ? join(cacheDir, `${key}.json`) : '';
  if (cacheFile) {
    try {
      const cached = JSON.parse(await fs.readFile(cacheFile, 'utf8')) as Omit<PackedAtlas, 'pages'> & {
        pages: { fileName: string; width: number; height: number }[];
      };
      const pages = await Promise.all(
        cached.pages.map(async (p) => ({ ...p, png: await fs.readFile(join(cacheDir!, p.fileName)) })),
      );
      return { ...cached, pages };
    } catch {
      // 沒有快取：打包
    }
  }

  // 每一塊：去掉透明邊後的像素與位置
  interface Item {
    id: string;
    img: PngImage;
    width: number;
    height: number;
    trimX: number;
    trimY: number;
  }
  const items: Item[] = [];
  let originalBytes = 0;
  let originalFiles = 0;
  const packedOriginals: string[] = [];
  for (const p of images) {
    let decoded: PngImage;
    try {
      decoded = decodePng(bytes.get(p)!);
    } catch (error) {
      skipped.push({ path: p, reason: `讀不了：${(error as Error).message}` });
      continue;
    }
    originalBytes += bytes.get(p)!.length;
    originalFiles++;
    const sheet = sheets[p];
    const parts: { id: string; img: PngImage }[] = sheet
      ? sheetFrameRects(sheet, decoded.width, decoded.height).map((r, i) => ({
          id: `${p}#${i}`,
          img: cropRgba(decoded, r),
        }))
      : [{ id: p, img: decoded }];
    if (!sheet) packedOriginals.push(p);
    for (const part of parts) {
      const scaled = scaleRgba(part.img, opts.scale);
      const t = opts.trim ? trimBounds(scaled) : { x: 0, y: 0, w: scaled.width, h: scaled.height };
      const img = t.w === scaled.width && t.h === scaled.height ? scaled : cropRgba(scaled, t);
      items.push({
        id: part.id,
        img: { width: img.width, height: img.height, data: img.data as Uint8Array },
        width: part.img.width,
        height: part.img.height,
        // 原圖的像素（縮放前）
        trimX: Math.round(t.x / opts.scale),
        trimY: Math.round(t.y / opts.scale),
      });
    }
  }
  const byId = new Map(items.map((it) => [it.id, it]));
  const packing = packAtlasRects(
    items.map((it) => ({ id: it.id, w: it.img.width, h: it.img.height })),
    opts,
  );
  for (const id of packing.skipped) {
    const it = byId.get(id)!;
    skipped.push({ path: id, reason: `${it.img.width}×${it.img.height} 超過一頁的最大邊長 ${opts.maxSize}` });
    const orig = parseFrameRef(id).image;
    const i = packedOriginals.indexOf(orig);
    if (i >= 0) packedOriginals.splice(i, 1);
  }
  const out: PackedAtlas = {
    pages: [],
    images: {},
    packed: packedOriginals,
    report: {
      name,
      title: file.name || name,
      images: items.length - packing.skipped.length,
      pages: [],
      originalFiles,
      originalBytes,
      skipped,
    },
  };
  packing.pages.forEach((page, pi) => {
    const data = new Uint8Array(page.width * page.height * 4);
    const canvas = { width: page.width, height: page.height, data };
    for (const r of page.rects) {
      const it = byId.get(r.id)!;
      blitExtruded(canvas, it.img, r.x, r.y, opts.extrude);
      out.images[r.id] = [pi, r.x, r.y, r.w, r.h, it.width, it.height, it.trimX, it.trimY, opts.scale];
    }
    const png = encodePng(canvas);
    const fileName = `atlas-${name}-${pi}-${sha(png).slice(0, 8)}.png`;
    out.pages.push({ fileName, width: page.width, height: page.height, png });
    out.report.pages.push({
      fileName,
      width: page.width,
      height: page.height,
      usage: Math.round(atlasPageUsage(page) * 100) / 100,
      bytes: png.length,
    });
  });
  if (cacheFile) {
    try {
      await fs.mkdir(cacheDir!, { recursive: true });
      for (const p of out.pages) await fs.writeFile(join(cacheDir!, p.fileName), p.png);
      const { pages, ...rest } = out;
      await fs.writeFile(cacheFile, JSON.stringify({ ...rest, pages: pages.map(({ png: _png, ...p }) => p) }), 'utf8');
    } catch {
      // 快取寫不進去沒關係
    }
  }
  return out;
}

/**
 * 報告的文字（node hero build 印出）
 * @param r 一份圖集的報告
 */
export function formatAtlasReport(r: AtlasReport): string[] {
  const kb = (n: number) => `${Math.round(n / 102.4) / 10} KB`;
  if (r.error) return [`圖集 ${r.name}：設定檔有錯誤，沒有打包（${r.error}）`];
  const lines: string[] = [];
  if (!r.pages.length) lines.push(`圖集 ${r.name}：沒有可以打包的 PNG`);
  else {
    const total = r.pages.reduce((s, p) => s + p.bytes, 0);
    const sizes = r.pages.map((p) => `${p.width}×${p.height}，使用率 ${Math.round(p.usage * 100)}%`).join('；');
    lines.push(
      `圖集 ${r.name}：${r.images} 張 → ${r.pages.length} 頁（${sizes}；${kb(total)}，原本 ${r.originalFiles} 個檔案 ${kb(r.originalBytes)}）`,
    );
  }
  if (r.skipped.length) lines.push(`  略過：${r.skipped.map((s) => `${s.path}（${s.reason}）`).join('、')}`);
  return lines;
}
