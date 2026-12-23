/** 資源瀏覽器的資料：檔案的種類、篩選、排序、資料夾（不碰畫面；開發伺服器 tools/asset-files-plugin.ts 也用） */

export const KINDS = [
  { id: 'model', name: '模型', icon: '▲' },
  { id: 'texture', name: '圖片', icon: '▦' },
  { id: 'hdr', name: 'HDR 全景／光照圖', icon: '○' },
  { id: 'audio', name: '聲音', icon: '♪' },
  { id: 'scene', name: '場景', icon: '▶' },
  { id: 'prefab', name: '預製物件', icon: '◫' },
  { id: 'ui', name: '介面', icon: '▤' },
  { id: 'material', name: '材質', icon: '●' },
  { id: 'shader', name: '著色器', icon: '◆' },
  { id: 'particle', name: '粒子特效', icon: '✦' },
  { id: 'postfx', name: '後製預設', icon: '◐' },
  { id: 'terrain', name: '地形', icon: '△' },
  { id: 'anim', name: '動畫', icon: '↻' },
  { id: 'behavior', name: '行為樹', icon: '⑂' },
  { id: 'physics', name: '物理', icon: '◎' },
  { id: 'atlas', name: '圖集', icon: '▩' },
  { id: 'procgen', name: '程序生成', icon: '▥' },
  { id: 'mesh', name: '烘焙的網格', icon: '◇' },
  { id: 'font', name: '字型', icon: 'Ａ' },
  { id: 'data', name: '資料與文字', icon: '≡' },
  { id: 'other', name: '其他', icon: '·' },
  { id: 'junk', name: '系統雜物', icon: '✕' },
] as const;
export type AssetKind = (typeof KINDS)[number]['id'];
export const kindInfo = (id: AssetKind) => KINDS.find((k) => k.id === id)!;

/** 系統自己產生的檔案：不是遊戲的東西，但是會跟著打包 */
export const JUNK = /^(\.DS_Store|Thumbs\.db|desktop\.ini|\._.*)$/i;

const RULES: [RegExp, AssetKind][] = [
  [/\.(glb|gltf)$/i, 'model'],
  [/\.(hdr|exr)$/i, 'hdr'],
  [/\.(height|splat|splat2|foliage|foliage2|holes)\.png$/i, 'terrain'],
  [/\.(png|jpe?g|webp|gif|avif|bmp|svg|ktx2|cube)$/i, 'texture'],
  [/\.(mp3|ogg|wav|m4a|aac|flac)$/i, 'audio'],
  [/\.sfx\.json$/i, 'audio'],
  [/\.material\.json$/i, 'material'],
  [/\.shader\.json$/i, 'shader'],
  [/\.particle\.json$/i, 'particle'],
  [/\.postfx\.json$/i, 'postfx'],
  [/\.(terrain|tiles|nav)\.json$|\.layers\.bin$/i, 'terrain'],
  [/\.(animsm|animev)\.json$|\.obonb?$/i, 'anim'],
  [/\.bt\.json$/i, 'behavior'],
  [/\.(physics|ragdoll)\.json$/i, 'physics'],
  [/\.atlas\.json$/i, 'atlas'],
  [/\.procgen\.json$/i, 'procgen'],
  [/\.mesh\.bin$/i, 'mesh'],
  [/\.(ttf|otf|woff2?|typeface\.json)$/i, 'font'],
  [/^scenes\/.*\.(xml|json)$/i, 'scene'],
  [/^prefabs\/.*\.(xml|json)$/i, 'prefab'],
  [/^ui\/.*\.xml$/i, 'ui'],
  [/\.(json|xml|txt|csv|md|html|css|js|glsl|wgsl|bms|bme|bml)$/i, 'data'],
];

/** 檔案的種類（path 相對 public） */
export function kindOf(path: string): AssetKind {
  if (JUNK.test(path.slice(path.lastIndexOf('/') + 1))) return 'junk';
  return RULES.find(([re]) => re.test(path))?.[1] ?? 'other';
}

export interface AssetFile {
  /** 相對 public，例如 models/tree.glb */
  path: string;
  kind: AssetKind;
  size: number;
  mtime: number;
  /** 圖片的尺寸（讀得出來時） */
  width?: number;
  height?: number;
}

/**
 * used   找得到引用
 * maybe  可能用到：程式動態組出路徑、只出現名稱
 * unused 找不到
 * source 編輯器的原始檔、引擎固定會讀的檔案：不用引用
 */
export type UsageStatus = 'used' | 'maybe' | 'unused' | 'source';
export const STATUS_NAME: Record<UsageStatus, string> = {
  used: '有用到',
  maybe: '可能用到',
  unused: '沒用到',
  source: '編輯用',
};

export interface AssetRef {
  /** 相對專案資料夾，例如 src/main.ts、public/scenes/main.xml */
  file: string;
  line: number;
}
export interface AssetUsage {
  status: UsageStatus;
  refs: AssetRef[];
  /** 為什麼是這個狀態 */
  note: string;
}
export interface UsageReport {
  usage: Record<string, AssetUsage>;
  /** 內容一樣的檔案（每組兩個以上） */
  duplicates: string[][];
}

/** 回收區的一批 */
export interface TrashEntry {
  id: string;
  date: string;
  files: { path: string; size: number }[];
  /** 壓縮前的原檔：每個檔案換成了什麼 */
  compressed?: { path: string; to: string; size: number; hash: string }[];
}

/** 要寫回的壓縮結果 */
export interface CompressItem {
  path: string;
  /** 壓縮後的檔名（同一個資料夾、同名，副檔名可能不同） */
  to: string;
  /** 上傳壓縮結果時拿到的代號 */
  token: string;
  /** 壓縮時原檔的修改時間 */
  mtime: number;
}
export interface CompressPlan {
  items: { path: string; to: string; edits: AssetRef[] /** 不能換格式的原因 */; blocked: string | null }[];
  /** 會幫遊戲開啟 KTX2 的程式檔；不用時 null */
  setup: string | null;
}

export const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
export const folderOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

export type SortBy = 'name' | 'size' | 'date';
export type StatusFilter = 'all' | UsageStatus | 'duplicate';
export interface Filter {
  text: string;
  kind: AssetKind | null;
  /** 這個資料夾與裡面的；'' 是全部 */
  folder: string;
  status: StatusFilter;
}

export function filterFiles(files: readonly AssetFile[], f: Filter, report: UsageReport | null): AssetFile[] {
  const words = f.text.toLowerCase().split(/\s+/).filter(Boolean);
  const twins = f.status === 'duplicate' ? new Set(report?.duplicates.flat()) : null;
  return files.filter(
    (x) =>
      (!f.kind || x.kind === f.kind) &&
      (!f.folder || x.path.startsWith(`${f.folder}/`)) &&
      (f.status === 'all' || (twins ? twins.has(x.path) : report?.usage[x.path]?.status === f.status)) &&
      words.every((w) => x.path.toLowerCase().includes(w)),
  );
}

export function sortFiles(files: readonly AssetFile[], by: SortBy): AssetFile[] {
  const name = (a: AssetFile, b: AssetFile) => a.path.localeCompare(b.path, 'zh-Hant', { numeric: true });
  return [...files].sort(
    by === 'size'
      ? (a, b) => b.size - a.size || name(a, b)
      : by === 'date'
        ? (a, b) => b.mtime - a.mtime || name(a, b)
        : name,
  );
}

export interface Folder {
  path: string;
  name: string;
  depth: number;
  count: number;
  size: number;
}

/** 資料夾清單（依樹的順序；數量與大小含子資料夾） */
export function foldersOf(files: readonly AssetFile[]): Folder[] {
  const map = new Map<string, Folder>();
  for (const f of files)
    for (let p = folderOf(f.path); p; p = folderOf(p)) {
      let d = map.get(p);
      if (!d) map.set(p, (d = { path: p, name: baseName(p), depth: p.split('/').length - 1, count: 0, size: 0 }));
      d.count++;
      d.size += f.size;
    }
  const key = (p: string) => p.split('/').join('\u0000');
  return [...map.values()].sort((a, b) => (key(a.path) < key(b.path) ? -1 : 1));
}

export const sumSize = (files: readonly { size: number }[]) => files.reduce((n, f) => n + f.size, 0);

export const formatSize = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1048576
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1048576).toFixed(bytes < 104857600 ? 1 : 0)} MB`;

/** 在 GPU 上的大小（RGBA、有 mipmap） */
export const gpuSize = (width: number, height: number) => Math.round((width * height * 4 * 4) / 3);

/** 用哪個編輯器打開（網址）；沒有對應的編輯器時 null */
export function editorUrl(path: string): string | null {
  const url = (page: string, file: string, extra = '') => `/${page}.html?file=${encodeURIComponent(file)}${extra}`;
  const rules: [RegExp, (m: RegExpExecArray) => string][] = [
    [/^ui\/(.+\.xml)$/, (m) => url('ui-editor', m[1])],
    [/^scenes\/(.+\.xml)$/, (m) => url('s3d-editor', m[1])],
    [/^(prefabs\/.+\.xml)$/, (m) => url('s3d-editor', m[1])],
    [/^materials\/(.+)\.material\.json$/, (m) => url('material-editor', m[1])],
    [/^shaders\/(.+)\.shader\.json$/, (m) => url('shader-editor', m[1])],
    [/^particles\/(.+)\.particle\.json$/, (m) => url('p-editor', m[1])],
    [/^postfx\/([^/]+\.postfx\.json)$/, (m) => url('postfx-editor', m[1])],
    [/^terrain\/(.+)\.terrain\.json$/, (m) => url('terrain-editor', m[1])],
    [/^sounds\/(.+)\.sfx\.json$/, (m) => url('se-editor', m[1])],
    [/^anims\/(.+)\.animsm\.json$/, (m) => url('anim-editor', m[1])],
    [/^anims\/(.+)\.animev\.json$/, (m) => url('anim-editor', m[1], '&mode=events')],
    [/^ai\/(.+)\.bt\.json$/, (m) => url('bt-editor', m[1])],
    [/^atlases\/(.+)\.atlas\.json$/, (m) => url('atlas-editor', m[1])],
    [/^procgen\/([^/]+)\.procgen\.json$/, (m) => url('procgen-editor', m[1])],
    [/^physics\/project\.physics\.json$/, () => '/physics-editor.html'],
    [/^physics\/ragdolls\/(.+)$/, (m) => `/physics-editor.html?ragdoll=${encodeURIComponent(m[1])}`],
  ];
  for (const [re, make] of rules) {
    const m = re.exec(path);
    if (m) return make(m);
  }
  return null;
}
