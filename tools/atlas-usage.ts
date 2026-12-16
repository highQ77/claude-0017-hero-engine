/**
 * 圖片被專案裡哪些地方用到（圖集打包刪原圖的規則、圖集編輯器的「用在哪裡」共用）。
 *
 * 只讀文字、不執行程式：在介面檔、特效檔、場景檔、程式碼…裡找圖片的檔名，
 * 把那個字串（相對那個檔案或網站根目錄）換算成 public 裡的路徑，對得上就算用到。
 *
 * 種類：
 *   ui        public/ui 裡的介面檔（.xml）：載入時會查圖集
 *   particles public/particles 裡的特效檔：載入時會查圖集
 *   code      遊戲程式（src/）：可能交給不會查圖集的載入器（例如 3D 貼圖），當成不能刪
 *   other     其他（場景檔的材質、著色器、CSS、build.json…）：不會查圖集
 * 打包時只有「用到的地方全部是 ui 或 particles」的圖才從 dist 刪掉原圖。
 */
import { promises as fs } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

export type ImageUsageKind = 'ui' | 'particles' | 'code' | 'other';

/** 用到圖片的一個地方 */
export interface ImageUsage {
  /** 檔案（相對專案資料夾，例如 'public/ui/hud.xml'、'src/main.ts'） */
  file: string;
  /** 第幾行 */
  line: number;
  kind: ImageUsageKind;
}

/** 掃描的文字檔 */
const TEXT_FILE = /\.(xml|json|gltf|css|html|svg|txt|ts|tsx|js|mjs)$/i;
const MAX_TEXT = 4 * 1024 * 1024;

async function walk(dir: string, out: string[], skip: (rel: string) => boolean, root = dir): Promise<void> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    const rel = relative(root, p).split(sep).join('/');
    if (skip(rel)) continue;
    if (e.isDirectory()) await walk(p, out, skip, root);
    else if (e.isFile()) out.push(p);
  }
}

/** 正規化成 public 裡的路徑（去掉 ./、開頭的 /、處理 ..）；跑出根目錄時 null */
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

/** 專案的文字檔（public 裡與 src、index.html、build.json） */
export async function projectTextFiles(projectDir: string, publicDir: string): Promise<string[]> {
  const files: string[] = [];
  await walk(publicDir, files, (rel) => rel === 'atlases' || rel.startsWith('atlases/'));
  await walk(join(projectDir, 'src'), files, () => false);
  for (const f of ['index.html', 'build.json']) files.push(join(projectDir, f));
  return files.filter((f) => TEXT_FILE.test(f));
}

/** 程式裡動態組出來的圖片路徑的開頭（`icons/${name}.png` → 'icons/'）；'' 代表任何圖片都有可能 */
export function dynamicImagePrefixes(code: string): string[] {
  const out = new Set<string>();
  for (const m of code.matchAll(/`([^`$]*)\$\{[^`]*?\.(png|jpe?g|webp|gif)\b[^`]*`/gi)) out.add(m[1]);
  for (const m of code.matchAll(/(['"])([\w./-]*)\1\s*\+[^;\n]{0,120}?['"`][^'"`\n]*\.(png|jpe?g|webp|gif)['"`]/gi))
    out.add(m[2]);
  return [...out].map((p) => {
    const n = normalize(p.slice(0, p.lastIndexOf('/') + 1));
    return n ? `${n}/` : '';
  });
}

/** 掃描的結果 */
export interface ImageUsageScan {
  /** 圖片 → 用到的地方 */
  usage: Map<string, ImageUsage[]>;
  /** 程式裡動態組出來的圖片路徑開頭 */
  dynamicPrefixes: string[];
}

/**
 * 找出每張圖片被哪些地方用到
 * @param projectDir 專案資料夾
 * @param publicDir public 資料夾
 * @param images 要找的圖片（相對 public）
 */
export async function scanImageUsage(
  projectDir: string,
  publicDir: string,
  images: readonly string[],
): Promise<ImageUsageScan> {
  const usage = new Map<string, ImageUsage[]>(images.map((i) => [i, []]));
  const byBase = new Map<string, string[]>();
  for (const img of images) {
    const base = img.slice(img.lastIndexOf('/') + 1);
    byBase.set(base, [...(byBase.get(base) ?? []), img]);
  }
  const dynamic = new Set<string>();
  const srcDir = join(projectDir, 'src');
  for (const file of await projectTextFiles(projectDir, publicDir)) {
    let text: string;
    try {
      const st = await fs.stat(file);
      if (st.size > MAX_TEXT) continue;
      text = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    const inPublic = file.startsWith(publicDir + sep);
    const pubRel = inPublic ? relative(publicDir, file).split(sep).join('/') : '';
    const isCode = file.startsWith(srcDir + sep) || /\.(ts|tsx|js|mjs)$/.test(file);
    const kind: ImageUsageKind = isCode
      ? 'code'
      : inPublic && pubRel.startsWith('ui/') && file.endsWith('.xml')
        ? 'ui'
        : inPublic && pubRel.startsWith('particles/') && file.endsWith('.particle.json')
          ? 'particles'
          : 'other';
    if (isCode) for (const p of dynamicImagePrefixes(text)) dynamic.add(p);
    const fileDir = inPublic ? dirname(pubRel).replace(/^\.$/, '') : '';
    const rel = relative(projectDir, file).split(sep).join('/');
    for (const [base, candidates] of byBase) {
      let from = 0;
      for (;;) {
        const at = text.indexOf(base, from);
        if (at < 0) break;
        from = at + base.length;
        // 檔名前後不能接著別的檔名字元（gold-coin.png 不算 coin.png）
        const after = text[at + base.length];
        if (after && /[\w-]/.test(after)) continue;
        let start = at;
        while (start > 0 && /[\w./%-]/.test(text[start - 1])) start--;
        const token = text.slice(start, at + base.length);
        if (token !== base && !token.endsWith(`/${base}`)) continue;
        const resolved = new Set<string>();
        const fromRoot = normalize(token);
        if (fromRoot) resolved.add(fromRoot);
        if (fileDir && !token.startsWith('/')) {
          const fromFile = normalize(`${fileDir}/${token}`);
          if (fromFile) resolved.add(fromFile);
        }
        const line = text.slice(0, at).split('\n').length;
        for (const img of candidates) if (resolved.has(img)) usage.get(img)!.push({ file: rel, line, kind });
      }
    }
  }
  return { usage, dynamicPrefixes: [...dynamic] };
}

/**
 * 打包後可以從 dist 刪掉原圖嗎：有人用到，而且用到的地方全部會查圖集（介面檔、特效檔），
 * 程式裡也沒有動態組出可能是它的路徑；圖集動畫的影格沒有別的地方用到也可以刪
 * @param image 圖片（相對 public）
 * @param scan 掃描的結果
 * @param animationFrame 是圖集動畫的影格
 */
export function canRemoveOriginal(image: string, scan: ImageUsageScan, animationFrame = false): boolean {
  const refs = scan.usage.get(image) ?? [];
  // 圖集動畫的影格：播動畫一定查圖集，沒有別的地方用到也可以刪
  if (!refs.length && !animationFrame) return false;
  if (!refs.every((r) => r.kind === 'ui' || r.kind === 'particles')) return false;
  return !scan.dynamicPrefixes.some((p) => image.startsWith(p));
}
