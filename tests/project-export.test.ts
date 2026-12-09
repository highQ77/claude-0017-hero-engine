/**
 * 入口頁「匯出專案」的 zip（tools/project-export.ts）：用入口頁「匯入專案」讀 zip 的程式（src/editors/portal/zip.ts）讀回來，
 * 確認檔名（中文）、內容（壓縮與不壓縮）都一樣，要略過的檔案沒有放進去。另外用系統的 unzip 檢查（有的話）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readZip } from '../src/editors/portal/zip';

/** 匯出的程式（tools/project-export.ts）與 node 的模組：動態載入（專案的型別檢查沒有 node 的型別） */
interface ExportApi {
  exportFiles(dir: string): Promise<{ path: string }[]>;
  writeZip(files: unknown[], root: string, write: (b: Uint8Array) => Promise<void>): Promise<void>;
}
const load = <T>(id: string) => import(/* @vite-ignore */ id) as Promise<T>;
let api: ExportApi;
let fs: {
  mkdtempSync(prefix: string): string;
  mkdirSync(dir: string, o: { recursive: true }): void;
  writeFileSync(path: string, data: string | Uint8Array): void;
  rmSync(path: string, o: { recursive: true; force: true }): void;
};
let execFileSync: (cmd: string, args: string[], o?: { stdio: 'ignore' }) => { toString(): string };
let dir = '';
const join = (...p: string[]) => p.join('/');

const text = 'hello '.repeat(500);
const png = new Uint8Array(300).map((_, i) => (i * 37) % 251);

beforeAll(async () => {
  api = await load<ExportApi>('../tools/project-export');
  fs = await load('node:fs');
  ({ execFileSync } = await load<{ execFileSync: typeof execFileSync }>('node:child_process'));
  const { tmpdir } = await load<{ tmpdir(): string }>('node:os');
  dir = fs.mkdtempSync(join(tmpdir(), 'hero-export-'));
  const put = (path: string, data: string | Uint8Array) => {
    const full = join(dir, 'proj', path);
    fs.mkdirSync(full.slice(0, full.lastIndexOf('/')), { recursive: true });
    fs.writeFileSync(full, data);
  };
  put('index.html', '<!DOCTYPE html><title>x</title>');
  put('src/main.ts', text);
  put('public/音樂/歌 #1.txt', '中文檔名');
  put('public/a.png', png);
  put('public/empty.txt', '');
  put('.env', 'SECRET=1');
  put('node_modules/x/index.js', 'x');
  put('dist/index.html', 'x');
  put('public/.hidden/a.txt', 'x');
});
afterAll(() => dir && fs.rmSync(dir, { recursive: true, force: true }));

async function zipOf(root: string): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  await api.writeZip(await api.exportFiles(join(dir, 'proj')), root, async (b) => void chunks.push(b));
  return new Uint8Array(await new Blob(chunks as BlobPart[]).arrayBuffer());
}

describe('匯出專案成 zip', () => {
  it('列出的檔案略過 . 開頭、node_modules、dist', async () => {
    const files = await api.exportFiles(join(dir, 'proj'));
    expect(files.map((f) => f.path)).toEqual([
      'index.html',
      'public/a.png',
      'public/empty.txt',
      'public/音樂/歌 #1.txt',
      'src/main.ts',
    ]);
  });

  it('入口頁的 zip 讀取讀得回來（外層資料夾、中文檔名、壓縮與不壓縮）', async () => {
    const zip = await zipOf('proj');
    expect(zip.length).toBeLessThan(text.length); // 文字有壓縮
    const entries = await readZip(new Blob([zip as BlobPart]));
    const byPath = new Map(entries.map((e) => [e.path, e]));
    expect([...byPath.keys()].sort()).toEqual(
      [
        'proj/index.html',
        'proj/public/a.png',
        'proj/public/empty.txt',
        'proj/public/音樂/歌 #1.txt',
        'proj/src/main.ts',
      ].sort(),
    );
    expect(await (await byPath.get('proj/src/main.ts')!.read()).text()).toBe(text);
    expect(await (await byPath.get('proj/public/音樂/歌 #1.txt')!.read()).text()).toBe('中文檔名');
    expect(new Uint8Array(await (await byPath.get('proj/public/a.png')!.read()).arrayBuffer())).toEqual(png);
    expect((await byPath.get('proj/public/empty.txt')!.read()).size).toBe(0);
  });

  it('系統的 unzip 檢查通過（CRC、結構）', async () => {
    try {
      execFileSync('unzip', ['-v'], { stdio: 'ignore' });
    } catch {
      return; // 沒有 unzip：略過
    }
    const file = join(dir, 'out.zip');
    fs.writeFileSync(file, await zipOf('proj'));
    const out = execFileSync('unzip', ['-t', file]).toString();
    expect(out).toContain('No errors detected');
  });
});
