/**
 * 檔案換副檔名（壓縮成 .webp、.ktx2）時，改程式與設定檔裡的引用。
 * 改不乾淨時不改（blocked），不要讓遊戲找不到檔案：
 *   - 只寫檔名、而且 public 裡有同名的檔案：不知道是哪一個
 *   - 程式組出來的路徑寫死了副檔名（`works/${name}.png`）
 *   - 寫在 .glb 裡，或不是 UTF-8 的檔案
 *   - KTX2 只有程式、場景檔、預製物件與模型能用（介面、材質檔、粒子、地形…讀的是一般圖片）
 */
import type { AssetRef, CompressPlan } from '../src/editors/asset-browser/model';
import { baseName, folderOf } from '../src/editors/asset-browser/model';
import { type TextSource, dynamicPatterns, occurrences, pathsAt, spellings } from './asset-usage';

export interface Renames extends CompressPlan {
  /** 改過的檔案（相對專案資料夾）→ 新的內容 */
  texts: Map<string, string>;
}

const CODE = /\.(ts|tsx|js|mjs|html)$/i;
const lineOf = (text: string, at: number) => {
  let line = 1;
  for (let i = text.indexOf('\n'); i >= 0 && i < at; i = text.indexOf('\n', i + 1)) line++;
  return line;
};

/** 可以寫 .ktx2 的地方 */
const takesKtx2 = (s: TextSource) =>
  s.asset === null ? /\.(ts|tsx|js|mjs)$/i.test(s.file) : /^(scenes|prefabs)\/.*\.xml$/i.test(s.asset);

/** 遊戲的 AssetPlugin 加上 KTX2；已經有時回傳 null，看不懂時 undefined */
export function enableKtx2(text: string): string | null | undefined {
  if (/^\s*import\s[^\n]*['"]@engine\/assets\/ktx2['"]/m.test(text)) return null;
  const imports = [...text.matchAll(/^import [^\n]*from '@engine\/assets';[^\n]*\n/gm)];
  const uses = [...text.matchAll(/^(?!\s*(?:\/\/|\*))[^\n]*?new AssetPlugin\((\{)?/gm)];
  if (imports.length !== 1 || uses.length !== 1 || /(?<!\.)\bktx2\b/.test(text.replace(/\/\/[^\n]*/g, '')))
    return undefined;
  const end = uses[0].index + uses[0][0].length;
  if (!uses[0][1] && text[end] !== ')') return undefined;
  const used = `${text.slice(0, end)}${uses[0][1] ? ' ktx2,' : '{ ktx2 }'}${text.slice(end)}`;
  const at = imports[0].index + imports[0][0].length;
  return `${used.slice(0, at)}import ktx2 from '@engine/assets/ktx2';\n${used.slice(at)}`;
}

/** 算出要改的內容（不寫檔）；to 和 path 一樣時不用改引用 */
export function planRenames(
  allPaths: readonly string[],
  sources: readonly TextSource[],
  items: readonly { path: string; to: string }[],
): Renames {
  const paths = new Set(allPaths);
  const current = sources.map((s) => ({ ...s }));
  const changed = new Set<TextSource>();
  const patterns = current
    .filter((s) => CODE.test(s.file))
    .flatMap((s) => dynamicPatterns(s.text).map((p) => ({ ...p, s })));
  const out: Renames['items'] = [];
  for (const { path, to } of items) {
    const edits: AssetRef[] = [];
    let blocked: string | null = null;
    if (path !== to) {
      const base = baseName(path);
      const oldExt = base.slice(base.lastIndexOf('.'));
      const newExt = to.slice(to.lastIndexOf('.'));
      const twins = [...paths].filter((p) => p !== path && baseName(p) === base);
      const fixed = patterns.find((p) => p.re.test(path) && !p.re.test(to));
      if (fixed) blocked = `${fixed.s.file}:${lineOf(fixed.s.text, fixed.at)} 組出的路徑寫死了 ${oldExt}`;
      const next: [TextSource, string][] = [];
      for (const s of blocked ? [] : current) {
        const hits = new Set<number>();
        for (const word of spellings(base))
          for (const at of occurrences(s.text, word)) {
            const resolved = pathsAt(s.text, at, base, s.asset === null ? '' : folderOf(s.asset));
            if (!resolved.has(path)) {
              if (twins.some((p) => resolved.has(p))) continue;
              if (twins.length) blocked ??= `${s.file}:${lineOf(s.text, at)} 只寫了檔名，而且有同名的檔案`;
            }
            edits.push({ file: s.file, line: lineOf(s.text, at) });
            hits.add(at + word.length - oldExt.length);
          }
        if (!hits.size) continue;
        if (/\.glb$/i.test(s.file)) blocked ??= `寫在 ${s.file} 裡面，改不了`;
        if (s.text.includes('\uFFFD')) blocked ??= `${s.file} 不是 UTF-8，改了會壞掉`;
        if (/\.ktx2$/i.test(to) && !takesKtx2(s)) blocked ??= `${s.file} 用到它，那裡不能用 KTX2（改用 WebP）`;
        let text = s.text;
        for (const at of [...hits].sort((a, b) => b - a))
          text = text.slice(0, at) + newExt + text.slice(at + oldExt.length);
        next.push([s, text]);
      }
      if (!blocked) {
        for (const [s, text] of next) {
          s.text = text;
          changed.add(s);
        }
        paths.delete(path);
        paths.add(to);
      }
    }
    out.push({ path, to, edits: blocked ? [] : edits, blocked });
  }
  return { items: out, setup: null, texts: new Map([...changed].map((s) => [s.file, s.text])) };
}

/** 把「讓遊戲支援 KTX2」加進計畫；已經支援時不變。看不懂程式時丟出說明 */
export function addKtx2Setup(plan: Renames, sources: readonly TextSource[]): void {
  const code = sources
    .filter((s) => s.asset === null && /\.ts$/i.test(s.file))
    .map((s) => ({ file: s.file, text: plan.texts.get(s.file) ?? s.text }));
  if (code.some((s) => enableKtx2(s.text) === null)) return;
  for (const s of code) {
    const text = /new AssetPlugin\(/.test(s.text) ? enableKtx2(s.text) : undefined;
    if (!text) continue;
    plan.texts.set(s.file, text);
    plan.setup = s.file;
    return;
  }
  throw Object.assign(
    new Error(
      "遊戲還沒有支援 KTX2：請在建立 AssetPlugin 的地方加上 import ktx2 from '@engine/assets/ktx2' 與 new AssetPlugin({ ktx2 })",
    ),
    { status: 409 },
  );
}
