/**
 * 入口頁的「匯出專案」：把 projects/<名稱>/ 壓縮成 <名稱>.zip 下載（給別人用入口頁的「匯入專案」匯入）。
 *
 *   GET /__projects/export?name=&check=1  → { files, bytes }：先檢查（名稱、大小），入口頁顯示要匯出多少
 *   GET /__projects/export?name=          → <名稱>.zip（邊壓縮邊傳）
 *
 * zip 裡多包一層 <名稱>/ 資料夾（解壓縮後是一個資料夾；匯入時會找有 index.html 的那一層）。
 * 和匯入一樣略過 node_modules、dist、__MACOSX 和 . 開頭的檔案。
 * 檔名用 UTF-8（設定 UTF-8 標記，中文檔名在 macOS、Windows 都正常）；已經壓縮過的檔案（圖片、音樂、zip…）不再壓縮。
 * 不支援 ZIP64：超過 4 GB 或 65535 個檔案時拒絕。
 */
import { promises as fs } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { projectDir } from './current-project.js';
import { listProjects, skipImportSegment } from './project-files.js';
import { httpError, sendJson } from './dev-http';

/** 不再壓縮的副檔名（本身已經壓縮過，再壓縮只是浪費時間） */
const STORED =
  /\.(png|jpe?g|gif|webp|avif|mp3|ogg|oga|m4a|aac|opus|flac|mp4|webm|mov|zip|gz|7z|rar|woff2?|glb|ktx2|basis|wasm\.gz)$/i;
/** zip 的上限（沒有 ZIP64） */
const MAX_BYTES = 0xffff_ff00;
const MAX_ENTRIES = 0xffff;

/** 要放進 zip 的一個檔案 */
export interface ExportFile {
  /** 專案裡的相對路徑（用 / 分隔） */
  path: string;
  /** 完整路徑 */
  full: string;
  size: number;
  mtime: Date;
}

/** 列出專案裡要匯出的檔案（依路徑排序；略過和匯入一樣的檔案） */
export async function exportFiles(dir: string): Promise<ExportFile[]> {
  const out: ExportFile[] = [];
  async function walk(sub: string): Promise<void> {
    const entries = await fs.readdir(join(dir, sub), { withFileTypes: true });
    for (const e of entries) {
      if (skipImportSegment(e.name)) continue;
      const path = sub ? `${sub}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path);
      else if (e.isFile()) {
        const full = join(dir, path);
        const st = await fs.stat(full);
        out.push({ path, full, size: st.size, mtime: st.mtime });
      }
    }
  }
  await walk('');
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** 檢查能不能匯出；不能時丟出帶狀態碼的錯誤 */
function checkSize(files: ExportFile[]): number {
  const bytes = files.reduce((s, f) => s + f.size, 0);
  if (files.length >= MAX_ENTRIES) throw httpError(400, `檔案太多（${files.length} 個），zip 最多 65535 個`);
  // 最壞的情況是都不壓縮：加上每個檔案的標頭也要在 4 GB 內
  if (bytes + files.length * 512 > MAX_BYTES) throw httpError(400, '專案太大（超過 4 GB），不能匯出成 zip');
  return bytes;
}

/** 日期 → zip 用的 DOS 日期與時間（本地時間；1980 年以前當成 1980） */
function dosTime(d: Date): { time: number; date: number } {
  const y = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** 寫出一段資料（等緩衝區有空間，大專案不會把整個 zip 放在記憶體裡） */
type Write = (chunk: Buffer) => Promise<void>;

/**
 * 把檔案寫成 zip
 * @param files 要放的檔案
 * @param root zip 裡外層資料夾的名稱（空字串時不包一層）
 * @param write 寫出資料
 */
export async function writeZip(files: ExportFile[], root: string, write: Write): Promise<void> {
  const central: Buffer[] = [];
  let offset = 0;
  const emit = async (b: Buffer) => {
    await write(b);
    offset += b.length;
  };
  for (const f of files) {
    const name = Buffer.from(root ? `${root}/${f.path}` : f.path, 'utf8');
    const data = await fs.readFile(f.full);
    const crc = crc32(data);
    let body = data;
    let method = 0;
    if (!STORED.test(f.path) && data.length > 0) {
      const packed = deflateRawSync(data);
      if (packed.length < data.length) {
        body = packed;
        method = 8;
      }
    }
    const { time, date } = dosTime(f.mtime);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // 解壓縮需要的版本
    local.writeUInt16LE(0x0800, 6); // 檔名是 UTF-8
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE((3 << 8) | 20, 4); // 由 Unix 建立（保留檔案權限）
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt16LE(time, 12);
    entry.writeUInt16LE(date, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(body.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE((0o100644 << 16) >>> 0, 38); // 一般檔案、rw-r--r--
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);

    await emit(local);
    await emit(name);
    await emit(body);
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  await emit(dir);
  await emit(end);
}

/** 處理 /__projects/export；回傳 false 表示不是這裡的網址 */
export async function handleExport(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  log: { info(msg: string): void; error(msg: string): void },
): Promise<boolean> {
  if (path !== '/export' || req.method !== 'GET') return false;
  const params = new URL(req.url ?? '/', 'http://x').searchParams;
  const name = params.get('name') ?? '';
  if (!listProjects().includes(name)) throw httpError(400, `找不到專案「${name}」`);
  const files = await exportFiles(projectDir(name));
  const bytes = checkSize(files);
  if (params.has('check')) {
    sendJson(res, 200, { files: files.length, bytes });
    return true;
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${name}.zip"`);
  res.setHeader('Cache-Control', 'no-store');
  const write: Write = (chunk) =>
    new Promise((ok, fail) => {
      if (res.destroyed) return fail(new Error('下載已中斷'));
      if (res.write(chunk)) ok();
      else {
        const done = () => {
          res.off('close', closed);
          ok();
        };
        const closed = () => {
          res.off('drain', done);
          fail(new Error('下載已中斷'));
        };
        res.once('drain', done);
        res.once('close', closed);
      }
    });
  try {
    await writeZip(files, name, write);
    res.end();
    log.info(`\n✓ 已匯出專案 ${name}（${files.length} 個檔案，入口頁）`);
  } catch (error) {
    // 已經開始傳了，不能再改成錯誤訊息：中斷連線，瀏覽器會顯示下載失敗
    log.error(`✗ 匯出專案 ${name} 失敗：${(error as Error).message}`);
    res.destroy();
  }
  return true;
}
