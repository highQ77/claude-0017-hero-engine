/**
 * 資源瀏覽器的回收區與壓縮後的寫檔。
 * 刪除、壓縮前的原檔都移到專案的 .asset-trash/<id>/（manifest.json＋files/），可以整批復原。
 * 壓縮的那一批多記了壓縮後的檔案：復原時把它換回原檔，引用的檔名也改回來。
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { CompressItem, CompressPlan, TrashEntry } from '../src/editors/asset-browser/model';
import { type Renames, addKtx2Setup, planRenames } from './asset-rename';
import { readSources, walkFiles } from './asset-usage';
import { exists, httpError } from './dev-http';

const TRASH = '.asset-trash';
const MANIFEST = 'manifest.json';
const VALID_ID = /^\d{8}-\d{6}-\d{3}$/;

/** public 裡的檔案的完整路徑；跑到外面、不存在的拒絕 */
async function inside(publicDir: string, path: unknown): Promise<string> {
  if (typeof path !== 'string' || !path) throw httpError(400, '沒有指定檔案');
  const file = resolve(publicDir, path);
  if (!file.startsWith(publicDir + sep)) throw httpError(400, `「${path}」不在 public/ 裡`);
  const st = await fs.lstat(file).catch(() => null);
  if (!st?.isFile()) throw httpError(404, `找不到 ${path}`);
  // 資料夾是連到別處的捷徑：不動
  const real = await fs.realpath(file);
  if (!real.startsWith((await fs.realpath(publicDir)) + sep)) throw httpError(400, `「${path}」其實在 public/ 外面`);
  return file;
}

const stamp = (d: Date) => {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
};

/** 移到回收區 */
export async function trashAssets(projectDir: string, publicDir: string, paths: unknown): Promise<TrashEntry> {
  if (!Array.isArray(paths) || !paths.length) throw httpError(400, '沒有指定檔案');
  // 全部檢查過才開始移
  const unique = [...new Set(paths as string[])];
  const files = await Promise.all(unique.map((p) => inside(publicDir, p)));
  const now = new Date();
  const entry: TrashEntry = { id: stamp(now), date: now.toISOString(), files: [] };
  const dir = join(projectDir, TRASH, entry.id);
  if (await exists(fs, dir)) throw httpError(409, '剛剛才刪除過，請再試一次');
  for (const [i, path] of unique.entries()) entry.files.push({ path, size: (await fs.stat(files[i])).size });
  await fs.mkdir(dir, { recursive: true });
  // 先寫清單：移到一半失敗也找得回來
  await fs.writeFile(join(dir, MANIFEST), JSON.stringify(entry, null, 2));
  for (const [i, path] of unique.entries()) {
    const to = join(dir, 'files', path);
    await fs.mkdir(dirname(to), { recursive: true });
    await fs.rename(files[i], to);
  }
  return entry;
}

/** 拿掉一批；回收區空了就連資料夾一起拿掉 */
async function dropEntry(projectDir: string, dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rmdir(join(projectDir, TRASH)).catch(() => {}); // 還有別批時刪不掉，正好
}

const entryDir = (projectDir: string, id: unknown) => {
  if (typeof id !== 'string' || !VALID_ID.test(id)) throw httpError(400, '回收區的代號不對');
  return join(projectDir, TRASH, id);
};

/** 回收區的內容（新的在前面） */
export async function listTrash(projectDir: string): Promise<TrashEntry[]> {
  const ids = await fs.readdir(join(projectDir, TRASH)).catch(() => [] as string[]);
  const out: TrashEntry[] = [];
  for (const id of ids
    .filter((x) => VALID_ID.test(x))
    .sort()
    .reverse()) {
    try {
      out.push(JSON.parse(await fs.readFile(join(projectDir, TRASH, id, MANIFEST), 'utf8')) as TrashEntry);
    } catch {
      /* 清單壞了：不列出，檔案還在資料夾裡 */
    }
  }
  return out;
}

/** 放回原位；有任何一個位置已經有檔案時整批不動 */
export async function restoreAssets(projectDir: string, publicDir: string, id: unknown): Promise<void> {
  const dir = entryDir(projectDir, id);
  const entry = JSON.parse(await fs.readFile(join(dir, MANIFEST), 'utf8')) as TrashEntry;
  const compressed = new Map((entry.compressed ?? []).map((c) => [c.path, c]));
  const target = (path: string) => {
    const to = resolve(publicDir, path);
    if (!to.startsWith(publicDir + sep)) throw httpError(400, `「${path}」不在 public/ 裡`);
    return to;
  };
  const moves: [string, string][] = [];
  const remove: string[] = [];
  const renames: { path: string; to: string }[] = [];
  for (const { path } of entry.files) {
    const from = join(dir, 'files', path);
    const to = target(path);
    if (!(await exists(fs, from))) continue;
    const c = compressed.get(path);
    if (c) {
      const now = await fs.readFile(target(c.to)).catch(() => null);
      if (now && hashOf(now) !== c.hash) throw httpError(409, `${c.to} 壓縮後又改過，沒有復原（先把它改名或移走）`);
      if (now) remove.push(target(c.to));
      if (c.to !== path) renames.push({ path: c.to, to: path });
    }
    if (c?.to !== path && (await exists(fs, to)))
      throw httpError(409, `${path} 已經有新的檔案，沒有復原（先把它改名或移走）`);
    moves.push([from, to]);
  }
  let edits: Renames['texts'] = new Map();
  if (renames.length) {
    const plan = await planFor(projectDir, publicDir, renames);
    const blocked = plan.items.find((i) => i.blocked);
    if (blocked) throw httpError(409, `沒有復原：${blocked.path} 的引用改不回來（${blocked.blocked}）`);
    edits = plan.texts;
  }
  for (const file of remove) await fs.rm(file);
  for (const [from, to] of moves) {
    await fs.mkdir(dirname(to), { recursive: true });
    await fs.rename(from, to);
  }
  for (const [file, text] of edits) await fs.writeFile(join(projectDir, file), text);
  await dropEntry(projectDir, dir);
}

/** 從回收區永久刪除 */
export async function purgeAssets(projectDir: string, id: unknown): Promise<void> {
  await dropEntry(projectDir, entryDir(projectDir, id));
}

// ───────── 壓縮 ─────────

const hashOf = (b: Uint8Array) => createHash('sha1').update(b).digest('hex');
const FORMATS: [RegExp, (b: Buffer) => boolean][] = [
  [/\.glb$/i, (b) => b.toString('latin1', 0, 4) === 'glTF'],
  [/\.png$/i, (b) => b.toString('latin1', 1, 4) === 'PNG'],
  [/\.jpe?g$/i, (b) => b[0] === 0xff && b[1] === 0xd8],
  [/\.webp$/i, (b) => b.toString('latin1', 8, 12) === 'WEBP'],
  [/\.ktx2$/i, (b) => b.toString('latin1', 1, 7) === 'KTX 20'],
];
const stem = (p: string) => p.replace(/\.[^./]+$/, '');

async function planFor(projectDir: string, publicDir: string, items: { path: string; to: string }[], ktx2 = false) {
  const paths = await walkFiles(publicDir);
  const sources = await readSources(projectDir, publicDir, paths);
  const plan = planRenames(paths, sources, items);
  if (ktx2) addKtx2Setup(plan, sources);
  return plan;
}

/** 檢查要壓縮的檔案，算出要改哪些引用（不寫檔）；ktx2：結果裡有 KTX2 貼圖，遊戲要支援 */
async function prepare(projectDir: string, publicDir: string, items: unknown, ktx2: boolean): Promise<Renames> {
  if (!Array.isArray(items) || !items.length) throw httpError(400, '沒有指定檔案');
  const list = items as CompressItem[];
  if (new Set(list.map((i) => i.path)).size !== list.length || new Set(list.map((i) => i.to)).size !== list.length)
    throw httpError(400, '有重複的檔案');
  for (const { path, to } of list) {
    await inside(publicDir, path);
    if (typeof to !== 'string' || stem(to) !== stem(path) || !FORMATS.some(([re]) => re.test(to)))
      throw httpError(400, `不能存成「${to}」`);
  }
  const plan = await planFor(projectDir, publicDir, list, ktx2);
  for (const item of plan.items)
    if (item.to !== item.path && (await exists(fs, join(publicDir, item.to)))) item.blocked = `已經有 ${item.to}`;
  return plan;
}

/** 壓縮後要改哪些引用、哪些檔案不能換格式 */
export async function planCompress(
  projectDir: string,
  publicDir: string,
  items: unknown,
  ktx2: boolean,
): Promise<CompressPlan> {
  const { items: list, setup } = await prepare(projectDir, publicDir, items, ktx2);
  return { items: list, setup };
}

/**
 * 用壓縮後的檔案換掉原檔：原檔移到回收區，引用改成新的檔名。全部檢查過才開始寫；寫到一半失敗時放回原樣
 * @param take 取得壓縮後的內容（上傳時的代號）
 */
export async function applyCompress(
  projectDir: string,
  publicDir: string,
  items: unknown,
  ktx2: boolean,
  take: (token: string) => Buffer | undefined,
): Promise<TrashEntry> {
  const plan = await prepare(projectDir, publicDir, items, ktx2);
  const list = items as CompressItem[];
  const blocked = plan.items.find((i) => i.blocked);
  if (blocked) throw httpError(409, `${blocked.path}：${blocked.blocked}`);
  const contents: Buffer[] = [];
  for (const { path, to, token, mtime } of list) {
    if ((await fs.stat(join(publicDir, path))).mtimeMs !== mtime)
      throw httpError(409, `${path} 在壓縮的時候改過，請重新壓縮`);
    const bytes = take(token);
    if (!bytes) throw httpError(410, '壓縮的結果過期了，請重新壓縮');
    if (!FORMATS.find(([re]) => re.test(to))![1](bytes)) throw httpError(400, `${to} 的內容不對`);
    contents.push(bytes);
  }
  const before = new Map<string, Buffer>();
  for (const file of plan.texts.keys()) before.set(file, await fs.readFile(join(projectDir, file)));

  const entry = await trashAssets(
    projectDir,
    publicDir,
    list.map((i) => i.path),
  );
  entry.compressed = list.map(({ path, to }, i) => ({
    path,
    to,
    size: contents[i].length,
    hash: hashOf(contents[i]),
  }));
  const written: string[] = [];
  try {
    await fs.writeFile(join(projectDir, TRASH, entry.id, MANIFEST), JSON.stringify(entry, null, 2));
    for (const [i, { to }] of list.entries()) {
      const file = join(publicDir, to);
      written.push(file);
      await fs.writeFile(file, contents[i]);
    }
    for (const [file, text] of plan.texts) await fs.writeFile(join(projectDir, file), text);
  } catch (error) {
    for (const file of written) await fs.rm(file, { force: true });
    for (const { path } of list)
      await fs.rename(join(projectDir, TRASH, entry.id, 'files', path), join(publicDir, path));
    for (const [file, bytes] of before) await fs.writeFile(join(projectDir, file), bytes);
    await dropEntry(projectDir, join(projectDir, TRASH, entry.id));
    throw error;
  }
  return entry;
}
