/**
 * public/ 的每個檔案被哪裡用到（資源瀏覽器）。只讀文字，不執行程式。
 *
 * 從程式（src/、index.html、build.json）與引擎固定會讀的檔案出發，沿著檔案裡寫到的路徑一路找下去：
 * 只被「沒用到的檔案」用到的，也算沒用到。寧可多算「可能用到」，不要把有用的說成沒用：
 *   used    寫了完整路徑；或動態路徑符合（`works/${file}`）而且檔名也寫在程式裡
 *   maybe   只符合動態路徑，或只出現檔名、名稱、所在的資料夾
 *   unused  都沒有
 *   source  編輯器的原始檔（.sfx.json、.procgen.json）、引擎固定會讀的（物理設定、圖集設定）
 * 圖集打包用的 atlas-usage.ts 是另一套規則（只看圖片、分介面與程式）。
 */
import { createHash } from 'node:crypto';
import { type Dirent, promises as fs } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  type AssetRef,
  type AssetUsage,
  type UsageReport,
  JUNK,
  baseName,
  folderOf,
} from '../src/editors/asset-browser/model';

const MAX_TEXT = 8 * 1024 * 1024;
/** 不是文字、不會寫到別的檔案的格式 */
const BINARY =
  /\.(png|jpe?g|webp|gif|avif|bmp|ktx2|hdr|exr|mp3|ogg|wav|m4a|aac|flac|bin|ttf|otf|woff2?|wasm|zip|mp4|webm|mpg|mwr|db|obonb)$/i;
const CODE = /\.(ts|tsx|js|mjs|html)$/i;
const MAX_REFS = 30;

/** 資料夾裡的檔案（相對路徑）；略過 . 開頭的，但列出系統雜物（.DS_Store） */
export async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!e.name.startsWith('.') && e.name !== 'node_modules') await walk(join(d, e.name));
      } else if (e.isFile() && (!e.name.startsWith('.') || JUNK.test(e.name)))
        out.push(relative(dir, join(d, e.name)).split(sep).join('/'));
    }
  };
  await walk(dir);
  return out.sort();
}

/** 一個會寫到別的檔案的檔案 */
export interface TextSource {
  /** 相對專案資料夾 */
  file: string;
  /** 在 public 裡時：相對 public */
  asset: string | null;
  text: string;
}

/** 讀文字；glb 只讀裡面的 JSON（引用的外部貼圖、.bin 寫在這裡）；不是文字時 '' */
async function readSource(path: string): Promise<string> {
  if (/\.glb$/i.test(path)) {
    const handle = await fs.open(path, 'r');
    try {
      const head = Buffer.alloc(20);
      await handle.read(head, 0, 20, 0);
      if (head.toString('ascii', 0, 4) !== 'glTF') return '';
      const json = Buffer.alloc(Math.min(head.readUInt32LE(12), MAX_TEXT));
      await handle.read(json, 0, json.length, 20);
      return json.toString('utf8');
    } finally {
      await handle.close();
    }
  }
  if ((await fs.stat(path)).size > MAX_TEXT) return '';
  const bytes = await fs.readFile(path);
  return bytes.subarray(0, 4096).includes(0) ? '' : bytes.toString('utf8');
}

/** 處理 ./、../、開頭的 /；跑出根目錄時 null */
function normalize(path: string): string | null {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (!out.length) return null;
      out.pop();
    } else out.push(part);
  }
  return out.join('/');
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 程式裡動態組出來的路徑 → 比對用的樣式：`sounds/${name}.wav`、'icons/' + id + '.png'。
 * 固定的部分太少（`${a}/${b}`）時不算
 */
export function dynamicPatterns(code: string): { re: RegExp; at: number }[] {
  const out: { re: RegExp; at: number }[] = [];
  const add = (parts: string[], at: number) => {
    const fixed = parts.join('');
    // 路徑不會有這些字；要有資料夾或副檔名，才不會把一般的句子當成路徑
    if (/[<>{}();,\n]/.test(fixed) || !/[A-Za-z0-9_-]{2}/.test(fixed) || !/[/.]/.test(fixed)) return;
    if (/^https?:/.test(fixed)) return;
    const clean = parts.map((p, i) => escape(i ? p : p.replace(/^(\.?\/)+/, '')));
    try {
      out.push({ re: new RegExp(`^${parts[0] === '' ? '(?:.*/)?' : ''}${clean.join('.+')}$`), at });
    } catch {
      /* 太奇怪的字串 */
    }
  };
  for (const m of code.matchAll(/`((?:[^`\\]|\\.)*?\$\{(?:[^`\\]|\\.)*?)`/g)) add(m[1].split(/\$\{[^}]*\}/), m.index);
  // 'a/' + x + '.png'、'a/' + x
  for (const m of code.matchAll(/(['"])([^'"\n]*\/)\1\s*\+\s*[\w.$[\]()]+(?:\s*\+\s*(['"])([^'"\n]*)\3)?/g))
    add([m[2], m[4] ?? ''], m.index);
  return out;
}

const NAME_CHAR = /[\w-]/;

/** 找文字裡的每一個 word（前後不能接著別的名稱字元） */
export function* occurrences(text: string, word: string): Generator<number> {
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + word.length)) {
    const before = text[at - 1];
    const after = text[at + word.length];
    if ((before && NAME_CHAR.test(before)) || (after && NAME_CHAR.test(after))) continue;
    yield at;
  }
}

/**
 * 文字裡 at 位置的檔名（base）寫的是哪個路徑：往前找到引號，或到不會出現在路徑裡的字。
 * 可能的答案都列出來（相對 public、相對所在的檔案）
 */
export function pathsAt(text: string, at: number, base: string, here: string): Set<string | null> {
  let start = at;
  while (start > 0 && !/['"`\n<>=(){},]/.test(text[start - 1])) start--;
  const wide = text.slice(start, at).trimStart();
  const tight = /[\w./%-]*$/.exec(wide)![0];
  const resolved = new Set<string | null>();
  for (const prefix of [wide, tight]) {
    let dir = prefix;
    try {
      dir = decodeURIComponent(prefix);
    } catch {
      /* 不是編碼過的 */
    }
    resolved.add(normalize(dir + base));
    if (here && !dir.startsWith('/')) resolved.add(normalize(`${here}/${dir}${base}`));
  }
  return resolved;
}

/** 檔名在文字裡可能的寫法：網址裡的空白、中文可能是編碼過的 */
export const spellings = (base: string) => new Set([base, encodeURIComponent(base), encodeURI(base)]);

const QUOTE = /['"`]/;

/** 編輯器的原始檔與引擎固定會讀的檔案：說明；不是時 null */
function sourceNote(path: string): string | null {
  if (/\.sfx\.json$/i.test(path)) return '音效編輯器的原始檔（遊戲用的是同名的音檔）';
  if (/\.procgen\.json$/i.test(path)) return '程序生成的設定檔（遊戲用的是它的輸出）';
  if (/\.layers\.bin$/i.test(path)) return '地形編輯器的圖層（只有編輯時用）';
  if (path === 'physics/project.physics.json') return '引擎自動讀取的物理設定';
  if (/^atlases\/.*\.atlas\.json$/i.test(path)) return '引擎與打包時自動讀取的圖集設定';
  return null;
}

/** 分析引用（純計算） */
export function analyzeUsage(paths: readonly string[], sources: readonly TextSource[]): Record<string, AssetUsage> {
  const usage: Record<string, AssetUsage> = {};
  for (const p of paths) usage[p] = { status: 'unused', refs: [], note: '找不到任何引用' };
  const byBase = new Map<string, string[]>();
  for (const p of paths) if (!JUNK.test(baseName(p))) byBase.set(baseName(p), [...(byBase.get(baseName(p)) ?? []), p]);
  const folders = new Set<string>();
  for (const p of paths) for (let d = folderOf(p); d; d = folderOf(d)) folders.add(d);

  const strong = new Map<string, AssetRef[]>();
  const weak = new Map<string, { refs: AssetRef[]; note: string }>();
  const push = (list: AssetRef[], ref: AssetRef) => {
    if (list.length < MAX_REFS && !list.some((r) => r.file === ref.file && r.line === ref.line)) list.push(ref);
  };
  const addStrong = (p: string, ref: AssetRef) => {
    if (!strong.has(p)) strong.set(p, []);
    push(strong.get(p)!, ref);
  };
  const addWeak = (p: string, ref: AssetRef, note: string) => {
    if (!weak.has(p)) weak.set(p, { refs: [], note });
    push(weak.get(p)!.refs, ref);
  };

  const bySource = new Map(sources.filter((s) => s.asset !== null).map((s) => [s.asset!, s]));
  const queue: TextSource[] = sources.filter((s) => s.asset === null);
  const visited = new Set<TextSource>(queue);
  const visit = (p: string) => {
    const s = bySource.get(p);
    if (s && !visited.has(s)) {
      visited.add(s);
      queue.push(s);
    }
  };
  for (const p of paths) if (sourceNote(p)) visit(p);
  const patterns: { re: RegExp; ref: AssetRef }[] = [];
  /** 名稱寫在程式裡的：配合動態路徑就能確定 */
  const named = new Set<string>();

  const scan = (s: TextSource) => {
    const { text } = s;
    const starts = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    const refAt = (at: number): AssetRef => {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= at) lo = mid;
        else hi = mid - 1;
      }
      return { file: s.file, line: lo + 1 };
    };
    const here = s.asset === null ? '' : folderOf(s.asset);
    const code = CODE.test(s.file);
    for (const [base, candidates] of byBase)
      for (const word of spellings(base))
        for (const at of occurrences(text, word)) {
          const resolved = pathsAt(text, at, base, here);
          const ref = refAt(at);
          for (const p of candidates) {
            if (p === s.asset) continue;
            if (resolved.has(p)) {
              addStrong(p, ref);
              visit(p);
            } else {
              named.add(p);
              addWeak(p, ref, '只出現檔名，路徑對不上');
              visit(p);
            }
          }
        }
    // 只寫名稱（不含副檔名）、只寫資料夾
    for (const p of paths) {
      const stem = baseName(p).replace(/\..*$/, '');
      if (stem.length < 2 || p === s.asset) continue;
      for (const at of occurrences(text, stem)) {
        if (!QUOTE.test(text[at - 1] ?? '') && text[at - 1] !== '/') continue;
        if (!QUOTE.test(text[at + stem.length] ?? '')) continue;
        named.add(p);
        if (code || s.asset?.endsWith('.xml')) {
          addWeak(p, refAt(at), '只出現名稱（沒有路徑與副檔名）');
          visit(p);
        }
        break;
      }
    }
    for (const d of folders) {
      // 最上層的資料夾名稱（ui、sounds）太常見：要寫成 ui/ 才算
      const words = d.includes('/') ? [d, baseName(d)] : [`${d}/`];
      for (const w of words) {
        const at = [...occurrences(text, w)].find(
          (i) => QUOTE.test(text[i - 1] ?? '') && /['"`/]/.test(text[i + w.length] ?? (w.endsWith('/') ? '"' : '')),
        );
        // 'ui/' 後面直接是引號；'ui/hud.xml' 這種完整路徑不算提到資料夾
        if (at === undefined || !/^\/?['"`]/.test(text.slice(at + w.length))) continue;
        for (const p of paths)
          if (p.startsWith(`${d}/`) && p !== s.asset && !JUNK.test(baseName(p))) {
            addWeak(p, refAt(at), `只提到資料夾 ${d}/`);
            visit(p);
          }
      }
    }
    if (code)
      for (const { re, at } of dynamicPatterns(text)) {
        patterns.push({ re, ref: refAt(at) });
        for (const p of paths) if (re.test(p)) visit(p);
      }
  };
  /** 跟著地形檔載入的高度圖、貼圖混合…（檔名由地形檔的名稱決定） */
  const terrainParts = () => {
    let more = false;
    for (const p of paths) {
      const m = /^(.*)\.(terrain|tiles)\.json$/i.exec(p);
      if (!m || (!strong.has(p) && !weak.has(p) && !patterns.some((x) => x.re.test(p)))) continue;
      for (const q of paths) {
        if (q === p || strong.has(q)) continue;
        // 大地圖的每一塊：名稱.0_0.terrain.json 這類
        if (q.startsWith(`${m[1]}.`) || (m[2] === 'tiles' && q.startsWith(`${m[1]}-`))) {
          addStrong(q, { file: `public/${p}`, line: 1 });
          visit(q);
          more = true;
        }
      }
    }
    return more;
  };
  do {
    for (let s = queue.shift(); s; s = queue.shift()) scan(s);
  } while (terrainParts() || queue.length);

  for (const p of paths) {
    const u = usage[p];
    if (JUNK.test(baseName(p))) {
      u.note = '作業系統產生的，可以刪除';
      continue;
    }
    const source = sourceNote(p);
    const hits = patterns.filter((x) => x.re.test(p)).map((x) => x.ref);
    const w = weak.get(p);
    if (strong.has(p)) Object.assign(u, { status: 'used', refs: strong.get(p)!, note: '寫了完整的路徑' });
    else if (hits.length && named.has(p)) {
      const refs = [...hits, ...(w?.refs ?? [])].slice(0, MAX_REFS);
      Object.assign(u, { status: 'used', refs, note: '程式用名稱組出路徑' });
    } else if (source) Object.assign(u, { status: 'source', note: source });
    else if (hits.length)
      Object.assign(u, { status: 'maybe', refs: hits.slice(0, MAX_REFS), note: '符合程式動態組出的路徑' });
    else if (w) Object.assign(u, { status: 'maybe', refs: w.refs, note: w.note });
    else {
      const from = sources.filter((s) => s.asset !== null && !visited.has(s) && s.asset !== p);
      const by = from.find((s) => [...occurrences(s.text, baseName(p))].length);
      if (by) u.note = `只有 ${by.file} 用到，而它自己沒用到`;
    }
  }
  return usage;
}

/** 內容一樣的檔案（先比大小，大小一樣的才算雜湊） */
export async function findDuplicates(publicDir: string, paths: readonly string[]): Promise<string[][]> {
  const bySize = new Map<number, string[]>();
  for (const p of paths) {
    if (JUNK.test(baseName(p))) continue;
    const { size } = await fs.stat(join(publicDir, p));
    if (size) bySize.set(size, [...(bySize.get(size) ?? []), p]);
  }
  const out: string[][] = [];
  for (const same of bySize.values()) {
    if (same.length < 2) continue;
    const byHash = new Map<string, string[]>();
    for (const p of same) {
      const hash = createHash('sha1')
        .update(await fs.readFile(join(publicDir, p)))
        .digest('hex');
      byHash.set(hash, [...(byHash.get(hash) ?? []), p]);
    }
    for (const g of byHash.values()) if (g.length > 1) out.push(g);
  }
  return out;
}

/** 會寫到別的檔案的檔案：程式、設定與 public 裡的文字檔 */
export async function readSources(
  projectDir: string,
  publicDir: string,
  paths: readonly string[],
): Promise<TextSource[]> {
  const sources: TextSource[] = [];
  const add = async (path: string, asset: string | null) => {
    try {
      const text = await readSource(path);
      if (text) sources.push({ file: relative(projectDir, path).split(sep).join('/'), asset, text });
    } catch {
      /* 剛被刪掉、讀不到 */
    }
  };
  for (const f of await walkFiles(join(projectDir, 'src')))
    if (!BINARY.test(f) && !JUNK.test(baseName(f))) await add(join(projectDir, 'src', f), null);
  for (const f of ['index.html', 'build.json']) await add(join(projectDir, f), null);
  for (const p of paths) if (!BINARY.test(p) && !JUNK.test(baseName(p))) await add(join(publicDir, p), p);
  return sources;
}

/** 掃描整個專案 */
export async function scanUsage(projectDir: string, publicDir: string): Promise<UsageReport> {
  const paths = await walkFiles(publicDir);
  const sources = await readSources(projectDir, publicDir, paths);
  return { usage: analyzeUsage(paths, sources), duplicates: await findDuplicates(publicDir, paths) };
}
