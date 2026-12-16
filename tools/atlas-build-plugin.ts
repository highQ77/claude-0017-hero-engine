/**
 * 打包外掛：node hero build 時依 public/atlases/*.atlas.json 打包圖集（tools/atlas-build.ts），只在打包時作用。
 *
 * - 圖集的頁面輸出成 assets/atlas-<名稱>-<頁>-<hash>.png
 * - 每個頁面最前面先登記對照表（src/core/atlas.ts 的 registerAtlases）：UI 的圖片、粒子貼圖載入時查表，
 *   從頁面切出那一塊；遊戲程式、介面檔、特效檔不用改
 * - 打包進去的原圖：只有「用到的地方全部會查圖集」（介面檔、特效檔）的才從輸出刪掉（tools/atlas-usage.ts），
 *   其他照樣保留（多佔空間但不會壞）；圖集設定檔設 keepOriginals 時全部保留
 * - .atlas.json 不複製到輸出（內容已經在對照表裡）
 * - 報告印在終端機，也存到 node_modules/.cache/hero-atlas/<專案>-report.json（建置設定編輯器顯示）
 */
import { promises as fs } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { Logger, Plugin } from 'vite';
import { ATLAS_FILE, type AtlasBuildResult, buildAtlases, formatAtlasReport } from './atlas-build';
import { canRemoveOriginal, scanImageUsage } from './atlas-usage';
import { removeEmptyFolders } from './packed-files-plugin';

const ENTRY_ID = 'virtual:hero-atlas';
const RESOLVED_ENTRY = '\0hero-atlas';
const REGISTRY = resolve(__dirname, '..', 'src', 'core', 'atlas.ts');
/** 快取與報告的資料夾 */
export const ATLAS_CACHE_DIR = resolve(__dirname, '..', 'node_modules', '.cache', 'hero-atlas');

/** 上次打包的報告（建置設定編輯器讀） */
export interface AtlasBuildReportFile {
  project: string;
  time: number;
  reports: AtlasBuildResult['reports'];
  /** 從輸出刪掉的原圖 */
  removed: string[];
  /** 打包進圖集但保留的原圖與原因 */
  kept: { path: string; reason: string }[];
}

/**
 * 報告檔的位置
 * @param project 專案名稱
 */
export function atlasReportFile(project: string): string {
  return join(ATLAS_CACHE_DIR, `${project}-report.json`);
}

export function atlasBuildPlugin(): Plugin {
  let publicDir = '';
  let projectDir = '';
  let outDir = '';
  let logger: Logger | null = null;
  let result: AtlasBuildResult | null = null;
  let removable: string[] = [];
  let kept: AtlasBuildReportFile['kept'] = [];

  return {
    name: 'hero-atlas-build',
    apply: 'build',
    enforce: 'pre',
    configResolved(config) {
      publicDir = config.publicDir;
      projectDir = config.root;
      outDir = resolve(config.root, config.build.outDir);
      logger = config.logger;
    },
    async buildStart() {
      result = null;
      removable = [];
      kept = [];
      if (!publicDir) return;
      const r = await buildAtlases(publicDir, { cacheDir: ATLAS_CACHE_DIR });
      if (!r.reports.length) return;
      result = r;
      for (const page of r.pages)
        this.emitFile({ type: 'asset', fileName: `assets/${page.fileName}`, source: page.png });
      // 原圖要不要刪
      const packed = [...r.packed.keys()];
      if (packed.length) {
        const scan = await scanImageUsage(projectDir, publicDir, packed);
        // 動畫的影格（格子圖的 #n 不算：原圖保留）
        const frames = new Set(Object.values(r.data.animations ?? {}).flatMap((a) => a.frames));
        for (const p of packed) {
          if (r.keepOriginals.has(r.packed.get(p)!)) kept.push({ path: p, reason: '圖集設定了 keepOriginals' });
          else if (canRemoveOriginal(p, scan, frames.has(p))) removable.push(p);
          else {
            const refs = scan.usage.get(p) ?? [];
            const reason = !refs.length
              ? '找不到用到它的地方（可能是程式組出來的路徑）'
              : refs.some((u) => u.kind === 'code')
                ? `程式也用到（${refs.find((u) => u.kind === 'code')!.file}）`
                : refs.some((u) => u.kind === 'other')
                  ? `不會查圖集的地方也用到（${refs.find((u) => u.kind === 'other')!.file}）`
                  : '程式裡有動態組出來的路徑可能是它';
            kept.push({ path: p, reason });
          }
        }
      }
      for (const report of r.reports) for (const line of formatAtlasReport(report)) logger?.info(line);
      if (removable.length || kept.length)
        logger?.info(
          `  原圖：${removable.length} 張從輸出刪掉，${kept.length} 張保留（${kept.map((k) => k.path).join('、') || '無'}）`,
        );
    },
    resolveId(source) {
      return source === ENTRY_ID ? RESOLVED_ENTRY : null;
    },
    load(id) {
      if (id !== RESOLVED_ENTRY) return null;
      return `import { registerAtlases } from ${JSON.stringify(REGISTRY)};\nregisterAtlases(${JSON.stringify(result?.data ?? {})});\n`;
    },
    // 每個頁面最前面先登記對照表（要比遊戲程式早執行）
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (!result) return html;
        const tag = `<script type="module">import '${ENTRY_ID}';</script>`;
        return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => `${m}\n    ${tag}`) : `${tag}\n${html}`;
      },
    },
    // 在其他外掛（packed-files 也會刪檔、清空資料夾）都做完之後才做
    writeBundle: {
      sequential: true,
      order: 'post',
      handler: async () => {
        if (!result) return;
        for (const p of removable) await fs.rm(join(outDir, p), { force: true });
        const atlasDir = join(outDir, 'atlases');
        for (const name of await fs.readdir(atlasDir).catch(() => [] as string[]))
          if (ATLAS_FILE.test(name)) await fs.rm(join(atlasDir, name), { force: true });
        await removeEmptyFolders(outDir);
        const report: AtlasBuildReportFile = {
          project: basename(projectDir),
          time: Date.now(),
          reports: result.reports,
          removed: removable,
          kept,
        };
        try {
          await fs.mkdir(ATLAS_CACHE_DIR, { recursive: true });
          await fs.writeFile(atlasReportFile(basename(projectDir)), JSON.stringify(report, null, 2), 'utf8');
        } catch {
          // 報告寫不進去沒關係
        }
      },
    },
  };
}
