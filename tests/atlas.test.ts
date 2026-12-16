/**
 * 圖集：PNG 讀寫、排列、設定檔、動畫、打包、圖片用在哪裡、執行時的對照表
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { AtlasData } from '../src/core/atlas';
import {
  atlasAnimation,
  atlasAnimationFrame,
  atlasKey,
  atlasRegion,
  atlasSheet,
  atlasSprite,
  onAtlasChange,
  registerAtlases,
} from '../src/core/atlas';
import {
  atlasAnimationFrameAt,
  atlasImages,
  checkAtlasFile,
  globToRegExp,
  parseAtlasFile,
  parseFrameRef,
  resolveAtlasAnimation,
  sheetFrameRects,
  stringifyAtlasFile,
} from '../src/core/atlasFile';
import { blitExtruded, packAtlasRects, scaleRgba, trimBounds } from '../src/core/atlasPack';

// 打包工具（tools/）與 node 的模組：動態載入（專案的型別檢查沒有 node 的型別）
interface PngImage {
  width: number;
  height: number;
  data: Uint8Array;
}
interface PngApi {
  decodePng(bytes: Uint8Array): PngImage;
  encodePng(img: PngImage, options?: { palette?: boolean }): Uint8Array;
  imageSize(bytes: Uint8Array): { width: number; height: number } | null;
}
interface AtlasReport {
  name: string;
  images: number;
  skipped: { path: string; reason: string }[];
  error?: string;
}
interface BuildApi {
  buildAtlases(
    publicDir: string,
    options?: { cacheDir?: string },
  ): Promise<{
    data: AtlasData;
    pages: { fileName: string; png: Uint8Array }[];
    reports: AtlasReport[];
    packed: Map<string, string>;
  }>;
  readAtlasEntries(publicDir: string): Promise<unknown[]>;
  atlasSettingsData(entries: unknown[], available: string[]): AtlasData;
  formatAtlasReport(r: AtlasReport): string[];
}
interface UsageScan {
  usage: Map<string, { file: string; kind: string }[]>;
  dynamicPrefixes: string[];
}
interface UsageApi {
  scanImageUsage(projectDir: string, publicDir: string, images: string[]): Promise<UsageScan>;
  canRemoveOriginal(image: string, scan: UsageScan, animationFrame?: boolean): boolean;
  dynamicImagePrefixes(code: string): string[];
}
interface FsApi {
  mkdtemp(prefix: string): Promise<string>;
  mkdir(dir: string, o: { recursive: true }): Promise<unknown>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  rm(path: string, o: { recursive: true; force: true }): Promise<void>;
}
const load = <T>(id: string) => import(/* @vite-ignore */ id) as Promise<T>;
let png: PngApi;
let build: BuildApi;
let usage: UsageApi;
let fs: FsApi;
let deflateSync: (b: Uint8Array) => Uint8Array;
let tmp = '';
beforeAll(async () => {
  png = await load<PngApi>('../tools/png');
  build = await load<BuildApi>('../tools/atlas-build');
  usage = await load<UsageApi>('../tools/atlas-usage');
  fs = (await load<{ promises: FsApi }>('node:fs')).promises;
  ({ deflateSync } = await load<{ deflateSync: typeof deflateSync }>('node:zlib'));
  tmp = (await load<{ tmpdir(): string }>('node:os')).tmpdir();
});
const join = (...p: string[]) => p.join('/');
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

/** 測試用的圖：w×h，顏色由座標決定，alpha 可以指定 */
function makeImage(w: number, h: number, pixel: (x: number, y: number) => [number, number, number, number]): PngImage {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(pixel(x, y), (y * w + x) * 4);
  return { width: w, height: h, data };
}

describe('PNG 讀寫', () => {
  test('RGBA、RGB（不透明）、調色盤（少於 256 色）：編碼後再解碼一樣', () => {
    const rgba = makeImage(37, 23, (x, y) => [x * 7, y * 11, (x * y) & 255, (x + y) * 5]);
    const opaque = makeImage(40, 9, (x, y) => [x * 6, y * 20, 128, 255]);
    const few = makeImage(33, 17, (x, y) =>
      (x + y) % 3 === 0 ? [255, 0, 0, 255] : (x + y) % 3 === 1 ? [0, 0, 0, 0] : [10, 200, 30, 128],
    );
    const two = makeImage(19, 5, (x) => (x % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    for (const img of [rgba, opaque, few, two]) {
      const bytes = png.encodePng(img);
      const back = png.decodePng(bytes);
      expect(back.width).toBe(img.width);
      expect(back.height).toBe(img.height);
      expect(same(back.data, img.data)).toBe(true);
      expect(png.imageSize(bytes)).toEqual({ width: img.width, height: img.height });
    }
    // 顏色少的大圖：調色盤比 RGBA 小；小圖取比較小的那一種
    const big = makeImage(200, 120, (x, y) => (((x >> 3) + (y >> 3)) % 2 ? [255, 0, 0, 255] : [0, 0, 255, 128]));
    expect(png.encodePng(big).length).toBeLessThan(png.encodePng(big, { palette: false }).length);
    expect(png.encodePng(few).length).toBeLessThanOrEqual(png.encodePng(few, { palette: false }).length);
  });

  /** 手寫一個 PNG（指定色彩類型、位元深度、交錯），用來測各種格式的解碼 */
  function rawPng(
    w: number,
    h: number,
    colorType: number,
    depth: number,
    rows: number[][],
    extra: [string, number[]][] = [],
    interlace = 0,
  ): Uint8Array {
    const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    const chunk = (type: string, body: Uint8Array) =>
      concat([
        Uint8Array.from([...u32(body.length), ...[...type].map((c) => c.charCodeAt(0))]),
        body,
        new Uint8Array(4),
      ]); // 解碼不檢查 CRC
    const ihdr = Uint8Array.from([...u32(w), ...u32(h), depth, colorType, 0, 0, interlace]);
    const raw = concat(rows.map((r) => Uint8Array.from([0, ...r])));
    return concat([
      Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      ...extra.map(([t, b]) => chunk(t, Uint8Array.from(b))),
      chunk('IDAT', deflateSync(raw)),
      chunk('IEND', new Uint8Array(0)),
    ]);
  }

  test('灰階 2 位元、16 位元 RGB、調色盤＋tRNS、灰階＋透明', () => {
    // 灰階 2 位元：4 個像素一個位元組：0,1,2,3 → 0,85,170,255
    let img = png.decodePng(rawPng(4, 1, 0, 2, [[0b00011011]]));
    expect([...img.data].filter((_, i) => i % 4 === 0)).toEqual([0, 85, 170, 255]);
    // 16 位元 RGB：取高位元組
    img = png.decodePng(rawPng(1, 1, 2, 16, [[0x12, 0x34, 0xab, 0xcd, 0xff, 0x00]]));
    expect([...img.data]).toEqual([0x12, 0xab, 0xff, 255]);
    // 調色盤 4 位元＋tRNS
    img = png.decodePng(
      rawPng(
        2,
        1,
        3,
        4,
        [[0x01]],
        [
          ['PLTE', [255, 0, 0, 0, 255, 0]],
          ['tRNS', [0]],
        ],
      ),
    );
    expect([...img.data]).toEqual([255, 0, 0, 0, 0, 255, 0, 255]);
    // 灰階＋透明 8 位元
    img = png.decodePng(rawPng(1, 1, 4, 8, [[200, 100]]));
    expect([...img.data]).toEqual([200, 200, 200, 100]);
  });

  test('Adam7 交錯', () => {
    // 3×3 灰階 8 位元：每個階段的像素依序（第 1 階段 (0,0)、第 4 階段 (2,0)、第 5 階段 (0,2)(2,2)、第 6 階段 (1,0)(1,2)、第 7 階段 (0,1)(1,1)(2,1)）
    const value = (x: number, y: number) => y * 3 + x;
    const rows: number[][] = [
      [value(0, 0)],
      [value(2, 0)],
      [value(0, 2), value(2, 2)],
      [value(1, 0)],
      [value(1, 2)],
      [value(0, 1), value(1, 1), value(2, 1)],
    ];
    const img = png.decodePng(rawPng(3, 3, 0, 8, rows, [], 1));
    expect([...img.data].filter((_, i) => i % 4 === 0)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe('排列', () => {
  const items = Array.from({ length: 60 }, (_, i) => ({
    id: `img${i}`,
    w: 8 + ((i * 37) % 90),
    h: 6 + ((i * 53) % 70),
  }));
  const opts = { maxSize: 512, padding: 2, extrude: 1, powerOfTwo: false };

  test('沒有重疊、不超過頁面、間距與 extrude 都留著', () => {
    const r = packAtlasRects(items, opts);
    expect(r.skipped).toEqual([]);
    expect(r.pages.flatMap((p) => p.rects).length).toBe(items.length);
    for (const page of r.pages) {
      expect(page.width).toBeLessThanOrEqual(512);
      expect(page.height).toBeLessThanOrEqual(512);
      for (const a of page.rects) {
        expect(a.x).toBeGreaterThanOrEqual(1);
        expect(a.y).toBeGreaterThanOrEqual(1);
        expect(a.x + a.w + 1).toBeLessThanOrEqual(page.width);
        expect(a.y + a.h + 1).toBeLessThanOrEqual(page.height);
        for (const b of page.rects) {
          if (a === b) continue;
          // 兩塊（含 extrude）之間至少隔 padding
          const gap = 2 + 1 * 2;
          const apart =
            a.x + a.w + gap <= b.x || b.x + b.w + gap <= a.x || a.y + a.h + gap <= b.y || b.y + b.h + gap <= a.y;
          expect(apart).toBe(true);
        }
      }
    }
  });

  test('結果固定：打亂輸入順序也一樣', () => {
    const a = packAtlasRects(items, opts);
    const b = packAtlasRects([...items].reverse(), opts);
    expect(b).toEqual(a);
  });

  test('放不下就開新的一頁；比一頁還大的略過', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `big${i}`, w: 120, h: 120 }));
    const r = packAtlasRects([...many, { id: 'huge', w: 600, h: 10 }], { ...opts, maxSize: 256 });
    expect(r.skipped).toEqual(['huge']);
    expect(r.pages.length).toBeGreaterThan(1);
    expect(r.pages.flatMap((p) => p.rects).length).toBe(20);
  });

  test('頁面盡量小；powerOfTwo', () => {
    const r = packAtlasRects([{ id: 'a', w: 30, h: 20 }], opts);
    expect(r.pages[0]).toMatchObject({ width: 32, height: 24 });
    const p = packAtlasRects([{ id: 'a', w: 30, h: 20 }], { ...opts, powerOfTwo: true });
    expect(p.pages[0]).toMatchObject({ width: 32, height: 32 });
  });

  test('去掉透明邊、縮小、貼上時邊緣往外複製', () => {
    const img = makeImage(10, 8, (x, y) => (x >= 3 && x < 7 && y >= 2 && y < 5 ? [255, 0, 0, 255] : [0, 0, 0, 0]));
    expect(trimBounds(img)).toEqual({ x: 3, y: 2, w: 4, h: 3 });
    expect(trimBounds(makeImage(3, 3, () => [0, 0, 0, 0]))).toEqual({ x: 0, y: 0, w: 1, h: 1 });
    const half = scaleRgba(
      makeImage(4, 4, () => [100, 50, 25, 255]),
      0.5,
    );
    expect(half.width).toBe(2);
    expect([...half.data.slice(0, 4)]).toEqual([100, 50, 25, 255]);
    const page = { width: 6, height: 6, data: new Uint8Array(6 * 6 * 4) };
    blitExtruded(
      page,
      makeImage(2, 2, () => [9, 9, 9, 255]),
      2,
      2,
      1,
    );
    // (1,1) 是往外複製的角落，(0,0) 不受影響
    expect(page.data[(1 * 6 + 1) * 4]).toBe(9);
    expect(page.data[0]).toBe(0);
  });
});

describe('圖集設定檔', () => {
  test('檢查：欄位錯誤會說是哪一個', () => {
    expect(checkAtlasFile({ format: 'hero-atlas', version: 1, images: ['ui/*.png'] })).toEqual([]);
    const issues = checkAtlasFile({
      format: 'hero-atlas',
      images: ['/abs.png', '../up.png'],
      pack: { maxSize: 10, extra: 1 },
      sprites: { 'a.png': { slice: 'x' } },
      sheets: { 'b.png': { cols: 0, rows: 2 } },
      animations: { 'bad name': { frames: [] }, ok: { frames: ['a.png'], fps: -1, mode: 'sideways' } },
    }).map((i) => i.path);
    expect(issues).toEqual(
      expect.arrayContaining([
        'images.0',
        'images.1',
        'pack.maxSize',
        'pack.extra',
        'sprites.a.png.slice',
        'sheets.b.png.cols',
        'animations.bad name',
        'animations.bad name.frames',
        'animations.ok.fps',
        'animations.ok.mode',
      ]),
    );
    expect(() => parseAtlasFile('{"format":"x"}')).toThrow(/format/);
  });

  test('存檔：和預設值一樣的打包選項、空的欄位省略', () => {
    const text = stringifyAtlasFile({
      format: 'hero-atlas',
      version: 1,
      images: ['ui/*.png'],
      pack: { maxSize: 2048, padding: 4 },
      sprites: { 'ui/b.png': {}, 'ui/a.png': { slice: '8' } },
    });
    expect(JSON.parse(text)).toEqual({
      format: 'hero-atlas',
      version: 1,
      images: ['ui/*.png'],
      pack: { padding: 4 },
      sprites: { 'ui/a.png': { slice: '8' } },
    });
  });

  test('萬用字元、自然排序、exclude', () => {
    expect(globToRegExp('ui/**/*.png').test('ui/a.png')).toBe(true);
    expect(globToRegExp('ui/**/*.png').test('ui/x/y/a.png')).toBe(true);
    expect(globToRegExp('ui/*.png').test('ui/x/a.png')).toBe(false);
    const files = ['ui/coin10.png', 'ui/coin2.png', 'ui/coin1.png', 'ui/bg.jpg', 'ui/skip.png', 'tex/a.png'];
    expect(atlasImages({ images: ['ui/*'], exclude: ['ui/skip.png'] }, files)).toEqual([
      'ui/bg.jpg',
      'ui/coin1.png',
      'ui/coin2.png',
      'ui/coin10.png',
    ]);
  });

  test('格子圖切法、影格名稱', () => {
    expect(
      sheetFrameRects({ cols: 3, rows: 2, count: 5, margin: 1, spacing: 2 }, 3 * 10 + 2 * 2 + 2, 2 * 8 + 2 + 2),
    ).toEqual([
      { x: 1, y: 1, w: 10, h: 8 },
      { x: 13, y: 1, w: 10, h: 8 },
      { x: 25, y: 1, w: 10, h: 8 },
      { x: 1, y: 11, w: 10, h: 8 },
      { x: 13, y: 11, w: 10, h: 8 },
    ]);
    expect(parseFrameRef('fx/boom.png#12')).toEqual({ image: 'fx/boom.png', index: 12 });
    expect(parseFrameRef('fx/boom.png')).toEqual({ image: 'fx/boom.png', index: null });
  });

  test('動畫：萬用字元（依數字）、#範圍、整張格子圖、每格的秒數', () => {
    const files = ['c/coin10.png', 'c/coin2.png', 'c/coin1.png'];
    const a = resolveAtlasAnimation(
      { frames: ['c/coin*.png', 'fx/boom.png#2-0', { image: 'eye.png', duration: 0.5 }, 'sheet.png'], fps: 10 },
      files,
      { 'sheet.png': { cols: 2, rows: 1 } },
    );
    expect(a.frames).toEqual([
      'c/coin1.png',
      'c/coin2.png',
      'c/coin10.png',
      'fx/boom.png#2',
      'fx/boom.png#1',
      'fx/boom.png#0',
      'eye.png',
      'sheet.png#0',
      'sheet.png#1',
    ]);
    expect(a.durations[6]).toBe(0.5);
    expect(a.durations[0]).toBeCloseTo(0.1);
    expect(a.loop).toBe(true);
  });

  test('動畫的時間 → 影格：loop、不重複、pingpong、reverse', () => {
    const d = [0.1, 0.1, 0.1, 0.1];
    expect(atlasAnimationFrameAt({ durations: d, loop: true, mode: 'forward' }, 0.25).index).toBe(2);
    expect(atlasAnimationFrameAt({ durations: d, loop: true, mode: 'forward' }, 0.45).index).toBe(0);
    expect(atlasAnimationFrameAt({ durations: d, loop: false, mode: 'forward' }, 9)).toEqual({ index: 3, done: true });
    // pingpong：0 1 2 3 2 1 0 1…
    const pp = [0.05, 0.15, 0.25, 0.35, 0.45, 0.55, 0.65].map(
      (t) => atlasAnimationFrameAt({ durations: d, loop: true, mode: 'pingpong' }, t).index,
    );
    expect(pp).toEqual([0, 1, 2, 3, 2, 1, 0]);
    expect(atlasAnimationFrameAt({ durations: d, loop: true, mode: 'reverse' }, 0.05).index).toBe(3);
  });
});

describe('打包（tools/atlas-build.ts）', () => {
  let dir = '';
  const pub = () => join(dir, 'public');
  const write = async (path: string, data: string | Uint8Array) => {
    await fs.mkdir(join(dir, path).replace(/\/[^/]*$/, ''), { recursive: true });
    await fs.writeFile(join(dir, path), data);
  };
  beforeAll(async () => {
    dir = await fs.mkdtemp(join(tmp, 'hero-atlas-'));
    // 兩張按鈕圖（一張四周透明）、一張格子圖 2×2、一張 JPG、一張被程式用到的圖
    await write('public/ui/skin/button.png', png.encodePng(makeImage(40, 20, () => [0, 120, 255, 255])));
    await write(
      'public/ui/skin/frame.png',
      png.encodePng(
        makeImage(32, 32, (x, y) => (x >= 4 && x < 28 && y >= 6 && y < 26 ? [255, 200, 0, 255] : [0, 0, 0, 0])),
      ),
    );
    await write('public/ui/skin/photo.jpg', Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]));
    await write('public/textures/coin.png', png.encodePng(makeImage(16, 16, () => [255, 220, 0, 255])));
    await write(
      'public/fx/boom.png',
      png.encodePng(makeImage(32, 32, (x, y) => [x < 16 ? 255 : 0, y < 16 ? 255 : 0, 0, 255])),
    );
    await write(
      'public/atlases/ui.atlas.json',
      stringifyAtlasFile({
        format: 'hero-atlas',
        version: 1,
        images: ['ui/skin/*', 'textures/coin.png'],
        pack: { maxSize: 256 },
        sprites: { 'ui/skin/frame.png': { slice: '6' } },
        sheets: { 'fx/boom.png': { cols: 2, rows: 2 } },
        animations: { boom: { frames: ['fx/boom.png'], fps: 20, loop: false } },
      }),
    );
    await write('public/atlases/broken.atlas.json', '{"format":"hero-atlas","images":"nope"}');
    await write(
      'public/ui/hud.xml',
      '<UI><UILayout bgImage="skin/frame.png"/><UIButton bgImage="skin/button.png"/></UI>',
    );
    await write('public/particles/spark.particle.json', '{"emitters":[{"texture":"textures/coin.png"}]}');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 測試掃描程式碼文字裡的樣板字串
    await write('src/main.ts', "assets.load('textures/coin.png'); const icon = `icons/${name}.png`;");
  });
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('頁面、對照表、報告', async () => {
    const cacheDir = join(dir, 'cache');
    const r = await build.buildAtlases(pub(), { cacheDir });
    expect(r.pages.length).toBe(1);
    const page = png.decodePng(r.pages[0].png);
    expect(r.data.pages![0].url).toBe(`assets/${r.pages[0].fileName}`);
    expect(r.pages[0].fileName).toMatch(/^atlas-ui-0-[0-9a-f]{8}\.png$/);
    const frame = r.data.images!['ui/skin/frame.png'];
    // 去掉透明邊：24×20 的那一塊，原圖 32×32，左上 (4, 6)
    expect(frame.slice(3)).toEqual([24, 20, 32, 32, 4, 6, 1]);
    // 頁面上那一塊的顏色是原圖的
    const [, x, y] = frame;
    expect([...page.data.slice((y * page.width + x) * 4, (y * page.width + x) * 4 + 4)]).toEqual([255, 200, 0, 255]);
    // 格子圖：每一格各一塊（16×16）
    for (let i = 0; i < 4; i++) expect(r.data.images![`fx/boom.png#${i}`].slice(5, 7)).toEqual([16, 16]);
    expect(r.data.animations!.boom.frames).toEqual([
      'fx/boom.png#0',
      'fx/boom.png#1',
      'fx/boom.png#2',
      'fx/boom.png#3',
    ]);
    expect(r.data.sprites!['ui/skin/frame.png']).toEqual({ slice: '6' });
    // 格子圖不算「打包進去的原圖」（原圖可能整張用到）
    expect([...r.packed.keys()].sort()).toEqual(['textures/coin.png', 'ui/skin/button.png', 'ui/skin/frame.png']);
    const ui = r.reports.find((x) => x.name === 'ui')!;
    expect(ui.skipped).toEqual([{ path: 'ui/skin/photo.jpg', reason: '只打包 PNG' }]);
    expect(ui.images).toBe(7);
    expect(r.reports.find((x) => x.name === 'broken')!.error).toMatch(/images/);
    expect(build.formatAtlasReport(ui)[0]).toMatch(/^圖集 ui：7 張 → 1 頁/);
    // 第二次用快取，結果一樣
    const again = await build.buildAtlases(pub(), { cacheDir });
    expect(again.data).toEqual(r.data);
    expect(same(again.pages[0].png, r.pages[0].png)).toBe(true);
  });

  test('開發時的設定：動畫、九宮格（沒有頁面）', async () => {
    const entries = await build.readAtlasEntries(pub());
    const s = build.atlasSettingsData(entries, ['fx/boom.png']);
    expect(s.animations!.boom.frames.length).toBe(4);
    expect(s.sprites!['ui/skin/frame.png'].slice).toBe('6');
    expect(s.pages).toBeUndefined();
  });

  test('原圖要不要刪：只被介面檔、特效檔用到的才刪', async () => {
    const scan = await usage.scanImageUsage(dir, pub(), [
      'ui/skin/frame.png',
      'ui/skin/button.png',
      'textures/coin.png',
      'icons/sword.png',
      'ui/skin/photo.jpg',
    ]);
    expect(scan.usage.get('ui/skin/frame.png')!.map((u) => [u.file, u.kind])).toEqual([['public/ui/hud.xml', 'ui']]);
    expect(
      scan.usage
        .get('textures/coin.png')!
        .map((u) => u.kind)
        .sort(),
    ).toEqual(['code', 'particles']);
    expect(usage.canRemoveOriginal('ui/skin/frame.png', scan)).toBe(true);
    expect(usage.canRemoveOriginal('ui/skin/button.png', scan)).toBe(true);
    // 程式也用到（可能交給 3D 貼圖的載入器）
    expect(usage.canRemoveOriginal('textures/coin.png', scan)).toBe(false);
    // 沒人用到（可能是動態組出來的）：留著
    expect(usage.canRemoveOriginal('ui/skin/photo.jpg', scan)).toBe(false);
    // 圖集動畫的影格：播動畫一定查圖集，沒有別的地方用到也可以刪；程式也用到或可能動態組出來時留著
    expect(usage.canRemoveOriginal('ui/skin/photo.jpg', scan, true)).toBe(true);
    expect(usage.canRemoveOriginal('textures/coin.png', scan, true)).toBe(false);
    expect(usage.canRemoveOriginal('icons/sword.png', scan, true)).toBe(false);
    expect(scan.dynamicPrefixes).toEqual(['icons/']);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 測試掃描程式碼文字裡的樣板字串
    expect(usage.dynamicImagePrefixes("const a = 'ui/' + name + '.png'; const b = `${x}.webp`;").sort()).toEqual([
      '',
      'ui/',
    ]);
  });
});

describe('執行時的對照表（src/core/atlas.ts）', () => {
  test('網址 → 鍵（相對網站根目錄，保留格子圖的 #索引）', () => {
    expect(atlasKey('ui/a.png')).toBe('ui/a.png');
    expect(atlasKey('./ui/a.png?v=2')).toBe('ui/a.png');
    expect(atlasKey('/ui/b%20c.png')).toBe('ui/b c.png');
    expect(atlasKey('http://localhost/fx/boom.png#3')).toBe('fx/boom.png#3');
  });

  test('登記後查得到位置、九宮格、格子圖、動畫；改了會通知', () => {
    let changes = 0;
    const off = onAtlasChange(() => changes++);
    registerAtlases({
      pages: [{ url: 'assets/atlas-ui-0-x.png', width: 64, height: 32 }],
      images: { 'ui/a.png': [0, 1, 2, 10, 12, 16, 16, 3, 2, 1] },
      sprites: { 'ui/a.png': { slice: '4' } },
      sheets: { 'fx/boom.png': { cols: 2, rows: 2 } },
      animations: {
        spin: { frames: ['ui/a.png', 'ui/b.png'], durations: [0.1, 0.2], loop: true, mode: 'forward', fps: 10 },
      },
    });
    expect(changes).toBe(1);
    expect(atlasRegion('./ui/a.png')).toMatchObject({
      page: 'assets/atlas-ui-0-x.png',
      x: 1,
      y: 2,
      w: 10,
      h: 12,
      width: 16,
      trimX: 3,
      pageWidth: 64,
    });
    expect(atlasRegion('ui/zzz.png')).toBeNull();
    expect(atlasSprite('/ui/a.png')).toEqual({ slice: '4' });
    expect(atlasSheet('fx/boom.png#2')).toEqual({ cols: 2, rows: 2 });
    expect(atlasAnimation('spin')!.frames.length).toBe(2);
    expect(atlasAnimationFrame('spin', 0.15)).toEqual({ image: 'ui/b.png', index: 1, done: false });
    expect(atlasAnimationFrame('nope', 0)).toBeNull();
    registerAtlases({});
    expect(atlasRegion('ui/a.png')).toBeNull();
    off();
  });
});
