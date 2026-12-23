/** 資源瀏覽器：種類、篩選、資料夾、使用狀況的判斷、重複的檔案、刪除與復原 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  type AssetFile,
  type AssetUsage,
  type Filter,
  type TrashEntry,
  type UsageReport,
  editorUrl,
  filterFiles,
  foldersOf,
  formatSize,
  kindOf,
  sortFiles,
} from '../src/editors/asset-browser/model';

/** 掃描的來源（和 tools/asset-usage.ts 的 TextSource 一樣） */
interface TextSource {
  file: string;
  asset: string | null;
  text: string;
}
interface FsApi {
  existsSync(path: string): boolean;
  mkdirSync(path: string, options: { recursive: boolean }): void;
  mkdtempSync(prefix: string): string;
  readFileSync(path: string, encoding: string): string;
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  symlinkSync(target: string, path: string): void;
  writeFileSync(path: string, text: string): void;
}
/** Node 的模組與 tools/ 用變數載入：型別檢查不包含它們（專案沒有裝 Node 的型別） */
const load = async <T>(id: string): Promise<T> => (await import(/* @vite-ignore */ id)) as T;
const join = (...parts: string[]) => parts.join('/');
let existsSync: FsApi['existsSync'];
let mkdirSync: FsApi['mkdirSync'];
let mkdtempSync: FsApi['mkdtempSync'];
let readFileSync: FsApi['readFileSync'];
let rmSync: FsApi['rmSync'];
let symlinkSync: FsApi['symlinkSync'];
let writeFileSync: FsApi['writeFileSync'];
let tmp = '';
let listAssets: (dir: string) => Promise<AssetFile[]>;
let listTrash: (dir: string) => Promise<TrashEntry[]>;
let trashAssets: (dir: string, pub: string, paths: unknown) => Promise<TrashEntry>;
let restoreAssets: (dir: string, pub: string, id: unknown) => Promise<void>;
let purgeAssets: (dir: string, id: unknown) => Promise<void>;
let analyzeUsage: (paths: readonly string[], sources: readonly TextSource[]) => Record<string, AssetUsage>;
let dynamicPatterns: (code: string) => { re: RegExp }[];
let scanUsage: (dir: string, pub: string) => Promise<UsageReport>;

beforeAll(async () => {
  ({ existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } =
    await load<FsApi>('node:fs'));
  tmp = (await load<{ tmpdir(): string }>('node:os')).tmpdir();
  ({ listTrash, trashAssets, restoreAssets, purgeAssets } = await load<{
    listTrash: typeof listTrash;
    trashAssets: typeof trashAssets;
    restoreAssets: typeof restoreAssets;
    purgeAssets: typeof purgeAssets;
  }>('../tools/asset-trash'));
  ({ listAssets } = await load<{ listAssets: typeof listAssets }>('../tools/asset-files-plugin'));
  ({ analyzeUsage, dynamicPatterns, scanUsage } = await load<{
    analyzeUsage: typeof analyzeUsage;
    dynamicPatterns: typeof dynamicPatterns;
    scanUsage: typeof scanUsage;
  }>('../tools/asset-usage'));
});

describe('種類、篩選、資料夾', () => {
  test('依副檔名與資料夾', () => {
    const kinds = Object.fromEntries(
      [
        'models/a.glb',
        'sounds/a.wav',
        'sounds/a.sfx.json',
        'terrain/a.height.png',
        'textures/a.PNG',
        'scenes/main.xml',
        'prefabs/x/a.xml',
        'ui/hud.xml',
        'procgen/a/b.1234.mesh.bin',
        'data/x.json',
        'models/.DS_Store',
        'x.unknown',
      ].map((p) => [p, kindOf(p)]),
    );
    expect(Object.values(kinds)).toEqual([
      'model',
      'audio',
      'audio',
      'terrain',
      'texture',
      'scene',
      'prefab',
      'ui',
      'mesh',
      'data',
      'junk',
      'other',
    ]);
  });

  test('用哪個編輯器打開', () => {
    expect(editorUrl('ui/orbit/hud.xml')).toBe('/ui-editor.html?file=orbit%2Fhud.xml');
    expect(editorUrl('materials/metal/gold.material.json')).toBe('/material-editor.html?file=metal%2Fgold');
    expect(editorUrl('prefabs/coin.xml')).toBe('/s3d-editor.html?file=prefabs%2Fcoin.xml');
    expect(editorUrl('models/a.glb')).toBeNull();
  });

  const file = (path: string, size: number, mtime = 0): AssetFile => ({ path, kind: kindOf(path), size, mtime });
  const files = [file('ui/a10.png', 5, 3), file('ui/a2.png', 9, 1), file('ui/sub/b.png', 1, 2), file('m.glb', 7)];
  const all: Filter = { text: '', kind: null, folder: '', status: 'all' };

  test('篩選、排序', () => {
    expect(sortFiles(files, 'name').map((f) => f.path)).toEqual(['m.glb', 'ui/a2.png', 'ui/a10.png', 'ui/sub/b.png']);
    expect(sortFiles(files, 'size')[0].path).toBe('ui/a2.png');
    expect(sortFiles(files, 'date')[0].path).toBe('ui/a10.png');
    expect(filterFiles(files, { ...all, folder: 'ui/sub' }, null)).toHaveLength(1);
    expect(filterFiles(files, { ...all, text: 'UI b' }, null).map((f) => f.path)).toEqual(['ui/sub/b.png']);
    const report = {
      usage: { 'm.glb': { status: 'unused' as const, refs: [], note: '' } },
      duplicates: [['ui/a2.png', 'ui/a10.png']],
    };
    expect(filterFiles(files, { ...all, status: 'unused' }, report).map((f) => f.path)).toEqual(['m.glb']);
    expect(filterFiles(files, { ...all, status: 'duplicate' }, report)).toHaveLength(2);
  });

  test('資料夾的數量與大小含子資料夾', () => {
    expect(foldersOf(files)).toEqual([
      { path: 'ui', name: 'ui', depth: 0, count: 3, size: 15 },
      { path: 'ui/sub', name: 'sub', depth: 1, count: 1, size: 1 },
    ]);
    expect([formatSize(12), formatSize(2048), formatSize(3 * 1048576)]).toEqual(['12 B', '2.0 KB', '3.0 MB']);
  });
});

describe('被哪裡用到', () => {
  const code = (text: string): TextSource => ({ file: 'src/main.ts', asset: null, text });
  const asset = (path: string, text: string): TextSource => ({ file: `public/${path}`, asset: path, text });
  const status = (paths: string[], sources: TextSource[]) =>
    Object.fromEntries(Object.entries(analyzeUsage(paths, sources)).map(([p, u]) => [p, u.status]));

  test('寫了完整路徑；從檔案再找到檔案（相對路徑、上一層）', () => {
    const r = analyzeUsage(
      ['scenes/main.xml', 'textures/a.png', 'models/m.gltf', 'models/m.bin', 'textures/ba.png'],
      [
        code(`// 說明\nload('scenes/main.xml');`),
        asset('scenes/main.xml', '<Model url="models/m.gltf"/>'),
        asset('models/m.gltf', '{"uri":"m.bin","images":[{"uri":"../textures/a.png"}]}'),
      ],
    );
    expect(r['scenes/main.xml']).toMatchObject({ status: 'used', refs: [{ file: 'src/main.ts', line: 2 }] });
    expect(r['models/m.bin'].status).toBe('used');
    expect(r['textures/a.png'].status).toBe('used');
    // a.png 不是 ba.png
    expect(r['textures/ba.png'].status).toBe('unused');
  });

  test('只被沒用到的檔案用到：也是沒用到，並說明', () => {
    const r = analyzeUsage(
      ['ui/old.xml', 'ui/old.png'],
      [code('start()'), asset('ui/old.xml', '<Image src="old.png"/>')],
    );
    expect(r['ui/old.xml'].status).toBe('unused');
    expect(r['ui/old.png']).toMatchObject({ status: 'unused', note: '只有 public/ui/old.xml 用到，而它自己沒用到' });
  });

  test('動態路徑：名稱寫在程式裡就確定，不然是可能', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 測試掃描程式碼文字裡的樣板字串
    const src = code("const NAMES = ['jump', 'land'];\nplay(`sounds/${name}.wav`);\nload('icons/' + id + '.png');");
    expect(
      status(['sounds/jump.wav', 'sounds/old.wav', 'sounds/old.mp3', 'icons/x.png', 'textures/x.png'], [src]),
    ).toEqual({
      'sounds/jump.wav': 'used',
      'sounds/old.wav': 'maybe',
      'sounds/old.mp3': 'unused',
      'icons/x.png': 'maybe',
      'textures/x.png': 'unused',
    });
  });

  test('只出現檔名、名稱、資料夾：可能用到', () => {
    const src = code(`open('hud.xml'); scenes.load('forest'); const DIR = 'songs/one/'; const group = 'ui';`);
    expect(
      status(['ui/hud.xml', 'scenes/forest.xml', 'songs/one/a.wav', 'songs/two/a.wav', 'ui/x.xml'], [src]),
    ).toEqual({
      'ui/hud.xml': 'maybe',
      'scenes/forest.xml': 'maybe',
      'songs/one/a.wav': 'maybe',
      'songs/two/a.wav': 'unused',
      'ui/x.xml': 'unused',
    });
  });

  test('空白、中文、編碼過的檔名', () => {
    expect(
      status(
        ['a/My Song.mp3', 'a/音樂.mp3', 'a/b c.png'],
        [code(`'a/My Song.mp3'; "a/${encodeURIComponent('音樂.mp3')}"; 'a/b%20c.png'`)],
      ),
    ).toEqual({ 'a/My Song.mp3': 'used', 'a/音樂.mp3': 'used', 'a/b c.png': 'used' });
  });

  test('編輯器的原始檔、自動讀取的設定、地形旁邊的圖、系統雜物', () => {
    const r = status(
      [
        'physics/project.physics.json',
        'sounds/a.sfx.json',
        'terrain/i.terrain.json',
        'terrain/i.height.png',
        'terrain/old.height.png',
        '.DS_Store',
      ],
      [code("'terrain/i.terrain.json'")],
    );
    expect(Object.values(r)).toEqual(['source', 'source', 'used', 'used', 'unused', 'unused']);
  });

  test('動態路徑的樣式：太籠統的、不是路徑的不算', () => {
    const match = (src: string, path: string) => dynamicPatterns(src).some((p) => p.re.test(path));
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 測試掃描程式碼文字裡的樣板字串
    expect(match('`${DIR}/baked/${n}_AO.png`', 'models/ship/baked/Hull_AO.png')).toBe(true);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 測試掃描程式碼文字裡的樣板字串
    expect(match('`./ui/${n}.xml`', 'ui/a.xml')).toBe(true);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 測試掃描程式碼文字裡的樣板字串
    expect(dynamicPatterns('`${a}/${b}`')).toEqual([]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 測試掃描程式碼文字裡的樣板字串
    expect(dynamicPatterns('`translate(${x}px, 0)`')).toEqual([]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 測試掃描程式碼文字裡的樣板字串
    expect(dynamicPatterns('`https://example.com/${x}`')).toEqual([]);
  });
});

describe('檔案：清單、刪除、復原', () => {
  let dir = '';
  let pub = '';
  const write = (path: string, text: string) => {
    mkdirSync(join(dir, path).replace(/\/[^/]*$/, ''), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmp, 'hero-assets-'));
    pub = join(dir, 'public');
    write('src/main.ts', "'data/a.txt'");
    write('public/data/a.txt', 'same');
    write('public/data/b.txt', 'same');
    write('public/data/c.txt', 'diff');
    write('public/.DS_Store', 'x');
    write('public/.hidden/x.txt', 'x');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('清單列出系統雜物、略過隱藏的資料夾；重複的檔案', async () => {
    expect((await listAssets(pub)).map((f) => f.path)).toEqual(['.DS_Store', 'data/a.txt', 'data/b.txt', 'data/c.txt']);
    const r = await scanUsage(dir, pub);
    expect(r.duplicates).toEqual([['data/a.txt', 'data/b.txt']]);
    expect(r.usage['data/a.txt'].status).toBe('used');
    expect(r.usage['data/c.txt'].status).toBe('unused');
  });

  test('glb 引用的外部檔案（寫在檔頭的 JSON 裡）', async () => {
    const json = '{"images":[{"uri":"wood.png"}]}';
    const n = String.fromCharCode(json.length, 0, 0, 0);
    write('public/models/a.glb', `glTF${'\0'.repeat(8)}${n}JSON${json}\0\0binary other.png`);
    write('public/models/wood.png', 'x1');
    write('public/models/other.png', 'x23');
    write('src/main.ts', "'models/a.glb'");
    const { usage } = await scanUsage(dir, pub);
    expect([usage['models/wood.png'].status, usage['models/other.png'].status]).toEqual(['used', 'unused']);
  });

  test('移到回收區再復原；原位有新檔案時不覆蓋', async () => {
    const { id } = await trashAssets(dir, pub, ['data/b.txt', 'data/c.txt', 'data/c.txt']);
    expect(existsSync(join(pub, 'data/b.txt'))).toBe(false);
    expect((await listTrash(dir))[0]).toMatchObject({
      id,
      files: [{ path: 'data/b.txt', size: 4 }, { path: 'data/c.txt' }],
    });
    write('public/data/c.txt', 'new');
    await expect(restoreAssets(dir, pub, id)).rejects.toThrow('已經有新的檔案');
    // 整批不動
    expect(existsSync(join(pub, 'data/b.txt'))).toBe(false);
    rmSync(join(pub, 'data/c.txt'));
    await restoreAssets(dir, pub, id);
    expect(readFileSync(join(pub, 'data/c.txt'), 'utf8')).toBe('diff');
    expect(await listTrash(dir)).toEqual([]);
  });

  test('永久刪除；不對的路徑與代號拒絕，而且什麼都不移', async () => {
    write('secret.txt', 'x');
    symlinkSync(dir, join(pub, 'link'));
    for (const bad of ['../secret.txt', '../public-x/a', 'link/secret.txt', 'data', 'nope.txt', '', 3])
      await expect(trashAssets(dir, pub, ['data/a.txt', bad])).rejects.toThrow();
    expect(existsSync(join(pub, 'data/a.txt'))).toBe(true);
    expect(existsSync(join(dir, 'secret.txt'))).toBe(true);
    await expect(purgeAssets(dir, '../public')).rejects.toThrow('代號不對');
    const { id } = await trashAssets(dir, pub, ['data/a.txt']);
    await purgeAssets(dir, id);
    expect(await listTrash(dir)).toEqual([]);
    expect(existsSync(join(dir, '.asset-trash'))).toBe(false);
  });
});
